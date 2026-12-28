from __future__ import annotations

import json
import threading
from pathlib import Path
from urllib.parse import urlsplit

from services.config import DATA_DIR, config, validate_tag_name, validate_tag_rule_pattern
from services.image_sqlite_store import card_turns, get_image_sqlite_store, is_sqlite_image_store
from utils.log import logger

TAGS_FILE = DATA_DIR / "image_tags.json"
FAVORITE_TAG = "收藏"
RESERVED_SYSTEM_TAGS = frozenset({FAVORITE_TAG, "参考图", "生成图"})
_TAGS_LOCK = threading.RLock()
_SQLITE_MIGRATED = False


class ConversationOwnerConflict(ValueError):
    """指定的会话 ID 属于多个用户，无法唯一定位。"""


def _sqlite_store():
    global _SQLITE_MIGRATED
    if not is_sqlite_image_store():
        return None
    store = get_image_sqlite_store()
    if not _SQLITE_MIGRATED:
        with _TAGS_LOCK:
            if not _SQLITE_MIGRATED:
                store.ensure_migrated_from_json(DATA_DIR)
                _SQLITE_MIGRATED = True
    return store


def _ensure_file() -> None:
    TAGS_FILE.parent.mkdir(parents=True, exist_ok=True)
    if not TAGS_FILE.exists():
        TAGS_FILE.write_text("{}", encoding="utf-8")


def load_tags() -> dict[str, list[str]]:
    store = _sqlite_store()
    if store is not None:
        return store.load_all_tags()
    with _TAGS_LOCK:
        _ensure_file()
        try:
            data = json.loads(TAGS_FILE.read_text(encoding="utf-8"))
        except Exception:
            return {}
        return data if isinstance(data, dict) else {}


def save_tags(data: dict[str, list[str]]) -> None:
    store = _sqlite_store()
    if store is not None:
        store.replace_all_tags(data)
        return
    with _TAGS_LOCK:
        _ensure_file()
        tmp_path = TAGS_FILE.with_suffix(TAGS_FILE.suffix + ".tmp")
        tmp_path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        tmp_path.replace(TAGS_FILE)


def get_tags(image_rel: str) -> list[str]:
    store = _sqlite_store()
    if store is not None:
        return store.get_tags(image_rel)
    return load_tags().get(image_rel, [])


def set_tags(image_rel: str, tags: list[str]) -> list[str]:
    cleaned = list(dict.fromkeys(t.strip() for t in tags if t.strip()))
    for tag in cleaned:
        validate_tag_name(tag)
    store = _sqlite_store()
    if store is not None:
        return store.set_tags(image_rel, cleaned)
    with _TAGS_LOCK:
        data = load_tags()
        if cleaned:
            data[image_rel] = cleaned
        else:
            data.pop(image_rel, None)
        save_tags(data)
        return cleaned


def toggle_tag(image_rel: str, tag: str, enabled: bool) -> list[str]:
    """原子切换单个标签（如收藏），避免与标签编辑并发互相覆盖。"""
    store = _sqlite_store()
    if store is not None:
        return store.toggle_tag_atomic(image_rel, tag, enabled)
    with _TAGS_LOCK:
        data = load_tags()
        current = data.get(image_rel, [])
        tags = [t for t in current if t != tag]
        if enabled:
            tags.append(tag)
        cleaned = list(dict.fromkeys(t.strip() for t in tags if t.strip()))
        if cleaned:
            data[image_rel] = cleaned
        else:
            data.pop(image_rel, None)
        save_tags(data)
        return cleaned


def add_tags_many(paths: set[str], tags: list[str]) -> int:
    """给多张图片批量追加一个或多个标签，保留原标签并去重，返回实际新增打标的图片数。"""
    cleaned_tags = list(dict.fromkeys(str(t).strip() for t in tags if str(t).strip()))
    cleaned_paths = {str(p).strip().replace("\\", "/").lstrip("/") for p in paths if str(p).strip()}
    if not cleaned_tags or not cleaned_paths:
        return 0
    store = _sqlite_store()
    if store is not None:
        return store.add_tags_many(cleaned_paths, cleaned_tags)
    with _TAGS_LOCK:
        data = load_tags()
        updated = 0
        for rel in cleaned_paths:
            current = list(dict.fromkeys(str(t).strip() for t in data.get(rel, []) if str(t).strip()))
            merged = list(dict.fromkeys([*current, *cleaned_tags]))
            if len(merged) == len(current):
                continue
            data[rel] = merged
            updated += 1
        if updated > 0:
            save_tags(data)
        return updated


def add_tag_many(paths: set[str], tag: str) -> int:
    return add_tags_many(paths, [tag])


def remove_tags(image_rel: str) -> None:
    remove_tags_many({image_rel})


def remove_tags_many(paths: set[str]) -> None:
    if not paths:
        return
    store = _sqlite_store()
    if store is not None:
        store.remove_tags_many(paths)
        return
    with _TAGS_LOCK:
        data = load_tags()
        if paths.intersection(data):
            for rel in paths:
                data.pop(rel, None)
            save_tags(data)


def delete_tag(tag: str) -> int:
    """从所有图片中删除指定标签，返回受影响的图片数。"""
    cleaned = str(tag or "").strip()
    if not cleaned:
        raise ValueError("标签名不能为空")
    if cleaned == FAVORITE_TAG:
        raise ValueError("内置「收藏」分类不支持删除")
    store = _sqlite_store()
    if store is not None:
        return store.delete_tag(cleaned)
    with _TAGS_LOCK:
        data = load_tags()
        count = 0
        for rel in list(data):
            tags = [str(t).strip() for t in data[rel] if str(t).strip()]
            if cleaned in tags:
                next_tags = list(dict.fromkeys(t for t in tags if t != cleaned))
                if next_tags:
                    data[rel] = next_tags
                else:
                    del data[rel]
                count += 1
        if count > 0:
            save_tags(data)
        return count


def rename_tag(old_tag: str, new_tag: str) -> dict[str, int]:
    """重命名自定义标签（目标已存在时自动合并去重），并同步更新匹配的自动规则。"""
    old_name = str(old_tag or "").strip()
    new_name = str(new_tag or "").strip()
    if not old_name:
        raise ValueError("原标签名不能为空")
    if old_name == FAVORITE_TAG:
        raise ValueError("内置「收藏」分类不支持重命名")
    validate_tag_name(new_name)
    if new_name in RESERVED_SYSTEM_TAGS:
        raise ValueError(f"不能重命名为系统保留分类「{new_name}」")
    if old_name == new_name:
        raise ValueError("新标签名与原标签名相同")

    store = _sqlite_store()
    if store is not None:
        updated_images = store.rename_tag(old_name, new_name)
    else:
        with _TAGS_LOCK:
            data = load_tags()
            updated_images = 0
            for rel in list(data):
                tags = [str(t).strip() for t in data[rel] if str(t).strip()]
                if old_name not in tags:
                    continue
                data[rel] = list(dict.fromkeys(new_name if t == old_name else t for t in tags))
                updated_images += 1
            if updated_images > 0:
                save_tags(data)

    updated_rules = config.rename_image_tag_in_rules(old_name, new_name)
    return {"updated_images": updated_images, "updated_rules": updated_rules}


def get_all_tag_counts() -> list[dict[str, object]]:
    store = _sqlite_store()
    if store is not None:
        return store.get_all_tag_counts()
    data = load_tags()
    counts: dict[str, int] = {}
    for tags in data.values():
        if not isinstance(tags, list):
            continue
        unique_tags = {str(t).strip() for t in tags if str(t).strip()}
        for name in unique_tags:
            counts[name] = counts.get(name, 0) + 1
    ordered = sorted(
        counts.items(),
        key=lambda item: (0 if item[0] == FAVORITE_TAG else 1, -item[1], item[0].casefold(), item[0]),
    )
    return [{"tag": name, "count": count} for name, count in ordered]


def get_all_tags() -> list[str]:
    return [str(item["tag"]) for item in get_all_tag_counts()]


def get_tags_many(rels: list[str]) -> dict[str, list[str]]:
    """批量读取多张图片的标签，只返回有标签的条目。"""
    store = _sqlite_store()
    if store is not None:
        return store.get_tags_many(rels)
    data = load_tags()
    return {rel: data[rel] for rel in rels if rel in data}


def rel_from_public_url(value: str) -> str:
    """把图片 URL 还原成图片存储里的相对路径（兼容 WebDAV 公网地址与同源地址）。"""
    text = str(value or "").strip()
    if not text:
        return ""
    text = text.split("?", 1)[0].split("#", 1)[0]
    path = urlsplit(text).path
    if not path:
        return ""
    public_base = str(config.get_image_storage_settings().get("public_base_url") or "").rstrip("/")
    if public_base and text.startswith(public_base + "/"):
        return text[len(public_base) + 1:].lstrip("/")
    if public_base:
        base_path = urlsplit(public_base).path.rstrip("/")
        if base_path and path.startswith(base_path + "/"):
            return path[len(base_path) + 1:].lstrip("/")
    marker = "/images/"
    index = path.find(marker)
    if index >= 0:
        return path[index + len(marker):].lstrip("/")
    if path.startswith("images/"):
        return path[len("images/"):]
    return ""


def apply_auto_tag_rules_for_prompt(prompt: str, rels: list[str]) -> list[str]:
    """新图生成落盘后自动按启用的正则规则打标（区分大小写），异常兜底不影响出图。"""
    text = str(prompt or "")
    cleaned_rels = {str(r).strip().replace("\\", "/").lstrip("/") for r in rels if str(r).strip()}
    if not text or not cleaned_rels:
        return []
    try:
        rules = config.get_image_tag_rules()
        matched_tags: list[str] = []
        for rule in rules:
            if not rule.get("enabled", True):
                continue
            tag = str(rule.get("tag") or "").strip()
            pattern = str(rule.get("pattern") or "").strip()
            if not tag or not pattern:
                continue
            try:
                if validate_tag_rule_pattern(pattern).search(text):
                    matched_tags.append(tag)
            except ValueError:
                continue
        matched_tags = list(dict.fromkeys(matched_tags))
        if matched_tags:
            add_tags_many(cleaned_rels, matched_tags)
        return matched_tags
    except Exception as exc:
        logger.warning(f"自动规则打标失败（已忽略，不影响生图结果）: {exc}")
        return []


def _scan_history_by_pattern(pattern: str, conversation_id: str = "", tag: str = "") -> tuple[dict[str, object], set[str]]:
    from services.image_conversation_service import image_conversation_service
    from services.image_storage_service import image_storage_service

    regex = validate_tag_rule_pattern(pattern)
    target_tag = str(tag or "").strip()
    if target_tag:
        validate_tag_name(target_tag)
    target_conv = str(conversation_id or "").strip()
    if target_conv and len(image_conversation_service.get_conversation_owners(target_conv)) > 1:
        raise ConversationOwnerConflict(f"存在多个用户共用会话 ID（{target_conv}），无法限定到单个会话")
    existing_rels = {
        str(item.get("path") or "").replace("\\", "/").strip("/")
        for item in image_storage_service.list_items_fast("")
        if str(item.get("path") or "").strip()
    }
    matched_paths: set[str] = set()
    matched_conversations: set[tuple[str, str]] = set()
    exists_cache: dict[str, bool] = {}
    matched_turns = 0
    samples: list[dict[str, object]] = []

    for owner_id, conv in image_conversation_service.iter_all_conversations(target_conv):
        conv_id = str(conv.get("id") or "").strip()
        conv_title = str(conv.get("title") or "").strip() or "未命名会话"
        for turn in card_turns(conv):
            if not isinstance(turn, dict) or turn.get("resultsDeleted"):
                continue
            prompt_text = str(turn.get("prompt") or "")
            if not prompt_text.strip() or not regex.search(prompt_text):
                continue
            images = turn.get("images") if isinstance(turn.get("images"), list) else []
            turn_rels: list[str] = []
            for image in images:
                if not isinstance(image, dict) or image.get("removed"):
                    continue
                if image.get("status") not in (None, "success"):
                    continue
                rel = rel_from_public_url(str(image.get("url") or ""))
                if not rel or rel not in existing_rels:
                    continue
                if rel not in exists_cache:
                    exists_cache[rel] = image_storage_service.exists(rel)
                if not exists_cache[rel]:
                    continue
                turn_rels.append(rel)
            if not turn_rels:
                continue
            matched_turns += 1
            if conv_id:
                matched_conversations.add((owner_id, conv_id))
            matched_paths.update(turn_rels)
            if len(samples) < 5:
                compact_prompt = " ".join(prompt_text.split())
                if len(compact_prompt) > 120:
                    compact_prompt = compact_prompt[:120] + "…"
                samples.append({
                    "conversation_id": conv_id,
                    "conversation_title": conv_title,
                    "prompt_preview": compact_prompt,
                    "image_count": len(dict.fromkeys(turn_rels)),
                })

    if target_tag and matched_paths:
        existing_tags = get_tags_many(list(matched_paths))
        new_images = sum(1 for rel in matched_paths if target_tag not in existing_tags.get(rel, []))
    else:
        new_images = len(matched_paths)

    summary = {
        "matched_images": len(matched_paths),
        "new_images": new_images,
        "matched_turns": matched_turns,
        "matched_conversations": len(matched_conversations),
        "samples": samples,
    }
    return summary, matched_paths


def preview_tag_rule(pattern: str, tag: str = "", conversation_id: str = "") -> dict[str, object]:
    summary, _ = _scan_history_by_pattern(pattern, conversation_id=conversation_id, tag=tag)
    return summary


def apply_tag_rule(pattern: str, tag: str, conversation_id: str = "") -> dict[str, object]:
    cleaned_tag = str(tag or "").strip()
    validate_tag_name(cleaned_tag)
    summary, matched_paths = _scan_history_by_pattern(pattern, conversation_id=conversation_id, tag=cleaned_tag)
    tagged_images = add_tag_many(matched_paths, cleaned_tag) if matched_paths else 0
    return {
        "ok": True,
        "tag": cleaned_tag,
        "matched_images": summary["matched_images"],
        "tagged_images": tagged_images,
        "matched_turns": summary["matched_turns"],
        "matched_conversations": summary["matched_conversations"],
    }
