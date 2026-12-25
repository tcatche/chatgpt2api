"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Ellipsis, ImageIcon, Images, LoaderCircle, MessageSquarePlus, Pencil, Pin, PinOff, Search, Trash2, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { request } from "@/lib/request";
import { cn } from "@/lib/utils";
import type { CardChanges, ImageConversationSummary } from "@/store/image-conversations";

type ImageSidebarProps = {
  conversations: ImageConversationSummary[];
  isLoadingHistory: boolean;
  selectedConversationId: string | null;
  onCreateDraft: () => void;
  onOpenFailureManager?: () => void;
  onSelectConversation: (id: string) => void;
  onDeleteConversation: (id: string) => void | Promise<void>;
  onCardChange: (id: string, changes: CardChanges) => Promise<void>;
  onRenameConversation: (id: string, title: string) => void | Promise<void>;
  formatConversationTime: (value: string) => string;
  hideActionButtons?: boolean;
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
    <span ref={container} className="flex h-20 w-16 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-stone-100 text-stone-400 ring-1 ring-black/5 dark:bg-stone-800">
      {src ? (
        <img src={src} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer"
          className="size-full object-cover object-[center_30%]" onError={() => setSrc("")} />
      ) : <ImageIcon className="size-5" />}
    </span>
  );
}

const actionClass = "flex h-9 w-full items-center gap-2 rounded-lg px-2 text-sm hover:bg-stone-100 focus-visible:bg-stone-100 dark:hover:bg-white/10";

export function ImageSidebar({
  conversations,
  isLoadingHistory,
  selectedConversationId,
  onCreateDraft,
  onOpenFailureManager,
  onSelectConversation,
  onDeleteConversation,
  onCardChange,
  onRenameConversation,
  formatConversationTime,
  hideActionButtons = false,
}: ImageSidebarProps) {
  const [query, setQuery] = useState("");
  const [menuId, setMenuId] = useState<string | null>(null);
  const term = query.trim().toLocaleLowerCase();
  const visible = term ? conversations.filter((item) => item.title.toLocaleLowerCase().includes(term)) : conversations;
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
    <aside aria-label="生图会话" className="h-full min-h-0 overflow-hidden">
      <div className="flex h-full min-h-0 flex-col gap-2 py-1 sm:gap-3 sm:py-2">
        {!hideActionButtons && (
          <div className="flex items-center gap-2">
            <Button className="h-10 flex-1 rounded-xl bg-stone-950 text-white hover:bg-stone-800" onClick={() => { setQuery(""); onCreateDraft(); }}>
              <MessageSquarePlus className="size-4" />
              新建对话
            </Button>
            {onOpenFailureManager ? (
              <Button
                type="button"
                variant="outline"
                title="跨会话失败管理（去重排查、导出与清理）"
                onClick={onOpenFailureManager}
                className="relative h-10 shrink-0 rounded-xl border-stone-200 bg-white px-3 text-xs font-medium text-stone-700 hover:bg-stone-50 dark:border-white/15 dark:bg-white/5 dark:text-stone-200"
              >
                <AlertTriangle className={cn("size-4", totalFailedCount > 0 ? "text-rose-500" : "text-stone-400")} />
                <span>失败</span>
                {totalFailedCount > 0 ? (
                  <span className="rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] leading-none font-semibold text-white tabular-nums">
                    {totalFailedCount > 99 ? "99+" : totalFailedCount}
                  </span>
                ) : null}
              </Button>
            ) : null}
          </div>
        )}
        {hideActionButtons && onOpenFailureManager ? (
          <Button
            type="button"
            variant="outline"
            onClick={onOpenFailureManager}
            className="h-9 w-full justify-between rounded-xl border-stone-200 bg-white px-3 text-xs font-medium text-stone-700 hover:bg-stone-50 dark:border-white/15 dark:bg-white/5 dark:text-stone-200"
          >
            <span className="inline-flex items-center gap-1.5">
              <AlertTriangle className={cn("size-3.5", totalFailedCount > 0 ? "text-rose-500" : "text-stone-400")} />
              失败管理（跨会话去重）
            </span>
            {totalFailedCount > 0 ? (
              <span className="rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] leading-none font-semibold text-white tabular-nums">
                {totalFailedCount}
              </span>
            ) : (
              <span className="text-[11px] text-stone-400">0</span>
            )}
          </Button>
        ) : null}

        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-stone-400" />
          <input value={query} placeholder="搜索会话名称" aria-label="搜索会话名称"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Escape" && query) { event.stopPropagation(); setQuery(""); } }}
            className="h-9 w-full rounded-xl border border-stone-200 bg-white/80 pr-9 pl-9 text-sm outline-none placeholder:text-stone-400 focus:border-stone-400 dark:border-white/10 dark:bg-white/5" />
          {query && <button type="button" aria-label="清空搜索" onClick={() => setQuery("")}
            className="absolute top-0 right-0 flex size-9 items-center justify-center text-stone-500"><X className="size-4" /></button>}
        </div>
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto py-0.5 pr-1 [scrollbar-width:thin]">
          {isLoadingHistory ? (
            <div className="flex items-center gap-2 px-2 py-3 text-sm text-stone-500">
              <LoaderCircle className="size-4 animate-spin" />正在读取会话记录
            </div>
          ) : !visible.length ? (
            <div className="px-2 py-3 text-sm leading-6 text-stone-500">
              {term ? "没有匹配的会话" : "还没有图片记录，输入提示词后会在这里显示。"}
            </div>
          ) : visible.map((item) => {
            const active = item.id === selectedConversationId;
            const { queued, running } = item.stats;
            const editing = editingId === item.id;
            return (
              <div key={item.id} className={cn(
                "group relative flex items-center gap-3 rounded-2xl border p-2 transition-colors",
                active
                  ? "border-stone-400 bg-stone-100/90 shadow-sm dark:border-stone-500 dark:bg-white/10"
                  : "border-stone-200/80 bg-white/80 hover:border-stone-300 hover:bg-white dark:border-white/10 dark:bg-white/5",
              )}>
                <Cover key={item.coverUrl} id={item.id} url={item.coverUrl} />
                {item.pinned && (
                  <span className="pointer-events-none absolute top-1.5 left-1.5 rounded-full bg-stone-900/80 p-1 text-white" title="已置顶">
                    <Pin className="size-3 fill-white" />
                  </span>
                )}
                <div className="flex min-h-20 min-w-0 flex-1 flex-col justify-center gap-1">
                  {editing ? (
                    <input ref={editInputRef} value={editingTitle} aria-label="会话名称"
                      onChange={(event) => setEditingTitle(event.target.value)}
                      onBlur={commitRename}
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing) return;
                        if (event.key === "Enter") event.currentTarget.blur();
                        if (event.key === "Escape") { event.stopPropagation(); cancelRename(); }
                      }}
                      className="w-full rounded border border-stone-300 bg-white px-1 py-0.5 text-sm outline-none focus:border-stone-500" />
                  ) : (
                    <button type="button" aria-current={active ? "true" : undefined}
                      onClick={() => onSelectConversation(item.id)}
                      className="pr-6 text-left text-sm leading-[18px] font-semibold after:absolute after:inset-0 after:rounded-2xl focus-visible:after:ring-2">
                      <span className="line-clamp-2 break-all" title={item.title}>{item.title || "未命名会话"}</span>
                    </button>
                  )}
                  <div className="flex items-center gap-1.5 text-xs text-stone-500 tabular-nums">
                    <Images className="size-3.5" />{item.imageCount} 张<span>·</span>{item.turnCount} 轮
                  </div>
                  <div className="flex flex-wrap gap-x-2 text-[11px] leading-4 tabular-nums">
                    {running > 0 && <span className="text-blue-600">生成中 {running}</span>}
                    {queued > 0 && <span className="text-amber-700">排队 {queued}</span>}
                    {item.failedCount > 0 && <span className="text-rose-600">失败 {item.failedCount}</span>}
                    {!running && !queued && <time className="text-stone-500">{formatConversationTime(item.updatedAt)}</time>}
                  </div>
                </div>
                {!editing && (
                  <Popover open={menuId === item.id} onOpenChange={(open) => setMenuId(open ? item.id : null)}>
                    <PopoverTrigger asChild>
                      <button type="button" aria-label="会话操作" className="absolute top-1.5 right-1 flex size-8 items-center justify-center rounded-lg text-stone-500 hover:bg-black/5">
                        <Ellipsis className="size-4" />
                      </button>
                    </PopoverTrigger>
                    <PopoverContent align="end" className="w-44 rounded-xl border-stone-200 p-1.5"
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
                      <button className={cn(actionClass, "text-rose-600")} onClick={() => { setMenuId(null); void onDeleteConversation(item.id); }}>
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
