# core/extractors/youtube.py
from __future__ import annotations

from core.extractors.base import BaseExtractor
from core.models import ProbeCandidate


class YouTubeExtractor(BaseExtractor):
    name = "youtube"
    supported_domains = ["youtube.com", "youtu.be"]

    def extract(self, url: str, headers: dict | None = None) -> dict:
        """
        Extract YouTube video info.
        Returns minimal info - actual download uses yt-dlp.
        """
        return {
            "platform": "youtube",
            "url": url,
            "candidates": [
                ProbeCandidate(
                    url=url,
                    kind="direct_download",
                    source="youtube",
                    note="使用 yt-dlp 下载 (YouTube)",
                )
            ],
            "requires_ytdlp": True,
        }
