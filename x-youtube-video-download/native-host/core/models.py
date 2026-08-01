from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path


@dataclass(slots=True)
class SegmentKey:
    method: str
    uri: str
    iv: str | None = None


@dataclass(slots=True)
class Segment:
    index: int
    url: str
    duration: float = 0.0
    key: SegmentKey | None = None


@dataclass(slots=True)
class MediaTrack:
    type: str
    group_id: str
    name: str
    url: str
    default: bool = False
    autoselect: bool = False
    language: str | None = None


@dataclass(slots=True)
class VariantStream:
    url: str
    bandwidth: int = 0
    width: int | None = None
    height: int | None = None
    audio_group: str | None = None
    codecs: str | None = None


@dataclass(slots=True)
class MediaPlaylist:
    url: str
    segments: list[Segment]
    media_sequence: int = 0
    target_duration: float | None = None

    @property
    def duration(self) -> float:
        return sum(segment.duration for segment in self.segments)


@dataclass(slots=True)
class MasterPlaylist:
    url: str
    variants: list[VariantStream] = field(default_factory=list)
    audio_tracks: list[MediaTrack] = field(default_factory=list)


@dataclass(slots=True)
class ProbeCandidate:
    url: str
    kind: str
    score: float = 0.0
    width: int | None = None
    height: int | None = None
    bandwidth: int | None = None
    duration: float | None = None
    source: str | None = None
    master_playlist: MasterPlaylist | None = None
    video_playlist: MediaPlaylist | None = None
    audio_playlist: MediaPlaylist | None = None
    dash_manifest: DashManifest | None = None
    m4s_segments: list[M4SSegment] = field(default_factory=list)
    drm_types: list[str] = field(default_factory=list)
    has_drm: bool = False
    note: str = ""


@dataclass(slots=True)
class ProbeResult:
    page_url: str
    candidates: list[ProbeCandidate]
    logs: list[str] = field(default_factory=list)


@dataclass(slots=True)
class DownloadRequest:
    page_url: str
    resource_url: str
    output_dir: str
    output_name: str
    headers: dict[str, str] = field(default_factory=dict)
    candidate: ProbeCandidate | None = None


@dataclass(slots=True)
class DownloadPlan:
    output_stem: str
    video_playlist_url: str | None = None
    audio_playlist_url: str | None = None
    video_playlist: MediaPlaylist | None = None
    audio_playlist: MediaPlaylist | None = None
    video_representation: DashRepresentation | None = None
    audio_representation: DashRepresentation | None = None


@dataclass(slots=True)
class ProgressUpdate:
    stage: str
    current: int
    total: int
    message: str = ""


@dataclass(slots=True)
class DownloadArtifacts:
    final_path: Path
    video_path: Path | None = None
    audio_path: Path | None = None


# DASH/M4S models
@dataclass(slots=True)
class DashRepresentation:
    id: str
    mime_type: str
    bandwidth: int
    width: int | None = None
    height: int | None = None
    base_url: str = ""
    segment_template: str = ""
    initialization: str | None = None
    start_number: int = 1
    segment_count: int = 0
    codecs: str | None = None
    frame_rate: float | None = None


@dataclass(slots=True)
class DashAdaptationSet:
    id: str
    mime_type: str
    content_type: str  # 'video' or 'audio'
    lang: str | None = None
    representations: list[DashRepresentation] = field(default_factory=list)


@dataclass(slots=True)
class DashManifest:
    url: str
    duration: float | None = None
    adaptation_sets: list[DashAdaptationSet] = field(default_factory=list)
    is_live: bool = False
    min_buffer_time: float | None = None


@dataclass(slots=True)
class M4SSegment:
    index: int
    url: str
    duration: float = 0.0
    key: SegmentKey | None = None
