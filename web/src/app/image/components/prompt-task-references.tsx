"use client";

import { useMemo, useState } from "react";
import { Check, ExternalLink, ImageOff, RefreshCw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { PromptReferenceItem, PromptTaskDetail, PromptTaskExecuteTarget } from "@/lib/api";
import { cn } from "@/lib/utils";
import type { ImageConversationSummary } from "@/store/image-conversations";
import { buildDefaultNewConversationTitle, getReferenceRunStatus, PROMPT_TASK_MAX_REFERENCES } from "../prompt-task-utils";

export type Selection = PromptTaskExecuteTarget & {
  name: string;
  preview: string;
  file?: File;
};

export const controlClass = "h-9 min-w-0 w-full rounded-full bg-surface-sunken px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-focus-accent/40";

function Thumbnail({ src, name }: { src?: string; name: string }) {
  const [failed, setFailed] = useState("");
  if (!src || failed === src) {
    return <span className="grid size-full place-items-center bg-surface-sunken text-subtle-foreground"><ImageOff className="size-5" /></span>;
  }
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src} loading="lazy" alt={name} onError={() => setFailed(src)} className="size-full object-cover object-[center_20%]" />;
}

type HistoryProps = {
  task: PromptTaskDetail;
  references: PromptReferenceItem[];
  refreshing: boolean;
  refreshReferences: () => void;
  selected: Selection[];
  change: (items: Selection[]) => void;
};

export function ReferenceGrid({ task, references, refreshing, refreshReferences, selected, change }: HistoryProps) {
  const [query, setQuery] = useState("");
  const [onlyUnrun, setOnlyUnrun] = useState(false);
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return references.filter((item) => {
      if (onlyUnrun && getReferenceRunStatus(task.executions[item.rel], task.prompt_revision) === "executed") return false;
      return !needle || item.name.toLowerCase().includes(needle) ||
        item.conversations.some((c) => c.title.toLowerCase().includes(needle));
    });
  }, [query, onlyUnrun, references, task]);
  const checked = new Set(selected.map((item) => item.rel));
  const remaining = Math.max(0, PROMPT_TASK_MAX_REFERENCES - selected.length);

  function select(items: PromptReferenceItem[]) {
    const extra = items.filter((item) => !checked.has(item.rel)).slice(0, remaining);
    change([...selected, ...extra.map((item) => ({
      rel: item.rel, name: item.name, preview: item.thumbnail_url || item.url,
      conversation_id: item.conversations[0]?.id ?? null,
      new_conversation_title: buildDefaultNewConversationTitle(task.name, item.name),
    }))]);
  }

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="text-sm font-semibold">历史参考图 <span className="text-muted-foreground tabular-nums">{visible.length}</span></h4>
        <Button size="icon" variant="ghost" className="size-7" aria-label="刷新参考图" disabled={refreshing} onClick={refreshReferences}>
          <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
        </Button>
        <Input type="search" aria-label="搜索参考图" placeholder="搜索会话名或文件名" value={query}
          onChange={(e) => setQuery(e.target.value)} className="h-8 min-w-36 flex-1 rounded-full bg-surface-sunken sm:ml-auto sm:max-w-64" />
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <label className="mr-auto flex cursor-pointer items-center gap-2">
          <input type="checkbox" checked={onlyUnrun} className="size-4 accent-focus-accent"
            onChange={(e) => setOnlyUnrun(e.target.checked)} />仅看当前版本未执行
        </label>
        <Button size="sm" variant="secondary" disabled={!remaining || !visible.some((item) => !checked.has(item.rel))}
          onClick={() => select(visible)}>全选当前可见</Button>
        <Button size="sm" variant="ghost" disabled={!selected.length} onClick={() => change([])}>清空已选</Button>
      </div>
      {!remaining && <p className="text-xs text-muted-foreground">已选满 {PROMPT_TASK_MAX_REFERENCES} 张，请先移除部分参考图。</p>}
      {!visible.length && <p className="rounded-2xl bg-surface-sunken p-6 text-center text-sm text-muted-foreground">
        {refreshing ? "正在读取参考图…" : "没有符合条件的历史参考图"}
      </p>}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
        {visible.map((item) => {
          const active = checked.has(item.rel);
          const execution = task.executions[item.rel];
          const status = getReferenceRunStatus(execution, task.prompt_revision);
          return (
            <button type="button" key={item.rel} aria-pressed={active} disabled={!active && !remaining} title={item.name}
              onClick={() => active ? change(selected.filter((s) => s.rel !== item.rel)) : select([item])}
              className={cn("relative min-w-0 overflow-hidden rounded-2xl border text-left transition-colors disabled:opacity-60",
                active ? "border-focus-accent bg-focus-accent/5 ring-1 ring-focus-accent" : "border-border hover:border-focus-accent/60")}>
              <div className="aspect-[4/3] overflow-hidden"><Thumbnail src={item.thumbnail_url || item.url} name={item.name} /></div>
              <span className={cn("absolute top-2 left-2 rounded-full bg-surface/90 px-2 py-1 text-[10px] tabular-nums backdrop-blur",
                status === "outdated" && "text-focus-accent")}>
                {status === "executed" ? `已执行 ${execution.count} 次` : status === "outdated" ? "提示词已更新" : "未执行"}
              </span>
              <span className={cn("absolute top-2 right-2 grid size-5 place-items-center rounded-full border border-white/80",
                active ? "bg-focus-accent text-white" : "bg-black/15")}>{active && <Check className="size-3.5" />}</span>
              <span className="block truncate px-2 pt-2 text-xs font-medium">{item.conversations[0]?.title || item.name}</span>
              <span className="block truncate px-2 pt-1 pb-2 text-[11px] text-muted-foreground">
                {item.conversations.length > 1 ? `共 ${item.conversations.length} 个会话` : item.name}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

export function SelectedReferences({ task, references, selected, change }: Pick<HistoryProps, "task" | "references" | "selected" | "change">) {
  const byRel = new Map(references.map((ref) => [ref.rel, ref]));
  if (!selected.length) return null;
  return (
    <section className="space-y-2">
      <h4 className="text-sm font-semibold">已选参考图与目标会话</h4>
      {selected.map((item, index) => {
        const choices = byRel.get(item.rel)?.conversations ?? [];
        const lastId = task.executions[item.rel]?.conversation_id;
        const last = choices.find((c) => c.id === lastId);
        const invalid = item.conversation_id && !choices.some((c) => c.id === item.conversation_id);
        const update = (patch: Partial<Selection>) => change(selected.map((s, i) => i === index ? { ...s, ...patch } : s));
        return (
          <div key={item.file ? item.preview : item.rel} className="flex items-center gap-3 rounded-2xl border border-border p-2.5">
            <div className="size-12 shrink-0 overflow-hidden rounded-xl">
              <Thumbnail name={item.name} src={item.preview} />
            </div>
            <div className="grid min-w-0 flex-1 items-center gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
              <div className="text-xs">
                <p className="truncate" title={item.name}>{item.name}</p>
                {lastId && lastId !== item.conversation_id && <p className="truncate text-muted-foreground">上次：{last?.title || "原会话已删除"}</p>}
              </div>
              <div className="space-y-1.5">
                {!item.file && <select className={controlClass} aria-label={`${item.name} 的目标会话`}
                  value={item.conversation_id || ""} onChange={(event) => update({ conversation_id: event.target.value || null })}>
                  {invalid && <option disabled value={item.conversation_id!}>目标已失效，请重新选择</option>}
                  {choices.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}
                  <option value="">新建独立会话</option>
                </select>}
                {!item.conversation_id && <Input className="rounded-full" aria-label={`${item.name} 的新会话名`}
                  placeholder="新会话名" value={item.new_conversation_title ?? ""}
                  onChange={(event) => update({ new_conversation_title: event.target.value })} />}
              </div>
            </div>
            <Button type="button" variant="ghost" size="icon" aria-label={`移除 ${item.name}`} onClick={() => change(selected.filter((_, i) => i !== index))}><X /></Button>
          </div>
        );
      })}
    </section>
  );
}

type RecordProps = {
  task: PromptTaskDetail;
  references: PromptReferenceItem[];
  conversations: ImageConversationSummary[];
  formatTime: (value: string) => string;
  jump: (conversationId: string, turnId: string) => void;
};

export function PromptTaskRecords({ task, references, conversations, formatTime, jump }: RecordProps) {
  const byId = new Map(conversations.map((item) => [item.id, item]));
  const byRel = new Map(references.map((item) => [item.rel, item]));
  const records = Object.entries(task.executions).sort((a, b) => b[1].last_executed_at.localeCompare(a[1].last_executed_at));
  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 sm:p-5">
      {!records.length && <p className="py-12 text-center text-sm text-muted-foreground">当前任务还没有执行记录</p>}
      {records.map(([rel, execution]) => {
        const ref = byRel.get(rel);
        const conversation = byId.get(execution.conversation_id);
        const active = conversation ? conversation.stats.queued + conversation.stats.running : 0;
        const current = getReferenceRunStatus(execution, task.prompt_revision) === "executed";
        return (
          <article key={rel} className="flex flex-wrap items-center gap-3 rounded-2xl border border-border p-3 text-xs tabular-nums">
            <div className="size-16 overflow-hidden rounded-xl sm:size-20">
              <Thumbnail src={ref?.thumbnail_url || ref?.url} name={ref?.name ?? rel} />
            </div>
            <div className="min-w-36 flex-1 space-y-1.5">
              <p className="truncate text-sm font-semibold">{conversation?.title || "原会话已删除"}</p>
              <p className="text-muted-foreground">已执行 {execution.count} 次 · {formatTime(execution.last_executed_at)}</p>
              <span className={cn("inline-block rounded-full bg-surface-sunken px-2 py-1", !current && "text-focus-accent")}>
                {current ? "最新版本" : "提示词已更新"}
              </span>
              {conversation && <p>会话整体：{conversation.imageCount} 张成功 · {conversation.failedCount} 张失败
                {active > 0 && <span className="text-focus-accent"> · {active} 轮进行中/排队</span>}
              </p>}
            </div>
            {conversation && <Button type="button" variant="secondary" size="sm" className="ml-auto"
              onClick={() => jump(conversation.id, execution.first_turn_id)}>前往会话<ExternalLink /></Button>}
          </article>
        );
      })}
    </div>
  );
}
