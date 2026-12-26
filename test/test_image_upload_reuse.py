from __future__ import annotations

import base64
import io
import os
import queue
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

from curl_cffi.requests.models import STREAM_END

from fastapi.responses import StreamingResponse
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
from PIL import Image

from api import create_app
from services.account_service import AccountService, ImageUploadLimitError
from services.openai_backend_api import (
    DEFAULT_UPLOAD_LIMIT_COOLDOWN_SECS,
    OpenAIBackendAPI,
    _get_cached_image_upload,
    _set_cached_image_upload,
    cached_account_keys_for_images,
    clear_image_upload_cache,
    image_cache_hash,
    is_image_upload_limit_error,
    is_invalid_cached_file_error,
    parse_upload_limit_cooldown_secs,
)
from services.protocol.conversation import (
    ConversationRequest,
    ImageGenerationError,
    ImageOutput,
    ImagePollTimeoutError,
    _generate_single_image,
    is_image_concurrency_error,
    is_upstream_rate_limit_error,
)
from utils.helper import UpstreamHTTPError, ensure_ok


def _sample_data_url(color: tuple[int, int, int] = (40, 120, 220)) -> str:
    buf = io.BytesIO()
    Image.new("RGB", (32, 32), color=color).save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def _noise_png_file(path: Path, size: tuple[int, int] = (200, 200)) -> None:
    raw = os.urandom(size[0] * size[1] * 3)
    Image.frombytes("RGB", size, raw).save(path, format="PNG")


class _MemoryStorage:
    def __init__(self, accounts: list[dict]):
        self.accounts = [dict(item) for item in accounts]

    def load_accounts(self) -> list[dict]:
        return [dict(item) for item in self.accounts]

    def save_accounts(self, accounts: list[dict]) -> None:
        self.accounts = [dict(item) for item in accounts]


class UploadLimitAndReuseTests(unittest.TestCase):
    def setUp(self) -> None:
        clear_image_upload_cache()

    def tearDown(self) -> None:
        clear_image_upload_cache()

    def test_upload_limit_detection_priority_and_duration_parsing(self):
        err = UpstreamHTTPError(
            status_code=429,
            context="/backend-api/files",
            body={
                "detail": {
                    "code": "throttled",
                    "error_code": "throttled",
                    "message": "你已达到文件上传上限。请21小时 内重试。",
                    "type": "throttled",
                    "reason": "upload_protection_limit_exceeded",
                }
            },
        )
        self.assertTrue(is_image_upload_limit_error(err))
        self.assertFalse(OpenAIBackendAPI._is_image_file_concurrency_error(err))
        self.assertFalse(is_image_concurrency_error(err))
        self.assertEqual(parse_upload_limit_cooldown_secs(err), 21 * 3600)

        # 同时含并发词和明确 upload_protection_limit_exceeded：以明确错误码为准
        both_err = UpstreamHTTPError(
            status_code=429,
            context="/backend-api/files",
            body={"detail": {"reason": "upload_protection_limit_exceeded", "message": "concurrency_limit"}},
        )
        self.assertTrue(is_image_upload_limit_error(both_err))

        # 并发限流即便文案含 file upload limit（含无错误码纯文案）也仍归瞬时并发限流
        concurrent_err = UpstreamHTTPError(
            status_code=429,
            context="/backend-api/files",
            body={"detail": {"code": "concurrency_limit", "message": "Concurrent file upload limit exceeded"}},
        )
        self.assertFalse(is_image_upload_limit_error(concurrent_err))
        self.assertTrue(OpenAIBackendAPI._is_image_file_concurrency_error(concurrent_err))
        self.assertTrue(is_image_concurrency_error(concurrent_err))

        plain_concurrent_err = UpstreamHTTPError(
            status_code=429,
            context="/backend-api/files",
            body={"message": "Concurrent file upload limit exceeded"},
        )
        self.assertFalse(is_image_upload_limit_error(plain_concurrent_err))
        self.assertTrue(OpenAIBackendAPI._is_image_file_concurrency_error(plain_concurrent_err))
        self.assertTrue(is_image_concurrency_error(plain_concurrent_err))

        # 子句解析：只提取 Try again in 后的 15 minutes，不把前面 3 hours 混入
        clause_err = UpstreamHTTPError(
            status_code=429,
            context="/backend-api/files",
            body={"detail": {"reason": "upload_protection_limit_exceeded", "message": "You can upload 80 files every 3 hours. Try again in 15 minutes."}},
        )
        self.assertEqual(parse_upload_limit_cooldown_secs(clause_err), 15 * 60)

        # 支持小数小时，不把 1.5 解析成 5 小时
        float_err = UpstreamHTTPError(
            status_code=429,
            context="/backend-api/files",
            body={"detail": {"reason": "upload_protection_limit_exceeded", "message": "Try again in 1.5 hours"}},
        )
        self.assertEqual(parse_upload_limit_cooldown_secs(float_err), 5400.0)

        # Retry-After 优先级最高并受上下限钳制
        ra_err = UpstreamHTTPError(
            status_code=429,
            context="/backend-api/files",
            body={"detail": {"reason": "upload_protection_limit_exceeded", "message": "请21小时内重试"}},
            retry_after=900.0,
        )
        self.assertEqual(parse_upload_limit_cooldown_secs(ra_err), 900.0)

        fallback_err = UpstreamHTTPError(
            status_code=429,
            context="/backend-api/files",
            body={"detail": {"reason": "upload_protection_limit_exceeded"}},
        )
        self.assertEqual(parse_upload_limit_cooldown_secs(fallback_err), DEFAULT_UPLOAD_LIMIT_COOLDOWN_SECS)

    def test_invalid_cached_file_error_classification(self):
        # 明确的文件失效错误才触发回退
        self.assertTrue(is_invalid_cached_file_error(
            UpstreamHTTPError(status_code=404, context="/backend-api/f/conversation", body={"detail": "file_not_found"})
        ))
        self.assertTrue(is_invalid_cached_file_error(
            UpstreamHTTPError(status_code=400, context="/backend-api/f/conversation", body={"detail": "Referenced file-service://file_123 is expired"})
        ))
        # 无关 400/403/404 绝不误清缓存
        self.assertFalse(is_invalid_cached_file_error(
            UpstreamHTTPError(status_code=400, context="/backend-api/f/conversation", body={"detail": "Invalid image size"})
        ))
        self.assertFalse(is_invalid_cached_file_error(
            UpstreamHTTPError(status_code=403, context="/backend-api/f/conversation", body={"detail": "Session expired"})
        ))
        self.assertFalse(is_invalid_cached_file_error(
            UpstreamHTTPError(status_code=404, context="/backend-api/f/conversation", body={"detail": "Model not found"})
        ))
        self.assertFalse(is_invalid_cached_file_error(
            UpstreamHTTPError(status_code=403, context="/backend-api/f/conversation", body={"detail": "Blocked by content_policy for file upload"})
        ))
        self.assertFalse(is_invalid_cached_file_error(
            UpstreamHTTPError(status_code=400, context="/backend-api/f/conversation", body={"detail": "invalid_file_type"})
        ))
        self.assertFalse(is_invalid_cached_file_error(
            UpstreamHTTPError(status_code=400, context="/backend-api/f/conversation", body={"detail": "invalid_file_size"})
        ))

    def test_post_image_file_request_does_not_retry_upload_limit(self):
        backend = OpenAIBackendAPI.__new__(OpenAIBackendAPI)
        backend.base_url = "https://chatgpt.com"
        resp = mock.Mock()
        resp.status_code = 429
        resp.headers = {}
        resp.json.return_value = {
            "detail": {
                "code": "throttled",
                "reason": "upload_protection_limit_exceeded",
                "message": "你已达到文件上传上限。请21小时 内重试。",
            }
        }
        resp.text = '{"detail":{"reason":"upload_protection_limit_exceeded"}}'
        backend.session = mock.Mock()
        backend.session.post.return_value = resp

        with self.assertRaises(UpstreamHTTPError):
            backend._post_image_file_request("/backend-api/files", json={})
        self.assertEqual(backend.session.post.call_count, 1)

    def test_account_service_upload_cooldown_affinity_max_quota_and_merge_migration(self):
        storage = _MemoryStorage([
            {"access_token": "tok_low", "user_id": "u_low", "email": "low@example.com", "status": "正常", "quota": 2},
            {"access_token": "tok_high", "user_id": "u_high", "email": "high@example.com", "status": "正常", "quota": 20},
            {"access_token": "tok_disabled", "user_id": "u_dis", "email": "dis@example.com", "status": "禁用", "quota": 50},
        ])
        svc = AccountService(storage)

        # 冷启动图生图：挑剩余 quota 最高的账号
        picked = svc._acquire_next_candidate_token(require_file_upload=True)
        self.assertEqual(picked, "tok_high")
        svc.release_image_slot(picked)

        # 命中缓存亲和：优先选已有缓存的账号
        picked_pref = svc._acquire_next_candidate_token(
            require_file_upload=True,
            preferred_account_keys={"uid:u_low"},
        )
        self.assertEqual(picked_pref, "tok_low")
        svc.release_image_slot(picked_pref)

        # 标记 tok_high 进入上传冷却：图生图自动跳过
        svc.mark_image_result("tok_high", False, upload_cooldown_secs=3600)
        picked_after = svc._acquire_next_candidate_token(require_file_upload=True)
        self.assertEqual(picked_after, "tok_low")
        svc.release_image_slot(picked_after)

        # 账号导入合并同邮箱新 token 时保留上传冷却
        svc.add_account_items([
            {"access_token": "tok_high_new", "user_id": "u_high", "email": "high@example.com", "status": "正常", "quota": 20},
        ])
        self.assertGreater(svc._upload_cooldown_until.get("tok_high_new", 0.0), time.monotonic())
        self.assertNotIn("tok_high", svc._upload_cooldown_until)

        # 全池均上传冷却：立即抛 ImageUploadLimitError，纯文生图仍可用
        svc.mark_image_result("tok_low", False, upload_cooldown_secs=3600)
        with self.assertRaises(ImageUploadLimitError):
            svc._acquire_next_candidate_token(require_file_upload=True)

        text_token = svc._acquire_next_candidate_token(require_file_upload=False)
        self.assertIn(text_token, {"tok_low", "tok_high_new"})
        svc.release_image_slot(text_token)

        summary = svc.get_available_quota_summary()
        self.assertEqual(summary["available_quota"], 22)
        self.assertEqual(summary["active"], 2)
        self.assertEqual(summary["total"], 3)

    def test_atomic_mark_image_result_prevents_waiter_picking_cooled_token_and_honors_deadline(self):
        storage = _MemoryStorage([
            {"access_token": "tok_a", "user_id": "u_a", "email": "a@example.com", "status": "正常", "quota": 5},
            {"access_token": "tok_b", "user_id": "u_b", "email": "b@example.com", "status": "正常", "quota": 5},
        ])
        svc = AccountService(storage)

        with mock.patch("services.account_service.config") as cfg:
            cfg.image_account_concurrency = 1
            cfg.auto_remove_rate_limited_accounts = False

            # 先把 tok_a 和 tok_b 槽位都占满
            t1 = svc._acquire_next_candidate_token(require_file_upload=True)
            t2 = svc._acquire_next_candidate_token(require_file_upload=True)
            self.assertEqual({t1, t2}, {"tok_a", "tok_b"})

            # 另一线程等待槽位：在 t1 被 mark_image_result(..., upload_cooldown_secs=3600) 后，
            # 绝不能抢到刚被冷却的 t1；等到 t2 正常释放后必须拿到 t2
            waiter_result: list[str] = []
            started = threading.Event()

            def waiter():
                started.set()
                tok = svc._acquire_next_candidate_token(require_file_upload=True, deadline=time.monotonic() + 3.0)
                waiter_result.append(tok)

            thread = threading.Thread(target=waiter)
            thread.start()
            started.wait(timeout=1.0)
            time.sleep(0.05)

            svc.mark_image_result(t1, False, upload_cooldown_secs=3600)
            time.sleep(0.05)
            # t1 已原子写入冷却并释放，waiter 不应选到 t1
            self.assertEqual(waiter_result, [])

            svc.release_image_slot(t2)
            thread.join(timeout=2.0)
            self.assertEqual(waiter_result, [t2])

            # t2 仍被占用且 t1 冷却，新请求带短 deadline 必须超时退出而不是死等
            with self.assertRaises(TimeoutError):
                svc._acquire_next_candidate_token(require_file_upload=True, deadline=time.monotonic() + 0.1)
            svc.release_image_slot(t2)

    def test_real_upload_image_writes_cache_ignores_unrelated_403_and_conditional_invalidate(self):
        img = _sample_data_url()
        backend = OpenAIBackendAPI.__new__(OpenAIBackendAPI)
        backend.base_url = "https://chatgpt.com"
        backend.access_token = "tok_1"
        backend.account = {"user_id": "u_1", "email": "u1@example.com"}
        backend.user_agent = "ua"
        backend.progress_callback = None
        backend._headers = lambda path, extra=None: extra or {}  # type: ignore[method-assign]

        seq = {"n": 0}

        def fake_post(url, **kwargs):
            resp = mock.Mock()
            resp.status_code = 200
            resp.headers = {}
            if url.endswith("/backend-api/files"):
                seq["n"] += 1
                resp.json.return_value = {
                    "file_id": f"file_{seq['n']}",
                    "upload_url": "https://blob.example/put",
                }
            else:
                resp.json.return_value = {}
            return resp

        put_resp = mock.Mock(status_code=201, headers={})
        backend.session = mock.Mock()
        backend.session.post.side_effect = fake_post
        backend.session.put.return_value = put_resp

        # 走真实 _upload_image 写入缓存
        refs1, used1 = backend._resolve_image_references([img], use_cache=True)
        self.assertFalse(used1)
        self.assertEqual(refs1[0]["file_id"], "file_1")
        self.assertEqual(cached_account_keys_for_images([img]), {"uid:u_1"})

        # 同一图片不同账号不共享缓存
        other = OpenAIBackendAPI.__new__(OpenAIBackendAPI)
        other.access_token = "tok_2"
        other.account = {"user_id": "u_2", "email": "u2@example.com"}
        self.assertNotIn(other._upload_cache_key(), cached_account_keys_for_images([img]))

        # 准备 _stream_picture_conversation 测试
        backend._bootstrap = mock.Mock()  # type: ignore[method-assign]
        backend._get_chat_requirements = mock.Mock(return_value=mock.Mock())  # type: ignore[method-assign]
        backend._prepare_image_conversation = mock.Mock(return_value="conduit")  # type: ignore[method-assign]
        backend._image_stream_hard_cap_secs = mock.Mock(return_value=60.0)  # type: ignore[method-assign]
        backend._iter_sse_payloads_capped = mock.Mock(side_effect=lambda *a, **kw: iter(["ok"]))  # type: ignore[method-assign]

        # 1. 无关 403（Session expired）不清缓存、不重传
        backend._start_image_generation = mock.Mock(  # type: ignore[method-assign]
            side_effect=UpstreamHTTPError(status_code=403, context="/backend-api/f/conversation", body={"detail": "Session expired"})
        )
        with self.assertRaises(UpstreamHTTPError):
            list(backend._stream_picture_conversation("draw", "gpt-image-2", [img]))
        self.assertEqual(seq["n"], 1)
        self.assertEqual(_get_cached_image_upload("uid:u_1", image_cache_hash(img))["file_id"], "file_1")

        # 2. 普通 404（无并发更新）：清缓存并真正重新上传得到 file_2
        plain_seen: list[str] = []

        def start_plain_404(prompt, req, conduit, model, references):
            plain_seen.append(references[0]["file_id"])
            if len(plain_seen) == 1:
                raise UpstreamHTTPError(status_code=404, context="/backend-api/f/conversation", body={"detail": "file_not_found"})
            return mock.Mock()

        backend._start_image_generation = start_plain_404  # type: ignore[method-assign]
        out_plain = list(backend._stream_picture_conversation("draw", "gpt-image-2", [img]))
        self.assertEqual(out_plain, ["ok"])
        self.assertEqual(plain_seen, ["file_1", "file_2"])
        self.assertEqual(seq["n"], 2)

        # 3. 明确文件不存在 404 时：若并发线程已更新为 file_99，不误删且回退直接复用 file_99
        seen_file_ids: list[str] = []

        def start_concurrent(prompt, req, conduit, model, references):
            fid = references[0]["file_id"]
            seen_file_ids.append(fid)
            if len(seen_file_ids) == 1:
                _set_cached_image_upload("uid:u_1", image_cache_hash(img), {**references[0], "file_id": "file_99"})
                raise UpstreamHTTPError(status_code=404, context="/backend-api/f/conversation", body={"detail": "file_not_found"})
            return mock.Mock()

        backend._start_image_generation = start_concurrent  # type: ignore[method-assign]
        out = list(backend._stream_picture_conversation("draw", "gpt-image-2", [img]))
        self.assertEqual(out, ["ok"])
        self.assertEqual(seen_file_ids, ["file_2", "file_99"])
        self.assertEqual(seq["n"], 2)  # 复用 file_99，未重复上传！

        # 4. 命中缓存后 /backend-api/f/conversation 报 500：走同一套回退，清掉失效 file_id、重传并自动重试成功
        seen_500: list[str] = []

        def start_500_then_ok(prompt, req, conduit, model, references):
            seen_500.append(references[0]["file_id"])
            if len(seen_500) == 1:
                raise UpstreamHTTPError(
                    status_code=500,
                    context="/backend-api/f/conversation",
                    body={"detail": "Hmm...something seems to have gone wrong."},
                )
            return mock.Mock()

        backend._start_image_generation = start_500_then_ok  # type: ignore[method-assign]
        out_500 = list(backend._stream_picture_conversation("draw", "gpt-image-2", [img]))
        self.assertEqual(out_500, ["ok"])
        self.assertEqual(seen_500, ["file_99", "file_3"])
        self.assertEqual(seq["n"], 3)
        self.assertEqual(_get_cached_image_upload("uid:u_1", image_cache_hash(img))["file_id"], "file_3")

    def test_local_file_path_hash_changes_on_modification(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "ref.png"
            p.write_bytes(b"v1")
            h1 = image_cache_hash(str(p))
            p.write_bytes(b"version-2-longer")
            h2 = image_cache_hash(str(p))
            self.assertNotEqual(h1, h2)

    def test_real_pool_all_upload_limited_returns_429_and_deadline_raises_timeout(self):
        img = _sample_data_url()
        upload_limit_err = UpstreamHTTPError(
            status_code=429,
            context="/backend-api/files",
            body={
                "detail": {
                    "code": "throttled",
                    "reason": "upload_protection_limit_exceeded",
                    "message": "你已达到文件上传上限。请21小时 内重试。",
                }
            },
        )
        storage = _MemoryStorage([
            {"access_token": "tok_a", "user_id": "u_a", "email": "a@example.com", "status": "正常", "quota": 5},
            {"access_token": "tok_b", "user_id": "u_b", "email": "b@example.com", "status": "正常", "quota": 5},
        ])
        svc = AccountService(storage)

        def fake_fetch(token, event=""):
            return dict(svc._accounts[token])

        svc.fetch_remote_info = fake_fetch  # type: ignore[method-assign]

        # 真实 2 账号池：A 撞限 -> 秒切 B -> B 撞限 -> 第 3 次全池受限，直接返回明确 429 rate_limit_exceeded
        req = ConversationRequest(prompt="draw", model="gpt-image-2", images=[img])
        with mock.patch("services.protocol.conversation.account_service", svc), \
             mock.patch("services.protocol.conversation.stream_image_outputs", side_effect=upload_limit_err), \
             mock.patch("services.protocol.conversation.OpenAIBackendAPI") as backend_cls, \
             mock.patch("services.protocol.conversation._sleep_until_deadline") as sleep_mock:
            backend_cls.side_effect = lambda access_token="": mock.Mock(access_token=access_token)
            with self.assertRaises(ImageGenerationError) as ctx:
                _generate_single_image(req, 1, 1)
            sleep_mock.assert_not_called()
            self.assertEqual(ctx.exception.status_code, 429)
            self.assertEqual(ctx.exception.code, "rate_limit_exceeded")

        # 换号阶段若等待可用槽位触发 deadline，应转为 ImagePollTimeoutError
        with mock.patch("services.protocol.conversation.account_service.get_available_access_token", side_effect=TimeoutError("wait timeout")):
            with self.assertRaises(ImagePollTimeoutError):
                _generate_single_image(req, 1, 1)

    def test_upload_cooldown_migrates_on_token_rotation_and_cache_ttl_eviction(self):
        storage = _MemoryStorage([
            {"access_token": "old_tok", "refresh_token": "rt_1", "user_id": "u_rot", "email": "rot@example.com", "status": "正常", "quota": 5},
        ])
        svc = AccountService(storage)
        svc.mark_image_result("old_tok", False, upload_cooldown_secs=7200)
        self.assertIn("old_tok", svc._upload_cooldown_until)

        new_tok = svc._apply_refreshed_tokens("old_tok", {"access_token": "new_tok", "refresh_token": "rt_2"}, event="test")
        self.assertEqual(new_tok, "new_tok")
        self.assertNotIn("old_tok", svc._upload_cooldown_until)
        self.assertGreater(svc._upload_cooldown_until.get("new_tok", 0.0), time.monotonic())

        # 用可控单调时钟验证 TTL 过期
        now = 1000.0
        with mock.patch("services.openai_backend_api.time.monotonic", side_effect=lambda: now):
            _set_cached_image_upload("uid:u1", "h_ttl", {"file_id": "f_ttl"})
            self.assertEqual(_get_cached_image_upload("uid:u1", "h_ttl")["file_id"], "f_ttl")
            now += 6 * 3600 + 1.0
            self.assertIsNone(_get_cached_image_upload("uid:u1", "h_ttl"))

        with mock.patch("services.openai_backend_api.IMAGE_UPLOAD_CACHE_MAX_SIZE", 2):
            _set_cached_image_upload("uid:u1", "h1", {"file_id": "f1"})
            _set_cached_image_upload("uid:u1", "h2", {"file_id": "f2"})
            _set_cached_image_upload("uid:u1", "h3", {"file_id": "f3"})
            self.assertIsNone(_get_cached_image_upload("uid:u1", "h1"))
            self.assertEqual(_get_cached_image_upload("uid:u1", "h2")["file_id"], "f2")
            self.assertEqual(_get_cached_image_upload("uid:u1", "h3")["file_id"], "f3")

    def test_accounts_summary_auth_gzip_sse_and_static_cache_headers(self):
        app = create_app()

        async def _test_sse():
            async def gen():
                yield "data: " + ("x" * 2048) + "\n\n"
            return StreamingResponse(gen(), media_type="text/event-stream")

        app.router.routes.insert(0, APIRoute("/_test/sse", _test_sse, methods=["GET"]))

        large_payload = {"items": [{"id": i, "email": f"user{i}@example.com", "note": "x" * 64} for i in range(40)]}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            images = root / "images"
            thumbs = root / "thumbs"
            web_dist = root / "web_dist"
            (images / "2026").mkdir(parents=True, exist_ok=True)
            img_file = images / "2026" / "sample.png"
            # 随机噪声图 > 4KB，确保远超 GZip minimum_size=1024，真正检验跳过逻辑
            _noise_png_file(img_file, (200, 200))
            self.assertGreater(img_file.stat().st_size, 4096)

            (web_dist / "_next" / "static" / "chunks").mkdir(parents=True, exist_ok=True)
            (web_dist / "_next" / "static" / "chunks" / "app-abc123.js").write_text(
                "console.log('" + ("a" * 2048) + "');", encoding="utf-8",
            )
            (web_dist / "index.html").write_text(
                "<!doctype html><html><body>" + ("x" * 2048) + "</body></html>", encoding="utf-8",
            )
            (web_dist / "index.txt").write_text("flight-payload-" + ("y" * 2048), encoding="utf-8")

            client = TestClient(app)

            # 1. 汇总接口鉴权：缺 token -> 401；普通用户 -> 403
            resp_unauth = client.get("/api/accounts/summary")
            self.assertEqual(resp_unauth.status_code, 401)
            with mock.patch("api.support.auth_service.authenticate", return_value={"id": "u1", "name": "user", "role": "user"}):
                resp_user = client.get("/api/accounts/summary", headers={"Authorization": "Bearer user-key"})
                self.assertEqual(resp_user.status_code, 403)

            with mock.patch("api.accounts.require_admin", return_value={"id": "admin", "role": "admin"}), \
                 mock.patch("api.accounts.account_service.get_available_quota_summary", return_value={"available_quota": 99, "active": 3, "total": 4}), \
                 mock.patch("api.accounts.account_service.list_accounts", return_value=large_payload["items"]), \
                 mock.patch("services.image_service.config") as img_cfg, \
                 mock.patch("services.image_service.image_storage_service") as img_store, \
                 mock.patch("api.support.WEB_DIST_DIR", web_dist):
                img_cfg.images_dir = images
                img_cfg.image_thumbnails_dir = thumbs
                img_store.has_local.return_value = True
                img_store.exists.return_value = True

                # 2. 管理员汇总接口
                resp = client.get("/api/accounts/summary", headers={"Authorization": "Bearer test"})
                self.assertEqual(resp.status_code, 200)
                self.assertEqual(resp.json(), {"available_quota": 99, "active": 3, "total": 4})

                # 3. 大 JSON 启用 GZip
                resp_big = client.get("/api/accounts", headers={"Authorization": "Bearer test", "Accept-Encoding": "gzip"})
                self.assertEqual(resp_big.status_code, 200)
                self.assertEqual(resp_big.headers.get("content-encoding"), "gzip")

                # 4. 真实 SSE 跳过 GZip
                resp_sse = client.get("/_test/sse", headers={"Accept-Encoding": "gzip"})
                self.assertEqual(resp_sse.status_code, 200)
                self.assertTrue(resp_sse.headers.get("content-type", "").startswith("text/event-stream"))
                self.assertIsNone(resp_sse.headers.get("content-encoding"))

                # 5. 大图与缩略图（均 > 1KB）跳过 GZip，且使用 private 缓存头
                resp_img = client.get("/images/2026/sample.png", headers={"Accept-Encoding": "gzip"})
                self.assertEqual(resp_img.status_code, 200)
                self.assertGreater(len(resp_img.content), 4096)
                self.assertIsNone(resp_img.headers.get("content-encoding"))
                self.assertEqual(resp_img.headers.get("cache-control"), "private, max-age=31536000, immutable")

                resp_thumb = client.get("/image-thumbnails/2026/sample.png", headers={"Accept-Encoding": "gzip"})
                self.assertEqual(resp_thumb.status_code, 200)
                self.assertGreater(len(resp_thumb.content), 1024)
                self.assertIsNone(resp_thumb.headers.get("content-encoding"))
                self.assertEqual(resp_thumb.headers.get("cache-control"), "private, max-age=604800")

                # 6. _next/static 强缓存 + gzip；.html 和 .txt 路由数据均 no-cache
                resp_chunk = client.get("/_next/static/chunks/app-abc123.js", headers={"Accept-Encoding": "gzip"})
                self.assertEqual(resp_chunk.status_code, 200)
                self.assertEqual(resp_chunk.headers.get("cache-control"), "public, max-age=31536000, immutable")
                self.assertEqual(resp_chunk.headers.get("content-encoding"), "gzip")

                resp_html = client.get("/", headers={"Accept-Encoding": "gzip"})
                self.assertEqual(resp_html.status_code, 200)
                self.assertEqual(resp_html.headers.get("cache-control"), "no-cache")

                resp_txt = client.get("/index.txt", headers={"Accept-Encoding": "gzip"})
                self.assertEqual(resp_txt.status_code, 200)
                self.assertEqual(resp_txt.headers.get("cache-control"), "no-cache")

    def test_ensure_ok_reads_stream_error_body_and_closes_handle(self):
        class _FakeStreamResponse:
            def __init__(self, status_code: int, chunks: list[object], headers: dict[str, str] | None = None):
                self.status_code = status_code
                self.content = b""
                self.text = ""
                self.headers = headers or {}
                self.queue: queue.Queue = queue.Queue()
                for item in chunks:
                    self.queue.put(item)
                self.closed = False
                self.quit_now = threading.Event()
                self._stream_closed = False

            def json(self):
                raise ValueError("empty content in stream mode")

            def close(self):
                self.closed = True
                self._stream_closed = True

        # JSON 错误体：从流队列还原 JSON 并自动关闭流
        resp_json = _FakeStreamResponse(
            429,
            [b'{"detail":{"code":"rate_limit_reached",', b'"message":"Too many requests"}}', STREAM_END],
            headers={"Retry-After": "45"},
        )
        with self.assertRaises(UpstreamHTTPError) as ctx_json:
            ensure_ok(resp_json, "/backend-api/f/conversation")
        self.assertTrue(resp_json.closed)
        self.assertEqual(ctx_json.exception.status_code, 429)
        self.assertEqual(ctx_json.exception.retry_after, 45)
        self.assertEqual(ctx_json.exception.body["detail"]["code"], "rate_limit_reached")
        self.assertIn("rate_limit_reached", str(ctx_json.exception))

        # 纯文本错误体 + 超过 64KB 上限截断并设置 quit_now
        resp_big = _FakeStreamResponse(429, [b"A" * 40000, b"B" * 40000, STREAM_END])
        with self.assertRaises(UpstreamHTTPError) as ctx_big:
            ensure_ok(resp_big, "/backend-api/f/conversation")
        self.assertEqual(len(ctx_big.exception.body), 65536)
        self.assertTrue(resp_big.quit_now.is_set())

    def test_conversation_429_cools_down_and_switches_past_sticky_cached_account(self):
        img = _sample_data_url((180, 60, 40))
        img_hash = image_cache_hash(img)
        storage = _MemoryStorage([
            {"access_token": "tok_bad", "user_id": "u_bad", "email": "bad@example.com", "status": "正常", "quota": 50},
            {"access_token": "tok_ok", "user_id": "u_ok", "email": "ok@example.com", "status": "正常", "quota": 3},
        ])
        svc = AccountService(storage)
        # 模拟 tok_bad 既有最高 quota 又缓存了该参考图（强粘性场景）
        _set_cached_image_upload("uid:u_bad", img_hash, {"file_id": "file_cached_bad"})
        tried_tokens: list[str] = []

        def fake_fetch_remote(token: str, *_args, **_kwargs):
            return svc.get_account(token)

        def fake_stream(backend, _req, index, total):
            tried_tokens.append(backend.access_token)
            if backend.access_token == "tok_bad":
                raise UpstreamHTTPError(
                    "/backend-api/f/conversation",
                    429,
                    {"detail": {"code": "rate_limit_reached", "message": "Model limit reached"}},
                    retry_after=90,
                )
            yield ImageOutput(
                kind="result",
                model="gpt-image-2",
                index=index,
                total=total,
                data=[{"url": "/images/ok.webp"}],
                conversation_id="conv_ok",
            )

        req = ConversationRequest(prompt="test", model="gpt-image-2", n=1, images=[img])
        with mock.patch.object(svc, "fetch_remote_info", side_effect=fake_fetch_remote), \
             mock.patch("services.protocol.conversation.account_service", svc), \
             mock.patch("services.protocol.conversation.OpenAIBackendAPI", side_effect=lambda access_token="": mock.Mock(access_token=access_token)), \
             mock.patch("services.protocol.conversation.stream_image_outputs", side_effect=fake_stream):
            outputs = _generate_single_image(req, 1, 1)

        self.assertEqual(tried_tokens, ["tok_bad", "tok_ok"])
        self.assertEqual(len(outputs), 1)
        self.assertEqual(outputs[0].kind, "result")
        # tok_bad 已进入冷却，下次请求不会再被 preferred/max(quota) 粘住
        self.assertGreater(svc._image_cooldown_until.get("tok_bad", 0.0), time.monotonic())
        self.assertTrue(svc.has_available_image_account(require_file_upload=True))
        picked_next = svc._acquire_next_candidate_token(
            require_file_upload=True,
            preferred_account_keys={"uid:u_bad"},
        )
        self.assertEqual(picked_next, "tok_ok")
        svc.release_image_slot(picked_next)

    def test_conversation_429_all_accounts_limited_fails_fast_with_real_body(self):
        storage = _MemoryStorage([
            {"access_token": "tok_only", "user_id": "u_only", "email": "only@example.com", "status": "正常", "quota": 5},
        ])
        svc = AccountService(storage)
        calls = 0

        def fake_fetch_remote(token: str, *_args, **_kwargs):
            return svc.get_account(token)

        def fake_stream(_backend, _req, _index, _total):
            nonlocal calls
            calls += 1
            raise UpstreamHTTPError(
                "/backend-api/f/conversation",
                429,
                {"detail": {"code": "usage_limit_reached", "message": "You have reached your limit"}},
            )
            yield  # pragma: no cover

        req = ConversationRequest(prompt="test", model="gpt-image-2", n=1)
        with mock.patch.object(svc, "fetch_remote_info", side_effect=fake_fetch_remote), \
             mock.patch("services.protocol.conversation.account_service", svc), \
             mock.patch("services.protocol.conversation.OpenAIBackendAPI", side_effect=lambda access_token="": mock.Mock(access_token=access_token)), \
             mock.patch("services.protocol.conversation.stream_image_outputs", side_effect=fake_stream):
            started = time.monotonic()
            with self.assertRaises(ImageGenerationError) as ctx:
                _generate_single_image(req, 1, 1)
            elapsed = time.monotonic() - started

        # 单号池无其他可用号时立即失败（不死等超时），并完整保留真实 429 错误体
        self.assertEqual(calls, 1)
        self.assertLess(elapsed, 3.0)
        self.assertEqual(ctx.exception.status_code, 429)
        self.assertEqual(ctx.exception.code, "rate_limit_exceeded")
        self.assertIn("usage_limit_reached", str(ctx.exception))
        self.assertTrue(is_upstream_rate_limit_error(ctx.exception.__cause__))


if __name__ == "__main__":
    unittest.main()
