from __future__ import annotations

import threading
import warnings
from pathlib import Path
from urllib.parse import urlparse

import requests

from core.downloader import (
    _DEFAULT_BROWSER_HEADERS,
    _detect_local_proxy,
    _looks_like_html_error,
)
from core.models import DownloadArtifacts

_CONTENT_TYPE_EXT = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "image/avif": ".avif",
    "image/bmp": ".bmp",
    "image/x-ms-bmp": ".bmp",
    "image/heic": ".heic",
}

_URL_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif", ".bmp", ".heic"}


def detect_image_extension(data: bytes, content_type: str = "", url: str = "") -> str:
    """Detect real image extension from magic bytes, Content-Type, or URL."""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png"
    if data[:3] == b"\xff\xd8\xff":
        return ".jpg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return ".gif"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    if len(data) >= 12 and data[4:8] == b"ftyp":
        brand = data[8:12]
        if brand in (b"avif", b"avis"):
            return ".avif"
        if brand in (b"heic", b"heix", b"mif1"):
            return ".heic"
    if data.startswith(b"BM"):
        return ".bmp"

    ct = (content_type or "").split(";", 1)[0].strip().lower()
    if ct in _CONTENT_TYPE_EXT:
        return _CONTENT_TYPE_EXT[ct]

    try:
        path = urlparse(url).path.lower()
        suffix = Path(path).suffix
        if suffix in _URL_EXTS:
            return ".jpg" if suffix == ".jpeg" else suffix
    except Exception:
        pass

    return ".jpg"


def resolve_unique_path(output_dir: Path, stem: str, ext: str) -> Path:
    """Avoid overwriting existing image files by appending _1, _2, ..."""
    clean_stem = stem.strip().rstrip(".") or "image"
    candidate = output_dir / f"{clean_stem}{ext}"
    if not candidate.exists():
        return candidate
    index = 1
    while True:
        candidate = output_dir / f"{clean_stem}_{index}{ext}"
        if not candidate.exists():
            return candidate
        index += 1


class ImageDownloader:
    def __init__(
        self,
        session: requests.Session | None = None,
        headers: dict[str, str] | None = None,
        timeout: int = 30,
        proxies: dict[str, str] | None = None,
        use_proxy: bool = True,
    ) -> None:
        self.session = session or requests.Session()
        base_headers = dict(_DEFAULT_BROWSER_HEADERS)
        base_headers["Accept"] = "image/avif,image/webp,image/apng,image/*,*/*;q=0.8"
        if headers:
            base_headers.update(headers)
        self.headers = base_headers
        self.timeout = timeout

        self.session.trust_env = False
        if proxies is not None:
            self.session.proxies.update(proxies)
        elif use_proxy:
            detected = _detect_local_proxy()
            if detected:
                self.session.proxies.update(detected)

    def _get_once(self, url: str, headers: dict[str, str]) -> requests.Response:
        try:
            return self.session.get(url, headers=headers, timeout=self.timeout)
        except requests.exceptions.SSLError:
            warnings.warn(
                f"SSL verification failed for image {url[:80]!r}; retrying with verify=False",
                stacklevel=3,
            )
            return self.session.get(url, headers=headers, timeout=self.timeout, verify=False)

    def _get(self, url: str, headers: dict[str, str]) -> requests.Response:
        response = self._get_once(url, headers)
        if response.status_code == 403 and any(k.lower() == "referer" for k in headers):
            no_referer = {k: v for k, v in headers.items() if k.lower() != "referer"}
            if no_referer != headers:
                response = self._get_once(url, no_referer)
        return response

    def download(
        self,
        url: str,
        output_dir: str | Path,
        output_name: str,
        progress_callback=None,
        cancel_event: threading.Event | None = None,
    ) -> DownloadArtifacts:
        if cancel_event and cancel_event.is_set():
            raise RuntimeError("任务已取消")

        output_path_dir = Path(output_dir)
        output_path_dir.mkdir(parents=True, exist_ok=True)

        if progress_callback:
            progress_callback("image", 10, 100, f"下载图片: {output_name}")

        response = self._get(url, self.headers)
        if cancel_event and cancel_event.is_set():
            raise RuntimeError("任务已取消")

        if not response.ok:
            raise ValueError(f"图片下载失败 (HTTP {response.status_code}): {url}")

        data = response.content
        if not data:
            raise ValueError(f"图片响应为空: {url}")
        if _looks_like_html_error(data):
            raise ValueError("图片地址返回了网页错误页，可能触发了防盗链或登录限制")

        ext = detect_image_extension(data, response.headers.get("Content-Type", ""), url)
        # Strip duplicate image extension from output_name if caller already included it
        stem = output_name
        lower_stem = stem.lower()
        for known in _URL_EXTS:
            if lower_stem.endswith(known):
                stem = stem[: -len(known)]
                break

        final_path = resolve_unique_path(output_path_dir, stem, ext)
        final_path.write_bytes(data)

        if progress_callback:
            progress_callback("image", 100, 100, f"已保存: {final_path.name}")

        return DownloadArtifacts(final_path=final_path)
