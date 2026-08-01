from __future__ import annotations

import ast
import json
import re
from collections.abc import Callable
from urllib.parse import urlparse

import requests

from core.direct_downloader import get_direct_download_platform
from core.drm import detect_drm
from core.extractors import get_extractor
from core.hls import is_master_playlist, parse_master_playlist, parse_media_playlist, resolve_url
from core.models import ProbeCandidate, ProbeResult

def _is_direct_download_url(url: str) -> bool:
    """检查是否为直接下载平台（YouTube/Twitter等）"""
    return get_direct_download_platform(url) is not None


ABSOLUTE_URL_RE = re.compile(r"https?://[^\s\"'<>]+")
QUOTED_MEDIA_RE = re.compile(r"""["']([^"'<>]+?\.(?:m3u8|mp4)(?:\?[^"'<>]*)?)["']""")
SCRIPT_SRC_RE = re.compile(r"""<script[^>]+src=["']([^"']+)["']""", re.IGNORECASE)
SOURCE_AJAX_RE = re.compile(r"""url:\s*["']([^"']*?/source/[^"']*)["']""")
DECRYPT_DICT_RE = re.compile(r"""var\s+urlList\s*=\s*decryptDict\((\{.*?\})\)\s*\$\(document\)\.ready""", re.S)
NNVOD_URL_RE = re.compile(
    r"""var\s+url\s*=\s*['"]([^'"]*?/nnvod/\{0\}-\{1\}[^'"]*)['"]\s*\.replace\('\{0\}',\s*['"]([^'"]+)['"]\)\s*\.replace\('\{1\}',\s*["']([^"']+)["']\)""",
    re.S,
)


def _looks_like_media(url: str) -> bool:
    return ".m3u8" in url or ".mp4" in url


def extract_candidate_urls(text: str, base_url: str) -> list[str]:
    candidates: list[str] = []
    seen: set[str] = set()

    def add(raw_url: str) -> None:
        if not _looks_like_media(raw_url):
            return
        resolved = resolve_url(base_url, raw_url)
        if resolved in seen:
            return
        seen.add(resolved)
        candidates.append(resolved)

    for match in ABSOLUTE_URL_RE.findall(text):
        add(match)

    for match in QUOTED_MEDIA_RE.findall(text):
        add(match)

    return candidates


def extract_script_urls(text: str, base_url: str) -> list[str]:
    return [resolve_url(base_url, script_url) for script_url in SCRIPT_SRC_RE.findall(text)]


def decode_char_shift(value):
    if isinstance(value, list):
        return [decode_char_shift(item) for item in value]
    if isinstance(value, dict):
        return {
            decode_char_shift_scalar(key): decode_char_shift(item)
            for key, item in value.items()
        }
    return decode_char_shift_scalar(value)


def decode_char_shift_scalar(value):
    if not isinstance(value, str):
        return value
    decoded = "".join(chr(ord(char) - 1) for char in value)
    try:
        return json.loads(decoded)
    except Exception:
        return decoded


def extract_dynamic_source_requests(text: str, base_url: str) -> list[dict[str, object]]:
    if "decryptDict" not in text or "/source/" not in text:
        return []

    payload_match = DECRYPT_DICT_RE.search(text)
    endpoint_match = SOURCE_AJAX_RE.search(text)
    if payload_match is None or endpoint_match is None:
        return []

    try:
        encoded = ast.literal_eval(payload_match.group(1))
    except (SyntaxError, ValueError):
        return []

    decoded = decode_char_shift(encoded)
    source_names = decoded.get("source", [])
    source_groups = decoded.get("url_list", [])
    endpoint = resolve_url(base_url, endpoint_match.group(1))

    requests_to_make: list[dict[str, object]] = []
    for index, episodes in enumerate(source_groups):
        if not episodes:
            continue
        first_episode = episodes[0]
        sid = first_episode.get("sid")
        if sid is None:
            continue
        requests_to_make.append(
            {
                "endpoint": endpoint,
                "sid": sid,
                "source_name": source_names[index] if index < len(source_names) else "",
                "episode_title": first_episode.get("title", ""),
            }
        )
    return requests_to_make


def resolve_dynamic_source_candidates(
    session: requests.Session,
    page_url: str,
    text: str,
    headers: dict[str, str] | None = None,
    timeout: int = 15,
) -> list[ProbeCandidate]:
    resolved_candidates: list[ProbeCandidate] = []
    request_headers = dict(headers or {})
    request_headers.setdefault("Referer", page_url)
    request_headers.setdefault("X-Requested-With", "XMLHttpRequest")

    for item in extract_dynamic_source_requests(text, page_url):
        response = session.post(
            item["endpoint"],
            headers=request_headers,
            data={"id": item["sid"]},
            timeout=timeout,
        )
        response.raise_for_status()
        media_url = response.text.strip()
        if not _looks_like_media(media_url):
            continue
        note_parts: list[str] = []
        episode_title = str(item.get("episode_title", ""))
        if episode_title:
            note_parts.append(episode_title)
        ep_hint = extract_episode_hint(media_url)
        if ep_hint and ep_hint not in note_parts:
            note_parts.append(ep_hint)
        resolved_candidates.append(
            ProbeCandidate(
                url=media_url,
                kind="dynamic_source",
                source=str(item.get("source_name", "")),
                note=" | ".join(note_parts),
            )
        )
    return resolved_candidates


def extract_nunuyy_request_url(text: str, base_url: str) -> str | None:
    match = NNVOD_URL_RE.search(text)
    if match is None:
        return None

    template, video_id, episode_slug = match.groups()
    endpoint = template.replace("{0}", video_id).replace("{1}", episode_slug)
    return resolve_url(base_url, endpoint)


def resolve_nunuyy_candidates(
    session: requests.Session,
    page_url: str,
    text: str,
    headers: dict[str, str] | None = None,
    timeout: int = 15,
) -> list[ProbeCandidate]:
    endpoint = extract_nunuyy_request_url(text, page_url)
    if endpoint is None:
        return []

    response = session.get(endpoint, headers=headers, timeout=timeout)
    response.raise_for_status()
    payload = json.loads(response.text)

    resolved_candidates: list[ProbeCandidate] = []
    for item in payload.get("video_plays", []):
        media_url = str(item.get("play_data", "")).strip()
        if not _looks_like_media(media_url):
            continue
        note_parts: list[str] = []
        ep_hint = extract_episode_hint(media_url)
        if ep_hint:
            note_parts.append(ep_hint)
        src_site = str(item.get("src_site", ""))
        if src_site:
            note_parts.append(f"来源: {src_site}")
        resolved_candidates.append(
            ProbeCandidate(
                url=media_url,
                kind="dynamic_source",
                source=src_site or "nunuyy",
                note=" | ".join(note_parts),
            )
        )
    return resolved_candidates


def extract_episode_hint(url: str) -> str:
    """从 URL 中尝试提取集数或标题信息。"""
    from urllib.parse import urlparse, parse_qs
    path = urlparse(url).path.lower()
    query = parse_qs(urlparse(url).query)

    # Query parameters: ep, episode, num, id
    for key in ("ep", "episode", "num", "id", "vid", "index"):
        if key in query and query[key]:
            val = query[key][0]
            if val.isdigit():
                return f"第 {val} 集"
            return f"{key}={val}"

    # Path patterns: ep1, episode-1, e01, 第1集, etc.
    import re
    patterns = [
        r"[/_-]ep(?:isode)?[-_]?\s*(\d+)",
        r"[/_-]e(\d{1,3})\b",
        r"第\s*(\d+)\s*集",
        r"/(\d+)-(\d+)-",
        r"/(\d+)_",
        r"/(\d+)\.\w+$",
    ]
    for pattern in patterns:
        match = re.search(pattern, path, re.IGNORECASE)
        if match:
            return f"第 {match.group(1)} 集"

    return ""


def score_candidate(candidate: ProbeCandidate) -> float:
    score = candidate.score
    if candidate.kind == "direct_download":
        score += 200.0  # 直接下载平台优先级最高，确保超过任何 HLS/MP4 候选
    elif candidate.kind == "hls_master":
        score += 80.0
    elif candidate.kind == "hls_media":
        score += 60.0
    elif candidate.kind == "dynamic_source":
        score += 50.0
    elif candidate.kind == "mp4":
        score += 40.0

    if candidate.width and candidate.height:
        score += min((candidate.width * candidate.height) / 100000.0, 30.0)
    if candidate.bandwidth:
        score += min(candidate.bandwidth / 1000000.0, 15.0)
    if candidate.duration:
        score += min(candidate.duration / 60.0, 20.0)
        if candidate.duration < 15:
            score -= 15.0

    path = urlparse(candidate.url).path.lower()
    if any(token in path for token in ("preview", "trailer", "ad", "ads")):
        score -= 20.0

    return score


def rank_candidates(candidates: list[ProbeCandidate]) -> list[ProbeCandidate]:
    ranked = []
    for candidate in candidates:
        candidate.score = score_candidate(candidate)
        ranked.append(candidate)
    return sorted(
        ranked,
        key=lambda item: (
            item.score,
            item.bandwidth or 0,
            item.duration or 0.0,
        ),
        reverse=True,
    )


def inspect_candidate(
    session: requests.Session,
    url: str,
    headers: dict[str, str] | None = None,
    timeout: int = 15,
) -> ProbeCandidate | None:
    if ".mp4" in url:
        # Check MP4 for DRM (unlikely but possible)
        drm_types = []
        has_drm = False
        try:
            response = session.get(url, headers=headers, timeout=timeout, stream=True)
            # Just check headers, don't download body
            drm_types = detect_drm(str(response.headers))
            has_drm = any(d.value != "none" for d in drm_types)
        except Exception:
            pass
        return ProbeCandidate(
            url=url,
            kind="mp4",
            source="page",
            drm_types=[d.value for d in drm_types],
            has_drm=has_drm,
            note=extract_episode_hint(url),
        )

    if ".m3u8" not in url:
        return None

    response = session.get(url, headers=headers, timeout=timeout)
    response.raise_for_status()
    text = response.text.lstrip("\ufeff")
    if not text.lstrip().startswith("#EXTM3U"):
        return None

    # Check for DRM in HLS manifest
    drm_types = detect_drm(text)
    has_drm = any(d.value != "none" for d in drm_types)

    if is_master_playlist(text):
        master = parse_master_playlist(text, url)
        best = max(master.variants, key=lambda item: item.bandwidth, default=None)
        return ProbeCandidate(
            url=url,
            kind="hls_master",
            bandwidth=best.bandwidth if best else None,
            width=best.width if best else None,
            height=best.height if best else None,
            master_playlist=master,
            source="page",
            drm_types=[d.value for d in drm_types],
            has_drm=has_drm,
            note=extract_episode_hint(url),
        )

    playlist = parse_media_playlist(text, url)
    return ProbeCandidate(
        url=url,
        kind="hls_media",
        duration=playlist.duration,
        video_playlist=playlist,
        source="page",
        drm_types=[d.value for d in drm_types],
        has_drm=has_drm,
        note=extract_episode_hint(url),
    )


def probe_page(
    page_url: str,
    headers: dict[str, str] | None = None,
    session: requests.Session | None = None,
    timeout: int = 15,
    script_limit: int = 5,
    js_renderer: Callable[[str, dict[str, str] | None, int], tuple[list[str], list[str]]] | None = None,
) -> ProbeResult:
    logs: list[str] = []

    # 检查是否为直接下载平台（YouTube/Twitter等）
    direct_platform = get_direct_download_platform(page_url)
    if direct_platform is not None:
        logs.append(f"检测到直接下载平台: {direct_platform}")
        logs.append("将使用外部下载器（yt-dlp）直接下载，跳过页面探测")
        direct_candidate = ProbeCandidate(
            url=page_url,
            kind="direct_download",
            source=direct_platform,
            note="使用 yt-dlp 等工具直接下载",
        )
        return ProbeResult(page_url=page_url, candidates=[direct_candidate], logs=logs)

    # NEW: 检查平台特定的提取器
    extractor = get_extractor(page_url)
    if extractor is not None:
        logs.append(f"检测到平台提取器: {extractor.name}")
        try:
            extract_result = extractor.extract(page_url, headers)
            if extract_result.get("candidates"):
                return ProbeResult(
                    page_url=page_url,
                    candidates=extract_result["candidates"],
                    logs=logs + [f"平台提取器返回 {len(extract_result['candidates'])} 个候选"],
                )
        except Exception as e:
            logs.append(f"平台提取器失败: {e}")

    # NEW: 如果是直接的 M3U8/MPD 链接，直接探测获取候选
    if ".m3u8" in page_url.lower() or ".mpd" in page_url.lower():
        logs.append(f"检测到直接媒体链接: {page_url}")
        session = session or requests.Session()
        try:
            candidate = inspect_candidate(session, page_url, headers=headers, timeout=timeout)
            if candidate is not None:
                logs.append(f"成功解析媒体链接: {candidate.kind}")
                return ProbeResult(
                    page_url=page_url,
                    candidates=rank_candidates([candidate]),
                    logs=logs,
                )
        except Exception as e:
            logs.append(f"媒体链接探测失败: {e}")
        # 如果探测失败，继续走普通流程

    session = session or requests.Session()
    if js_renderer is None:
        from core.js_runtime import run_js_renderer

        js_renderer = run_js_renderer

    response = session.get(page_url, headers=headers, timeout=timeout)
    response.raise_for_status()
    html = response.text
    logs.append(f"已请求页面: {page_url}")

    urls = extract_candidate_urls(html, page_url)
    dynamic_candidates = resolve_dynamic_source_candidates(
        session,
        page_url,
        html,
        headers=headers,
        timeout=timeout,
    )
    urls.extend(candidate.url for candidate in dynamic_candidates)
    if dynamic_candidates:
        logs.append(f"已通过站内 /source/ 接口解析出 {len(dynamic_candidates)} 个候选")

    nunuyy_candidates = resolve_nunuyy_candidates(
        session,
        page_url,
        html,
        headers=headers,
        timeout=timeout,
    )
    urls.extend(candidate.url for candidate in nunuyy_candidates)
    if nunuyy_candidates:
        logs.append(f"已通过站内 /nnvod/ 接口解析出 {len(nunuyy_candidates)} 个候选")

    script_urls = extract_script_urls(html, page_url)[:script_limit]
    for script_url in script_urls:
        try:
            script_text = session.get(script_url, headers=headers, timeout=timeout).text
        except requests.RequestException as exc:
            logs.append(f"脚本请求失败: {script_url} ({exc})")
            continue
        urls.extend(extract_candidate_urls(script_text, script_url))

    deduped_urls = list(dict.fromkeys(urls))
    candidates: list[ProbeCandidate] = []
    for media_url in deduped_urls:
        try:
            candidate = inspect_candidate(session, media_url, headers=headers, timeout=timeout)
        except requests.RequestException as exc:
            logs.append(f"候选请求失败: {media_url} ({exc})")
            continue
        if candidate is not None:
            candidates.append(candidate)

    if not candidates and js_renderer is not None:
        rendered_urls, rendered_logs = js_renderer(page_url, headers=headers, timeout=timeout)
        logs.extend(rendered_logs)
        if rendered_urls:
            logs.append(f"已通过 JS 渲染兜底拿到 {len(rendered_urls)} 个候选")
        for media_url in dict.fromkeys(rendered_urls):
            try:
                candidate = inspect_candidate(session, media_url, headers=headers, timeout=timeout)
            except requests.RequestException as exc:
                logs.append(f"渲染候选请求失败: {media_url} ({exc})")
                continue
            if candidate is not None:
                candidates.append(candidate)

    if not candidates:
        logs.append("静态探测和 JS 渲染都没有拿到候选，追加 yt-dlp 通用兜底")
        candidates.append(
            ProbeCandidate(
                url=page_url,
                kind="direct_download",
                source="yt_dlp_fallback",
                note="使用 yt-dlp 通用提取器兜底下载",
            )
        )

    return ProbeResult(page_url=page_url, candidates=rank_candidates(candidates), logs=logs)
