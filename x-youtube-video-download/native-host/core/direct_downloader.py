from __future__ import annotations

import os
import shutil
import subprocess
import threading
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlparse

from core.models import DownloadArtifacts, DownloadRequest, ProbeCandidate


_YT_DLP_PATH: str | None = None
_FFMPEG_PATH: str | None = None


def _resolve_executable(name: str) -> str:
    """Resolve executable path, searching common install locations.

    Chrome Native Host does not inherit the user's shell PATH, so
    Homebrew-installed binaries (e.g. /opt/homebrew/bin) must be
    discovered explicitly.
    """
    global _YT_DLP_PATH, _FFMPEG_PATH

    cache_map = {"yt-dlp": _YT_DLP_PATH, "ffmpeg": _FFMPEG_PATH}
    cached = cache_map.get(name)
    if cached:
        return cached

    # Common paths on macOS / Linux
    search_paths = [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        os.path.expanduser("~/.local/bin"),
    ]

    # Try shutil.which with extended PATH
    original_path = os.environ.get("PATH", "")
    extended_path = os.pathsep.join([original_path] + search_paths)
    found = shutil.which(name, path=extended_path)
    if found:
        if name == "yt-dlp":
            _YT_DLP_PATH = found
        elif name == "ffmpeg":
            _FFMPEG_PATH = found
        return found

    # Fallback: direct existence check in search paths
    for directory in search_paths:
        candidate = os.path.join(directory, name)
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            if name == "yt-dlp":
                _YT_DLP_PATH = candidate
            elif name == "ffmpeg":
                _FFMPEG_PATH = candidate
            return candidate

    # Last resort: return bare name and hope it's on a default PATH
    return name


def _yt_dlp_cmd() -> str:
    return _resolve_executable("yt-dlp")


def _ffmpeg_cmd() -> str:
    return _resolve_executable("ffmpeg")


DIRECT_DOWNLOAD_DOMAINS = {
    "youtube.com": "youtube",
    "youtu.be": "youtube",
    "twitter.com": "twitter",
    "x.com": "twitter",
    "bilibili.com": "bilibili",
    "b23.tv": "bilibili",
}


@dataclass(slots=True)
class DirectDownloadAttempt:
    label: str
    command: list[str]


def get_direct_download_platform(url: str) -> str | None:
    """返回直下平台类型，不支持时返回 None。"""
    domain = urlparse(url).netloc.lower()
    if domain.startswith("www."):
        domain = domain[4:]

    for candidate, platform in DIRECT_DOWNLOAD_DOMAINS.items():
        if domain == candidate or domain.endswith(f".{candidate}"):
            return platform
    return None


def is_direct_download_platform(url: str) -> bool:
    """检查是否为直接下载平台。"""
    return get_direct_download_platform(url) is not None


def build_direct_download_request(
    page_url: str,
    output_dir: str,
    output_name: str,
    headers: dict[str, str] | None = None,
) -> DownloadRequest | None:
    """由直下平台 URL 直接构造下载请求。"""
    platform = get_direct_download_platform(page_url)
    if platform is None:
        return None

    candidate = ProbeCandidate(
        url=page_url,
        kind="direct_download",
        source=platform,
        note="使用 yt-dlp 直接下载",
    )
    return DownloadRequest(
        page_url=page_url,
        resource_url=page_url,
        output_dir=output_dir,
        output_name=output_name,
        headers=dict(headers or {}),
        candidate=candidate,
    )


_DEFAULT_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
)
_PROXY_ENV_KEYS = (
    "http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY",
    "ALL_PROXY", "all_proxy", "no_proxy", "NO_PROXY",
)


def _detect_local_proxy_url() -> str | None:
    """Probe common local proxy ports (Clash/V2Ray/Mihomo)."""
    import socket

    for port in (7890, 7891, 1080, 1081, 8080, 8888, 10809):
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.3):
                return f"http://127.0.0.1:{port}"
        except OSError:
            continue
    return None



def format_selector_for_height(height: int | None) -> str:
    """Build yt-dlp -f selector for a max video height.

    height=None/<=0 means best available. Always fall back to best so missing
    exact ladders (e.g. no 720p) still download the nearest lower / overall best.
    """
    if not height or height <= 0:
        return "bv*+ba/b"
    h = int(height)
    return (
        f"bv*[height<={h}]+ba/b[height<={h}]/"
        f"wv*[height<={h}]+ba/b[height<={h}]/"
        f"bv*+ba/b"
    )


def _proxy_url_for_flag(use_proxy: bool, proxy_url: str | None = None) -> str | None:
    if proxy_url:
        return proxy_url
    if use_proxy:
        return _detect_local_proxy_url()
    return None


def _build_subprocess_env(proxy_url: str | None) -> dict[str, str]:
    env = os.environ.copy()
    for key in _PROXY_ENV_KEYS:
        env.pop(key, None)
    if proxy_url:
        env["http_proxy"] = proxy_url
        env["https_proxy"] = proxy_url
        env["HTTP_PROXY"] = proxy_url
        env["HTTPS_PROXY"] = proxy_url
    return env


def list_direct_formats(
    page_url: str,
    *,
    headers: dict[str, str] | None = None,
    use_proxy: bool = True,
    proxy_url: str | None = None,
    timeout: int = 90,
) -> dict:
    """Return available progressive quality options for a direct-download page."""
    import json

    proxy = _proxy_url_for_flag(use_proxy, proxy_url)
    headers = _sanitize_headers_for_ytdlp(headers)
    command = [
        _yt_dlp_cmd(),
        "--no-warnings",
        "--skip-download",
        "-J",
        "--user-agent",
        _DEFAULT_UA,
    ]
    _append_proxy(command, proxy)
    _append_headers(command, headers, include_cookie=False)
    command.append(page_url)

    process = subprocess.run(
        command,
        capture_output=True,
        text=True,
        env=_build_subprocess_env(proxy),
        timeout=timeout,
    )
    if process.returncode != 0:
        detail = (process.stderr or process.stdout or "").strip().splitlines()
        detail = detail[-3:] if detail else [f"返回码: {process.returncode}"]
        raise RuntimeError(" | ".join(detail))

    raw = (process.stdout or "").strip()
    if not raw:
        raise RuntimeError("yt-dlp 未返回格式信息")
    payload = json.loads(raw)
    formats = payload.get("formats") or []

    by_height: dict[int, dict] = {}
    for item in formats:
        height = item.get("height")
        if not height:
            continue
        vcodec = item.get("vcodec")
        if not vcodec or vcodec == "none":
            continue
        height = int(height)
        tbr = item.get("tbr") or 0
        prev = by_height.get(height)
        if prev is None or tbr >= (prev.get("tbr") or 0):
            by_height[height] = {
                "height": height,
                "label": f"{height}p",
                "ext": item.get("ext") or "",
                "fps": item.get("fps") or 0,
                "tbr": tbr,
                "vcodec": vcodec,
                "format_id": item.get("format_id") or "",
                "format_note": item.get("format_note") or "",
            }

    qualities = [by_height[h] for h in sorted(by_height.keys(), reverse=True)]
    return {
        "title": payload.get("title") or "",
        "id": payload.get("id") or "",
        "qualities": qualities,
        "best_height": qualities[0]["height"] if qualities else 0,
    }


def _build_base_command(output_path: Path, *, format_selector: str | None = None) -> list[str]:
    return [
        _yt_dlp_cmd(),
        "--no-warnings",
        "--progress",
        "--newline",
        "--force-overwrites",
        "--user-agent",
        _DEFAULT_UA,
        "-f",
        format_selector or "bv*+ba/b",
        "-o",
        str(output_path),
        "--merge-output-format",
        "mp4",
    ]


def _build_youtube_headers() -> dict[str, str]:
    """Minimal safe headers for YouTube.

    Never set Accept-Encoding: yt-dlp/urllib cannot decode `br` responses and
    fails with "Failed to extract any player response".
    """
    return {
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Referer": "https://www.youtube.com/",
    }


def _build_bilibili_headers(url: str) -> dict[str, str]:
    """Build headers required for Bilibili downloads."""
    return {
        "Referer": "https://www.bilibili.com",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.0",
        "Origin": "https://www.bilibili.com",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    }


def _sanitize_headers_for_ytdlp(headers: dict[str, str] | None) -> dict[str, str]:
    """Drop headers that break yt-dlp YouTube extraction."""
    cleaned: dict[str, str] = {}
    for key, value in dict(headers or {}).items():
        if not value:
            continue
        # `br` / brotli Accept-Encoding breaks player-response parsing.
        if key.lower() == "accept-encoding":
            continue
        cleaned[key] = value
    return cleaned


def _append_headers(
    command: list[str],
    headers: dict[str, str] | None,
    *,
    include_cookie: bool,
) -> None:
    headers = _sanitize_headers_for_ytdlp(headers)
    if not headers:
        return

    # Keep the allowlist narrow. Extra browser Sec-Fetch / Connection headers
    # are unnecessary for yt-dlp and have caused extract regressions.
    supported_headers = (
        "Referer", "User-Agent", "Origin",
        "Accept", "Accept-Language",
    )

    for header_name in supported_headers:
        value = headers.get(header_name)
        if value:
            command.extend(["--add-header", f"{header_name}:{value}"])

    cookie = headers.get("Cookie")
    if include_cookie and cookie:
        command.extend(["--add-header", f"Cookie:{cookie}"])


def _append_proxy(command: list[str], proxy_url: str | None) -> None:
    if proxy_url:
        command.extend(["--proxy", proxy_url])


def _add_cookies_from_browser(command: list[str]) -> None:
    """Add --cookies-from-browser option if a supported browser is available."""
    import shutil
    import subprocess

    # Try browsers in order of preference
    browsers = ["chrome", "firefox", "edge", "safari", "brave"]
    for browser in browsers:
        if shutil.which(browser) or _is_browser_available(browser):
            command.extend(["--cookies-from-browser", browser])
            return


def _is_browser_available(browser: str) -> bool:
    """Check if browser cookies are available on macOS."""
    import platform
    if platform.system() != "Darwin":
        return False

    # Check macOS browser paths
    browser_paths = {
        "chrome": "~/Library/Application Support/Google/Chrome",
        "firefox": "~/Library/Application Support/Firefox",
        "edge": "~/Library/Application Support/Microsoft Edge",
        "safari": "~/Library/Safari",
        "brave": "~/Library/Application Support/BraveSoftware/Brave-Browser",
    }

    import os
    path = browser_paths.get(browser.lower())
    if path:
        expanded = os.path.expanduser(path)
        return os.path.exists(expanded)
    return False


def _finalize_attempt(
    label: str,
    command: list[str],
    page_url: str,
    proxy_url: str | None,
) -> DirectDownloadAttempt:
    _append_proxy(command, proxy_url)
    command.append(page_url)
    return DirectDownloadAttempt(label=label, command=command)


def build_direct_download_attempts(
    page_url: str,
    output_path: Path,
    headers: dict[str, str] | None = None,
    proxy_url: str | None = None,
    format_selector: str | None = None,
) -> list[DirectDownloadAttempt]:
    """按平台生成 yt-dlp 下载尝试链。"""
    platform = get_direct_download_platform(page_url)
    headers = _sanitize_headers_for_ytdlp(headers)

    # Auto-add Bilibili headers if URL is Bilibili
    if "bilibili.com" in page_url.lower() or "b23.tv" in page_url.lower():
        bilibili_headers = _build_bilibili_headers(page_url)
        bilibili_headers.update(headers)  # User headers override defaults
        headers = _sanitize_headers_for_ytdlp(bilibili_headers)

    # Auto-add YouTube headers (safe subset only)
    if platform == "youtube" or "youtube.com" in page_url.lower() or "youtu.be" in page_url.lower():
        youtube_headers = _build_youtube_headers()
        youtube_headers.update(headers)  # User headers override defaults
        headers = _sanitize_headers_for_ytdlp(youtube_headers)

    if platform is None:
        command = _build_base_command(output_path, format_selector=format_selector)
        _append_headers(command, headers, include_cookie=True)
        if "bilibili.com" in page_url.lower() or "b23.tv" in page_url.lower():
            _add_cookies_from_browser(command)
        return [_finalize_attempt("Generic yt-dlp fallback", command, page_url, proxy_url)]

    if platform == "youtube":
        attempts: list[DirectDownloadAttempt] = []
        selector = format_selector or "bv*+ba/b"

        # Default client first — newest yt-dlp exposes the full quality ladder here.
        command = _build_base_command(output_path, format_selector=selector)
        _append_headers(command, headers, include_cookie=False)
        attempts.append(_finalize_attempt("YouTube (default)", command, page_url, proxy_url))

        # Android fallback for bot / player-response issues.
        command = _build_base_command(output_path, format_selector=selector)
        _append_headers(command, headers, include_cookie=False)
        command.extend(["--extractor-args", "youtube:player_client=android"])
        attempts.append(_finalize_attempt("YouTube (android client)", command, page_url, proxy_url))

        # iOS client fallback.
        command = _build_base_command(output_path, format_selector=selector)
        _append_headers(command, headers, include_cookie=False)
        command.extend(["--extractor-args", "youtube:player_client=ios"])
        attempts.append(_finalize_attempt("YouTube (ios client)", command, page_url, proxy_url))

        # Cookies-from-browser as last resort for age-gated / bot challenges.
        command = _build_base_command(output_path, format_selector=selector)
        _append_headers(command, headers, include_cookie=True)
        _add_cookies_from_browser(command)
        attempts.append(_finalize_attempt("YouTube (browser cookies)", command, page_url, proxy_url))

        return attempts

    # For Bilibili, add cookies-from-browser to bypass HTTP 412 (only if no manual cookie provided)
    if platform == "bilibili":
        command = _build_base_command(output_path, format_selector=format_selector)
        _append_headers(command, headers, include_cookie=True)
        if not headers.get("Cookie"):
            _add_cookies_from_browser(command)
        return [_finalize_attempt("Bilibili direct download", command, page_url, proxy_url)]

    attempts = []
    for label, api_mode in (
        ("Twitter/X GraphQL API", "graphql"),
        ("Twitter/X legacy API", "legacy"),
        ("Twitter/X syndication API", "syndication"),
    ):
        command = _build_base_command(output_path, format_selector=format_selector)
        _append_headers(command, headers, include_cookie=False)
        command.extend(["--extractor-args", f"twitter:api={api_mode}"])
        attempts.append(_finalize_attempt(label, command, page_url, proxy_url))

    if headers.get("Cookie"):
        command = _build_base_command(output_path, format_selector=format_selector)
        _append_headers(command, headers, include_cookie=True)
        attempts.append(
            _finalize_attempt("Twitter/X with explicit Cookie header", command, page_url, proxy_url)
        )

    return attempts


class DirectDownloader:
    """使用 yt-dlp 直接下载 YouTube/Twitter 等平台的视频"""

    def __init__(
        self,
        headers: dict[str, str] | None = None,
        timeout: int = 300,
        ffmpeg_bin: str | None = None,
        use_proxy: bool = True,
        proxy_url: str | None = None,
    ) -> None:
        self.headers = _sanitize_headers_for_ytdlp(headers)
        self.timeout = timeout
        self.ffmpeg_bin = ffmpeg_bin or _ffmpeg_cmd()
        self.use_proxy = use_proxy
        if proxy_url:
            self.proxy_url = proxy_url
        elif use_proxy:
            self.proxy_url = _detect_local_proxy_url()
        else:
            self.proxy_url = None

    def download(
        self,
        page_url: str,
        output_dir: str | Path,
        output_name: str,
        progress_callback=None,
        cancel_event: threading.Event | None = None,
        format_height: int | None = None,
        format_selector: str | None = None,
    ) -> DownloadArtifacts:
        """使用 yt-dlp 下载视频"""
        output_dir = Path(output_dir)
        output_dir.mkdir(parents=True, exist_ok=True)

        selector = format_selector or format_selector_for_height(format_height)
        output_path = output_dir / f"{output_name}.mp4"
        attempts = build_direct_download_attempts(
            page_url,
            output_path,
            headers=self.headers,
            proxy_url=self.proxy_url,
            format_selector=selector,
        )
        # native host 进程没有 shell PATH，yt-dlp 常找不到 ffmpeg，导致 DASH 流（Bilibili 等）
        # 下载了分离的 video+audio 却无法合并。显式把 ffmpeg 所在目录交给 yt-dlp。
        if self.ffmpeg_bin:
            ffmpeg_dir = os.path.dirname(self.ffmpeg_bin)
            for attempt in attempts:
                # Insert before trailing page URL.
                attempt.command[-1:-1] = ["--ffmpeg-location", ffmpeg_dir]

        if progress_callback:
            if format_height and format_height > 0:
                progress_callback("download", 0, 100, f"目标清晰度: {int(format_height)}p")
            if self.proxy_url:
                progress_callback("download", 0, 100, f"使用代理: {self.proxy_url}")
            elif not self.use_proxy:
                progress_callback("download", 0, 100, "代理已关闭，直连下载")

        errors: list[str] = []

        for index, attempt in enumerate(attempts, start=1):
            if progress_callback:
                progress_callback(
                    "download",
                    0,
                    100,
                    f"启动 yt-dlp（{attempt.label}，第 {index}/{len(attempts)} 次尝试）",
                )

            try:
                final_path = self._run_attempt(
                    attempt.command,
                    output_dir,
                    output_name,
                    progress_callback=progress_callback,
                    cancel_event=cancel_event,
                )
            except RuntimeError as exc:
                errors.append(f"{attempt.label}: {exc}")
                if index < len(attempts) and progress_callback:
                    progress_callback(
                        "download",
                        0,
                        100,
                        f"{attempt.label} 失败，切换下一种提取方式",
                    )
                continue

            if progress_callback:
                progress_callback("download", 100, 100, "下载完成")
            return DownloadArtifacts(final_path=final_path)

        raise RuntimeError("yt-dlp 下载失败: " + " | ".join(errors))

    def _build_subprocess_env(self) -> dict[str, str]:
        """Clear inherited shell proxies so only explicit --proxy is used."""
        return _build_subprocess_env(self.proxy_url)

    def _run_attempt(
        self,
        command: list[str],
        output_dir: Path,
        output_name: str,
        progress_callback=None,
        cancel_event: threading.Event | None = None,
    ) -> Path:
        process = subprocess.Popen(
            command,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
            env=self._build_subprocess_env(),
        )

        last_percent = 0
        error_lines: list[str] = []
        assert process.stdout is not None
        for line in process.stdout:
            if cancel_event and cancel_event.is_set():
                process.terminate()
                raise RuntimeError("任务已取消")

            line_stripped = line.strip()

            # Collect error messages (lines with ERROR:)
            if "ERROR:" in line_stripped or "error" in line_stripped.lower():
                error_lines.append(line_stripped)

            if "%" not in line:
                continue
            try:
                percent_str = line.split("%")[0].strip().split()[-1]
                percent = float(percent_str)
            except (ValueError, IndexError):
                continue

            if percent <= last_percent:
                continue

            last_percent = int(percent)
            if progress_callback:
                progress_callback("download", last_percent, 100, line_stripped)

        process.wait()
        if process.returncode != 0:
            error_detail = " | ".join(error_lines[-3:]) if error_lines else f"返回码: {process.returncode}"
            raise RuntimeError(error_detail)

        output_path = output_dir / f"{output_name}.mp4"
        if output_path.exists():
            return output_path

        possible_files = list(output_dir.glob(f"{output_name}.*"))
        if possible_files:
            return possible_files[0]

        raise RuntimeError("下载完成后未找到输出文件")
