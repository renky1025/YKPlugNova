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


def _build_base_command(output_path: Path) -> list[str]:
    return [
        _yt_dlp_cmd(),
        "--no-warnings",
        "--progress",
        "--newline",
        "--force-overwrites",
        "--user-agent",
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.0",
        "-f",
        "bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best",
        "-o",
        str(output_path),
        "--merge-output-format",
        "mp4",
    ]


def _build_youtube_headers() -> dict[str, str]:
    """Build headers that help bypass YouTube bot detection."""
    return {
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Accept-Encoding": "gzip, deflate, br",
        "Referer": "https://www.youtube.com/",
        "DNT": "1",
        "Connection": "keep-alive",
        "Upgrade-Insecure-Requests": "1",
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": "none",
        "Sec-Fetch-User": "?1",
        "Cache-Control": "max-age=0",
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


def _append_headers(
    command: list[str],
    headers: dict[str, str] | None,
    *,
    include_cookie: bool,
) -> None:
    if not headers:
        return

    # Headers that yt-dlp supports via --add-header
    supported_headers = (
        "Referer", "User-Agent", "Origin",
        "Accept", "Accept-Language", "Accept-Encoding",
        "DNT", "Connection", "Upgrade-Insecure-Requests",
        "Sec-Fetch-Dest", "Sec-Fetch-Mode", "Sec-Fetch-Site", "Sec-Fetch-User",
        "Cache-Control",
    )

    for header_name in supported_headers:
        value = headers.get(header_name)
        if value:
            command.extend(["--add-header", f"{header_name}:{value}"])

    cookie = headers.get("Cookie")
    if include_cookie and cookie:
        command.extend(["--add-header", f"Cookie:{cookie}"])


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


def build_direct_download_attempts(
    page_url: str,
    output_path: Path,
    headers: dict[str, str] | None = None,
) -> list[DirectDownloadAttempt]:
    """按平台生成 yt-dlp 下载尝试链。"""
    platform = get_direct_download_platform(page_url)
    headers = dict(headers or {})

    # Auto-add Bilibili headers if URL is Bilibili
    if "bilibili.com" in page_url.lower() or "b23.tv" in page_url.lower():
        bilibili_headers = _build_bilibili_headers(page_url)
        bilibili_headers.update(headers)  # User headers override defaults
        headers = bilibili_headers

    # Auto-add YouTube headers to bypass bot detection
    if platform == "youtube" or "youtube.com" in page_url.lower() or "youtu.be" in page_url.lower():
        youtube_headers = _build_youtube_headers()
        youtube_headers.update(headers)  # User headers override defaults
        headers = youtube_headers

    if platform is None:
        command = _build_base_command(output_path)
        _append_headers(command, headers, include_cookie=True)
        # For Bilibili, try cookies-from-browser
        if "bilibili.com" in page_url.lower() or "b23.tv" in page_url.lower():
            _add_cookies_from_browser(command)
        command.append(page_url)
        return [DirectDownloadAttempt(label="Generic yt-dlp fallback", command=command)]

    if platform == "youtube":
        command = _build_base_command(output_path)
        _append_headers(command, headers, include_cookie=True)
        command.append(page_url)
        return [DirectDownloadAttempt(label="YouTube (simple)", command=command)]

    # For Bilibili, add cookies-from-browser to bypass HTTP 412 (only if no manual cookie provided)
    if platform == "bilibili":
        command = _build_base_command(output_path)
        _append_headers(command, headers, include_cookie=True)
        if not headers.get("Cookie"):
            _add_cookies_from_browser(command)
        command.append(page_url)
        return [DirectDownloadAttempt(label="Bilibili direct download", command=command)]

    attempts: list[DirectDownloadAttempt] = []
    for label, api_mode in (
        ("Twitter/X GraphQL API", "graphql"),
        ("Twitter/X legacy API", "legacy"),
        ("Twitter/X syndication API", "syndication"),
    ):
        command = _build_base_command(output_path)
        _append_headers(command, headers, include_cookie=False)
        command.extend(["--extractor-args", f"twitter:api={api_mode}", page_url])
        attempts.append(DirectDownloadAttempt(label=label, command=command))

    if headers.get("Cookie"):
        command = _build_base_command(output_path)
        _append_headers(command, headers, include_cookie=True)
        command.append(page_url)
        attempts.append(
            DirectDownloadAttempt(
                label="Twitter/X with explicit Cookie header",
                command=command,
            )
        )

    return attempts


class DirectDownloader:
    """使用 yt-dlp 直接下载 YouTube/Twitter 等平台的视频"""

    def __init__(
        self,
        headers: dict[str, str] | None = None,
        timeout: int = 300,
        ffmpeg_bin: str | None = None,
    ) -> None:
        self.headers = headers or {}
        self.timeout = timeout
        self.ffmpeg_bin = ffmpeg_bin or _ffmpeg_cmd()

    def download(
        self,
        page_url: str,
        output_dir: str | Path,
        output_name: str,
        progress_callback=None,
        cancel_event: threading.Event | None = None,
    ) -> DownloadArtifacts:
        """使用 yt-dlp 下载视频"""
        output_dir = Path(output_dir)
        output_dir.mkdir(parents=True, exist_ok=True)

        output_path = output_dir / f"{output_name}.mp4"
        attempts = build_direct_download_attempts(page_url, output_path, headers=self.headers)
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

    def _run_attempt(
        self,
        command: list[str],
        output_dir: Path,
        output_name: str,
        progress_callback=None,
        cancel_event: threading.Event | None = None,
    ) -> Path:
        import subprocess
        import threading

        process = subprocess.Popen(
            command,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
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
