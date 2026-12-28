import base64
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.system import create_router
from services import image_conversation_service as conv_mod
from services import image_storage_service as storage_mod
from services import image_tags_service as tags_mod
from services.config import ConfigStore
from services.image_sqlite_store import ImageSQLiteStore
from services.protocol.conversation import format_image_result


class ImageTagRulesTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.config_path = self.root / "config.json"
        self.config_path.write_text('{"auth-key": "admin-secret"}\n', encoding="utf-8")
        self.store_cfg = ConfigStore(self.config_path)
        self.enterContext(mock.patch("services.config.DATA_DIR", self.root))
        self.enterContext(mock.patch("api.system.require_admin", return_value={"id": "admin", "role": "admin"}))
        self.enterContext(mock.patch("api.system.config", self.store_cfg))
        self.enterContext(mock.patch.object(tags_mod, "config", self.store_cfg))
        self.enterContext(mock.patch.object(storage_mod, "config", self.store_cfg))
        self.enterContext(mock.patch.object(tags_mod, "TAGS_FILE", self.root / "image_tags.json"))
        self.enterContext(mock.patch.object(tags_mod, "_sqlite_store", return_value=None))

    def api_client(self) -> TestClient:
        app = FastAPI()
        app.include_router(create_router("1.11.0"))
        return self.enterContext(TestClient(app))

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_config_rules_validate_persist_and_survive_settings_update(self) -> None:
        saved = self.store_cfg.set_image_tag_rules([
            {"tag": "65系", "pattern": r"65[A-Z]", "enabled": True},
            {"id": "custom-1", "tag": "黑莲", "pattern": "黑莲夜栖", "enabled": False},
        ])
        self.assertEqual(len(saved), 2)
        self.assertTrue(saved[0]["id"].startswith("rule-"))
        self.assertEqual(saved[1]["id"], "custom-1")
        self.assertFalse(saved[1]["enabled"])

        # 普通设置保存不应覆盖 image_tag_rules
        self.assertNotIn("image_tag_rules", self.store_cfg.get())
        updated = self.store_cfg.update({"log_level": "debug", "image_tag_rules": []})
        self.assertNotIn("image_tag_rules", updated)
        self.assertEqual(self.store_cfg.get_image_tag_rules(), saved)
        reloaded = ConfigStore(self.config_path)
        self.assertEqual(reloaded.get_image_tag_rules(), saved)
        self.assertEqual(len(reloaded.get_image_tag_rules()), 2)
        self.assertEqual(reloaded.get_image_tag_rules()[0]["pattern"], r"65[A-Z]")

        # 非法正则、空标签、空正则应报错
        with self.assertRaises(ValueError):
            self.store_cfg.set_image_tag_rules([{"tag": "坏规则", "pattern": "[unclosed"}])
        with self.assertRaises(ValueError):
            self.store_cfg.set_image_tag_rules([{"tag": "", "pattern": "65[A-Z]"}])
        with self.assertRaises(ValueError):
            self.store_cfg.set_image_tag_rules([{"tag": "空正则", "pattern": "   "}])

    def test_failed_config_write_keeps_previous_settings_and_rules(self) -> None:
        self.store_cfg.set_image_tag_rules([{"tag": "A", "pattern": "abc"}])
        before = ConfigStore(self.config_path).data
        with mock.patch.object(Path, "write_text", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                self.store_cfg.set_image_tag_rules([])
            with self.assertRaises(OSError):
                self.store_cfg.update({"image_retention_days": 12})
        self.assertEqual(self.store_cfg.data, before)
        self.assertEqual(ConfigStore(self.config_path).data, before)

    def test_settings_api_cannot_replace_rules_and_empty_put_is_rejected(self) -> None:
        saved = self.store_cfg.set_image_tag_rules([{"tag": "A", "pattern": "abc"}])
        client = self.api_client()
        self.assertNotIn("image_tag_rules", client.get("/api/settings").json()["config"])
        response = client.post("/api/settings", json={"image_tag_rules": [{"tag": "B", "pattern": "b"}]})
        self.assertNotIn("image_tag_rules", response.json()["config"])
        self.assertEqual(client.put("/api/images/tag-rules", json={}).status_code, 422)
        self.assertEqual(ConfigStore(self.config_path).get_image_tag_rules(), saved)

    def test_invalid_patterns_return_400_on_save_preview_and_apply(self) -> None:
        client = self.api_client()
        url = "/api/images/tag-rules"
        for pattern in ("(?i)abc", "(?i:abc)", "x(?mi-s:abc)", "a{4294967296}", "[", " "):
            with self.subTest(pattern=pattern):
                rule = {"tag": "A", "pattern": pattern}
                for response in (
                    client.put(url, json={"rules": [rule]}),
                    client.post(url + "/preview", json=rule),
                    client.post(url + "/apply", json=rule),
                ):
                    self.assertEqual(response.status_code, 400)
                    if "i" in pattern:
                        self.assertIn("正则规则严格区分大小写，不支持 (?i) 等忽略大小写标志", response.text)
        for pattern in (r"\(\?i:abc\)", "[a(?i:b)]", "(?-i:abc)"):
            self.assertEqual(client.put(url, json={"rules": [{"tag": "A", "pattern": pattern}]}).status_code, 200)

    def test_invalid_tag_names_and_duplicate_rules(self) -> None:
        client = self.api_client()
        url = "/api/images/tag-rules"
        for tag in ("a/b", "a,b"):
            rule = {"tag": tag, "pattern": "abc"}
            for response in (
                client.put(url, json={"rules": [rule]}),
                client.post(url + "/apply", json=rule),
                client.post("/api/images/tags", json={"path": "a.webp", "tags": ["ok", tag]}),
            ):
                self.assertEqual(response.status_code, 400)
                self.assertIn("标签名不能包含 / 或英文逗号", response.text)
        self.assertEqual(tags_mod.get_tags("a.webp"), [])
        rule = {"tag": "A", "pattern": "abc"}
        self.assertEqual(client.put(url, json={"rules": [rule, {**rule, "enabled": False}]}).status_code, 400)
        self.assertEqual(client.put(url, json={"rules": [rule, {**rule, "pattern": "def"}]}).status_code, 200)

    def test_duplicate_stored_tags_do_not_mask_an_addition(self) -> None:
        store = ImageSQLiteStore(self.root / "image_store.db")
        with store.connect(immediate=True) as conn:
            conn.execute("INSERT INTO image_tags (rel, tags_json) VALUES (?, ?)", ("a.webp", '["A","A"]'))
        tags_mod.save_tags({"a.webp": ["A", "A"]})
        for backend in (store, None):
            with self.subTest(backend=backend), mock.patch.object(tags_mod, "_sqlite_store", return_value=backend):
                self.assertEqual(tags_mod.add_tag_many({"a.webp"}, "B"), 1)
                self.assertEqual(tags_mod.get_tags("a.webp"), ["A", "B"])
                self.assertEqual(tags_mod.add_tag_many({"a.webp"}, "B"), 0)

    def test_add_tags_many_merges_atomically_in_sqlite_and_json(self) -> None:
        sqlite_store = ImageSQLiteStore(self.root / "image_store.db")
        sqlite_store.set_tags("2026/12/a.webp", ["收藏"])
        added = sqlite_store.add_tags_many({"2026/12/a.webp", "2026/12/b.webp"}, ["65系"])
        self.assertEqual(added, 2)
        self.assertEqual(sqlite_store.get_tags("2026/12/a.webp"), ["收藏", "65系"])
        self.assertEqual(sqlite_store.get_tags("2026/12/b.webp"), ["65系"])
        # 重复追加返回 0 且不重复写入
        self.assertEqual(sqlite_store.add_tags_many({"2026/12/a.webp", "2026/12/b.webp"}, ["65系"]), 0)

        # JSON 后端同样行为一致
        tags_file = self.root / "image_tags.json"
        with (
            mock.patch.object(tags_mod, "_sqlite_store", return_value=None),
            mock.patch.object(tags_mod, "TAGS_FILE", tags_file),
        ):
            tags_mod.save_tags({"2026/12/a.webp": ["收藏"]})
            count = tags_mod.add_tag_many({"2026/12/a.webp", "2026/12/b.webp"}, "65系")
            self.assertEqual(count, 2)
            self.assertEqual(tags_mod.load_tags(), {
                "2026/12/a.webp": ["收藏", "65系"],
                "2026/12/b.webp": ["65系"],
            })
            self.assertEqual(tags_mod.add_tag_many({"2026/12/a.webp"}, "65系"), 0)

    def test_legacy_history_skips_stale_index_and_checks_each_candidate_once(self) -> None:
        store = ImageSQLiteStore(self.root / "image_store.db")
        service = conv_mod.ImageConversationService(self.root / "conversations.json", sqlite_store=store)
        storage = storage_mod.ImageStorageService(self.root / "index.json", sqlite_store=store)
        storage._update_index({"gone.webp": {"local": True}, "live.webp": {"local": True}, "dav.webp": {"webdav": True}})
        (self.store_cfg.images_dir / "live.webp").write_bytes(b"image")
        service.save_conversations({"id": "owner"}, [{
            "id": "legacy",
            "prompt": "旧会话",
            "images": [{"url": f"/images/{name}.webp"} for name in ("gone", "live", "gone", "live", "dav")],
        }])
        with (
            mock.patch.object(conv_mod, "image_conversation_service", service),
            mock.patch.object(storage_mod, "image_storage_service", storage),
            mock.patch.object(storage, "exists", wraps=storage.exists) as exists,
            mock.patch.object(tags_mod, "_sqlite_store", return_value=store),
        ):
            preview = tags_mod.preview_tag_rule("旧会话", conversation_id="legacy")
            self.assertEqual(preview["matched_images"], 2)
            self.assertEqual(preview["matched_turns"], 1)
            self.assertCountEqual(exists.call_args_list, [mock.call(name) for name in ("gone.webp", "live.webp", "dav.webp")])
            result = tags_mod.apply_tag_rule("旧会话", "旧图")
            self.assertEqual(result["tagged_images"], 2)
            self.assertEqual(store.load_all_tags(), {"live.webp": ["旧图"], "dav.webp": ["旧图"]})

    def test_same_id_across_owners_is_counted_globally_and_conflicts_when_scoped(self) -> None:
        client = self.api_client()
        for store in (ImageSQLiteStore(self.root / "image_store.db"), None):
            path = self.root / "conversations.json"
            service = conv_mod.ImageConversationService(path, sqlite_store=store)
            storage = storage_mod.ImageStorageService(self.root / "index.json", sqlite_store=store)
            for owner in ("first", "second"):
                rel = f"{owner}.webp"
                storage._update_index({rel: {"webdav": True}})
                service.save_conversations({"id": owner}, [{
                    "id": "shared",
                    "turns": [{"prompt": "命中", "images": [{"url": f"/images/{rel}"}]}],
                }])
            with (
                self.subTest(backend=store),
                mock.patch.object(conv_mod, "image_conversation_service", conv_mod.ImageConversationService(path, sqlite_store=store)),
                mock.patch.object(storage_mod, "image_storage_service", storage),
                mock.patch.object(tags_mod, "_sqlite_store", return_value=store),
            ):
                rule = {"pattern": "命中", "tag": "A", "conversation_id": "shared"}
                for action in ("preview", "apply"):
                    response = client.post(f"/api/images/tag-rules/{action}", json=rule)
                    self.assertEqual(response.status_code, 409)
                    self.assertIn("多个用户", response.text)
                self.assertEqual(tags_mod.load_tags(), {})
                self.assertEqual(tags_mod.preview_tag_rule("命中")["matched_conversations"], 2)
                self.assertEqual(tags_mod.apply_tag_rule("命中", "A")["matched_conversations"], 2)

    def test_preview_and_apply_case_sensitive_and_excludes_references_and_deleted(self) -> None:
        sqlite_store = ImageSQLiteStore(self.root / "image_store.db")
        sqlite_store.set_tags("2026/12/hit1.webp", ["65系"])
        conversations = [
            {
                "id": "conv-1",
                "title": "变体系列一",
                "turns": [
                    {
                        "id": "t1",
                        "prompt": "### 变体65A｜黑莲夜栖",
                        "referenceImages": [{"url": "http://app.test/images/inputs/base-ref.webp"}],
                        "images": [
                            {"id": "i1", "status": "success", "url": "http://app.test/images/2026/12/hit1.webp"},
                            {"id": "i2", "status": "success", "url": "http://app.test/images/2026/12/hit2.webp"},
                            {"id": "i3", "status": "success", "url": "http://app.test/images/2026/12/missing.webp"},
                            {"id": "i4", "status": "success", "removed": True, "url": "http://app.test/images/2026/12/removed.webp"},
                            {"id": "i5", "status": "error", "url": "http://app.test/images/2026/12/err.webp"},
                        ],
                    },
                    {
                        # 小写 65a 在区分大小写下不得命中 65[A-Z]
                        "id": "t2",
                        "prompt": "### 变体65a｜小写不命中",
                        "images": [
                            {"id": "i6", "status": "success", "url": "http://app.test/images/2026/12/lower.webp"},
                        ],
                    },
                    {
                        "id": "t3",
                        "prompt": "### 变体65Z｜已删除结果",
                        "resultsDeleted": True,
                        "images": [
                            {"id": "i7", "status": "success", "url": "http://app.test/images/2026/12/deleted-turn.webp"},
                        ],
                    },
                ],
            },
            {
                "id": "conv-2",
                "title": "变体系列二",
                "turns": [
                    {
                        "id": "t4",
                        "prompt": "### 变体65M｜第二会话",
                        "images": [
                            {"id": "i8", "status": "success", "url": "http://app.test/images/2026/12/hit3.webp"},
                        ],
                    },
                ],
            },
        ]
        disk_items = [
            {"path": "inputs/base-ref.webp"},
            {"path": "2026/12/hit1.webp"},
            {"path": "2026/12/hit2.webp"},
            {"path": "2026/12/removed.webp"},
            {"path": "2026/12/err.webp"},
            {"path": "2026/12/lower.webp"},
            {"path": "2026/12/deleted-turn.webp"},
            {"path": "2026/12/hit3.webp"},
        ]

        service = conv_mod.ImageConversationService(self.root / "conversations.json", sqlite_store=sqlite_store)
        service.save_conversations({"id": "owner"}, conversations)

        with (
            mock.patch.object(tags_mod, "_sqlite_store", return_value=sqlite_store),
            mock.patch.object(conv_mod, "image_conversation_service", service),
            mock.patch.object(storage_mod.image_storage_service, "list_items_fast", return_value=disk_items),
            mock.patch.object(storage_mod.image_storage_service, "exists", return_value=True),
        ):
            preview = tags_mod.preview_tag_rule(r"65[A-Z]", tag="65系")
            self.assertEqual(preview["matched_images"], 3)
            self.assertEqual(preview["new_images"], 2)  # hit1 已打过标
            self.assertEqual(preview["matched_turns"], 2)
            self.assertEqual(preview["matched_conversations"], 2)
            self.assertEqual(len(preview["samples"]), 2)

            # 限定会话预览
            scoped = tags_mod.preview_tag_rule(r"65[A-Z]", tag="65系", conversation_id="conv-2")
            self.assertEqual(scoped["matched_images"], 1)
            self.assertEqual(scoped["new_images"], 1)

            applied = tags_mod.apply_tag_rule(r"65[A-Z]", tag="65系")
            self.assertEqual(applied["matched_images"], 3)
            self.assertEqual(applied["tagged_images"], 2)

            # 参考图、小写、已删除、错误图均不得被打标
            self.assertEqual(sqlite_store.get_tags("2026/12/hit1.webp"), ["65系"])
            self.assertEqual(sqlite_store.get_tags("2026/12/hit2.webp"), ["65系"])
            self.assertEqual(sqlite_store.get_tags("2026/12/hit3.webp"), ["65系"])
            self.assertEqual(sqlite_store.get_tags("inputs/base-ref.webp"), [])
            self.assertEqual(sqlite_store.get_tags("2026/12/lower.webp"), [])
            self.assertEqual(sqlite_store.get_tags("2026/12/missing.webp"), [])
            self.assertEqual(sqlite_store.get_tags("2026/12/removed.webp"), [])
            self.assertEqual(sqlite_store.get_tags("2026/12/deleted-turn.webp"), [])

    def test_partial_image_save_tags_successful_images_and_propagates_failure(self) -> None:
        self.store_cfg.set_image_tag_rules([{"tag": "古风", "pattern": "黑莲"}])
        first = storage_mod.StoredImage(rel="first.webp", url="/images/first.webp", storage="local", size=3)
        items = [{"b64_json": "YWJj"}, {"b64_json": "ZGVm"}]
        with mock.patch.object(storage_mod.image_storage_service, "save", side_effect=[first, OSError("disk full")]):
            with self.assertRaisesRegex(OSError, "disk full"):
                format_image_result(items, prompt="黑莲", response_format="url")
        self.assertEqual(tags_mod.load_tags(), {"first.webp": ["古风"]})

    def test_format_image_result_auto_tags_only_enabled_case_sensitive_rules(self) -> None:
        sqlite_store = ImageSQLiteStore(self.root / "image_store.db")
        self.store_cfg.set_image_tag_rules([
            {"tag": "65系", "pattern": r"65[A-Z]", "enabled": True},
            {"tag": "未启用", "pattern": r"65[A-Z]", "enabled": False},
            {"tag": "古风", "pattern": "黑莲", "enabled": True},
        ])
        fake_stored = storage_mod.StoredImage(
            rel="2026/12/auto.webp",
            url="http://app.test/images/2026/12/auto.webp",
            storage="local",
            size=123,
        )
        png_b64 = base64.b64encode(b"fake-image-bytes").decode("ascii")
        with (
            mock.patch.object(tags_mod, "config", self.store_cfg),
            mock.patch.object(tags_mod, "_sqlite_store", return_value=sqlite_store),
            mock.patch.object(storage_mod.image_storage_service, "save", return_value=fake_stored),
        ):
            res = format_image_result(
                [{"b64_json": png_b64}],
                prompt="变体65K｜黑莲夜栖",
                response_format="url",
                base_url="http://app.test",
            )
            self.assertEqual(res["data"][0]["url"], fake_stored.url)
            self.assertEqual(sqlite_store.get_tags("2026/12/auto.webp"), ["65系", "古风"])

        # 异常兜底：自动打标异常绝不影响出图结果
        with (
            mock.patch.object(tags_mod, "config", self.store_cfg),
            mock.patch.object(tags_mod, "add_tags_many", side_effect=RuntimeError("db busy")),
            mock.patch.object(storage_mod.image_storage_service, "save", return_value=fake_stored),
        ):
            res = format_image_result(
                [{"b64_json": png_b64}],
                prompt="变体65K｜黑莲夜栖",
                response_format="url",
                base_url="http://app.test",
            )
            self.assertEqual(len(res["data"]), 1)

    def test_api_blocks_deleting_favorite_tag_and_preserves_tags_when_deleting_rule(self) -> None:
        sqlite_store = ImageSQLiteStore(self.root / "image_store.db")
        sqlite_store.set_tags("2026/12/a.webp", ["收藏", "65系"])
        self.store_cfg.set_image_tag_rules([
            {"id": "r1", "tag": "65系", "pattern": r"65[A-Z]", "enabled": True},
        ])

        client = self.api_client()
        with mock.patch.object(tags_mod, "_sqlite_store", return_value=sqlite_store):
            # 禁止整类删除「收藏」
            self.assertEqual(client.delete("/api/images/tags/%20").status_code, 400)
            resp_fav = client.delete("/api/images/tags/%20收藏%20")
            self.assertEqual(resp_fav.status_code, 400)
            self.assertIn("收藏", sqlite_store.get_tags("2026/12/a.webp"))

            # 删除规则只删规则，不动已打在图上的标签
            resp_clear = client.put("/api/images/tag-rules", json={"rules": []})
            self.assertEqual(resp_clear.status_code, 200)
            self.assertEqual(resp_clear.json()["rules"], [])
            self.assertEqual(sqlite_store.get_tags("2026/12/a.webp"), ["收藏", "65系"])

            # 普通自定义标签仍可正常删除
            resp_del = client.delete("/api/images/tags/%2065系%20")
            self.assertEqual(resp_del.status_code, 200)
            self.assertEqual(resp_del.json()["removed_from"], 1)
            self.assertEqual(sqlite_store.get_tags("2026/12/a.webp"), ["收藏"])

    def test_tag_counts_rename_merge_and_rule_sync_in_sqlite_and_json(self) -> None:
        for backend in ("sqlite", "json"):
            with self.subTest(backend=backend):
                store = ImageSQLiteStore(self.root / f"rename_{backend}.db") if backend == "sqlite" else None
                tags_file = self.root / f"tags_{backend}.json"
                self.store_cfg.set_image_tag_rules([
                    {"id": "r1", "tag": "旧分组", "pattern": r"7[4-7][A-Z]", "enabled": True},
                    {"id": "r2", "tag": "目标分组", "pattern": r"7[4-7][A-Z]", "enabled": False},
                    {"id": "r3", "tag": "旧分组", "pattern": "黑莲", "enabled": True},
                ])
                with (
                    mock.patch.object(tags_mod, "_sqlite_store", return_value=store),
                    mock.patch.object(tags_mod, "TAGS_FILE", tags_file),
                ):
                    tags_mod.save_tags({
                        "a.webp": ["旧分组", "收藏", "旧分组"],
                        "b.webp": ["旧分组", "目标分组"],
                        "c.webp": ["普通"],
                    })
                    counts = tags_mod.get_all_tag_counts()
                    # 收藏置顶，其余按数量降序、同数按名称升序，且同图重复标签只计 1 次
                    self.assertEqual(counts, [
                        {"tag": "收藏", "count": 1},
                        {"tag": "旧分组", "count": 2},
                        {"tag": "普通", "count": 1},
                        {"tag": "目标分组", "count": 1},
                    ])

                    # 合并重命名：旧分组 -> 目标分组，自动去重图片标签并同步去重自动规则（保留 enabled=True）
                    res = tags_mod.rename_tag("旧分组", "目标分组")
                    self.assertEqual(res, {"updated_images": 2, "updated_rules": 2})
                    self.assertEqual(tags_mod.get_tags("a.webp"), ["目标分组", "收藏"])
                    self.assertEqual(tags_mod.get_tags("b.webp"), ["目标分组"])
                    self.assertEqual(tags_mod.get_tags("c.webp"), ["普通"])

                    synced_rules = self.store_cfg.get_image_tag_rules()
                    self.assertEqual(len(synced_rules), 2)
                    by_pattern = {rule["pattern"]: rule for rule in synced_rules}
                    self.assertEqual(by_pattern[r"7[4-7][A-Z]"]["tag"], "目标分组")
                    self.assertTrue(by_pattern[r"7[4-7][A-Z]"]["enabled"])
                    self.assertEqual(by_pattern["黑莲"]["tag"], "目标分组")

                    # 非法改名全部拦截
                    for old_tag, new_tag in (
                        ("", "新名"),
                        ("收藏", "新名"),
                        ("普通", "收藏"),
                        ("普通", "参考图"),
                        ("普通", "生成图"),
                        ("普通", "bad/name"),
                        ("普通", "bad,name"),
                        ("普通", "普通"),
                    ):
                        with self.assertRaises(ValueError):
                            tags_mod.rename_tag(old_tag, new_tag)

    def test_api_tag_counts_rename_and_body_delete(self) -> None:
        sqlite_store = ImageSQLiteStore(self.root / "api_tags.db")
        weird_tag = "[54-57][A-Z]task22-仙门秘境"
        sqlite_store.set_tags("2026/12/a.webp", ["收藏", weird_tag])
        sqlite_store.set_tags("2026/12/b.webp", [weird_tag])
        self.store_cfg.set_image_tag_rules([
            {"id": "r1", "tag": weird_tag, "pattern": r"5[4-7][A-Z]", "enabled": True},
        ])

        client = self.api_client()
        with mock.patch.object(tags_mod, "_sqlite_store", return_value=sqlite_store):
            resp_list = client.get("/api/images/tags")
            self.assertEqual(resp_list.status_code, 200)
            payload = resp_list.json()
            self.assertEqual(payload["tags"], ["收藏", weird_tag])
            self.assertEqual(payload["items"], [
                {"tag": "收藏", "count": 1},
                {"tag": weird_tag, "count": 2},
            ])

            # POST /api/images/tags/rename 重命名含方括号的旧标签并同步规则
            resp_rename = client.post(
                "/api/images/tags/rename",
                json={"old_tag": weird_tag, "new_tag": "仙门秘境54-57"},
            )
            self.assertEqual(resp_rename.status_code, 200)
            self.assertEqual(resp_rename.json()["updated_images"], 2)
            self.assertEqual(resp_rename.json()["updated_rules"], 1)
            self.assertEqual(sqlite_store.get_tags("2026/12/a.webp"), ["收藏", "仙门秘境54-57"])
            self.assertEqual(self.store_cfg.get_image_tag_rules()[0]["tag"], "仙门秘境54-57")

            # 非法重命名返回 400
            self.assertEqual(
                client.post("/api/images/tags/rename", json={"old_tag": "收藏", "new_tag": "其他"}).status_code,
                400,
            )
            self.assertEqual(
                client.post("/api/images/tags/rename", json={"old_tag": "仙门秘境54-57", "new_tag": "收藏"}).status_code,
                400,
            )

            # POST /api/images/tags/delete 拒绝删收藏，支持删自定义标签（含特殊字符）
            self.assertEqual(client.post("/api/images/tags/delete", json={"tag": "收藏"}).status_code, 400)
            self.assertEqual(client.post("/api/images/tags/delete", json={"tag": "  "}).status_code, 400)
            sqlite_store.set_tags("2026/12/c.webp", [weird_tag])
            resp_del = client.post("/api/images/tags/delete", json={"tag": weird_tag})
            self.assertEqual(resp_del.status_code, 200)
            self.assertEqual(resp_del.json()["removed_from"], 1)
            self.assertEqual(sqlite_store.get_tags("2026/12/c.webp"), [])


if __name__ == "__main__":
    unittest.main()
