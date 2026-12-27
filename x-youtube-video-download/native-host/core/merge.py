from __future__ import annotations

import subprocess
from pathlib import Path
from typing import Iterable


def write_concat_list(list_path: Path, segment_files: Iterable[Path]) -> Path:
    list_path.parent.mkdir(parents=True, exist_ok=True)
    lines = [f"file '{segment_file.resolve()}'\n" for segment_file in segment_files]
    list_path.write_text("".join(lines), encoding="utf-8")
    return list_path


def _looks_like_media_bytes(data: bytes) -> bool:
    if not data:
        return False
    head = data[:64]
    return (
        head[:4] == b"ftyp"
        or head[4:8] == b"ftyp"  # ISO BMFF often starts with size then ftyp
        or head[:3] == b"ID3"
        or head[:4] in (b"OggS", b"\x1aE\xdf\xa3")
        or head[:3] == b"FLV"
        or head[:1] == b"G"  # MPEG-TS sync
        or head[:4] == b"fLaC"
        or head[:4] == b"RIFF"
        or b"ftyp" in head[:32]
    )


def validate_concat_segments(segment_files: Iterable[Path]) -> list[Path]:
    """Reject empty / non-media segments before ffmpeg concat.

    ffmpeg exit 183 maps to "Invalid data found when processing input" when a
    listed segment is empty or not a media container.
    """
    files = list(segment_files)
    if not files:
        raise RuntimeError("没有可合并的分片")

    bad: list[str] = []
    valid: list[Path] = []
    for path in files:
        if not path.exists():
            bad.append(f"{path.name} (missing)")
            continue
        size = path.stat().st_size
        if size <= 0:
            bad.append(f"{path.name} (empty)")
            continue
        sample = path.read_bytes()[:96]
        head = sample.lstrip().lower()
        if (
            head.startswith(b"<!doctype")
            or head.startswith(b"<html")
            or head.startswith(b"<?xml")
            or b"<title>" in head
        ):
            bad.append(f"{path.name} (html/error page)")
            continue
        if not _looks_like_media_bytes(sample):
            bad.append(f"{path.name} (non-media, {size} bytes)")
            continue
        valid.append(path)

    if bad:
        preview = ", ".join(bad[:8])
        more = f" …(+{len(bad) - 8})" if len(bad) > 8 else ""
        raise RuntimeError(
            f"分片校验失败: {len(bad)}/{len(files)} 个无效分片 → {preview}{more}"
        )
    return valid


def build_concat_command(
    list_path: Path,
    output_path: Path,
    ffmpeg_bin: str = "ffmpeg",
    apply_audio_bsf: bool | None = None,
) -> list[str]:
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
    # Only apply AAC bitstream filter on audio tracks. Blindly attaching
    # `-bsf:a aac_adtstoasc` to video-only concat is unnecessary and confusing.
    if apply_audio_bsf is None:
        stem = output_path.stem.lower()
        apply_audio_bsf = output_path.suffix.lower() == ".m4a" or "audio" in stem
    if apply_audio_bsf:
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
    try:
        return subprocess.run(command, check=True, capture_output=True, text=True)
    except subprocess.CalledProcessError as exc:
        detail = ((exc.stderr or "") or (exc.stdout or "")).strip() or "no ffmpeg output"
        if len(detail) > 800:
            detail = detail[-800:]
        raise RuntimeError(f"ffmpeg failed (exit {exc.returncode}): {detail}") from exc
