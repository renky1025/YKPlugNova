# core/extractors/base.py
from abc import ABC, abstractmethod
from urllib.parse import urlparse


class BaseExtractor(ABC):
    name: str = ""
    supported_domains: list[str] = []

    def supports_domain(self, domain: str) -> bool:
        for supported in self.supported_domains:
            if domain == supported or domain.endswith(f".{supported}"):
                return True
        return False

    @abstractmethod
    def extract(self, url: str, headers: dict | None = None) -> dict:
        """Extract media URLs and metadata from page."""
        pass
