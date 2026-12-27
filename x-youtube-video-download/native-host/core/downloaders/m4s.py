# core/downloaders/m4s.py
from __future__ import annotations

import shutil
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from urllib.parse import urljoin

import requests

from core.direct_downloader import _ffmpeg_cmd
from core.merge import build_concat_command, run_command, validate_concat_segments
from core.models import DashRepresentation, M4SSegment


def build_segment_urls(rep: DashRepresentation) -> list[M4SSegment]:
    """Build list of M4S segment URLs from representation template."""
    segments = []

    if not rep.segment_template:
        return segments

    # Replace template variables
    template = rep.segment_template

    for i in range(rep.segment_count):
        seg_number = rep.start_number + i
        seg_url = template.replace("$Number$", str(seg_number))
        seg_url = seg_url.replace("$Number%02d$", f"{seg_number:02d}")
        seg_url = seg_url.replace("$Number%03d$", f"{seg_number:03d}")
        seg_url = seg_url.replace("$Number%04d$", f"{seg_number:04d}")

        full_url = urljoin(rep.base_url, seg_url)

        segments.append(M4SSegment(
            index=i,
            url=full_url,
            duration=4.0,  # Default segment duration
        ))

    return segments


class M4SDownloader:
    """Download M4S segments (used by Bilibili and other DASH-based platforms)."""

    def __init__(
        self,
        session: requests.Session | None = None,
        headers: dict[str, str] | None = None,
        timeout: int = 30,
        retries: int = 3,
        max_workers: int = 16,
        ffmpeg_bin: str | None = None,
    ) -> None:
        self.session = session or requests.Session()
        self.headers = headers or {}
        self.timeout = timeout
        self.retries = retries
        self.max_workers = max_workers
        self.ffmpeg_bin = ffmpeg_bin or _ffmpeg_cmd()

    def download_representation(
        self,
        rep: DashRepresentation,
        output_dir: Path,
        output_name: str,
        progress_callback=None,
        cancel_event: threading.Event | None = None,
    ) -> Path:
        """Download a single DASH representation (video or audio track)."""
        output_dir.mkdir(parents=True, exist_ok=True)

        segments = build_segment_urls(rep)
        if not segments:
            raise ValueError("无法构建分段 URL")

        track_dir = output_dir / f"{output_name}_segments"
        track_dir.mkdir(parents=True, exist_ok=True)

        try:
            completed = 0
            total = len(segments)

            def download_one(segment: M4SSegment) -> Path:
                if cancel_event and cancel_event.is_set():
                    raise RuntimeError("任务已取消")

                for _ in range(self.retries):
                    response = self.session.get(
                        segment.url,
                        headers=self.headers,
                        timeout=self.timeout,
                    )
                    if response.ok and response.content:
                        file_path = track_dir / f"{segment.index:05d}.m4s"
                        file_path.write_bytes(response.content)
                        return file_path
                raise RuntimeError(f"分段下载失败: {segment.url}")

            segment_files: list[Path] = []
            with ThreadPoolExecutor(max_workers=self.max_workers) as executor:
                futures = [executor.submit(download_one, seg) for seg in segments]
                for future in as_completed(futures):
                    file_path = future.result()
                    segment_files.append(file_path)
                    completed += 1
                    if progress_callback:
                        progress_callback(output_name, completed, total, str(file_path.name))

            segment_files.sort()
            segment_files = validate_concat_segments(segment_files)

            # Merge M4S files using ffmpeg concat
            is_audio = "audio" in (rep.mime_type or "") or "audio" in output_name
            ext = ".m4a" if is_audio else ".mp4"
            output_path = output_dir / f"{output_name}{ext}"

            # Create concat list file
            list_file = output_dir / f"{output_name}_concat.txt"
            with open(list_file, "w") as f:
                for seg_file in segment_files:
                    f.write(f"file '{seg_file.absolute()}'\n")

            # Run ffmpeg concat
            cmd = build_concat_command(
                list_file,
                output_path,
                ffmpeg_bin=self.ffmpeg_bin,
                apply_audio_bsf=is_audio,
            )
            run_command(cmd)
            # Cleanup temporary files
            shutil.rmtree(track_dir, ignore_errors=True)
            list_file.unlink(missing_ok=True)

            return output_path
        except Exception:
            # Cleanup on failure too
            shutil.rmtree(track_dir, ignore_errors=True)
            raise
