import io
import json
import sqlite3
import tarfile
import tempfile
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api import image_conversations, image_prompt_tasks
from services.backup_service import BackupService
from services.image_conversation_merge import check_active_tasks, patch_turns
from services.image_conversation_service import ActiveImageTasksConflictError, ImageConversationService
from services.image_paths import normalize_rel, rel_from_public_url
from services.image_prompt_task_service import ImagePromptTaskService, PromptTaskError
from services.image_sqlite_store import ImageSQLiteStore, compute_conversation_refs
from services.image_task_service import ImageTaskService

ADMIN = {"id": "admin", "role": "admin"}
OTHER = {"id": "another", "role": "user"}
ROOT = "/api/image-prompt-tasks"
REF = "inputs/a.png"


@pytest.fixture(params=["sqlite", "json"])
def env(request, monkeypatch):
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        store = ImageSQLiteStore(root / "store.db") if request.param == "sqlite" else None
        conversations = ImageConversationService(root / "image_conversations.json", sqlite_store=store)
        tasks = ImageTaskService(root / "image_tasks.json", sqlite_store=store, conversation_service=conversations)
        prompts = ImagePromptTaskService(root / "image_prompt_tasks.json", task_service=tasks,
                                         conversation_service=conversations)
        jobs = []
        monkeypatch.setattr(tasks, "_enqueue", lambda *job: jobs.append(job))
        exists = Mock(return_value=True)
        monkeypatch.setattr("services.image_prompt_task_service.image_storage_service.exists", exists)
        monkeypatch.setattr("services.image_paths.config.get_image_storage_settings", lambda: {})
        monkeypatch.setattr(image_prompt_tasks, "image_prompt_task_service", prompts)
        for module in (image_conversations, image_prompt_tasks):
            monkeypatch.setattr(module, "image_conversation_service", conversations)
        monkeypatch.setattr("api.support.require_identity", lambda auth: OTHER if auth == "user" else ADMIN)
        monkeypatch.setattr(image_conversations, "require_identity", lambda auth: ADMIN)
        app = FastAPI()
        app.include_router(image_prompt_tasks.create_router())
        app.include_router(image_conversations.create_router())
        with TestClient(app) as client:
            yield SimpleNamespace(root=root, db=store, conv=conversations, tasks=tasks, prompts=prompts,
                                  jobs=jobs, exists=exists, api=client)


def execute(env, prompts=None, **kwargs):
    task = env.prompts.create_task(ADMIN, "画册", prompts or ["熊猫"])
    params = {"execution_id": "exec-1", "targets": [{"rel": REF}], "model": "gpt-image-2", **kwargs}
    receipt = env.prompts.execute_task(ADMIN, task["id"], **params)
    return task["id"], receipt["affected_conversation_ids"][0]


def test_crud_and_template_deletion_preserve_jobs(env):
    service = env.prompts
    task_id, cid = execute(env, ["  一 ", "二"])
    task = service.get_task(ADMIN, task_id)
    assert task["prompts"] == ["一", "二"]
    assert service.list_tasks(OTHER) == []
    with pytest.raises(PromptTaskError) as exc:
        service.get_task(OTHER, task_id)
    assert exc.value.status_code == 404
    summary, = service.list_tasks(ADMIN)
    assert "prompts" not in summary
    assert (summary["prompt_count"], summary["prompt_preview"], summary["executed_ref_count"]) == (2, "一", 1)
    assert summary["executions"][REF]["count"] == 1
    assert service.update_task(ADMIN, task_id, name="  测试 ")["prompt_revision"] == 1
    assert service.update_task(ADMIN, task_id, prompts=["一 ", "二"])["prompt_revision"] == 1
    edited = service.update_task(ADMIN, task_id, prompts=["三"])
    assert edited["name"] == "测试" and edited["prompt_revision"] == 2
    assert edited["executions"] == task["executions"]
    service.execute_task(ADMIN, task_id, execution_id="again", targets=[{"rel": REF}])
    history = service.get_task(ADMIN, task_id)["executions"][REF]
    assert history["count"] == 2 and history["prompt_revision"] == 2
    service.delete_task(ADMIN, task_id)
    assert service.list_tasks(ADMIN) == []
    assert env.conv.get_conversation(ADMIN, cid) and len(env.jobs) == 3
    assert len(env.tasks._tasks) == 3


def test_limits_and_validation(env):
    service = env.prompts
    for name, prompts in [("", ["x"]), ("a", []), ("a", [" "]), ("a", ["x"] * 501)]:
        with pytest.raises(PromptTaskError):
            service.create_task(ADMIN, name, prompts)
    task = service.create_task(ADMIN, "大批量", ["p"] * 500)
    targets = [{"rel": f"{i}.png"} for i in range(51)]
    for bad in ({"targets": []}, {"targets": targets}, {"count": 11}, {"count": 0}, {"count": 7},
                {"execution_id": " "}, {"targets": [{"rel": "../a"}]}, {"quality": "bad"},
                {"ratio": "invalid"}, {"tier": "x"}, {"model": " "}, {"size": "-2x3"}):
        params = {"execution_id": "test", "targets": targets[:1], **bad}
        with pytest.raises(PromptTaskError):
            service.execute_task(ADMIN, task["id"], **params)
    assert not env.jobs and not env.exists.called
    result = service.execute_task(ADMIN, task["id"], execution_id="six", targets=targets[:6])
    assert result["image_count"] == result["turn_count"] == 3000
    task = service.create_task(ADMIN, "五十", ["p"])
    result = service.execute_task(ADMIN, task["id"], execution_id="fifty", targets=targets[:50], count=10)
    assert result["image_count"] == 500 and result["reference_count"] == 50


def test_api_permissions_and_crud(env):
    paths = [("get", "/api/image-prompt-references"), ("get", ROOT), ("post", ROOT),
             ("get", ROOT + "/id"), ("patch", ROOT + "/id"), ("delete", ROOT + "/id"),
             ("post", ROOT + "/id/execute")]
    for method, url in paths:
        assert env.api.request(method, url, headers={"Authorization": "user"}).status_code == 403
    task = env.api.post(ROOT, json={"name": "A", "prompts": ["x"]}).json()
    url = ROOT + "/" + task["id"]
    assert env.api.get(url).json() == task
    assert env.api.patch(url, json={"name": "B"}).json()["name"] == "B"
    assert env.api.get(ROOT).json()["items"][0]["prompt_count"] == 1
    assert env.api.delete(url).status_code == 200
    assert env.api.get(url).status_code == 404


def test_paths_and_history(env):
    for raw in ["https://h/p/images/a%20b.png?q=1#f", r"\images\a b.png", "images/a b.png"]:
        assert rel_from_public_url(raw) == "a b.png"
    for bad in ["../a", "a/%2e%2e/b", r"a\..\b", "%252e%252e/x", "C:/a", "/a"]:
        assert not normalize_rel(bad)
    with patch("services.image_paths.config.get_image_storage_settings",
               return_value={"public_base_url": "https://cdn.example/base"}):
        assert rel_from_public_url("https://cdn.example/base/x%2Fy.png") == "x/y.png"
        assert not rel_from_public_url("/base/%2e%2e/z")
    ref = {"url": "/images/inputs/a.png"}
    old = {"id": "old", "title": "旧", "updatedAt": "2026-01-01T00:00:00Z", "sourceImage": ref}
    new = {"id": "new", "title": "新", "updatedAt": "2026-02-01T00:00:00Z", "turns": [
        {"referenceImages": [ref, {"url": "data:abc"}, {"url": "/images/x", "removed": True}]},
        {"sourceImage": {"name": "最新", "url": "https://h/images/inputs/%61.png?q=1"}},
    ]}
    older = {"id": "older", "updatedAt": "2025-12-01T00:00:00Z", "referenceImages": [{"url": "images/b.png"}]}
    env.conv.save_conversations(ADMIN, [older, old, new])
    env.conv.save_conversations(OTHER, [{**old, "id": "foreign"}])
    assert compute_conversation_refs(old)["references"] == compute_conversation_refs(new)["references"] == [REF]
    a, b = env.conv.list_owner_prompt_references(ADMIN, "https://h/")
    assert a["name"] == "最新" and a["rel"] == REF and b["rel"] == "b.png"
    assert a["url"] == f"https://h/images/{REF}"
    assert a["thumbnail_url"] == f"https://h/image-thumbnails/{REF}"
    assert [c["id"] for c in a["conversations"]] == ["new", "old"]
    assert len(env.api.get("/api/image-prompt-references").json()["items"]) == 2


def test_grouping_order_and_idempotency(env):
    old = {"id": "c", "title": "已有", "pinned": True, "model": "base",
           "cover": "reference:0:t", "turns": [{"id": "t", "referenceImages": [{"url": "/images/old.png"}]}]}
    env.conv.save_conversations(ADMIN, [old])
    task = env.prompts.create_task(ADMIN, "任务", ["鸟", "花"])
    targets = [{"rel": "a.png", "conversation_id": "c"}, {"rel": "b.png", "conversation_id": "c"},
               {"rel": REF}, {"rel": "d.png", "new_conversation_title": "另一个"}]
    params = dict(execution_id="run", targets=targets, count=2, model="gpt-image-2")
    result = env.prompts.execute_task(ADMIN, task["id"], **params)
    assert (result["reference_count"], result["turn_count"], result["image_count"]) == (4, 8, 16)
    cid, new_id, other_id = result["affected_conversation_ids"]
    assert cid == "c" and new_id != other_id
    updated = env.conv.get_conversation(ADMIN, cid)
    assert all(updated[k] == old[k] for k in ("title", "pinned", "model", "cover"))
    assert updated["turns"][0] == {
        "id": "t",
        "referenceImages": [{"url": "/images/old.png", "thumbnailUrl": "/image-thumbnails/old.png"}],
    }
    turns = updated["turns"][1:]
    assert [turn["prompt"] for turn in turns] == ["鸟", "花"] * 2
    batches = [t["images"][0]["batchId"] for t in turns]
    assert batches[0] == batches[1] != batches[2] == batches[3]
    assert all(img["submissionSource"] == "server" and img["taskStatus"] == "queued"
               for turn in turns for img in turn["images"])
    assert [job[2]["image_paths"] for job in env.jobs] == [[t["rel"]] for t in targets for _ in range(4)]
    assert [job[2]["prompt"] for job in env.jobs] == ["鸟", "鸟", "花", "花"] * 4
    new = env.conv.get_conversation(ADMIN, new_id)
    assert new["title"] == "任务 · a.png" and new["model"] == params["model"]
    assert env.conv.get_conversation(ADMIN, other_id)["title"] == "另一个"
    assert result["targets"][2]["first_turn_id"] == new["turns"][0]["id"]
    assert len({job[0] for job in env.jobs}) == 16
    env.exists.side_effect = AssertionError("重复执行不应重新读图")
    assert env.prompts.execute_task(ADMIN, task["id"], **params) == result
    assert env.prompts.execute_task(ADMIN, task["id"], base_url="https://proxy.example", **params) == result
    assert len(env.jobs) == 16
    with pytest.raises(PromptTaskError) as error:
        env.prompts.execute_task(ADMIN, task["id"], **{**params, "count": 1})
    assert error.value.status_code == 409


def test_api_conflicts_and_missing_files(env):
    task = env.prompts.create_task(ADMIN, "任务", ["a"])
    url = f"{ROOT}/{task['id']}/execute"
    params = {"execution_id": "e", "targets": [{"rel": REF}, {"rel": "b.png"}]}
    assert env.api.post(url, json={**params, "prompt_revision": 2}).status_code == 409
    env.exists.return_value = False
    missing = env.api.post(url, json={**params, "targets": params["targets"] + [{"rel": r"inputs\a.png"}]})
    assert missing.status_code == 400 and missing.json()["detail"]["missing_rels"] == [REF, "b.png"]
    assert env.exists.call_count == 2
    env.exists.return_value = True
    env.conv.save_conversations(OTHER, [{"id": "gone"}])
    params["targets"][1]["conversation_id"] = "gone"
    conflict = env.api.post(url, json=params)
    assert conflict.status_code == 409 and conflict.json()["detail"]["missing_conversation_ids"] == ["gone"]
    assert not env.jobs and not env.conv.list_conversations(ADMIN)["items"]
    del params["targets"][1]["conversation_id"]
    response = env.api.post(url, json=params)
    assert response.status_code == 202 and response.json()["status"] == "accepted"
    assert env.api.post(url, json={**params, "count": 2}).status_code == 409


def test_concurrent_replay_and_revision_recheck(env):
    task = env.prompts.create_task(ADMIN, "任务", ["a"])

    def run():
        return env.prompts.execute_task(ADMIN, task["id"], execution_id="x", targets=[{"rel": REF}])

    def edit_during_check(rel):
        env.prompts.update_task(ADMIN, task["id"], prompts=["b"])
        return True

    env.exists.side_effect = edit_during_check
    with pytest.raises(PromptTaskError, match="提示词已更新"):
        run()
    assert not env.jobs
    env.exists.side_effect = None
    with ThreadPoolExecutor(2) as pool:
        first, second = list(pool.map(lambda _: run(), range(2)))
    assert first == second and len(env.jobs) == 1



def test_terminal_writeback_and_stale_patch(env):
    _, cid = execute(env, count=2)
    before = deepcopy(env.conv.get_conversation(ADMIN, cid))
    first, second = [job[0] for job in env.jobs]
    env.tasks._update_task(first, status="success", duration_ms=321, conversation_id="upstream",
                           data=[{"url": "/images/out.png", "revised_prompt": "rev"}])
    env.tasks._update_task(second, status="error", error="超时", duration_ms=123)
    path = f"/api/image-conversations/{cid}/turns"
    body = {"model": "changed", "turns": before["turns"], "allow_create_turns": False}
    assert env.api.patch(path, json=body).status_code == 200
    conv = env.conv.get_conversation(ADMIN, cid)
    assert conv["model"] == "changed"
    turn, = conv["turns"]
    assert turn["status"] == "error" and turn["error"] == "其中 1 张未成功生成"
    a, b = turn["images"]
    assert a["status"] == "success" and a["url"] == "/images/out.png" and a["durationMs"] == 321
    assert a["conversationId"] == "upstream" and a["revised_prompt"] == "rev"
    assert b["status"] == "error" and b["error"] == "超时" and b["errorCode"] == "timeout"
    assert b["durationMs"] == 123 and "taskStatus" not in b
    summary, = env.conv.list_conversations(ADMIN)["items"]
    assert summary["imageCount"] == summary["failedCount"] == 1
    assert summary["coverUrl"] == f"/image-thumbnails/{REF}"
    assert env.conv.list_image_refs()[0]["paths"] == ["out.png"]
    public = env.tasks.list_tasks(ADMIN, [a["taskId"]])["items"][0]
    assert public["conversation_id"] == "upstream"
    assert not {"local_conversation_id", "turn_id", "image_id", "execution_id"} & public.keys()
    env.conv.patch_conversation_turns(ADMIN, cid, [], delete_turn_ids=[turn["id"]])
    assert env.api.patch(path, json=body).status_code == 200
    assert env.conv.get_conversation(ADMIN, cid)["turns"] == []


def test_create_only_conflict_preserves_entire_batch(env):
    path = "/api/image-conversations"
    original = {"id": "c", "title": "保留", "updatedAt": "2026-01-01T00:00:00Z"}
    replacement = {**original, "title": "更新", "updatedAt": "2026-02-01T00:00:00Z"}
    assert env.api.post(path, json={"create_only": True, "conversations": [original]}).json()["count"] == 1
    assert env.conv.save_conversations(OTHER, [original], create_only=True)["count"] == 1
    for batch in ([{"id": "new"}, replacement], [{"id": "new"}, {"id": " new "}]):
        response = env.api.post(path, json={"create_only": True, "conversations": batch})
        assert response.status_code == 409 and "已存在" in response.json()["detail"]["error"]
        assert env.conv.get_conversation(ADMIN, "new") is None
        assert env.conv.get_conversation(ADMIN, "c")["title"] == "保留"
    assert env.api.post(path, json={"conversations": [replacement]}).json()["count"] == 1
    assert env.conv.get_conversation(ADMIN, "c")["title"] == "更新"


def test_manual_retry_replaces_failed_server_image(env):
    _, cid = execute(env)
    env.tasks._update_task(env.jobs[0][0], status="error", error="超时")
    turn, = env.conv.get_conversation(ADMIN, cid)["turns"]
    failed, = turn["images"]
    assert (failed["submissionSource"], failed["error"], failed["errorCode"]) == ("server", "超时", "timeout")
    retry = {"id": "retry", "taskId": "retry", "status": "loading", "taskStatus": "queued", "batchId": "new"}
    body = {"turns": [{**turn, "status": "queued", "images": [retry]}]}
    assert env.api.patch(f"/api/image-conversations/{cid}/turns", json=body).status_code == 200
    updated, = env.conv.get_conversation(ADMIN, cid)["turns"]
    assert updated["images"] == [retry]
    assert updated["status"] == "queued" and "error" not in updated


def test_edited_retry_replaces_all_failed_slots_in_place(env):
    _, cid = execute(env, count=2)
    for key, *_ in env.jobs:
        env.tasks._update_task(key, status="error", error="超时")
    turn, = env.conv.get_conversation(ADMIN, cid)["turns"]
    retries = [{"id": key, "taskId": key, "status": "loading", "taskStatus": "queued"} for key in ("a", "b")]
    env.conv.patch_conversation_turns(ADMIN, cid, [
        {**turn, "prompt": "新提示词", "status": "queued", "images": retries},
    ])
    updated, = env.conv.get_conversation(ADMIN, cid)["turns"]
    assert updated["id"] == turn["id"] and updated["prompt"] == "新提示词"
    assert updated["images"] == retries and updated["status"] == "queued"


def merge_images(current, incoming):
    turn = {"id": "t", "images": incoming, "count": len(incoming)}
    conv = {"turns": [{"id": "t", "images": current}]}
    return patch_turns(conv, [turn], [], False, None, "now")["turns"][0]


@pytest.mark.parametrize("status", ["error", "success"])
@pytest.mark.parametrize("task", [{}, {"taskId": "same"}])
def test_terminal_image_rejects_stale_loading(status, task):
    old = {"id": "i", "taskId": "same", "status": status}
    assert merge_images([old], [{"id": "i", "status": "loading", **task}])["images"] == [old]


def test_success_allows_metadata_and_soft_delete_only():
    old = {"id": "i", "taskId": "same", "status": "success", "url": "/images/a.png"}
    for change in ({"status": "error"}, {"status": "loading", "taskId": "new"}):
        assert merge_images([old], [{**old, **change}])["images"] == [old]
    updated = merge_images([old], [{"id": "i", "taskId": "same", "status": "success", "durationMs": 1}])
    assert updated["images"] == [{**old, "durationMs": 1}]
    removed = {**old, "status": "error", "removed": True}
    assert merge_images([old], [removed])["images"] == [removed]
    assert merge_images([removed], [old])["images"] == [removed]


@pytest.mark.parametrize("status", ["success", "error"])
def test_loading_rejects_stale_tasks_and_clears_progress_on_completion(status):
    loading = {"id": "i", "status": "loading", "taskId": "active", "taskStatus": "running",
               "progress": 50, "submissionSource": "server"}
    for stale in ({"status": "loading"}, {"status": status}, {"status": status, "taskId": "old"}):
        assert merge_images([loading], [{"id": "i", **stale}])["images"] == [loading]
    terminal = {"id": "i", "taskId": "active", "status": status}
    assert merge_images([loading], [terminal])["images"] == [{**terminal, "submissionSource": "server"}]


def test_dismiss_errors_matches_by_id_and_keeps_concurrent_results(env):
    _, cid = execute(env, count=4)
    turn, = deepcopy(env.conv.get_conversation(ADMIN, cid)["turns"])
    for image in turn["images"][:2]:
        image.update(status="error", error="超时")
    env.conv.patch_conversation_turns(ADMIN, cid, [turn])
    # 清除请求到达前，第二张已由服务端写回成功，第四张仍在生成。
    env.tasks._update_task(env.jobs[1][0], status="success", data=[{"url": "/images/b.png"}])
    keep = {**turn["images"][2], "progress": 40}
    env.conv.patch_conversation_turns(ADMIN, cid, [{**turn, "count": 1, "images": [keep]}])
    updated, = env.conv.get_conversation(ADMIN, cid)["turns"]
    success, matched, loading = updated["images"]
    assert success["status"] == "success" and success["url"] == "/images/b.png"
    assert matched == keep and loading == turn["images"][3]
    assert updated["count"] == 3 and "error" not in updated


def test_dismiss_empty_and_unmatched_subsets():
    failed = {"id": "a", "status": "error"}
    deleted = {"id": "b", "status": "success", "removed": True}
    assert merge_images([failed, deleted], [])["images"] == []
    retry = {"id": "c", "status": "loading", "taskId": "new"}
    assert merge_images([failed, failed | {"id": "b"}], [retry])["images"] == [retry, failed | {"id": "b"}]


def test_unlinked_task_does_not_match_missing_conversation_id():
    check_active_tasks([{"id": None}], [{"id": "task"}])


def test_retry_removed_and_deleted_slots_are_untouched(env):
    _, cid = execute(env, ["p", "q", "r"], count=2)
    initial = deepcopy(env.conv.get_conversation(ADMIN, cid)["turns"])
    a, b, c = deepcopy(initial)
    a["images"][0]["taskId"] = "manual"
    a["images"][0].pop("submissionSource")
    a["images"][1]["removed"] = True
    b["resultsDeleted"] = True
    env.conv.patch_conversation_turns(ADMIN, cid, [a, b], delete_turn_ids=[c["id"]])
    for key, *_ in env.jobs:
        env.tasks._update_task(key, status="success", data=[{"url": "/images/ignored.png"}])
    initial[0]["images"][0]["id"] = "older-image"
    env.conv.patch_conversation_turns(ADMIN, cid, initial, allow_create_turns=False)
    x, y = env.conv.get_conversation(ADMIN, cid)["turns"]
    assert x["images"][0] == a["images"][0] and "submissionSource" not in x["images"][0]
    assert x["images"][1]["removed"] and y["resultsDeleted"]
    assert all("url" not in img for t in (x, y) for img in t["images"])


def test_cancel_restart_and_delete_guards(env):
    _, cid = execute(env, ["p", "q"], count=3)
    env.conv.save_conversations(ADMIN, [{"id": "idle", "turns": []}])
    for path in (f"/api/image-conversations/{cid}", "/api/image-conversations"):
        result = env.api.delete(path)
        assert result.status_code == 409
        assert result.json()["detail"]["error"] == "会话仍有排队或生成中的任务，请先停止排队或等待完成"
    assert env.conv.get_conversation(ADMIN, "idle")
    ids = [img["taskId"] for t in env.conv.get_conversation(ADMIN, cid)["turns"] for img in t["images"]]
    writer = env.db or env.conv
    name = "write_conversation" if env.db else "_write_item_locked"
    with patch.object(writer, name, wraps=getattr(writer, name)) as write:
        assert env.tasks.cancel_tasks(ADMIN, ids[:3])["cancelled"] == 3
        assert write.call_count == 1
        with pytest.raises(ActiveImageTasksConflictError):
            env.conv.delete_conversation(ADMIN, cid)
        ImageTaskService(env.tasks.path, sqlite_store=env.db, conversation_service=env.conv)
        assert write.call_count == 2
    cancelled, interrupted = env.conv.get_conversation(ADMIN, cid)["turns"]
    assert all(i["errorCode"] == "cancelled" and i["status"] == "error" for i in cancelled["images"])
    assert all("重启" in i["error"] and i["status"] == "error" for i in interrupted["images"])
    assert env.api.delete(f"/api/image-conversations/{cid}").status_code == 200


def test_loading_slot_matches_unlinked_active_task(env):
    env.tasks.submit_batch(ADMIN, items=[{"client_task_id": "normal", "prompt": "x"}])
    env.conv.save_conversations(ADMIN, [{"id": "c", "turns": [
        {"id": "t", "images": [{"status": "loading", "taskId": "normal"}]},
    ]}])
    with pytest.raises(ActiveImageTasksConflictError):
        env.conv.clear_conversations(ADMIN)
    env.tasks.cancel_tasks(ADMIN, ["normal"])
    assert env.conv.clear_conversations(ADMIN)["ok"]


def test_interrupted_enqueue(env):
    with patch.object(env.tasks, "_enqueue", side_effect=[None, RuntimeError("queue")]):
        with pytest.raises(RuntimeError, match="queue"):
            execute(env, count=3)
    summary, = env.conv.list_conversations(ADMIN)["items"]
    assert summary["failedCount"] == 2
    assert sum(t["status"] == "queued" for t in env.tasks._tasks.values()) == 1
    turn, = env.conv.get_conversation(ADMIN, summary["id"])["turns"]
    assert [img["status"] for img in turn["images"]] == ["loading", "error", "error"]


def test_worker_reads_reference_and_writes_upstream_id(env):
    _, cid = execute(env)
    data = (b"abc", "a.png", "image/png")
    with (
        patch("services.image_task_service._load_stored_image", return_value=data) as read,
        patch("services.image_task_service._review_or_raise") as review,
        patch.object(env.tasks, "_log_call"),
        patch.object(env.tasks, "edit_handler", return_value={
            "data": [{"url": "/images/result.png"}], "conversation_id": "remote",
        }) as handler,
    ):
        env.tasks._run_task(*env.jobs[0])
    read.assert_called_once_with(REF)
    review.assert_called_once_with("熊猫")
    assert handler.call_args.args[0]["images"] == [data]
    turn, = env.conv.get_conversation(ADMIN, cid)["turns"]
    assert turn["status"] == "success" and "error" not in turn
    assert turn["images"][0]["conversationId"] == "remote"


def test_generated_conversation_id_collision(env):
    with patch("services.image_prompt_task_service.hashlib.sha256") as digest:
        digest.return_value.hexdigest.return_value = "a" * 64
        cid = "conv-" + "a" * 32
        env.conv.save_conversations(ADMIN, [{"id": cid, "title": "保留", "turns": []}])
        with pytest.raises(PromptTaskError, match="会话 ID 已存在"):
            execute(env)
        assert not env.jobs and env.conv.get_conversation(ADMIN, cid)["title"] == "保留"


def test_backup_and_restore(env):
    task_id, cid = execute(env)
    with (
        patch("services.backup_service.config") as cfg,
        patch("services.backup_service.DATA_DIR", env.root),
        patch("services.backup_service.is_sqlite_image_store", return_value=bool(env.db)),
        patch("services.backup_service.get_image_sqlite_store", return_value=env.db),
    ):
        cfg.get_storage_backend.return_value.get_backend_info.return_value = {}
        cfg.app_version = "test"
        blob = BackupService()._build_backup_archive({"include": {"image_conversations": True}}, trigger="test")
    folder = env.root / "backup"
    with tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz") as archive:
        archive.extractall(folder, filter="data")
    data = folder / "data"
    records = json.loads((data / "image_prompt_tasks.json").read_text(encoding="utf-8"))["prompt_tasks"]
    assert {r["key"] for r in records} == {f"prompt_task:admin:{task_id}", "prompt_task_exec:admin:exec-1"}
    restored = ImageSQLiteStore(env.root / "restored.db")
    restored.import_from_json_dir(data, require_source=True)
    snapshot = restored.export_snapshot()
    assert snapshot["conversations"][0]["id"] == cid
    assert len(snapshot["prompt_tasks"]) == 2
    other = ImageSQLiteStore(env.root / "other.db")
    other.import_snapshot(snapshot)
    assert other.export_snapshot()["prompt_tasks"] == snapshot["prompt_tasks"]
    assert "prompt_tasks" not in other.export_snapshot(include_conversations=False)
    other.import_snapshot({"conversations": []}, replace=True)
    assert other.export_snapshot()["prompt_tasks"] == snapshot["prompt_tasks"]
    old = env.root / "old"
    old.mkdir()
    (old / "image_conversations.json").write_text('{"conversations":[]}', encoding="utf-8")
    other.import_from_json_dir(old, replace=True)
    assert other.export_snapshot()["prompt_tasks"] == snapshot["prompt_tasks"]


def test_sqlite_atomicity():
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder)
        store = ImageSQLiteStore(root / "store.db")
        conv = ImageConversationService(root / "conversations.json", sqlite_store=store)
        tasks = ImageTaskService(root / "tasks.json", sqlite_store=store)
        service = ImagePromptTaskService(root / "prompts.json", task_service=tasks, conversation_service=conv)
        task = service.create_task(ADMIN, "画册", ["文字"])
        params = dict(execution_id="exec", targets=[{"rel": REF}, {"rel": "b.png"}])
        with store.connect(immediate=True) as conn:
            conn.execute("""CREATE TRIGGER reject_receipt BEFORE INSERT ON image_store_meta
                         WHEN NEW.key GLOB 'prompt_task_exec:*' BEGIN SELECT RAISE(ABORT, 'receipt'); END""")
        with (
            patch("services.image_prompt_task_service.image_storage_service.exists", return_value=True),
            patch.object(tasks, "_enqueue") as enqueue,
        ):
            with pytest.raises(sqlite3.IntegrityError, match="receipt"):
                service.execute_task(ADMIN, task["id"], **params)
            assert not tasks._tasks and not enqueue.called
            assert not store.list_owner_tasks("admin") and not conv.list_conversations(ADMIN)["items"]
            assert service.get_task(ADMIN, task["id"]) == task
            with store.connect(immediate=True) as conn:
                conn.execute("DROP TRIGGER reject_receipt")
            result = service.execute_task(ADMIN, task["id"], **params)
            assert enqueue.call_count == 2
        cid = result["affected_conversation_ids"][0]
        with store.connect(immediate=True) as conn:
            conn.execute("""CREATE TRIGGER reject_write BEFORE UPDATE ON image_conversations
                         BEGIN SELECT RAISE(ABORT, 'conversation'); END""")
        key = next(iter(tasks._tasks))
        tid = tasks._tasks[key]["id"]
        for operation in (
            lambda: tasks._update_task(key, status="success", data=[{"url": "/images/out.png"}]),
            lambda: tasks.cancel_tasks(ADMIN, [tid]),
            lambda: store.recover_unfinished_tasks("重启"),
        ):
            with pytest.raises(sqlite3.IntegrityError, match="conversation"):
                operation()
            assert store.get_task("admin", tid)["status"] == tasks._tasks[key]["status"] == "queued"
            assert conv.get_conversation(ADMIN, cid)["turns"][0]["images"][0]["status"] == "loading"


def test_public_conversation_and_task_include_thumbnails_for_custom_public_base(env):
    custom_cfg = {"public_base_url": "https://cdn.example.com/dav"}
    with patch("services.image_paths.config.get_image_storage_settings", return_value=custom_cfg):
        _, cid = execute(env)
        key = env.jobs[0][0]
        env.tasks._update_task(
            key,
            status="success",
            data=[{"url": "https://cdn.example.com/dav/2026/12/out%201.webp"}],
        )
        conv = env.conv.get_conversation(ADMIN, cid)
        turn = conv["turns"][0]
        assert turn["referenceImages"][0]["url"] == f"https://cdn.example.com/dav/{REF}"
        assert turn["referenceImages"][0]["thumbnailUrl"] == f"/image-thumbnails/{REF}"
        assert turn["images"][0]["url"] == "https://cdn.example.com/dav/2026/12/out%201.webp"
        assert turn["images"][0]["thumbnailUrl"] == "/image-thumbnails/2026/12/out%201.webp"
        public_task = env.tasks.list_tasks(ADMIN, [turn["images"][0]["taskId"]])["items"][0]
        assert public_task["data"][0]["thumbnail_url"] == "/image-thumbnails/2026/12/out%201.webp"
