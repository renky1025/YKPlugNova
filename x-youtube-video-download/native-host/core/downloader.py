from __future__ import annotations

import shutil
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import requests
from Crypto.Cipher import AES

import os
from urllib.parse import urlparse

from core.hls import (
    choose_best_variant,
    choose_default_audio_track,
    is_master_playlist,
    parse_master_playlist,
    parse_media_playlist,
)
from core.direct_downloader import _ffmpeg_cmd
from core.merge import build_concat_command, build_mux_command, run_command, validate_concat_segments, write_concat_list
from core.models import DashRepresentation, DownloadArtifacts, DownloadPlan, MediaPlaylist, ProbeCandidate, Segment
from core.downloaders.m4s import M4SDownloader


def _is_m3u8_response(content_type: str, text: str) -> bool:
    """判断响应是否为 HLS 播放列表。

    有些 CDN 直链（mp4/flv 等，URL 无扩展名）返回的不是 m3u8 文本，
    此时应把 URL 本身当作唯一分片直接下载，而不是当作播放列表解析。
    """
    ct = (content_type or "").lower()
    if "mpegurl" in ct:
        return True
    return text.lstrip().startswith("#EXTM3U")


# 分片真实类型必须按「内容」识别，不能按扩展名：CDN 常把视频伪装成 .png/.jpg，
# 扩展名是 .png 时字节可能仍是 fMP4/TS 等真视频；反之扩展名是 .ts 也可能是图片。
# 还有一类「图片诱饵头 + 真实 TS/fMP4」：前缀是 1x1 PNG/JPEG，后面才是视频载荷。
def _looks_like_html_error(data: bytes) -> bool:
    """检测下载到的「分片」其实是 HTTP 错误页（如 403 Referer ACL 返回的 HTML）。"""
    head = data[:512].lstrip().lower()
    return (
        head.startswith(b"<!doctype")
        or head.startswith(b"<?xml")
        or head.startswith(b"<html")
        or b"<title>" in head
    )


def _looks_like_image_header(data: bytes) -> bool:
    """按文件头 magic 判断字节是否以图片开头（不依赖扩展名）。"""
    if not data:
        return False
    return (
        data.startswith(b"\x89PNG")            # PNG
        or data[:3] == b"\xff\xd8\xff"          # JPEG
        or data.startswith(b"GIF87a")
        or data.startswith(b"GIF89a")          # GIF
        or data.startswith(b"RIFF")            # WEBP (RIFF....WEBP) / 偶见 BMP 容器
        or data.startswith(b"BM")              # BMP
    )


def _looks_like_image(data: bytes) -> bool:
    """兼容旧调用名：是否以图片 magic 开头。"""
    return _looks_like_image_header(data)


def _is_mpeg_ts(data: bytes, *, packets: int = 4) -> bool:
    """MPEG-TS sync: 0x47 every 188 bytes."""
    need = 188 * packets
    if len(data) < need:
        return False
    return all(data[i] == 0x47 for i in range(0, need, 188))


def _is_media_payload(data: bytes) -> bool:
    """True if bytes look like a media container/stream payload."""
    if not data:
        return False
    if (
        (len(data) >= 8 and data[4:8] == b"ftyp")   # MP4/fMP4 box
        or data[:4] == b"ftyp"
        or data[:3] == b"ID3"
        or data[:4] in (b"OggS", b"\x1aE\xdf\xa3")
        or data[:3] == b"FLV"
        or data[:4] == b"fLaC"
        or b"moof" in data[:64]
        or b"mdat" in data[:64]
        or _is_mpeg_ts(data)
        or data[:1] == b"G"  # single-packet / short TS fragment
    ):
        return True
    return False


def _strip_image_decoy_prefix(data: bytes) -> bytes | None:
    """If data starts with a tiny image decoy then real media, return media bytes.

    Observed on some aggregators (e.g. xhscdn / douyinbit mirrors):
    1x1 PNG (~73 bytes) + MPEG-TS payload. Content-Type may still say image/png.
    """
    if not data or not _looks_like_image_header(data):
        return None

    candidates: list[int] = []

    if data.startswith(b"\x89PNG"):
        marker = b"IEND\xaeB`\x82"
        idx = data.find(marker)
        if idx != -1:
            candidates.append(idx + len(marker))

    if data[:3] == b"\xff\xd8\xff":
        # JPEG EOI
        idx = data.find(b"\xff\xd9")
        if idx != -1:
            candidates.append(idx + 2)

    if data.startswith((b"GIF87a", b"GIF89a")):
        # GIF trailer 0x3B — only accept if trailer appears early (decoy)
        idx = data.find(b";", 6, 4096)
        if idx != -1:
            candidates.append(idx + 1)

    for offset in candidates:
        # Decoy should be tiny; real media payload should dominate the blob.
        if offset <= 0 or offset > 4096:
            continue
        rest = data[offset:]
        if len(rest) < 188:
            continue
        if _is_media_payload(rest):
            return rest

    # Fallback: scan for MPEG-TS sync after a short image header.
    limit = min(len(data), 4096)
    for offset in range(1, limit):
        if data[offset] == 0x47 and _is_mpeg_ts(data[offset:]):
            # Require that a plausible image ended before this point
            if offset <= 4096 and _looks_like_image_header(data):
                return data[offset:]
    return None


def _unwrap_segment_payload(data: bytes) -> bytes:
    """Return media bytes, stripping image decoy prefixes when present."""
    stripped = _strip_image_decoy_prefix(data)
    return stripped if stripped is not None else data


def _classify_segment_content(content_type: str, data: bytes) -> str:
    """按 content-type 与文件头 magic 判断分片真实类型（不依赖扩展名）。

    返回:
      "media"  —— 视频/音频（含 PNG 诱饵头后的 TS/fMP4，以及伪装扩展名的真视频）
      "image"  —— 真图片（不能合并为 mp4）
      "error"  —— HTML 错误页 / 空响应（CDN 防盗链或请求头不对）
    """
    ct = (content_type or "").lower()
    if not data:
        return "error"
    if _looks_like_html_error(data):
        return "error"

    payload = _unwrap_segment_payload(data)
    if payload is not data and _is_media_payload(payload):
        return "media"
    if _is_media_payload(payload):
        return "media"

    # Pure image (no media after decoy stripping)
    if _looks_like_image_header(data) and payload is data:
        return "image"

    # 无字节特征时，用 content-type 兜底：图片/网页明确拒绝，其余当作媒体处理。
    if "text/html" in ct:
        return "error"
    if ct.startswith("image/"):
        return "image"
    return "media"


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
        """Make a GET request, auto-retrying without Referer when the CDN rejects it.

        Some CDNs (Bytedance/Douyin: zjcdn.com, douyinvod.com, etc.) enforce an
        "empty-Referer allowed" hotlink policy: requests carrying a page Referer
        get 403. If a 403 comes back while we sent a Referer, drop it and retry.
        """
        response = self._get_once(url, headers)
        if response.status_code == 403 and any(k.lower() == "referer" for k in headers):
            no_referer_headers = {k: v for k, v in headers.items() if k.lower() != "referer"}
            if no_referer_headers != headers:
                import warnings
                warnings.warn(
                    f"HTTP 403 with Referer on {url[:80]!r}; retrying without Referer "
                    "(CDN may enforce empty-Referer hotlink policy)",
                    stacklevel=3,
                )
                response = self._get_once(url, no_referer_headers)
        return response

    def _get_once(self, url: str, headers: dict[str, str]) -> requests.Response:
        """Single GET attempt with SSL error fallback for proxy environments.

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
        content_type = response.headers.get("Content-Type", "")
        text = response.text.lstrip("\ufeff")
        if is_master_playlist(text):
            master = parse_master_playlist(text, url)
            variant = choose_best_variant(master)
            if variant is None:
                raise ValueError("主播放列表中没有可用变体")
            # Pass master URL as Referer when fetching variant playlist
            return self.fetch_playlist(variant.url, referer=url)
        if not _is_m3u8_response(content_type, text):
            # 非 HLS 响应（mp4/flv 等直链媒体）：把 URL 本身当作唯一分片直接下载
            return MediaPlaylist(
                url=url,
                segments=[Segment(index=0, url=url, duration=0.0)],
            )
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

        # Use the playlist URL as Referer for segment requests — CDNs expect this.
        segment_headers = dict(self.headers)
        segment_headers["Referer"] = playlist.url

        # 第一步真实类型识别（按内容，不按扩展名）：下载首个分片检查字节，
        # 既能「识别伪装成 .png 的真视频」并正常放行，也能在分片是图片/错误页时
        # 提前报错，避免把垃圾拼成损坏/近空的 mp4。
        first_seg = playlist.segments[0]
        try:
            probe_resp = self._get(first_seg.url, segment_headers)
        except Exception as exc:
            raise RuntimeError(
                f"无法探测首个分片（真实类型识别）: {first_seg.url}: {exc}"
            ) from exc
        if not probe_resp.ok:
            raise ValueError(
                f"该播放列表的首个分片请求失败 (HTTP {probe_resp.status_code})，"
                f"很可能是 CDN 防盗链或 Referer/Authorization 校验失败。请确认链接可直接访问。"
            )
        probe_cls = _classify_segment_content(
            probe_resp.headers.get("Content-Type", ""), probe_resp.content
        )
        if probe_cls == "image":
            raise ValueError(
                "该播放列表的分片不是视频流（首个分片经内容识别为纯图片，"
                "已尝试剥离 PNG/JPEG 诱饵头仍无视频载荷）。请确认 m3u8 来源是否为真实视频。"
            )
        if probe_cls == "error":
            raise ValueError(
                "该播放列表的分片返回非媒体内容（首个分片经内容识别为错误页/空响应，"
                "很可能是 CDN 防盗链或 Referer 校验失败）。请检查链接或请求头。"
            )

        track_dir = output_dir / f"{track_name}_segments"
        track_dir.mkdir(parents=True, exist_ok=True)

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
                        # 按内容（非扩展名）识别分片真实类型：放行 PNG 诱饵头后的真 TS/fMP4，
                        # 拒绝纯图片与错误页，避免写成垃圾分片继续拼接。
                        cls = _classify_segment_content(
                            response.headers.get("Content-Type", ""), response.content
                        )
                        if cls == "error":
                            raise RuntimeError(
                                f"分片返回非媒体内容（错误页/空响应, HTTP {response.status_code}）: {segment.url}"
                            )
                        if cls == "image":
                            raise RuntimeError(
                                f"分片经内容识别为图片而非视频（扩展名伪装无效）: {segment.url}"
                            )
                        # Strip image-decoy prefixes (1x1 PNG/JPEG + MPEG-TS) before saving.
                        data = _unwrap_segment_payload(response.content)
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
        segment_files = validate_concat_segments(segment_files)
        list_path = write_concat_list(output_dir / f"{track_name}.txt", segment_files)
        is_audio = "audio" in track_name
        output_path = output_dir / (f"{track_name}.m4a" if is_audio else f"{track_name}.mp4")
        run_command(build_concat_command(
            list_path,
            output_path,
            ffmpeg_bin=self.ffmpeg_bin,
            apply_audio_bsf=is_audio,
        ))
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
