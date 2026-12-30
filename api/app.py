from __future__ import annotations

from contextlib import asynccontextmanager
from threading import Event

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from api import accounts, ai, image_conversations, image_inputs, image_prompt_tasks, image_tasks, system
from api.errors import install_exception_handlers
from api.support import resolve_web_asset, start_limited_account_watcher
from services.backup_service import backup_service
from services.config import config
from services.image_service import start_image_cleanup_scheduler

_GZIP_SKIP_PREFIXES = ("/images/", "/image-thumbnails/", "/api/images/download")


class _SelectiveGZipMiddleware:
    """对文本与 JSON 启用 GZip，跳过已压缩的图片与下载流以节省 CPU 并保留 Content-Length。"""

    def __init__(self, app: ASGIApp, minimum_size: int = 1024, compresslevel: int = 6) -> None:
        self.app = app
        self.gzip_app = GZipMiddleware(app, minimum_size=minimum_size, compresslevel=compresslevel)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and str(scope.get("path") or "").startswith(_GZIP_SKIP_PREFIXES):
            await self.app(scope, receive, send)
            return
        await self.gzip_app(scope, receive, send)


def _web_asset_headers(normalized_path: str, asset_suffix: str) -> dict[str, str]:
    if normalized_path.startswith("_next/static/"):
        return {"Cache-Control": "public, max-age=31536000, immutable"}
    if asset_suffix.lower() in {".html", ".txt"}:
        return {"Cache-Control": "no-cache"}
    return {"Cache-Control": "public, max-age=3600"}


def create_app() -> FastAPI:
    app_version = config.app_version

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        stop_event = Event()
        thread = start_limited_account_watcher(stop_event)
        cleanup_thread = start_image_cleanup_scheduler(stop_event)
        backup_service.start()
        try:
            yield
        finally:
            stop_event.set()
            thread.join(timeout=1)
            cleanup_thread.join(timeout=1)
            backup_service.stop()

    app = FastAPI(title="chatgpt2api", version=app_version, lifespan=lifespan)
    install_exception_handlers(app)
    app.add_middleware(_SelectiveGZipMiddleware, minimum_size=1024, compresslevel=6)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    app.include_router(ai.create_router())
    app.include_router(accounts.create_router())
    app.include_router(image_tasks.create_router())
    app.include_router(image_prompt_tasks.create_router())
    app.include_router(image_conversations.create_router())
    app.include_router(image_inputs.create_router())
    app.include_router(system.create_router(app_version))

    @app.api_route("/{full_path:path}", methods=["GET", "HEAD"], include_in_schema=False)
    async def serve_web(full_path: str):
        normalized = full_path.strip("/")
        asset = resolve_web_asset(full_path)
        if asset is not None:
            return FileResponse(asset, headers=_web_asset_headers(normalized, asset.suffix))
        if normalized.startswith("_next/"):
            raise HTTPException(status_code=404, detail="Not Found")
        fallback = resolve_web_asset("")
        if fallback is None:
            raise HTTPException(status_code=404, detail="Not Found")
        return FileResponse(fallback, headers={"Cache-Control": "no-cache"})

    return app
