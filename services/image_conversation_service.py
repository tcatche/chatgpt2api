from __future__ import annotations

import base64
import hashlib
import io
import json
import threading
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from PIL import Image, ImageOps

from services.config import DATA_DIR
from services.image_errors import image_error_code
from services.image_sqlite_store import (
    ImageSQLiteStore, card_turns, compute_conversation_refs, compute_conversation_summary, conversation_images,
    get_image_sqlite_store, is_sqlite_image_store, update_card,
)
from services.image_tags_service import rel_from_public_url


def _clean(value: object, default: str = "") -> str:
    text = str(value if value is not None else default).strip()
    return text


def _owner_id(identity: dict[str, object]) -> str:
    return _clean(identity.get("id")) or "anonymous"


def _conversation_key(owner_id: str, conversation_id: str) -> str:
    return f"{owner_id}:{conversation_id}"


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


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

    def image_sources(self, identity: dict[str, object], rel: str) -> list[dict[str, Any]]:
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
                        sources.append({
                            "conversation_id": row["conversation_id"],
                            "title": row["title"],
                            "turn_id": turn["id"],
                            "turn_number": number,
                            "kind": kind,
                            "image_id": _clean(image.get("id")) if kind == "result" else str(index),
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
            turns = item.get("turns") if isinstance(item.get("turns"), list) else []
            for turn in turns:
                if not isinstance(turn, dict):
                    continue
                for field in ("referenceImages", "maskImages"):
                    refs = turn.get(field) if isinstance(turn.get(field), list) else []
                    for image in refs:
                        if not isinstance(image, dict):
                            continue
                        rel = rel_from_public_url(image.get("url"))
                        if rel:
                            referenced.add(rel)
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

    def save_conversations(self, identity: dict[str, object], conversations: list[dict[str, Any]]) -> dict[str, Any]:
        owner = _owner_id(identity)
        if self._sqlite is not None:
            saved = self._sqlite.save_conversations(owner, conversations)
            return {"ok": True, "count": saved}
        saved = 0
        with self._lock:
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

    def patch_conversation_turns(
        self,
        identity: dict[str, object],
        conversation_id: str,
        turns: list[dict[str, Any]],
        *,
        updated_at: str = "",
        delete_turn_ids: list[str] | None = None,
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
            )
            return {"ok": found, "found": found}
        key = _conversation_key(owner, conv_id)
        delete_set = {_clean(tid) for tid in (delete_turn_ids or []) if _clean(tid)}
        incoming_by_id: dict[str, dict[str, Any]] = {}
        incoming_order: list[str] = []
        for raw_turn in turns:
            if not isinstance(raw_turn, dict):
                continue
            tid = _clean(raw_turn.get("id"))
            if not tid:
                continue
            if tid not in incoming_by_id:
                incoming_order.append(tid)
            incoming_by_id[tid] = raw_turn
        with self._lock:
            current = self._items.get(key)
            if current is None:
                return {"ok": False, "found": False}
            existing_turns = current.get("turns") if isinstance(current.get("turns"), list) else []
            seen_ids: set[str] = set()
            next_turns: list[Any] = []
            for turn in existing_turns:
                if not isinstance(turn, dict):
                    next_turns.append(turn)
                    continue
                tid = _clean(turn.get("id"))
                if tid in delete_set:
                    continue
                if tid in incoming_by_id:
                    next_turns.append(incoming_by_id[tid])
                    seen_ids.add(tid)
                else:
                    next_turns.append(turn)
            for tid in incoming_order:
                if tid not in seen_ids and tid not in delete_set:
                    next_turns.append(incoming_by_id[tid])
            updated = {
                **current,
                "turns": next_turns,
                "updatedAt": _clean(updated_at) or _now_iso(),
            }
            self._items[key] = updated
            self._write_item_locked(key, updated)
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

    def delete_conversation(self, identity: dict[str, object], conversation_id: str) -> dict[str, Any]:
        owner = _owner_id(identity)
        conv_id = _clean(conversation_id)
        if self._sqlite is not None:
            self._sqlite.delete_conversation(owner, conv_id)
            return {"ok": True}
        key = _conversation_key(owner, conv_id)
        with self._lock:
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
            for key in owned_keys:
                self._items.pop(key, None)
                self._delete_item_file_locked(key)
        return {"ok": True}

    @staticmethod
    def _public(item: dict[str, Any]) -> dict[str, Any]:
        result = {key: value for key, value in item.items() if key != "owner_id"}
        # 兼容没有分类或旧版未识别的错误，仅读取时补全，不改写存储。
        if isinstance(item.get("turns"), list):
            turns = []
            for turn in item["turns"]:
                if isinstance(turn, dict) and isinstance(turn.get("images"), list):
                    images = [
                        {**image, "errorCode": image_error_code(image.get("error"), image.get("errorCode"))}
                        if isinstance(image, dict) and image.get("status") == "error"
                        else image
                        for image in turn["images"]
                    ]
                    turn = {**turn, "images": images}
                turns.append(turn)
            result["turns"] = turns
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
