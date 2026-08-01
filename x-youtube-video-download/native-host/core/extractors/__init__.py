# core/extractors/__init__.py
from typing import Type
from urllib.parse import urlparse

from core.extractors.base import BaseExtractor
from core.extractors.youtube import YouTubeExtractor
from core.extractors.bilibili import BilibiliExtractor

_REGISTRY: list[Type[BaseExtractor]] = []


def register_extractor(extractor_class: Type[BaseExtractor]) -> None:
    _REGISTRY.append(extractor_class)


def get_extractor(url: str) -> BaseExtractor | None:
    domain = urlparse(url).netloc.lower()
    if domain.startswith("www."):
        domain = domain[4:]

    for extractor_class in _REGISTRY:
        extractor = extractor_class()
        if extractor.supports_domain(domain):
            return extractor
    return None


def extract(url: str, headers: dict | None = None) -> dict:
    extractor = get_extractor(url)
    if extractor:
        return extractor.extract(url, headers)
    return {"formats": []}


# Auto-register built-in extractors
register_extractor(YouTubeExtractor)
register_extractor(BilibiliExtractor)
