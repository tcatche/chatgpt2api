from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Header, HTTPException, Response
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from api.support import require_identity
from services.image_conversation_service import (
    ActiveImageTasksConflictError, ConversationAlreadyExistsError, image_conversation_service,
)


class SaveImageConversationsRequest(BaseModel):
    conversations: list[dict[str, Any]] = Field(default_factory=list)
    create_only: bool = False


class UpdateConversationCardRequest(BaseModel):
    pinned: bool | None = None
    cover: str | None = Field(default=None, max_length=1024)


class RenameImageConversationRequest(BaseModel):
    title: str = ""


class PatchImageConversationTurnsRequest(BaseModel):
    turns: list[dict[str, Any]] = Field(default_factory=list)
    delete_turn_ids: list[str] = Field(default_factory=list)
    updatedAt: str = ""
    model: str | None = None
    allow_create_turns: bool = True


class SetPromptFailureMarksRequest(BaseModel):
    prompt_hashes: list[str] = Field(default_factory=list)
    mark: Literal["", "rewrite", "ignored"] = ""


class CleanupFailureTarget(BaseModel):
    conversation_id: str = Field(min_length=1)
    turn_id: str = Field(min_length=1)
    image_id: str = Field(min_length=1)


class CleanupPromptFailuresRequest(BaseModel):
    prompt_hashes: list[str] = Field(min_length=1)
    targets: list[CleanupFailureTarget] = Field(min_length=1)
    reasons: list[str] = Field(default_factory=list)
    min_fail_count: int = Field(default=1, ge=1)
    only_never_succeeded: bool = False


def create_router() -> APIRouter:
    router = APIRouter()

    @router.get("/api/image-conversations")
    async def list_image_conversations(authorization: str | None = Header(default=None)):
        identity = require_identity(authorization)
        return await run_in_threadpool(image_conversation_service.list_conversations, identity)

    @router.get("/api/image-conversations/failures")
    async def list_prompt_failures(authorization: str | None = Header(default=None)):
        identity = require_identity(authorization)
        return await run_in_threadpool(image_conversation_service.list_prompt_failures, identity)

    @router.post("/api/image-conversations/failures/marks")
    async def set_prompt_failure_marks(
        body: SetPromptFailureMarksRequest,
        authorization: str | None = Header(default=None),
    ):
        identity = require_identity(authorization)
        try:
            return await run_in_threadpool(
                image_conversation_service.set_failure_marks,
                identity,
                body.prompt_hashes,
                body.mark,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail={"error": str(exc)}) from exc

    @router.post("/api/image-conversations/failures/cleanup")
    async def cleanup_prompt_failures(
        body: CleanupPromptFailuresRequest,
        authorization: str | None = Header(default=None),
    ):
        identity = require_identity(authorization)
        raw_targets = [item.model_dump() for item in body.targets]
        try:
            return await run_in_threadpool(
                image_conversation_service.cleanup_prompt_failures,
                identity,
                body.prompt_hashes,
                targets=raw_targets,
                reasons=body.reasons,
                min_fail_count=body.min_fail_count,
                only_never_succeeded=body.only_never_succeeded,
            )
        except ActiveImageTasksConflictError as exc:
            raise HTTPException(status_code=409, detail={"error": str(exc)}) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail={"error": str(exc)}) from exc

    @router.get("/api/image-conversations/{conversation_id}")
    async def get_image_conversation(conversation_id: str, authorization: str | None = Header(default=None)):
        identity = require_identity(authorization)
        conversation = await run_in_threadpool(
            image_conversation_service.get_conversation,
            identity,
            conversation_id,
        )
        if conversation is None:
            raise HTTPException(status_code=404, detail={"error": "conversation not found"})
        return {"conversation": conversation}

    @router.post("/api/image-conversations")
    async def save_image_conversations(
        body: SaveImageConversationsRequest,
        authorization: str | None = Header(default=None),
    ):
        identity = require_identity(authorization)
        try:
            return await run_in_threadpool(
                image_conversation_service.save_conversations,
                identity,
                body.conversations,
                create_only=body.create_only,
            )
        except ConversationAlreadyExistsError as exc:
            raise HTTPException(status_code=409, detail={"error": str(exc)}) from exc

    @router.patch("/api/image-conversations/{conversation_id}/turns")
    async def patch_image_conversation_turns(
        conversation_id: str,
        body: PatchImageConversationTurnsRequest,
        authorization: str | None = Header(default=None),
    ):
        identity = require_identity(authorization)
        result = await run_in_threadpool(
            image_conversation_service.patch_conversation_turns,
            identity,
            conversation_id,
            body.turns,
            updated_at=body.updatedAt,
            delete_turn_ids=body.delete_turn_ids,
            model=body.model, allow_create_turns=body.allow_create_turns,
        )
        if not result.get("found"):
            raise HTTPException(status_code=404, detail={"error": "conversation not found"})
        return {"ok": True}

    @router.patch("/api/image-conversations/{conversation_id}/card")
    async def update_card(
        conversation_id: str,
        body: UpdateConversationCardRequest,
        authorization: str | None = Header(default=None),
    ):
        identity = require_identity(authorization)
        try:
            summary = await run_in_threadpool(
                image_conversation_service.update_conversation_card,
                identity, conversation_id, pinned=body.pinned, cover=body.cover,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail={"error": str(exc)}) from exc
        if summary is None:
            raise HTTPException(status_code=404, detail={"error": "conversation not found"})
        return {"summary": summary}

    @router.get("/api/image-conversations/{conversation_id}/cover")
    async def get_inline_cover(conversation_id: str, authorization: str | None = Header(default=None)):
        identity = require_identity(authorization)
        data = await run_in_threadpool(image_conversation_service.inline_cover, identity, conversation_id)
        if not data:
            raise HTTPException(status_code=404, detail={"error": "cover not found"})
        return Response(data, media_type="image/webp", headers={"Cache-Control": "private, no-store"})

    @router.post("/api/image-conversations/{conversation_id}/rename")
    async def rename_image_conversation(
        conversation_id: str,
        body: RenameImageConversationRequest,
        authorization: str | None = Header(default=None),
    ):
        identity = require_identity(authorization)
        return await run_in_threadpool(
            image_conversation_service.rename_conversation,
            identity,
            conversation_id,
            body.title,
        )

    @router.delete("/api/image-conversations/{conversation_id}")
    async def delete_image_conversation(conversation_id: str, authorization: str | None = Header(default=None)):
        identity = require_identity(authorization)
        try:
            return await run_in_threadpool(image_conversation_service.delete_conversation, identity, conversation_id)
        except ActiveImageTasksConflictError as exc:
            raise HTTPException(status_code=409, detail={"error": str(exc)}) from exc

    @router.delete("/api/image-conversations")
    async def clear_image_conversations(authorization: str | None = Header(default=None)):
        identity = require_identity(authorization)
        try:
            return await run_in_threadpool(image_conversation_service.clear_conversations, identity)
        except ActiveImageTasksConflictError as exc:
            raise HTTPException(status_code=409, detail={"error": str(exc)}) from exc

    return router
