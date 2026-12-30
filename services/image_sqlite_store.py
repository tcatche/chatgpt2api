from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import time
from contextlib import contextmanager, nullcontext
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from services.config import DATA_DIR
from services.image_conversation_merge import (
    ConversationAlreadyExistsError, apply_terminal_tasks, card_turns, check_active_tasks, patch_turns,
    reference_images, terminal_groups,
)
from services.image_paths import rel_from_public_url
from utils.log import logger

SCHEMA_VERSION = "2"
DEFAULT_DB_PATH = DATA_DIR / "image_store.db"
PROMPT_META_FILTER = "key GLOB 'prompt_task:*' OR key GLOB 'prompt_task_exec:*'"


def image_store_backend() -> str:
    """读取生图流水数据存储后端开关：json（默认）或 sqlite。"""
    raw = os.getenv("IMAGE_STORE_BACKEND", "json").strip().lower()
    if raw == "sqlite":
        return "sqlite"
    return "json"


def is_sqlite_image_store() -> bool:
    return image_store_backend() == "sqlite"


def _clean(value: object, default: str = "") -> str:
    return str(value if value is not None else default).strip()


def _now_iso_utc() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _now_local_str() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _parse_timestamp(value: object) -> float:
    if isinstance(value, (int, float)):
        return float(value)
    if not isinstance(value, str) or not value.strip():
        return 0.0
    text = value.strip()
    try:
        return datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp()
    except Exception:
        pass
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S.%f", "%Y-%m-%dT%H:%M:%S"):
        try:
            return datetime.strptime(text[:26], fmt).timestamp()
        except ValueError:
            continue
    return 0.0


def _has_source(image: dict[str, Any], field: str) -> bool:
    return any(isinstance(value, str) and value for value in (image.get("url"), image.get(field)))


def _cover_url(image: dict[str, Any], key: str) -> str:
    url = _clean(image.get("url"))
    if not url or url.startswith("data:"):
        # 老会话中的内嵌原图只在卡片可见时单独读取，不写入摘要。
        return f"inline:{key}"
    rel = rel_from_public_url(url)
    if rel:
        return f"/image-thumbnails/{rel}"
    return url if url.startswith(("https://", "http://", "/")) else ""


def conversation_images(turn: dict[str, Any]) -> Iterator[tuple[str, dict[str, Any]]]:
    turn_id = _clean(turn.get("id"))
    refs = turn.get("referenceImages")
    if not isinstance(refs, list):
        refs = [turn.get("sourceImage")]
    index = 0
    for image in refs:
        if isinstance(image, dict) and not image.get("removed") and _has_source(image, "dataUrl"):
            yield f"reference:{index}:{turn_id}", image
            index += 1
    images = turn.get("images") if isinstance(turn.get("images"), list) else []
    for image in images:
        if not isinstance(image, dict) or image.get("removed") or image.get("status") not in (None, "success"):
            continue
        if _has_source(image, "b64_json"):
            yield f"result:{_clean(image.get('id'))}:{turn_id}", image


def compute_conversation_summary(item: dict[str, Any]) -> dict[str, Any]:
    turns = card_turns(item)
    queued = running = count = failed = 0
    custom = _clean(item.get("cover"))
    chosen = reference = result = ""
    for turn in turns:
        if not isinstance(turn, dict) or turn.get("resultsDeleted"):
            continue
        status = _clean(turn.get("status"))
        if status == "queued":
            queued += 1
        elif status == "generating":
            running += 1
        if isinstance(turn.get("images"), list):
            failed += sum(1 for img in turn["images"]
                          if isinstance(img, dict) and not img.get("removed") and img.get("status") == "error")
        for key, image in conversation_images(turn):
            if key.startswith("reference:"):
                if not reference:
                    reference = _cover_url(image, key)
            else:
                count += 1
                if not result:
                    result = _cover_url(image, key)
            if key == custom:
                chosen = _cover_url(image, key)
    return {
        "id": _clean(item.get("id")),
        "title": _clean(item.get("title")),
        "model": _clean(item.get("model")),
        "createdAt": _clean(item.get("createdAt")),
        "updatedAt": _clean(item.get("updatedAt")),
        "turnCount": len(turns),
        "stats": {"queued": queued, "running": running},
        "imageCount": count,
        "failedCount": failed,
        "pinned": item.get("pinned") is True,
        "cover": custom if chosen else "",
        "coverUrl": chosen or reference or result,
    }


def update_card(item: dict[str, Any], changes: dict[str, Any]) -> dict[str, Any]:
    updated = {**item, **changes}
    summary = compute_conversation_summary(updated)
    if changes.get("cover") and not summary["cover"]:
        raise ValueError("所选图片已移除或不属于此会话")
    return summary


def compute_conversation_refs(item: dict[str, Any]) -> dict[str, list[str]]:
    turns = card_turns(item)
    results: list[str] = []
    references: list[str] = []
    masks: list[str] = []
    for turn in turns:
        if not isinstance(turn, dict):
            continue
        images = turn.get("images") if isinstance(turn.get("images"), list) else []
        for image in images:
            if not isinstance(image, dict) or image.get("removed"):
                continue
            rel = rel_from_public_url(image.get("url"))
            if rel:
                results.append(rel)
        for field, target in (("referenceImages", references), ("maskImages", masks)):
            refs = reference_images(turn) if field == "referenceImages" else turn.get("maskImages") or []
            for image in refs:
                if not isinstance(image, dict) or image.get("removed"):
                    continue
                rel = rel_from_public_url(image.get("url"))
                if rel:
                    target.append(rel)
    return {
        "results": results,
        "references": list(dict.fromkeys(references)),
        "masks": masks,
    }


def build_conversation_row(owner_id: str, item: dict[str, Any]) -> tuple[str, str, str, str, float, str, str, str]:
    """统一派生构造器：由完整会话 dict 一次性算出所有索引列与派生列。"""
    conversation_id = _clean(item.get("id"))
    updated_at = _clean(item.get("updatedAt")) or _clean(item.get("createdAt")) or _now_iso_utc()
    normalized = {
        **item,
        "id": conversation_id,
        "owner_id": owner_id,
        "updatedAt": updated_at,
    }
    updated_ts = _parse_timestamp(updated_at)
    summary = compute_conversation_summary(normalized)
    if normalized.get("cover") and not summary["cover"]:
        normalized.pop("cover")
    refs = compute_conversation_refs(normalized)
    return (
        owner_id,
        conversation_id,
        _clean(normalized.get("title")),
        updated_at,
        updated_ts,
        json.dumps(summary, ensure_ascii=False, separators=(",", ":")),
        json.dumps(refs, ensure_ascii=False, separators=(",", ":")),
        json.dumps(normalized, ensure_ascii=False, separators=(",", ":")),
    )


def _conversation_filename(owner_id: str, conversation_id: str) -> str:
    key = f"{owner_id}:{conversation_id}"
    return f"{hashlib.sha1(key.encode('utf-8')).hexdigest()}.json"


class ImageSQLiteStore:
    """生图流水数据（任务 / 会话 / 标签 / 图片索引）的轻量 SQLite 存储层。"""

    def __init__(self, db_path: Path = DEFAULT_DB_PATH, *, create_if_missing: bool = True):
        self.path = Path(db_path)
        if not create_if_missing:
            if not self.path.is_file():
                raise FileNotFoundError(f"SQLite database not found: {self.path}")
            self._verify_schema()
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._init_schema()

    def _verify_schema(self) -> None:
        conn = sqlite3.connect(self.path, timeout=5.0)
        try:
            tables = {
                str(row[0])
                for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()
            }
            required = {"image_store_meta", "image_tasks", "image_conversations", "image_tags"}
            missing = sorted(required - tables)
            if missing:
                raise RuntimeError(f"invalid SQLite database schema, missing tables: {', '.join(missing)}")
        finally:
            conn.close()

    @contextmanager
    def connect(self, *, immediate: bool = False) -> Iterator[sqlite3.Connection]:
        """每次业务操作独立连接并显式关闭，避免短生命周期线程泄漏 fd。"""
        conn = sqlite3.connect(self.path, timeout=5.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA busy_timeout = 5000")
            if immediate:
                conn.execute("BEGIN IMMEDIATE")
            else:
                conn.execute("BEGIN")
            try:
                yield conn
                conn.execute("COMMIT")
            except Exception:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                raise
        finally:
            conn.close()

    @contextmanager
    def connect_readonly(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(self.path, timeout=5.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA busy_timeout = 5000")
            conn.execute("BEGIN")
            try:
                yield conn
            finally:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
        finally:
            conn.close()

    def _init_schema(self) -> None:
        conn = sqlite3.connect(self.path, timeout=5.0)
        try:
            conn.execute("PRAGMA journal_mode = WAL")
            conn.execute("PRAGMA busy_timeout = 5000")
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS image_store_meta (
                    key   TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS image_tasks (
                    owner_id     TEXT NOT NULL,
                    task_id      TEXT NOT NULL,
                    status       TEXT NOT NULL,
                    updated_at   TEXT NOT NULL,
                    updated_ts   REAL NOT NULL,
                    payload_json TEXT NOT NULL,
                    PRIMARY KEY (owner_id, task_id)
                );
                CREATE INDEX IF NOT EXISTS idx_tasks_status_ts
                    ON image_tasks (status, updated_ts);
                CREATE INDEX IF NOT EXISTS idx_tasks_owner_ts
                    ON image_tasks (owner_id, updated_ts DESC);

                CREATE TABLE IF NOT EXISTS image_conversations (
                    owner_id        TEXT NOT NULL,
                    conversation_id TEXT NOT NULL,
                    title           TEXT NOT NULL,
                    updated_at      TEXT NOT NULL,
                    updated_ts      REAL NOT NULL,
                    summary_json    TEXT NOT NULL,
                    refs_json       TEXT NOT NULL,
                    payload_json    TEXT NOT NULL,
                    PRIMARY KEY (owner_id, conversation_id)
                );
                CREATE INDEX IF NOT EXISTS idx_conv_owner_ts
                    ON image_conversations (owner_id, updated_ts DESC);
                CREATE INDEX IF NOT EXISTS idx_conv_id
                    ON image_conversations (conversation_id);

                CREATE TABLE IF NOT EXISTS image_index (
                    rel          TEXT PRIMARY KEY NOT NULL,
                    payload_json TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS image_tags (
                    rel       TEXT PRIMARY KEY NOT NULL,
                    tags_json TEXT NOT NULL
                );
                """
            )
            conn.execute(
                "INSERT INTO image_store_meta (key, value) VALUES ('schema_version', ?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value='1' ",
                (SCHEMA_VERSION,),
            )
            # 只回填旧版派生摘要。逐条处理，不修改原会话和更新时间。
            rows = conn.execute(
                "SELECT rowid, payload_json FROM image_conversations WHERE json_type(summary_json, '$.coverUrl') IS NULL"
            )
            for rowid, payload in rows:
                summary = compute_conversation_summary(json.loads(payload))
                conn.execute("UPDATE image_conversations SET summary_json=? WHERE rowid=?",
                             (json.dumps(summary, ensure_ascii=False), rowid))
            conn.commit()
        finally:
            conn.close()

    # ------------------------------------------------------------------
    # Meta & Migration
    # ------------------------------------------------------------------

    def get_meta(self, key: str) -> str | None:
        with self.connect_readonly() as conn:
            row = conn.execute("SELECT value FROM image_store_meta WHERE key = ?", (key,)).fetchone()
            return str(row["value"]) if row is not None else None

    def set_meta(self, key: str, value: str) -> None:
        with self.connect(immediate=True) as conn:
            conn.execute(
                """
                INSERT INTO image_store_meta (key, value) VALUES (?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value
                """,
                (str(key), str(value)),
            )

    def update_meta_dict(self, key: str, updater: Any) -> dict[str, Any]:
        """在单个写事务内原子读改写 JSON 字典；若已有内容损坏或为空白则报错拒绝覆盖。"""
        with self.connect(immediate=True) as conn:
            row = conn.execute("SELECT value FROM image_store_meta WHERE key = ?", (str(key),)).fetchone()
            if row is None:
                current: dict[str, Any] = {}
            else:
                raw_val = str(row["value"] or "")
                if not raw_val.strip():
                    raise ValueError("标记数据异常（内容为空），已拒绝覆盖写入")
                try:
                    loaded = json.loads(raw_val)
                except Exception as exc:
                    raise ValueError("标记数据损坏，已拒绝覆盖写入") from exc
                if not isinstance(loaded, dict):
                    raise ValueError("标记数据格式异常，已拒绝覆盖写入")
                current = dict(loaded)
            next_data = updater(current)
            conn.execute(
                """
                INSERT INTO image_store_meta (key, value) VALUES (?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value
                """,
                (str(key), json.dumps(next_data, ensure_ascii=False)),
            )
            return next_data

    def is_empty(self) -> bool:
        with self.connect_readonly() as conn:
            for table in ("image_tasks", "image_conversations", "image_tags", "image_index"):
                if table == "image_index" and not self._has_index(conn):
                    continue
                row = conn.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone()
                if row is not None:
                    return False
            return conn.execute(f"SELECT 1 FROM image_store_meta WHERE {PROMPT_META_FILTER} LIMIT 1").fetchone() is None

    def ensure_migrated_from_json(self, data_dir: Path = DATA_DIR, *, archive_sources: bool = True) -> dict[str, int] | None:
        """首次启用 SQLite 时从现有 JSON 文件原子导入；已完成则直接跳过。"""
        if self.get_meta("json_import_completed") == "1":
            # v1 数据库已有任务、会话、标签，单独升级索引，绝不重放旧的三份 JSON。
            if self.get_meta("index_import_completed") == "1":
                return None
            source = data_dir / "image_index.json"
            with self.connect(immediate=True) as conn:
                if self._index_imported(conn):
                    return None
                rows = self._read_index_json_strict(source) if source.is_file() else []
                conn.executemany("INSERT OR IGNORE INTO image_index (rel, payload_json) VALUES (?, ?)", rows)
                self._mark_index_imported(conn)
            if archive_sources:
                self._archive_index(source)
            return {"index": len(rows)}
        stats = self.import_from_json_dir(data_dir, initial_migration=True)
        if archive_sources:
            self._archive_json_sources(data_dir)
        return stats

    def import_from_json_dir(
        self,
        source_dir: Path,
        *,
        replace: bool = False,
        mark_completed: bool = True,
        require_source: bool = False,
        initial_migration: bool = False,
    ) -> dict[str, int]:
        """将目录中的 image_tasks / image_conversations / image_tags / image_index JSON 事务导入 SQLite。

        - replace=False 且库非空时拒绝覆盖（首次迁移表本应为空）。
        - replace=True 时仅覆盖源目录中实际存在的组件，缺失组件保持原样。
        - 遇到损坏 JSON 或记录级结构错误（缺主键/类型非法）直接抛异常中止，避免静默丢数据。
        """
        source_dir = Path(source_dir)
        if require_source and not source_dir.is_dir():
            raise FileNotFoundError(f"source directory not found: {source_dir}")
        tasks_file = source_dir / "image_tasks.json"
        prompts_file = source_dir / "image_prompt_tasks.json"
        conv_legacy_file = source_dir / "image_conversations.json"
        conv_dir = source_dir / "image_conversations"
        tags_file = source_dir / "image_tags.json"
        index_file = source_dir / "image_index.json"
        has_index_source = index_file.is_file()

        has_tasks_source = tasks_file.is_file()
        has_conv_source = conv_legacy_file.is_file() or (conv_dir.is_dir() and any(conv_dir.glob("*.json")))
        has_tags_source = tags_file.is_file()
        if require_source and not (has_tasks_source or has_conv_source or has_tags_source or has_index_source or prompts_file.is_file()):
            raise ValueError(f"no recognizable image store JSON files found in: {source_dir}")

        tasks_rows: list[tuple[str, str, str, str, float, str]] = []
        if has_tasks_source:
            tasks_rows = self._read_tasks_json_strict(tasks_file)

        conv_rows: list[tuple[str, str, str, str, float, str, str, str]] = []
        if has_conv_source:
            conv_rows = self._read_conversations_json_strict(conv_legacy_file, conv_dir)

        tag_rows: list[tuple[str, str]] = []
        if has_tags_source:
            tag_rows = self._read_tags_json_strict(tags_file)

        index_rows = self._read_index_json_strict(index_file) if has_index_source else []
        prompt_rows = None
        if prompts_file.is_file():
            prompt_rows = json.loads(prompts_file.read_text(encoding="utf-8"))["prompt_tasks"]
        return self._import_rows(
            tasks_rows if has_tasks_source else None, conv_rows if has_conv_source else None,
            tag_rows if has_tags_source else None, index_rows if has_index_source else None,
            prompt_rows, replace, mark_completed, initial_migration,
        )

    def import_snapshot(self, snapshot: dict[str, Any], *, replace: bool = False) -> dict[str, int]:
        tasks = [self._task_row(t) for t in snapshot["tasks"]] if "tasks" in snapshot else None
        conversations = ([build_conversation_row(c["owner_id"], c) for c in snapshot["conversations"]]
                         if "conversations" in snapshot else None)
        tags = [(k, json.dumps(v)) for k, v in snapshot["tags"].items()] if "tags" in snapshot else None
        index = [(k, json.dumps(v)) for k, v in snapshot["index"].items()] if "index" in snapshot else None
        return self._import_rows(tasks, conversations, tags, index, snapshot.get("prompt_tasks"), replace, True, False)

    def _import_rows(self, tasks_rows, conv_rows, tag_rows, index_rows, prompt_rows,
                     replace: bool, mark_completed: bool, initial_migration: bool) -> dict[str, int]:
        now_iso = _now_iso_utc()
        with self.connect(immediate=True) as conn:
            if not replace:
                for table in ("image_tasks", "image_conversations", "image_tags", "image_index"):
                    if conn.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone() is not None:
                        raise RuntimeError("target SQLite database is not empty; pass replace=True to overwrite")

                if conn.execute(f"SELECT 1 FROM image_store_meta WHERE {PROMPT_META_FILTER} LIMIT 1").fetchone():
                    raise RuntimeError("target SQLite database is not empty; pass replace=True to overwrite")

            if prompt_rows is not None:
                if not isinstance(prompt_rows, list):
                    raise ValueError("invalid prompt_tasks snapshot")
                if replace:
                    conn.execute(f"DELETE FROM image_store_meta WHERE {PROMPT_META_FILTER}")
                for record in prompt_rows:
                    key, value = record["key"], record["value"]
                    if not key.startswith(("prompt_task:", "prompt_task_exec:")) or not isinstance(value, dict):
                        raise ValueError("invalid prompt task record")
                    conn.execute("INSERT INTO image_store_meta (key, value) VALUES (?, ?)",
                                 (key, json.dumps(value, ensure_ascii=False)))

            if tasks_rows is not None:
                if replace:
                    conn.execute("DELETE FROM image_tasks")
                conn.executemany(
                    """
                    INSERT OR REPLACE INTO image_tasks
                        (owner_id, task_id, status, updated_at, updated_ts, payload_json)
                    VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    tasks_rows,
                )

            if conv_rows is not None:
                if replace:
                    conn.execute("DELETE FROM image_conversations")
                conn.executemany(
                    """
                    INSERT OR REPLACE INTO image_conversations
                        (owner_id, conversation_id, title, updated_at, updated_ts, summary_json, refs_json, payload_json)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    conv_rows,
                )

            if tag_rows is not None:
                if replace:
                    conn.execute("DELETE FROM image_tags")
                conn.executemany(
                    "INSERT OR REPLACE INTO image_tags (rel, tags_json) VALUES (?, ?)",
                    tag_rows,
                )

            if index_rows is not None:
                if replace:
                    conn.execute("DELETE FROM image_index")
                conn.executemany("INSERT INTO image_index (rel, payload_json) VALUES (?, ?)", index_rows)

            if mark_completed:
                if index_rows is not None or initial_migration:
                    self._mark_index_imported(conn)
                conn.execute(
                    "INSERT OR REPLACE INTO image_store_meta (key, value) VALUES ('json_import_completed', '1')"
                )
                conn.execute(
                    "INSERT OR REPLACE INTO image_store_meta (key, value) VALUES ('json_import_completed_at', ?)",
                    (now_iso,),
                )

        return {
            "tasks": len(tasks_rows or []),
            "conversations": len(conv_rows or []),
            "tags": len(tag_rows or []),
            "index": len(index_rows or []),
        }

    def export_to_json_dir(self, output_dir: Path) -> dict[str, int]:
        """将 SQLite 中的业务表导出为标准 JSON 文件结构（默认拒绝非空目录，先写临时目录再发布）。"""
        import shutil
        import tempfile

        output_dir = Path(output_dir)
        if output_dir.exists():
            if not output_dir.is_dir():
                raise ValueError(f"output path is not a directory: {output_dir}")
            if any(output_dir.iterdir()):
                raise RuntimeError(f"output directory is not empty: {output_dir}")

        snapshot = self.export_snapshot(include_tasks=True, include_conversations=True, include_tags=True)
        tasks_list = snapshot["tasks"]
        conversations = snapshot["conversations"]
        tags_map = snapshot["tags"]

        output_dir.parent.mkdir(parents=True, exist_ok=True)
        staging_dir = Path(tempfile.mkdtemp(prefix=".image-export-", dir=str(output_dir.parent)))
        try:
            (staging_dir / "image_tasks.json").write_text(
                json.dumps({"tasks": tasks_list}, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )
            (staging_dir / "image_prompt_tasks.json").write_text(
                json.dumps({"prompt_tasks": snapshot["prompt_tasks"]}, ensure_ascii=False) + "\n",
                encoding="utf-8",
            )
            if conversations:
                conv_dir = staging_dir / "image_conversations"
                conv_dir.mkdir(parents=True, exist_ok=True)
                for item in conversations:
                    owner_id = _clean(item.get("owner_id")) or "anonymous"
                    conv_id = _clean(item.get("id"))
                    if not conv_id:
                        continue
                    target = conv_dir / _conversation_filename(owner_id, conv_id)
                    target.write_text(
                        json.dumps(item, ensure_ascii=False, indent=2) + "\n",
                        encoding="utf-8",
                    )
            else:
                # 零会话时写出显式空快照，确保后续 --replace 覆盖恢复时能正确清空会话表
                (staging_dir / "image_conversations.json").write_text(
                    json.dumps({"conversations": []}, ensure_ascii=False, indent=2) + "\n",
                    encoding="utf-8",
                )
            (staging_dir / "image_tags.json").write_text(
                json.dumps(tags_map, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )
            if "index" in snapshot:
                (staging_dir / "image_index.json").write_text(
                    json.dumps({"items": snapshot["index"]}, ensure_ascii=False, indent=2) + "\n",
                    encoding="utf-8",
                )
            if output_dir.exists():
                output_dir.rmdir()
            staging_dir.replace(output_dir)
        except Exception:
            shutil.rmtree(staging_dir, ignore_errors=True)
            raise

        return {
            "tasks": len(tasks_list),
            "conversations": len(conversations),
            "tags": len(tags_map),
            "index": len(snapshot.get("index", {})),
        }

    def export_snapshot(
        self,
        *,
        include_tasks: bool = True,
        include_conversations: bool = True,
        include_tags: bool = True,
        include_index: bool = True,
    ) -> dict[str, Any]:
        """在同一只读事务中导出逻辑快照，保证业务表处于同一时间点。"""
        tasks: list[dict[str, Any]] = []
        conversations: list[dict[str, Any]] = []
        tags: dict[str, list[str]] = {}
        snapshot: dict[str, Any] = {"tasks": tasks, "conversations": conversations, "tags": tags}
        with self.connect_readonly() as conn:
            # 旧版库只读导出时不能生成空索引，否则覆盖恢复会误清空目标库。
            # 建表早于迁移完成。未迁移时省略组件，避免恢复时把缺失索引当成显式清空。
            if include_index and self._has_index(conn) and self._index_imported(conn):
                snapshot["index"] = self._index_snapshot(conn)
            if include_tasks:
                rows = conn.execute(
                    "SELECT payload_json FROM image_tasks ORDER BY updated_at DESC"
                ).fetchall()
                for row in rows:
                    item = json.loads(row["payload_json"])
                    if isinstance(item, dict):
                        tasks.append(item)
            if include_conversations:
                snapshot["prompt_tasks"] = [
                    {"key": row["key"], "value": json.loads(row["value"])}
                    for row in conn.execute(f"SELECT key, value FROM image_store_meta WHERE {PROMPT_META_FILTER} ORDER BY key")
                ]
                rows = conn.execute(
                    "SELECT payload_json FROM image_conversations ORDER BY updated_ts DESC"
                ).fetchall()
                for row in rows:
                    item = json.loads(row["payload_json"])
                    if isinstance(item, dict):
                        conversations.append(item)
            if include_tags:
                rows = conn.execute("SELECT rel, tags_json FROM image_tags ORDER BY rel ASC").fetchall()
                for row in rows:
                    tag_list = json.loads(row["tags_json"])
                    if isinstance(tag_list, list) and tag_list:
                        tags[str(row["rel"])] = [str(t) for t in tag_list if str(t).strip()]
        return snapshot

    @staticmethod
    def _has_index(conn: sqlite3.Connection) -> bool:
        return conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='image_index'").fetchone() is not None

    @staticmethod
    def _index_imported(conn: sqlite3.Connection) -> bool:
        return conn.execute("SELECT 1 FROM image_store_meta WHERE key='index_import_completed' AND value='1'").fetchone() is not None

    @staticmethod
    def _mark_index_imported(conn: sqlite3.Connection) -> None:
        conn.execute("INSERT OR REPLACE INTO image_store_meta (key, value) VALUES ('index_import_completed', '1')")

    @staticmethod
    def _read_index_json_strict(path: Path) -> list[tuple[str, str]]:
        raw = json.loads(path.read_text(encoding="utf-8-sig"))
        items = raw.get("items") if isinstance(raw, dict) else None
        if not isinstance(items, dict):
            raise ValueError(f"invalid image index: {path}")
        rows = []
        for rel, item in items.items():
            if (not rel or "\\" in rel or ":" in rel or any(part in {"", ".", ".."} for part in rel.split("/"))
                    or not isinstance(item, dict) or item.get("path", rel) != rel or item.get("rel", rel) != rel):
                raise ValueError(f"invalid image index entry: {rel!r}")
            rows.append((rel, json.dumps(item, ensure_ascii=False, separators=(",", ":"))))
        return rows

    @staticmethod
    def _index_snapshot(conn: sqlite3.Connection) -> dict[str, dict[str, Any]]:
        return {row["rel"]: json.loads(row["payload_json"])
                for row in conn.execute("SELECT rel, payload_json FROM image_index")}

    def load_image_index(self) -> dict[str, dict[str, Any]]:
        with self.connect_readonly() as conn:
            return self._index_snapshot(conn)

    def get_index_item(self, rel: str) -> dict[str, Any]:
        with self.connect_readonly() as conn:
            row = conn.execute("SELECT payload_json FROM image_index WHERE rel=?", (rel,)).fetchone()
            return json.loads(row["payload_json"]) if row else {}

    def update_image_index(self, items: dict[str, dict[str, Any]], removed: set[str] | None = None) -> None:
        if not items and not removed:
            return
        with self.connect(immediate=True) as conn:
            if removed:
                conn.executemany("DELETE FROM image_index WHERE rel=?", ((rel,) for rel in removed))
            conn.executemany(
                "INSERT OR REPLACE INTO image_index (rel, payload_json) VALUES (?, ?)",
                ((rel, json.dumps(item, ensure_ascii=False, separators=(",", ":"))) for rel, item in items.items()),
            )

    @staticmethod
    def _archive_index(source: Path) -> None:
        target = source.with_suffix(".json.migrated")
        if source.is_file() and not target.exists():
            try:
                source.replace(target)
            except OSError as exc:
                logger.warning({"event": "image_store_archive_failed", "path": str(source), "error": str(exc)})

    @staticmethod
    def _read_tasks_json_strict(path: Path) -> list[tuple[str, str, str, str, float, str]]:
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:
            raise ValueError(f"invalid tasks JSON: {path}: {exc}") from exc
        raw_items = raw.get("tasks") if isinstance(raw, dict) else raw
        if not isinstance(raw_items, list):
            raise ValueError(f"unexpected tasks JSON root structure: {path}")
        by_key: dict[tuple[str, str], tuple[str, str, str, str, float, str]] = {}
        for idx, item in enumerate(raw_items):
            if not isinstance(item, dict):
                raise ValueError(f"invalid task entry #{idx} in {path}: expected object")
            task_id = _clean(item.get("id"))
            owner_id = _clean(item.get("owner_id"))
            if not task_id or not owner_id:
                raise ValueError(f"invalid task entry #{idx} in {path}: missing id or owner_id")
            status = _clean(item.get("status")) or "error"
            updated_at = _clean(item.get("updated_at")) or _clean(item.get("created_at")) or _now_local_str()
            updated_ts = _parse_timestamp(item.get("updated_ts")) or _parse_timestamp(updated_at) or _parse_timestamp(item.get("created_ts"))
            normalized = {**item, "id": task_id, "owner_id": owner_id, "status": status, "updated_at": updated_at, "updated_ts": updated_ts}
            row = (
                owner_id,
                task_id,
                status,
                updated_at,
                updated_ts,
                json.dumps(normalized, ensure_ascii=False, separators=(",", ":")),
            )
            prev = by_key.get((owner_id, task_id))
            if prev is None or updated_ts >= prev[4]:
                by_key[(owner_id, task_id)] = row
        return list(by_key.values())

    @staticmethod
    def _read_conversations_json_strict(
        legacy_file: Path,
        conv_dir: Path,
    ) -> list[tuple[str, str, str, str, float, str, str, str]]:
        merged: dict[tuple[str, str], tuple[float, dict[str, Any]]] = {}

        def _merge(item: dict[str, Any], source_label: str) -> None:
            conv_id = _clean(item.get("id"))
            owner_id = _clean(item.get("owner_id"))
            if not conv_id or not owner_id:
                raise ValueError(f"invalid conversation entry in {source_label}: missing id or owner_id")
            ts = _parse_timestamp(item.get("updatedAt") or item.get("createdAt"))
            key = (owner_id, conv_id)
            prev = merged.get(key)
            if prev is None or ts >= prev[0]:
                merged[key] = (ts, {**item, "id": conv_id, "owner_id": owner_id})

        if legacy_file.is_file():
            try:
                raw = json.loads(legacy_file.read_text(encoding="utf-8"))
            except Exception as exc:
                raise ValueError(f"invalid legacy conversations JSON: {legacy_file}: {exc}") from exc
            raw_items = raw.get("conversations") if isinstance(raw, dict) else raw
            if not isinstance(raw_items, list):
                raise ValueError(f"unexpected legacy conversations JSON root: {legacy_file}")
            for idx, item in enumerate(raw_items):
                if not isinstance(item, dict):
                    raise ValueError(f"invalid conversation entry #{idx} in {legacy_file}: expected object")
                _merge(item, f"{legacy_file}#{idx}")

        if conv_dir.is_dir():
            for file in sorted(conv_dir.glob("*.json")):
                try:
                    raw = json.loads(file.read_text(encoding="utf-8"))
                except Exception as exc:
                    raise ValueError(f"invalid conversation JSON: {file}: {exc}") from exc
                if not isinstance(raw, dict):
                    raise ValueError(f"unexpected conversation JSON root: {file}")
                _merge(raw, str(file))

        return [build_conversation_row(owner_id, item) for (owner_id, _), (_, item) in merged.items()]

    @staticmethod
    def _read_tags_json_strict(path: Path) -> list[tuple[str, str]]:
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:
            raise ValueError(f"invalid tags JSON: {path}: {exc}") from exc
        if not isinstance(raw, dict):
            raise ValueError(f"unexpected tags JSON root: {path}")
        rows: list[tuple[str, str]] = []
        for rel, tags in raw.items():
            rel_key = _clean(rel)
            if not rel_key:
                raise ValueError(f"invalid tag key in {path}: empty relative path")
            if not isinstance(tags, list) or any(not isinstance(t, str) for t in tags):
                raise ValueError(f"invalid tags value for {rel_key} in {path}: expected list of strings")
            cleaned = list(dict.fromkeys(t.strip() for t in tags if t.strip()))
            if cleaned:
                rows.append((rel_key, json.dumps(cleaned, ensure_ascii=False, separators=(",", ":"))))
        return rows

    @staticmethod
    def _archive_json_sources(data_dir: Path) -> None:
        ImageSQLiteStore._archive_index(data_dir / "image_index.json")
        for source in (
            data_dir / "image_tasks.json",
            data_dir / "image_conversations.json",
            data_dir / "image_prompt_tasks.json",
            data_dir / "image_tags.json",
        ):
            if source.is_file():
                target = source.with_suffix(source.suffix + ".migrated")
                if not target.exists():
                    try:
                        source.replace(target)
                    except OSError as exc:
                        logger.warning({"event": "image_store_archive_failed", "path": str(source), "error": str(exc)})
        conv_dir = data_dir / "image_conversations"
        if conv_dir.is_dir():
            target_dir = data_dir / "image_conversations.migrated"
            if not target_dir.exists():
                try:
                    conv_dir.replace(target_dir)
                except OSError as exc:
                    logger.warning({"event": "image_store_archive_failed", "path": str(conv_dir), "error": str(exc)})

    # ------------------------------------------------------------------
    # Tasks CRUD
    # ------------------------------------------------------------------

    @staticmethod
    def _task_row(task: dict[str, Any]) -> tuple[str, str, str, str, float, str]:
        owner_id = _clean(task.get("owner_id")) or "anonymous"
        task_id = _clean(task.get("id"))
        status = _clean(task.get("status")) or "queued"
        updated_at = _clean(task.get("updated_at")) or _now_local_str()
        updated_ts = _parse_timestamp(task.get("updated_ts")) or _parse_timestamp(updated_at) or time.time()
        payload = {**task, "owner_id": owner_id, "id": task_id, "status": status, "updated_at": updated_at, "updated_ts": updated_ts}
        return (
            owner_id,
            task_id,
            status,
            updated_at,
            updated_ts,
            json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
        )

    def get_task(self, owner_id: str, task_id: str) -> dict[str, Any] | None:
        with self.connect_readonly() as conn:
            row = conn.execute(
                "SELECT payload_json FROM image_tasks WHERE owner_id = ? AND task_id = ?",
                (owner_id, task_id),
            ).fetchone()
            return json.loads(row["payload_json"]) if row is not None else None

    def get_tasks_by_ids(self, owner_id: str, task_ids: list[str]) -> dict[str, dict[str, Any]]:
        if not task_ids:
            return {}
        unique_ids = list(dict.fromkeys(task_ids))
        result: dict[str, dict[str, Any]] = {}
        chunk_size = 500
        with self.connect_readonly() as conn:
            for start in range(0, len(unique_ids), chunk_size):
                chunk = unique_ids[start : start + chunk_size]
                placeholders = ",".join("?" for _ in chunk)
                rows = conn.execute(
                    f"SELECT task_id, payload_json FROM image_tasks WHERE owner_id = ? AND task_id IN ({placeholders})",
                    [owner_id, *chunk],
                ).fetchall()
                for row in rows:
                    result[str(row["task_id"])] = json.loads(row["payload_json"])
        return result

    def list_owner_tasks(self, owner_id: str) -> list[dict[str, Any]]:
        with self.connect_readonly() as conn:
            rows = conn.execute(
                "SELECT payload_json FROM image_tasks WHERE owner_id = ? ORDER BY updated_at DESC",
                (owner_id,),
            ).fetchall()
            return [json.loads(row["payload_json"]) for row in rows]

    def insert_task_if_absent(self, task: dict[str, Any]) -> tuple[bool, dict[str, Any]]:
        row = self._task_row(task)
        owner_id, task_id = row[0], row[1]
        with self.connect(immediate=True) as conn:
            cur = conn.execute(
                """
                INSERT OR IGNORE INTO image_tasks
                    (owner_id, task_id, status, updated_at, updated_ts, payload_json)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                row,
            )
            if cur.rowcount > 0:
                return True, json.loads(row[5])
            existing = conn.execute(
                "SELECT payload_json FROM image_tasks WHERE owner_id = ? AND task_id = ?",
                (owner_id, task_id),
            ).fetchone()
            return False, json.loads(existing["payload_json"]) if existing is not None else json.loads(row[5])

    def insert_tasks_batch_if_absent(
        self, tasks: list[dict[str, Any]], *, conn: sqlite3.Connection | None = None,
    ) -> list[tuple[bool, dict[str, Any]]]:
        if not tasks:
            return []
        outcomes: list[tuple[bool, dict[str, Any]]] = []
        transaction = nullcontext(conn) if conn is not None else self.connect(immediate=True)
        with transaction as conn:
            for task in tasks:
                row = self._task_row(task)
                cur = conn.execute(
                    """
                    INSERT OR IGNORE INTO image_tasks
                        (owner_id, task_id, status, updated_at, updated_ts, payload_json)
                    VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    row,
                )
                if cur.rowcount > 0:
                    outcomes.append((True, json.loads(row[5])))
                else:
                    existing = conn.execute(
                        "SELECT payload_json FROM image_tasks WHERE owner_id = ? AND task_id = ?",
                        (row[0], row[1]),
                    ).fetchone()
                    outcomes.append(
                        (False, json.loads(existing["payload_json"]) if existing is not None else json.loads(row[5]))
                    )
        return outcomes

    def upsert_task(self, task: dict[str, Any]) -> None:
        row = self._task_row(task)
        with self.connect(immediate=True) as conn:
            conn.execute(
                """
                INSERT OR REPLACE INTO image_tasks
                    (owner_id, task_id, status, updated_at, updated_ts, payload_json)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                row,
            )

    def update_task_if_not_cancelled(self, task: dict[str, Any]) -> bool:
        """仅在库中存在该任务且未被标记为 cancelled 时写入终态，记录缺失不无条件重插。"""
        row = self._task_row(task)
        owner_id, task_id = row[0], row[1]
        with self.connect(immediate=True) as conn:
            existing = conn.execute(
                "SELECT payload_json FROM image_tasks WHERE owner_id = ? AND task_id = ?",
                (owner_id, task_id),
            ).fetchone()
            if existing is None:
                return False
            current = json.loads(existing["payload_json"])
            if isinstance(current, dict) and current.get("cancelled"):
                return False
            conn.execute(
                """
                UPDATE image_tasks
                SET status = ?, updated_at = ?, updated_ts = ?, payload_json = ?
                WHERE owner_id = ? AND task_id = ?
                """,
                (row[2], row[3], row[4], row[5], owner_id, task_id),
            )
            self._sync_terminal_tasks(conn, [task])
            return True

    def cancel_tasks_batch(self, tasks: list[dict[str, Any]]) -> None:
        if not tasks:
            return
        rows = [self._task_row(task) for task in tasks]
        with self.connect(immediate=True) as conn:
            conn.executemany(
                """
                INSERT OR REPLACE INTO image_tasks
                    (owner_id, task_id, status, updated_at, updated_ts, payload_json)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                rows,
            )

            self._sync_terminal_tasks(conn, tasks)

    def _sync_terminal_tasks(self, conn: sqlite3.Connection, tasks: list[dict[str, Any]]) -> None:
        for (owner, cid), slots in terminal_groups(tasks):
            conv = self.read_conversation(conn, owner, cid)
            if conv and apply_terminal_tasks(conv, slots, _now_iso_utc()):
                self.write_conversation(conn, owner, conv)

    def recover_unfinished_tasks(self, error_message: str) -> int:
        now_iso = _now_local_str()
        now_ts = time.time()
        changed = []
        with self.connect(immediate=True) as conn:
            rows = conn.execute(
                "SELECT owner_id, task_id, payload_json FROM image_tasks WHERE status IN ('queued', 'running')"
            ).fetchall()
            for row in rows:
                task = json.loads(row["payload_json"])
                task["status"] = "error"
                task["error"] = error_message
                task["updated_at"] = now_iso
                task["updated_ts"] = now_ts
                conn.execute(
                    """
                    UPDATE image_tasks
                    SET status = 'error', updated_at = ?, updated_ts = ?, payload_json = ?
                    WHERE owner_id = ? AND task_id = ?
                    """,
                    (
                        now_iso,
                        now_ts,
                        json.dumps(task, ensure_ascii=False, separators=(",", ":")),
                        row["owner_id"],
                        row["task_id"],
                    ),
                )
                changed.append(task)
            self._sync_terminal_tasks(conn, changed)
        return len(changed)

    def cleanup_expired_tasks(self, cutoff_ts: float) -> int:
        with self.connect(immediate=True) as conn:
            cur = conn.execute(
                "DELETE FROM image_tasks WHERE status IN ('success', 'error') AND updated_ts < ?",
                (cutoff_ts,),
            )
            return cur.rowcount

    # ------------------------------------------------------------------
    # Conversations CRUD
    # ------------------------------------------------------------------

    def list_conversation_summaries(self, owner_id: str) -> list[dict[str, Any]]:
        with self.connect_readonly() as conn:
            rows = conn.execute(
                "SELECT summary_json FROM image_conversations WHERE owner_id = ? ORDER BY updated_ts DESC",
                (owner_id,),
            ).fetchall()
            return [json.loads(row["summary_json"]) for row in rows]

    def get_conversation(self, owner_id: str, conversation_id: str) -> dict[str, Any] | None:
        with self.connect_readonly() as conn:
            return self.read_conversation(conn, owner_id, conversation_id)

    def iter_owner_conversations(self, owner_id: str) -> Iterator[dict[str, Any]]:
        """游标流式遍历单个用户的会话，避免一次性 fetchall 造成内存峰值。"""
        with self.connect_readonly() as conn:
            cur = conn.execute(
                "SELECT payload_json FROM image_conversations WHERE owner_id = ? ORDER BY updated_ts DESC",
                (owner_id,),
            )
            for row in cur:
                yield json.loads(row["payload_json"])

    def iter_all_conversations(self, conversation_id: str = "") -> Iterator[tuple[str, dict[str, Any]]]:
        """游标流式遍历全部（或指定）会话，供管理员图库规则匹配使用。"""
        target_id = _clean(conversation_id)
        with self.connect_readonly() as conn:
            if target_id:
                cur = conn.execute(
                    "SELECT owner_id, payload_json FROM image_conversations WHERE conversation_id = ? ORDER BY updated_ts DESC",
                    (target_id,),
                )
            else:
                cur = conn.execute(
                    "SELECT owner_id, payload_json FROM image_conversations ORDER BY updated_ts DESC",
                )
            for row in cur:
                yield row["owner_id"], json.loads(row["payload_json"])

    def cleanup_owner_conversations(self, owner_id: str, planner: Any) -> dict[str, Any]:
        """在单个写事务内读取、复核并原子提交跨会话失败清理。"""
        with self.connect(immediate=True) as conn:
            rows = conn.execute(
                "SELECT conversation_id, payload_json FROM image_conversations WHERE owner_id = ? ORDER BY updated_ts DESC",
                (owner_id,),
            ).fetchall()
            conversations = [json.loads(row["payload_json"]) for row in rows]
            plan = planner(conversations)
            for conv in plan["updated_conversations"]:
                self.write_conversation(conn, owner_id, conv)
            return plan["summary"]

    @staticmethod
    def read_conversation(conn: sqlite3.Connection, owner: str, cid: str) -> dict[str, Any] | None:
        row = conn.execute(
            "SELECT payload_json FROM image_conversations WHERE owner_id=? AND conversation_id=?", (owner, cid)
        ).fetchone()
        return json.loads(row["payload_json"]) if row else None

    @staticmethod
    def write_conversation(conn: sqlite3.Connection, owner: str, conv: dict[str, Any], *, create: bool = False) -> None:
        row = build_conversation_row(owner, conv)
        if create:
            conn.execute(
                """INSERT INTO image_conversations
                   (owner_id, conversation_id, title, updated_at, updated_ts, summary_json, refs_json, payload_json)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""", row,
            )
        else:
            conn.execute(
                """UPDATE image_conversations
                   SET title=?, updated_at=?, updated_ts=?, summary_json=?, refs_json=?, payload_json=?
                   WHERE owner_id=? AND conversation_id=?""", (*row[2:], *row[:2]),
            )

    def save_conversations(
        self, owner_id: str, conversations: list[dict[str, Any]], *, create_only: bool = False,
    ) -> int:
        saved = 0
        with self.connect(immediate=True) as conn:
            for raw in conversations:
                if not isinstance(raw, dict):
                    continue
                conv_id = _clean(raw.get("id"))
                if not conv_id:
                    continue
                if create_only:
                    try:
                        self.write_conversation(conn, owner_id, raw, create=True)
                    except sqlite3.IntegrityError as exc:
                        if exc.sqlite_errorcode != sqlite3.SQLITE_CONSTRAINT_PRIMARYKEY:
                            raise
                        raise ConversationAlreadyExistsError("会话 ID 已存在") from exc
                    saved += 1
                    continue
                # 置顶和封面独立更新，旧标签页的全量保存不能覆盖它们。
                existing = conn.execute(
                    "SELECT summary_json FROM image_conversations WHERE owner_id=? AND conversation_id=?",
                    (owner_id, conv_id),
                ).fetchone()
                metadata = json.loads(existing["summary_json"]) if existing else {}
                incoming = {**raw, **{key: metadata[key] for key in ("pinned", "cover") if key in metadata}}
                row = build_conversation_row(owner_id, incoming)
                cur = conn.execute(
                    """
                    INSERT INTO image_conversations
                        (owner_id, conversation_id, title, updated_at, updated_ts, summary_json, refs_json, payload_json)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(owner_id, conversation_id) DO UPDATE SET
                        title = excluded.title,
                        updated_at = excluded.updated_at,
                        updated_ts = excluded.updated_ts,
                        summary_json = excluded.summary_json,
                        refs_json = excluded.refs_json,
                        payload_json = excluded.payload_json
                    WHERE excluded.updated_ts >= image_conversations.updated_ts
                    """,
                    row,
                )
                if cur.rowcount > 0:
                    saved += 1
        return saved

    def patch_conversation_turns(
        self,
        owner_id: str,
        conversation_id: str,
        turns: list[dict[str, Any]],
        *,
        updated_at: str = "",
        delete_turn_ids: list[str] | None = None,
        model: str | None = None,
        allow_create_turns: bool = True,
    ) -> bool:
        with self.connect(immediate=True) as conn:
            current = self.read_conversation(conn, owner_id, conversation_id)
            if current is None:
                return False
            updated = patch_turns(current, turns, delete_turn_ids, allow_create_turns, model,
                                  _clean(updated_at) or _now_iso_utc())
            self.write_conversation(conn, owner_id, updated)
            return True

    def update_conversation_card(self, owner_id: str, conversation_id: str, changes: dict[str, Any]) -> dict[str, Any] | None:
        with self.connect(immediate=True) as conn:
            row = conn.execute(
                "SELECT payload_json FROM image_conversations WHERE owner_id=? AND conversation_id=?",
                (owner_id, conversation_id),
            ).fetchone()
            if row is None:
                return None
            current = json.loads(row["payload_json"])
            summary = update_card(current, changes)
            conn.execute(
                "UPDATE image_conversations SET payload_json=?, summary_json=? WHERE owner_id=? AND conversation_id=?",
                (json.dumps({**current, **changes}, ensure_ascii=False, separators=(",", ":")),
                 json.dumps(summary, ensure_ascii=False, separators=(",", ":")), owner_id, conversation_id),
            )
            return summary

    def rename_conversation(self, owner_id: str, conversation_id: str, title: str) -> bool:
        with self.connect(immediate=True) as conn:
            row = conn.execute(
                "SELECT payload_json FROM image_conversations WHERE owner_id = ? AND conversation_id = ?",
                (owner_id, conversation_id),
            ).fetchone()
            if row is None:
                return False
            current = json.loads(row["payload_json"])
            current["title"] = _clean(title)
            current["updatedAt"] = _now_iso_utc()
            updated_row = build_conversation_row(owner_id, current)
            conn.execute(
                """
                UPDATE image_conversations
                SET title = ?, updated_at = ?, updated_ts = ?, summary_json = ?, refs_json = ?, payload_json = ?
                WHERE owner_id = ? AND conversation_id = ?
                """,
                (
                    updated_row[2],
                    updated_row[3],
                    updated_row[4],
                    updated_row[5],
                    updated_row[6],
                    updated_row[7],
                    owner_id,
                    conversation_id,
                ),
            )
            return True

    @staticmethod
    def _check_active(conn: sqlite3.Connection, owner: str, cid: str | None = None) -> None:
        active = conn.execute(
            "SELECT payload_json FROM image_tasks WHERE owner_id=? AND status IN ('queued', 'running')", (owner,)
        )
        query = "SELECT payload_json FROM image_conversations WHERE owner_id=?"
        rows = conn.execute(query, (owner,)) if cid is None else conn.execute(
            query + " AND conversation_id=?", (owner, cid)
        )
        check_active_tasks((json.loads(row[0]) for row in rows), (json.loads(row[0]) for row in active))

    def delete_conversation(self, owner_id: str, conversation_id: str) -> bool:
        with self.connect(immediate=True) as conn:
            self._check_active(conn, owner_id, conversation_id)
            cur = conn.execute(
                "DELETE FROM image_conversations WHERE owner_id = ? AND conversation_id = ?",
                (owner_id, conversation_id),
            )
            return cur.rowcount > 0

    def clear_conversations(self, owner_id: str) -> int:
        with self.connect(immediate=True) as conn:
            self._check_active(conn, owner_id)
            cur = conn.execute(
                "DELETE FROM image_conversations WHERE owner_id = ?",
                (owner_id,),
            )
            return cur.rowcount

    @contextmanager
    def locked_conversation_refs(self) -> Iterator[list[dict[str, Any]]]:
        """禁止会话写入，直到本批文件删除完毕。"""
        with self.connect(immediate=True) as conn:
            yield [json.loads(row["refs_json"]) for row in conn.execute("SELECT refs_json FROM image_conversations")]

    def list_conversation_refs_rows(self, conversation_id: str = "") -> list[dict[str, Any]]:
        with self.connect_readonly() as conn:
            if conversation_id:
                rows = conn.execute(
                    """
                    SELECT owner_id, conversation_id, title, updated_at, refs_json
                    FROM image_conversations
                    WHERE conversation_id = ?
                    """,
                    (conversation_id,),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT owner_id, conversation_id, title, updated_at, refs_json FROM image_conversations"
                ).fetchall()
        result: list[dict[str, Any]] = []
        for row in rows:
            refs = json.loads(row["refs_json"])
            result.append({
                "owner_id": str(row["owner_id"]),
                "conversation_id": str(row["conversation_id"]),
                "title": str(row["title"]),
                "updated_at": str(row["updated_at"]),
                "refs": refs if isinstance(refs, dict) else {},
            })
        return result

    def mark_images_removed(self, wanted: set[str], only_conversation: str = "") -> int:
        if not wanted:
            return 0
        marked = 0
        with self.connect(immediate=True) as conn:
            # 在同一个 BEGIN IMMEDIATE 事务内扫描 refs_json 并更新命中的会话，并在拿到写锁后取时间戳
            if only_conversation:
                ref_rows = conn.execute(
                    "SELECT owner_id, conversation_id, refs_json FROM image_conversations WHERE conversation_id = ?",
                    (only_conversation,),
                ).fetchall()
            else:
                ref_rows = conn.execute(
                    "SELECT owner_id, conversation_id, refs_json FROM image_conversations"
                ).fetchall()
            candidates: list[tuple[str, str]] = []
            for r in ref_rows:
                refs = json.loads(r["refs_json"])
                results = refs.get("results") if isinstance(refs, dict) else None
                if results and any(rel in wanted for rel in results):
                    candidates.append((str(r["owner_id"]), str(r["conversation_id"])))
            if not candidates:
                return 0

            now_iso = _now_iso_utc()
            for owner_id, conv_id in candidates:
                row = conn.execute(
                    "SELECT payload_json FROM image_conversations WHERE owner_id = ? AND conversation_id = ?",
                    (owner_id, conv_id),
                ).fetchone()
                if row is None:
                    continue
                item = json.loads(row["payload_json"])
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
                            "error": "图片已在图片管理中删除",
                        })
                        marked += 1
                        changed = True
                    next_turns.append({**turn, "images": next_images} if next_images != images else turn)
                if not changed:
                    continue
                updated = {**item, "turns": next_turns, "updatedAt": now_iso}
                updated_row = build_conversation_row(owner_id, updated)
                conn.execute(
                    """
                    UPDATE image_conversations
                    SET title = ?, updated_at = ?, updated_ts = ?, summary_json = ?, refs_json = ?, payload_json = ?
                    WHERE owner_id = ? AND conversation_id = ?
                    """,
                    (
                        updated_row[2],
                        updated_row[3],
                        updated_row[4],
                        updated_row[5],
                        updated_row[6],
                        updated_row[7],
                        owner_id,
                        conv_id,
                    ),
                )
        return marked

    # ------------------------------------------------------------------
    # Tags CRUD
    # ------------------------------------------------------------------

    def load_all_tags(self) -> dict[str, list[str]]:
        result: dict[str, list[str]] = {}
        with self.connect_readonly() as conn:
            rows = conn.execute("SELECT rel, tags_json FROM image_tags").fetchall()
            for row in rows:
                tags = json.loads(row["tags_json"])
                if isinstance(tags, list) and tags:
                    result[str(row["rel"])] = [str(t) for t in tags]
        return result

    def get_tags(self, rel: str) -> list[str]:
        with self.connect_readonly() as conn:
            row = conn.execute("SELECT tags_json FROM image_tags WHERE rel = ?", (rel,)).fetchone()
            if row is None:
                return []
            tags = json.loads(row["tags_json"])
            return [str(t) for t in tags] if isinstance(tags, list) else []

    def get_tags_many(self, rels: list[str]) -> dict[str, list[str]]:
        if not rels:
            return {}
        unique_rels = list(dict.fromkeys(rels))
        result: dict[str, list[str]] = {}
        chunk_size = 500
        with self.connect_readonly() as conn:
            for start in range(0, len(unique_rels), chunk_size):
                chunk = unique_rels[start : start + chunk_size]
                placeholders = ",".join("?" for _ in chunk)
                rows = conn.execute(
                    f"SELECT rel, tags_json FROM image_tags WHERE rel IN ({placeholders})",
                    chunk,
                ).fetchall()
                for row in rows:
                    tags = json.loads(row["tags_json"])
                    if isinstance(tags, list) and tags:
                        result[str(row["rel"])] = [str(t) for t in tags]
        return result

    def set_tags(self, rel: str, tags: list[str]) -> list[str]:
        cleaned = list(dict.fromkeys(t.strip() for t in tags if t.strip()))
        with self.connect(immediate=True) as conn:
            if cleaned:
                conn.execute(
                    "INSERT OR REPLACE INTO image_tags (rel, tags_json) VALUES (?, ?)",
                    (rel, json.dumps(cleaned, ensure_ascii=False, separators=(",", ":"))),
                )
            else:
                conn.execute("DELETE FROM image_tags WHERE rel = ?", (rel,))
        return cleaned

    def toggle_tag_atomic(self, rel: str, tag: str, enabled: bool) -> list[str]:
        """在单个 BEGIN IMMEDIATE 事务内切换单个标签（如收藏），避免与标签编辑互相覆盖。"""
        with self.connect(immediate=True) as conn:
            row = conn.execute("SELECT tags_json FROM image_tags WHERE rel = ?", (rel,)).fetchone()
            current = json.loads(row["tags_json"]) if row is not None else []
            tags = [str(t).strip() for t in current if str(t).strip() and str(t).strip() != tag]
            if enabled:
                tags.append(tag)
            if tags:
                conn.execute(
                    "INSERT OR REPLACE INTO image_tags (rel, tags_json) VALUES (?, ?)",
                    (rel, json.dumps(tags, ensure_ascii=False, separators=(",", ":"))),
                )
            else:
                conn.execute("DELETE FROM image_tags WHERE rel = ?", (rel,))
            return tags

    def add_tags_many(self, paths: set[str], tags: list[str]) -> int:
        """在单个 BEGIN IMMEDIATE 事务内给多张图片批量追加标签，保留原有标签并去重，返回实际新增打标的图片数。"""
        cleaned_tags = list(dict.fromkeys(str(t).strip() for t in tags if str(t).strip()))
        cleaned_paths = [str(p).strip() for p in paths if str(p).strip()]
        if not cleaned_tags or not cleaned_paths:
            return 0
        updated = 0
        with self.connect(immediate=True) as conn:
            existing: dict[str, list[str]] = {}
            chunk_size = 500
            for start in range(0, len(cleaned_paths), chunk_size):
                chunk = cleaned_paths[start : start + chunk_size]
                placeholders = ",".join("?" for _ in chunk)
                rows = conn.execute(
                    f"SELECT rel, tags_json FROM image_tags WHERE rel IN ({placeholders})",
                    chunk,
                ).fetchall()
                for row in rows:
                    parsed = json.loads(row["tags_json"])
                    if isinstance(parsed, list):
                        existing[str(row["rel"])] = [str(t).strip() for t in parsed if str(t).strip()]
            to_write: list[tuple[str, str]] = []
            for rel in cleaned_paths:
                current = list(dict.fromkeys(existing.get(rel, [])))
                merged = list(dict.fromkeys([*current, *cleaned_tags]))
                if len(merged) == len(current):
                    continue
                to_write.append((rel, json.dumps(merged, ensure_ascii=False, separators=(",", ":"))))
                updated += 1
            if to_write:
                conn.executemany(
                    "INSERT OR REPLACE INTO image_tags (rel, tags_json) VALUES (?, ?)",
                    to_write,
                )
        return updated

    def replace_all_tags(self, data: dict[str, list[str]]) -> None:
        rows: list[tuple[str, str]] = []
        for rel, tags in data.items():
            cleaned = list(dict.fromkeys(str(t).strip() for t in tags if str(t).strip()))
            if cleaned:
                rows.append((rel, json.dumps(cleaned, ensure_ascii=False, separators=(",", ":"))))
        with self.connect(immediate=True) as conn:
            conn.execute("DELETE FROM image_tags")
            if rows:
                conn.executemany("INSERT INTO image_tags (rel, tags_json) VALUES (?, ?)", rows)

    def remove_tags(self, rel: str) -> None:
        self.remove_tags_many({rel})

    def remove_tags_many(self, paths: set[str]) -> None:
        with self.connect(immediate=True) as conn:
            conn.executemany("DELETE FROM image_tags WHERE rel = ?", ((rel,) for rel in paths))

    def delete_tag(self, tag: str) -> int:
        count = 0
        with self.connect(immediate=True) as conn:
            rows = conn.execute("SELECT rel, tags_json FROM image_tags").fetchall()
            for row in rows:
                tags = json.loads(row["tags_json"])
                if not isinstance(tags, list):
                    continue
                cleaned = [str(t).strip() for t in tags if str(t).strip()]
                if tag not in cleaned:
                    continue
                next_tags = list(dict.fromkeys(t for t in cleaned if t != tag))
                if next_tags:
                    conn.execute(
                        "UPDATE image_tags SET tags_json = ? WHERE rel = ?",
                        (json.dumps(next_tags, ensure_ascii=False, separators=(",", ":")), row["rel"]),
                    )
                else:
                    conn.execute("DELETE FROM image_tags WHERE rel = ?", (row["rel"],))
                count += 1
        return count

    def rename_tag(self, old_tag: str, new_tag: str) -> int:
        """在单个 BEGIN IMMEDIATE 事务内重命名标签；目标标签已存在时自动合并去重。"""
        old_name = str(old_tag or "").strip()
        new_name = str(new_tag or "").strip()
        if not old_name or not new_name or old_name == new_name:
            return 0
        count = 0
        with self.connect(immediate=True) as conn:
            rows = conn.execute("SELECT rel, tags_json FROM image_tags").fetchall()
            for row in rows:
                tags = json.loads(row["tags_json"])
                if not isinstance(tags, list):
                    continue
                cleaned = [str(t).strip() for t in tags if str(t).strip()]
                if old_name not in cleaned:
                    continue
                next_tags = list(dict.fromkeys(new_name if t == old_name else t for t in cleaned))
                conn.execute(
                    "UPDATE image_tags SET tags_json = ? WHERE rel = ?",
                    (json.dumps(next_tags, ensure_ascii=False, separators=(",", ":")), row["rel"]),
                )
                count += 1
        return count

    def get_all_tag_counts(self) -> list[dict[str, object]]:
        counts: dict[str, int] = {}
        with self.connect_readonly() as conn:
            rows = conn.execute("SELECT tags_json FROM image_tags").fetchall()
            for row in rows:
                tags = json.loads(row["tags_json"])
                if not isinstance(tags, list):
                    continue
                unique_tags = {str(t).strip() for t in tags if str(t).strip()}
                for name in unique_tags:
                    counts[name] = counts.get(name, 0) + 1
        ordered = sorted(
            counts.items(),
            key=lambda item: (0 if item[0] == "收藏" else 1, -item[1], item[0].casefold(), item[0]),
        )
        return [{"tag": name, "count": count} for name, count in ordered]

    def get_all_tag_names(self) -> list[str]:
        return [str(item["tag"]) for item in self.get_all_tag_counts()]


_default_store: ImageSQLiteStore | None = None


def get_image_sqlite_store(db_path: Path | None = None) -> ImageSQLiteStore:
    global _default_store
    if db_path is not None:
        return ImageSQLiteStore(db_path)
    if _default_store is None:
        _default_store = ImageSQLiteStore(DEFAULT_DB_PATH)
    return _default_store
