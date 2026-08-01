# core/drm.py
from __future__ import annotations

import re
from enum import Enum


class DRMType(Enum):
    NONE = "none"
    WIDEVINE = "widevine"
    PLAYREADY = "playready"
    FAIRPLAY = "fairplay"
    CENC = "cenc"
    UNKNOWN = "unknown"


# DRM detection patterns
DRM_PATTERNS = {
    DRMType.WIDEVINE: [
        r"widevine",
        r"pssh",
        r"urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed",
    ],
    DRMType.PLAYREADY: [
        r"playready",
        r"mspr:pro",
        r"mspr:proheader",
        r"urn:microsoft:playready",
    ],
    DRMType.FAIRPLAY: [
        r"fairplay",
        r"skd://",
        r"urn:uuid:94ce86fb-07ff-4f43-adb8-93d2fa968ca2",
    ],
    DRMType.CENC: [
        r"cenc",
        r'schemeIdUri="urn:mpeg:dash:mp4protection:2011"',
    ],
}


def detect_drm(content: str | bytes) -> list[DRMType]:
    """
    Detect DRM protection in manifest or response.
    Returns list of detected DRM types.
    """
    if isinstance(content, bytes):
        try:
            content = content.decode("utf-8", errors="ignore")
        except Exception:
            return [DRMType.UNKNOWN]

    content_lower = content.lower()
    detected = []

    for drm_type, patterns in DRM_PATTERNS.items():
        for pattern in patterns:
            if re.search(pattern, content_lower, re.IGNORECASE):
                detected.append(drm_type)
                break

    if not detected:
        detected.append(DRMType.NONE)

    return detected


def check_drm_status(url: str, headers: dict | None = None) -> dict:
    """
    Check DRM status of a URL.
    Returns dict with detected DRM types and whether content is downloadable.
    """
    import requests

    try:
        response = requests.get(url, headers=headers, timeout=15)
        response.raise_for_status()
        content = response.text

        drm_types = detect_drm(content)
        has_drm = DRMType.NONE not in drm_types

        return {
            "url": url,
            "has_drm": has_drm,
            "drm_types": [dt.value for dt in drm_types],
            "downloadable": not has_drm or DRMType.CENC in drm_types,
            "note": "受DRM保护" if has_drm else "无DRM保护",
        }
    except Exception as e:
        return {
            "url": url,
            "has_drm": False,
            "drm_types": [],
            "downloadable": False,
            "note": f"检测失败: {e}",
        }
