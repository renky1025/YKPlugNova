from __future__ import annotations

import json
import sys

from PyQt6.QtCore import QEventLoop, QObject, QTimer, QUrl, pyqtSignal
from PyQt6.QtWidgets import QApplication
from PyQt6.QtWebEngineCore import QWebEnginePage


EXTRACT_SCRIPT = """
(() => {
  const urls = new Set();
  const addUrl = (value) => {
    if (!value || typeof value !== 'string') return;
    if (value.includes('.m3u8') || value.includes('.mp4')) urls.add(value);
  };

  const video = document.querySelector('video');
  if (video) {
    addUrl(video.currentSrc);
    addUrl(video.src);
  }

  document.querySelectorAll('video source, source, a[href]').forEach((node) => {
    addUrl(node.src || node.href || node.getAttribute('src') || node.getAttribute('href'));
  });

  if (Array.isArray(window.s_video_plays)) {
    window.s_video_plays.forEach((item) => addUrl(item && item.play_data));
  }

  return JSON.stringify({
    urls: Array.from(urls),
    logs: ['renderer collected urls: ' + urls.size],
  });
})()
"""


class PageProbe(QObject):
    finished = pyqtSignal(str)
    failed = pyqtSignal(str)

    def __init__(self, page_url: str, headers: dict[str, str], timeout: int) -> None:
        super().__init__()
        self.page = QWebEnginePage()
        self.page_url = page_url
        self.headers = headers
        self.timeout = timeout

        self.page.loadFinished.connect(self._on_load_finished)
        self.timer = QTimer(self)
        self.timer.setSingleShot(True)
        self.timer.timeout.connect(self._on_timeout)

    def start(self) -> None:
        self.timer.start(self.timeout * 1000)
        self.page.load(QUrl(self.page_url))

    def _on_load_finished(self, ok: bool) -> None:
        if not ok:
            self.failed.emit("page load failed")
            return
        QTimer.singleShot(2500, self._run_extract_script)

    def _run_extract_script(self) -> None:
        self.page.runJavaScript(EXTRACT_SCRIPT, self._on_js_result)

    def _on_js_result(self, result) -> None:
        self.timer.stop()
        self.finished.emit(result or '{"urls": [], "logs": ["renderer returned empty result"]}')

    def _on_timeout(self) -> None:
        self.failed.emit("page render timeout")


def main() -> int:
    page_url = sys.argv[1]
    headers = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    timeout = int(sys.argv[3]) if len(sys.argv) > 3 else 15

    app = QApplication.instance() or QApplication(["js-probe-runner"])
    loop = QEventLoop()
    probe = PageProbe(page_url, headers, timeout)
    result: dict[str, object] = {"urls": [], "logs": []}

    def on_finished(raw_result: str) -> None:
        nonlocal result
        try:
            result = json.loads(raw_result)
        except json.JSONDecodeError:
            result = {"urls": [], "logs": ["renderer returned invalid JSON"]}
        loop.quit()

    def on_failed(message: str) -> None:
        nonlocal result
        result = {"urls": [], "logs": [message]}
        loop.quit()

    probe.finished.connect(on_finished)
    probe.failed.connect(on_failed)
    probe.start()
    loop.exec()

    sys.stdout.write(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
