"""SQLite 和 JSON 共用的会话轮次合并规则。"""

from collections import defaultdict
from collections.abc import Iterable
from typing import Any

from services.image_errors import image_error_code

Record = dict[str, Any]


class ActiveImageTasksConflictError(RuntimeError):
    """会话仍有关联的活动任务。"""


class ConversationAlreadyExistsError(ValueError):
    """同一用户下的会话 ID 已存在。"""


def card_turns(item: Record) -> list[Record]:
    if isinstance(item.get("turns"), list):
        return item["turns"]
    return [item] if any(key in item for key in ("images", "sourceImage", "referenceImages")) else []


def reference_images(turn: Record):
    refs = turn.get("referenceImages")
    for image in [*(refs if isinstance(refs, list) else []), turn.get("sourceImage")]:
        if isinstance(image, dict) and not image.get("removed"):
            yield image


def check_active_tasks(conversations: Iterable[Record], active: Iterable[Record]) -> None:
    task_ids, conversation_ids = set(), set()
    for task in active:
        task_ids.add(task["id"])
        if cid := task.get("local_conversation_id"):
            conversation_ids.add(cid)
    for conv in conversations:
        if conv["id"] in conversation_ids or any(
            image.get("taskId") in task_ids or (
                not image.get("taskId") and image.get("status") == "loading"
                and image.get("taskStatus") in ("queued", "running")
            )
            for turn in card_turns(conv) if isinstance(turn, dict) and not turn.get("resultsDeleted")
            for image in turn.get("images") or [] if isinstance(image, dict) and not image.get("removed")
        ):
            raise ActiveImageTasksConflictError("会话仍有排队或生成中的任务，请先停止排队或等待完成")


def _refresh_status(turn: Record) -> None:
    images = [img for img in turn["images"] if isinstance(img, dict) and not img.get("removed")]
    turn.pop("error", None)
    if any(img.get("status") == "loading" for img in images):
        running = any(img.get("taskStatus") == "running" for img in images)
        turn["status"] = "generating" if running or turn.get("status") != "queued" else "queued"
    elif failed := sum(img.get("status") == "error" for img in images):
        turn.update(status="error", error=f"其中 {failed} 张未成功生成")
    else:
        turn["status"] = "success"


def _merge_image(old: Record, image: Record) -> Record:
    if not isinstance(old, dict) or not isinstance(image, dict) or old.get("removed"):
        return old
    previous, status = old.get("status"), image.get("status")
    old_task, task = old.get("taskId"), image.get("taskId")
    # 显式重试可以同时更换图片和任务 ID，新槽位不继承失败原因或提交来源。
    if previous == "error" and status == "loading":
        return dict(image) if task and task != old_task else old
    if old.get("id") and image.get("id") != old["id"]:
        return old
    if previous == "success" and status != "success" and not image.get("removed"):
        return old
    if old_task and task != old_task:
        if previous == status == "loading" and task:
            return dict(image)
        return old
    merged = {**old, **image}
    if status in ("success", "error"):
        for key in ("taskStatus", "progress"):
            merged.pop(key, None)
    return merged


def _merge_images(images: list[Record], updates: list[Record]) -> list[Record]:
    if len(updates) < len(images):
        # 清除失败图会使后续下标前移。以当前顺序为准，保留并发成功或正在生成的槽位。
        by_id = {img["id"]: img for img in updates if isinstance(img, dict) and img.get("id")}
        if by_id.keys() <= {img.get("id") for img in images if isinstance(img, dict)}:
            kept = []
            for old in images:
                if not isinstance(old, dict):
                    kept.append(old)
                elif old.get("id") in by_id:
                    kept.append(_merge_image(old, by_id[old["id"]]))
                elif not old.get("removed") and old.get("status") != "error":
                    kept.append(old)
            return kept
    result = list(images)
    for index, image in enumerate(updates):
        if index < len(images):
            result[index] = _merge_image(images[index], image)
        else:
            result.append(image)
    return result


def _merge_turn(current: Record, incoming: Record) -> Record:
    if current.get("resultsDeleted"):
        return current
    merged = {**current, **incoming}
    if incoming.get("resultsDeleted") or not isinstance(incoming.get("images"), list):
        return merged
    images = current.get("images") or []
    merged["images"] = _merge_images(images, incoming["images"])
    if len(incoming["images"]) < len(images) and "count" in merged:
        merged["count"] = len(merged["images"])
    _refresh_status(merged)
    return merged


def patch_turns(current: Record, turns: list[Record], delete_turn_ids: list[str] | None,
                allow_create_turns: bool, model: str | None, updated_at: str) -> Record:
    deleted = {tid.strip() for tid in delete_turn_ids or []}
    incoming = {str(turn["id"]).strip(): turn for turn in turns
                if isinstance(turn, dict) and str(turn.get("id") or "").strip()}
    result = []
    for turn in card_turns(current):
        tid = str(turn.get("id") or "").strip() if isinstance(turn, dict) else ""
        if tid not in deleted:
            result.append(_merge_turn(turn, incoming.pop(tid)) if tid in incoming else turn)
    if allow_create_turns:
        result.extend(turn for tid, turn in incoming.items() if tid not in deleted)
    updated = {**current, "turns": result, "updatedAt": updated_at}
    if model is not None:
        updated["model"] = model
    return updated


def terminal_groups(tasks: Iterable[Record]):
    groups = defaultdict(dict)
    for task in tasks:
        if (task.get("local_conversation_id") and task.get("turn_id") and task.get("image_id")
                and task["status"] in ("success", "error")):
            key = (task["owner_id"], task["local_conversation_id"])
            groups[key][task["turn_id"], task["image_id"], task["id"]] = task
    return groups.items()


def _finish_image(image: Record, task: Record) -> None:
    for key in ("taskStatus", "progress", "error", "errorCode", "url", "b64_json", "revised_prompt"):
        image.pop(key, None)
    image["durationMs"] = task.get("duration_ms") or 0
    first = (task.get("data") or [None])[0]
    first = first if isinstance(first, dict) else {}
    upstream = task.get("conversation_id") or first.get("conversation_id")
    if upstream:
        image["conversationId"] = upstream
    if task["status"] == "success" and (first.get("url") or first.get("b64_json")):
        image["status"] = "success"
        image.update({k: first[k] for k in ("url", "b64_json", "revised_prompt") if first.get(k)})
    else:
        error = "未返回图片数据" if task["status"] == "success" else task.get("error") or "生成失败"
        image.update(status="error", error=error, errorCode=image_error_code(error, task.get("error_code")))


def apply_terminal_tasks(conv: Record, slots: dict[tuple[str, str, str], Record], now: str) -> bool:
    changed = False
    for turn in card_turns(conv):
        if not isinstance(turn, dict) or turn.get("resultsDeleted"):
            continue
        touched = False
        for image in turn.get("images") or []:
            if not isinstance(image, dict) or image.get("removed"):
                continue
            task = slots.get((turn.get("id"), image.get("id"), image.get("taskId")))
            if task:
                _finish_image(image, task)
                touched = True
        if touched:
            _refresh_status(turn)
            changed = True
    if changed:
        conv["updatedAt"] = now
    return changed
