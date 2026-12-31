from __future__ import annotations

import base64
import hashlib
import io
import json
import re
import threading
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import quote

from PIL import Image, ImageOps

from services.config import DATA_DIR
from services.image_errors import image_error_code
from services.image_sqlite_store import (
    ImageSQLiteStore, card_turns, compute_conversation_refs, compute_conversation_summary, conversation_images,
    get_image_sqlite_store, is_sqlite_image_store, update_card,
)
from services.image_conversation_merge import (
    ActiveImageTasksConflictError, ConversationAlreadyExistsError, apply_terminal_tasks, check_active_tasks, patch_turns,
    reference_images, terminal_groups,
)
from services.image_paths import image_url, rel_from_public_url, thumbnail_path


def _clean(value: object, default: str = "") -> str:
    text = str(value if value is not None else default).strip()
    return text


def _owner_id(identity: dict[str, object]) -> str:
    return _clean(identity.get("id")) or "anonymous"


def _conversation_key(owner_id: str, conversation_id: str) -> str:
    return f"{owner_id}:{conversation_id}"


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _normalize_prompt_key(prompt: object) -> str:
    """将换行符与连续空白归一化为单个空格，用于跨会话提示词去重统计。"""
    text = str(prompt or "").replace("\r\n", "\n").replace("\r", "\n").strip()
    if not text:
        return ""
    return re.sub(r"\s+", " ", text)


def _prompt_hash(normalized_prompt: str) -> str:
    return hashlib.sha256(normalized_prompt.encode("utf-8")).hexdigest()[:16]


def _derive_turn_status(images: list[dict[str, Any]]) -> str:
    active = [img for img in images if isinstance(img, dict) and not img.get("removed")]
    loading = [img for img in active if img.get("status") == "loading"]
    if loading:
        return "generating" if any(img.get("taskStatus") == "running" for img in loading) else "queued"
    if any(img.get("status") == "success" for img in active):
        return "success"
    return "error"


def _valid_failure_mark(value: object) -> bool:
    return isinstance(value, str) and value in {"rewrite", "ignored"}


def _is_live_image(image: object) -> bool:
    return (
        isinstance(image, dict)
        and not image.get("removed")
        and not (image.get("status") == "error" and image.get("error") == "图片已删除")
    )


def _is_active_error_image(image: object) -> bool:
    return _is_live_image(image) and image.get("status") == "error"


def _has_active_loading_images(conversations: Iterable[dict[str, Any]]) -> bool:
    for conv in conversations:
        for turn in conv.get("turns") or []:
            if not isinstance(turn, dict) or turn.get("resultsDeleted"):
                continue
            for image in turn.get("images") or []:
                if isinstance(image, dict) and not image.get("removed") and image.get("status") == "loading":
                    return True
    return False


def _first_active_error_message(images: list[dict[str, Any]]) -> str:
    for image in images:
        if _is_active_error_image(image):
            msg = _clean(image.get("error"))
            if msg:
                return msg
    return ""


def _timestamp(value: object) -> float:
    if not isinstance(value, str) or not value.strip():
        return 0.0
    text = value.strip()
    try:
        return datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp()
    except Exception:
        return 0.0


def image_filename_from_url(url: object) -> str:
    """从结果图 URL 中取文件名，用于和图片管理里的图片做关联。"""
    text = str(url or "").strip()
    if not text or text.startswith("data:"):
        return ""
    text = text.split("?", 1)[0].split("#", 1)[0].rstrip("/")
    if not text:
        return ""
    name = text.rsplit("/", 1)[-1]
    return name if "." in name else ""


class ImageConversationService:
    """按登录身份持久化图片会话（含多轮、参考图/蒙版与结果引用）。

    历史归属维度是调用者身份（`owner_id`），与号池账号无关；每个身份只能读到自己的会话。
    每个会话单独存一个文件，更新某个会话时不再重写全部会话。
    """

    def __init__(self, path: Path, *, sqlite_store: ImageSQLiteStore | None = None):
        self.path = path
        self._lock = threading.RLock()
        self._sqlite = sqlite_store
        self._tasks: dict[str, dict[str, Any]] = {}
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self._lock:
            if self._sqlite is not None:
                # SQLite 模式不把全量会话常驻内存，按需查询 summary_json / refs_json / payload_json
                self._items: dict[str, dict[str, Any]] = {}
            else:
                self._items = self._load_locked()

    @property
    def directory(self) -> Path:
        """会话文件目录，与历史单文件同名（去掉后缀）。"""
        return self.path.with_suffix("")

    def list_conversations(self, identity: dict[str, object]) -> dict[str, Any]:
        owner = _owner_id(identity)
        if self._sqlite is not None:
            items = self._sqlite.list_conversation_summaries(owner)
        else:
            with self._lock:
                items = [
                    compute_conversation_summary(item)
                    for item in self._items.values()
                    if item.get("owner_id") == owner
                ]
        items.sort(key=lambda item: (bool(item.get("pinned")), _timestamp(item.get("updatedAt"))), reverse=True)
        return {"items": items}

    def _reference_rows(self) -> list[dict[str, Any]]:
        if self._sqlite is not None:
            return self._sqlite.list_conversation_refs_rows()
        with self._lock:
            items = list(self._items.values())
        return [
            {
                "conversation_id": _clean(item.get("id")),
                "title": _clean(item.get("title")),
                "owner_id": _clean(item.get("owner_id")),
                "updated_at": _clean(item.get("updatedAt")),
                "refs": compute_conversation_refs(item),
            }
            for item in items
        ]

    def list_image_refs(self, *, include_references: bool = False) -> list[dict[str, Any]]:
        """结果图用于会话归属，参考图单独用于分类，不改变按会话删除的范围。"""
        refs = []
        for row in self._reference_rows():
            paths = row["refs"].get("results") or []
            references = (row["refs"].get("references") or []) if include_references else []
            if not paths and not references:
                continue
            refs.append({
                "conversation_id": row["conversation_id"],
                "title": row["title"],
                "owner_id": row["owner_id"],
                "updated_at": row["updated_at"],
                "filenames": [Path(rel).name for rel in paths],
                "paths": paths,
                "references": references,
            })
        return refs

    def list_owner_prompt_references(self, identity: dict[str, object], base_url: str = "") -> list[dict[str, Any]]:
        items: dict[str, dict[str, Any]] = {}
        for conv in self._iter_owner_conversations(_owner_id(identity)):
            seen = set()
            for turn in reversed(card_turns(conv)):
                if not isinstance(turn, dict):
                    continue
                for ref in reference_images(turn):
                    rel = rel_from_public_url(ref.get("url"))
                    if not rel or rel in seen:
                        continue
                    seen.add(rel)
                    if rel not in items:
                        items[rel] = {
                            "rel": rel, "name": _clean(ref.get("name")) or Path(rel).name,
                            "url": image_url(rel, base_url),
                            "thumbnail_url": f"{base_url.rstrip('/')}/image-thumbnails/{quote(rel)}",
                            "conversations": [],
                        }
                    items[rel]["conversations"].append({
                        "id": conv["id"], "title": _clean(conv.get("title")),
                        "updated_at": _clean(conv.get("updatedAt")),
                    })
        return list(items.values())

    @staticmethod
    def _extract_turn_reference_images(turn: dict[str, Any], base_url: str = "") -> list[dict[str, str]]:
        refs = turn.get("referenceImages")
        if not isinstance(refs, list):
            source = turn.get("sourceImage")
            refs = [source] if isinstance(source, dict) else []
        items: list[dict[str, str]] = []
        seen: set[str] = set()
        prefix = base_url.rstrip("/")
        for ref in refs:
            if not isinstance(ref, dict) or ref.get("removed"):
                continue
            raw_url = _clean(ref.get("url"))
            if not raw_url or raw_url.startswith("data:"):
                continue
            ref_rel = rel_from_public_url(raw_url)
            if raw_url.startswith(("http://", "https://")):
                url = raw_url
            elif prefix and ref_rel:
                url = f"{prefix}/images/{ref_rel}"
            else:
                url = raw_url
            if url in seen:
                continue
            seen.add(url)
            thumb = f"{prefix}/image-thumbnails/{ref_rel}" if (prefix and ref_rel) else (f"/image-thumbnails/{ref_rel}" if ref_rel else url)
            items.append({
                "name": _clean(ref.get("name")),
                "url": url,
                "thumbnail_url": thumb,
            })
        return items

    def image_sources(self, identity: dict[str, object], rel: str, base_url: str = "") -> list[dict[str, Any]]:
        """仅展开当前用户命中路径的会话。文件名相同不能作为来源依据。"""
        sources = []
        owner = _owner_id(identity)
        for row in self._reference_rows():
            refs = row["refs"]
            if row["owner_id"] != owner or not any(rel in refs.get(k, []) for k in ("results", "references")):
                continue
            conversation = self.get_conversation(identity, row["conversation_id"])
            if not conversation:
                continue
            for number, turn in enumerate(conversation.get("turns") or [], 1):
                if not isinstance(turn, dict) or not turn.get("id"):
                    continue
                for field, kind in (("images", "result"), ("referenceImages", "reference")):
                    if turn.get("resultsDeleted" if kind == "result" else "promptDeleted"):
                        continue
                    for index, image in enumerate(turn.get(field) or []):
                        if not isinstance(image, dict) or image.get("removed") or rel_from_public_url(image.get("url")) != rel:
                            continue
                        prompt = "" if turn.get("promptDeleted") else str(turn.get("prompt") or "")
                        ref_images = (
                            []
                            if (kind == "result" and turn.get("resultsDeleted"))
                            else self._extract_turn_reference_images(turn, base_url=base_url)
                        )
                        sources.append({
                            "conversation_id": row["conversation_id"],
                            "title": row["title"],
                            "turn_id": turn["id"],
                            "turn_number": number,
                            "kind": kind,
                            "image_id": _clean(image.get("id")) if kind == "result" else str(index),
                            "prompt": prompt,
                            "reference_images": ref_images,
                            "model": _clean(turn.get("model") or conversation.get("model")),
                            "created_at": _clean(turn.get("createdAt")),
                        })
                        break
        return sorted(sources, key=lambda source: source["kind"] != "result")

    def get_conversation_owners(self, conversation_id: str) -> set[str]:
        """查询某个裸 conversation_id 对应的所有 owner_id，用于防止跨用户同 ID 破坏性误删。"""
        target = _clean(conversation_id)
        if not target:
            return set()
        if self._sqlite is not None:
            return {row["owner_id"] for row in self._sqlite.list_conversation_refs_rows(target)}
        with self._lock:
            return {
                _clean(item.get("owner_id"))
                for item in self._items.values()
                if _clean(item.get("id")) == target
            }

    def get_conversation_paths(self, conversation_id: str) -> list[str]:
        """取某个会话引用的结果图相对路径（精确到目录，避免同名文件误伤）。"""
        target = _clean(conversation_id)
        if not target:
            return []
        if self._sqlite is not None:
            paths: list[str] = []
            for row in self._sqlite.list_conversation_refs_rows(target):
                paths.extend(row["refs"].get("results") or [])
            return paths
        paths = []
        with self._lock:
            items = list(self._items.values())
        for item in items:
            if _clean(item.get("id")) != target:
                continue
            turns = item.get("turns") if isinstance(item.get("turns"), list) else []
            for turn in turns:
                if not isinstance(turn, dict):
                    continue
                images = turn.get("images") if isinstance(turn.get("images"), list) else []
                for image in images:
                    if not isinstance(image, dict) or image.get("removed"):
                        continue
                    rel = rel_from_public_url(image.get("url"))
                    if rel:
                        paths.append(rel)
        return paths

    def all_referenced_paths(self) -> set[str]:
        """所有未删除的结果图相对路径集合，用于识别「未关联」的磁盘文件。"""
        if self._sqlite is not None:
            referenced: set[str] = set()
            for row in self._sqlite.list_conversation_refs_rows():
                referenced.update(row["refs"].get("results") or [])
            return referenced
        referenced = set()
        with self._lock:
            items = list(self._items.values())
        for item in items:
            turns = item.get("turns") if isinstance(item.get("turns"), list) else []
            for turn in turns:
                if not isinstance(turn, dict):
                    continue
                images = turn.get("images") if isinstance(turn.get("images"), list) else []
                for image in images:
                    if not isinstance(image, dict) or image.get("removed"):
                        continue
                    rel = rel_from_public_url(image.get("url"))
                    if rel:
                        referenced.add(rel)
        return referenced

    def all_prompt_reference_paths(self) -> set[str]:
        """所有会话提示词里引用的参考图/遮罩图相对路径，按会话删除生成图时跳过保护。"""
        if self._sqlite is not None:
            referenced: set[str] = set()
            for row in self._sqlite.list_conversation_refs_rows():
                referenced.update(row["refs"].get("references") or [])
                referenced.update(row["refs"].get("masks") or [])
            return referenced
        referenced = set()
        with self._lock:
            items = list(self._items.values())
        for item in items:
            refs = compute_conversation_refs(item)
            referenced.update(refs["references"])
            referenced.update(refs["masks"])
        return referenced

    def cleanup_protected_paths(self) -> set[str]:
        """使用同一份引用快照保护参考图、遮罩和跨会话共用的结果图。"""
        return self._protected_paths(row["refs"] for row in self._reference_rows())

    @contextmanager
    def cleanup_guard(self) -> Iterator[set[str]]:
        """以与会话保存相同的锁保护最终检查及本批删除。"""
        if self._sqlite is not None:
            with self._sqlite.locked_conversation_refs() as refs:
                yield self._protected_paths(refs)
        else:
            with self._lock:
                yield self.cleanup_protected_paths()

    @staticmethod
    def _protected_paths(rows: Iterable[dict[str, Any]]) -> set[str]:
        protected: set[str] = set()
        seen: set[str] = set()
        for refs in rows:
            protected.update(refs.get("references") or [])
            protected.update(refs.get("masks") or [])
            results = set(refs.get("results") or [])
            protected.update(seen.intersection(results))
            seen.update(results)
        return protected

    def count_path_owners(self) -> dict[str, int]:
        """统计每个相对路径被多少个会话引用，按 (owner_id, conversation_id) 判定共用文件。"""
        owners: dict[str, set[tuple[str, str]]] = {}
        if self._sqlite is not None:
            for row in self._sqlite.list_conversation_refs_rows():
                conv_key = (row["owner_id"], row["conversation_id"])
                for rel in row["refs"].get("results") or []:
                    owners.setdefault(rel, set()).add(conv_key)
            return {rel: len(ids) for rel, ids in owners.items()}
        with self._lock:
            items = list(self._items.values())
        for item in items:
            conv_key = (_clean(item.get("owner_id")), _clean(item.get("id")))
            turns = item.get("turns") if isinstance(item.get("turns"), list) else []
            for turn in turns:
                if not isinstance(turn, dict):
                    continue
                images = turn.get("images") if isinstance(turn.get("images"), list) else []
                for image in images:
                    if not isinstance(image, dict) or image.get("removed"):
                        continue
                    rel = rel_from_public_url(image.get("url"))
                    if rel:
                        owners.setdefault(rel, set()).add(conv_key)
        return {rel: len(ids) for rel, ids in owners.items()}

    def mark_images_removed(self, rel_paths: list[str], conversation_id: str = "") -> int:
        """图片文件被删除后，把会话里引用它的结果图标记为已删除，避免留一个打不开的坏图。

        按相对路径精确匹配：同名文件在别的目录（文件还在）不会被误标。
        只改图片状态，不动轮次里的其他信息；传 conversation_id 时只处理该会话。
        """
        wanted = {_clean(item).replace("\\", "/").strip("/") for item in rel_paths if _clean(item)}
        if not wanted:
            return 0
        only_conversation = _clean(conversation_id)
        if self._sqlite is not None:
            return self._sqlite.mark_images_removed(wanted, only_conversation)
        marked = 0
        with self._lock:
            for key, item in list(self._items.items()):
                if only_conversation and _clean(item.get("id")) != only_conversation:
                    continue
                changed = False
                turns = item.get("turns") if isinstance(item.get("turns"), list) else []
                next_turns: list[Any] = []
                for turn in turns:
                    if not isinstance(turn, dict):
                        next_turns.append(turn)
                        continue
                    images = turn.get("images") if isinstance(turn.get("images"), list) else []
                    next_images: list[Any] = []
                    for image in images:
                        if not isinstance(image, dict):
                            next_images.append(image)
                            continue
                        rel = rel_from_public_url(image.get("url"))
                        if not rel or rel not in wanted or image.get("removed"):
                            next_images.append(image)
                            continue
                        next_images.append({
                            **image,
                            "status": "error",
                            "removed": True,
                            # 只标状态、保留 url：其他会话对同一文件的引用不受影响
                            "error": "图片已在图片管理中删除",
                        })
                        marked += 1
                        changed = True
                    next_turns.append({**turn, "images": next_images} if next_images != images else turn)
                if not changed:
                    continue
                updated = {**item, "turns": next_turns, "updatedAt": _now_iso()}
                self._items[key] = updated
                self._write_item_locked(key, updated)
        return marked

    def get_conversation(self, identity: dict[str, object], conversation_id: str) -> dict[str, Any] | None:
        owner = _owner_id(identity)
        conv_id = _clean(conversation_id)
        if self._sqlite is not None:
            item = self._sqlite.get_conversation(owner, conv_id)
            return self._public(item) if item is not None else None
        key = _conversation_key(owner, conv_id)
        with self._lock:
            item = self._items.get(key)
            if item is None:
                return None
            return self._public(item)

    def save_conversations(
        self, identity: dict[str, object], conversations: list[dict[str, Any]], *, create_only: bool = False,
    ) -> dict[str, Any]:
        owner = _owner_id(identity)
        if self._sqlite is not None:
            saved = self._sqlite.save_conversations(owner, conversations, create_only=create_only)
            return {"ok": True, "count": saved}
        saved = 0
        with self._lock:
            if create_only:
                # 写入前检查整批，避免后面的 ID 冲突导致前面的会话已落盘。
                seen = set()
                for raw in conversations:
                    if not isinstance(raw, dict) or not (cid := _clean(raw.get("id"))):
                        continue
                    key = _conversation_key(owner, cid)
                    if key in self._items or key in seen:
                        raise ConversationAlreadyExistsError("会话 ID 已存在")
                    seen.add(key)
            for raw in conversations:
                if not isinstance(raw, dict):
                    continue
                conversation_id = _clean(raw.get("id"))
                if not conversation_id:
                    continue
                key = _conversation_key(owner, conversation_id)
                incoming = {**raw, "id": conversation_id, "owner_id": owner}
                incoming["updatedAt"] = (
                    _clean(incoming.get("updatedAt"))
                    or _clean(incoming.get("createdAt"))
                    or _now_iso()
                )
                current = self._items.get(key)
                if current is not None and _timestamp(current.get("updatedAt")) > _timestamp(incoming.get("updatedAt")):
                    continue
                if current:
                    incoming.update(pinned=current.get("pinned", False), cover=current.get("cover", ""))
                self._items[key] = incoming
                self._write_item_locked(key, incoming)
                saved += 1
        return {"ok": True, "count": saved}

    def write_json_conversation(self, owner: str, conv: dict[str, Any], *, create: bool = False) -> None:
        key = _conversation_key(owner, conv["id"])
        with self._lock:
            if create and key in self._items:
                raise ConversationAlreadyExistsError("会话 ID 已存在")
            item = {**conv, "owner_id": owner}
            self._write_item_locked(key, item)
            self._items[key] = item

    def sync_terminal_tasks(self, tasks: list[dict[str, Any]]) -> None:
        with self._lock:
            for (owner, cid), slots in terminal_groups(tasks):
                conv = self._items.get(_conversation_key(owner, cid))
                if conv and apply_terminal_tasks(conv, slots, _now_iso()):
                    self._write_item_locked(_conversation_key(owner, cid), conv)

    def patch_conversation_turns(
        self,
        identity: dict[str, object],
        conversation_id: str,
        turns: list[dict[str, Any]],
        *,
        updated_at: str = "",
        delete_turn_ids: list[str] | None = None,
        model: str | None = None,
        allow_create_turns: bool = True,
    ) -> dict[str, Any]:
        owner = _owner_id(identity)
        conv_id = _clean(conversation_id)
        if not conv_id:
            return {"ok": False, "found": False}
        if self._sqlite is not None:
            found = self._sqlite.patch_conversation_turns(
                owner,
                conv_id,
                turns,
                updated_at=updated_at,
                delete_turn_ids=delete_turn_ids,
                model=model, allow_create_turns=allow_create_turns,
            )
            return {"ok": found, "found": found}
        key = _conversation_key(owner, conv_id)
        with self._lock:
            current = self._items.get(key)
            if current is None:
                return {"ok": False, "found": False}
            updated = patch_turns(current, turns, delete_turn_ids, allow_create_turns, model,
                                  _clean(updated_at) or _now_iso())
            self.write_json_conversation(owner, updated)
        return {"ok": True, "found": True}

    def update_conversation_card(
        self, identity: dict[str, object], conversation_id: str, *, pinned: bool | None = None, cover: str | None = None,
    ) -> dict[str, Any] | None:
        owner = _owner_id(identity)
        conv_id = _clean(conversation_id)
        changes = {k: v for k, v in (("pinned", pinned), ("cover", cover)) if v is not None}
        if not changes:
            raise ValueError("请选择要更新的卡片设置")
        if self._sqlite is not None:
            return self._sqlite.update_conversation_card(owner, conv_id, changes)
        key = _conversation_key(owner, conv_id)
        with self._lock:
            current = self._items.get(key)
            if current is None:
                return None
            summary = update_card(current, changes)
            updated = {**current, **changes}
            self._write_item_locked(key, updated)
            self._items[key] = updated
            return summary

    def inline_cover(self, identity: dict[str, object], conversation_id: str) -> bytes | None:
        """仅兼容早期把图片内嵌在会话中的记录。普通图片直接使用缩略图服务。"""
        owner = _owner_id(identity)
        if self._sqlite is not None:
            item = self._sqlite.get_conversation(owner, conversation_id)
        else:
            with self._lock:
                item = self._items.get(_conversation_key(owner, conversation_id))
        if not item:
            return None
        url = compute_conversation_summary(item)["coverUrl"]
        if not url.startswith("inline:"):
            return None
        for turn in card_turns(item):
            if not isinstance(turn, dict) or turn.get("resultsDeleted"):
                continue
            for key, image in conversation_images(turn):
                if url != f"inline:{key}":
                    continue
                data = image.get("url") or image.get("dataUrl") or image.get("b64_json")
                if not isinstance(data, str):
                    return None
                try:
                    raw = base64.b64decode(data.split(",", 1)[-1], validate=True)
                    with Image.open(io.BytesIO(raw)) as source:
                        source.thumbnail((160, 200), Image.Resampling.LANCZOS)
                        output = io.BytesIO()
                        ImageOps.exif_transpose(source).save(output, format="WEBP", quality=80)
                        return output.getvalue()
                except (ValueError, OSError, Image.DecompressionBombError):
                    return None
        return None

    def rename_conversation(self, identity: dict[str, object], conversation_id: str, title: str) -> dict[str, Any]:
        owner = _owner_id(identity)
        conv_id = _clean(conversation_id)
        if self._sqlite is not None:
            self._sqlite.rename_conversation(owner, conv_id, title)
            return {"ok": True}
        key = _conversation_key(owner, conv_id)
        with self._lock:
            current = self._items.get(key)
            if current is not None:
                current["title"] = _clean(title)
                current["updatedAt"] = _now_iso()
                self._write_item_locked(key, current)
        return {"ok": True}

    def _check_active_locked(self, owner: str, keys: list[str]) -> None:
        active = (task for task in self._tasks.values()
                  if task["owner_id"] == owner and task["status"] in ("queued", "running"))
        check_active_tasks((self._items[key] for key in keys if key in self._items), active)

    def delete_conversation(self, identity: dict[str, object], conversation_id: str) -> dict[str, Any]:
        owner = _owner_id(identity)
        conv_id = _clean(conversation_id)
        if self._sqlite is not None:
            self._sqlite.delete_conversation(owner, conv_id)
            return {"ok": True}
        key = _conversation_key(owner, conv_id)
        with self._lock:
            self._check_active_locked(owner, [key])
            if self._items.pop(key, None) is not None:
                self._delete_item_file_locked(key)
        return {"ok": True}

    def clear_conversations(self, identity: dict[str, object]) -> dict[str, Any]:
        owner = _owner_id(identity)
        if self._sqlite is not None:
            self._sqlite.clear_conversations(owner)
            return {"ok": True}
        with self._lock:
            owned_keys = [key for key, item in self._items.items() if item.get("owner_id") == owner]
            self._check_active_locked(owner, owned_keys)
            for key in owned_keys:
                self._items.pop(key, None)
                self._delete_item_file_locked(key)
        return {"ok": True}

    # ------------------------------------------------------------------
    # Cross-conversation failure aggregation, marks & safe cleanup
    # ------------------------------------------------------------------

    def _failure_marks_file(self) -> Path:
        return self.path.with_name("image_failure_marks.json")

    def _read_json_marks_file_locked(self, *, strict: bool = False) -> tuple[dict[str, dict[str, str]], bool]:
        path = self._failure_marks_file()
        if not path.is_file():
            return {}, False
        try:
            loaded = json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:
            if strict:
                raise ValueError("标记文件损坏，已拒绝覆盖写入") from exc
            return {}, True
        if not isinstance(loaded, dict):
            if strict:
                raise ValueError("标记文件格式异常，已拒绝覆盖写入")
            return {}, True
        result: dict[str, dict[str, str]] = {}
        corrupted = False
        for k, v in loaded.items():
            if not isinstance(v, dict):
                if strict:
                    raise ValueError("标记文件结构异常，已拒绝覆盖写入")
                corrupted = True
                continue
            cleaned_owner: dict[str, str] = {}
            for mk, mv in v.items():
                if not isinstance(mk, str) or not mk.strip() or not _valid_failure_mark(mv):
                    if strict:
                        raise ValueError("标记文件内容异常，已拒绝覆盖写入")
                    corrupted = True
                    continue
                cleaned_owner[mk] = mv
            result[str(k)] = cleaned_owner
        return result, corrupted

    def _load_failure_marks(self, owner: str) -> tuple[dict[str, str], bool]:
        if self._sqlite is not None:
            raw = self._sqlite.get_meta(f"failure_marks:{owner}")
            if raw is None:
                return {}, False
            if not str(raw).strip():
                return {}, True
            try:
                data = json.loads(raw)
            except Exception:
                return {}, True
            if not isinstance(data, dict):
                return {}, True
            cleaned: dict[str, str] = {}
            corrupted = False
            for k, v in data.items():
                if not isinstance(k, str) or not k.strip() or not _valid_failure_mark(v):
                    corrupted = True
                    continue
                cleaned[k] = v
            return cleaned, corrupted
        with self._lock:
            path = self._failure_marks_file()
            if not path.is_file():
                return {}, False
            try:
                loaded = json.loads(path.read_text(encoding="utf-8"))
            except Exception:
                return {}, True
            if not isinstance(loaded, dict):
                return {}, True
            if owner not in loaded:
                return {}, False
            raw_owner = loaded.get(owner)
            if not isinstance(raw_owner, dict):
                return {}, True
            cleaned = {}
            corrupted = False
            for mk, mv in raw_owner.items():
                if not isinstance(mk, str) or not mk.strip() or not _valid_failure_mark(mv):
                    corrupted = True
                    continue
                cleaned[mk] = mv
            return cleaned, corrupted

    def _iter_owner_conversations(self, owner: str) -> Iterator[dict[str, Any]]:
        if self._sqlite is not None:
            yield from self._sqlite.iter_owner_conversations(owner)
            return
        with self._lock:
            items = [dict(item) for item in self._items.values() if item.get("owner_id") == owner]
        items.sort(key=lambda item: _timestamp(item.get("updatedAt")), reverse=True)
        yield from items

    def iter_all_conversations(self, conversation_id: str = "") -> Iterator[tuple[str, dict[str, Any]]]:
        """遍历全部（或指定 ID 的）生图会话，供管理员图库规则分组匹配提示词。"""
        target_id = _clean(conversation_id)
        if self._sqlite is not None:
            yield from self._sqlite.iter_all_conversations(target_id)
            return
        with self._lock:
            items = [
                dict(item)
                for item in self._items.values()
                if not target_id or _clean(item.get("id")) == target_id
            ]
        items.sort(key=lambda item: _timestamp(item.get("updatedAt")), reverse=True)
        for item in items:
            yield _clean(item.get("owner_id")), item

    def list_prompt_failures(self, identity: dict[str, object]) -> dict[str, Any]:
        """跨会话按归一化提示词去重聚合失败任务，并统计每条提示词的总失败/总成功次数。"""
        owner = _owner_id(identity)
        marks, marks_corrupted = self._load_failure_marks(owner)

        groups: dict[str, dict[str, Any]] = {}
        has_active_tasks = False
        for conv in self._iter_owner_conversations(owner):
            conv_id = _clean(conv.get("id"))
            conv_title = _clean(conv.get("title")) or "未命名会话"
            for turn_number, turn in enumerate(conv.get("turns") or [], start=1):
                if not isinstance(turn, dict) or turn.get("resultsDeleted"):
                    continue
                images = [img for img in (turn.get("images") or []) if isinstance(img, dict)]
                if not has_active_tasks and any(not img.get("removed") and img.get("status") == "loading" for img in images):
                    has_active_tasks = True
                if turn.get("promptDeleted"):
                    continue
                raw_prompt = str(turn.get("prompt") or "").replace("\r\n", "\n").replace("\r", "\n").strip()
                norm_prompt = _normalize_prompt_key(raw_prompt)
                if not norm_prompt:
                    continue
                p_hash = _prompt_hash(norm_prompt)
                turn_id = _clean(turn.get("id"))
                turn_created = _clean(turn.get("createdAt")) or _clean(conv.get("updatedAt"))

                group = groups.get(p_hash)
                if group is None:
                    group = {
                        "prompt_hash": p_hash,
                        "prompt": raw_prompt,
                        "normalized_prompt": norm_prompt,
                        "fail_count": 0,
                        "success_count": 0,
                        "latest_at": "",
                        "latest_ts": -1.0,
                        "reasons": {},
                        "conversation_ids": set(),
                        "occurrences": [],
                    }
                    groups[p_hash] = group

                turn_has_error = False
                for image in images:
                    if image.get("removed"):
                        continue
                    status = image.get("status")
                    if status == "success":
                        group["success_count"] += 1
                    elif _is_active_error_image(image):
                        turn_has_error = True
                        reason = image_error_code(image.get("error"), image.get("errorCode"))
                        group["fail_count"] += 1
                        group["reasons"][reason] = int(group["reasons"].get(reason) or 0) + 1
                        group["conversation_ids"].add(conv_id)
                        group["occurrences"].append({
                            "conversation_id": conv_id,
                            "conversation_title": conv_title,
                            "turn_id": turn_id,
                            "turn_number": turn_number,
                            "image_id": _clean(image.get("id")),
                            "reason": reason,
                            "error": _clean(image.get("error")) or "生成失败",
                            "created_at": turn_created,
                        })

                # 仅由包含有效失败图片的轮次更新最近失败时间与代表提示词原文
                if turn_has_error:
                    turn_ts = _timestamp(turn_created)
                    if turn_ts >= group["latest_ts"]:
                        group["latest_ts"] = turn_ts
                        group["latest_at"] = turn_created
                        group["prompt"] = raw_prompt

        items: list[dict[str, Any]] = []
        total_failed_images = 0
        for group in groups.values():
            if group["fail_count"] <= 0:
                continue
            total_failed_images += group["fail_count"]
            p_hash = group["prompt_hash"]
            items.append({
                "prompt_hash": p_hash,
                "prompt": group["prompt"],
                "normalized_prompt": group["normalized_prompt"],
                "fail_count": group["fail_count"],
                "success_count": group["success_count"],
                "conversation_count": len(group["conversation_ids"]),
                "latest_at": group["latest_at"],
                "mark": marks.get(p_hash, ""),
                "reasons": group["reasons"],
                "occurrences": group["occurrences"],
            })

        items.sort(
            key=lambda item: (item["fail_count"], -item["success_count"], _timestamp(item["latest_at"])),
            reverse=True,
        )
        return {
            "items": items,
            "total_prompts": len(items),
            "total_failed_images": total_failed_images,
            "has_active_tasks": has_active_tasks,
            "marks_corrupted": marks_corrupted,
        }

    def set_failure_marks(
        self,
        identity: dict[str, object],
        prompt_hashes: list[str],
        mark: str,
    ) -> dict[str, Any]:
        normalized_mark = _clean(mark)
        if normalized_mark not in {"", "rewrite", "ignored"}:
            raise ValueError("不支持的标记状态")
        targets = [_clean(item) for item in prompt_hashes if _clean(item)]
        if not targets:
            return {"ok": True, "updated": 0}
        owner = _owner_id(identity)

        def _apply(current: dict[str, Any]) -> dict[str, str]:
            next_marks: dict[str, str] = {}
            for k, v in current.items():
                if not isinstance(k, str) or not k.strip() or not _valid_failure_mark(v):
                    raise ValueError("标记数据内容异常，已拒绝覆盖写入")
                next_marks[k] = v
            for p_hash in targets:
                if normalized_mark:
                    next_marks[p_hash] = normalized_mark
                else:
                    next_marks.pop(p_hash, None)
            return next_marks

        if self._sqlite is not None:
            self._sqlite.update_meta_dict(f"failure_marks:{owner}", _apply)
            return {"ok": True, "updated": len(targets)}

        with self._lock:
            all_marks, _ = self._read_json_marks_file_locked(strict=True)
            all_marks[owner] = _apply(all_marks.get(owner) or {})
            path = self._failure_marks_file()
            tmp = path.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(all_marks, ensure_ascii=False, indent=2), encoding="utf-8")
            tmp.replace(path)
        return {"ok": True, "updated": len(targets)}

    def cleanup_prompt_failures(
        self,
        identity: dict[str, object],
        prompt_hashes: list[str],
        *,
        targets: list[dict[str, Any]] | None = None,
        reasons: list[str] | None = None,
        min_fail_count: int = 1,
        only_never_succeeded: bool = False,
    ) -> dict[str, Any]:
        """跨会话安全清理指定提示词的失败占位记录。

        安全保障：
        - 任意会话存在进行中（loading）任务时拒绝清理，避免并发写回覆盖新状态；
        - SQLite 在单个 BEGIN IMMEDIATE 事务内原子读取、复核与提交；JSON 在同一 `_lock` 内逐会话落盘，中途写入异常时返回 `partial=True` 与实际已清理范围；
        - 若传入 targets，则仅清理用户二次确认过的具体 (conversation_id, turn_id, image_id) 交集；
        - 绝不删除任何成功图片，保留原会话 updatedAt 排序。
        """
        target_hashes = {_clean(item) for item in prompt_hashes if _clean(item)}
        if not target_hashes:
            return {
                "ok": True,
                "removed_images": 0,
                "deleted_turns": 0,
                "affected_conversations": 0,
                "affected_conversation_ids": [],
            }
        raw_reasons = list(reasons or [])
        reason_set = {_clean(r) for r in raw_reasons if _clean(r)}
        if raw_reasons and not reason_set:
            raise ValueError("失败原因筛选参数不能为空白")
        target_keys: set[tuple[str, str, str]] | None = None
        if targets is not None:
            target_keys = {
                (_clean(t.get("conversation_id")), _clean(t.get("turn_id")), _clean(t.get("image_id")))
                for t in targets
                if isinstance(t, dict) and _clean(t.get("conversation_id")) and _clean(t.get("turn_id")) and _clean(t.get("image_id"))
            }
            if not target_keys:
                return {
                    "ok": True,
                    "removed_images": 0,
                    "deleted_turns": 0,
                    "affected_conversations": 0,
                    "affected_conversation_ids": [],
                }
        threshold = max(1, int(min_fail_count or 1))
        owner = _owner_id(identity)

        def _plan_cleanup(conversations: list[dict[str, Any]]) -> dict[str, Any]:
            if _has_active_loading_images(conversations):
                raise ActiveImageTasksConflictError("当前有正在进行的生图任务，请等待任务完成后再清理失败记录")

            # 第一遍复核实时失败次数与现存成功次数
            matched_fail_counts: dict[str, int] = {}
            success_counts: dict[str, int] = {}
            for conv in conversations:
                conv_id = _clean(conv.get("id"))
                for turn in conv.get("turns") or []:
                    if not isinstance(turn, dict) or turn.get("promptDeleted") or turn.get("resultsDeleted"):
                        continue
                    turn_id = _clean(turn.get("id"))
                    norm = _normalize_prompt_key(turn.get("prompt"))
                    if not norm:
                        continue
                    p_hash = _prompt_hash(norm)
                    if p_hash not in target_hashes:
                        continue
                    for image in turn.get("images") or []:
                        if not isinstance(image, dict) or image.get("removed"):
                            continue
                        if image.get("status") == "success":
                            success_counts[p_hash] = success_counts.get(p_hash, 0) + 1
                        elif _is_active_error_image(image):
                            reason = image_error_code(image.get("error"), image.get("errorCode"))
                            if reason_set and reason not in reason_set:
                                continue
                            if target_keys is not None and (conv_id, turn_id, _clean(image.get("id"))) not in target_keys:
                                continue
                            matched_fail_counts[p_hash] = matched_fail_counts.get(p_hash, 0) + 1

            eligible_hashes = {
                p_hash
                for p_hash in target_hashes
                if matched_fail_counts.get(p_hash, 0) >= threshold
                and (not only_never_succeeded or success_counts.get(p_hash, 0) == 0)
            }
            if not eligible_hashes:
                return {
                    "updated_conversations": [],
                    "per_conversation_counts": {},
                    "summary": {
                        "ok": True,
                        "removed_images": 0,
                        "deleted_turns": 0,
                        "affected_conversations": 0,
                        "affected_conversation_ids": [],
                    },
                }

            updated_conversations: list[dict[str, Any]] = []
            per_conversation_counts: dict[str, tuple[int, int]] = {}
            removed_images_total = 0
            deleted_turns_total = 0
            affected_conversation_ids: list[str] = []

            for conv in conversations:
                conv_id = _clean(conv.get("id"))
                if not conv_id:
                    continue
                existing_turns = conv.get("turns") if isinstance(conv.get("turns"), list) else []
                next_turns: list[Any] = []
                conv_changed = False
                conv_removed_images = 0
                conv_deleted_turns = 0

                for turn in existing_turns:
                    if not isinstance(turn, dict) or turn.get("promptDeleted") or turn.get("resultsDeleted"):
                        next_turns.append(turn)
                        continue
                    turn_id = _clean(turn.get("id"))
                    norm = _normalize_prompt_key(turn.get("prompt"))
                    if not turn_id or not norm or _prompt_hash(norm) not in eligible_hashes:
                        next_turns.append(turn)
                        continue
                    raw_images = [img for img in (turn.get("images") or []) if isinstance(img, dict)]
                    kept_images: list[dict[str, Any]] = []
                    removed_in_turn = 0
                    for image in raw_images:
                        if _is_active_error_image(image):
                            reason = image_error_code(image.get("error"), image.get("errorCode"))
                            in_reason = not reason_set or reason in reason_set
                            in_target = target_keys is None or (conv_id, turn_id, _clean(image.get("id"))) in target_keys
                            if in_reason and in_target:
                                removed_in_turn += 1
                                continue
                        kept_images.append(image)

                    if removed_in_turn == 0:
                        next_turns.append(turn)
                        continue
                    conv_changed = True
                    conv_removed_images += removed_in_turn
                    has_live_remaining = any(_is_live_image(img) for img in kept_images)
                    if not has_live_remaining:
                        conv_deleted_turns += 1
                        continue
                    next_status = _derive_turn_status(kept_images)
                    next_turn = {
                        **turn,
                        "images": kept_images,
                        "status": next_status,
                    }
                    if next_status == "error":
                        recomputed_err = _first_active_error_message(kept_images)
                        if recomputed_err:
                            next_turn["error"] = recomputed_err
                        else:
                            next_turn.pop("error", None)
                    else:
                        next_turn.pop("error", None)
                    next_turns.append(next_turn)

                if not conv_changed:
                    continue
                updated_conversations.append({
                    **conv,
                    "turns": next_turns,
                    "updatedAt": _clean(conv.get("updatedAt")) or _now_iso(),
                })
                per_conversation_counts[conv_id] = (conv_removed_images, conv_deleted_turns)
                removed_images_total += conv_removed_images
                deleted_turns_total += conv_deleted_turns
                affected_conversation_ids.append(conv_id)

            return {
                "updated_conversations": updated_conversations,
                "per_conversation_counts": per_conversation_counts,
                "summary": {
                    "ok": True,
                    "removed_images": removed_images_total,
                    "deleted_turns": deleted_turns_total,
                    "affected_conversations": len(affected_conversation_ids),
                    "affected_conversation_ids": affected_conversation_ids,
                },
            }

        if self._sqlite is not None:
            return self._sqlite.cleanup_owner_conversations(owner, _plan_cleanup)

        with self._lock:
            owned_convs = [dict(item) for item in self._items.values() if item.get("owner_id") == owner]
            plan = _plan_cleanup(owned_convs)
            persisted_ids: list[str] = []
            persisted_images = 0
            persisted_turns = 0
            counts_by_conv = plan.get("per_conversation_counts") or {}
            for updated in plan["updated_conversations"]:
                conv_id = _clean(updated.get("id"))
                key = _conversation_key(owner, conv_id)
                updated_with_owner = {**updated, "owner_id": owner}
                try:
                    self._write_item_locked(key, updated_with_owner)
                except Exception:
                    if persisted_ids:
                        return {
                            "ok": False,
                            "partial": True,
                            "removed_images": persisted_images,
                            "deleted_turns": persisted_turns,
                            "affected_conversations": len(persisted_ids),
                            "affected_conversation_ids": persisted_ids,
                        }
                    raise
                self._items[key] = updated_with_owner
                conv_imgs, conv_turns = counts_by_conv.get(conv_id, (0, 0))
                persisted_ids.append(conv_id)
                persisted_images += conv_imgs
                persisted_turns += conv_turns
            return plan["summary"]

    @staticmethod
    def _decorate_public_media(media: Any, *, include_error_code: bool = False) -> Any:
        if not isinstance(media, dict):
            return media
        updates: dict[str, Any] = {}
        if include_error_code and media.get("status") == "error":
            updates["errorCode"] = image_error_code(media.get("error"), media.get("errorCode"))
        if not media.get("removed") and media.get("url"):
            thumb = thumbnail_path(media.get("url"))
            if thumb:
                updates["thumbnailUrl"] = thumb
        return {**media, **updates} if updates else media

    @classmethod
    def _public(cls, item: dict[str, Any]) -> dict[str, Any]:
        result = {key: value for key, value in item.items() if key != "owner_id"}
        # 兼容没有分类或旧版未识别的错误，并按当前存储配置实时补全缩略图路径，仅读取时派生不改写存储。
        if isinstance(item.get("turns"), list):
            turns = []
            for turn in item["turns"]:
                if isinstance(turn, dict):
                    next_turn = dict(turn)
                    if isinstance(turn.get("images"), list):
                        next_turn["images"] = [
                            cls._decorate_public_media(image, include_error_code=True)
                            for image in turn["images"]
                        ]
                    if isinstance(turn.get("referenceImages"), list):
                        next_turn["referenceImages"] = [
                            cls._decorate_public_media(ref) for ref in turn["referenceImages"]
                        ]
                    turns.append(next_turn)
                else:
                    turns.append(turn)
            result["turns"] = turns
        else:
            if isinstance(item.get("images"), list):
                result["images"] = [
                    cls._decorate_public_media(image, include_error_code=True)
                    for image in item["images"]
                ]
            if isinstance(item.get("referenceImages"), list):
                result["referenceImages"] = [
                    cls._decorate_public_media(ref) for ref in item["referenceImages"]
                ]
        return result

    def _load_locked(self) -> dict[str, dict[str, Any]]:
        items = self._migrate_legacy_locked()
        directory = self.directory
        if directory.is_dir():
            for file in directory.glob("*.json"):
                item = self._read_item_file(file)
                if item is not None:
                    items[_conversation_key(item["owner_id"], item["id"])] = item
        return items

    def _migrate_legacy_locked(self) -> dict[str, dict[str, Any]]:
        """把历史单文件拆成每会话一个文件；拆完把原文件改名留存，便于回退。"""
        if not self.path.exists():
            return {}
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except Exception:
            return {}
        raw_items = raw.get("conversations") if isinstance(raw, dict) else raw
        if not isinstance(raw_items, list):
            return {}
        items: dict[str, dict[str, Any]] = {}
        for item in raw_items:
            if not isinstance(item, dict):
                continue
            conversation_id = _clean(item.get("id"))
            owner = _clean(item.get("owner_id"))
            if not conversation_id or not owner:
                continue
            normalized = {**item, "id": conversation_id, "owner_id": owner}
            key = _conversation_key(owner, conversation_id)
            items[key] = normalized
            self._write_item_locked(key, normalized)
        try:
            self.path.replace(self.path.with_suffix(self.path.suffix + ".migrated"))
        except OSError:
            pass
        return items

    @staticmethod
    def _read_item_file(file: Path) -> dict[str, Any] | None:
        try:
            raw = json.loads(file.read_text(encoding="utf-8"))
        except Exception:
            return None
        if not isinstance(raw, dict):
            return None
        conversation_id = _clean(raw.get("id"))
        owner = _clean(raw.get("owner_id"))
        if not conversation_id or not owner:
            return None
        return {**raw, "id": conversation_id, "owner_id": owner}

    def _item_file(self, key: str) -> Path:
        return self.directory / f"{hashlib.sha1(key.encode('utf-8')).hexdigest()}.json"

    def _write_item_locked(self, key: str, item: dict[str, Any]) -> None:
        directory = self.directory
        directory.mkdir(parents=True, exist_ok=True)
        target = self._item_file(key)
        tmp_path = target.with_suffix(target.suffix + ".tmp")
        tmp_path.write_text(
            json.dumps(item, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        tmp_path.replace(target)

    def _delete_item_file_locked(self, key: str) -> None:
        try:
            self._item_file(key).unlink()
        except OSError:
            pass


def _create_default_conversation_service() -> ImageConversationService:
    sqlite_store: ImageSQLiteStore | None = None
    if is_sqlite_image_store():
        sqlite_store = get_image_sqlite_store()
        sqlite_store.ensure_migrated_from_json(DATA_DIR)
    return ImageConversationService(DATA_DIR / "image_conversations.json", sqlite_store=sqlite_store)


image_conversation_service = _create_default_conversation_service()
