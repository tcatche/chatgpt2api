from __future__ import annotations

import hashlib
import json
import mimetypes
import re
import sqlite3
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from uuid import uuid4

from services.config import DATA_DIR, config
from services.image_conversation_merge import card_turns
from services.image_conversation_service import (
    ImageConversationService, _now_iso, _owner_id, image_conversation_service,
)
from services.image_paths import image_url, normalize_rel
from services.image_storage_service import image_storage_service
from services.image_task_service import ImageTaskService, image_task_service

MAX_PROMPTS = 500
MAX_REFERENCES = 30
MAX_IMAGES = 3000
MAX_COUNT = 10
Record = dict[str, Any]
Storage = sqlite3.Connection | dict[str, Record]


class PromptTaskError(ValueError):
    def __init__(self, message: str, status_code: int = 400, **details):
        super().__init__(message)
        self.status_code = status_code
        self.detail = {"error": message, **details}


def _name(value: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise PromptTaskError("任务名不能为空")
    return value.strip()


def _prompts(values: list[str]) -> list[str]:
    if not isinstance(values, list) or not 1 <= len(values) <= MAX_PROMPTS:
        raise PromptTaskError(f"提示词数量须为 1 至 {MAX_PROMPTS} 条")
    if any(not isinstance(v, str) or not v.strip() for v in values):
        raise PromptTaskError("提示词不能为空")
    return [v.strip() for v in values]


def _targets(values: list[Record]) -> list[Record]:
    if not isinstance(values, list) or not 1 <= len(values) <= MAX_REFERENCES:
        raise PromptTaskError(f"参考图数量须为 1 至 {MAX_REFERENCES} 张")
    targets = []
    for value in values:
        if not isinstance(value, dict) or not isinstance(value.get("rel"), str):
            raise PromptTaskError("参考图路径无效")
        rel = normalize_rel(value["rel"])
        if not rel:
            raise PromptTaskError("参考图路径无效")
        targets.append({
            "rel": rel,
            "name": (value.get("name") or "").strip() or Path(rel).name,
            "conversation_id": (value.get("conversation_id") or "").strip(),
            "new_conversation_title": (value.get("new_conversation_title") or "").strip(),
        })
    return targets


def _get(db: Storage, key: str) -> Record | None:
    if isinstance(db, dict):
        return db.get(key)
    row = db.execute("SELECT value FROM image_store_meta WHERE key=?", (key,)).fetchone()
    return json.loads(row[0]) if row else None


def _put(db: Storage, key: str, value: Record) -> None:
    if isinstance(db, dict):
        db[key] = value
    else:
        db.execute("INSERT OR REPLACE INTO image_store_meta (key, value) VALUES (?, ?)",
                   (key, json.dumps(value, ensure_ascii=False)))


def _task(db: Storage, key: str, revision: int | None = None) -> Record:
    task = _get(db, key)
    if task is None:
        raise PromptTaskError("生图任务不存在", 404)
    if revision is not None and task["prompt_revision"] != revision:
        raise PromptTaskError("任务提示词已更新，请刷新后重试", 409)
    return task


def _receipt(db: Storage, key: str, fingerprint: str) -> Record | None:
    record = _get(db, key)
    if record is None:
        return None
    if record["fingerprint"] != fingerprint:
        raise PromptTaskError("同一 execution_id 的执行参数不一致", 409)
    return record["receipt"]


def _build_turns(owner: str, execution_id: str, targets: list[Record], prompts: list[str],
                 options: Record, base_url: str, now: str):
    """按参考图、提示词、图片槽位的顺序构造轮次和队列草稿。"""
    turns_by_id: dict[str, list[Record]] = {}
    items, results = [], []
    for index, target in enumerate(targets):
        rel = target["rel"]
        seed = json.dumps([owner, execution_id, index]).encode()
        group = hashlib.sha256(seed).hexdigest()[:32]
        cid = target["conversation_id"] or f"conv-{group}"
        turns = turns_by_id.setdefault(cid, [])
        reference = {
            "name": target["name"], "type": mimetypes.guess_type(rel)[0] or "image/png",
            "url": image_url(rel, base_url),
        }
        for p, prompt in enumerate(prompts):
            tid = f"turn-{group}-{p}"
            images = []
            for i in range(options["count"]):
                iid = f"img-{group}-{p}-{i}"
                task_id = f"task-{group}-{p}-{i}"
                images.append({
                    "id": iid, "taskId": task_id, "batchId": f"batch-{group}",
                    "status": "loading", "taskStatus": "queued", "submissionSource": "server",
                })
                items.append({
                    "client_task_id": task_id, "mode": "edit", "prompt": prompt, "reference_paths": [rel],
                    "model": options["model"], "size": options["size"], "quality": options["quality"],
                    "local_conversation_id": cid, "turn_id": tid, "image_id": iid, "execution_id": execution_id,
                })
            turns.append({
                "id": tid, "mode": "edit", "prompt": prompt, "referenceImages": [reference],
                "maskImages": [], "images": images, "createdAt": now, "status": "queued", **options,
            })
        results.append({
            "rel": rel, "conversation_id": cid, "first_turn_id": f"turn-{group}-0",
            "created": not target["conversation_id"],
        })
    receipt = {
        "execution_id": execution_id, "status": "accepted", "reference_count": len(targets),
        "turn_count": len(targets) * len(prompts), "image_count": len(items),
        "affected_conversation_ids": list(turns_by_id), "targets": results,
    }
    return turns_by_id, items, receipt


class ImagePromptTaskService:
    def __init__(self, path: Path, *, task_service: ImageTaskService,
                 conversation_service: ImageConversationService):
        self.path = path
        self._tasks = task_service
        self._conversations = conversation_service
        self._sqlite = task_service._sqlite
        self._lock = threading.RLock()

    @contextmanager
    def _storage(self, *, write: bool = False):
        if self._sqlite is not None:
            with self._sqlite.connect(immediate=write) as conn:
                yield conn
            return
        with self._lock:
            data = {}
            if self.path.is_file():
                snapshot = json.loads(self.path.read_text(encoding="utf-8"))
                data = {entry["key"]: entry["value"] for entry in snapshot["prompt_tasks"]}
            yield data
            if write:
                entries = [{"key": k, "value": v} for k, v in data.items()]
                tmp = self.path.with_suffix(".json.tmp")
                tmp.write_text(json.dumps({"prompt_tasks": entries}, ensure_ascii=False), encoding="utf-8")
                tmp.replace(self.path)

    def list_tasks(self, identity: Record) -> list[Record]:
        prefix = f"prompt_task:{_owner_id(identity)}:"
        with self._storage() as db:
            if isinstance(db, dict):
                tasks = [v for k, v in db.items() if k.startswith(prefix)]
            else:
                tasks = [json.loads(row[0]) for row in db.execute(
                    "SELECT value FROM image_store_meta WHERE substr(key, 1, ?)=?", (len(prefix), prefix)
                )]
        summaries = []
        for task in tasks:
            summary = {k: v for k, v in task.items() if k not in ("prompts", "owner_id")}
            summary.update(prompt_count=len(task["prompts"]), prompt_preview=task["prompts"][0][:120],
                           executed_ref_count=len(task["executions"]))
            summaries.append(summary)
        return sorted(summaries, key=lambda s: s["updated_at"], reverse=True)

    def get_task(self, identity: Record, task_id: str) -> Record:
        with self._storage() as db:
            return _task(db, f"prompt_task:{_owner_id(identity)}:{task_id}")

    def create_task(self, identity: Record, name: str, prompts: list[str]) -> Record:
        owner = _owner_id(identity)
        now = _now_iso()
        task = {
            "id": f"ptask-{uuid4().hex}", "owner_id": owner, "name": _name(name),
            "prompts": _prompts(prompts), "prompt_revision": 1, "executions": {},
            "created_at": now, "updated_at": now,
        }
        with self._storage(write=True) as db:
            _put(db, f"prompt_task:{owner}:{task['id']}", task)
        return task

    def update_task(self, identity: Record, task_id: str, *, name: str | None = None,
                    prompts: list[str] | None = None) -> Record:
        if name is None and prompts is None:
            raise PromptTaskError("请提供任务名或提示词")
        key = f"prompt_task:{_owner_id(identity)}:{task_id}"
        with self._storage(write=True) as db:
            task = _task(db, key)
            if name is not None:
                task["name"] = _name(name)
            if prompts is not None:
                cleaned = _prompts(prompts)
                if cleaned != task["prompts"]:
                    task["prompts"] = cleaned
                    task["prompt_revision"] += 1
            task["updated_at"] = _now_iso()
            _put(db, key, task)
            return task

    def delete_task(self, identity: Record, task_id: str) -> dict[str, bool]:
        key = f"prompt_task:{_owner_id(identity)}:{task_id}"
        with self._storage(write=True) as db:
            _task(db, key)
            if isinstance(db, dict):
                del db[key]
            else:
                db.execute("DELETE FROM image_store_meta WHERE key=?", (key,))
        return {"ok": True}

    def _write_conversations(self, db: Storage, owner: str, task: Record, targets: list[Record],
                             receipt: Record, turns_by_id: dict[str, list[Record]], now: str) -> None:
        new_titles = {
            result["conversation_id"]: target["new_conversation_title"] or f"{task['name']} · {Path(target['rel']).name}"
            for target, result in zip(targets, receipt["targets"]) if result["created"]
        }
        conversations, missing = {}, []
        for cid, turns in turns_by_id.items():
            if self._sqlite:
                current = self._sqlite.read_conversation(db, owner, cid)
            else:
                current = self._conversations.get_conversation({"id": owner}, cid)
            if cid in new_titles:
                if current is not None:
                    raise PromptTaskError("新会话 ID 已存在", 409)
                current = {"id": cid, "title": new_titles[cid], "model": turns[0]["model"], "createdAt": now}
            elif current is None:
                missing.append(cid)
                continue
            conversations[cid] = {**current, "turns": [*card_turns(current), *turns], "updatedAt": now}
        if missing:
            raise PromptTaskError("目标会话已删除，请刷新后重试", 409, missing_conversation_ids=missing)
        for cid, conv in conversations.items():
            if self._sqlite:
                self._sqlite.write_conversation(db, owner, conv, create=cid in new_titles)
            else:
                self._conversations.write_json_conversation(owner, conv, create=cid in new_titles)

    def execute_task(self, identity: Record, task_id: str, *, execution_id: str, targets: list[Record],
                     prompt_revision: int | None = None, model: str | None = None, size: str = "auto",
                     ratio: str = "auto", tier: str = "auto", quality: str = "auto", count: int = 1,
                     base_url: str = "") -> Record:
        if not isinstance(execution_id, str) or not execution_id.strip():
            raise PromptTaskError("execution_id 不能为空")
        execution_id = execution_id.strip()
        if type(count) is not int or not 1 <= count <= MAX_COUNT:
            raise PromptTaskError(f"每条生成张数须为 1 至 {MAX_COUNT}")
        if (not re.fullmatch(r"auto|[1-9]\d*x[1-9]\d*", size)
                or not re.fullmatch(r"auto|custom|[1-9]\d*:[1-9]\d*", ratio)):
            raise PromptTaskError("图片尺寸或比例无效")
        if (tier not in ("auto", "custom", "1k", "2k", "4k")
                or quality not in ("auto", "low", "medium", "high", "xhigh", "max")):
            raise PromptTaskError("图片档位或质量无效")
        model = config.default_image_model if model is None else model.strip()
        if not model:
            raise PromptTaskError("模型不能为空")
        targets = _targets(targets)
        owner = _owner_id(identity)
        key = f"prompt_task:{owner}:{task_id}"
        exec_key = f"prompt_task_exec:{owner}:{execution_id}"
        options = dict(model=model, size=size, ratio=ratio, tier=tier, quality=quality, count=count)
        params = [task_id, prompt_revision, targets, options]
        fingerprint = hashlib.sha256(json.dumps(params, sort_keys=True).encode()).hexdigest()
        with self._storage() as db:
            if previous := _receipt(db, exec_key, fingerprint):
                return previous
            task = _task(db, key, prompt_revision)
        if len(targets) * len(task["prompts"]) * count > MAX_IMAGES:
            raise PromptTaskError(f"单次执行不能超过 {MAX_IMAGES} 张图片")
        rels = dict.fromkeys(target["rel"] for target in targets)
        missing = [rel for rel in rels if not image_storage_service.exists(rel)]
        if missing:
            raise PromptTaskError("参考图不存在", missing_rels=missing)
        now = _now_iso()
        turns, items, receipt = _build_turns(owner, execution_id, targets, task["prompts"], options, base_url, now)
        drafts = self._tasks.prepare_batch(identity, items, base_url)
        with self._tasks._lock:
            with self._storage(write=True) as db:
                if previous := _receipt(db, exec_key, fingerprint):
                    return previous
                task = _task(db, key, task["prompt_revision"])
                if isinstance(db, dict) and any(draft.key in self._tasks._tasks for draft in drafts):
                    raise PromptTaskError("图片任务 ID 已存在", 409)
                self._write_conversations(db, owner, task, targets, receipt, turns, now)
                outcomes = self._tasks.register_batch_locked(drafts, None if isinstance(db, dict) else db)
                if not all(inserted for inserted, _ in outcomes):
                    raise PromptTaskError("图片任务 ID 已存在", 409)
                executions = task["executions"]
                for result in receipt["targets"]:
                    rel = result["rel"]
                    executions[rel] = {
                        "conversation_id": result["conversation_id"], "first_turn_id": result["first_turn_id"],
                        "last_execution_id": execution_id, "last_executed_at": now,
                        "count": executions.get(rel, {}).get("count", 0) + 1,
                        "prompt_revision": task["prompt_revision"],
                    }
                task["updated_at"] = now
                _put(db, key, task)
                _put(db, exec_key, {"fingerprint": fingerprint, "receipt": receipt})
            self._tasks.enqueue_batch_locked(identity, drafts, outcomes)
        return receipt


image_prompt_task_service = ImagePromptTaskService(
    DATA_DIR / "image_prompt_tasks.json", task_service=image_task_service,
    conversation_service=image_conversation_service,
)
