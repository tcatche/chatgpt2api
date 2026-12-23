from __future__ import annotations

import json
import mimetypes
import queue
import threading
import time
from collections.abc import Callable
from datetime import datetime
from pathlib import Path
from typing import Any

from fastapi import HTTPException

from services.config import DATA_DIR, config
from services.content_filter import check_request, request_text
from services.image_errors import image_error_code
from services.image_sqlite_store import ImageSQLiteStore, get_image_sqlite_store, is_sqlite_image_store
from services.image_storage_service import image_storage_service
from services.log_service import LOG_TYPE_CALL, log_service
from services.protocol import openai_v1_image_edit, openai_v1_image_generations

TASK_STATUS_QUEUED = "queued"
TASK_STATUS_RUNNING = "running"
TASK_STATUS_SUCCESS = "success"
TASK_STATUS_ERROR = "error"
TERMINAL_STATUSES = {TASK_STATUS_SUCCESS, TASK_STATUS_ERROR}
UNFINISHED_STATUSES = {TASK_STATUS_QUEUED, TASK_STATUS_RUNNING}
TASK_CANCELLED_MESSAGE = "已取消"
# 过期任务清理的最小间隔：轮询与提交都会触发，必须节流，否则每次请求都要扫全库
CLEANUP_INTERVAL_SECS = 60.0


def _now_iso() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _load_stored_image(rel: str) -> tuple[bytes, str, str]:
    """按图片存储相对路径读取参考图，返回 (bytes, 文件名, mime)。"""
    try:
        data = image_storage_service.get_bytes(rel)
    except Exception as exc:
        raise RuntimeError(f"参考图读取失败：{rel}") from exc
    name = Path(rel).name or "image.png"
    mime_type = mimetypes.guess_type(name)[0] or "image/png"
    return data, name, mime_type


def _review_or_raise(text: object) -> None:
    try:
        check_request(str(text or ""))
    except HTTPException as exc:
        detail = exc.detail
        if isinstance(detail, dict):
            message = str(detail.get("error") or "")
        else:
            message = str(detail or "")
        raise RuntimeError(message or "内容审核未通过") from exc


def _timestamp(value: object) -> float:
    if not isinstance(value, str) or not value.strip():
        return 0.0
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S.%f", "%Y-%m-%dT%H:%M:%S"):
        try:
            return datetime.strptime(value[:26], fmt).timestamp()
        except ValueError:
            continue
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except Exception:
        return 0.0


def _clean(value: object, default: str = "") -> str:
    return str(value or default).strip()


def _owner_id(identity: dict[str, object]) -> str:
    return _clean(identity.get("id")) or "anonymous"


def _task_key(owner_id: str, task_id: str) -> str:
    return f"{owner_id}:{task_id}"


def _collect_image_urls(data: list[Any]) -> list[str]:
    urls: list[str] = []
    for item in data:
        if isinstance(item, dict):
            url = item.get("url")
            if isinstance(url, str) and url:
                urls.append(url)
    return urls


def _public_task(task: dict[str, Any]) -> dict[str, Any]:
    item = {
        "id": task.get("id"),
        "status": task.get("status"),
        "mode": task.get("mode"),
        "model": task.get("model"),
        "size": task.get("size"),
        "quality": task.get("quality"),
        "created_at": task.get("created_at"),
        "updated_at": task.get("updated_at"),
    }
    if task.get("conversation_id"):
        item["conversation_id"] = task.get("conversation_id")
    if task.get("data") is not None:
        item["data"] = task.get("data")
    if task.get("usage") is not None:
        item["usage"] = task.get("usage")
    if task.get("error"):
        item["error"] = task.get("error")
        item["error_code"] = task.get("error_code") or image_error_code(item["error"])
    if task.get("progress"):
        item["progress"] = task.get("progress")
    if task.get("duration_ms") is not None:
        item["duration_ms"] = task.get("duration_ms")
    if task.get("status") in (TASK_STATUS_RUNNING, TASK_STATUS_QUEUED):
        if task.get("status") == TASK_STATUS_RUNNING:
            # RUNNING 状态仅在 started_ts 被设置后（image_stream_resolve_start）才计时
            base_ts = task.get("started_ts")
        else:
            # QUEUED 状态从 created_ts 开始计时（排队等待中）
            base_ts = task.get("created_ts") or task.get("updated_ts")
        if base_ts:
            item["elapsed_secs"] = round(time.time() - base_ts, 1)
    return item


class ImageTaskService:
    def __init__(
        self,
        path: Path,
        *,
        generation_handler: Callable[[dict[str, Any]], dict[str, Any]] = openai_v1_image_generations.handle,
        edit_handler: Callable[[dict[str, Any]], dict[str, Any]] = openai_v1_image_edit.handle,
        retention_days_getter: Callable[[], int] | None = None,
        sqlite_store: ImageSQLiteStore | None = None,
    ):
        self.path = path
        self.generation_handler = generation_handler
        self.edit_handler = edit_handler
        self.retention_days_getter = retention_days_getter or (lambda: config.image_retention_days)
        self._sqlite = sqlite_store
        self._lock = threading.RLock()
        self._tasks: dict[str, dict[str, Any]] = {}
        self._last_cleanup_ts = 0.0
        self._queue: queue.Queue[tuple[str, str, dict[str, Any], dict[str, object], str]] = queue.Queue()
        self._worker_lock = threading.Lock()
        self._workers: list[threading.Thread] = []
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self._lock:
            if self._sqlite is not None:
                # SQLite 模式仅在内存中保留活跃任务（queued/running），历史任务按需查库
                self._sqlite.recover_unfinished_tasks("服务已重启，未完成的图片任务已中断")
                self._cleanup_locked()
            else:
                self._tasks = self._load_locked()
                changed = self._recover_unfinished_locked()
                changed = self._cleanup_locked() or changed
                if changed:
                    self._save_locked()

    def submit_generation(
        self,
        identity: dict[str, object],
        *,
        client_task_id: str,
        prompt: str,
        model: str,
        size: str | None,
        quality: str = "auto",
        base_url: str = "",
    ) -> dict[str, Any]:
        payload = {
            "prompt": prompt,
            "model": model,
            "n": 1,
            "size": size,
            "quality": quality,
            "response_format": "url",
            "base_url": base_url,
        }
        return self._submit(identity, client_task_id=client_task_id, mode="generate", payload=payload)

    def submit_edit(
        self,
        identity: dict[str, object],
        *,
        client_task_id: str,
        prompt: str,
        model: str,
        size: str | None,
        quality: str = "auto",
        base_url: str = "",
        images: list[tuple[bytes, str, str]] | None = None,
        masks: list[tuple[bytes, str, str]] | None = None,
    ) -> dict[str, Any]:
        payload = {
            "prompt": prompt,
            "images": images or [],
            "mask": masks or [],
            "model": model,
            "n": 1,
            "size": size,
            "quality": quality,
            "response_format": "url",
            "base_url": base_url,
        }
        return self._submit(identity, client_task_id=client_task_id, mode="edit", payload=payload)

    def submit_batch(
        self,
        identity: dict[str, object],
        *,
        items: list[dict[str, Any]],
        base_url: str = "",
    ) -> list[dict[str, Any]]:
        """批量登记任务；参考图只存路径，执行时再读取，内容审核也放到执行阶段。

        SQLite 模式下先在单事务内全部落库为 queued，提交后再把实际新增的任务入队，避免 worker 竞态；
        JSON 模式下整批只写一次任务表，避免 N 个任务触发 N 次全量写盘。
        """
        if self._sqlite is not None:
            owner = _owner_id(identity)
            now = _now_iso()
            now_ts = time.time()
            prepared: list[tuple[str, str, dict[str, Any], dict[str, Any], str]] = []
            for item in items:
                task_id = _clean(item.get("client_task_id"))
                if not task_id:
                    raise ValueError("client_task_id is required")
                mode = "edit" if item.get("mode") == "edit" else "generate"
                model = _clean(item.get("model"), config.default_image_model)
                payload: dict[str, Any] = {
                    "prompt": item.get("prompt") or "",
                    "model": model,
                    "n": 1,
                    "size": item.get("size"),
                    "quality": item.get("quality") or "auto",
                    "response_format": "url",
                    "base_url": base_url,
                    "review": True,
                }
                if mode == "edit":
                    payload["images"] = []
                    payload["mask"] = []
                    payload["image_paths"] = list(item.get("reference_paths") or [])
                    payload["mask_paths"] = list(item.get("mask_paths") or [])
                task = {
                    "id": task_id,
                    "owner_id": owner,
                    "status": TASK_STATUS_QUEUED,
                    "mode": mode,
                    "model": model,
                    "size": _clean(payload.get("size")),
                    "quality": _clean(payload.get("quality"), "auto"),
                    "created_at": now,
                    "updated_at": now,
                    "created_ts": now_ts,
                    "updated_ts": now_ts,
                }
                prepared.append((_task_key(owner, task_id), mode, payload, task, model))

            with self._lock:
                self._cleanup_locked()
                outcomes = self._sqlite.insert_tasks_batch_if_absent([entry[3] for entry in prepared])
                to_enqueue: list[tuple[str, str, dict[str, Any], dict[str, object], str]] = []
                results: list[dict[str, Any]] = []
                for (key, mode, payload, _draft, model), (inserted, stored_task) in zip(prepared, outcomes):
                    if inserted:
                        self._tasks[key] = stored_task
                        to_enqueue.append((key, mode, payload, dict(identity), model))
                        results.append(_public_task(stored_task))
                    else:
                        active = self._tasks.get(key)
                        results.append(_public_task(active if active is not None else stored_task))
            for job in to_enqueue:
                self._enqueue(*job)
            return results

        results = []
        for item in items:
            mode = "edit" if item.get("mode") == "edit" else "generate"
            payload = {
                "prompt": item.get("prompt") or "",
                "model": item.get("model") or config.default_image_model,
                "n": 1,
                "size": item.get("size"),
                "quality": item.get("quality") or "auto",
                "response_format": "url",
                "base_url": base_url,
                "review": True,
            }
            if mode == "edit":
                payload["images"] = []
                payload["mask"] = []
                payload["image_paths"] = list(item.get("reference_paths") or [])
                payload["mask_paths"] = list(item.get("mask_paths") or [])
            results.append(self._submit(
                identity,
                client_task_id=str(item.get("client_task_id") or ""),
                mode=mode,
                payload=payload,
                persist=False,
            ))
        if results:
            with self._lock:
                self._save_locked()
        return results

    def list_tasks(self, identity: dict[str, object], task_ids: list[str]) -> dict[str, Any]:
        owner = _owner_id(identity)
        requested_ids = [_clean(task_id) for task_id in task_ids if _clean(task_id)]
        with self._lock:
            if self._sqlite is not None:
                self._cleanup_locked()
                if not requested_ids:
                    stored = self._sqlite.list_owner_tasks(owner)
                    merged: dict[str, dict[str, Any]] = {
                        str(item.get("id") or ""): item for item in stored if item.get("id")
                    }
                    for task in self._tasks.values():
                        if task.get("owner_id") == owner and task.get("id"):
                            merged[str(task["id"])] = task
                    items = [_public_task(task) for task in merged.values()]
                    items.sort(key=lambda item: str(item.get("updated_at") or ""), reverse=True)
                    return {"items": items, "missing_ids": []}
                # 指定 ID 查询：先命中内存活跃表，未命中的再批量查 SQLite，并保持请求顺序
                lookup_ids = [
                    task_id for task_id in requested_ids
                    if _task_key(owner, task_id) not in self._tasks
                ]
                db_tasks = self._sqlite.get_tasks_by_ids(owner, lookup_ids) if lookup_ids else {}
                items = []
                missing_ids = []
                for task_id in requested_ids:
                    task = self._tasks.get(_task_key(owner, task_id)) or db_tasks.get(task_id)
                    if task is None:
                        missing_ids.append(task_id)
                    else:
                        items.append(_public_task(task))
                return {"items": items, "missing_ids": missing_ids}

            if self._cleanup_locked():
                self._save_locked()
            items = []
            missing_ids = []
            for task_id in requested_ids:
                task = self._tasks.get(_task_key(owner, task_id))
                if task is None:
                    missing_ids.append(task_id)
                else:
                    items.append(_public_task(task))
            if not requested_ids:
                items = [
                    _public_task(task)
                    for task in self._tasks.values()
                    if task.get("owner_id") == owner
                ]
                items.sort(key=lambda item: str(item.get("updated_at") or ""), reverse=True)
                missing_ids = []
            return {"items": items, "missing_ids": missing_ids}

    def cancel_tasks(self, identity: dict[str, object], task_ids: list[str]) -> dict[str, Any]:
        """取消当前用户的未完成任务：排队中的不再执行，运行中的结果作废。"""
        owner = _owner_id(identity)
        cancelled = 0
        skipped = 0
        cancelled_ids: list[str] = []
        missing_ids: list[str] = []
        now = _now_iso()
        now_ts = time.time()
        with self._lock:
            db_lookup: dict[str, dict[str, Any]] = {}
            if self._sqlite is not None:
                miss_in_mem = [
                    _clean(raw_id) for raw_id in task_ids
                    if _clean(raw_id) and _task_key(owner, _clean(raw_id)) not in self._tasks
                ]
                if miss_in_mem:
                    db_lookup = self._sqlite.get_tasks_by_ids(owner, miss_in_mem)
            to_cancel_db: list[dict[str, Any]] = []
            cancelled_keys: list[str] = []
            for raw_id in task_ids:
                task_id = _clean(raw_id)
                if not task_id:
                    continue
                key = _task_key(owner, task_id)
                task = self._tasks.get(key) or db_lookup.get(task_id)
                if task is None:
                    missing_ids.append(task_id)
                    skipped += 1
                    continue
                if task.get("status") not in UNFINISHED_STATUSES:
                    skipped += 1
                    continue
                updated_task = {
                    **task,
                    "status": TASK_STATUS_ERROR,
                    "error": TASK_CANCELLED_MESSAGE,
                    "error_code": "cancelled",
                    "data": [],
                    "cancelled": True,
                    "updated_at": now,
                    "updated_ts": now_ts,
                }
                if self._sqlite is not None:
                    to_cancel_db.append(updated_task)
                    cancelled_keys.append(key)
                else:
                    task.update(updated_task)
                cancelled += 1
                cancelled_ids.append(task_id)
            if cancelled:
                if self._sqlite is not None:
                    self._sqlite.cancel_tasks_batch(to_cancel_db)
                    for key in cancelled_keys:
                        self._tasks.pop(key, None)
                else:
                    self._save_locked()
        return {
            "cancelled": cancelled,
            "skipped": skipped,
            "cancelled_ids": cancelled_ids,
            "missing_ids": missing_ids,
        }

    def _task_is_cancelled(self, key: str) -> bool:
        with self._lock:
            task = self._tasks.get(key)
            if task is not None:
                return bool(task.get("cancelled"))
            if self._sqlite is not None and ":" in key:
                owner, task_id = key.split(":", 1)
                stored = self._sqlite.get_task(owner, task_id)
                return bool(stored and stored.get("cancelled"))
            return False

    def _submit(
        self,
        identity: dict[str, object],
        *,
        client_task_id: str,
        mode: str,
        payload: dict[str, Any],
        persist: bool = True,
    ) -> dict[str, Any]:
        task_id = _clean(client_task_id)
        if not task_id:
            raise ValueError("client_task_id is required")
        owner = _owner_id(identity)
        key = _task_key(owner, task_id)
        now = _now_iso()
        now_ts = time.time()
        should_start = False
        with self._lock:
            cleaned = self._cleanup_locked()
            task = self._tasks.get(key)
            if task is not None:
                if cleaned and persist and self._sqlite is None:
                    self._save_locked()
                return _public_task(task)
            task = {
                "id": task_id,
                "owner_id": owner,
                "status": TASK_STATUS_QUEUED,
                "mode": mode,
                "model": _clean(payload.get("model"), config.default_image_model),
                "size": _clean(payload.get("size")),
                "quality": _clean(payload.get("quality"), "auto"),
                "created_at": now,
                "updated_at": now,
                "created_ts": now_ts,
                "updated_ts": now_ts,
            }
            if self._sqlite is not None:
                inserted, stored_task = self._sqlite.insert_task_if_absent(task)
                if not inserted:
                    return _public_task(stored_task)
                self._tasks[key] = stored_task
                task = stored_task
                should_start = True
            else:
                self._tasks[key] = task
                if persist:
                    self._save_locked()
                should_start = True

        if should_start:
            self._enqueue(
                key,
                mode,
                payload,
                dict(identity),
                _clean(payload.get("model"), config.default_image_model),
            )
        return _public_task(task)

    def _enqueue(
        self,
        key: str,
        mode: str,
        payload: dict[str, Any],
        identity: dict[str, object],
        model: str,
    ) -> None:
        self._ensure_workers()
        self._queue.put((key, mode, payload, identity, model))

    def _ensure_workers(self) -> None:
        limit = max(1, int(config.image_max_concurrency))
        with self._worker_lock:
            self._workers = [worker for worker in self._workers if worker.is_alive()]
            while len(self._workers) < limit:
                worker = threading.Thread(
                    target=self._worker_loop,
                    name="image-task-worker",
                    daemon=True,
                )
                self._workers.append(worker)
                worker.start()

    def _worker_loop(self) -> None:
        """按 FIFO 从队列取任务执行；并发上限调小时多余 worker 自行退出。"""
        while True:
            with self._worker_lock:
                alive = [worker for worker in self._workers if worker.is_alive()]
                limit = max(1, int(config.image_max_concurrency))
                if len(alive) > limit and threading.current_thread() is alive[-1]:
                    self._workers.remove(threading.current_thread())
                    return
            try:
                job = self._queue.get(timeout=1.0)
            except queue.Empty:
                continue
            try:
                if job is not None:
                    self._run_task(*job)
            except Exception as exc:
                # 防御：worker 内部异常不应让线程退出，任务标记为失败
                try:
                    self._update_task(
                        job[0] if job else "",
                        status=TASK_STATUS_ERROR,
                        error=str(exc) or "image task failed",
                        data=[],
                    )
                except Exception:
                    pass
            finally:
                self._queue.task_done()

    def _run_task(
        self,
        key: str,
        mode: str,
        payload: dict[str, Any],
        identity: dict[str, object],
        model: str,
    ) -> None:
        with self._lock:
            task = self._tasks.get(key)
            if task is None or task.get("cancelled"):
                return
            started = time.time()
            self._update_task(key, persist=False, status=TASK_STATUS_RUNNING, error="")
        # 创建进度回调，每个步骤完成后更新任务状态
        def progress_callback(step: str) -> None:
            if self._task_is_cancelled(key):
                return
            if step == "image_stream_resolve_start":
                self._update_task(key, persist=False, started_ts=time.time())
            self._update_task(key, persist=False, progress=step)
        # 将进度回调添加到 payload 中（handler 会提取并传递给 ConversationRequest）
        payload_with_progress = {**payload, "progress_callback": progress_callback}
        try:
            if payload.get("review"):
                _review_or_raise(payload.get("prompt"))
            image_paths = payload.pop("image_paths", None)
            mask_paths = payload.pop("mask_paths", None)
            if image_paths is not None:
                payload_with_progress["images"] = [_load_stored_image(rel) for rel in image_paths]
                payload_with_progress["mask"] = [_load_stored_image(rel) for rel in (mask_paths or [])]
            if mode == "edit" and not payload_with_progress.get("images"):
                raise RuntimeError("未找到参考图")
            handler = self.edit_handler if mode == "edit" else self.generation_handler
            result = handler(payload_with_progress)
            if not isinstance(result, dict):
                raise RuntimeError("image task returned streaming result unexpectedly")
            data = result.get("data")
            account_email = _clean(result.get("_account_email") or result.get("account_email"))
            if not isinstance(data, list) or not data:
                upstream = _clean(result.get("message"))
                if upstream:
                    message = upstream
                else:
                    message = "号池中没有可用账号或所有账号均被限流，请检查号池状态（账号额度、是否被封禁、是否到达生图上限）"
                error = RuntimeError(message)
                if account_email:
                    setattr(error, "account_email", account_email)
                raise error
            usage = result.get("usage")
            duration_ms = int((time.time() - started) * 1000)
            with self._lock:
                if self._task_is_cancelled(key):
                    return
                self._update_task(key, status=TASK_STATUS_SUCCESS, data=data, usage=usage, error="", duration_ms=duration_ms)
            self._log_call(
                identity,
                mode,
                model,
                started,
                "调用完成",
                request_preview=request_text(payload.get("prompt")),
                urls=_collect_image_urls(data),
                account_email=account_email,
            )
        except Exception as exc:
            error_message = str(exc) or "image task failed"
            account_email = _clean(getattr(exc, "account_email", ""))
            conversation_id = _clean(getattr(exc, "conversation_id", ""))
            duration_ms = int((time.time() - started) * 1000)
            with self._lock:
                if self._task_is_cancelled(key):
                    return
                self._update_task(key, status=TASK_STATUS_ERROR, error=error_message, data=[],
                                  duration_ms=duration_ms,
                                  **({"conversation_id": conversation_id} if conversation_id else {}))
            self._log_call(
                identity,
                mode,
                model,
                started,
                "调用失败",
                request_preview=request_text(payload.get("prompt")),
                status="failed",
                error=error_message,
                account_email=account_email,
            )

    def _log_call(
        self,
        identity: dict[str, object],
        mode: str,
        model: str,
        started: float,
        suffix: str,
        *,
        request_preview: str = "",
        status: str = "success",
        error: str = "",
        urls: list[str] | None = None,
        account_email: str = "",
    ) -> None:
        endpoint = "/v1/images/edits" if mode == "edit" else "/v1/images/generations"
        summary_prefix = "图生图" if mode == "edit" else "文生图"
        detail = {
            "key_id": identity.get("id"),
            "key_name": identity.get("name"),
            "role": identity.get("role"),
            "endpoint": endpoint,
            "model": model,
            "started_at": datetime.fromtimestamp(started).strftime("%Y-%m-%d %H:%M:%S"),
            "ended_at": _now_iso(),
            "duration_ms": int((time.time() - started) * 1000),
            "status": status,
        }
        if request_preview:
            detail["request_text"] = request_preview
        if error:
            detail["error"] = error
        if account_email:
            detail["account_email"] = account_email
        if urls:
            detail["urls"] = list(dict.fromkeys(urls))
        try:
            log_service.add(LOG_TYPE_CALL, f"{summary_prefix}{suffix}", detail)
        except Exception:
            pass

    def _update_task(self, key: str, *, persist: bool = True, **updates: Any) -> None:
        with self._lock:
            task = self._tasks.get(key)
            if task is None:
                return
            if "error" in updates:
                updates["error_code"] = image_error_code(updates["error"]) if updates["error"] else ""
            next_task = {
                **task,
                **updates,
                "updated_at": _now_iso(),
                "updated_ts": time.time(),
            }
            # 进度、运行中等中间态不落盘；终态先持久化成功再同步/释放内存，避免 DB 异常导致状态分裂
            if persist:
                if self._sqlite is not None:
                    written = self._sqlite.update_task_if_not_cancelled(next_task)
                    if not written or next_task.get("status") in TERMINAL_STATUSES:
                        self._tasks.pop(key, None)
                    else:
                        task.update(next_task)
                    return
                task.update(next_task)
                self._save_locked()
                return
            task.update(next_task)

    def _load_locked(self) -> dict[str, dict[str, Any]]:
        if not self.path.exists():
            return {}
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except Exception:
            return {}
        raw_items = raw.get("tasks") if isinstance(raw, dict) else raw
        if not isinstance(raw_items, list):
            return {}
        tasks: dict[str, dict[str, Any]] = {}
        for item in raw_items:
            if not isinstance(item, dict):
                continue
            task_id = _clean(item.get("id"))
            owner = _clean(item.get("owner_id"))
            if not task_id or not owner:
                continue
            status = _clean(item.get("status"))
            if status not in {TASK_STATUS_QUEUED, TASK_STATUS_RUNNING, TASK_STATUS_SUCCESS, TASK_STATUS_ERROR}:
                status = TASK_STATUS_ERROR
            task = {
                "id": task_id,
                "owner_id": owner,
                "status": status,
                "mode": "edit" if item.get("mode") == "edit" else "generate",
                "model": _clean(item.get("model"), config.default_image_model),
                "size": _clean(item.get("size")),
                "quality": _clean(item.get("quality"), "auto"),
                "created_at": _clean(item.get("created_at"), _now_iso()),
                "updated_at": _clean(item.get("updated_at"), _clean(item.get("created_at"), _now_iso())),
                "created_ts": item.get("created_ts"),
                "updated_ts": item.get("updated_ts"),
                "started_ts": item.get("started_ts"),
                "duration_ms": item.get("duration_ms"),
            }
            data = item.get("data")
            if isinstance(data, list):
                task["data"] = data
            usage = item.get("usage")
            if isinstance(usage, dict):
                task["usage"] = usage
            error = _clean(item.get("error"))
            if error:
                task["error"] = error
                task["error_code"] = _clean(item.get("error_code")) or image_error_code(error)
            conversation_id = _clean(item.get("conversation_id"))
            if conversation_id:
                task["conversation_id"] = conversation_id
            if item.get("cancelled"):
                task["cancelled"] = True
            progress = _clean(item.get("progress"))
            if progress:
                task["progress"] = progress
            tasks[_task_key(owner, task_id)] = task
        return tasks

    def _save_locked(self) -> None:
        items = sorted(self._tasks.values(), key=lambda item: str(item.get("updated_at") or ""), reverse=True)
        tmp_path = self.path.with_suffix(self.path.suffix + ".tmp")
        tmp_path.write_text(json.dumps({"tasks": items}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        tmp_path.replace(self.path)

    def _recover_unfinished_locked(self) -> bool:
        changed = False
        now_iso = _now_iso()
        now_ts = time.time()
        for task in self._tasks.values():
            if task.get("status") in UNFINISHED_STATUSES:
                task["status"] = TASK_STATUS_ERROR
                task["error"] = "服务已重启，未完成的图片任务已中断"
                task["updated_at"] = now_iso
                task["updated_ts"] = now_ts
                changed = True
        return changed

    def _cleanup_locked(self) -> bool:
        # 轮询、提交都会调用这里，按最小间隔节流，避免每次请求都扫全库
        now = time.time()
        if now - self._last_cleanup_ts < CLEANUP_INTERVAL_SECS:
            return False
        self._last_cleanup_ts = now
        try:
            retention_days = max(1, int(self.retention_days_getter()))
        except Exception:
            retention_days = 30
        cutoff = now - retention_days * 86400
        if self._sqlite is not None:
            return self._sqlite.cleanup_expired_tasks(cutoff) > 0
        removed_keys = []
        for key, task in self._tasks.items():
            if task.get("status") not in TERMINAL_STATUSES:
                continue
            # 优先用写入时就落下的数值时间戳，避免逐条解析日期字符串
            updated_ts = task.get("updated_ts")
            if not isinstance(updated_ts, (int, float)):
                updated_ts = _timestamp(task.get("updated_at"))
            if updated_ts < cutoff:
                removed_keys.append(key)
        for key in removed_keys:
            self._tasks.pop(key, None)
        return bool(removed_keys)

    def resume_poll(
        self,
        identity: dict[str, object],
        task_id: str,
        extra_timeout_secs: float = 30.0,
    ) -> dict[str, Any]:
        """恢复对已超时任务的轮询，额外等待 extra_timeout_secs 秒。"""
        owner = _owner_id(identity)
        cleaned_task_id = _clean(task_id)
        key = _task_key(owner, cleaned_task_id)
        with self._lock:
            task = self._tasks.get(key)
            from_db = False
            if task is None and self._sqlite is not None:
                task = self._sqlite.get_task(owner, cleaned_task_id)
                from_db = True
            if task is None:
                raise ValueError("task not found")
            if task.get("status") != TASK_STATUS_ERROR:
                raise ValueError("task is not in error state")
            error_msg = _clean(task.get("error"))
            if "超时" not in error_msg:
                raise ValueError("task error is not a timeout error")
            conversation_id = _clean(task.get("conversation_id"))
            if not conversation_id:
                raise ValueError("task has no conversation_id")
            mode = task.get("mode", "generate")
            model = task.get("model", config.default_image_model)
            # 全部校验通过后再切换 running 并写入活跃表，SQLite 同步落盘避免被过期清理或重启丢失状态
            next_task = {
                **task,
                "status": TASK_STATUS_RUNNING,
                "error": "",
                "error_code": "",
                "cancelled": False,
                "updated_at": _now_iso(),
                "updated_ts": time.time(),
            }
            if self._sqlite is not None:
                self._sqlite.upsert_task(next_task)
                self._tasks[key] = next_task
            else:
                task.update(next_task)
                if from_db:
                    self._tasks[key] = task
            public_snapshot = _public_task(next_task)

        # 启动新线程继续轮询
        thread = threading.Thread(
            target=self._run_resume_poll,
            args=(key, conversation_id, extra_timeout_secs, dict(identity), mode, model),
            name=f"image-resume-{cleaned_task_id[:16]}",
            daemon=True,
        )
        thread.start()
        return public_snapshot

    def _run_resume_poll(
        self,
        key: str,
        conversation_id: str,
        extra_timeout_secs: float,
        identity: dict[str, object],
        mode: str,
        model: str,
    ) -> None:
        """后台线程：继续轮询已有 conversation_id 的图片结果。"""
        started = time.time()
        backend = None
        try:
            from services.openai_backend_api import OpenAIBackendAPI
            from services.protocol.conversation import format_image_result

            backend = OpenAIBackendAPI(proxy_url=config.proxy_url or None)
            file_ids, sediment_ids = backend._poll_image_results(
                conversation_id,
                extra_timeout_secs,
            )
            if not file_ids and not sediment_ids:
                raise RuntimeError(
                    f"继续等待 {extra_timeout_secs} 秒后仍未找到图片结果。"
                )

            image_urls = backend.resolve_conversation_image_urls(
                conversation_id, file_ids, sediment_ids, poll=False,
            )
            if not image_urls:
                raise RuntimeError("图片 URL 解析失败")

            image_items = [
                {"b64_json": __import__("base64").b64encode(image_data).decode("ascii")}
                for image_data in backend.download_image_bytes(image_urls)
            ]
            # 获取 task 的原始 prompt（从 _public_task 的 mode 判断）
            with self._lock:
                task = self._tasks.get(key)
                quality = _clean(task.get("quality"), "auto") if task else "auto"
                size = _clean(task.get("size")) if task else None
            data = format_image_result(
                image_items,
                "",  # prompt 已不重要，结果已经拿到了
                "b64_json",
                "",
                int(time.time()),
            )["data"]
            with self._lock:
                if self._task_is_cancelled(key):
                    return
                self._update_task(key, status=TASK_STATUS_SUCCESS, data=data, error="", duration_ms=int((time.time() - started) * 1000))
            self._log_call(
                identity,
                mode,
                model,
                started,
                "调用完成（续轮询）",
                status="success",
                urls=_collect_image_urls(data),
            )
        except Exception as exc:
            error_message = str(exc) or "resume poll failed"
            duration_ms = int((time.time() - started) * 1000)
            with self._lock:
                if self._task_is_cancelled(key):
                    return
                self._update_task(key, status=TASK_STATUS_ERROR, error=error_message, data=[], duration_ms=duration_ms)
            self._log_call(
                identity,
                mode,
                model,
                started,
                "调用失败（续轮询）",
                status="failed",
                error=error_message,
            )
        finally:
            if backend is not None:
                backend.close()


def _create_default_task_service() -> ImageTaskService:
    sqlite_store: ImageSQLiteStore | None = None
    if is_sqlite_image_store():
        sqlite_store = get_image_sqlite_store()
        sqlite_store.ensure_migrated_from_json(DATA_DIR)
    return ImageTaskService(DATA_DIR / "image_tasks.json", sqlite_store=sqlite_store)


image_task_service = _create_default_task_service()
