from __future__ import annotations

import io
import json
import tarfile
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

from scripts import image_store_tool
from services.backup_service import BackupService
from services.image_conversation_service import ImageConversationService
from services.image_sqlite_store import ImageSQLiteStore, _conversation_filename
from services.image_task_service import ImageTaskService


class ImageSQLiteStoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.db_path = self.root / "image_store.db"

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_upgrade_v1_imports_only_index_once(self):
        store = ImageSQLiteStore(self.db_path)
        with store.connect(immediate=True) as conn:
            conn.execute("DROP TABLE image_index")
            conn.execute("UPDATE image_store_meta SET value='1' WHERE key='schema_version'")
            conn.execute("INSERT INTO image_store_meta VALUES ('json_import_completed', '1')")
        old = ImageSQLiteStore(self.db_path, create_if_missing=False)
        self.assertTrue(old.is_empty())
        old.export_to_json_dir(self.root / "legacy")
        self.assertFalse((self.root / "legacy/image_index.json").exists())
        (self.root / "image_tags.json").write_text('{"stale.png":["old"]}', encoding="utf-8")
        source = self.root / "image_index.json"
        source.write_text('{"items":{"ok.png":{},"../bad.png":{}}}', encoding="utf-8")
        upgraded = ImageSQLiteStore(self.db_path)
        with self.assertRaises(ValueError):
            upgraded.ensure_migrated_from_json(self.root)
        self.assertTrue(source.exists())
        self.assertIsNone(upgraded.get_meta("index_import_completed"))
        self.assertNotIn("index", upgraded.export_snapshot())
        self.assertEqual(upgraded.load_image_index(), {})

        items = {"a.png": {"webdav": True, "path": "a.png", "width": 200}}
        source.write_text(json.dumps({"items": items}), encoding="utf-8")
        self.assertEqual(upgraded.ensure_migrated_from_json(self.root), {"index": 1})
        self.assertEqual(upgraded.get_meta("schema_version"), "2")
        self.assertEqual(upgraded.export_snapshot()["tags"], {})
        self.assertEqual(upgraded.load_image_index(), items)
        self.assertTrue((self.root / "image_index.json.migrated").exists())
        upgraded.update_image_index({}, {"a.png"})
        source.write_text(json.dumps({"items": items}), encoding="utf-8")
        self.assertIsNone(ImageSQLiteStore(self.db_path).ensure_migrated_from_json(self.root))
        self.assertEqual(upgraded.export_snapshot()["index"], {})
        self.assertEqual(upgraded.load_image_index(), {})

    def test_cleanup_tags_in_bulk_for_both_backends(self):
        from services import image_tags_service as tags

        for store in (None, ImageSQLiteStore(self.db_path)):
            with self.subTest(sqlite=store is not None), (
                mock.patch.object(tags, "_sqlite_store", return_value=store)
            ), mock.patch.object(tags, "TAGS_FILE", self.root / "image_tags.json"):
                tags.save_tags({"a.png": ["a"], "b.png": ["b"], "c.png": ["收藏"]})
                tags.remove_tags_many({"a.png", "b.png", "missing.png"})
                self.assertEqual(tags.load_tags(), {"c.png": ["收藏"]})

    def test_index_round_trip_and_partial_restore(self):
        store = ImageSQLiteStore(self.db_path)
        rel = "inputs/2026/10/01/参考.png"
        items = {rel: {"rel": rel, "webdav": True, "remote_url": "https://dav.example.test/a.png"}}
        (self.root / "image_index.json").write_text(json.dumps({"items": items}), encoding="utf-8")
        self.assertEqual(store.ensure_migrated_from_json(self.root)["index"], 1)
        exported = self.root / "export"
        self.assertEqual(store.export_to_json_dir(exported)["index"], 1)
        restored = ImageSQLiteStore(self.root / "restored.db")
        restored.import_from_json_dir(exported, require_source=True)
        self.assertEqual(restored.load_image_index(), items)
        (exported / "image_index.json").unlink()
        restored.import_from_json_dir(exported, replace=True, require_source=True)
        self.assertEqual(restored.load_image_index(), items)
        self.assertNotIn("index", restored.export_snapshot(include_index=False))
        (exported / "image_index.json").write_text('{"items":{}}', encoding="utf-8")
        restored.import_from_json_dir(exported, replace=True, require_source=True)
        self.assertTrue(restored.is_empty())

    def test_partial_export_does_not_clear_destination_index(self):
        partial = ImageSQLiteStore(self.db_path)
        (self.root / "image_tags.json").write_text("{}", encoding="utf-8")
        partial.import_from_json_dir(self.root, require_source=True)
        exported = self.root / "partial"
        partial.export_to_json_dir(exported)
        self.assertFalse((exported / "image_index.json").exists())
        target = ImageSQLiteStore(self.root / "target.db")
        items = {"remote.png": {"webdav": True, "remote_url": "https://dav.example.test/remote.png"}}
        target.update_image_index(items)
        target.import_from_json_dir(exported, replace=True, require_source=True)
        self.assertEqual(target.load_image_index(), items)

    def test_backup_exports_sqlite_index_for_tasks_or_images(self):
        store = ImageSQLiteStore(self.db_path)
        items = {"a.png": {"path": "a.png", "local": True}}
        store.ensure_migrated_from_json(self.root)
        store.update_image_index(items)
        with (
            mock.patch("services.backup_service.config") as cfg,
            mock.patch("services.backup_service.is_sqlite_image_store", return_value=True),
            mock.patch("services.backup_service.get_image_sqlite_store", return_value=store),
        ):
            cfg.get_storage_backend.return_value.get_backend_info.return_value = {}
            cfg.images_dir = self.root / "images"
            cfg.images_dir.mkdir()
            cfg.app_version = "test"
            for component in ("image_tasks", "images", "image_conversations"):
                with self.subTest(component=component):
                    blob = BackupService()._build_backup_archive({"include": {component: True}}, trigger="test")
                    with tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz") as archive:
                        if component == "image_conversations":
                            self.assertNotIn("data/image_index.json", archive.getnames())
                        else:
                            self.assertEqual(json.load(archive.extractfile("data/image_index.json")), {"items": items})

    def test_migration_marker_prevents_resurrection_after_clear(self) -> None:
        data_dir = self.root / "data"
        conv_dir = data_dir / "image_conversations"
        conv_dir.mkdir(parents=True)
        conv = {
            "id": "c1",
            "owner_id": "u1",
            "title": "旧会话",
            "model": "gpt-image-2",
            "createdAt": "2026-10-01T00:00:00.000Z",
            "updatedAt": "2026-10-01T01:00:00.000Z",
            "turns": [],
        }
        (conv_dir / _conversation_filename("u1", "c1")).write_text(
            json.dumps(conv, ensure_ascii=False), encoding="utf-8"
        )
        (data_dir / "image_tags.json").write_text(
            json.dumps({"2026/10/01/a.webp": ["收藏"]}, ensure_ascii=False), encoding="utf-8"
        )

        store = ImageSQLiteStore(self.db_path)
        stats = store.ensure_migrated_from_json(data_dir, archive_sources=False)
        self.assertEqual(stats, {"tasks": 0, "conversations": 1, "tags": 1, "index": 0})

        # 清空会话后重启，即使旧 JSON 文件仍在，也不得复活已删会话
        store.clear_conversations("u1")
        self.assertEqual(store.list_conversation_summaries("u1"), [])

        restarted = ImageSQLiteStore(self.db_path)
        self.assertIsNone(restarted.ensure_migrated_from_json(data_dir, archive_sources=False))
        self.assertEqual(restarted.list_conversation_summaries("u1"), [])

    def test_migration_aborts_on_corrupted_json_without_partial_commit(self) -> None:
        data_dir = self.root / "broken_data"
        data_dir.mkdir(parents=True)
        (data_dir / "image_tasks.json").write_text("{broken json", encoding="utf-8")
        (data_dir / "image_tags.json").write_text(
            json.dumps({"2026/10/01/a.webp": ["收藏"]}), encoding="utf-8"
        )

        store = ImageSQLiteStore(self.db_path)
        with self.assertRaises(ValueError):
            store.ensure_migrated_from_json(data_dir, archive_sources=False)
        self.assertIsNone(store.get_meta("json_import_completed"))
        self.assertTrue(store.is_empty())

    def test_task_service_sqlite_batch_cancel_order_and_recovery(self) -> None:
        store = ImageSQLiteStore(self.db_path)
        release_event = threading.Event()
        started_event = threading.Event()
        finished_event = threading.Event()

        def fake_gen(payload: dict) -> dict:
            if payload.get("prompt") == "slow":
                started_event.set()
                release_event.wait(timeout=2.0)
                finished_event.set()
            return {"data": [{"url": "http://app.test/images/2026/12/18/a.webp"}]}

        service = ImageTaskService(
            self.root / "unused_tasks.json",
            generation_handler=fake_gen,
            sqlite_store=store,
        )
        identity = {"id": "u1", "name": "user1", "role": "user"}

        # 批量提交先落盘后入队，且重复提交幂等
        batch_items = [
            {"client_task_id": "t2", "mode": "generate", "prompt": "fast-2"},
            {"client_task_id": "t1", "mode": "generate", "prompt": "fast-1"},
        ]
        res1 = service.submit_batch(identity, items=batch_items)
        res2 = service.submit_batch(identity, items=batch_items)
        self.assertEqual([item["id"] for item in res1], ["t2", "t1"])
        self.assertEqual([item["id"] for item in res2], ["t2", "t1"])

        # 等待完成并验证按请求顺序返回 + missing_ids
        deadline = time.time() + 3.0
        while time.time() < deadline:
            listed = service.list_tasks(identity, ["t1", "missing-id", "t2"])
            if all(item["status"] == "success" for item in listed["items"]):
                break
            time.sleep(0.05)
        listed = service.list_tasks(identity, ["t1", "missing-id", "t2"])
        self.assertEqual([item["id"] for item in listed["items"]], ["t1", "t2"])
        self.assertEqual(listed["missing_ids"], ["missing-id"])
        self.assertEqual([item["status"] for item in listed["items"]], ["success", "success"])
        # 终态任务应已从内存活跃表释放
        self.assertNotIn("u1:t1", service._tasks)
        self.assertNotIn("u1:t2", service._tasks)

        # 运行中只更新内存，不能根据数据库里仍为 queued 的状态误停。
        service.submit_generation(identity, client_task_id="t-slow", prompt="slow", model="gpt-image-2", size="1024x1024")
        self.assertTrue(started_event.wait(timeout=2.0))
        cancel_res = service.cancel_tasks(identity, ["t-slow"])
        self.assertEqual(cancel_res["cancelled"], 0)
        self.assertEqual(cancel_res["skipped"], 1)
        self.assertEqual(service._tasks["u1:t-slow"]["status"], "running")
        release_event.set()
        self.assertTrue(finished_event.wait(timeout=2.0))
        service._queue.join()
        db_after_cancel = store.get_task("u1", "t-slow")
        self.assertIsNotNone(db_after_cancel)
        self.assertEqual(db_after_cancel["status"], "success")
        self.assertEqual(db_after_cancel["data"][0]["url"], "http://app.test/images/2026/12/18/a.webp")
        self.assertNotIn("u1:t-slow", service._tasks)

        # 重启恢复：未完成任务标 error 并同步更新 updated_ts，不会被保留期立刻清理掉
        store.upsert_task({
            "id": "t-old-running",
            "owner_id": "u1",
            "status": "running",
            "mode": "generate",
            "model": "gpt-image-2",
            "created_at": "2020-01-01 00:00:00",
            "updated_at": "2020-01-01 00:00:00",
            "updated_ts": 1.0,
        })
        restarted = ImageTaskService(
            self.root / "unused_tasks.json",
            generation_handler=fake_gen,
            retention_days_getter=lambda: 7,
            sqlite_store=store,
        )
        recovered = restarted.list_tasks(identity, ["t-old-running"])["items"]
        self.assertEqual(len(recovered), 1)
        self.assertEqual(recovered[0]["status"], "error")

    def test_conversation_service_sqlite_refs_isolation_and_mark_removed(self) -> None:
        store = ImageSQLiteStore(self.db_path)
        service = ImageConversationService(self.root / "unused_conv.json", sqlite_store=store)
        u1 = {"id": "u1"}
        u2 = {"id": "u2"}

        # 两个不同用户使用相同 conversation_id=c1，引用同一张图
        conv_u1 = {
            "id": "c1",
            "title": "用户1会话",
            "model": "gpt-image-2",
            "createdAt": "2026-12-01T00:00:00.000Z",
            "updatedAt": "2026-12-01T01:00:00.000Z",
            "turns": [{
                "id": "turn1",
                "prompt": "p1",
                "status": "success",
                "referenceImages": [{"name": "r.png", "type": "image/png", "url": "http://app.test/images/inputs/2026/12/01/ref.png"}],
                "maskImages": [],
                "images": [{"id": "img1", "status": "success", "url": "http://app.test/images/2026/12/01/shared.webp"}],
            }],
        }
        conv_u2 = {
            **conv_u1,
            "title": "用户2会话",
        }
        service.save_conversations(u1, [conv_u1])
        service.save_conversations(u2, [conv_u2])

        # SQLite 模式不常驻全量 _items
        self.assertEqual(service._items, {})
        # 跨用户同 conversation_id 应计为 2 个所有者
        owners = service.count_path_owners()
        self.assertEqual(owners.get("2026/12/01/shared.webp"), 2)
        self.assertIn("inputs/2026/12/01/ref.png", service.all_prompt_reference_paths())

        # 旧时间戳不得覆盖新记录
        older = {**conv_u1, "title": "旧标题", "updatedAt": "2026-11-01T00:00:00.000Z"}
        self.assertEqual(service.save_conversations(u1, [older])["count"], 0)
        self.assertEqual(service.get_conversation(u1, "c1")["title"], "用户1会话")

        # 重命名同步更新 summary_json
        service.rename_conversation(u1, "c1", "新标题")
        self.assertEqual(service.list_conversations(u1)["items"][0]["title"], "新标题")

        # mark_images_removed 精准标记并刷新 refs_json
        marked = service.mark_images_removed(["2026/12/01/shared.webp"])
        self.assertEqual(marked, 2)
        self.assertEqual(service.all_referenced_paths(), set())

        # patch_conversation_turns 增量更新、追加与删除轮次，并同步刷新摘要与引用
        patched = service.patch_conversation_turns(
            u1,
            "c1",
            [
                {
                    "id": "turn2",
                    "prompt": "p2",
                    "status": "generating",
                    "referenceImages": [],
                    "maskImages": [],
                    "images": [{"id": "img2", "status": "success", "url": "http://app.test/images/2026/12/02/new.webp"}],
                }
            ],
            updated_at="2026-12-02T01:00:00.000Z",
        )
        self.assertTrue(patched["ok"])
        self.assertEqual(service.list_conversations(u1)["items"][0]["turnCount"], 2)
        self.assertEqual(service.list_conversations(u1)["items"][0]["stats"]["running"], 1)
        self.assertIn("2026/12/02/new.webp", service.all_referenced_paths())
        service.patch_conversation_turns(u1, "c1", [], delete_turn_ids=["turn1"])
        self.assertEqual(len(service.get_conversation(u1, "c1")["turns"]), 1)

    def test_tags_atomic_toggle_and_offline_tool_roundtrip(self) -> None:
        store = ImageSQLiteStore(self.db_path)
        store.set_tags("2026/12/18/a.webp", ["风景"])
        tags = store.toggle_tag_atomic("2026/12/18/a.webp", "收藏", True)
        self.assertEqual(tags, ["风景", "收藏"])
        tags = store.toggle_tag_atomic("2026/12/18/a.webp", "收藏", False)
        self.assertEqual(tags, ["风景"])
        self.assertEqual(store.get_tags_many(["2026/12/18/a.webp", "missing"]), {"2026/12/18/a.webp": ["风景"]})

        # 离线工具导出 → 导入到新库 → 非空默认拒绝 → --replace 部分覆盖保留缺失组件
        export_dir = self.root / "exported"
        self.assertEqual(
            image_store_tool.main(["export", "--db", str(self.db_path), "--output", str(export_dir)]),
            0,
        )
        db2 = self.root / "restored.db"
        self.assertEqual(
            image_store_tool.main(["import", "--db", str(db2), "--source", str(export_dir)]),
            0,
        )
        store2 = ImageSQLiteStore(db2)
        self.assertEqual(store2.get_tags("2026/12/18/a.webp"), ["风景"])

        # 非空库默认拒绝导入
        with self.assertRaises(RuntimeError):
            store2.import_from_json_dir(export_dir, replace=False)

        # 部分备份（仅包含 image_tasks.json）配合 --replace 不清空已有 tags
        partial_dir = self.root / "partial"
        partial_dir.mkdir()
        (partial_dir / "image_tasks.json").write_text(
            json.dumps({"tasks": [{"id": "t9", "owner_id": "u1", "status": "success", "updated_at": "2026-12-18 10:00:00"}]}),
            encoding="utf-8",
        )
        self.assertEqual(
            image_store_tool.main(["import", "--db", str(db2), "--source", str(partial_dir), "--replace"]),
            0,
        )
        self.assertEqual(store2.get_tags("2026/12/18/a.webp"), ["风景"])
        self.assertIsNotNone(store2.get_task("u1", "t9"))

    def test_strict_import_and_export_safety_guards(self) -> None:
        store = ImageSQLiteStore(self.db_path)
        store.upsert_task({
            "id": "keep-1",
            "owner_id": "u1",
            "status": "success",
            "updated_at": "2026-12-18 10:00:00",
            "updated_ts": 100.0,
        })
        store.save_conversations("u1", [{
            "id": "c1",
            "title": "保留会话",
            "model": "gpt-image-2",
            "createdAt": "2026-12-18T00:00:00.000Z",
            "updatedAt": "2026-12-18T01:00:00.000Z",
            "turns": [],
        }])

        # 1. 非法记录（缺 owner_id）执行 import --replace 必须报错，原库数据毫发无损
        bad_dir = self.root / "bad_records"
        bad_dir.mkdir()
        (bad_dir / "image_tasks.json").write_text(
            json.dumps({"tasks": [{"id": "t1", "status": "success"}]}), encoding="utf-8"
        )
        with self.assertRaises(ValueError):
            image_store_tool.main(["import", "--db", str(self.db_path), "--source", str(bad_dir), "--replace"])
        self.assertIsNotNone(store.get_task("u1", "keep-1"))

        # 2. 不存在的 --source 或 --db 必须报错，且 export 不创建空库
        with self.assertRaises(FileNotFoundError):
            image_store_tool.main(["import", "--db", str(self.db_path), "--source", str(self.root / "nope")])
        missing_db = self.root / "does_not_exist.db"
        with self.assertRaises(FileNotFoundError):
            image_store_tool.main(["export", "--db", str(missing_db), "--output", str(self.root / "out1")])
        self.assertFalse(missing_db.exists())

        # 3. 导出到非空目录必须拒绝
        non_empty = self.root / "non_empty"
        non_empty.mkdir()
        (non_empty / "existing.txt").write_text("hi", encoding="utf-8")
        with self.assertRaises(RuntimeError):
            image_store_tool.main(["export", "--db", str(self.db_path), "--output", str(non_empty)])

        # 4. 零会话导出并 --replace 覆盖恢复时，目标会话表应被清空且其他组件保持
        empty_db = ImageSQLiteStore(self.root / "empty_conv.db")
        empty_export = self.root / "empty_export"
        self.assertEqual(
            image_store_tool.main(["export", "--db", str(empty_db.path), "--output", str(empty_export)]),
            0,
        )
        self.assertTrue((empty_export / "image_conversations.json").is_file())
        self.assertEqual(
            image_store_tool.main(["import", "--db", str(self.db_path), "--source", str(empty_export), "--replace"]),
            0,
        )
        self.assertEqual(store.list_conversation_summaries("u1"), [])


if __name__ == "__main__":
    unittest.main()
