from fastapi import APIRouter, Depends, Header, HTTPException, Request
from pydantic import BaseModel, StrictInt

from api.support import require_admin, resolve_image_base_url
from services.image_conversation_service import image_conversation_service
from services.image_prompt_task_service import PromptTaskError, image_prompt_task_service


class CreatePromptTask(BaseModel):
    name: str
    prompts: list[str]


class UpdatePromptTask(BaseModel):
    name: str | None = None
    prompts: list[str] | None = None


class PromptTarget(BaseModel):
    rel: str
    name: str | None = None
    conversation_id: str | None = None
    new_conversation_title: str | None = None


class ExecutePromptTask(BaseModel):
    execution_id: str
    prompt_revision: StrictInt | None = None
    targets: list[PromptTarget]
    model: str | None = None
    size: str = "auto"
    ratio: str = "auto"
    tier: str = "auto"
    quality: str = "auto"
    count: StrictInt = 1


def _admin(authorization: str | None = Header(default=None)):
    return require_admin(authorization)


def _call(method, *args, **kwargs):
    try:
        return method(*args, **kwargs)
    except PromptTaskError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc


def create_router() -> APIRouter:
    router = APIRouter()

    @router.get("/api/image-prompt-references")
    def references(request: Request, identity=Depends(_admin)):
        return {"items": image_conversation_service.list_owner_prompt_references(identity, resolve_image_base_url(request))}

    @router.get("/api/image-prompt-tasks")
    def list_tasks(identity=Depends(_admin)):
        return {"items": image_prompt_task_service.list_tasks(identity)}

    @router.post("/api/image-prompt-tasks")
    def create_task(body: CreatePromptTask, identity=Depends(_admin)):
        return _call(image_prompt_task_service.create_task, identity, body.name, body.prompts)

    @router.get("/api/image-prompt-tasks/{task_id}")
    def get_task(task_id: str, identity=Depends(_admin)):
        return _call(image_prompt_task_service.get_task, identity, task_id)

    @router.patch("/api/image-prompt-tasks/{task_id}")
    def update_task(task_id: str, body: UpdatePromptTask, identity=Depends(_admin)):
        return _call(image_prompt_task_service.update_task, identity, task_id, **body.model_dump())

    @router.delete("/api/image-prompt-tasks/{task_id}")
    def delete_task(task_id: str, identity=Depends(_admin)):
        return _call(image_prompt_task_service.delete_task, identity, task_id)

    @router.post("/api/image-prompt-tasks/{task_id}/execute", status_code=202)
    def execute_task(task_id: str, body: ExecutePromptTask, request: Request, identity=Depends(_admin)):
        return _call(image_prompt_task_service.execute_task, identity, task_id,
                     base_url=resolve_image_base_url(request), **body.model_dump())

    return router
