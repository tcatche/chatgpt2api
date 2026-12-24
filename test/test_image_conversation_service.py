from __future__ import annotations

import base64
import io
import json
import tempfile
import unittest
from pathlib import Path

from PIL import Image

from services.image_conversation_service import ImageConversationService
from services.image_sqlite_store import ImageSQLiteStore


OWNER = {"id": "owner-1", "name": "Owner", "role": "admin"}
OTHER = {"id": "owner-2", "name": "Other", "role": "user"}


def turn(turn_id: str, status: str = "success", *, results_deleted: bool = False) -> dict:
    return {
        "id": turn_id,
        "prompt": "a red fox",
        "model": "gpt-image-2",
        "mode": "generate",
        "referenceImages": [
            {"name": "ref.png", "type": "image/png", "dataUrl": "data:image/png;base64,AAAA"}
        ],
        "maskImages": [{"name": "mask.png", "type": "image/png", "dataUrl": "data:image/png;base64,BBBB"}],
        "count": 1,
        "size": "1024x1024",
        "ratio": "1:1",
        "tier": "1k",
        "quality": "auto",
        "images": [{"id": "img-1", "status": "success", "url": "/images/a.png"}],
        "createdAt": "2026-10-13T00:00:00.000Z",
        "status": status,
        "resultsDeleted": results_deleted,
    }


def conversation(conversation_id: str, updated_at: str, title: str = "会话", turns: list | None = None) -> dict:
    return {
        "id": conversation_id,
        "title": title,
        "model": "gpt-image-2",
        "createdAt": "2026-10-13T00:00:00.000Z",
        "updatedAt": updated_at,
        "turns": turns if turns is not None else [turn(f"{conversation_id}-turn")],
    }


class ImageConversationServiceTests(unittest.TestCase):
    def make_service(self, path: Path) -> ImageConversationService:
        return ImageConversationService(path)

    def test_card_settings_are_owner_scoped_and_survive_turn_and_full_saves(self):
        for sqlite in (False, True):
            with self.subTest(sqlite=sqlite), tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / "history.json"
                store = ImageSQLiteStore(path.with_suffix(".db")) if sqlite else None
                service = ImageConversationService(path, sqlite_store=store)
                older = conversation("a", "2026-10-12T01:00:00Z")
                first = older["turns"][0]
                first["referenceImages"] = [{"url": "https://host/images/inputs/fox.png"}]
                first["images"].extend([{"status": "error"}, {"status": "error", "removed": True}])
                newer = conversation("b", "2026-10-15T01:00:00Z")
                newer["turns"][0]["referenceImages"] = []
                service.save_conversations(OWNER, [older, newer])
                b, a = service.list_conversations(OWNER)["items"]
                self.assertEqual(b["coverUrl"], "/image-thumbnails/a.png")
                self.assertEqual(a["coverUrl"], "/image-thumbnails/inputs/fox.png")
                self.assertEqual((a["imageCount"], a["failedCount"]), (1, 1))
                self.assertIsNone(service.update_conversation_card(OTHER, "a", pinned=True))
                with self.assertRaises(ValueError):
                    service.update_conversation_card(OWNER, "a", cover="result:invalid:a-turn")
                manual = service.update_conversation_card(OWNER, "a", pinned=True, cover="result:img-1:a-turn")
                self.assertEqual(manual["coverUrl"], "/image-thumbnails/a.png")
                self.assertEqual(manual["updatedAt"], older["updatedAt"])
                service.save_conversations(OWNER, [older])
                extra = turn("second")
                extra["referenceImages"] = [{"url": "/images/inputs/next.png"}]
                extra["images"] = [{"id": "img-2", "status": "success", "url": "/images/b.png"}]
                service.patch_conversation_turns(OWNER, "a", [extra], updated_at="2026-10-13T04:00:00Z")
                service = ImageConversationService(path, sqlite_store=store)
                a, b = service.list_conversations(OWNER)["items"]
                self.assertEqual((a["id"], a["pinned"], a["cover"], a["imageCount"]), ("a", True, manual["cover"], 2))
                reset = service.update_conversation_card(OWNER, "a", cover="")
                self.assertEqual(reset["coverUrl"], "/image-thumbnails/inputs/fox.png")
                override = service.update_conversation_card(OWNER, "a", cover="reference:0:second")
                self.assertEqual(override["coverUrl"], "/image-thumbnails/inputs/next.png")
                service.patch_conversation_turns(OWNER, "a", [], delete_turn_ids=["second"])
                a = service.list_conversations(OWNER)["items"][0]
                self.assertEqual((a["cover"], a["coverUrl"]), ("", "/image-thumbnails/inputs/fox.png"))
                self.assertFalse(service.update_conversation_card(OWNER, "a", pinned=False)["pinned"])

    def test_legacy_inline_cover_only_returns_thumbnail_to_owner(self):
        with tempfile.TemporaryDirectory() as tmp:
            service = self.make_service(Path(tmp) / "history.json")
            buf = io.BytesIO()
            Image.new("RGB", (400, 500), "blue").save(buf, "PNG")
            encoded = base64.b64encode(buf.getvalue()).decode()
            record = conversation("a", "2026-10-12T01:00:00Z")
            record["turns"][0]["referenceImages"][0]["dataUrl"] = "data:image/png;base64," + encoded
            service.save_conversations(OWNER, [record])
            summary = service.list_conversations(OWNER)["items"][0]
            self.assertNotIn(encoded, json.dumps(summary))
            self.assertIsNone(service.inline_cover(OTHER, "a"))
            with Image.open(io.BytesIO(service.inline_cover(OWNER, "a"))) as cover:
                self.assertEqual((cover.format, cover.size), ("WEBP", (160, 200)))

    def test_sqlite_backfills_old_card_summary_without_rewriting_payload(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "old.db"
            store = ImageSQLiteStore(path)
            store.save_conversations("owner", [conversation("a", "2026-10-12T01:00:00Z")])
            with store.connect(immediate=True) as conn:
                conn.execute("UPDATE image_conversations SET summary_json = '{}'")
            before = store.get_conversation("owner", "a")
            store = ImageSQLiteStore(path)
            self.assertEqual(store.list_conversation_summaries("owner")[0]["imageCount"], 1)
            self.assertEqual(store.get_conversation("owner", "a"), before)

    def test_save_returns_ack_and_list_returns_summaries(self):
        with tempfile.TemporaryDirectory() as tmp:
            service = self.make_service(Path(tmp) / "image_conversations.json")
            ack = service.save_conversations(OWNER, [conversation("c1", "2026-10-13T01:00:00.000Z")])
            self.assertEqual(ack, {"ok": True, "count": 1})

            items = service.list_conversations(OWNER)["items"]
            self.assertEqual(len(items), 1)
            summary = items[0]
            self.assertEqual(summary["id"], "c1")
            self.assertEqual(summary["title"], "会话")
            self.assertEqual(summary["turnCount"], 1)
            self.assertEqual(summary["stats"], {"queued": 0, "running": 0})
            # 摘要不得携带 turns / owner_id / base64
            self.assertNotIn("turns", summary)
            self.assertNotIn("owner_id", summary)
            self.assertEqual(service.list_conversations(OTHER)["items"], [])

    def test_summary_counts_queued_and_running_ignoring_deleted_results(self):
        with tempfile.TemporaryDirectory() as tmp:
            service = self.make_service(Path(tmp) / "image_conversations.json")
            service.save_conversations(
                OWNER,
                [
                    conversation(
                        "c1",
                        "2026-10-13T01:00:00.000Z",
                        turns=[
                            turn("t-queued", "queued"),
                            turn("t-running", "generating"),
                            turn("t-done", "success"),
                            turn("t-deleted", "generating", results_deleted=True),
                        ],
                    )
                ],
            )
            summary = service.list_conversations(OWNER)["items"][0]
            self.assertEqual(summary["turnCount"], 4)
            self.assertEqual(summary["stats"], {"queued": 1, "running": 1})

    def test_get_conversation_returns_full_payload_scoped_to_owner(self):
        with tempfile.TemporaryDirectory() as tmp:
            service = self.make_service(Path(tmp) / "image_conversations.json")
            service.save_conversations(OWNER, [conversation("c1", "2026-10-13T01:00:00.000Z")])

            full = service.get_conversation(OWNER, "c1")
            self.assertIsNotNone(full)
            self.assertNotIn("owner_id", full)
            self.assertEqual(full["turns"][0]["prompt"], "a red fox")
            self.assertEqual(full["turns"][0]["referenceImages"][0]["dataUrl"], "data:image/png;base64,AAAA")
            self.assertEqual(full["turns"][0]["maskImages"][0]["dataUrl"], "data:image/png;base64,BBBB")

            self.assertIsNone(service.get_conversation(OTHER, "c1"))
            self.assertIsNone(service.get_conversation(OWNER, "missing"))

    def test_stale_write_does_not_overwrite_newer(self):
        with tempfile.TemporaryDirectory() as tmp:
            service = self.make_service(Path(tmp) / "image_conversations.json")
            service.save_conversations(OWNER, [conversation("c1", "2026-10-13T02:00:00.000Z", title="new")])
            service.save_conversations(OWNER, [conversation("c1", "2026-10-13T01:00:00.000Z", title="old")])

            items = service.list_conversations(OWNER)["items"]
            self.assertEqual(items[0]["title"], "new")

    def test_rename_updates_title_and_order(self):
        with tempfile.TemporaryDirectory() as tmp:
            service = self.make_service(Path(tmp) / "image_conversations.json")
            service.save_conversations(
                OWNER,
                [
                    conversation("c1", "2026-10-13T01:00:00.000Z"),
                    conversation("c2", "2026-10-13T02:00:00.000Z"),
                ],
            )
            self.assertEqual(service.rename_conversation(OWNER, "c1", "重命名"), {"ok": True})
            items = service.list_conversations(OWNER)["items"]
            titles = {item["id"]: item["title"] for item in items}
            self.assertEqual(titles["c1"], "重命名")
            self.assertEqual(items[0]["id"], "c1")

    def test_delete_and_clear_only_affect_owner(self):
        with tempfile.TemporaryDirectory() as tmp:
            service = self.make_service(Path(tmp) / "image_conversations.json")
            service.save_conversations(OWNER, [conversation("c1", "2026-10-13T01:00:00.000Z")])
            service.save_conversations(OTHER, [conversation("c9", "2026-10-13T01:00:00.000Z")])

            self.assertEqual(service.delete_conversation(OWNER, "c1"), {"ok": True})
            self.assertEqual(service.list_conversations(OWNER)["items"], [])
            self.assertEqual([item["id"] for item in service.list_conversations(OTHER)["items"]], ["c9"])

            service.save_conversations(OWNER, [conversation("c2", "2026-10-13T03:00:00.000Z")])
            self.assertEqual(service.clear_conversations(OWNER), {"ok": True})
            self.assertEqual(service.list_conversations(OWNER)["items"], [])
            self.assertEqual(len(service.list_conversations(OTHER)["items"]), 1)

    def test_conversations_survive_reload(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "image_conversations.json"
            service = self.make_service(path)
            service.save_conversations(OWNER, [conversation("c1", "2026-10-13T01:00:00.000Z")])

            reloaded = self.make_service(path)
            items = reloaded.list_conversations(OWNER)["items"]
            self.assertEqual([item["id"] for item in items], ["c1"])
            full = reloaded.get_conversation(OWNER, "c1")
            self.assertEqual(full["turns"][0]["images"][0]["url"], "/images/a.png")

    def test_each_conversation_is_stored_in_its_own_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "image_conversations.json"
            service = self.make_service(path)
            service.save_conversations(
                OWNER,
                [
                    conversation("c1", "2026-10-13T01:00:00.000Z"),
                    conversation("c2", "2026-10-13T02:00:00.000Z"),
                ],
            )

            files = sorted((Path(tmp) / "image_conversations").glob("*.json"))
            self.assertEqual(len(files), 2)

            service.delete_conversation(OWNER, "c1")
            self.assertEqual(len(sorted((Path(tmp) / "image_conversations").glob("*.json"))), 1)

    def test_legacy_single_file_is_migrated_on_load(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "image_conversations.json"
            path.write_text(
                json.dumps(
                    {
                        "conversations": [
                            {"id": "c1", "owner_id": "owner-1", "title": "旧会话", "turns": []},
                        ]
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )

            service = self.make_service(path)

            self.assertEqual([item["id"] for item in service.list_conversations(OWNER)["items"]], ["c1"])
            self.assertTrue(path.with_suffix(".json.migrated").exists())
            self.assertEqual(len(sorted((Path(tmp) / "image_conversations").glob("*.json"))), 1)

    def test_mark_images_removed_flags_only_matching_results(self):
        with tempfile.TemporaryDirectory() as tmp:
            service = self.make_service(Path(tmp) / "image_conversations.json")
            two_images = turn("c1-turn")
            two_images["images"] = [
                {"id": "img-1", "status": "success", "url": "/images/a.png"},
                {"id": "img-2", "status": "success", "url": "/images/b.png"},
            ]
            service.save_conversations(
                OWNER,
                [conversation("c1", "2026-10-13T01:00:00.000Z", turns=[two_images])],
            )

            marked = service.mark_images_removed(["a.png"])

            self.assertEqual(marked, 1)
            images = service.get_conversation(OWNER, "c1")["turns"][0]["images"]
            self.assertEqual(images[0]["status"], "error")
            self.assertIn("已在图片管理中删除", images[0]["error"])
            # 保留 url：共用同一文件的其他会话仍能对上文件名
            self.assertEqual(images[0]["url"], "/images/a.png")
            # 带 removed 标记，批量重试才不会把它当成普通失败图
            self.assertTrue(images[0]["removed"])
            # 没被删除的图不受影响
            self.assertEqual(images[1]["status"], "success")
            self.assertEqual(images[1]["url"], "/images/b.png")
            self.assertFalse(images[1].get("removed"))

    def test_mark_images_removed_can_target_single_conversation(self):
        with tempfile.TemporaryDirectory() as tmp:
            service = self.make_service(Path(tmp) / "image_conversations.json")
            shared_image = [{"id": "img-1", "status": "success", "url": "/images/shared.png"}]
            service.save_conversations(OWNER, [
                conversation("c1", "2026-10-13T01:00:00.000Z", turns=[{**turn("c1-t"), "images": shared_image}]),
                conversation("c2", "2026-10-13T01:00:00.000Z", turns=[{**turn("c2-t"), "images": shared_image}]),
            ])

            marked = service.mark_images_removed(["shared.png"], conversation_id="c1")

            self.assertEqual(marked, 1)
            c1_images = service.get_conversation(OWNER, "c1")["turns"][0]["images"]
            c2_images = service.get_conversation(OWNER, "c2")["turns"][0]["images"]
            # 只标记了指定会话，另一个会话不受影响
            self.assertTrue(c1_images[0]["removed"])
            self.assertFalse(c2_images[0].get("removed"))

    def test_removed_images_are_not_counted_as_references(self):
        with tempfile.TemporaryDirectory() as tmp:
            service = self.make_service(Path(tmp) / "image_conversations.json")
            service.save_conversations(OWNER, [conversation("c1", "2026-10-13T01:00:00.000Z")])
            self.assertEqual(service.get_conversation_paths("c1"), ["a.png"])
            self.assertEqual(service.count_path_owners(), {"a.png": 1})
            self.assertEqual(service.all_referenced_paths(), {"a.png"})

            service.mark_images_removed(["a.png"])

            # 标记后不再算作该会话的引用，图片管理才不会把它重新挂回来
            self.assertEqual(service.get_conversation_paths("c1"), [])
            self.assertEqual(service.count_path_owners(), {})
            self.assertEqual(service.all_referenced_paths(), set())

    def test_mark_images_removed_matches_exact_path(self):
        with tempfile.TemporaryDirectory() as tmp:
            service = self.make_service(Path(tmp) / "image_conversations.json")
            two_images = turn("c1-turn")
            two_images["images"] = [
                {"id": "img-1", "status": "success", "url": "/images/2026/10/a.png"},
                {"id": "img-2", "status": "success", "url": "/images/2026/11/a.png"},
            ]
            service.save_conversations(
                OWNER,
                [conversation("c1", "2026-10-13T01:00:00.000Z", turns=[two_images])],
            )

            # 只删 10 月那份：11 月的同名文件还在磁盘上，不能被误标
            marked = service.mark_images_removed(["2026/10/a.png"])

            self.assertEqual(marked, 1)
            images = service.get_conversation(OWNER, "c1")["turns"][0]["images"]
            self.assertTrue(images[0]["removed"])
            self.assertFalse(images[1].get("removed"))
            self.assertEqual(images[1]["status"], "success")

    def test_mark_images_removed_skips_already_removed_images(self):
        with tempfile.TemporaryDirectory() as tmp:
            service = self.make_service(Path(tmp) / "image_conversations.json")
            service.save_conversations(OWNER, [conversation("c1", "2026-10-13T01:00:00.000Z")])

            self.assertEqual(service.mark_images_removed(["a.png"]), 1)
            # 同一张图再次标记不应重复计数
            self.assertEqual(service.mark_images_removed(["a.png"]), 0)
            images = service.get_conversation(OWNER, "c1")["turns"][0]["images"]
            self.assertTrue(images[0]["removed"])

    def test_mark_images_removed_is_noop_for_unknown_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            service = self.make_service(Path(tmp) / "image_conversations.json")
            service.save_conversations(OWNER, [conversation("c1", "2026-10-13T01:00:00.000Z")])

            self.assertEqual(service.mark_images_removed(["nope.png"]), 0)
            self.assertEqual(service.mark_images_removed([]), 0)
            images = service.get_conversation(OWNER, "c1")["turns"][0]["images"]
            self.assertEqual(images[0]["status"], "success")


if __name__ == "__main__":
    unittest.main()
