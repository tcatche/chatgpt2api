"use client";

import { useEffect, useMemo, useState } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ChevronDown, LoaderCircle, Square, Star } from "lucide-react";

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
  const [menuOpen, setMenuOpen] = useState(false);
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
    <div className="flex min-w-0 items-center gap-2 text-xs max-md:px-4 max-md:py-2 md:flex-wrap md:justify-end md:gap-3">
      <div className="hide-scrollbar flex min-w-0 items-center overflow-x-auto rounded-full bg-surface-sunken p-1" role="group" aria-label="筛选当前会话图片">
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
                "inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2.5 whitespace-nowrap transition-colors",
                activeFilter ? "bg-surface text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {key === "favorite" ? <Star className="size-3 fill-status-warning-dot text-status-warning-dot" /> : null}
              {value === "queued" ? "排队" : value === "running" ? "生成中" : label}
              <span className="tabular-nums opacity-80">{counts[value]}</span>
            </button>
          );
        })}
      </div>
      {progress.total > 0 ? (
        <div className="flex shrink-0 items-center gap-2 whitespace-nowrap text-muted-foreground tabular-nums">
          <Popover open={menuOpen} onOpenChange={setMenuOpen}>
            <PopoverTrigger className="relative flex items-center gap-1 rounded-full px-1.5 py-2 font-medium hover:text-foreground">
              {ids.length > 1 ? `${ids.length} 批` : "本批"} {done}/{progress.total} · {percent}%
              <ChevronDown className="size-3" />
              <span aria-hidden="true" className="absolute inset-x-1.5 bottom-0 h-0.5 overflow-hidden rounded-full bg-surface-sunken">
                <span className="block h-full rounded-full bg-primary transition-[width]" style={{ width: `${percent}%` }} />
              </span>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-44 p-1.5">
              {([["success", "成功"], ["running", "生成中"], ["queued", "排队"], ["error", "失败"]] as const).map(([key, label]) => (
                <button key={key} className="flex w-full justify-between rounded-xl px-3 py-2 text-sm tabular-nums hover:bg-surface-sunken"
                  onClick={() => { setMenuOpen(false); onChange(key); }}>
                  {label}<span>{progress[key]}</span>
                </button>
              ))}
            </PopoverContent>
          </Popover>
          {progress.queued > 0 && (
            <button type="button" disabled={stopping}
              onClick={() => void onStopQueued(conversation.id)}
              title="只停止当前会话的排队任务，生成中的任务会继续完成"
              className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-status-danger-fg/30 bg-status-danger-fg/10 px-2 font-medium text-status-danger-fg hover:bg-status-danger-fg/15 disabled:opacity-60">
              {stopping ? <LoaderCircle className="size-3 animate-spin" /> : <Square className="size-2.5 fill-current" />}
              {stopping ? "停止中…" : "停止排队"}
            </button>
          )}
          <progress className="sr-only" aria-label="当前批次完成进度" value={percent} max={100} />
        </div>
      ) : null}
    </div>
  );
}
