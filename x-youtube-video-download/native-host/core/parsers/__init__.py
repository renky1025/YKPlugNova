# core/parsers/__init__.py
from core.parsers.dash import parse_mpd, is_mpd_manifest

__all__ = ["parse_mpd", "is_mpd_manifest"]
