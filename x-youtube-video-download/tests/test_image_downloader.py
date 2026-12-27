import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

NATIVE_HOST_DIR = Path(__file__).resolve().parent.parent / "native-host"
if str(NATIVE_HOST_DIR) not in sys.path:
    sys.path.insert(0, str(NATIVE_HOST_DIR))

from core.image_downloader import (
    ImageDownloader,
    detect_image_extension,
    resolve_unique_path,
)
import downloadapp_host


class FakeResponse:
    def __init__(self, status_code: int, content: bytes, headers: dict | None = None):
        self.status_code = status_code
        self.content = content
        self.headers = headers or {}
        self.ok = 200 <= status_code < 300


class TestImageDownloader(unittest.TestCase):
    def test_detect_image_extension(self):
        self.assertEqual(detect_image_extension(b"\x89PNG\r\n\x1a\nrest"), ".png")
        self.assertEqual(detect_image_extension(b"\xff\xd8\xff\xe0rest"), ".jpg")
        self.assertEqual(detect_image_extension(b"RIFF1234WEBPrest"), ".webp")
        self.assertEqual(detect_image_extension(b"GIF89arest"), ".gif")
        self.assertEqual(detect_image_extension(b"unknown", "image/avif", ""), ".avif")
        self.assertEqual(detect_image_extension(b"unknown", "", "https://example.com/a/b.jpeg?x=1"), ".jpg")

    def test_resolve_unique_path(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            p0 = resolve_unique_path(tmp_path, "photo", ".jpg")
            self.assertEqual(p0.name, "photo.jpg")
            p0.write_bytes(b"1")
            p1 = resolve_unique_path(tmp_path, "photo", ".jpg")
            self.assertEqual(p1.name, "photo_1.jpg")

    def test_download_retries_without_referer_on_403(self):
        png_bytes = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
        session = MagicMock()
        session.proxies = {}
        session.get.side_effect = [
            FakeResponse(403, b"forbidden", {"Content-Type": "text/plain"}),
            FakeResponse(200, png_bytes, {"Content-Type": "image/png"}),
        ]

        with tempfile.TemporaryDirectory() as tmp:
            dl = ImageDownloader(
                session=session,
                headers={"Referer": "https://example.com/article"},
                use_proxy=False,
            )
            artifacts = dl.download("https://cdn.example.com/img", tmp, "article - 01")
            self.assertTrue(artifacts.final_path.exists())
            self.assertEqual(artifacts.final_path.name, "article - 01.png")
            self.assertEqual(artifacts.final_path.read_bytes(), png_bytes)
            self.assertEqual(session.get.call_count, 2)
            self.assertNotIn("Referer", session.get.call_args_list[1].kwargs["headers"])

    def test_download_rejects_html_error_page(self):
        session = MagicMock()
        session.proxies = {}
        session.get.return_value = FakeResponse(200, b"<!DOCTYPE html><html><body>403</body></html>", {"Content-Type": "text/html"})

        with tempfile.TemporaryDirectory() as tmp:
            dl = ImageDownloader(session=session, use_proxy=False)
            with self.assertRaises(ValueError):
                dl.download("https://cdn.example.com/img.jpg", tmp, "bad")

    def test_host_routes_image_on_x_page_to_image_downloader(self):
        host = downloadapp_host.Host()
        with tempfile.TemporaryDirectory() as tmp:
            fake_path = Path(tmp) / "tweet - 01.jpg"
            fake_artifacts = MagicMock(final_path=fake_path)
            with patch.object(downloadapp_host, "ImageDownloader") as mock_img_cls, \
                 patch.object(downloadapp_host, "DirectDownloader") as mock_direct_cls:
                mock_img_cls.return_value.download.return_value = fake_artifacts
                result = host._do_download(
                    {
                        "request": {
                            "page_url": "https://x.com/user/status/12345",
                            "output_dir": tmp,
                            "output_name": "tweet - 01",
                            "use_proxy": False,
                            "candidate": {
                                "url": "https://pbs.twimg.com/media/abc?format=jpg&name=orig",
                                "kind": "image",
                            },
                        }
                    },
                    task_id="t1",
                    cancel_event=MagicMock(),
                )
                self.assertEqual(result["type"], "result")
                self.assertEqual(result["artifacts"]["final_path"], str(fake_path))
                mock_img_cls.return_value.download.assert_called_once()
                mock_direct_cls.assert_not_called()


if __name__ == "__main__":
    unittest.main()
