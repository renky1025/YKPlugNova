from __future__ import annotations

import shutil
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import requests
from Crypto.Cipher import AES

from core.hls import (
    choose_best_variant,
    choose_default_audio_track,
    is_master_playlist,
    parse_master_playlist,
    parse_media_playlist,
)
from core.direct_downloader import _ffmpeg_cmd
from core.merge import build_concat_command, build_mux_command, run_command, write_concat_list
from core.models import DashRepresentation, DownloadArtifacts, DownloadPlan, MediaPlaylist, ProbeCandidate
from core.downloaders.m4s import M4SDownloader


def cleanup_temp_files(output_dir: Path, output_name: str) -> None:
    """Clean up temporary segment directories and concat list files."""
    patterns_to_remove = [
        f"{output_name}_video_segments",
        f"{output_name}_audio_segments",
        f"{output_name}_video.txt",
        f"{output_name}_audio.txt",
    ]

    for pattern in patterns_to_remove:
        path = output_dir / pattern
        if path.exists():
            if path.is_dir():
                shutil.rmtree(path, ignore_errors=True)
            else:
                path.unlink(missing_ok=True)


def build_iv_hex(sequence: int, explicit_iv: str | None = None) -> str:
    if explicit_iv:
        return explicit_iv.removeprefix("0x").lower().zfill(32)
    return f"{sequence:032x}"


def build_download_plan_for_dash(candidate: ProbeCandidate, output_stem: str) -> DownloadPlan:
    """Build download plan for DASH manifest."""
    if not candidate.dash_manifest:
        raise ValueError("候选没有 DASH manifest")

    manifest = candidate.dash_manifest
    video_rep = None
    audio_rep = None

    # Find best video and audio representations
    for adp_set in manifest.adaptation_sets:
        if adp_set.content_type == "video" and adp_set.representations:
            video_rep = max(adp_set.representations, key=lambda r: r.bandwidth)
        elif adp_set.content_type == "audio" and adp_set.representations:
            audio_rep = max(adp_set.representations, key=lambda r: r.bandwidth)

    return DownloadPlan(
        output_stem=output_stem,
        video_representation=video_rep,
        audio_representation=audio_rep,
    )


def build_download_plan(candidate: ProbeCandidate, output_stem: str) -> DownloadPlan:
    if candidate.kind == "hls_master" and candidate.master_playlist is not None:
        variant = choose_best_variant(candidate.master_playlist)
        audio_track = choose_default_audio_track(candidate.master_playlist, variant)
        return DownloadPlan(
            output_stem=output_stem,
            video_playlist_url=candidate.video_playlist.url if candidate.video_playlist else (variant.url if variant else None),
            audio_playlist_url=candidate.audio_playlist.url if candidate.audio_playlist else (audio_track.url if audio_track else None),
            video_playlist=candidate.video_playlist,
            audio_playlist=candidate.audio_playlist,
        )

    playlist = candidate.video_playlist or candidate.audio_playlist
    return DownloadPlan(
        output_stem=output_stem,
        video_playlist_url=playlist.url if playlist else candidate.url,
        video_playlist=playlist,
    )


def finalize_single_track_output(track_path: Path, final_path: Path) -> DownloadArtifacts:
    """将单轨临时输出折叠为最终文件，避免额外复制出重复成品。"""
    if track_path == final_path:
        return DownloadArtifacts(final_path=final_path, video_path=track_path)

    final_path.parent.mkdir(parents=True, exist_ok=True)
    if final_path.exists():
        final_path.unlink()
    track_path.replace(final_path)
    return DownloadArtifacts(final_path=final_path, video_path=final_path)


# Default User-Agent mimicking a real browser to avoid anti-leech blocks
_DEFAULT_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/126.0.0.0 Safari/537.36"
)

# Full browser-like headers to bypass anti-leech CDN checks.
# Many Chinese video CDNs (e.g. jisuzyv, iqiyi CDN) will reset the connection
# if they detect non-browser requests (missing Accept, Accept-Language, etc.)
_DEFAULT_BROWSER_HEADERS: dict[str, str] = {
    "User-Agent": _DEFAULT_UA,
    "Accept": "*/*",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "Accept-Encoding": "gzip, deflate, br",
    "Connection": "keep-alive",
    "Upgrade-Insecure-Requests": "1",
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "cross-site",
    "Pragma": "no-cache",
    "Cache-Control": "no-cache",
}


def _detect_local_proxy() -> dict[str, str] | None:
    """Auto-detect common local proxy ports (Clash/V2Ray/Mihomo/etc.).

    Chrome extensions can play videos via browser proxy (e.g. Clash Verge on 7890),
    while the Python native host runs without any proxy by default.
    We probe common ports and return proxy settings if found.
    """
    import socket
    common_ports = [7890, 7891, 1080, 1081, 8080, 8888, 10809]
    for port in common_ports:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.3):
                proxy_url = f"http://127.0.0.1:{port}"
                return {"http": proxy_url, "https": proxy_url}
        except OSError:
            continue
    return None


class HlsDownloader:
    def __init__(
        self,
        session: requests.Session | None = None,
        headers: dict[str, str] | None = None,
        timeout: int = 30,
        retries: int = 5,
        max_workers: int = 4,
        ffmpeg_bin: str | None = None,
        proxies: dict[str, str] | None = None,
        use_proxy: bool = True,
    ) -> None:
        self.session = session or requests.Session()
        # Start with a full browser-like header set to bypass anti-leech CDN checks.
        # Caller headers (Referer, custom UA, etc.) override the defaults.
        base_headers = dict(_DEFAULT_BROWSER_HEADERS)
        if headers:
            base_headers.update(headers)
        self.headers = base_headers
        self.timeout = timeout
        self.retries = retries
        self.max_workers = max_workers
        self.ffmpeg_bin = ffmpeg_bin or _ffmpeg_cmd()
        self._key_cache: dict[str, bytes] = {}
        self._key_lock = threading.Lock()

        # Configure proxy: caller-supplied > use_proxy flag > auto-detected > none
        # trust_env=False prevents requests from picking up env-var proxies
        # that might conflict with our explicit proxy settings.
        self.session.trust_env = False
        if proxies is not None:
            self.session.proxies.update(proxies)
        elif use_proxy:
            detected = _detect_local_proxy()
            if detected:
                self.session.proxies.update(detected)


    def _get(self, url: str, headers: dict[str, str]) -> requests.Response:
        """Make a GET request with SSL error fallback for proxy environments.

        Some local proxies (Clash/Mihomo) do HTTPS MITM with a self-signed CA,
        which can cause SSL verification errors. We try with verification first,
        then fall back to verify=False with a warning.
        """
        import warnings
        try:
            return self.session.get(url, headers=headers, timeout=self.timeout)
        except requests.exceptions.SSLError:
            warnings.warn(
                f"SSL verification failed for {url[:80]!r}; retrying with verify=False "
                "(proxy MITM detected — install proxy CA or disable proxy SSL interception)",
                stacklevel=3,
            )
            return self.session.get(url, headers=headers, timeout=self.timeout, verify=False)

    def fetch_playlist(self, url: str, referer: str | None = None) -> MediaPlaylist:
        headers = dict(self.headers)
        if referer:
            headers["Referer"] = referer
        response = self._get(url, headers)
        response.raise_for_status()
        text = response.text.lstrip("\ufeff")
        if is_master_playlist(text):
            master = parse_master_playlist(text, url)
            variant = choose_best_variant(master)
            if variant is None:
                raise ValueError("主播放列表中没有可用变体")
            # Pass master URL as Referer when fetching variant playlist
            return self.fetch_playlist(variant.url, referer=url)
        return parse_media_playlist(text, url)

    def load_key(self, key_url: str) -> bytes:
        with self._key_lock:
            if key_url in self._key_cache:
                return self._key_cache[key_url]

        response = self._get(key_url, self.headers)
        response.raise_for_status()
        key = response.content
        with self._key_lock:
            self._key_cache[key_url] = key
        return key

    def decrypt_segment(self, data: bytes, key: bytes, iv_hex: str) -> bytes:
        if len(data) % 16 != 0:
            raise ValueError("加密分片长度不是 16 字节对齐")
        cipher = AES.new(key, AES.MODE_CBC, iv=bytes.fromhex(iv_hex))
        return cipher.decrypt(data)

    def download_media_playlist(
        self,
        playlist: MediaPlaylist,
        output_dir: Path,
        track_name: str,
        progress_callback=None,
        cancel_event: threading.Event | None = None,
    ) -> Path:
        if not playlist.segments:
            raise ValueError("播放列表中没有可下载分片")

        track_dir = output_dir / f"{track_name}_segments"
        track_dir.mkdir(parents=True, exist_ok=True)

        # Use the playlist URL as Referer for segment requests — CDNs expect this.
        segment_headers = dict(self.headers)
        segment_headers["Referer"] = playlist.url

        completed = 0
        total = len(playlist.segments)

        def download_one(segment):
            if cancel_event and cancel_event.is_set():
                raise RuntimeError("任务已取消")

            last_exc: Exception | None = None
            for attempt in range(self.retries):
                try:
                    response = self._get(segment.url, segment_headers)
                    if response.ok and response.content:
                        data = response.content
                        if segment.key is not None:
                            if segment.key.method != "AES-128":
                                raise ValueError(f"暂不支持 METHOD={segment.key.method}")
                            key = self.load_key(segment.key.uri)
                            iv_hex = build_iv_hex(segment.index, segment.key.iv)
                            data = self.decrypt_segment(data, key, iv_hex)
                        file_path = track_dir / f"{segment.index:05d}.ts"
                        file_path.write_bytes(data)
                        return file_path
                    last_exc = RuntimeError(f"HTTP {response.status_code}: {segment.url}")
                except (ConnectionError, ConnectionResetError, OSError) as exc:
                    # Network-level errors (e.g. Connection reset by peer): back off and retry
                    import time
                    last_exc = exc
                    time.sleep(min(2 ** attempt, 8))
            raise RuntimeError(f"分片下载失败 (已重试 {self.retries} 次): {segment.url}") from last_exc

        segment_files: list[Path] = []
        with ThreadPoolExecutor(max_workers=self.max_workers) as executor:
            futures = {executor.submit(download_one, segment): segment for segment in playlist.segments}
            for future in as_completed(futures):
                file_path = future.result()
                segment_files.append(file_path)
                completed += 1
                if progress_callback:
                    progress_callback(track_name, completed, total, str(file_path.name))

        segment_files.sort()
        list_path = write_concat_list(output_dir / f"{track_name}.txt", segment_files)
        output_path = output_dir / (f"{track_name}.m4a" if "audio" in track_name else f"{track_name}.mp4")
        run_command(build_concat_command(list_path, output_path, ffmpeg_bin=self.ffmpeg_bin))
        return output_path

    def download_from_candidate(
        self,
        candidate: ProbeCandidate,
        output_dir: str | Path,
        output_name: str,
        progress_callback=None,
        cancel_event: threading.Event | None = None,
        cleanup: bool = True,
    ) -> DownloadArtifacts:
        output_dir = Path(output_dir)
        output_dir.mkdir(parents=True, exist_ok=True)

        try:
            # Handle DASH candidates
            if candidate.kind == "dash" or candidate.dash_manifest:
                return self._download_dash(
                    candidate, output_dir, output_name,
                    progress_callback, cancel_event
                )

            # Handle M4S/Bilibili candidates
            if candidate.kind == "bilibili_dash":
                return self._download_bilibili(
                    candidate, output_dir, output_name,
                    progress_callback, cancel_event
                )

            plan = build_download_plan(candidate, output_name)

            video_playlist = plan.video_playlist or (self.fetch_playlist(plan.video_playlist_url) if plan.video_playlist_url else None)
            audio_playlist = plan.audio_playlist or (self.fetch_playlist(plan.audio_playlist_url) if plan.audio_playlist_url else None)

            video_path = None
            audio_path = None

            if video_playlist is not None:
                video_path = self.download_media_playlist(
                    video_playlist,
                    output_dir,
                    f"{output_name}_video",
                    progress_callback=progress_callback,
                    cancel_event=cancel_event,
                )

            if audio_playlist is not None and (video_path is None or audio_playlist.url != video_playlist.url):
                audio_path = self.download_media_playlist(
                    audio_playlist,
                    output_dir,
                    f"{output_name}_audio",
                    progress_callback=progress_callback,
                    cancel_event=cancel_event,
                )

            if video_path and audio_path:
                final_path = output_dir / f"{output_name}.mp4"
                run_command(build_mux_command(video_path, audio_path, final_path, ffmpeg_bin=self.ffmpeg_bin))
                result = DownloadArtifacts(final_path=final_path, video_path=video_path, audio_path=audio_path)
            elif video_path:
                final_path = output_dir / f"{output_name}.mp4"
                result = finalize_single_track_output(video_path, final_path)
            elif audio_path:
                final_path = output_dir / f"{output_name}.m4a"
                if final_path.exists():
                    final_path.unlink()
                audio_path.replace(final_path)
                result = DownloadArtifacts(final_path=final_path, audio_path=final_path)
            else:
                raise ValueError("没有生成任何可输出媒体")

            # Cleanup temporary files after successful download
            if cleanup:
                cleanup_temp_files(output_dir, output_name)

            return result
        except Exception:
            # Cleanup on failure too, but still raise the error
            if cleanup:
                cleanup_temp_files(output_dir, output_name)
            raise

    def _download_dash(self, candidate, output_dir, output_name, progress_callback, cancel_event):
        """Download DASH manifest content."""
        plan = build_download_plan_for_dash(candidate, output_name)

        m4s_downloader = M4SDownloader(
            session=self.session,
            headers=self.headers,
            timeout=self.timeout,
            retries=self.retries,
            max_workers=self.max_workers,
            ffmpeg_bin=self.ffmpeg_bin,
        )

        video_path = None
        audio_path = None

        if plan.video_representation:
            video_path = m4s_downloader.download_representation(
                plan.video_representation,
                output_dir,
                f"{output_name}_video",
                progress_callback,
                cancel_event,
            )

        if plan.audio_representation:
            audio_path = m4s_downloader.download_representation(
                plan.audio_representation,
                output_dir,
                f"{output_name}_audio",
                progress_callback,
                cancel_event,
            )

        # Merge video and audio
        if video_path and audio_path:
            final_path = output_dir / f"{output_name}.mp4"
            run_command(build_mux_command(video_path, audio_path, final_path, ffmpeg_bin=self.ffmpeg_bin))
            return DownloadArtifacts(final_path=final_path, video_path=video_path, audio_path=audio_path)

        if video_path:
            final_path = output_dir / f"{output_name}.mp4"
            return finalize_single_track_output(video_path, final_path)

        if audio_path:
            final_path = output_dir / f"{output_name}.m4a"
            if final_path.exists():
                final_path.unlink()
            audio_path.replace(final_path)
            return DownloadArtifacts(final_path=final_path, audio_path=final_path)

        raise ValueError("没有生成任何可输出媒体")

    def _download_bilibili(self, candidate, output_dir, output_name, progress_callback, cancel_event):
        """Download Bilibili video using yt-dlp (fallback) or direct M4S."""
        # For now, use yt-dlp as fallback for Bilibili
        from core.direct_downloader import DirectDownloader

        downloader = DirectDownloader(
            headers=self.headers,
            timeout=self.timeout,
            ffmpeg_bin=self.ffmpeg_bin,
        )

        return downloader.download(
            candidate.url,
            output_dir,
            output_name,
            progress_callback,
            cancel_event,
        )
