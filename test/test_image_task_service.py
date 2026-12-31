from __future__ import annotations

import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

from fastapi import HTTPException

from services.config import config
from services.image_sqlite_store import ImageSQLiteStore
from services.image_task_service import ImageTaskService
from services.image_errors import image_error_code
from services.protocol.conversation import ImageGenerationError


OWNER = {"id": "owner-1", "name": "Owner", "role": "admin"}
OTHER_OWNER = {"id": "owner-2", "name": "Other", "role": "user"}


def wait_for_task(service: ImageTaskService, identity: dict[str, object], task_id: str, status: str, timeout: float = 2.0):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        result = service.list_tasks(identity, [task_id])
        last = (result.get("items") or [None])[0]
        if last and last.get("status") == status:
            return last
        time.sleep(0.02)
    raise AssertionError(f"task {task_id} did not reach {status}, last={last}")


class FakeImageStorage:
    def __init__(self, payloads: dict[str, bytes]) -> None:
        self.payloads = payloads

    def get_bytes(self, rel: str) -> bytes:
        if rel not in self.payloads:
            raise RuntimeError("missing")
        return self.payloads[rel]


class ImageTaskServiceTests(unittest.TestCase):
    def make_service(self, path: Path, handler=None) -> ImageTaskService:
        return ImageTaskService(
            path,
            generation_handler=handler or (lambda _payload: {"data": [{"url": "http://example.test/image.png"}]}),
            edit_handler=handler or (lambda _payload: {"data": [{"url": "http://example.test/edit.png"}]}),
            retention_days_getter=lambda: 30,
        )

    def test_retry_error_codes(self):
        for message, expected in [
            ("no available plus image quota (tried 2 tokens)", "quota_exhausted"),
            ("额度不足", "quota_exhausted"),
            ("号池中没有可用账号或所有账号均被限流", "no_available_account"),
            ("ChatGPT 生图超时，可能被限流", "timeout"),
            ("请求失败 429", "rate_limited"),
            ("抱歉，这次暂时无法生成图片。系统触发了图像生成频率限制，需要等待约 **1 小时**后才能再次尝试。", "rate_limited"),
            ("Connection reset by peer", "network_error"),
            ("未找到参考图", "reference_error"),
            ("已取消", "cancelled"),
            ("用户终止", "cancelled"),
            ("非常抱歉，生成的图片可能违反了我们的内容政策。如果你认为此判断有误，请重试或修改提示语。", "content_rejected"),
            ("Image generation was rejected by upstream policy.", "content_rejected"),
            ("上游仅返回文本，未生成图片", "no_image_generated"),
            ("No image result found in response", "no_image_generated"),
            ("图片 URL 解析失败", "image_fetch_failed"),
            ("图片下载失败", "image_fetch_failed"),
            ("Image generation completed upstream but the result could not be retrieved.", "image_fetch_failed"),
            ("HTTP 500", "upstream_failure"),
            ("HTTP/2 502 Bad Gateway", "upstream_failure"),
            ("HTTP 503", "upstream_failure"),
            ("HTTP 503 Service Unavailable", "upstream_failure"),
            ("HTTP 504 Gateway Timeout", "upstream_failure"),
            ("等待 500 秒", "unknown"),
            ("图片大小 429 KB", "unknown"),
            ("上游服务异常", "upstream_failure"),
            ("其他异常", "unknown"),
        ]:
            with self.subTest(message=message):
                self.assertEqual(image_error_code(message), expected)

    def test_task_preserves_specific_error_code_over_message(self):
        self.assertEqual(image_error_code("生成超时", "upstream_error"), "timeout")
        self.assertEqual(image_error_code("上游错误", "upstream_text_reply"), "no_image_generated")
        self.assertEqual(image_error_code("图片下载失败", "unknown"), "image_fetch_failed")
        self.assertEqual(
            image_error_code(
                "抱歉，这次暂时无法生成图片。系统触发了图像生成频率限制，需要等待约 **1 小时**后才能再次尝试。",
                "content_rejected",
            ),
            "rate_limited",
        )
        from services.openai_backend_api import OpenAIBackendAPI, _is_content_policy_error
        freq_msg = "抱歉，这次暂时无法生成图片。系统触发了图像生成频率限制，需要等待约 **1 小时**后才能再次尝试。"
        self.assertFalse(_is_content_policy_error(freq_msg))
        conv_doc = {"mapping": {"n1": {"message": {"author": {"role": "assistant"}, "content": {"parts": [freq_msg]}}}}}
        self.assertEqual(OpenAIBackendAPI._find_content_policy_error_in_conversation(conv_doc), "")
        self.assertEqual(OpenAIBackendAPI._find_terminal_error_in_conversation(conv_doc), ("rate_limited", freq_msg))
        with tempfile.TemporaryDirectory() as tmp_dir:
            handler = mock.Mock(side_effect=ImageGenerationError("参考图被拒绝", code="content_policy_violation"))
            service = self.make_service(Path(tmp_dir) / "tasks.json", handler)
            service.submit_generation(OWNER, client_task_id="blocked", prompt="cat", model="gpt-image-2",
                                      size=None, base_url="http://local.test")
            failed = wait_for_task(service, OWNER, "blocked", "error")
            self.assertEqual(failed["error_code"], "content_rejected")

    def test_timeout_is_terminal_until_manual_retry_with_new_id(self):
        handler = mock.Mock(side_effect=[
            TimeoutError("ChatGPT 生图超时，可能被限流"),
            {"data": [{"url": "http://example.test/image.png"}]},
        ])
        with tempfile.TemporaryDirectory() as tmp_dir:
            service = self.make_service(Path(tmp_dir) / "tasks.json", handler)
            params = dict(prompt="cat", model="gpt-image-2", size=None, base_url="http://local.test")
            service.submit_generation(OWNER, client_task_id="original", **params)
            failed = wait_for_task(service, OWNER, "original", "error")
            self.assertEqual(failed["error_code"], "timeout")
            duplicate = service.submit_generation(OWNER, client_task_id="original", **params)
            self.assertEqual(duplicate["status"], "error")
            self.assertEqual(handler.call_count, 1)
            service.submit_generation(OWNER, client_task_id="manual", **params)
            wait_for_task(service, OWNER, "manual", "success")
            self.assertEqual(handler.call_count, 2)
            self.assertEqual(wait_for_task(service, OWNER, "original", "error")["error_code"], "timeout")

    def test_duplicate_submit_uses_existing_task(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            calls = 0

            def handler(_payload):
                nonlocal calls
                calls += 1
                time.sleep(0.05)
                return {"data": [{"url": "http://example.test/image.png"}]}

            service = self.make_service(Path(tmp_dir) / "image_tasks.json", handler)
            first = service.submit_generation(
                OWNER,
                client_task_id="task-1",
                prompt="cat",
                model="gpt-image-2",
                size=None,
                base_url="http://local.test",
            )
            second = service.submit_generation(
                OWNER,
                client_task_id="task-1",
                prompt="cat",
                model="gpt-image-2",
                size=None,
                base_url="http://local.test",
            )

            self.assertEqual(first["id"], "task-1")
            self.assertEqual(second["id"], "task-1")
            task = wait_for_task(service, OWNER, "task-1", "success")
            self.assertEqual(task["data"][0]["url"], "http://example.test/image.png")
            self.assertEqual(calls, 1)

    def test_different_owner_cannot_query_task(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            service = self.make_service(Path(tmp_dir) / "image_tasks.json")
            service.submit_generation(
                OWNER,
                client_task_id="private-task",
                prompt="cat",
                model="gpt-image-2",
                size=None,
                base_url="http://local.test",
            )

            wait_for_task(service, OWNER, "private-task", "success")
            result = service.list_tasks(OTHER_OWNER, ["private-task"])

            self.assertEqual(result["items"], [])
            self.assertEqual(result["missing_ids"], ["private-task"])

    def test_success_task_persists_to_new_service_instance(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "image_tasks.json"
            service = self.make_service(path)
            service.submit_generation(
                OWNER,
                client_task_id="persisted-task",
                prompt="cat",
                model="gpt-image-2",
                size=None,
                base_url="http://local.test",
            )
            wait_for_task(service, OWNER, "persisted-task", "success")

            reloaded = self.make_service(path)
            result = reloaded.list_tasks(OWNER, ["persisted-task"])

            self.assertEqual(result["missing_ids"], [])
            self.assertEqual(result["items"][0]["status"], "success")
            self.assertEqual(result["items"][0]["data"][0]["url"], "http://example.test/image.png")

    def test_startup_marks_unfinished_tasks_as_error(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "image_tasks.json"
            path.write_text(
                json.dumps(
                    {
                        "tasks": [
                            {
                                "id": "queued-task",
                                "owner_id": "owner-1",
                                "status": "queued",
                                "mode": "generate",
                                "model": "gpt-image-2",
                                "created_at": "2099-01-01 00:00:00",
                                "updated_at": "2099-01-01 00:00:00",
                            },
                            {
                                "id": "running-task",
                                "owner_id": "owner-1",
                                "status": "running",
                                "mode": "generate",
                                "model": "gpt-image-2",
                                "created_at": "2099-01-01 00:00:00",
                                "updated_at": "2099-01-01 00:00:00",
                            },
                        ]
                    }
                ),
                encoding="utf-8",
            )

            service = self.make_service(path)
            result = service.list_tasks(OWNER, ["queued-task", "running-task"])

            self.assertEqual([item["status"] for item in result["items"]], ["error", "error"])
            self.assertTrue(all("已中断" in item.get("error", "") for item in result["items"]))


    def test_batch_tasks_load_references_at_execution_and_keep_order(self):
        started: list[str] = []
        received: dict[str, list] = {}
        lock = threading.Lock()

        def handler(payload):
            with lock:
                started.append(payload["prompt"])
                received[payload["prompt"]] = payload.get("images") or []
            return {"data": [{"url": "http://example.test/image.png"}]}

        storage = FakeImageStorage({"inputs/2026/10/27/a.jpg": b"jpeg-bytes"})
        with tempfile.TemporaryDirectory() as tmp_dir, mock.patch.dict(
            config.data, {"image_max_concurrency": 1}
        ), mock.patch(
            "services.image_task_service.image_storage_service", storage
        ):
            service = self.make_service(Path(tmp_dir) / "image_tasks.json", handler)
            service.submit_batch(
                OWNER,
                items=[
                    {
                        "client_task_id": "batch-1",
                        "mode": "edit",
                        "prompt": "edit one",
                        "model": "gpt-image-2",
                        "reference_paths": ["inputs/2026/10/27/a.jpg"],
                    },
                    {
                        "client_task_id": "batch-2",
                        "mode": "generate",
                        "prompt": "gen two",
                        "model": "gpt-image-2",
                    },
                ],
                base_url="http://local.test",
            )
            wait_for_task(service, OWNER, "batch-1", "success")
            wait_for_task(service, OWNER, "batch-2", "success")

        self.assertEqual(started, ["edit one", "gen two"])
        self.assertEqual(received["edit one"], [(b"jpeg-bytes", "a.jpg", "image/jpeg")])
        self.assertEqual(received["gen two"], [])

    def test_batch_task_review_rejects_before_generation(self):
        called: list[str] = []

        def handler(payload):
            called.append(str(payload.get("prompt") or ""))
            return {"data": [{"url": "http://example.test/image.png"}]}

        with tempfile.TemporaryDirectory() as tmp_dir, mock.patch(
            "services.image_task_service.check_request",
            side_effect=HTTPException(status_code=400, detail={"error": "检测到敏感词"}),
        ):
            service = self.make_service(Path(tmp_dir) / "image_tasks.json", handler)
            service.submit_batch(
                OWNER,
                items=[
                    {
                        "client_task_id": "batch-review",
                        "mode": "generate",
                        "prompt": "bad prompt",
                        "model": "gpt-image-2",
                    }
                ],
                base_url="http://local.test",
            )
            task = wait_for_task(service, OWNER, "batch-review", "error")

        self.assertEqual(task["error"], "检测到敏感词")
        self.assertEqual(task["error_code"], "content_rejected")
        self.assertEqual(called, [])

    def test_progress_and_running_updates_skip_persist(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "image_tasks.json"

            def handler(payload):
                callback = payload.get("progress_callback")
                if callback:
                    for step in ("uploading", "bootstrapping", "generating"):
                        callback(step)
                return {"data": [{"url": "http://example.test/image.png"}]}

            service = self.make_service(path, handler)
            with mock.patch.object(
                service, "_save_locked", wraps=service._save_locked
            ) as save:
                service.submit_batch(
                    OWNER,
                    items=[
                        {
                            "client_task_id": "progress-task",
                            "mode": "generate",
                            "prompt": "cat",
                            "model": "gpt-image-2",
                        }
                    ],
                    base_url="http://local.test",
                )
                wait_for_task(service, OWNER, "progress-task", "success")
                # 入队写一次 + 终态写一次；running 与 3 次进度都不应落盘
                self.assertEqual(save.call_count, 2)

    def test_batch_submit_writes_task_store_once(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "image_tasks.json"
            service = self.make_service(path)
            items = [
                {
                    "client_task_id": f"batch-write-{index}",
                    "mode": "generate",
                    "prompt": f"prompt {index}",
                    "model": "gpt-image-2",
                }
                for index in range(5)
            ]

            with mock.patch.object(service, "_enqueue"), mock.patch.object(
                service, "_save_locked", wraps=service._save_locked
            ) as save:
                service.submit_batch(OWNER, items=items, base_url="http://local.test")
                self.assertEqual(save.call_count, 1)

            reloaded = self.make_service(path)
            persisted = reloaded.list_tasks(OWNER, [item["client_task_id"] for item in items])["items"]
            self.assertEqual(sorted(task["id"] for task in persisted), sorted(item["client_task_id"] for item in items))

    def test_global_concurrency_caps_workers_and_keeps_fifo_order(self):
        started: list[str] = []
        state = {"running": 0, "max_running": 0}
        state_lock = threading.Lock()
        gate = threading.Event()

        def handler(payload):
            with state_lock:
                state["running"] += 1
                state["max_running"] = max(state["max_running"], state["running"])
                started.append(str(payload.get("prompt") or ""))
            gate.wait(timeout=3.0)
            with state_lock:
                state["running"] -= 1
            return {"data": [{"url": "http://example.test/image.png"}]}

        with tempfile.TemporaryDirectory() as tmp_dir, mock.patch.dict(config.data, {"image_max_concurrency": 2}):
            service = self.make_service(Path(tmp_dir) / "image_tasks.json", handler)
            for index in range(4):
                service.submit_generation(
                    OWNER,
                    client_task_id=f"task-{index}",
                    prompt=f"p{index}",
                    model="gpt-image-2",
                    size=None,
                    base_url="http://local.test",
                )

            deadline = time.time() + 2.0
            while time.time() < deadline and len(started) < 2:
                time.sleep(0.02)
            self.assertEqual(set(started[:2]), {"p0", "p1"})
            self.assertEqual(state["max_running"], 2)

            gate.set()
            for index in range(4):
                wait_for_task(service, OWNER, f"task-{index}", "success", timeout=5.0)

        self.assertEqual(set(started), {"p0", "p1", "p2", "p3"})
        self.assertEqual(state["max_running"], 2)


    def test_cancel_queued_task_prevents_execution(self):
        started = threading.Event()
        gate = threading.Event()
        calls: list[str] = []

        def handler(payload):
            calls.append(str(payload.get("prompt") or ""))
            if payload.get("prompt") == "first":
                started.set()
                gate.wait(timeout=3.0)
            return {"data": [{"url": "http://example.test/image.png"}]}

        with tempfile.TemporaryDirectory() as tmp_dir, mock.patch.dict(config.data, {"image_max_concurrency": 1}):
            service = self.make_service(Path(tmp_dir) / "image_tasks.json", handler)
            service.submit_generation(OWNER, client_task_id="first", prompt="first", model="gpt-image-2", size=None, base_url="http://local.test")
            service.submit_generation(OWNER, client_task_id="second", prompt="second", model="gpt-image-2", size=None, base_url="http://local.test")
            self.assertTrue(started.wait(timeout=2.0))
            self.assertEqual(service.list_tasks(OWNER, ["second"])["items"][0]["status"], "queued")

            result = service.cancel_tasks(OWNER, ["second"])
            self.assertEqual(result["cancelled"], 1)
            gate.set()
            wait_for_task(service, OWNER, "first", "success")
            time.sleep(0.15)

            task = service.list_tasks(OWNER, ["second"])["items"][0]
            self.assertEqual(task["status"], "error")
            self.assertEqual(task["error"], "用户终止")
            self.assertEqual(calls, ["first"])

    def test_stop_queued_preserves_started_tasks_and_allows_new_retry_ids(self):
        for sqlite in (False, True):
            with (
                self.subTest(sqlite=sqlite), tempfile.TemporaryDirectory() as tmp,
                mock.patch.dict(config.data, {"image_max_concurrency": 1}),
            ):
                started = threading.Event()
                release = threading.Event()
                calls = []

                def handler(payload):
                    calls.append(payload["prompt"])
                    if payload["prompt"] == "first":
                        started.set()
                        release.wait(4)
                    return {"data": [{"url": "/images/ok.png"}]}

                store = ImageSQLiteStore(Path(tmp) / "history.db") if sqlite else None
                service = ImageTaskService(Path(tmp) / "tasks.json", generation_handler=handler, sqlite_store=store)

                def submit(task_id, prompt):
                    return service.submit_generation(OWNER, client_task_id=task_id, prompt=prompt,
                                                     model="gpt-image-2", size=None, base_url="http://local.test")

                submit("a", "first")
                submit("b", "second")
                submit("c", "unselected")
                try:
                    self.assertTrue(started.wait(2))
                    self.assertEqual(service.cancel_tasks(OTHER_OWNER, ["b"])["cancelled"], 0)
                    result = service.cancel_tasks(OWNER, ["a", "b", "b", "missing"])
                    self.assertEqual(result["cancelled_ids"], ["b"])
                    self.assertEqual(result["missing_ids"], ["missing"])
                    self.assertEqual(result["skipped"], 2)
                    self.assertEqual(service.cancel_tasks(OWNER, ["b"])["cancelled"], 0)
                    self.assertEqual(submit("b", "second")["error_code"], "cancelled")
                finally:
                    release.set()
                self.assertEqual(wait_for_task(service, OWNER, "a", "success")["data"][0]["url"], "/images/ok.png")
                wait_for_task(service, OWNER, "c", "success")
                self.assertEqual(calls, ["first", "unselected"])
                task = wait_for_task(service, OWNER, "b", "error")
                self.assertEqual((task["error"], task["error_code"]), ("用户终止", "cancelled"))
                self.assertEqual(service.cancel_tasks(OWNER, ["a"])["cancelled"], 0)
                submit("retry-b", "second")
                wait_for_task(service, OWNER, "retry-b", "success")
                self.assertEqual(calls, ["first", "unselected", "second"])

    def test_cancel_running_task_keeps_result(self):
        started = threading.Event()
        gate = threading.Event()

        def handler(_payload):
            started.set()
            gate.wait(timeout=3.0)
            return {"data": [{"url": "http://example.test/image.png"}]}

        with tempfile.TemporaryDirectory() as tmp_dir:
            service = self.make_service(Path(tmp_dir) / "image_tasks.json", handler)
            service.submit_generation(OWNER, client_task_id="running-task", prompt="cat", model="gpt-image-2", size=None, base_url="http://local.test")
            self.assertTrue(started.wait(timeout=2.0))
            wait_for_task(service, OWNER, "running-task", "running")

            result = service.cancel_tasks(OWNER, ["running-task"])
            gate.set()
            self.assertEqual(result["cancelled"], 0)
            self.assertEqual(result["skipped"], 1)
            self.assertEqual(result["missing_ids"], [])
            task = wait_for_task(service, OWNER, "running-task", "success")
            self.assertEqual(task["data"], [{"url": "http://example.test/image.png"}])

    def test_cancel_tasks_only_affects_owner(self):
        started = threading.Event()
        gate = threading.Event()

        def handler(_payload):
            started.set()
            gate.wait(timeout=3.0)
            return {"data": [{"url": "http://example.test/image.png"}]}

        with tempfile.TemporaryDirectory() as tmp_dir:
            service = self.make_service(Path(tmp_dir) / "image_tasks.json", handler)
            service.submit_generation(OWNER, client_task_id="owned-task", prompt="cat", model="gpt-image-2", size=None, base_url="http://local.test")
            self.assertTrue(started.wait(timeout=2.0))

            result = service.cancel_tasks(OTHER_OWNER, ["owned-task"])
            self.assertEqual(result["cancelled"], 0)
            self.assertEqual(result["missing_ids"], ["owned-task"])
            gate.set()
            wait_for_task(service, OWNER, "owned-task", "success")

    def test_get_active_summary_counts_queued_and_running_by_owner(self):
        from fastapi.testclient import TestClient
        from api import create_app

        for backend_name in ("json", "sqlite"):
            with tempfile.TemporaryDirectory() as tmp_dir, self.subTest(backend=backend_name):
                started = threading.Event()
                gate = threading.Event()

                def handler(_payload):
                    started.set()
                    gate.wait(timeout=3.0)
                    return {"data": [{"url": "http://example.test/image.png"}]}

                root = Path(tmp_dir)
                store = ImageSQLiteStore(root / "tasks.db") if backend_name == "sqlite" else None
                service = ImageTaskService(
                    root / "image_tasks.json",
                    generation_handler=handler,
                    edit_handler=handler,
                    retention_days_getter=lambda: 30,
                    sqlite_store=store,
                )
                with mock.patch.object(config, "data", {**config.data, "image_max_concurrency": 1}):
                    service.submit_generation(OWNER, client_task_id="t1", prompt="cat", model="gpt-image-2", size=None, base_url="http://local.test")
                    self.assertTrue(started.wait(timeout=2.0))
                    wait_for_task(service, OWNER, "t1", "running")
                    service.submit_generation(OWNER, client_task_id="t2", prompt="dog", model="gpt-image-2", size=None, base_url="http://local.test")
                    service.submit_generation(OTHER_OWNER, client_task_id="other1", prompt="bird", model="gpt-image-2", size=None, base_url="http://local.test")

                    self.assertEqual(service.get_active_summary(OWNER), {"queued": 1, "running": 1, "active": 2})
                    self.assertEqual(service.get_active_summary(OTHER_OWNER), {"queued": 1, "running": 0, "active": 1})

                    if backend_name == "sqlite":
                        app = create_app()
                        with mock.patch("api.image_tasks.require_identity", return_value=OWNER), \
                             mock.patch("api.image_tasks.image_task_service", service):
                            resp = TestClient(app).get("/api/image-tasks/summary", headers={"Authorization": "Bearer test"})
                            self.assertEqual(resp.status_code, 200)
                            self.assertEqual(resp.json(), {"queued": 1, "running": 1, "active": 2})

                    gate.set()
                    wait_for_task(service, OWNER, "t1", "success")
                    wait_for_task(service, OWNER, "t2", "success")
                    wait_for_task(service, OTHER_OWNER, "other1", "success")
                    self.assertEqual(service.get_active_summary(OWNER), {"queued": 0, "running": 0, "active": 0})
                    self.assertEqual(service.get_active_summary(OTHER_OWNER), {"queued": 0, "running": 0, "active": 0})

    def test_prioritize_tasks_moves_selected_queued_tasks_to_front_in_order(self):
        started = threading.Event()
        gate = threading.Event()
        executed: list[str] = []

        def handler(payload):
            prompt = str(payload.get("prompt") or "")
            executed.append(prompt)
            if prompt == "p1":
                started.set()
                gate.wait(timeout=3.0)
            return {"data": [{"url": f"http://example.test/{prompt}.png"}]}

        with tempfile.TemporaryDirectory() as tmp_dir, \
             mock.patch.object(config, "data", {**config.data, "image_max_concurrency": 1}):
            service = self.make_service(Path(tmp_dir) / "image_tasks.json", handler)
            for idx in range(1, 6):
                service.submit_generation(
                    OWNER,
                    client_task_id=f"t{idx}",
                    prompt=f"p{idx}",
                    model="gpt-image-2",
                    size=None,
                    base_url="http://local.test",
                )
            self.assertTrue(started.wait(timeout=2.0))
            wait_for_task(service, OWNER, "t1", "running")

            # 非 owner 无法插队他人的任务
            other_res = service.prioritize_tasks(OTHER_OWNER, ["t4", "t5"])
            self.assertEqual(other_res, {"prioritized": 0, "skipped": 2, "prioritized_ids": []})

            # 将 t4, t5 作为一整轮插队到最前面，running 的 t1 自动跳过
            res = service.prioritize_tasks(OWNER, ["t1", "t4", "t5"])
            self.assertEqual(res["prioritized"], 2)
            self.assertEqual(res["skipped"], 1)
            self.assertEqual(res["prioritized_ids"], ["t4", "t5"])
            listed = {item["id"]: item for item in service.list_tasks(OWNER, ["t2", "t4", "t5"])["items"]}
            self.assertTrue(listed["t4"].get("prioritized"))
            self.assertTrue(listed["t5"].get("prioritized"))
            self.assertFalse(listed["t2"].get("prioritized"))

            gate.set()
            for idx in range(1, 6):
                wait_for_task(service, OWNER, f"t{idx}", "success")
            self.assertEqual(executed, ["p1", "p4", "p5", "p2", "p3"])


if __name__ == "__main__":
    unittest.main()
