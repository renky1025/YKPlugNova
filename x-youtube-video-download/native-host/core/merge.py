from __future__ import annotations

import subprocess
from pathlib import Path
from typing import Iterable


def write_concat_list(list_path: Path, segment_files: Iterable[Path]) -> Path:
    list_path.parent.mkdir(parents=True, exist_ok=True)
    lines = [f"file '{segment_file.resolve()}'\n" for segment_file in segment_files]
    list_path.write_text("".join(lines), encoding="utf-8")
    return list_path


def build_concat_command(list_path: Path, output_path: Path, ffmpeg_bin: str = "ffmpeg") -> list[str]:
    command = [
        ffmpeg_bin,
        "-hide_banner",
        "-loglevel",
        "warning",
        "-f",
        "concat",
        "-safe",
        "0",
        "-fflags",
        "+genpts",
        "-avoid_negative_ts",
        "make_zero",
        "-max_interleave_delta",
        "0",
        "-i",
        str(list_path),
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        "-y",
        str(output_path),
    ]
    if output_path.suffix.lower() in {".mp4", ".m4a"}:
        command[18:18] = ["-bsf:a", "aac_adtstoasc"]
    return command


def build_mux_command(
    video_path: Path,
    audio_path: Path,
    output_path: Path,
    ffmpeg_bin: str = "ffmpeg",
) -> list[str]:
    return [
        ffmpeg_bin,
        "-hide_banner",
        "-loglevel",
        "warning",
        "-fflags",
        "+genpts",
        "-avoid_negative_ts",
        "make_zero",
        "-i",
        str(video_path),
        "-i",
        str(audio_path),
        "-map",
        "0:v:0",
        "-map",
        "1:a:0",
        "-c:v",
        "copy",
        "-c:a",
        "aac",
        "-af",
        "aresample=async=1:first_pts=0",
        "-ar",
        "48000",
        "-b:a",
        "192k",
        "-shortest",
        "-movflags",
        "+faststart",
        "-y",
        str(output_path),
    ]


def run_command(command: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(command, check=True, capture_output=True, text=True)
