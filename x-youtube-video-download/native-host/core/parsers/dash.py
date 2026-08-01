# core/parsers/dash.py
from __future__ import annotations

import xml.etree.ElementTree as ET
from urllib.parse import urljoin

from core.models import DashAdaptationSet, DashManifest, DashRepresentation


def is_mpd_manifest(text: str) -> bool:
    """Check if text is a DASH MPD manifest."""
    text = text.strip()
    return text.startswith("<?xml") and "<MPD" in text


def _parse_duration(duration_str: str) -> float | None:
    """Parse ISO 8601 duration like PT120S to seconds."""
    if not duration_str:
        return None
    try:
        duration_str = duration_str.replace("PT", "")
        seconds = 0.0
        if "H" in duration_str:
            parts = duration_str.split("H")
            seconds += float(parts[0]) * 3600
            duration_str = parts[1]
        if "M" in duration_str:
            parts = duration_str.split("M")
            seconds += float(parts[0]) * 60
            duration_str = parts[1]
        if "S" in duration_str:
            seconds += float(duration_str.replace("S", ""))
        return seconds
    except (ValueError, IndexError):
        return None


def parse_mpd(text: str, base_url: str) -> DashManifest:
    """Parse DASH MPD manifest into DashManifest."""
    root = ET.fromstring(text)

    ns = {"mpd": "urn:mpeg:dash:schema:mpd:2011"}

    duration = None
    mpd_type = "static"

    # Handle namespace
    mpd_elem = root if root.tag.endswith("MPD") else root.find(".//{urn:mpeg:dash:schema:mpd:2011}MPD")
    if mpd_elem is None:
        mpd_elem = root

    duration_attr = mpd_elem.get("mediaPresentationDuration")
    if duration_attr:
        duration = _parse_duration(duration_attr)

    mpd_type = mpd_elem.get("type", "static")

    adaptation_sets = []

    # Find all AdaptationSets (with or without namespace)
    for elem in mpd_elem.iter():
        tag = elem.tag.split("}")[-1] if "}" in elem.tag else elem.tag
        if tag == "AdaptationSet":
            adaptation_set = _parse_adaptation_set(elem, base_url)
            if adaptation_set.representations:
                adaptation_sets.append(adaptation_set)

    return DashManifest(
        url=base_url,
        duration=duration,
        adaptation_sets=adaptation_sets,
        is_live=(mpd_type == "dynamic"),
    )


def _parse_adaptation_set(elem, base_url: str) -> DashAdaptationSet:
    """Parse an AdaptationSet element."""
    mime_type = elem.get("mimeType", "")
    content_type = elem.get("contentType", "")
    lang = elem.get("lang")
    adp_id = elem.get("id", "")

    representations = []

    for child in elem:
        tag = child.tag.split("}")[-1] if "}" in child.tag else child.tag
        if tag == "Representation":
            rep = _parse_representation(child, base_url, mime_type)
            representations.append(rep)

    return DashAdaptationSet(
        id=adp_id,
        mime_type=mime_type,
        content_type=content_type,
        lang=lang,
        representations=representations,
    )


def _parse_representation(elem, base_url: str, parent_mime_type: str) -> DashRepresentation:
    """Parse a Representation element."""
    rep_id = elem.get("id", "")
    bandwidth = int(elem.get("bandwidth", "0"))
    width = int(elem.get("width", "0")) or None
    height = int(elem.get("height", "0")) or None
    codecs = elem.get("codecs")
    frame_rate = elem.get("frameRate")

    base_url_path = ""
    init_segment = None
    segment_template = ""
    start_number = 1
    segment_count = 0

    for child in elem:
        tag = child.tag.split("}")[-1] if "}" in child.tag else child.tag

        if tag == "BaseURL":
            base_url_path = child.text or ""
        elif tag == "SegmentTemplate":
            segment_template = child.get("media", "")
            init_segment = child.get("initialization")
            start_number = int(child.get("startNumber", "1"))
            timescale = int(child.get("timescale", "1"))
            seg_duration = int(child.get("duration", "0"))
            if seg_duration and timescale:
                segment_count = int(1000 / (seg_duration / timescale))  # Rough estimate

    full_base_url = urljoin(base_url, base_url_path)

    return DashRepresentation(
        id=rep_id,
        mime_type=parent_mime_type,
        bandwidth=bandwidth,
        width=width,
        height=height,
        base_url=full_base_url,
        segment_template=segment_template,
        initialization=init_segment,
        start_number=start_number,
        segment_count=segment_count,
        codecs=codecs,
        frame_rate=float(frame_rate) if frame_rate else None,
    )
