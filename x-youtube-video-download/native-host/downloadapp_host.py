#!/Users/kyren/workspace/chrome-plugins-v1/x-youtube-video-download/native-host/.venv/bin/python
"""DownloadApp Native Messaging Host for Chrome Extension.

Communicates with the Chrome extension via stdin/stdout using Chrome's native
messaging protocol: each message is a 4-byte little-endian length prefix
followed by UTF-8 encoded JSON.

All dependencies are self-contained within this directory.
"""

from __future__ import annotations

import json
import os
import struct
import sys
import threading
import time


def _check_python_version() -> str | None:
    """Return error message if Python is too old, otherwise None."""
    if sys.version_info < (3, 10):
        return (
            f"Python {sys.version_info.major}.{sys.version_info.minor} 不受支持，"
            f"需要 Python 3.10 或更高版本。"
        )
    return None


_PYTHON_VERSION_ERROR = _check_python_version()

# Add native-host directory to path so we can import core modules.
# The host lives at <native-host>/downloadapp_host.py and core/ is at <native-host>/core/.
_NATIVE_HOST_DIR = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
if _NATIVE_HOST_DIR not in sys.path:
    sys.path.insert(0, _NATIVE_HOST_DIR)

# Lazy imports so missing dependencies don't crash the host before it can report errors
_core_import_error: str | None = _PYTHON_VERSION_ERROR
try:
    if _PYTHON_VERSION_ERROR is None:
        from core.direct_downloader import DirectDownloader, _ffmpeg_cmd, list_direct_formats
        from core.downloader import HlsDownloader
        from core.image_downloader import ImageDownloader
        from core.merge import build_mux_command, run_command
        from core.models import ProbeCandidate
        from core.probe import probe_page
except Exception as _exc:
    _core_import_error = str(_exc)
    DirectDownloader = None  # type: ignore[misc,assignment]
    list_direct_formats = None  # type: ignore[misc,assignment]
    HlsDownloader = None  # type: ignore[misc,assignment]
    ImageDownloader = None  # type: ignore[misc,assignment]
    build_mux_command = None  # type: ignore[misc,assignment]
    run_command = None  # type: ignore[misc,assignment]
    _ffmpeg_cmd = None  # type: ignore[misc,assignment]
    ProbeCandidate = None  # type: ignore[misc,assignment]
    probe_page = None  # type: ignore[misc,assignment]


def send_message(msg: dict) -> None:
    """Send a JSON message to Chrome via stdout."""
    encoded = json.dumps(msg, ensure_ascii=False).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(encoded)))
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.flush()


def read_message() -> dict | None:
    """Read a JSON message from Chrome via stdin."""
    raw_length = sys.stdin.buffer.read(4)
    if not raw_length:
        return None
    length = struct.unpack("<I", raw_length)[0]
    raw = sys.stdin.buffer.read(length).decode("utf-8")
    return json.loads(raw)


def _is_valid_http_url(url: str) -> bool:
    """Check if a string is a valid HTTP/HTTPS URL."""
    if not url or not isinstance(url, str):
        return False
    try:
        from urllib.parse import urlparse
        parsed = urlparse(url)
        return parsed.scheme in ("http", "https") and bool(parsed.netloc)
    except Exception:
        return False



def _host_matches(host: str, domains: tuple[str, ...]) -> bool:
    return any(host == domain or host.endswith("." + domain) for domain in domains)


def _is_direct_platform_page(url: str) -> bool:
    """YouTube / X / Bilibili should use page URL + yt-dlp, not sniffed CDN fragments."""
    try:
        from urllib.parse import urlparse
        host = (urlparse(url).hostname or "").lower().removeprefix("www.")
        return _host_matches(
            host,
            (
                "youtube.com",
                "youtu.be",
                "x.com",
                "twitter.com",
                "bilibili.com",
                "b23.tv",
            ),
        )
    except Exception:
        return False

class Host:
    def __init__(self) -> None:
        self._send_lock = threading.Lock()
        # 串行化：同一时刻只跑一个下载任务，避免两个任务共用进度条/取消信号。
        self._active_task_id: str | None = None
        self._active_thread: threading.Thread | None = None
        self._active_cancel: threading.Event | None = None

    def _safe_send(self, msg: dict) -> None:
        with self._send_lock:
            send_message(msg)

    def _set_cancel(self) -> None:
        # 只取消当前活动任务（每个任务有独立的 cancel_event）。
        if self._active_cancel is not None:
            self._active_cancel.set()

    def _progress_callback(self, task_id: str, stage: str, current: int, total: int, message: str = "") -> None:
        self._safe_send({
            "type": "progress",
            "task_id": task_id,
            "stage": stage,
            "current": current,
            "total": total,
            "message": message,
        })

    def _post_process_merge(self, artifacts: dict, output_dir: str, output_name: str) -> dict:
        """下载后处理：如果产生了分离的视频(.mp4)和音频(.m4a)，用 ffmpeg 合二为一。

        当 final_path 不存在或指向一个分离轨道文件时（比如 yt-dlp 合并失败），
        自动在输出目录查找匹配的音视频文件并合并。
        """
        if build_mux_command is None or run_command is None:
            return artifacts

        from pathlib import Path

        final_path_str = artifacts.get("final_path", "")
        if not final_path_str:
            return artifacts

        final_path = Path(final_path_str)
        output_dir_path = Path(output_dir)
        merged_path = output_dir_path / f"{output_name}.mp4"

        # final_path 已是合并产物（与合并目标同名且存在、大小合理）→ 视为完成，避免重复合并。
        if final_path.resolve() == merged_path.resolve() and final_path.exists() and final_path.stat().st_size > 1024 * 100:
            return artifacts

        ffmpeg = _ffmpeg_cmd() if _ffmpeg_cmd else "ffmpeg"

        # 方案二优先：扫描分离的视频(.mp4/.m4s) + 音频(.m4a)，显式合并。
        # 覆盖 yt-dlp 未合并的情况（native host 无 ffmpeg PATH、或合并失败只留下分离文件）。
        mp4_files = sorted(output_dir_path.glob(f"{output_name}*.mp4")) + sorted(output_dir_path.glob(f"{output_name}*.m4s"))
        m4a_files = sorted(output_dir_path.glob(f"{output_name}*.m4a"))
        mp4_files = [f for f in mp4_files if f.resolve() != merged_path.resolve()]
        m4a_files = [f for f in m4a_files if f.resolve() != merged_path.resolve()]

        if mp4_files and m4a_files:
            best_video = max(mp4_files, key=lambda f: f.stat().st_size)
            best_audio = max(m4a_files, key=lambda f: f.stat().st_size)
            self._progress_callback("merge", 0, 100, f"合并: {best_video.name} + {best_audio.name}")
            try:
                run_command(build_mux_command(best_video, best_audio, merged_path, ffmpeg_bin=ffmpeg))
                return {
                    "final_path": str(merged_path),
                    "video_path": str(best_video),
                    "audio_path": str(best_audio),
                }
            except Exception:
                pass

        # 方案一：artifacts 中已显式给出 video_path + audio_path（HlsDownloader/DASH 返回）。
        video_path_str = artifacts.get("video_path")
        audio_path_str = artifacts.get("audio_path")
        if video_path_str and audio_path_str:
            vp = Path(video_path_str)
            ap = Path(audio_path_str)
            if vp.exists() and ap.exists() and vp != ap:
                self._progress_callback("merge", 0, 100, f"合并: {vp.name} + {ap.name}")
                try:
                    run_command(build_mux_command(vp, ap, merged_path, ffmpeg_bin=ffmpeg))
                    return {
                        "final_path": str(merged_path),
                        "video_path": str(vp),
                        "audio_path": str(ap),
                    }
                except Exception:
                    pass

        # 兜底：无任何可合并的分离轨道，原样返回（可能是单轨视频或直链 mp4）。
        return artifacts

    def _handle_probe(self, msg: dict) -> dict:
        if _core_import_error:
            return {"type": "error", "message": f"核心模块加载失败: {_core_import_error}"}

        page_url = msg.get("page_url", "")
        headers = msg.get("headers") or {}

        # Attempt to use JS renderer if available; otherwise skip it
        js_renderer = None
        try:
            from core.js_runtime import run_js_renderer
            js_renderer = run_js_renderer
        except Exception:
            pass

        result = probe_page(page_url, headers=headers, js_renderer=js_renderer)

        # Convert dataclasses to plain dicts for JSON serialization
        candidates = []
        for c in result.candidates:
            candidates.append({
                "url": c.url,
                "kind": c.kind,
                "score": c.score,
                "width": c.width,
                "height": c.height,
                "bandwidth": c.bandwidth,
                "duration": c.duration,
                "source": c.source,
                "has_drm": c.has_drm,
                "drm_types": c.drm_types,
                "note": c.note,
            })

        return {
            "type": "result",
            "cmd": "probe",
            "candidates": candidates,
            "logs": result.logs,
        }

    def _handle_list_formats(self, msg: dict) -> dict:
        if _core_import_error:
            return {"type": "error", "message": f"核心模块加载失败: {_core_import_error}"}
        if list_direct_formats is None:
            return {"type": "error", "message": "DirectDownloader 模块不可用"}

        page_url = msg.get("page_url") or (msg.get("request") or {}).get("page_url") or ""
        if not _is_valid_http_url(page_url):
            return {"type": "error", "message": f"页面地址无效: {str(page_url)[:100]}"}

        req = msg.get("request") or {}
        headers = msg.get("headers") or req.get("headers") or {}
        use_proxy = msg.get("use_proxy", req.get("use_proxy", True))
        try:
            info = list_direct_formats(page_url, headers=headers, use_proxy=bool(use_proxy))
        except Exception as exc:
            return {"type": "error", "message": f"获取清晰度失败: {exc}"}

        return {
            "type": "result",
            "cmd": "list_formats",
            "page_url": page_url,
            "title": info.get("title") or "",
            "id": info.get("id") or "",
            "qualities": info.get("qualities") or [],
            "best_height": info.get("best_height") or 0,
        }


    def _do_download(self, msg: dict, task_id: str, cancel_event: threading.Event) -> dict:
        if _core_import_error:
            return {"type": "error", "message": f"核心模块加载失败: {_core_import_error}"}

        req = msg.get("request", {})
        candidate_data = req.get("candidate", {})
        url = candidate_data.get("url", "")
        page_url = req.get("page_url", "")

        if not _is_valid_http_url(url):
            return {"type": "error", "message": f"下载地址无效或不是 HTTP/HTTPS URL: {url[:100]}"}
        if page_url and not _is_valid_http_url(page_url):
            return {"type": "error", "message": f"页面地址无效: {page_url[:100]}"}

        candidate = ProbeCandidate(
            url=url,
            kind=candidate_data.get("kind", ""),
            score=candidate_data.get("score", 0),
            width=candidate_data.get("width"),
            height=candidate_data.get("height"),
            bandwidth=candidate_data.get("bandwidth"),
            duration=candidate_data.get("duration"),
            source=candidate_data.get("source"),
            has_drm=candidate_data.get("has_drm", False),
            drm_types=candidate_data.get("drm_types", []),
            note=candidate_data.get("note", ""),
        )

        output_dir = req.get("output_dir") or os.path.expanduser("~/Downloads/downloadapp-chrome")
        output_name = req.get("output_name") or "output"
        headers = req.get("headers") or {}

        os.makedirs(output_dir, exist_ok=True)

        use_proxy = req.get("use_proxy", True)

        # 把 task_id 注入进度回调，使前端能区分不同任务的进度。
        def progress_callback(stage: str, current: int, total: int, message: str = "") -> None:
            self._progress_callback(task_id, stage, current, total, message)

        # Images always use ImageDownloader even on YouTube/X/Bilibili pages.
        if candidate.kind == "image":
            if ImageDownloader is None:
                return {"type": "error", "message": "ImageDownloader 模块不可用"}
            downloader = ImageDownloader(headers=headers, use_proxy=use_proxy)
            artifacts = downloader.download(
                candidate.url,
                output_dir,
                output_name,
                progress_callback=progress_callback,
                cancel_event=cancel_event,
            )
            return {
                "type": "result",
                "cmd": "download",
                "artifacts": {
                    "final_path": str(artifacts.final_path),
                    "video_path": None,
                    "audio_path": None,
                },
            }

        # Prefer DirectDownloader for YouTube/X/Bilibili even if the candidate is a sniffed CDN URL.
        force_direct = candidate.kind == "direct_download" or _is_direct_platform_page(page_url)
        if force_direct:
            format_height = req.get("format_height") or req.get("quality_height")
            try:
                format_height = int(format_height) if format_height not in (None, "") else None
            except (TypeError, ValueError):
                format_height = None

            downloader = DirectDownloader(headers=headers, use_proxy=use_proxy)
            artifacts = downloader.download(
                page_url or candidate.url,
                output_dir,
                output_name,
                progress_callback=progress_callback,
                cancel_event=cancel_event,
                format_height=format_height,
            )
        else:
            downloader = HlsDownloader(headers=headers, use_proxy=use_proxy)
            artifacts = downloader.download_from_candidate(
                candidate,
                output_dir,
                output_name,
                progress_callback=progress_callback,
                cancel_event=cancel_event,
                cleanup=True,
            )

        result_artifacts = self._post_process_merge(
            {
                "final_path": str(artifacts.final_path),
                "video_path": str(artifacts.video_path) if artifacts.video_path else None,
                "audio_path": str(artifacts.audio_path) if artifacts.audio_path else None,
            },
            output_dir,
            output_name,
        )
        return {
            "type": "result",
            "cmd": "download",
            "artifacts": result_artifacts,
        }

    def _handle_download(self, msg: dict) -> None:
        """Run download in a background thread so the host can still read messages (e.g. cancel).

        串行化：若已有任务在跑，直接拒绝新任务，避免两个任务共用进度条与取消信号。
        """
        if self._active_task_id is not None and self._active_thread is not None and self._active_thread.is_alive():
            self._safe_send({
                "type": "error",
                "task_id": msg.get("task_id"),
                "message": "已有下载任务正在进行，请等待当前任务完成后再发起新的下载。",
            })
            return

        task_id = msg.get("task_id") or f"{int(time.time()*1000)}-{os.getpid()}"
        cancel_event = threading.Event()

        def target() -> None:
            try:
                result = self._do_download(msg, task_id, cancel_event)
                result["task_id"] = task_id
                self._safe_send(result)
            except Exception as exc:
                self._safe_send({"type": "error", "task_id": task_id, "message": str(exc)})
            finally:
                self._active_task_id = None
                self._active_thread = None
                self._active_cancel = None

        self._active_task_id = task_id
        self._active_cancel = cancel_event
        self._active_thread = threading.Thread(target=target, daemon=True)
        self._active_thread.start()

    def run(self) -> None:
        while True:
            msg = read_message()
            if msg is None:
                break

            cmd = msg.get("cmd")
            try:
                if cmd == "probe":
                    result = self._handle_probe(msg)
                    self._safe_send(result)
                elif cmd == "list_formats":
                    result = self._handle_list_formats(msg)
                    self._safe_send(result)
                elif cmd == "download":
                    self._handle_download(msg)
                elif cmd == "cancel":
                    self._set_cancel()
                    self._safe_send({
                        "type": "result",
                        "cmd": "cancel",
                        "task_id": self._active_task_id,
                        "success": True,
                    })
                else:
                    self._safe_send({"type": "error", "message": f"未知命令: {cmd}"})
            except Exception as exc:
                self._safe_send({"type": "error", "message": str(exc)})


if __name__ == "__main__":
    host = Host()
    host.run()
