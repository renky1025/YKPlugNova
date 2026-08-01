# core/extractors/bilibili.py
from __future__ import annotations

import re

from core.extractors.base import BaseExtractor
from core.models import ProbeCandidate


class BilibiliExtractor(BaseExtractor):
    name = "bilibili"
    supported_domains = ["bilibili.com", "bilibili.tv", "b23.tv"]

    BV_PATTERN = re.compile(r"BV[0-9A-Za-z]{10}")

    def _extract_video_id(self, url: str) -> str | None:
        """Extract BV ID from Bilibili URL."""
        # Direct BV match
        match = self.BV_PATTERN.search(url)
        if match:
            return match.group(0)
        return None

    def extract(self, url: str, headers: dict | None = None) -> dict:
        """
        Extract Bilibili video streams.
        Bilibili uses M4S segments with DASH-like structure.
        """
        video_id = self._extract_video_id(url)
        if not video_id:
            return {"candidates": [], "error": "无法提取视频ID"}

        # Bilibili requires proper referer and UA
        request_headers = {
            "Referer": "https://www.bilibili.com",
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.0",
        }
        if headers:
            request_headers.update(headers)

        return {
            "platform": "bilibili",
            "video_id": video_id,
            "page_url": url,
            "candidates": [
                ProbeCandidate(
                    url=url,
                    kind="bilibili_dash",
                    source="bilibili",
                    note=f"B站视频 {video_id}",
                )
            ],
            "requires_special_headers": True,
            "headers": request_headers,
        }
