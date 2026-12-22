from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from services.config import DATA_DIR, config
from utils.log import logger

SCHEMA_VERSION = "1"
DEFAULT_DB_PATH = DATA_DIR / "image_store.db"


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


def _rel_from_public_url(value: object) -> str:
    from urllib.parse import urlsplit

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


def compute_conversation_summary(item: dict[str, Any]) -> dict[str, Any]:
    turns = item.get("turns") if isinstance(item.get("turns"), list) else []
    queued = 0
    running = 0
    for turn in turns:
        if not isinstance(turn, dict) or turn.get("resultsDeleted"):
            continue
        status = _clean(turn.get("status"))
        if status == "queued":
            queued += 1
        elif status == "generating":
            running += 1
    return {
        "id": _clean(item.get("id")),
        "title": _clean(item.get("title")),
        "model": _clean(item.get("model")),
        "createdAt": _clean(item.get("createdAt")),
        "updatedAt": _clean(item.get("updatedAt")),
        "turnCount": len(turns),
        "stats": {"queued": queued, "running": running},
    }


def compute_conversation_refs(item: dict[str, Any]) -> dict[str, list[str]]:
    turns = item.get("turns") if isinstance(item.get("turns"), list) else []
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
            rel = _rel_from_public_url(image.get("url"))
            if rel:
                results.append(rel)
        for field, target in (("referenceImages", references), ("maskImages", masks)):
            refs = turn.get(field) if isinstance(turn.get(field), list) else []
            for image in refs:
                if not isinstance(image, dict):
                    continue
                rel = _rel_from_public_url(image.get("url"))
                if rel:
                    target.append(rel)
    return {
        "results": results,
        "references": references,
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
    """生图流水数据（任务 / 会话 / 标签）的轻量 SQLite 存储层。"""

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

                CREATE TABLE IF NOT EXISTS image_tags (
                    rel       TEXT PRIMARY KEY NOT NULL,
                    tags_json TEXT NOT NULL
                );
                """
            )
            conn.execute(
                "INSERT OR IGNORE INTO image_store_meta (key, value) VALUES ('schema_version', ?)",
                (SCHEMA_VERSION,),
            )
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

    def is_empty(self) -> bool:
        with self.connect_readonly() as conn:
            for table in ("image_tasks", "image_conversations", "image_tags"):
                row = conn.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone()
                if row is not None:
                    return False
            return True

    def ensure_migrated_from_json(self, data_dir: Path = DATA_DIR, *, archive_sources: bool = True) -> dict[str, int] | None:
        """首次启用 SQLite 时从现有 JSON 文件原子导入；已完成则直接跳过。"""
        if self.get_meta("json_import_completed") == "1":
            return None
        stats = self.import_from_json_dir(data_dir, replace=False, mark_completed=True)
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
    ) -> dict[str, int]:
        """将目录中的 image_tasks / image_conversations / image_tags JSON 事务导入 SQLite。

        - replace=False 且库非空时拒绝覆盖（首次迁移表本应为空）。
        - replace=True 时仅覆盖源目录中实际存在的组件，缺失组件保持原样。
        - 遇到损坏 JSON 或记录级结构错误（缺主键/类型非法）直接抛异常中止，避免静默丢数据。
        """
        source_dir = Path(source_dir)
        if require_source and not source_dir.is_dir():
            raise FileNotFoundError(f"source directory not found: {source_dir}")
        tasks_file = source_dir / "image_tasks.json"
        conv_legacy_file = source_dir / "image_conversations.json"
        conv_dir = source_dir / "image_conversations"
        tags_file = source_dir / "image_tags.json"

        has_tasks_source = tasks_file.is_file()
        has_conv_source = conv_legacy_file.is_file() or (conv_dir.is_dir() and any(conv_dir.glob("*.json")))
        has_tags_source = tags_file.is_file()
        if require_source and not (has_tasks_source or has_conv_source or has_tags_source):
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

        now_iso = _now_iso_utc()
        with self.connect(immediate=True) as conn:
            if not replace:
                for table in ("image_tasks", "image_conversations", "image_tags"):
                    if conn.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone() is not None:
                        raise RuntimeError("target SQLite database is not empty; pass replace=True to overwrite")

            if has_tasks_source:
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

            if has_conv_source:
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

            if has_tags_source:
                if replace:
                    conn.execute("DELETE FROM image_tags")
                conn.executemany(
                    "INSERT OR REPLACE INTO image_tags (rel, tags_json) VALUES (?, ?)",
                    tag_rows,
                )

            if mark_completed:
                conn.execute(
                    "INSERT OR REPLACE INTO image_store_meta (key, value) VALUES ('json_import_completed', '1')"
                )
                conn.execute(
                    "INSERT OR REPLACE INTO image_store_meta (key, value) VALUES ('json_import_completed_at', ?)",
                    (now_iso,),
                )

        return {
            "tasks": len(tasks_rows),
            "conversations": len(conv_rows),
            "tags": len(tag_rows),
        }

    def export_to_json_dir(self, output_dir: Path) -> dict[str, int]:
        """将 SQLite 中的三张表导出为标准 JSON 文件结构（默认拒绝非空目录，先写临时目录再发布）。"""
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
        }

    def export_snapshot(
        self,
        *,
        include_tasks: bool = True,
        include_conversations: bool = True,
        include_tags: bool = True,
    ) -> dict[str, Any]:
        """在同一只读事务中导出逻辑快照，保证三张表处于同一时间点。"""
        tasks: list[dict[str, Any]] = []
        conversations: list[dict[str, Any]] = []
        tags: dict[str, list[str]] = {}
        with self.connect_readonly() as conn:
            if include_tasks:
                rows = conn.execute(
                    "SELECT payload_json FROM image_tasks ORDER BY updated_at DESC"
                ).fetchall()
                for row in rows:
                    item = json.loads(row["payload_json"])
                    if isinstance(item, dict):
                        tasks.append(item)
            if include_conversations:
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
        return {
            "tasks": tasks,
            "conversations": conversations,
            "tags": tags,
        }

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
        for source in (
            data_dir / "image_tasks.json",
            data_dir / "image_conversations.json",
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

    def insert_tasks_batch_if_absent(self, tasks: list[dict[str, Any]]) -> list[tuple[bool, dict[str, Any]]]:
        if not tasks:
            return []
        outcomes: list[tuple[bool, dict[str, Any]]] = []
        with self.connect(immediate=True) as conn:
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

    def recover_unfinished_tasks(self, error_message: str) -> int:
        now_iso = _now_local_str()
        now_ts = time.time()
        changed = 0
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
                changed += 1
        return changed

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
            row = conn.execute(
                "SELECT payload_json FROM image_conversations WHERE owner_id = ? AND conversation_id = ?",
                (owner_id, conversation_id),
            ).fetchone()
            return json.loads(row["payload_json"]) if row is not None else None

    def save_conversations(self, owner_id: str, conversations: list[dict[str, Any]]) -> int:
        saved = 0
        with self.connect(immediate=True) as conn:
            for raw in conversations:
                if not isinstance(raw, dict):
                    continue
                conv_id = _clean(raw.get("id"))
                if not conv_id:
                    continue
                row = build_conversation_row(owner_id, raw)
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
    ) -> bool:
        """按 turn.id 增量合并更新/追加/删除轮次，避免每次出图上传整份数 MB 会话。"""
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
        if not incoming_by_id and not delete_set:
            return False

        with self.connect(immediate=True) as conn:
            row = conn.execute(
                "SELECT payload_json FROM image_conversations WHERE owner_id = ? AND conversation_id = ?",
                (owner_id, conversation_id),
            ).fetchone()
            if row is None:
                return False
            current = json.loads(row["payload_json"])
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

            next_updated_at = _clean(updated_at) or _now_iso_utc()
            updated = {**current, "turns": next_turns, "updatedAt": next_updated_at}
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
                    conversation_id,
                ),
            )
            return True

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

    def delete_conversation(self, owner_id: str, conversation_id: str) -> bool:
        with self.connect(immediate=True) as conn:
            cur = conn.execute(
                "DELETE FROM image_conversations WHERE owner_id = ? AND conversation_id = ?",
                (owner_id, conversation_id),
            )
            return cur.rowcount > 0

    def clear_conversations(self, owner_id: str) -> int:
        with self.connect(immediate=True) as conn:
            cur = conn.execute(
                "DELETE FROM image_conversations WHERE owner_id = ?",
                (owner_id,),
            )
            return cur.rowcount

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
                        rel = _rel_from_public_url(image.get("url"))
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
        with self.connect(immediate=True) as conn:
            conn.execute("DELETE FROM image_tags WHERE rel = ?", (rel,))

    def delete_tag(self, tag: str) -> int:
        count = 0
        with self.connect(immediate=True) as conn:
            rows = conn.execute("SELECT rel, tags_json FROM image_tags").fetchall()
            for row in rows:
                tags = json.loads(row["tags_json"])
                if not isinstance(tags, list) or tag not in tags:
                    continue
                next_tags = [str(t) for t in tags if str(t) != tag]
                if next_tags:
                    conn.execute(
                        "UPDATE image_tags SET tags_json = ? WHERE rel = ?",
                        (json.dumps(next_tags, ensure_ascii=False, separators=(",", ":")), row["rel"]),
                    )
                else:
                    conn.execute("DELETE FROM image_tags WHERE rel = ?", (row["rel"],))
                count += 1
        return count

    def get_all_tag_names(self) -> list[str]:
        seen: set[str] = set()
        result: list[str] = []
        with self.connect_readonly() as conn:
            rows = conn.execute("SELECT tags_json FROM image_tags").fetchall()
            for row in rows:
                tags = json.loads(row["tags_json"])
                if not isinstance(tags, list):
                    continue
                for t in tags:
                    name = str(t).strip()
                    if name and name not in seen:
                        seen.add(name)
                        result.append(name)
        return result


_default_store: ImageSQLiteStore | None = None


def get_image_sqlite_store(db_path: Path | None = None) -> ImageSQLiteStore:
    global _default_store
    if db_path is not None:
        return ImageSQLiteStore(db_path)
    if _default_store is None:
        _default_store = ImageSQLiteStore(DEFAULT_DB_PATH)
    return _default_store
