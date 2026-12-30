from __future__ import annotations

import sqlite3
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

from fastapi.testclient import TestClient

from api import create_app
from services import image_service
from services.image_conversation_service import ActiveImageTasksConflictError, ImageConversationService
from services.image_sqlite_store import ImageSQLiteStore


def _make_conversation(conv_id: str, title: str, updated_at: str, turns: list[dict]) -> dict:
    return {
        "id": conv_id,
        "title": title,
        "model": "gpt-image-2",
        "createdAt": updated_at,
        "updatedAt": updated_at,
        "turns": turns,
    }


def _make_turn(
    turn_id: str,
    prompt: str,
    images: list[dict],
    *,
    created_at: str = "2026-12-25T10:00:00Z",
    status: str = "error",
    error: str = "",
) -> dict:
    turn = {
        "id": turn_id,
        "prompt": prompt,
        "model": "gpt-image-2",
        "mode": "generate",
        "referenceImages": [],
        "maskImages": [],
        "count": len(images),
        "size": "1024x1024",
        "ratio": "1:1",
        "tier": "1k",
        "quality": "auto",
        "images": images,
        "createdAt": created_at,
        "status": status,
    }
    if error:
        turn["error"] = error
    return turn


class FailureManagerTests(unittest.TestCase):
    def test_dedup_normalization_marks_safety_guards_and_atomic_cleanup(self):
        admin = {"id": "admin", "role": "admin", "name": "Admin"}
        other = {"id": "user-2", "role": "user", "name": "Other"}

        for backend_name in ("sqlite", "json"):
            with tempfile.TemporaryDirectory() as tmp, self.subTest(backend=backend_name):
                root = Path(tmp)
                service = (
                    ImageConversationService(root / "sqlite_convs.json", sqlite_store=ImageSQLiteStore(root / "image_store.db"))
                    if backend_name == "sqlite"
                    else ImageConversationService(root / "json_convs.json")
                )
                conv1 = _make_conversation(
                    "c1",
                    "会话一",
                    "2026-12-25T10:00:00Z",
                    [
                        _make_turn(
                            "t1",
                            "红裙少女\n海边日落",
                            [
                                {"id": "img1", "status": "error", "errorCode": "content_rejected", "error": "内容审核未通过"},
                                {"id": "img2", "status": "error", "errorCode": "content_rejected", "error": "内容审核未通过"},
                            ],
                            error="内容审核未通过",
                        ),
                        _make_turn(
                            "t2",
                            "白猫\n喝咖啡",
                            [
                                {"id": "img3", "status": "success", "url": "/images/cat.webp"},
                                {"id": "img4", "status": "error", "errorCode": "quota_exhausted", "error": "额度不足"},
                                {"id": "img_del1", "status": "error", "error": "图片已删除"},
                                {"id": "img_del2", "status": "error", "removed": True, "error": "图片已在图片管理中删除"},
                            ],
                            created_at="2026-12-25T10:05:00Z",
                            status="success",
                        ),
                        # 较晚的纯成功轮次不应覆盖白猫的最近失败时间与原文
                        _make_turn(
                            "t2_new_ok",
                            "白猫   喝咖啡",
                            [{"id": "img_ok2", "status": "success", "url": "/images/cat2.webp"}],
                            created_at="2026-12-25T15:00:00Z",
                            status="success",
                        ),
                        # 已删除结果的轮次不计入失败统计
                        {
                            **_make_turn(
                                "t_deleted_res",
                                "已删除结果提示词",
                                [{"id": "img_gone", "status": "error", "errorCode": "content_rejected", "error": "拒绝"}],
                            ),
                            "resultsDeleted": True,
                        },
                        # 含进行中任务，先用于验证有进行中任务时禁止清理
                        _make_turn(
                            "t_running",
                            "进行中提示词",
                            [{"id": "img_run", "status": "loading", "taskStatus": "running"}],
                            created_at="2026-12-25T10:10:00Z",
                            status="generating",
                        ),
                    ],
                )
                conv2 = _make_conversation(
                    "c2",
                    "会话二",
                    "2026-12-25T11:00:00Z",
                    [
                        _make_turn(
                            "t3",
                            "  红裙少女   海边日落  ",
                            [
                                {"id": "img6", "status": "error", "errorCode": "content_rejected", "error": "内容审核未通过"},
                                {"id": "img7", "status": "error", "errorCode": "cancelled", "error": "用户终止"},
                            ],
                            created_at="2026-12-25T11:00:00Z",
                            error="内容审核未通过",
                        ),
                    ],
                )
                other_conv = _make_conversation(
                    "c_other",
                    "别人的会话",
                    "2026-12-25T12:00:00Z",
                    [
                        _make_turn(
                            "t_other",
                            "红裙少女 海边日落",
                            [{"id": "img_o", "status": "error", "errorCode": "content_rejected", "error": "拒绝"}],
                        )
                    ],
                )

                service.save_conversations(admin, [conv1, conv2])
                service.save_conversations(other, [other_conv])

                # 1. 聚合去重、最近失败时间不被成功轮覆盖、检测 has_active_tasks
                result = service.list_prompt_failures(admin)
                self.assertTrue(result["has_active_tasks"])
                self.assertEqual(result["total_prompts"], 2)
                self.assertEqual(result["total_failed_images"], 5)

                bad = result["items"][0]
                self.assertEqual(bad["normalized_prompt"], "红裙少女 海边日落")
                self.assertEqual(bad["fail_count"], 4)
                self.assertEqual(bad["success_count"], 0)
                self.assertEqual(bad["conversation_count"], 2)
                self.assertEqual(bad["reasons"], {"content_rejected": 3, "cancelled": 1})

                flaky = result["items"][1]
                self.assertEqual(flaky["normalized_prompt"], "白猫 喝咖啡")
                self.assertEqual(flaky["fail_count"], 1)
                self.assertEqual(flaky["success_count"], 2)
                self.assertEqual(flaky["latest_at"], "2026-12-25T10:05:00Z")
                self.assertEqual(flaky["prompt"], "白猫\n喝咖啡")

                # 2. 标记持久化（含重建 Service 实例）与 owner 隔离（进行中任务期间仍可标记）
                service.set_failure_marks(admin, [bad["prompt_hash"]], "ignored")
                reloaded_service = (
                    ImageConversationService(root / "sqlite_convs.json", sqlite_store=ImageSQLiteStore(root / "image_store.db"))
                    if backend_name == "sqlite"
                    else ImageConversationService(root / "json_convs.json")
                )
                self.assertEqual(reloaded_service.list_prompt_failures(admin)["items"][0]["mark"], "ignored")
                self.assertEqual(reloaded_service.list_prompt_failures(other)["items"][0]["mark"], "")
                service.set_failure_marks(other, [bad["prompt_hash"]], "rewrite")
                self.assertEqual(service.list_prompt_failures(admin)["items"][0]["mark"], "ignored")
                self.assertEqual(service.list_prompt_failures(other)["items"][0]["mark"], "rewrite")
                service.set_failure_marks(admin, [bad["prompt_hash"]], "")
                self.assertEqual(service.list_prompt_failures(admin)["items"][0]["mark"], "")

                # 3. 存在进行中任务时，禁止清理！
                with self.assertRaises(ActiveImageTasksConflictError):
                    service.cleanup_prompt_failures(admin, [bad["prompt_hash"]], min_fail_count=1)

                # 移除进行中轮次，模拟所有任务已结束
                service.patch_conversation_turns(admin, "c1", [], updated_at="2026-12-25T10:00:00Z", delete_turn_ids=["t_running"])
                self.assertFalse(service.list_prompt_failures(admin)["has_active_tasks"])

                # 4. 空白 reasons 拒绝退化为全量清理
                with self.assertRaises(ValueError):
                    service.cleanup_prompt_failures(admin, [bad["prompt_hash"]], reasons=["  "])

                # 5. 有成功记录保护（only_never_succeeded=True 不清白猫）
                skip_succ = service.cleanup_prompt_failures(
                    admin,
                    [flaky["prompt_hash"]],
                    reasons=["quota_exhausted"],
                    min_fail_count=1,
                    only_never_succeeded=True,
                )
                self.assertEqual(skip_succ["removed_images"], 0)

                # 6. 原因筛选后阈值拦截（content_rejected 只有 3 条，要求 >=4 时不删）
                skip_thresh = service.cleanup_prompt_failures(
                    admin,
                    [bad["prompt_hash"]],
                    reasons=["content_rejected"],
                    min_fail_count=4,
                    only_never_succeeded=True,
                )
                self.assertEqual(skip_thresh["removed_images"], 0)

                # 7. targets 精确子集限制：只确认 c1 的 img1 与 c2 的 img6，不删 c1 未确认的 img2！
                clean_subset = service.cleanup_prompt_failures(
                    admin,
                    [bad["prompt_hash"]],
                    targets=[
                        {"conversation_id": "c1", "turn_id": "t1", "image_id": "img1"},
                        {"conversation_id": "c2", "turn_id": "t3", "image_id": "img6"},
                    ],
                    reasons=["content_rejected"],
                    min_fail_count=2,
                    only_never_succeeded=True,
                )
                self.assertEqual(clean_subset["removed_images"], 2)
                self.assertEqual(clean_subset["deleted_turns"], 0)
                c1_mid = service.get_conversation(admin, "c1")
                self.assertEqual(c1_mid["updatedAt"], "2026-12-25T10:00:00Z")
                t1_mid = next(t for t in c1_mid["turns"] if t["id"] == "t1")
                self.assertEqual([img["id"] for img in t1_mid["images"]], ["img2"])

                # c2 的 t3 只剩 img7（用户终止），轮次 error 同步重算为「用户终止」
                c2_after = service.get_conversation(admin, "c2")
                self.assertEqual([img["id"] for img in c2_after["turns"][0]["images"]], ["img7"])
                self.assertEqual(c2_after["turns"][0].get("error"), "用户终止")

                # 8. 幂等性：重复提交同一个 targets 返回 0
                repeat = service.cleanup_prompt_failures(
                    admin,
                    [bad["prompt_hash"]],
                    targets=[{"conversation_id": "c1", "turn_id": "t1", "image_id": "img1"}],
                    min_fail_count=1,
                )
                self.assertEqual(repeat["removed_images"], 0)

                # 9. 清掉 t1 剩余的 img2 后，纯失败轮次被移除
                clean_rest = service.cleanup_prompt_failures(
                    admin,
                    [bad["prompt_hash"]],
                    targets=[{"conversation_id": "c1", "turn_id": "t1", "image_id": "img2"}],
                    min_fail_count=1,
                )
                self.assertEqual(clean_rest["removed_images"], 1)
                self.assertEqual(clean_rest["deleted_turns"], 1)

                # 10. 清理混合轮次（白猫）：仅清 img4，保留成功图 img3 和历史标记删除项
                clean_flaky = service.cleanup_prompt_failures(
                    admin,
                    [flaky["prompt_hash"]],
                    targets=[{"conversation_id": "c1", "turn_id": "t2", "image_id": "img4"}],
                    reasons=["quota_exhausted"],
                    min_fail_count=1,
                )
                self.assertEqual(clean_flaky["removed_images"], 1)
                c1_final = service.get_conversation(admin, "c1")
                t2_after = next(t for t in c1_final["turns"] if t["id"] == "t2")
                self.assertEqual([img["id"] for img in t2_after["images"] if img["status"] == "success"], ["img3"])
                self.assertNotIn("img4", [img["id"] for img in t2_after["images"]])
                self.assertEqual(t2_after["status"], "success")

                # 11. 其他用户不受影响
                self.assertEqual(service.list_prompt_failures(other)["total_failed_images"], 1)

    def test_concurrent_marks_and_sqlite_multi_conversation_rollback(self):
        admin = {"id": "admin", "role": "admin", "name": "Admin"}
        for backend_name in ("sqlite", "json"):
            with tempfile.TemporaryDirectory() as tmp, self.subTest(backend=backend_name):
                root = Path(tmp)
                service = (
                    ImageConversationService(root / "convs.json", sqlite_store=ImageSQLiteStore(root / "store.db"))
                    if backend_name == "sqlite"
                    else ImageConversationService(root / "convs.json")
                )
                service.save_conversations(admin, [
                    _make_conversation("c1", "会话1", "2026-12-25T10:00:00Z", [
                        _make_turn("t1", "并发词A", [{"id": "i1", "status": "error", "errorCode": "content_rejected", "error": "拒绝"}]),
                        _make_turn("t2", "并发词B", [{"id": "i2", "status": "error", "errorCode": "content_rejected", "error": "拒绝"}]),
                    ])
                ])
                items = service.list_prompt_failures(admin)["items"]
                h_a = next(item["prompt_hash"] for item in items if item["normalized_prompt"] == "并发词A")
                h_b = next(item["prompt_hash"] for item in items if item["normalized_prompt"] == "并发词B")

                barrier = threading.Barrier(2)
                errors: list[Exception] = []

                def worker(p_hash: str, mark: str):
                    try:
                        barrier.wait(timeout=5)
                        service.set_failure_marks(admin, [p_hash], mark)
                    except Exception as exc:
                        errors.append(exc)

                t1 = threading.Thread(target=worker, args=(h_a, "rewrite"))
                t2 = threading.Thread(target=worker, args=(h_b, "ignored"))
                t1.start()
                t2.start()
                t1.join(timeout=5)
                t2.join(timeout=5)
                self.assertFalse(t1.is_alive())
                self.assertFalse(t2.is_alive())
                self.assertEqual(errors, [])

                after = {item["prompt_hash"]: item["mark"] for item in service.list_prompt_failures(admin)["items"]}
                self.assertEqual(after[h_a], "rewrite")
                self.assertEqual(after[h_b], "ignored")

        # SQLite 多会话单事务原子回滚：ORDER BY updated_ts DESC 先更 c2、再更 c1，触发器拦第 2 条 c1，验证 c2 与 c1 一起回滚
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            store = ImageSQLiteStore(root / "rollback.db")
            service = ImageConversationService(root / "convs.json", sqlite_store=store)
            service.save_conversations(admin, [
                _make_conversation("c1", "会话1", "2026-12-25T10:00:00Z", [
                    _make_turn("t1", "回滚测试词", [{"id": "i1", "status": "error", "errorCode": "content_rejected", "error": "拒绝"}]),
                ]),
                _make_conversation("c2", "会话2", "2026-12-25T11:00:00Z", [
                    _make_turn("t2", "回滚测试词", [{"id": "i2", "status": "error", "errorCode": "content_rejected", "error": "拒绝"}]),
                ]),
            ])
            ordered_ids = [c["id"] for c in store.iter_owner_conversations("admin")]
            self.assertEqual(ordered_ids, ["c2", "c1"])
            p_hash = service.list_prompt_failures(admin)["items"][0]["prompt_hash"]
            with store.connect(immediate=True) as conn:
                conn.execute(
                    """
                    CREATE TRIGGER abort_c1_update
                    BEFORE UPDATE ON image_conversations
                    WHEN NEW.conversation_id = 'c1'
                    BEGIN
                        SELECT RAISE(ABORT, 'simulated write failure on second conv c1');
                    END;
                    """
                )
            with self.assertRaises(sqlite3.IntegrityError):
                service.cleanup_prompt_failures(admin, [p_hash], min_fail_count=1)
            # 第一条 c2 写入必须随第二条 c1 失败一起回滚，两条都完好保留
            after_rollback = service.list_prompt_failures(admin)
            self.assertEqual(after_rollback["total_failed_images"], 2)
            self.assertEqual(len(service.get_conversation(admin, "c2")["turns"]), 1)
            self.assertEqual(len(service.get_conversation(admin, "c1")["turns"]), 1)

        # JSON 模式第 2 个会话落盘失败时返回 partial=True，且与磁盘及重启后一致
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            json_svc = ImageConversationService(root / "convs.json")
            json_svc.save_conversations(admin, [
                _make_conversation("c1", "会话1", "2026-12-25T10:00:00Z", [
                    _make_turn("t1", "部分失败词", [{"id": "i1", "status": "error", "errorCode": "content_rejected", "error": "拒绝"}]),
                ]),
                _make_conversation("c2", "会话2", "2026-12-25T11:00:00Z", [
                    _make_turn("t2", "部分失败词", [{"id": "i2", "status": "error", "errorCode": "content_rejected", "error": "拒绝"}]),
                ]),
            ])
            p_hash = json_svc.list_prompt_failures(admin)["items"][0]["prompt_hash"]
            real_write = json_svc._write_item_locked
            write_calls = 0

            def flaky_write(key: str, item: dict):
                nonlocal write_calls
                write_calls += 1
                if write_calls == 2:
                    raise OSError("simulated disk full on 2nd conversation")
                return real_write(key, item)

            with mock.patch.object(json_svc, "_write_item_locked", side_effect=flaky_write):
                partial_res = json_svc.cleanup_prompt_failures(admin, [p_hash], min_fail_count=1)
            self.assertFalse(partial_res["ok"])
            self.assertTrue(partial_res["partial"])
            self.assertEqual(partial_res["removed_images"], 1)
            self.assertEqual(partial_res["deleted_turns"], 1)
            self.assertEqual(len(partial_res["affected_conversation_ids"]), 1)
            reloaded = ImageConversationService(root / "convs.json")
            self.assertEqual(reloaded.list_prompt_failures(admin)["total_failed_images"], 1)

    def test_corrupted_marks_and_edge_cleanup_guards(self):
        admin = {"id": "admin", "role": "admin", "name": "Admin"}
        other = {"id": "user-2", "role": "user", "name": "Other"}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # JSON 损坏语法、非法叶子值（list/dict/非法串）与其他 owner 非法值均拒覆盖且不抛 TypeError
            json_svc = ImageConversationService(root / "convs.json")
            json_svc.save_conversations(admin, [
                _make_conversation("c1", "会话1", "2026-12-25T10:00:00Z", [
                    _make_turn("t1", "词A", [
                        {"id": "i1", "status": "error", "errorCode": "content_rejected", "error": "拒绝"},
                        {"id": "i_legacy_del", "status": "error", "error": "图片已删除"},
                    ]),
                ]),
                _make_conversation("c_queued", "排队会话", "2026-12-25T10:05:00Z", [
                    _make_turn("t_q", "别词", [{"id": "iq", "status": "loading", "taskStatus": "queued"}], status="queued"),
                ]),
            ])
            json_svc.save_conversations(other, [
                _make_conversation("c_o", "他人运行中", "2026-12-25T10:00:00Z", [
                    _make_turn("to", "他人词", [{"id": "io", "status": "loading", "taskStatus": "running"}], status="generating"),
                ])
            ])
            marks_file = root / "image_failure_marks.json"
            for bad_payload in (
                "{broken json",
                '{"admin": {"h1": []}}',
                '{"admin": {"h1": {}}}',
                '{"admin": {"h1": "invalid"}}',
                '{"admin": {"h1": "rewrite"}, "user-2": {"h2": "invalid"}}',
            ):
                marks_file.write_text(bad_payload, encoding="utf-8")
                listed = json_svc.list_prompt_failures(admin)
                self.assertEqual(listed["total_failed_images"], 1)
                if '"admin": {"h1": "rewrite"}' not in bad_payload:
                    self.assertTrue(listed["marks_corrupted"])
                with self.assertRaises(ValueError):
                    json_svc.set_failure_marks(admin, ["abc"], "ignored")
                self.assertEqual(marks_file.read_text(encoding="utf-8"), bad_payload)

            # SQLite 损坏语法、空白内容、非法叶子值均拒覆盖且不抛 TypeError
            store = ImageSQLiteStore(root / "store.db")
            sql_svc = ImageConversationService(root / "sql.json", sqlite_store=store)
            for bad_meta in ("{broken sqlite json", "   ", '{"h1": []}', '{"h1": {}}', '{"h1": "invalid"}'):
                store.set_meta("failure_marks:admin", bad_meta)
                self.assertTrue(sql_svc.list_prompt_failures(admin)["marks_corrupted"])
                with self.assertRaises(ValueError):
                    sql_svc.set_failure_marks(admin, ["abc"], "ignored")
                self.assertEqual(store.get_meta("failure_marks:admin"), bad_meta)

            # 跨会话 queued 任务也阻止清理；移除自身 queued 后，其他 owner 的 running 任务不影响当前 owner 清理；
            # 且清理后若轮次只剩历史「图片已删除」占位，应整轮移除不留空壳
            p_hash = json_svc.list_prompt_failures(admin)["items"][0]["prompt_hash"]
            with self.assertRaises(ActiveImageTasksConflictError):
                json_svc.cleanup_prompt_failures(
                    admin,
                    [p_hash],
                    targets=[{"conversation_id": "c1", "turn_id": "t1", "image_id": "i1"}],
                )
            with self.assertRaises(ActiveImageTasksConflictError):
                json_svc.delete_conversation(admin, "c_queued")
            json_svc.patch_conversation_turns(admin, "c_queued", [
                _make_turn("t_q", "别词", [{"id": "iq", "status": "error", "error": "用户终止"}], status="error"),
            ])
            json_svc.delete_conversation(admin, "c_queued")
            cleaned = json_svc.cleanup_prompt_failures(
                admin,
                [p_hash],
                targets=[{"conversation_id": "c1", "turn_id": "t1", "image_id": "i1"}],
            )
            self.assertEqual(cleaned["removed_images"], 1)
            self.assertEqual(cleaned["deleted_turns"], 1)
            self.assertEqual(json_svc.get_conversation(admin, "c1")["turns"], [])

    def test_failure_api_routes_409_400_and_image_manager_default_page_size_24(self):
        app = create_app()
        with tempfile.TemporaryDirectory() as tmp:
            svc = ImageConversationService(Path(tmp) / "convs.json")
            admin = {"id": "admin", "role": "admin", "name": "Admin"}
            svc.save_conversations(admin, [
                _make_conversation("c1", "测试", "2026-12-25T10:00:00Z", [
                    _make_turn("t1", "测试词", [{"id": "i1", "status": "error", "errorCode": "network_error", "error": "网络异常"}]),
                    _make_turn("t2", "运行中", [{"id": "i2", "status": "loading", "taskStatus": "running"}], status="generating"),
                ])
            ])
            with mock.patch("api.image_conversations.require_identity", return_value=admin), \
                 mock.patch("api.image_conversations.image_conversation_service", svc):
                client = TestClient(app)
                resp = client.get("/api/image-conversations/failures", headers={"Authorization": "Bearer test"})
                self.assertEqual(resp.status_code, 200)
                data = resp.json()
                self.assertTrue(data["has_active_tasks"])
                p_hash = data["items"][0]["prompt_hash"]
                valid_targets = [{"conversation_id": "c1", "turn_id": "t1", "image_id": "i1"}]

                # 缺少 targets 或 targets=null 返回 422 且不动数据
                for bad_body in (
                    {"prompt_hashes": [p_hash], "min_fail_count": 1},
                    {"prompt_hashes": [p_hash], "targets": None, "min_fail_count": 1},
                ):
                    resp_422 = client.post(
                        "/api/image-conversations/failures/cleanup",
                        json=bad_body,
                        headers={"Authorization": "Bearer test"},
                    )
                    self.assertEqual(resp_422.status_code, 422)

                # 有进行中任务时清理返回 409
                resp_conflict = client.post(
                    "/api/image-conversations/failures/cleanup",
                    json={"prompt_hashes": [p_hash], "targets": valid_targets, "min_fail_count": 1},
                    headers={"Authorization": "Bearer test"},
                )
                self.assertEqual(resp_conflict.status_code, 409)

                # 移除进行中任务后再试空白 reasons 返回 400
                svc.patch_conversation_turns(admin, "c1", [], updated_at="2026-12-25T10:00:00Z", delete_turn_ids=["t2"])
                resp_bad = client.post(
                    "/api/image-conversations/failures/cleanup",
                    json={"prompt_hashes": [p_hash], "targets": valid_targets, "reasons": ["  "]},
                    headers={"Authorization": "Bearer test"},
                )
                self.assertEqual(resp_bad.status_code, 400)

                resp_ok = client.post(
                    "/api/image-conversations/failures/cleanup",
                    json={
                        "prompt_hashes": [p_hash],
                        "targets": valid_targets,
                        "min_fail_count": 1,
                    },
                    headers={"Authorization": "Bearer test"},
                )
                self.assertEqual(resp_ok.status_code, 200)
                self.assertEqual(resp_ok.json()["removed_images"], 1)

            # 图片管理 list_images 默认 page_size 为 24
            with mock.patch("services.image_service.image_storage_service") as store_mock, \
                 mock.patch("services.image_service.load_tags", return_value={}), \
                 mock.patch("services.image_service.image_conversation_service.list_image_refs", return_value=[]):
                store_mock.list_items_fast.return_value = [
                    {
                        "path": f"2026/12/25/img_{i:02d}.webp",
                        "name": f"img_{i:02d}.webp",
                        "date": "2026-12-25",
                        "size": 1000,
                        "mtime": float(i),
                        "created_at": "2026-12-25 10:00:00",
                    }
                    for i in range(30)
                ]
                page1 = image_service.list_images("http://test.local", page=1)
                self.assertEqual(page1["page_size"], 24)
                self.assertEqual(len(page1["items"]), 24)
                self.assertEqual(page1["page_count"], 2)


if __name__ == "__main__":
    unittest.main()
