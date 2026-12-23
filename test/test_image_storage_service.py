from __future__ import annotations

import io
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from PIL import Image

from services.config import _normalize_image_storage_settings
from services.image_sqlite_store import ImageSQLiteStore
from services.image_storage_service import ImageStorageService


def png_bytes() -> bytes:
    path = Path(tempfile.gettempdir()) / "chatgpt2api-test-image.png"
    Image.new("RGB", (2, 2), color=(255, 0, 0)).save(path, format="PNG")
    return path.read_bytes()


class FakeWebDAVClient:
    uploaded: dict[str, bytes] = {}
    deleted: list[str] = []

    def __init__(self, _settings):
        pass

    def put(self, rel: str, payload: bytes, content_type: str = "image/png") -> str:
        FakeWebDAVClient.uploaded[rel] = payload
        return f"https://dav.example.test/{rel}"

    def get(self, rel: str) -> bytes:
        return self.uploaded[rel]

    def delete(self, rel: str) -> bool:
        self.deleted.append(rel)
        self.uploaded.pop(rel, None)
        return True

    def test(self) -> dict[str, object]:
        self.put(".chatgpt2api_webdav_test.txt", b"chatgpt2api webdav test\n")
        self.delete(".chatgpt2api_webdav_test.txt")
        return {"ok": True, "status": 200, "error": None}


class ImageStorageServiceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.data_dir = Path(self.tmp.name)
        self.images_dir = self.data_dir / "images"
        self.settings = {
            "enabled": False,
            "mode": "local",
            "webdav_url": "",
            "webdav_username": "",
            "webdav_password": "",
            "webdav_root_path": "chatgpt2api/images",
            "public_base_url": "",
        }
        self.config_patcher = mock.patch("services.image_storage_service.config")
        self.mock_config = self.config_patcher.start()
        self.addCleanup(self.config_patcher.stop)
        self.mock_config.images_dir = self.images_dir
        self.mock_config.base_url = "http://app.test"
        self.mock_config.cleanup_old_images.return_value = 0
        self.mock_config.image_webp_output = False
        self.mock_config.get_image_storage_settings.side_effect = lambda: dict(self.settings)
        FakeWebDAVClient.uploaded = {}
        FakeWebDAVClient.deleted = []

    def service(self) -> ImageStorageService:
        return ImageStorageService(self.data_dir / "image_index.json")

    def test_sqlite_single_file_operations_and_local_cleanup(self):
        store = ImageSQLiteStore(self.data_dir / "images.db")
        service = ImageStorageService(self.data_dir / "image_index.json", sqlite_store=store)
        self.settings.update({"enabled": True, "mode": "both", "webdav_url": "https://dav.example.test"})
        payload = png_bytes()
        with mock.patch("services.image_storage_service.WebDAVClient", FakeWebDAVClient):
            with mock.patch.object(store, "load_image_index", side_effect=AssertionError("full scan")):
                saved = service.save(payload, "http://app.test")
                self.assertEqual(store.get_index_item(saved.rel)["width"], 2)
                (self.images_dir / saved.rel).unlink()
                self.assertTrue(service.exists(saved.rel))
                self.assertEqual(service.get_bytes(saved.rel), payload)
            self.assertEqual(service.forget_local_files([saved.rel]), set())
            item = store.get_index_item(saved.rel)
            self.assertEqual(item["storage"], "webdav")
            self.assertFalse(item["local"])
            with mock.patch.object(store, "load_image_index", side_effect=AssertionError("full scan")):
                self.assertTrue(service.delete(saved.rel))
                self.assertFalse(service.exists(saved.rel))
        self.assertEqual(store.load_image_index(), {})
        self.assertFalse(service.index_file.exists())

    def test_local_mode_saves_to_local_directory(self):
        stored = self.service().save(png_bytes(), "http://app.test")

        self.assertEqual(stored.storage, "local")
        self.assertTrue((self.images_dir / stored.rel).is_file())
        self.assertEqual(stored.url, f"http://app.test/images/{stored.rel}")

    def test_webdav_mode_uploads_without_local_file(self):
        self.settings.update({
            "enabled": True,
            "mode": "webdav",
            "webdav_url": "https://dav.example.test",
            "webdav_password": "secret",
        })
        with mock.patch("services.image_storage_service.WebDAVClient", FakeWebDAVClient):
            stored = self.service().save(png_bytes(), "http://app.test")
            payload = self.service().get_bytes(stored.rel)

        self.assertEqual(stored.storage, "webdav")
        self.assertFalse((self.images_dir / stored.rel).exists())
        self.assertIn(stored.rel, FakeWebDAVClient.uploaded)
        self.assertEqual(payload, FakeWebDAVClient.uploaded[stored.rel])

    def test_list_items_ignores_non_image_files(self):
        image = png_bytes()
        image_path = self.images_dir / "2026" / "05" / "07" / "sample.png"
        image_path.parent.mkdir(parents=True, exist_ok=True)
        image_path.write_bytes(image)
        (self.images_dir / ".DS_Store").write_text("not an image", encoding="utf-8")
        (self.images_dir / "2026" / ".DS_Store").write_text("not an image", encoding="utf-8")

        items = self.service().list_items("http://app.test")

        self.assertEqual([item["rel"] for item in items], ["2026/05/07/sample.png"])
        self.assertEqual(items[0]["storage"], "local")

    def test_both_mode_saves_to_local_and_webdav(self):
        self.settings.update({
            "enabled": True,
            "mode": "both",
            "webdav_url": "https://dav.example.test",
            "webdav_password": "secret",
            "public_base_url": "https://cdn.example.test/images",
        })
        with mock.patch("services.image_storage_service.WebDAVClient", FakeWebDAVClient):
            stored = self.service().save(png_bytes(), "http://app.test")

        self.assertEqual(stored.storage, "both")
        self.assertTrue((self.images_dir / stored.rel).is_file())
        self.assertIn(stored.rel, FakeWebDAVClient.uploaded)
        self.assertEqual(stored.url, f"https://cdn.example.test/images/{stored.rel}")

    def test_test_webdav_writes_and_deletes_probe_file(self):
        self.settings.update({
            "enabled": True,
            "mode": "webdav",
            "webdav_url": "https://dav.example.test",
            "webdav_password": "secret",
        })
        with mock.patch("services.image_storage_service.WebDAVClient", FakeWebDAVClient):
            result = self.service().test_webdav()

        self.assertTrue(result["ok"])
        self.assertIn(".chatgpt2api_webdav_test.txt", FakeWebDAVClient.deleted)

    def test_save_input_uses_inputs_prefix_and_public_url(self):
        stored = self.service().save_input(png_bytes(), "http://app.test")

        self.assertTrue(stored.rel.startswith("inputs/"))
        self.assertTrue((self.images_dir / stored.rel).is_file())
        self.assertEqual(stored.url, f"http://app.test/images/{stored.rel}")

    def test_list_items_excludes_input_files(self):
        normal = self.service().save(png_bytes(), "http://app.test")
        stored_input = self.service().save_input(png_bytes(), "http://app.test")

        rels = [item["rel"] for item in self.service().list_items("http://app.test")]

        self.assertIn(normal.rel, rels)
        self.assertNotIn(stored_input.rel, rels)

    def test_only_referenced_inputs_are_visible_after_index_sync(self):
        service = self.service()
        stored = service.save_input(png_bytes(), "http://app.test")
        mask = service.save_input(png_bytes(), "http://app.test", extension=".webp")
        service._save_index({})
        service.sync_index_from_disk()
        self.assertEqual(service.list_items(""), [])
        self.assertEqual(service.list_items_fast(""), [])
        visible = service.list_items_fast("", reference_paths={stored.rel})
        self.assertEqual([item["rel"] for item in visible], [stored.rel])
        self.assertEqual(visible[0]["date"], "-".join(stored.rel.split("/")[1:4]))
        self.assertNotIn(mask.rel, [item["rel"] for item in visible])

    def test_webp_output_converts_result_images(self):
        self.mock_config.image_webp_output = True

        stored = self.service().save(png_bytes(), "http://app.test")

        self.assertTrue(stored.rel.endswith(".webp"))
        payload = (self.images_dir / stored.rel).read_bytes()
        self.assertEqual(payload[:4], b"RIFF")
        self.assertEqual(payload[8:12], b"WEBP")
        with Image.open(io.BytesIO(payload)) as image:
            self.assertEqual(image.format, "WEBP")
            self.assertEqual(image.size, (2, 2))

    def test_webp_output_disabled_keeps_png(self):
        stored = self.service().save(png_bytes(), "http://app.test")

        self.assertTrue(stored.rel.endswith(".png"))

    def test_webp_output_leaves_reference_inputs_untouched(self):
        self.mock_config.image_webp_output = True

        stored = self.service().save_input(png_bytes(), "http://app.test")

        self.assertTrue(stored.rel.endswith(".png"))

    def test_disabled_storage_keeps_inputs_local_even_if_mode_is_webdav(self):
        self.settings.update({
            "enabled": False,
            "mode": "webdav",
            "webdav_url": "https://dav.example.test",
            "webdav_password": "secret",
        })
        normalized = _normalize_image_storage_settings(self.settings)
        self.mock_config.get_image_storage_settings.side_effect = lambda: dict(normalized)

        with mock.patch("services.image_storage_service.WebDAVClient", FakeWebDAVClient):
            stored = self.service().save_input(png_bytes(), "http://app.test")

        self.assertEqual(stored.storage, "local")
        self.assertTrue((self.images_dir / stored.rel).is_file())
        self.assertEqual(FakeWebDAVClient.uploaded, {})


if __name__ == "__main__":
    unittest.main()
