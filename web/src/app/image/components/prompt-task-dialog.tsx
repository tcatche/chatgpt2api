"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, Images, LoaderCircle, Pencil, Plus, Search } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  createPromptTask, deletePromptTask, fetchPromptTask, fetchPromptTaskReferences,
  fetchPromptTasks, updatePromptTask, type PromptReferenceItem, type PromptTaskDetail,
  type PromptTaskExecuteReceipt, type PromptTaskSummary,
} from "@/lib/api";
import { cn } from "@/lib/utils";
import type { ImageConversationSummary } from "@/store/image-conversations";
import { PromptTaskEditor } from "./prompt-task-editor";
import { PromptTaskExecution, type PromptTaskDefaults } from "./prompt-task-execution";
import { PromptTaskRecords } from "./prompt-task-references";

type Props = PromptTaskDefaults & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  conversations: ImageConversationSummary[];
  activeTaskCount: number;
  formatTime: (time: string) => string;
  onExecuted: (ids: string[]) => Promise<void>;
  onJumpToConversation: (conversationId: string, turnId: string) => void;
};

export function PromptTaskDialog(props: Props) {
  return props.open ? <TaskSession {...props} /> : null;
}

function TaskSession(props: Props) {
  const { conversations, formatTime, onOpenChange } = props;
  const [tasks, setTasks] = useState<PromptTaskSummary[]>([]);
  const [references, setReferences] = useState<PromptReferenceItem[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [task, setTask] = useState<PromptTaskDetail | null>(null);
  const [editing, setEditing] = useState(false);
  const [selectionRevision, setSelectionRevision] = useState(0);
  const [records, setRecords] = useState(false);
  const [receipt, setReceipt] = useState<PromptTaskExecuteReceipt | null>(null);
  const referenceRevision = useRef(0);
  const listRevision = useRef(0);

  const loadReferences = useCallback(async () => {
    const revision = ++referenceRevision.current;
    setRefreshing(true);
    try {
      const result = await fetchPromptTaskReferences();
      if (revision === referenceRevision.current) setReferences(result.items);
    } catch {
      if (revision === referenceRevision.current) toast.error("参考图读取失败，请手动刷新");
    } finally {
      if (revision === referenceRevision.current) setRefreshing(false);
    }
  }, []);

  const loadList = useCallback(async () => {
    const revision = ++listRevision.current;
    setLoading(true);
    try {
      const result = await fetchPromptTasks();
      if (revision !== listRevision.current) return;
      setTasks(result.items);
      setListError(false);
    } catch {
      if (revision === listRevision.current) setListError(true);
    } finally {
      if (revision === listRevision.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadList();
    void loadReferences();
    return () => {
      ++listRevision.current;
      ++referenceRevision.current;
    };
  }, [loadList, loadReferences]);

  function show(next: PromptTaskDetail | null, edit = false) {
    setTask(next);
    setSelectionRevision((value) => value + 1);
    setEditing(edit);
    setRecords(false);
    setReceipt(null);
  }

  async function perform(action: () => Promise<void>) {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "任务操作失败");
    } finally {
      setBusy(false);
    }
  }

  async function reloadTask() {
    if (!task) return;
    try {
      setTask(await fetchPromptTask(task.id));
    } catch {
      toast.error("任务详情刷新失败，请重新选择任务");
    }
    await loadList();
  }

  function jump(conversationId: string, turnId: string) {
    onOpenChange(false);
    props.onJumpToConversation(conversationId, turnId);
  }

  const inWorkspace = Boolean(task || editing);
  const filtered = tasks.filter((item) => item.name.toLowerCase().includes(query.trim().toLowerCase()));
  const first = receipt?.targets[0];

  return (
    <Dialog open onOpenChange={(open) => { if (!busy) onOpenChange(open); }}>
      <DialogContent showCloseButton={!busy}
        className="flex h-[min(90dvh,860px)] w-[min(96vw,1120px)] max-w-[1120px] flex-col gap-0 overflow-hidden rounded-2xl bg-surface p-0">
        <header className="flex h-16 shrink-0 items-center gap-2 border-b border-border px-4 pr-14 sm:px-6">
          {inWorkspace && <Button disabled={busy} variant="ghost" size="icon" className="-ml-2 md:hidden"
            aria-label="返回任务列表" onClick={() => show(null)}><ArrowLeft /></Button>}
          <Images className="size-5 text-focus-accent" />
          <DialogTitle>生图任务</DialogTitle>
          <DialogDescription className="hidden text-xs sm:block">保存提示词模板，按参考图批量执行</DialogDescription>
          {busy && <LoaderCircle className="size-4 animate-spin text-muted-foreground" />}
        </header>
        <div className="flex min-h-0 flex-1">
          <aside className={cn("min-h-0 w-full shrink-0 flex-col gap-3 bg-surface-sunken/40 p-4 md:flex md:w-[280px] md:border-r md:border-border",
            inWorkspace ? "hidden" : "flex")}>
            <Button disabled={busy} onClick={() => show(null, true)}><Plus />新建任务</Button>
            <div className="relative">
              <Search className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-subtle-foreground" />
              <Input aria-label="搜索任务" placeholder="搜索任务名" className="rounded-full bg-surface pl-9"
                value={query} onChange={(event) => setQuery(event.target.value)} />
            </div>
            <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-0.5">
              {listError && <Button variant="secondary" size="sm" onClick={loadList}>列表读取失败，点击重试</Button>}
              {!filtered.length && !listError && <p className="py-8 text-center text-sm text-muted-foreground">
                {loading ? "读取中…" : query ? "没有匹配的任务" : "还没有任务，点击上方新建"}
              </p>}
              {filtered.map((item) => (
                <button type="button" key={item.id} disabled={busy} aria-current={item.id === task?.id}
                  onClick={() => perform(async () => { show(await fetchPromptTask(item.id)); })}
                  className={cn("block w-full space-y-1.5 rounded-2xl border p-3 text-left transition-colors",
                    item.id === task?.id ? "border-focus-accent/50 bg-surface shadow-xs" : "border-transparent hover:bg-surface")}>
                  <span className="block truncate text-sm font-semibold">{item.name}</span>
                  <span className="block text-xs text-muted-foreground tabular-nums">
                    {item.prompt_count} 条提示词 · 已执行 {item.executed_ref_count} 张参考图
                  </span>
                  <span className="block text-xs text-subtle-foreground tabular-nums">{formatTime(item.updated_at)} 更新</span>
                </button>
              ))}
            </div>
          </aside>
          <div className={cn("min-h-0 min-w-0 flex-1 flex-col md:flex", inWorkspace ? "flex" : "hidden")}>
            {editing ? (
              <PromptTaskEditor key={task?.id ?? "new"} task={task} busy={busy} onCancel={() => show(task)}
                onDelete={() => perform(async () => {
                  if (!task) return;
                  await deletePromptTask(task.id);
                  show(null);
                  await loadList();
                  toast.success("已删除任务模板");
                })}
                onSave={(name, prompts) => perform(async () => {
                  show(task ? await updatePromptTask(task.id, { name, prompts }) : await createPromptTask(name, prompts));
                  setQuery("");
                  await loadList();
                  toast.success("任务已保存");
                })} />
            ) : task ? (
              <>
                <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-3 sm:px-5">
                  <div className="min-w-0 flex-1">
                    <h3 className="truncate font-semibold" title={task.name}>{task.name}</h3>
                    <p className="text-xs text-muted-foreground tabular-nums">{task.prompts.length} 条提示词 · 版本 {task.prompt_revision}</p>
                  </div>
                  <Button disabled={busy} size="sm" variant="ghost" onClick={() => setEditing(true)}><Pencil />编辑</Button>
                  <div className="grid w-full grid-cols-2 rounded-full bg-surface-sunken p-1 sm:w-auto">
                    {["执行选图", "已执行记录"].map((label, i) => (
                      <button type="button" key={label} disabled={busy} aria-pressed={records === Boolean(i)}
                        onClick={() => setRecords(Boolean(i))}
                        className={cn("rounded-full px-3 py-1.5 text-xs font-medium", records === Boolean(i)
                          ? "bg-surface text-focus-accent shadow-xs" : "text-muted-foreground")}>{label}</button>
                    ))}
                  </div>
                </div>
                {first && <div className="flex flex-wrap items-center gap-3 bg-focus-accent/5 px-4 py-2 text-xs text-focus-accent">
                  <span>已提交 {receipt.image_count} 张</span>
                  <button type="button" disabled={busy} onClick={() => setRecords(true)}>查看记录</button>
                  <button type="button" disabled={busy} onClick={() => jump(first.conversation_id, first.first_turn_id)}>前往刚执行的会话 →</button>
                </div>}
                <PromptTaskExecution key={selectionRevision} defaults={props} task={task} hidden={records}
                  busy={busy} setBusy={setBusy} references={references} refreshing={refreshing}
                  refreshReferences={loadReferences} reloadTask={reloadTask} activeTaskCount={props.activeTaskCount}
                  onSuccess={async (result) => {
                    setReceipt(result);
                    await Promise.all([reloadTask(), loadReferences(), props.onExecuted(result.affected_conversation_ids)
                      .catch(() => toast.error("任务已提交，会话同步失败，请刷新页面"))]);
                  }} />
                {records && <PromptTaskRecords task={task} references={references} conversations={conversations}
                  formatTime={formatTime} jump={jump} />}
              </>
            ) : (
              <div className="m-auto space-y-3 text-center text-sm text-muted-foreground">
                <Images className="mx-auto size-10 text-subtle-foreground" />
                <p>选择或新建任务，开始批量生图</p>
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
