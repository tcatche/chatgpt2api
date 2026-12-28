from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest import mock

from services import image_service
from services.image_sqlite_store import ImageSQLiteStore
from services.image_conversation_service import ImageConversationService, image_filename_from_url

OWNER = {"id": "owner-1", "name": "Owner", "role": "admin"}


def conversation(conversation_id: str, title: str, updated_at: str, filenames: list[str]) -> dict:
    return {
        "id": conversation_id,
        "title": title,
        "model": "gpt-image-2",
        "createdAt": "2026-10-13T00:00:00.000Z",
        "updatedAt": updated_at,
        "turns": [
            {
                "id": f"{conversation_id}-turn",
                "images": [
                    {
                        "id": f"{conversation_id}-img-{index}",
                        "status": "success",
                        "url": f"http://app.test/images/2026/10/13/{filename}",
                    }
                    for index, filename in enumerate(filenames)
                ],
            }
        ],
    }


class FakeStorage:
    def __init__(self, items: list[dict[str, object]]) -> None:
        self.items = items
        self.deleted: list[str] = []

    def list_items(self, _base_url: str, start_date: str = "", end_date: str = "") -> list[dict[str, object]]:
        items = self.items
        if start_date:
            items = [item for item in items if str(item.get("date") or "") >= start_date]
        if end_date:
            items = [item for item in items if str(item.get("date") or "") <= end_date]
        return [dict(item) for item in items]

    def list_items_fast(self, _base_url: str, start_date: str = "", end_date: str = "", *, reference_paths=None) -> list[dict[str, object]]:
        return self.list_items(_base_url, start_date=start_date, end_date=end_date)

    def delete(self, rel: str) -> bool:
        self.deleted.append(rel)
        return True


def storage_item(rel: str, day: str) -> dict[str, object]:
    return {
        "rel": rel,
        "path": rel,
        "name": Path(rel).name,
        "date": day,
        "size": 10,
        "created_at": f"{day} 10:00:00",
        "storage": "local",
        "local": True,
        "webdav": False,
    }


class ImageFilenameTests(unittest.TestCase):
    def test_image_filename_from_url_normalizes_url(self) -> None:
        self.assertEqual(
            image_filename_from_url("http://app.test/images/2026/10/13/1728000000_abc.png"),
            "1728000000_abc.png",
        )
        self.assertEqual(
            image_filename_from_url("https://dav.example.test/chatgpt2api/images/2026/10/13/a.png?token=1#x"),
            "a.png",
        )
        self.assertEqual(image_filename_from_url("/images/2026/10/13/a.png"), "a.png")
        self.assertEqual(image_filename_from_url("data:image/png;base64,AAAA"), "")
        self.assertEqual(image_filename_from_url(""), "")


class ImageConversationRefTests(unittest.TestCase):
    def test_unknown_error_reclassified_on_read_without_overwriting_specific_codes(self):
        for sqlite in (False, True):
            with self.subTest(sqlite=sqlite), tempfile.TemporaryDirectory() as tmp:
                db = ImageSQLiteStore(Path(tmp) / "images.db") if sqlite else None
                service = ImageConversationService(Path(tmp) / "history.json", sqlite_store=db)
                item = conversation("c1", "失败", "2026-10-13T01:00:00Z", [])
                item["turns"][0]["images"] = [
                    {"id": "a", "status": "error", "error": "可能违反了我们的内容政策", "errorCode": "unknown"},
                    {"id": "b", "status": "error", "error": "图片下载失败", "errorCode": "timeout"},
                    {"id": "c", "status": "error", "error": "未知的细节", "errorCode": "unknown"},
                ]
                service.save_conversations(OWNER, [item])
                images = service.get_conversation(OWNER, "c1")["turns"][0]["images"]
                self.assertEqual([image["errorCode"] for image in images], ["content_rejected", "timeout", "unknown"])

    def test_sources_and_reference_filter_for_both_stores(self):
        rel = "2026/10/13/a.png"
        uploaded = "inputs/2026/10/13/other.png"
        for sqlite in (False, True):
            with self.subTest(sqlite=sqlite), tempfile.TemporaryDirectory() as tmp:
                db = ImageSQLiteStore(Path(tmp) / "images.db") if sqlite else None
                service = ImageConversationService(Path(tmp) / "history.json", sqlite_store=db)
                original = conversation("c1", "生成", "2026-10-13T01:00:00Z", ["a.png"])
                original["turns"][0]["prompt"] = "日光窗纱人像"
                original["turns"][0]["referenceImages"] = [
                    {"name": "ref-base.png", "url": "/images/" + uploaded},
                    {"name": "removed.png", "url": "/images/inputs/removed.png", "removed": True},
                    {"name": "inline.png", "url": "data:image/png;base64,AAAA"},
                ]
                edit = conversation("c2", "编辑", "2026-10-13T02:00:00Z", [])
                turn = edit["turns"][0]
                turn["prompt"] = "黑莲夜栖变体"
                turn["referenceImages"] = [{"url": "/images/" + path} for path in (rel, uploaded)]
                turn["maskImages"] = [{"url": "/images/mask.png"}]
                turn["images"] = [{"id": "err", "status": "error", "error": "no available image quota"}]
                deleted_prompt_conv = conversation("c3", "删提示词", "2026-10-13T03:00:00Z", ["b.png"])
                deleted_prompt_conv["turns"][0]["prompt"] = "不应展示的已删提示词"
                deleted_prompt_conv["turns"][0]["promptDeleted"] = True
                service.save_conversations(OWNER, [original, edit, deleted_prompt_conv])
                service.save_conversations({"id": "other"}, [conversation("private", "私有", "", ["a.png"])])
                sources = service.image_sources(OWNER, rel, base_url="https://demo.test")
                self.assertEqual([(r["turn_id"], r["kind"], r["image_id"]) for r in sources],
                                 [("c1-turn", "result", "c1-img-0"), ("c2-turn", "reference", "0")])
                self.assertEqual(sources[0]["prompt"], "日光窗纱人像")
                self.assertEqual(sources[0]["reference_images"], [{
                    "name": "ref-base.png",
                    "url": f"https://demo.test/images/{uploaded}",
                    "thumbnail_url": f"https://demo.test/image-thumbnails/{uploaded}",
                }])
                self.assertEqual(sources[1]["prompt"], "黑莲夜栖变体")
                self.assertEqual(len(sources[1]["reference_images"]), 2)
                deleted_sources = service.image_sources(OWNER, "2026/10/13/b.png")
                self.assertEqual(len(deleted_sources), 1)
                self.assertEqual(deleted_sources[0]["prompt"], "")
                self.assertEqual(service.image_sources(OWNER, "2026/10/14/a.png"), [])
                self.assertEqual(service.image_sources(OWNER, "mask.png"), [])
                self.assertEqual(service.image_sources({"id": "other"}, uploaded), [])
                loaded = service.get_conversation(OWNER, "c2")
                self.assertEqual(loaded["turns"][0]["images"][0]["errorCode"], "quota_exhausted")
                items = [storage_item(path, "2026-10-13") for path in (rel, uploaded, "mask.png")]
                with mock.patch.object(image_service, "image_conversation_service", service), \
                     mock.patch.object(image_service, "image_storage_service", FakeStorage(items)), \
                     mock.patch.object(image_service, "load_tags", return_value={rel: ["收藏"]}):
                    refs = image_service.list_images("", kind="reference", owner_id="owner-1", page=1, page_size=1)
                    self.assertEqual(refs["total"], 2)
                    self.assertTrue(refs["items"][0]["is_reference"])
                    favorites = image_service.list_images("", kind="reference", tags=["收藏"])
                    self.assertEqual([item["path"] for item in favorites["items"]], [rel])
                    generated = image_service.list_images("", kind="generated")
                    self.assertEqual([item["path"] for item in generated["items"]], [rel])

    def test_list_image_refs_collects_filenames_per_conversation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            service = ImageConversationService(Path(tmp) / "image_conversations.json")
            service.save_conversations(
                OWNER,
                [
                    conversation("c1", "会话一", "2026-10-13T01:00:00.000Z", ["a.png", "b.png"]),
                    conversation("c2", "会话二", "2026-10-12T01:00:00.000Z", []),
                ],
            )

            refs = service.list_image_refs()

        self.assertEqual([ref["conversation_id"] for ref in refs], ["c1"])
        self.assertEqual(refs[0]["title"], "会话一")
        self.assertEqual(refs[0]["filenames"], ["a.png", "b.png"])


    def test_list_image_refs_handles_relative_urls(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            service = ImageConversationService(Path(tmp) / "image_conversations.json")
            service.save_conversations(
                OWNER,
                [
                    {
                        **conversation("c1", "会话一", "2026-10-13T01:00:00.000Z", []),
                        "turns": [
                            {
                                "id": "c1-turn",
                                "images": [
                                    {"id": "img-1", "status": "success", "url": "/images/2026/10/13/a.png"},
                                ],
                            }
                        ],
                    }
                ],
            )

            refs = service.list_image_refs()

        self.assertEqual(refs[0]["filenames"], ["a.png"])


class ImageListConversationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.data_dir = Path(self.tmp.name)
        self.images_dir = self.data_dir / "images"
        self.images_dir.mkdir(parents=True, exist_ok=True)

        self.config_patcher = mock.patch("services.image_service.config")
        self.mock_config = self.config_patcher.start()
        self.addCleanup(self.config_patcher.stop)
        self.mock_config.images_dir = self.images_dir
        self.mock_config.image_thumbnails_dir = self.data_dir / "thumbnails"
        self.mock_config.base_url = "http://app.test"
        self.mock_config.cleanup_old_images.return_value = 0

        self.cleanup_patcher = mock.patch("services.image_service.cleanup_image_thumbnails", return_value=0)
        self.cleanup_patcher.start()
        self.addCleanup(self.cleanup_patcher.stop)
        self.tags_patcher = mock.patch("services.image_service.load_tags", return_value={})
        self.tags_patcher.start()
        self.addCleanup(self.tags_patcher.stop)
        self.remove_tags_patcher = mock.patch("services.image_service.remove_tags")
        self.remove_tags_patcher.start()
        self.addCleanup(self.remove_tags_patcher.stop)

    def test_cleanup_rechecks_references_added_after_scan(self):
        scan = image_service._cleanup_candidates
        for backend in ("json", "sqlite"):
            for action in ("disk", "retention"):
                name = f"{backend}-{action}"
                store = ImageSQLiteStore(self.data_dir / f"{name}.db") if backend == "sqlite" else None
                service = ImageConversationService(self.data_dir / f"{name}.json", sqlite_store=store)
                path = self.images_dir / "a.png"
                path.write_bytes(b"data")

                def scan_then_save(root):
                    candidates = list(scan(root))
                    self.assertIn(path, candidates)
                    item = conversation(name, "新引用", "2026-10-13T01:00:00Z", [])
                    item["turns"][0]["referenceImages"] = [{"url": "/images/a.png"}]
                    service.save_conversations(OWNER, [item])
                    yield from candidates

                with (
                    self.subTest(name=name),
                    mock.patch.object(image_service, "_cleanup_candidates", scan_then_save),
                    mock.patch.object(image_service, "image_conversation_service", service),
                    mock.patch.object(image_service, "image_storage_service") as storage,
                    mock.patch.object(image_service.shutil, "disk_usage", return_value=mock.Mock(free=0)),
                ):
                    if action == "disk":
                        self.assertEqual(image_service.delete_to_target(10)["removed"], 0)
                    else:
                        self.assertEqual(image_service.cleanup_expired_images(self.images_dir, float("inf")), 0)
                    self.assertTrue(path.exists())
                    storage.forget_local_files.assert_not_called()

    def test_disk_and_retention_cleanup_protect_shared_inputs_and_references(self):
        service = ImageConversationService(self.data_dir / "history.json")
        first = conversation("first", "原图", "2026-10-13T00:00:00Z", ["shared.png", "free.png", "ref.png"])
        second = conversation("second", "引用", "2026-10-13T01:00:00Z", ["shared.png"])
        second["turns"][0]["referenceImages"] = [{"url": "/images/2026/10/13/ref.png"}]
        second["turns"][0]["maskImages"] = [{"url": "/images/2026/10/13/mask.png"}]
        service.save_conversations(OWNER, [first, second])
        folder = self.images_dir / "2026/10/13"
        folder.mkdir(parents=True)
        protected = [folder / name for name in ("shared.png", "ref.png", "mask.png", "note.txt")]
        protected.append(self.images_dir / "inputs/original.png")
        protected[-1].parent.mkdir()
        for path in [*protected, folder / "free.png"]:
            path.write_bytes(b"data")
        with (
            mock.patch.object(image_service, "image_conversation_service", service),
            mock.patch.object(image_service, "image_storage_service") as storage,
            mock.patch.object(image_service.shutil, "disk_usage", return_value=mock.Mock(free=0)),
            mock.patch.object(image_service, "remove_tags_many") as remove_many,
        ):
            storage.forget_local_files.side_effect = set
            self.assertEqual(image_service.delete_to_target(10, dry_run=True)["removed"], 1)
            storage.forget_local_files.assert_not_called()
            self.assertTrue((folder / "free.png").exists())
            self.assertEqual(image_service.delete_to_target(10)["removed"], 1)
            self.assertFalse((folder / "free.png").exists())
            storage.forget_local_files.assert_called_once_with(["2026/10/13/free.png"])
            (folder / "expired.png").write_bytes(b"data")
            self.assertEqual(image_service.cleanup_expired_images(self.images_dir, float("inf")), 1)
            self.assertFalse((folder / "expired.png").exists())
            self.assertTrue(all(path.exists() for path in protected))
            self.assertEqual(remove_many.call_args_list, [
                mock.call({"2026/10/13/free.png"}), mock.call({"2026/10/13/expired.png"}),
            ])

    def use(
        self,
        refs: list[dict[str, object]],
        items: list[dict[str, object]],
        prompt_refs: set[str] | None = None,
    ) -> FakeStorage:
        storage = FakeStorage(items)
        conversations = mock.Mock()
        conversations.list_image_refs.return_value = refs

        def _paths_of(conversation_id: str) -> list[str]:
            # 测试里的 refs 只给文件名，这里映射成 "2026/10/13/<name>" 这样的相对路径
            for ref in refs:
                if str(ref.get("conversation_id")) == conversation_id:
                    return [f"2026/10/13/{name}" for name in ref.get("filenames") or []]
            return []

        def _all_referenced() -> set[str]:
            referenced: set[str] = set()
            for ref in refs:
                for name in ref.get("filenames") or []:
                    referenced.add(f"2026/10/13/{name}")
            return referenced

        def _path_owners() -> dict[str, int]:
            owners: dict[str, int] = {}
            for ref in refs:
                for name in ref.get("filenames") or []:
                    rel = f"2026/10/13/{name}"
                    owners[rel] = owners.get(rel, 0) + 1
            return owners

        def _owners_of(conversation_id: str) -> set[str]:
            return {
                str(ref.get("owner_id") or "u1")
                for ref in refs
                if str(ref.get("conversation_id")) == conversation_id
            }

        conversations.get_conversation_owners.side_effect = _owners_of
        conversations.get_conversation_paths.side_effect = _paths_of
        conversations.all_referenced_paths.side_effect = _all_referenced
        conversations.all_prompt_reference_paths.return_value = set(prompt_refs or set())
        conversations.count_path_owners.side_effect = _path_owners
        conversations.mark_images_removed.return_value = 0
        storage_patcher = mock.patch("services.image_service.image_storage_service", storage)
        storage_patcher.start()
        self.addCleanup(storage_patcher.stop)
        conversation_patcher = mock.patch("services.image_service.image_conversation_service", conversations)
        conversation_patcher.start()
        self.addCleanup(conversation_patcher.stop)
        return storage

    def test_list_images_attaches_conversation_and_builds_dropdown(self) -> None:
        refs = [
            {"conversation_id": "c1", "title": "会话一", "updated_at": "2026-10-13T01:00:00.000Z", "filenames": ["a.png"]},
            {"conversation_id": "c2", "title": "会话二", "updated_at": "2026-10-12T01:00:00.000Z", "filenames": ["b.png"]},
        ]
        self.use(refs, [
            storage_item("2026/10/13/a.png", "2026-10-13"),
            storage_item("2026/10/13/b.png", "2026-10-13"),
            storage_item("2026/10/13/c.png", "2026-10-13"),
        ])

        result = image_service.list_images("http://app.test")

        by_name = {item["name"]: item for item in result["items"]}
        self.assertEqual(by_name["a.png"]["conversation_id"], "c1")
        self.assertEqual(by_name["a.png"]["conversation_title"], "会话一")
        self.assertEqual(by_name["b.png"]["conversation_id"], "c2")
        self.assertEqual(by_name["c.png"]["conversation_id"], "")
        self.assertEqual([item["id"] for item in result["conversations"]], ["c1", "c2"])
        self.assertEqual([item["image_count"] for item in result["conversations"]], [1, 1])
        self.assertEqual(result["unlinked_count"], 1)
        self.assertEqual(result["unlinked_total"], 1)

    def test_conversation_filter_keeps_dropdown_membership(self) -> None:
        refs = [
            {"conversation_id": "c1", "title": "会话一", "updated_at": "2026-10-13T01:00:00.000Z", "filenames": ["a.png"]},
            {"conversation_id": "c2", "title": "会话二", "updated_at": "2026-10-12T01:00:00.000Z", "filenames": ["b.png"]},
        ]
        self.use(refs, [
            storage_item("2026/10/13/a.png", "2026-10-13"),
            storage_item("2026/10/13/b.png", "2026-10-13"),
        ])

        filtered = image_service.list_images("http://app.test", conversation_id="c1")

        self.assertEqual([item["name"] for item in filtered["items"]], ["a.png"])
        self.assertEqual(sorted(item["id"] for item in filtered["conversations"]), ["c1", "c2"])

        unlinked = image_service.list_images("http://app.test", conversation_id=image_service.UNLINKED_CONVERSATION_ID)
        self.assertEqual(unlinked["items"], [])

    def test_dropdown_membership_ignores_date_filter(self) -> None:
        refs = [
            {"conversation_id": "c1", "title": "会话一", "updated_at": "2026-10-13T01:00:00.000Z", "filenames": ["a.png"]},
            {"conversation_id": "c2", "title": "会话二", "updated_at": "2026-01-01T01:00:00.000Z", "filenames": ["b.png"]},
        ]
        self.use(refs, [
            storage_item("2026/10/13/a.png", "2026-10-13"),
            storage_item("2026/01/01/b.png", "2026-01-01"),
        ])

        result = image_service.list_images("http://app.test", start_date="2026-10-01")

        self.assertEqual([item["name"] for item in result["items"]], ["a.png"])
        counts = {item["id"]: item["image_count"] for item in result["conversations"]}
        totals = {item["id"]: item["image_total"] for item in result["conversations"]}
        self.assertEqual(counts, {"c1": 1, "c2": 0})
        self.assertEqual(totals, {"c1": 1, "c2": 1})

    def test_same_filename_prefers_most_recently_updated_conversation(self) -> None:
        refs = [
            {"conversation_id": "old", "title": "旧会话", "updated_at": "2026-01-01T00:00:00.000Z", "filenames": ["a.png"]},
            {"conversation_id": "new", "title": "新会话", "updated_at": "2026-10-13T00:00:00.000Z", "filenames": ["a.png"]},
        ]
        self.use(refs, [storage_item("2026/10/13/a.png", "2026-10-13")])

        result = image_service.list_images("http://app.test")

        self.assertEqual(result["items"][0]["conversation_id"], "new")

    def test_delete_by_date_or_selection_preserves_references_and_shared_files(self):
        rels = ["2026/10/13/" + name for name in ("shared.png", "ref.png", "free.png")]
        for by_date in (False, True):
            with self.subTest(by_date=by_date):
                storage = self.use(
                    [{"conversation_id": key, "filenames": ["shared.png"]} for key in ("c1", "c2")],
                    [storage_item(rel, "2026-10-13") for rel in rels],
                    prompt_refs={rels[1]},
                )
                result = image_service.delete_images(paths=rels, all_matching=by_date, end_date="2026-10-13")
                self.assertEqual(result, {"removed": 1, "protected": 2})
                self.assertEqual(storage.deleted, [rels[2]])

    def test_delete_images_by_conversation(self) -> None:
        refs = [
            {"conversation_id": "c1", "title": "会话一", "updated_at": "2026-10-13T01:00:00.000Z", "filenames": ["a.png"]},
        ]
        storage = self.use(refs, [
            storage_item("2026/10/13/a.png", "2026-10-13"),
            storage_item("2026/10/13/b.png", "2026-10-13"),
        ])

        removed = image_service.delete_images(conversation_id="c1")

        self.assertEqual(removed, {"removed": 1})
        self.assertEqual(storage.deleted, ["2026/10/13/a.png"])

    def test_delete_by_conversation_does_not_touch_same_name_in_other_dir(self) -> None:
        # 会话只引用 2026/10/13/a.png，另一个目录的同名文件必须保留
        refs = [
            {"conversation_id": "c1", "title": "会话一", "updated_at": "2026-10-13T01:00:00.000Z", "filenames": ["a.png"]},
        ]
        storage = self.use(refs, [
            storage_item("2026/10/13/a.png", "2026-10-13"),
            storage_item("2026/11/20/a.png", "2026-11-20"),
        ])

        removed = image_service.delete_images(conversation_id="c1")

        self.assertEqual(removed, {"removed": 1})
        self.assertEqual(storage.deleted, ["2026/10/13/a.png"])

    def test_delete_by_conversation_keeps_file_shared_with_other_conversation(self) -> None:
        refs = [
            {"conversation_id": "c1", "title": "会话一", "updated_at": "2026-10-13T02:00:00.000Z", "filenames": ["a.png"]},
            {"conversation_id": "c2", "title": "会话二", "updated_at": "2026-10-13T01:00:00.000Z", "filenames": ["a.png"]},
        ]
        storage = self.use(refs, [storage_item("2026/10/13/a.png", "2026-10-13")])

        removed = image_service.delete_images(conversation_id="c1")

        # 文件还被 c2 用着，不能删磁盘文件
        self.assertEqual(removed, {"removed": 0})
        self.assertEqual(storage.deleted, [])

    def test_delete_images_by_unlinked(self) -> None:
        refs = [
            {"conversation_id": "c1", "title": "会话一", "updated_at": "2026-10-13T01:00:00.000Z", "filenames": ["a.png"]},
        ]
        storage = self.use(refs, [
            storage_item("2026/10/13/a.png", "2026-10-13"),
            storage_item("2026/10/13/b.png", "2026-10-13"),
        ])

        removed = image_service.delete_images(conversation_id=image_service.UNLINKED_CONVERSATION_ID)

        self.assertEqual(removed, {"removed": 1})
        self.assertEqual(storage.deleted, ["2026/10/13/b.png"])

    def test_delete_by_conversation_preserves_prompt_reference_images(self) -> None:
        refs = [
            {"conversation_id": "c1", "title": "会话一", "updated_at": "2026-10-13T01:00:00.000Z", "filenames": ["gen.png", "ref.png"]},
        ]
        storage = self.use(
            refs,
            [
                storage_item("2026/10/13/gen.png", "2026-10-13"),
                storage_item("2026/10/13/ref.png", "2026-10-13"),
            ],
            prompt_refs={"2026/10/13/ref.png"},
        )

        removed = image_service.delete_images(conversation_id="c1")

        # ref.png 被提示词引用，不删磁盘文件；只删纯生成图 gen.png
        self.assertEqual(removed, {"removed": 1})
        self.assertEqual(storage.deleted, ["2026/10/13/gen.png"])

    def test_delete_by_conversation_rejects_ambiguous_multi_owner_id(self) -> None:
        from fastapi import HTTPException

        refs = [
            {"conversation_id": "c1", "owner_id": "u1", "title": "A", "updated_at": "2026-10-13T01:00:00.000Z", "filenames": ["a.png"]},
            {"conversation_id": "c1", "owner_id": "u2", "title": "B", "updated_at": "2026-10-13T02:00:00.000Z", "filenames": ["b.png"]},
        ]
        storage = self.use(refs, [
            storage_item("2026/10/13/a.png", "2026-10-13"),
            storage_item("2026/10/13/b.png", "2026-10-13"),
        ])

        with self.assertRaises(HTTPException) as ctx:
            image_service.delete_images(conversation_id="c1")
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertEqual(storage.deleted, [])

    def test_list_images_backend_pagination_and_tags(self) -> None:
        items = [
            storage_item("2026/10/13/a.png", "2026-10-13"),
            storage_item("2026/10/13/b.png", "2026-10-13"),
            storage_item("2026/10/13/c.png", "2026-10-13"),
        ]
        self.use([], items)
        with mock.patch(
            "services.image_service.load_tags",
            return_value={
                "2026/10/13/a.png": ["收藏"],
                "2026/10/13/c.png": ["收藏", "人像"],
            },
        ):
            page1 = image_service.list_images("http://app.test", page=1, page_size=2)
            page2 = image_service.list_images("http://app.test", page=2, page_size=2)
            tagged = image_service.list_images("http://app.test", tags=["收藏"], page=1, page_size=1)

        self.assertNotIn("groups", page1)
        self.assertEqual(page1["total"], 3)
        self.assertEqual(page1["page_count"], 2)
        self.assertEqual([item["name"] for item in page1["items"]], ["a.png", "b.png"])
        self.assertEqual([item["name"] for item in page2["items"]], ["c.png"])
        self.assertEqual(tagged["total"], 2)
        self.assertEqual(tagged["unfiltered_total"], 3)
        self.assertEqual(tagged["page_count"], 2)
        self.assertEqual([item["name"] for item in tagged["items"]], ["a.png"])


if __name__ == "__main__":
    unittest.main()
