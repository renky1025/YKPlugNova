from __future__ import annotations

import importlib.util
import json
import subprocess
import sys


def run_js_renderer(
    page_url: str,
    headers: dict[str, str] | None = None,
    timeout: int = 15,
) -> tuple[list[str], list[str]]:
    if importlib.util.find_spec("PyQt6.QtWebEngineCore") is None:
        return [], ["JS 渲染器不可用: 缺少 PyQt6-WebEngine"]

    command = [
        sys.executable,
        "-m",
        "core.js_probe_runner",
        page_url,
        json.dumps(headers or {}, ensure_ascii=False),
        str(timeout),
    ]
    try:
        completed = subprocess.run(
            command,
            check=True,
            capture_output=True,
            text=True,
            timeout=max(timeout + 10, 20),
        )
    except subprocess.TimeoutExpired:
        return [], ["JS 渲染兜底超时"]
    except subprocess.CalledProcessError as exc:
        stderr = exc.stderr.strip() or exc.stdout.strip() or "unknown error"
        return [], [f"JS 渲染兜底失败: {stderr}"]

    try:
        payload = json.loads(completed.stdout)
    except json.JSONDecodeError:
        return [], ["JS 渲染兜底失败: 输出不是合法 JSON"]

    urls = [str(url).strip() for url in payload.get("urls", []) if str(url).strip()]
    logs = [str(line) for line in payload.get("logs", [])]
    return urls, logs
