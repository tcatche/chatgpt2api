"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Ellipsis, ImageIcon, Images, LoaderCircle, Pencil, Pin, PinOff, Plus, Search, Trash2, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { request } from "@/lib/request";
import { cn } from "@/lib/utils";
import {
  sortImageConversations,
  type CardChanges,
  type ImageConversationSortBy,
  type ImageConversationSummary,
} from "@/store/image-conversations";

type ImageSidebarProps = {
  conversations: ImageConversationSummary[];
  isLoadingHistory: boolean;
  selectedConversationId: string | null;
  sortBy?: ImageConversationSortBy;
  onSortByChange?: (sortBy: ImageConversationSortBy) => void;
  onCreateDraft: () => void;
  onOpenPromptTasks?: () => void;
  onOpenFailureManager?: () => void;
  onSelectConversation: (id: string) => void;
  onDeleteConversation: (id: string) => void | Promise<void>;
  onCardChange: (id: string, changes: CardChanges) => Promise<void>;
  onRenameConversation: (id: string, title: string) => void | Promise<void>;
  formatConversationTime: (value: string) => string;
};

function Cover({ id, url }: { id: string; url: string }) {
  const container = useRef<HTMLSpanElement>(null);
  const inline = url.startsWith("inline:");
  const [src, setSrc] = useState(() =>
    inline ? "" : url.startsWith("/image-thumbnails/") ? request.getUri({ url }) : url,
  );

  useEffect(() => {
    if (!inline || !container.current) return;
    const controller = new AbortController();
    let objectUrl = "";
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      void request.get<Blob>(`/api/image-conversations/${encodeURIComponent(id)}/cover`, {
        responseType: "blob", signal: controller.signal,
      }).then(({ data }) => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(data);
        setSrc(objectUrl);
      }).catch(() => { /* 损坏或已删除的旧图保留占位符。 */ });
    }, { rootMargin: "100px" });
    observer.observe(container.current);
    return () => {
      controller.abort();
      observer.disconnect();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [id, inline]);

  return (
    <span ref={container} className="flex h-14 w-11 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-surface-sunken text-subtle-foreground">
      {src ? (
        <img src={src} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer"
          className="size-full object-cover object-[center_30%]" onError={() => setSrc("")} />
      ) : <ImageIcon className="size-5" />}
    </span>
  );
}

const actionClass = "flex h-8 w-full items-center gap-2 rounded-lg px-2 text-sm hover:bg-surface-sunken focus-visible:bg-surface-sunken";

export function ImageSidebar({
  conversations,
  isLoadingHistory,
  selectedConversationId,
  sortBy = "updatedAt",
  onSortByChange,
  onCreateDraft,
  onOpenPromptTasks,
  onOpenFailureManager,
  onSelectConversation,
  onDeleteConversation,
  onCardChange,
  onRenameConversation,
  formatConversationTime,
}: ImageSidebarProps) {
  const [query, setQuery] = useState("");
  const [menuId, setMenuId] = useState<string | null>(null);
  const term = query.trim().toLocaleLowerCase();
  const visible = useMemo(() => {
    const filtered = term
      ? conversations.filter((item) => item.title.toLocaleLowerCase().includes(term))
      : conversations;
    return sortImageConversations(filtered, sortBy);
  }, [conversations, sortBy, term]);
  const totalFailedCount = conversations.reduce((sum, item) => sum + (item.failedCount || 0), 0);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const editInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editingId && editInputRef.current) {
      editInputRef.current.focus();
      editInputRef.current.select();
    }
  }, [editingId]);

  const startRename = useCallback((conversation: ImageConversationSummary) => {
    setMenuId(null);
    setEditingId(conversation.id);
    setEditingTitle(conversation.title);
  }, []);

  const commitRename = useCallback(() => {
    const trimmed = editingTitle.trim();
    if (editingId && trimmed) {
      void onRenameConversation(editingId, trimmed);
    }
    setEditingId(null);
    setEditingTitle("");
  }, [editingId, editingTitle, onRenameConversation]);

  const cancelRename = useCallback(() => {
    setEditingId(null);
    setEditingTitle("");
  }, []);
  return (
    <aside aria-label="生图会话" className="h-full min-h-0 flex-1 overflow-hidden">
      <div className="flex h-full min-h-0 flex-col gap-3 pb-3">
        <div className={cn("items-center gap-2", onOpenPromptTasks && onOpenFailureManager ? "grid grid-cols-2" : "flex")}>
          <Button className="col-span-2 flex-1 gap-1 rounded-full px-3" onClick={() => { setQuery(""); onCreateDraft(); }}>
            <Plus className="size-4" />
            新建
          </Button>
          {onOpenPromptTasks && (
            <Button type="button" variant="secondary" className="gap-1.5 rounded-full px-2 text-xs" onClick={onOpenPromptTasks}>
              <Images className="size-4 text-focus-accent" />
              生图任务
            </Button>
          )}
          {onOpenFailureManager ? (
            <Button
              type="button"
              variant="secondary"
              title="跨会话失败管理（去重排查、导出与清理）"
              onClick={onOpenFailureManager}
              className="gap-1 rounded-full px-1.5 text-xs"
            >
              <AlertTriangle className={cn("size-4", totalFailedCount > 0 ? "text-status-danger-fg" : "text-subtle-foreground")} />
              <span>失败管理</span>
              {totalFailedCount > 0 ? (
                <span className="rounded-full bg-status-danger-fg/10 px-1.5 py-0.5 text-xs leading-none font-semibold text-status-danger-fg tabular-nums">
                  {totalFailedCount > 99 ? "99+" : totalFailedCount}
                </span>
              ) : null}
            </Button>
          ) : null}
        </div>
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-subtle-foreground" />
          <input value={query} placeholder="搜索会话名称" aria-label="搜索会话名称"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Escape" && query) { event.stopPropagation(); setQuery(""); } }}
            className="h-9 w-full rounded-full border-0 bg-surface-sunken/70 px-9 text-base outline-none placeholder:text-subtle-foreground focus-visible:ring-2 focus-visible:ring-focus-accent/40 sm:text-sm" />
          {query && <button type="button" aria-label="清空搜索" onClick={() => setQuery("")}
            className="absolute top-0 right-0 flex size-9 items-center justify-center text-muted-foreground"><X className="size-4" /></button>}
        </div>
        {onSortByChange ? (
          <div role="group" aria-label="会话排序方式" className="grid grid-cols-2 rounded-full bg-surface-sunken/75 p-0.5 text-xs">
            {([
              ["updatedAt", "按更新时间"],
              ["createdAt", "按创建时间"],
            ] as const).map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={sortBy === value}
                onClick={() => onSortByChange(value)}
                className={cn(
                  "rounded-full py-1 text-center transition-colors",
                  sortBy === value
                    ? "bg-surface font-medium text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {label}
              </button>
            ))}
          </div>
        ) : null}
        <div className="thin-scroll -mx-2 min-h-0 flex-1 space-y-1 overflow-y-auto px-2 py-1">
          {isLoadingHistory ? (
            <div className="flex items-center gap-2 px-2 py-3 text-sm text-muted-foreground">
              <LoaderCircle className="size-4 animate-spin" />正在读取会话记录
            </div>
          ) : !visible.length ? (
            <div className="px-2 py-3 text-sm leading-6 text-muted-foreground">
              {term ? "没有匹配的会话" : "还没有图片记录，输入提示词后会在这里显示。"}
            </div>
          ) : visible.map((item) => {
            const active = item.id === selectedConversationId;
            const { queued, running } = item.stats;
            const editing = editingId === item.id;
            return (
              <div key={item.id} className={cn(
                "group relative flex items-center gap-2.5 rounded-2xl p-2.5 transition-colors",
                active
                  ? "border border-[var(--card-border)] bg-surface shadow-xs"
                  : "border border-transparent hover:bg-surface/80",
              )}>
                <Cover key={item.coverUrl} id={item.id} url={item.coverUrl} />
                {item.pinned && (
                  <span className="pointer-events-none absolute top-1.5 left-1.5 rounded-full bg-black/75 p-1 text-white" title="已置顶">
                    <Pin className="size-3 fill-white" />
                  </span>
                )}
                <div className="flex min-h-14 min-w-0 flex-1 flex-col justify-center gap-1">
                  {editing ? (
                    <input ref={editInputRef} value={editingTitle} aria-label="会话名称"
                      onChange={(event) => setEditingTitle(event.target.value)}
                      onBlur={commitRename}
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing) return;
                        if (event.key === "Enter") event.currentTarget.blur();
                        if (event.key === "Escape") { event.stopPropagation(); cancelRename(); }
                      }}
                      className="w-full rounded border border-border-strong bg-surface px-1 py-0.5 text-base sm:text-sm outline-none focus:border-border-strong" />
                  ) : (
                    <button type="button" aria-current={active ? "true" : undefined}
                      onClick={() => onSelectConversation(item.id)}
                      className="pr-6 text-left text-sm leading-[18px] font-semibold after:absolute after:inset-0 after:rounded-2xl focus-visible:after:ring-2">
                      <span className="block truncate" title={item.title}>{item.title || "未命名会话"}</span>
                    </button>
                  )}
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                    <Images className="size-3.5" />{item.imageCount} 张<span>·</span>{item.turnCount} 轮
                  </div>
                  <div className="flex flex-wrap gap-x-2 text-xs leading-4 tabular-nums">
                    {running > 0 && <span className="text-status-warning-fg">生成中 {running}</span>}
                    {queued > 0 && <span className="text-status-warning-fg">排队 {queued}</span>}
                    {item.failedCount > 0 && <span className="text-status-danger-fg">失败 {item.failedCount}</span>}
                    {!running && !queued && (
                      <time
                        className="text-muted-foreground"
                        title={`创建于 ${formatConversationTime(item.createdAt || item.updatedAt)} · 更新于 ${formatConversationTime(item.updatedAt)}`}
                      >
                        {formatConversationTime(sortBy === "createdAt" ? (item.createdAt || item.updatedAt) : item.updatedAt)}
                      </time>
                    )}
                  </div>
                </div>
                {!editing && (
                  <Popover open={menuId === item.id} onOpenChange={(open) => setMenuId(open ? item.id : null)}>
                    <PopoverTrigger asChild>
                      <button type="button" aria-label="会话操作" className="absolute top-1.5 right-1 flex size-8 items-center justify-center rounded-full text-muted-foreground hover:bg-surface-sunken">
                        <Ellipsis className="size-4" />
                      </button>
                    </PopoverTrigger>
                    <PopoverContent align="end" className="w-44 rounded-2xl border-border p-1.5"
                      onCloseAutoFocus={(event) => { if (editInputRef.current) event.preventDefault(); }}>
                      <button className={actionClass} onClick={() => { setMenuId(null); void onCardChange(item.id, { pinned: !item.pinned }); }}>
                        {item.pinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
                        {item.pinned ? "取消置顶" : "置顶会话"}
                      </button>
                      <button className={actionClass} onClick={() => startRename(item)}>
                        <Pencil className="size-4" />重命名会话
                      </button>
                      {item.cover && <button className={actionClass} onClick={() => { setMenuId(null); void onCardChange(item.id, { cover: "" }); }}>
                        <ImageIcon className="size-4" />恢复默认封面
                      </button>}
                      <button className={cn(actionClass, "text-status-danger-fg")} onClick={() => { setMenuId(null); void onDeleteConversation(item.id); }}>
                        <Trash2 className="size-4" />删除会话
                      </button>
                    </PopoverContent>
                  </Popover>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </aside>
  );
}
