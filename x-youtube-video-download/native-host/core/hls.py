from __future__ import annotations

from urllib.parse import urljoin

from core.models import MasterPlaylist, MediaPlaylist, MediaTrack, Segment, SegmentKey, VariantStream


def resolve_url(base_url: str, target: str) -> str:
    return urljoin(base_url, target)


def parse_attribute_list(raw: str) -> dict[str, str]:
    attributes: dict[str, str] = {}
    for chunk in raw.split(","):
        if "=" not in chunk:
            continue
        key, value = chunk.split("=", 1)
        attributes[key.strip()] = value.strip().strip('"')
    return attributes


def is_master_playlist(text: str) -> bool:
    return "#EXT-X-STREAM-INF" in text


def parse_master_playlist(text: str, base_url: str) -> MasterPlaylist:
    text = text.lstrip("\ufeff")
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    playlist = MasterPlaylist(url=base_url)
    pending_variant: dict[str, str] | None = None

    for line in lines:
        if line.startswith("#EXT-X-MEDIA:"):
            attrs = parse_attribute_list(line.split(":", 1)[1])
            if attrs.get("TYPE") != "AUDIO" or "URI" not in attrs:
                continue
            playlist.audio_tracks.append(
                MediaTrack(
                    type="audio",
                    group_id=attrs.get("GROUP-ID", ""),
                    name=attrs.get("NAME", attrs.get("LANGUAGE", "audio")),
                    url=resolve_url(base_url, attrs["URI"]),
                    default=attrs.get("DEFAULT", "NO") == "YES",
                    autoselect=attrs.get("AUTOSELECT", "NO") == "YES",
                    language=attrs.get("LANGUAGE"),
                )
            )
            continue

        if line.startswith("#EXT-X-STREAM-INF:"):
            pending_variant = parse_attribute_list(line.split(":", 1)[1])
            continue

        if line.startswith("#"):
            continue

        if pending_variant is None:
            continue

        resolution = pending_variant.get("RESOLUTION", "")
        width: int | None = None
        height: int | None = None
        if "x" in resolution:
            raw_width, raw_height = resolution.split("x", 1)
            width = int(raw_width)
            height = int(raw_height)

        playlist.variants.append(
            VariantStream(
                url=resolve_url(base_url, line),
                bandwidth=int(pending_variant.get("BANDWIDTH", "0")),
                width=width,
                height=height,
                audio_group=pending_variant.get("AUDIO"),
                codecs=pending_variant.get("CODECS"),
            )
        )
        pending_variant = None

    return playlist


def parse_media_playlist(text: str, base_url: str) -> MediaPlaylist:
    text = text.lstrip("\ufeff")
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    media_sequence = 0
    target_duration: float | None = None
    segments: list[Segment] = []
    current_duration = 0.0
    current_key: SegmentKey | None = None

    for line in lines:
        if line.startswith("#EXT-X-TARGETDURATION:"):
            target_duration = float(line.split(":", 1)[1])
            continue

        if line.startswith("#EXT-X-MEDIA-SEQUENCE:"):
            media_sequence = int(line.split(":", 1)[1])
            continue

        if line.startswith("#EXT-X-KEY:"):
            attrs = parse_attribute_list(line.split(":", 1)[1])
            method = attrs.get("METHOD", "NONE")
            if method == "NONE":
                current_key = None
            elif "URI" in attrs:
                current_key = SegmentKey(
                    method=method,
                    uri=resolve_url(base_url, attrs["URI"]),
                    iv=attrs.get("IV"),
                )
            continue

        if line.startswith("#EXTINF:"):
            current_duration = float(line.split(":", 1)[1].split(",", 1)[0])
            continue

        if line.startswith("#"):
            continue

        segments.append(
            Segment(
                index=media_sequence + len(segments),
                url=resolve_url(base_url, line),
                duration=current_duration,
                key=current_key,
            )
        )
        current_duration = 0.0

    return MediaPlaylist(
        url=base_url,
        segments=segments,
        media_sequence=media_sequence,
        target_duration=target_duration,
    )


def choose_best_variant(playlist: MasterPlaylist) -> VariantStream | None:
    if not playlist.variants:
        return None
    return max(
        playlist.variants,
        key=lambda item: (
            item.bandwidth,
            (item.width or 0) * (item.height or 0),
        ),
    )


def choose_default_audio_track(
    playlist: MasterPlaylist,
    variant: VariantStream | None = None,
) -> MediaTrack | None:
    tracks = playlist.audio_tracks
    if variant is not None and variant.audio_group:
        tracks = [track for track in tracks if track.group_id == variant.audio_group]
    if not tracks:
        return None
    default_tracks = [track for track in tracks if track.default]
    if default_tracks:
        return default_tracks[0]
    return tracks[0]
