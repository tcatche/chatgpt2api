from __future__ import annotations

import io
import math
import mimetypes
import os
import shutil
import threading
import time
import uuid
import zipfile
from contextlib import nullcontext
from pathlib import Path

from fastapi import HTTPException
from fastapi.responses import FileResponse, Response
from PIL import Image, ImageOps

from services.config import config
from services.image_conversation_service import image_conversation_service
from services.image_storage_service import IMAGE_EXTENSIONS, image_storage_service
from services.image_tags_service import load_tags, remove_tags, remove_tags_many
from utils.log import logger

THUMBNAIL_SIZE = (640, 640)
THUMBNAIL_WEBP_QUALITY = 80
UNLINKED_CONVERSATION_ID = "__unlinked__"


def _media_type(relative_path: str) -> str:
    """按扩展名给出响应媒体类型，WebP 与 PNG 混存时不能写死。"""
    return mimetypes.guess_type(relative_path)[0] or "image/png"


def _cleanup_empty_dirs(root: Path) -> None:
    for path in sorted((p for p in root.rglob("*") if p.is_dir()), key=lambda p: len(p.parts), reverse=True):
        try:
            path.rmdir()
        except OSError:
            pass


def _safe_relative_path(path: str) -> str:
    value = str(path or "").strip().replace("\\", "/").lstrip("/")
    if not value:
        raise HTTPException(status_code=404, detail="image not found")
    parts = Path(value).parts
    if any(part in {"", ".", ".."} for part in parts):
        raise HTTPException(status_code=404, detail="image not found")
    return Path(*parts).as_posix()


def _safe_image_path(relative_path: str) -> Path:
    rel = _safe_relative_path(relative_path)
    root = config.images_dir.resolve()
    path = (root / rel).resolve()
    try:
        path.relative_to(root)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail="image not found") from exc
    if not path.is_file():
        raise HTTPException(status_code=404, detail="image not found")
    return path


def get_image_response(relative_path: str) -> FileResponse | Response:
    headers = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "*",
        "Cache-Control": "private, max-age=31536000, immutable",
    }
    if image_storage_service.has_local(relative_path):
        return FileResponse(_safe_image_path(relative_path), headers=headers)
    return Response(content=image_storage_service.get_bytes(relative_path), media_type=_media_type(relative_path), headers=headers)


def _thumbnail_path(relative_path: str) -> Path:
    rel = _safe_relative_path(relative_path)
    return config.image_thumbnails_dir / f"{rel}.webp"


def _legacy_thumbnail_paths(relative_path: str) -> tuple[Path, Path]:
    """历史缩略图位置：`<rel>.png` 与更早的 `<rel>`，只用于清理。"""
    rel = _safe_relative_path(relative_path)
    return (
        config.image_thumbnails_dir / f"{rel}.png",
        config.image_thumbnails_dir / rel,
    )


def thumbnail_url(base_url: str, relative_path: str) -> str:
    return f"{base_url.rstrip('/')}/image-thumbnails/{_safe_relative_path(relative_path)}"


def _image_dimensions(path: Path) -> tuple[int, int] | None:
    try:
        with Image.open(path) as image:
            return image.size
    except Exception:
        return None


def ensure_thumbnail(relative_path: str) -> Path:
    target = _thumbnail_path(relative_path)
    source_mtime = 0.0
    source: Path | None = None
    if image_storage_service.has_local(relative_path):
        source = _safe_image_path(relative_path)
        source_mtime = source.stat().st_mtime
    if target.exists() and (not source_mtime or target.stat().st_mtime >= source_mtime):
        return target

    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_target = target.with_name(f".{target.name}.{uuid.uuid4().hex}.tmp")
    try:
        image_source = source if source is not None else io.BytesIO(image_storage_service.get_bytes(relative_path))
        with Image.open(image_source) as image:
            image = ImageOps.exif_transpose(image)
            if image.mode not in {"RGB", "RGBA"}:
                image = image.convert("RGBA" if "A" in image.getbands() else "RGB")
            image.thumbnail(THUMBNAIL_SIZE, Image.Resampling.LANCZOS)
            image.save(tmp_target, format="WEBP", quality=THUMBNAIL_WEBP_QUALITY, method=4)
        os.replace(tmp_target, target)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=422, detail="failed to create thumbnail") from exc
    finally:
        if tmp_target.exists():
            try:
                tmp_target.unlink()
            except OSError:
                pass
    return target


def get_thumbnail_response(relative_path: str) -> FileResponse:
    headers = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "*",
        "Cache-Control": "private, max-age=604800",
    }
    return FileResponse(ensure_thumbnail(relative_path), headers=headers)


def get_image_download_response(relative_path: str) -> FileResponse:
    cors_headers = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "*",
    }
    if image_storage_service.has_local(relative_path):
        path = _safe_image_path(relative_path)
        headers = {**cors_headers, "Content-Disposition": f'attachment; filename="{path.name}"'}
        return FileResponse(path, filename=path.name, headers=headers)
    rel = _safe_relative_path(relative_path)
    headers = {
        **cors_headers,
        "Content-Disposition": f'attachment; filename="{Path(rel).name}"',
    }
    return Response(
        content=image_storage_service.get_bytes(rel),
        media_type=_media_type(rel),
        headers=headers,
    )


def cleanup_image_thumbnails() -> int:
    thumbnails_root = config.image_thumbnails_dir
    removed = 0
    for path in thumbnails_root.rglob("*"):
        if not path.is_file():
            continue
        rel = path.relative_to(thumbnails_root).as_posix()
        # 只保留当前格式（<rel>.webp）且源图仍存在的缩略图，历史 .png / 无后缀文件一并清掉
        if not rel.endswith(".webp") or not image_storage_service.exists(rel[:-5]):
            path.unlink()
            removed += 1
    _cleanup_empty_dirs(thumbnails_root)
    return removed

def _normalize_rel(value: object) -> str:
    """把路径统一成安全的 posix 相对路径；含 `..` 的段直接丢弃，绝不逃出图片根目录。"""
    text = str(value or "").replace("\\", "/").strip().strip("/")
    if not text:
        return ""
    parts = [part for part in text.split("/") if part and part not in {".", ".."}]
    return "/".join(parts)


def _conversation_image_indexes(refs: list[dict[str, object]]) -> tuple[dict[str, dict[str, str]], dict[str, dict[str, str]]]:
    """归属映射：(相对路径 → 会话, 文件名 → 会话)。路径优先，文件名兜底；
    同一 key 命中多个会话时取最近更新的那个。"""
    by_path: dict[str, dict[str, str]] = {}
    by_name: dict[str, dict[str, str]] = {}
    for ref in refs:
        entry = {
            "conversation_id": str(ref.get("conversation_id") or ""),
            "conversation_title": str(ref.get("title") or ""),
            "updated_at": str(ref.get("updated_at") or ""),
        }
        for rel in ref.get("paths") or []:
            key = _normalize_rel(rel)
            if not key:
                continue
            current = by_path.get(key)
            if current is None or entry["updated_at"] > current.get("updated_at", ""):
                by_path[key] = entry
        for filename in ref.get("filenames") or []:
            name = str(filename)
            current = by_name.get(name)
            if current is None or entry["updated_at"] > current.get("updated_at", ""):
                by_name[name] = entry
    return by_path, by_name


def _with_conversation(
    item: dict[str, object],
    by_path: dict[str, dict[str, str]],
    by_name: dict[str, dict[str, str]],
) -> dict[str, object]:
    rel = _normalize_rel(str(item.get("path") or ""))
    name = str(item.get("name") or Path(rel).name)
    entry = by_path.get(rel)
    if entry is None and not item.get("is_reference"):
        entry = by_name.get(name)
    if entry is None:
        return {**item, "conversation_id": "", "conversation_title": ""}
    return {
        **item,
        "conversation_id": entry["conversation_id"],
        "conversation_title": entry["conversation_title"],
    }


def _matches_conversation(item: dict[str, object], conversation_id: str) -> bool:
    if not conversation_id:
        return True
    item_conversation = str(item.get("conversation_id") or "")
    if conversation_id == UNLINKED_CONVERSATION_ID:
        return not item_conversation and not item.get("is_reference")
    return item_conversation == conversation_id


def _conversation_summaries(
    refs: list[dict[str, object]],
    all_items: list[dict[str, object]],
    date_items: list[dict[str, object]],
) -> list[dict[str, object]]:
    """下拉选项：成员与筛选无关（磁盘上仍有它引用的图才出现），计数按当前日期范围。"""
    existing_rels = {_normalize_rel(str(item.get("path") or "")) for item in all_items}
    existing_names = {str(item.get("name") or "") for item in all_items}
    summary: dict[str, dict[str, object]] = {}
    for ref in refs:
        conversation_id = str(ref.get("conversation_id") or "")
        if not conversation_id or conversation_id in summary:
            continue
        referenced = [_normalize_rel(rel) for rel in ref.get("paths") or []]
        referenced_names = [str(name) for name in ref.get("filenames") or []]
        still_on_disk = (
            any(rel in existing_rels for rel in referenced)
            or any(name in existing_names for name in referenced_names)
        )
        if not still_on_disk:
            continue
        summary[conversation_id] = {
            "id": conversation_id,
            "title": str(ref.get("title") or ""),
            "image_count": 0,
            "image_total": 0,
            "updated_at": str(ref.get("updated_at") or ""),
        }
    for item in all_items:
        conversation_id = str(item.get("conversation_id") or "")
        if conversation_id in summary:
            summary[conversation_id]["image_total"] = int(summary[conversation_id]["image_total"]) + 1
    for item in date_items:
        conversation_id = str(item.get("conversation_id") or "")
        if conversation_id in summary:
            summary[conversation_id]["image_count"] = int(summary[conversation_id]["image_count"]) + 1
    return sorted(summary.values(), key=lambda item: str(item.get("updated_at") or ""), reverse=True)


def list_images(
    base_url: str,
    start_date: str = "",
    end_date: str = "",
    conversation_id: str = "",
    tags: list[str] | None = None,
    page: int | None = None,
    page_size: int = 24,
    kind: str = "",
    owner_id: str | None = None,
) -> dict[str, object]:
    all_tags = load_tags()
    refs = image_conversation_service.list_image_refs(include_references=True)
    reference_paths = {
        path for ref in refs if owner_id is None or ref.get("owner_id") == owner_id
        for path in ref.get("references", [])
    }
    by_path, by_name = _conversation_image_indexes(refs)
    all_items = [
        _with_conversation(
            {
                **item,
                "url": str(item.get("url") or f"{base_url.rstrip('/')}/images/{item['path']}"),
                "thumbnail_url": thumbnail_url(base_url, str(item["path"])),
                "tags": all_tags.get(str(item["path"]), []),
                "is_reference": str(item["path"]) in reference_paths,
            },
            by_path,
            by_name,
        )
        for item in image_storage_service.list_items_fast(base_url, reference_paths=reference_paths)
    ]
    date_items = [
        item
        for item in all_items
        if (not start_date or str(item.get("date") or "") >= start_date)
        and (not end_date or str(item.get("date") or "") <= end_date)
    ]
    conversation_items = [item for item in date_items if _matches_conversation(item, conversation_id)]
    wanted_tags = [tag.strip() for tag in (tags or []) if tag and tag.strip()]
    if kind or wanted_tags:
        matched_items = [
            item
            for item in conversation_items
            if (kind != "reference" or item["is_reference"])
            and (kind != "generated" or str(item["path"]) in by_path)
            and all(tag in (item.get("tags") or []) for tag in wanted_tags)
        ]
    else:
        matched_items = conversation_items
    unlinked_count = sum(1 for item in date_items if _matches_conversation(item, UNLINKED_CONVERSATION_ID))
    unlinked_total = sum(1 for item in all_items if _matches_conversation(item, UNLINKED_CONVERSATION_ID))
    total = len(matched_items)
    unfiltered_total = len(conversation_items)
    if page is not None:
        safe_page_size = max(1, min(int(page_size or 24), 200))
        page_count = max(1, math.ceil(total / safe_page_size))
        safe_page = max(1, min(int(page), page_count))
        start = (safe_page - 1) * safe_page_size
        page_items = matched_items[start : start + safe_page_size]
        return {
            "items": page_items,
            "total": total,
            "unfiltered_total": unfiltered_total,
            "page": safe_page,
            "page_size": safe_page_size,
            "page_count": page_count,
            "conversations": _conversation_summaries(refs, all_items, date_items),
            "unlinked_count": unlinked_count,
            "unlinked_total": unlinked_total,
        }
    return {
        "items": matched_items,
        "total": total,
        "unfiltered_total": unfiltered_total,
        "page": 1,
        "page_size": total or max(1, int(page_size or 24)),
        "page_count": 1,
        "conversations": _conversation_summaries(refs, all_items, date_items),
        "unlinked_count": unlinked_count,
        "unlinked_total": unlinked_total,
    }


def delete_images(paths: list[str] | None = None, start_date: str = "", end_date: str = "", all_matching: bool = False, conversation_id: str = "") -> dict[str, int]:
    root = config.images_dir.resolve()
    shared_rels: set[str] = set()
    if conversation_id:
        # 按会话删除以「会话里实际引用的相对路径」为准：文件名或"唯一归属"索引都会在
        # 同名文件（2026/10/a.png vs 2026/11/a.png）面前误判。
        wanted_paths = {
            rel
            for rel in (_normalize_rel(p) for p in image_conversation_service.get_conversation_paths(conversation_id))
            if rel
        }
        if conversation_id == UNLINKED_CONVERSATION_ID:
            # 未关联：磁盘上存在、但任何会话的结果图与提示词参考图都没有按路径引用的图片
            referenced = (
                image_conversation_service.all_referenced_paths()
                | image_conversation_service.all_prompt_reference_paths()
            )
            targets = [
                str(item["path"])
                for item in image_storage_service.list_items("")
                if _normalize_rel(str(item["path"])) not in referenced
            ]
        else:
            # 防止多个不同用户恰好拥有相同 conversation_id 时按裸 ID 误删他人会话图片
            owners = image_conversation_service.get_conversation_owners(conversation_id)
            if len(owners) > 1:
                raise HTTPException(
                    status_code=409,
                    detail={"error": f"存在多个用户共用会话 ID（{conversation_id}），已中止删除以防误删"},
                )
            # 相对路径被别的会话引用，或被任意会话提示词作为参考图/遮罩引用时，只标记当前会话，不删磁盘文件
            path_owners = image_conversation_service.count_path_owners()
            prompt_refs = image_conversation_service.all_prompt_reference_paths()
            shared_rels = {
                rel
                for rel in wanted_paths
                if path_owners.get(rel, 0) > 1 or rel in prompt_refs
            }
            wanted_paths -= shared_rels
            targets = [
                str(item["path"])
                for item in image_storage_service.list_items("")
                if _normalize_rel(str(item["path"])) in wanted_paths
            ]
    elif all_matching:
        targets = [
            str(item["path"])
            for item in image_storage_service.list_items("", start_date=start_date, end_date=end_date)
        ]
    else:
        targets = paths or []
    # 按日期或路径操作没有特定的来源会话，跳过被复用的文件，也保留其缩略图和标签。
    protected: set[str] = set()
    if not conversation_id and targets:
        prompt_refs = image_conversation_service.all_prompt_reference_paths()
        owners = image_conversation_service.count_path_owners()
        protected = {
            rel for rel in (_normalize_rel(path) for path in targets)
            if rel in prompt_refs or owners.get(rel, 0) > 1
        }
        targets = [path for path in targets if _normalize_rel(path) not in protected]
    removed = 0
    removed_rels: list[str] = []
    for item in targets:
        path = (root / item).resolve()
        try:
            path.relative_to(root)
        except ValueError:
            continue
        if image_storage_service.delete(item):
            removed += 1
            removed_rels.append(_normalize_rel(item))
        for thumbnail in (_thumbnail_path(item), *_legacy_thumbnail_paths(item)):
            if thumbnail.is_file():
                thumbnail.unlink()
        remove_tags(item)
    # 会话里引用的图已不存在，同步标记成「已删除」，避免留下打不开的坏图
    # （按相对路径精确匹配；未关联分支没有会话可标，跳过）
    if removed_rels and conversation_id and conversation_id != UNLINKED_CONVERSATION_ID:
        try:
            image_conversation_service.mark_images_removed(removed_rels, conversation_id)
        except Exception as exc:
            logger.error(f"标记会话图片已删除失败：{exc}")
    elif removed_rels and not conversation_id:
        # 按路径/日期删除时不知道会话，让服务自己扫全部引用者
        try:
            image_conversation_service.mark_images_removed(removed_rels)
        except Exception as exc:
            logger.error(f"标记会话图片已删除失败：{exc}")
    # 共用文件不删磁盘，但仍要在当前会话里标记成「已删除」
    if shared_rels and conversation_id and conversation_id != UNLINKED_CONVERSATION_ID:
        try:
            image_conversation_service.mark_images_removed(sorted(shared_rels), conversation_id)
        except Exception as exc:
            logger.error(f"标记共享图片已删除失败：{exc}")
    _cleanup_empty_dirs(root)
    _cleanup_empty_dirs(config.image_thumbnails_dir)
    result = {"removed": removed}
    if protected:
        result["protected"] = len(protected)
    return result


def download_images_zip(paths: list[str]) -> io.BytesIO:
    root = config.images_dir.resolve()
    buf = io.BytesIO()
    added = 0
    used_names: set[str] = set()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for item in paths:
            rel = _safe_relative_path(item)
            path = (root / rel).resolve()
            payload: bytes | None = None
            try:
                path.relative_to(root)
            except ValueError:
                continue
            if path.is_file():
                payload = path.read_bytes()
            else:
                try:
                    payload = image_storage_service.get_bytes(rel)
                except Exception:
                    continue
            name = path.name
            if name in used_names:
                stem = path.stem
                suffix = path.suffix
                counter = 2
                while f"{stem}_{counter}{suffix}" in used_names:
                    counter += 1
                name = f"{stem}_{counter}{suffix}"
            used_names.add(name)
            zf.writestr(name, payload)
            added += 1
    if added == 0:
        raise HTTPException(status_code=404, detail="no images found")
    buf.seek(0)
    return buf
def storage_stats() -> dict:
    import shutil
    usage = shutil.disk_usage(config.images_dir)
    total_mb = usage.total // (1024 * 1024)
    used_mb = usage.used // (1024 * 1024)
    free_mb = usage.free // (1024 * 1024)

    image_count = 0
    image_size = 0
    for p in config.images_dir.rglob("*"):
        if p.is_file():
            image_count += 1
            image_size += p.stat().st_size

    return {
        "disk_total_mb": total_mb,
        "disk_used_mb": used_mb,
        "disk_free_mb": free_mb,
        "image_count": image_count,
        "image_size_mb": image_size // (1024 * 1024),
        "image_size_bytes": image_size,
    }


def compress_images(quality: int = 60) -> dict:
    """重新压缩所有图片，返回节省的空间"""
    saved = 0
    count = 0
    for p in sorted(config.images_dir.rglob("*.png")):
        if not p.is_file():
            continue
        try:
            orig = p.stat().st_size
            with Image.open(p) as img:
                img = ImageOps.exif_transpose(img)
                img.save(str(p) + ".tmp", format="PNG", optimize=True)
            new_size = Path(str(p) + ".tmp").stat().st_size
            if new_size < orig:
                Path(str(p) + ".tmp").replace(p)
                saved += orig - new_size
                count += 1
            else:
                Path(str(p) + ".tmp").unlink()
        except Exception:
            pass
    return {"compressed": count, "saved_bytes": saved, "saved_mb": saved // (1024 * 1024)}


def _cleanup_candidates(root: Path):
    protected = image_conversation_service.cleanup_protected_paths()
    for path in root.rglob("*"):
        rel = path.relative_to(root)
        if rel.parts[0] == "inputs" or rel.as_posix() in protected or path.suffix.lower() not in IMAGE_EXTENSIONS:
            continue
        if path.is_file() and not path.is_symlink():
            yield path


def _finish_local_cleanup(root: Path, deleted: list[str]) -> None:
    if not deleted:
        return
    removed = image_storage_service.forget_local_files(deleted)
    if removed:
        image_conversation_service.mark_images_removed(sorted(removed))
        remove_tags_many(removed)
        for rel in removed:
            for thumbnail in (_thumbnail_path(rel), *_legacy_thumbnail_paths(rel)):
                thumbnail.unlink(missing_ok=True)
    _cleanup_empty_dirs(root)
    _cleanup_empty_dirs(config.image_thumbnails_dir)


def _remove_local_candidates(
    root: Path, *, cutoff: float | None = None, target_bytes: int | None = None, dry_run: bool = False,
) -> tuple[int, int]:
    if target_bytes is not None and target_bytes <= 0:
        return 0, 0
    files = []
    for path in _cleanup_candidates(root):
        try:
            stat = path.stat()
        except FileNotFoundError:
            continue
        if cutoff is None or stat.st_mtime < cutoff:
            files.append((stat.st_mtime_ns, path))
    if target_bytes is not None:
        files.sort()

    removed = freed = 0
    deleted: list[str] = []
    try:
        # 扫描和排序期间会话可能更新。分批加锁复查，索引及标签维护放在锁外。
        batch_size = 128
        for offset in range(0, len(files), batch_size):
            guard = nullcontext(set()) if dry_run else image_conversation_service.cleanup_guard()
            with guard as protected:
                for mtime_ns, path in files[offset:offset + batch_size]:
                    rel = path.relative_to(root).as_posix()
                    if rel in protected or path.is_symlink():
                        continue
                    try:
                        stat = path.stat()
                        if stat.st_mtime_ns != mtime_ns:
                            continue
                        if not dry_run:
                            path.unlink()
                            deleted.append(rel)
                    except FileNotFoundError:
                        continue
                    removed += 1
                    freed += stat.st_size
                    if target_bytes is not None and freed >= target_bytes:
                        return removed, freed
    finally:
        _finish_local_cleanup(root, deleted)
    return removed, freed


def cleanup_expired_images(root: Path, cutoff: float) -> int:
    removed, _ = _remove_local_candidates(root, cutoff=cutoff)
    return removed


def delete_to_target(target_free_mb: int, dry_run: bool = False) -> dict:
    """删除最旧的图片直到剩余空间达到 target_free_mb"""
    import shutil
    usage = shutil.disk_usage(config.images_dir)
    current_free = usage.free // (1024 * 1024)
    if current_free >= target_free_mb and not dry_run:
        return {"removed": 0, "current_free_mb": current_free, "target_free_mb": target_free_mb, "done": True}

    removed, freed = _remove_local_candidates(
        config.images_dir, target_bytes=(target_free_mb - current_free) * 1024 * 1024, dry_run=dry_run,
    )
    return {
        "removed": removed,
        "freed_mb": freed // (1024 * 1024),
        "target_free_mb": target_free_mb,
        "current_free_mb": current_free + (freed // (1024 * 1024)),
        "done": (current_free + freed // (1024 * 1024)) >= target_free_mb,
        "dry_run": dry_run,
    }


def download_images_zip(paths: list[str]) -> io.BytesIO:
    root = config.images_dir.resolve()
    buf = io.BytesIO()
    added = 0
    used_names: set[str] = set()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for item in paths:
            rel = _safe_relative_path(item)
            path = (root / rel).resolve()
            try:
                path.relative_to(root)
            except ValueError:
                continue
            if not path.is_file():
                continue
            name = path.name
            if name in used_names:
                stem = path.stem
                suffix = path.suffix
                counter = 2
                while f"{stem}_{counter}{suffix}" in used_names:
                    counter += 1
                name = f"{stem}_{counter}{suffix}"
            used_names.add(name)
            zf.write(path, name)
            added += 1
    if added == 0:
        raise HTTPException(status_code=404, detail="no images found")
    buf.seek(0)
    return buf


def _auto_cleanup_worker(stop_event: threading.Event) -> None:
    """后台线程：维护图片索引与清理过期图片，避免放在 /api/images 请求路径上。

    启动先同步一次索引（补齐保存流程之外的磁盘新文件），之后每 30 分钟：
    同步索引 → 清过期图 → 清缩略图 → 空间不足时删最旧图片。
    """
    import shutil
    min_free_mb = getattr(config, "image_min_free_mb", None)
    if min_free_mb is None:
        min_free_mb = 500

    while True:
        for step_name, step_fn in (
            ("sync_index", image_storage_service.sync_index_from_disk),
            ("cleanup_old_images", config.cleanup_old_images),
            ("cleanup_thumbnails", cleanup_image_thumbnails),
        ):
            try:
                step_fn()
            except Exception as exc:
                logger.warning({"event": "image_auto_cleanup_error", "step": step_name, "error": str(exc)})
            if stop_event.is_set():
                return
        try:
            usage = shutil.disk_usage(config.images_dir)
            free_mb = usage.free // (1024 * 1024)
            if free_mb < min_free_mb:
                logger.info({"event": "image_auto_cleanup", "free_mb": free_mb, "min_free_mb": min_free_mb})
                result = delete_to_target(min_free_mb)
                logger.info({"event": "image_auto_cleanup_done", **result})
        except Exception as exc:
            logger.warning({"event": "image_auto_cleanup_error", "step": "disk_quota", "error": str(exc)})
        if stop_event.wait(1800):  # 每30分钟
            return


def start_image_cleanup_scheduler(stop_event: threading.Event) -> threading.Thread:
    t = threading.Thread(target=_auto_cleanup_worker, args=(stop_event,), daemon=True, name="image-cleanup")
    t.start()
    return t
