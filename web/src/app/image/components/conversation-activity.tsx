"use client";

import { useEffect, useMemo, useState } from "react";
import { LoaderCircle, Square, Star } from "lucide-react";

import { cn } from "@/lib/utils";
import type { ImageConversation } from "@/store/image-conversations";
import { imageActivity, type ImageFilter } from "../image-activity";

const filters = [
  ["all", "全部"], ["loading", "进行中"], ["success", "成功"], ["error", "失败"], ["favorite", "收藏"],
] as const;

export function ConversationActivity({ conversation, favorites, filter, onChange, stopping, onStopQueued }: {
  conversation: ImageConversation;
  favorites: Record<string, boolean>;
  filter: ImageFilter;
  onChange: (filter: ImageFilter) => void;
  stopping: boolean;
  onStopQueued: (conversationId: string) => Promise<void>;
}) {
  const { counts, batches } = useMemo(() => imageActivity(conversation, favorites), [conversation, favorites]);
  const active = useMemo(() => Array.from(batches.keys()).filter((id) => {
    const batch = batches.get(id)!;
    return batch.queued + batch.running > 0;
  }), [batches]);
  const [recent, setRecent] = useState<string[]>([]);
  useEffect(() => {
    if (active.length) {
      setRecent(active);
      return;
    }
    const timer = window.setTimeout(() => setRecent([]), 4000);
    return () => window.clearTimeout(timer);
  }, [active]);
  const ids = active.length ? active : recent;
  const progress = { total: 0, queued: 0, running: 0, success: 0, error: 0 };
  for (const id of ids) {
    const batch = batches.get(id);
    if (!batch) continue;
    progress.total += batch.total;
    progress.queued += batch.queued;
    progress.running += batch.running;
    progress.success += batch.success;
    progress.error += batch.error;
  }
  const done = progress.success + progress.error;
  const percent = progress.total ? Math.floor(done * 100 / progress.total) : 0;

  return (
    <div className="mx-auto w-full max-w-[980px] shrink-0 px-1 sm:px-0">
      <div className="flex items-center gap-1 overflow-x-auto text-xs [scrollbar-width:none]" role="group" aria-label="筛选当前会话图片">
        {filters.map(([key, label]) => {
          const activeFilter = key === filter || (key === "loading" && (filter === "queued" || filter === "running"));
          const value = activeFilter ? filter : key;
          return (
            <button
              type="button"
              key={key}
              aria-pressed={activeFilter}
              onClick={() => onChange(key)}
              className={cn(
                "inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2 whitespace-nowrap transition sm:h-8 sm:px-3",
                activeFilter ? "bg-stone-900 text-white dark:bg-white dark:text-stone-900" : "text-stone-500 hover:bg-stone-100 dark:text-stone-400 dark:hover:bg-white/10",
              )}
            >
              {key === "favorite" ? <Star className="size-3 fill-amber-400 text-amber-400" /> : null}
              {value === "queued" ? "排队" : value === "running" ? "生成中" : label}
              <span className="tabular-nums opacity-80">{counts[value]}</span>
            </button>
          );
        })}
      </div>
      {progress.total > 0 ? (
        <div className="mt-1.5 space-y-1 px-1 text-[11px] text-stone-500 tabular-nums dark:text-stone-400">
          <div className="flex flex-wrap items-center gap-x-2 sm:gap-x-4">
            <span className="mr-auto font-medium">
              {ids.length > 1 ? `${ids.length} 批` : "本批"} {done}/{progress.total} · {percent}%
            </span>
            <button type="button" onClick={() => onChange("success")}>成功 {progress.success}</button>
            <button type="button" className={progress.error ? "text-rose-500" : ""} onClick={() => onChange("error")}>失败 {progress.error}</button>
            <button type="button" onClick={() => onChange("running")}>生成中 {progress.running}</button>
            <button type="button" onClick={() => onChange("queued")}>排队 {progress.queued}</button>
            {progress.queued > 0 && (
              <button type="button" disabled={stopping}
                onClick={() => void onStopQueued(conversation.id)}
                title="只停止当前会话的排队任务，生成中的任务会继续完成"
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-rose-200 bg-rose-50 px-2 font-medium text-rose-600 hover:bg-rose-100 disabled:opacity-60 dark:border-rose-900 dark:bg-rose-950 dark:text-rose-300">
                {stopping ? <LoaderCircle className="size-3 animate-spin" /> : <Square className="size-2.5 fill-current" />}
                {stopping ? "停止中…" : "停止排队"}
              </button>
            )}
          </div>
          <div role="progressbar" aria-label="当前批次完成进度" aria-valuenow={percent} className="h-1 overflow-hidden rounded-full bg-stone-200 dark:bg-white/10">
            <div className="h-full rounded-full bg-sky-500 transition-[width]" style={{ width: `${percent}%` }} />
          </div>
        </div>
      ) : null}
    </div>
  );
}
