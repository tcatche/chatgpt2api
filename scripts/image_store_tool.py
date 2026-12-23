from __future__ import annotations

import argparse
import sys
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from services.image_sqlite_store import DEFAULT_DB_PATH, ImageSQLiteStore


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="离线转换/恢复工具：在 JSON 目录与 SQLite image_store.db 之间双向导入导出（请在停服状态下执行覆盖恢复）。",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    import_parser = subparsers.add_parser("import", help="将 JSON 目录（或解压后的备份 data 目录）导入 SQLite")
    import_parser.add_argument("--source", required=True, help="源 JSON 目录路径，例如 data 或 backup/data")
    import_parser.add_argument("--db", default=str(DEFAULT_DB_PATH), help="目标 SQLite 数据库路径")
    import_parser.add_argument(
        "--replace",
        action="store_true",
        help="允许覆盖非空 SQLite 中对应组件的数据（仅覆盖源目录存在的组件）",
    )

    export_parser = subparsers.add_parser("export", help="将 SQLite 数据反向导出为标准 JSON 文件目录")
    export_parser.add_argument("--output", required=True, help="输出目录路径（建议使用空目录避免旧分文件残留）")
    export_parser.add_argument("--db", default=str(DEFAULT_DB_PATH), help="源 SQLite 数据库路径")

    args = parser.parse_args(argv)

    if args.command == "import":
        store = ImageSQLiteStore(Path(args.db), create_if_missing=True)
        stats = store.import_from_json_dir(
            Path(args.source),
            replace=bool(args.replace),
            mark_completed=True,
            require_source=True,
        )
        print(
            f"Import completed into {store.path}: "
            f"tasks={stats['tasks']}, conversations={stats['conversations']}, tags={stats['tags']}, index={stats['index']}"
        )
        return 0

    if args.command == "export":
        store = ImageSQLiteStore(Path(args.db), create_if_missing=False)
        stats = store.export_to_json_dir(Path(args.output))
        print(
            f"Export completed to {Path(args.output)}: "
            f"tasks={stats['tasks']}, conversations={stats['conversations']}, tags={stats['tags']}, index={stats['index']}"
        )
        return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
