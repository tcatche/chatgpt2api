"use client";

import { memo, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUpToLine, ChevronDown, Download, Ellipsis, ListChecks, LoaderCircle, Replace, RotateCcw, SlidersHorizontal, Square, Star, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import type { ImageConversation, ImageTurn } from "@/store/image-conversations";

import { RetryPromptEditor, type EditedRetry, type ReplaceSourcesByScope } from "./retry-prompt-editor";
import { ERROR_LABELS, deleteErrorsByImageIds, loadingState, retryReason, type ErrorReason } from "../image-activity";

const defaultReasons: ErrorReason[] = ["quota_exhausted", "no_available_account", "network_error"];

type ExportOption = {
  key: string;
  label: string;
  description: string;
  icon: React.ReactNode;
  count: (conversation: ImageConversation) => number;
  build: (conversation: ImageConversation) => { filename: string; content: string; mime: string };
};

function fileTimestamp(date = new Date()) {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function conversationFileStem(conversation: ImageConversation) {
  const title = conversation.title.trim() || conversation.id;
  return title.replace(/[\\/:*?"<>|]+/g, "_").slice(0, 40);
}

function exportFilename(conversation: ImageConversation, suffix: string) {
  return `${conversationFileStem(conversation)}-${fileTimestamp()}-${suffix}`;
}

function collectSuccessUrls(conversation: ImageConversation) {
  const urls: string[] = [];
  for (const turn of conversation.turns) {
    for (const image of turn.images) {
      if (image.status === "success" && image.url) {
        urls.push(image.url);
      }
    }
  }
  return Array.from(new Set(urls));
}

function collectFailedImages(conversation: ImageConversation) {
  const failed: Array<Record<string, unknown>> = [];
  conversation.turns.forEach((turn, turnIndex) => {
    turn.images.forEach((image, imageIndex) => {
      if (image.status !== "error") return;
      failed.push({
        conversation_id: conversation.id,
        conversation_title: conversation.title,
        turn_index: turnIndex + 1,
        turn_id: turn.id,
        image_index: imageIndex + 1,
        image_id: image.id,
        task_id: image.taskId,
        error: image.error,
        prompt: turn.prompt,
        model: turn.model,
        mode: turn.mode,
        size: turn.size,
        quality: turn.quality,
        created_at: turn.createdAt,
      });
    });
  });
  return failed;
}

function collectSuccessPrompts(conversation: ImageConversation) {
  const prompts: string[] = [];
  for (const turn of conversation.turns) {
    if (turn.prompt.trim() && turn.images.some((image) => image.status === "success")) {
      prompts.push(turn.prompt.trim());
    }
  }
  return Array.from(new Set(prompts));
}

function collectFailedPrompts(conversation: ImageConversation) {
  const prompts: string[] = [];
  for (const turn of conversation.turns) {
    if (turn.prompt.trim() && turn.images.some((image) => image.status === "error")) {
      prompts.push(turn.prompt.trim());
    }
  }
  return Array.from(new Set(prompts));
}

const EXPORT_OPTIONS: ExportOption[] = [
  {
    key: "urls",
    label: "导出图片地址",
    description: "本会话全部成功图片的 URL，txt 一行一个",
    icon: <Download className="size-3.5" />,
    count: (conversation) => collectSuccessUrls(conversation).length,
    build: (conversation) => ({
      filename: exportFilename(conversation, "图片地址.txt"),
      content: `${collectSuccessUrls(conversation).join("\n")}\n`,
      mime: "text/plain",
    }),
  },
  {
    key: "success-prompts",
    label: "导出成功提示词",
    description: "生成成功图片的提示词，txt 一行一条",
    icon: <Download className="size-3.5" />,
    count: (conversation) => collectSuccessPrompts(conversation).length,
    build: (conversation) => ({
      filename: exportFilename(conversation, "成功提示词.txt"),
      content: `${collectSuccessPrompts(conversation).join("\n")}\n`,
      mime: "text/plain",
    }),
  },
  {
    key: "conversation",
    label: "导出会话文件",
    description: "整个会话的 JSON，可用于备份或迁移",
    icon: <Download className="size-3.5" />,
    count: (conversation) => conversation.turns.length,
    build: (conversation) => ({
      filename: exportFilename(conversation, "会话.json"),
      content: `${JSON.stringify(conversation, null, 2)}\n`,
      mime: "application/json",
    }),
  },
  {
    key: "failed",
    label: "导出失败任务",
    description: "失败图片的 JSON，含错误原因与提示词",
    icon: <Download className="size-3.5" />,
    count: (conversation) => collectFailedImages(conversation).length,
    build: (conversation) => ({
      filename: exportFilename(conversation, "失败任务.json"),
      content: `${JSON.stringify(collectFailedImages(conversation), null, 2)}\n`,
      mime: "application/json",
    }),
  },
  {
    key: "failed-prompts",
    label: "导出失败提示词",
    description: "出现失败图片的提示词，txt 一行一条",
    icon: <Download className="size-3.5" />,
    count: (conversation) => collectFailedPrompts(conversation).length,
    build: (conversation) => ({
      filename: exportFilename(conversation, "失败提示词.txt"),
      content: `${collectFailedPrompts(conversation).join("\n")}\n`,
      mime: "text/plain",
    }),
  },
];

function downloadTextFile(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

function turnStatusLabel(status: ImageTurn["status"]) {
  if (status === "queued") return "排队中";
  if (status === "generating") return "处理中";
  if (status === "success") return "已完成";
  return "失败";
}

export type ConversationToolbarProps = {
  conversation: ImageConversation | null;
  /** 已收藏的图片 url 表，用于统计和重生成收藏图 */
  favoriteUrls?: Record<string, boolean>;
  onBatchRegenerate: (conversationId: string, turnIds: string[]) => void | Promise<void>;
  onRetryEdited: (conversationId: string, items: EditedRetry[]) => Promise<boolean>;
  onBatchRegenerateErrors: (conversationId: string, imageIds?: ReadonlySet<string>) => void | Promise<void>;
  onBatchDeleteErrors: (conversationId: string, imageIds: ReadonlySet<string>) => Promise<boolean>;
  onBatchRegenerateFavorites: (conversationId: string) => void | Promise<void>;
  stopping: boolean;
  onStopQueued: (conversationId: string) => Promise<void>;
  prioritizing?: boolean;
  onPrioritizeQueued?: (conversationId: string) => Promise<void>;
  formatConversationTime: (value: string) => string;
  mobileTarget: HTMLDivElement | null;
};

export const ConversationToolbar = memo(function ConversationToolbar({
  conversation,
  favoriteUrls = {},
  onBatchRegenerate,
  onBatchRegenerateErrors,
  onBatchDeleteErrors,
  onRetryEdited,
  onBatchRegenerateFavorites,
  stopping,
  onStopQueued,
  prioritizing = false,
  onPrioritizeQueued,
  formatConversationTime,
  mobileTarget,
}: ConversationToolbarProps) {
  const [menuOpen, setMenuOpen] = useState<"mobile" | "desktop" | false>(false);
  const [failureDialogMode, setFailureDialogMode] = useState<"retry" | "delete" | null>(null);
  const [replaceSources, setReplaceSources] = useState<ReplaceSourcesByScope | null>(null);
  const [reasons, setReasons] = useState<ErrorReason[]>(defaultReasons);
  const [showDetails, setShowDetails] = useState(false);
  const [selectedDetails, setSelectedDetails] = useState<Set<string>>(new Set());
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchSelection, setBatchSelection] = useState<string[]>([]);
  const [batchQuery, setBatchQuery] = useState("");
  const [batchVisibleCount, setBatchVisibleCount] = useState(50);
  const [batchSubmitting, setBatchSubmitting] = useState(false);
  // ref 同步锁：state 更新要等重渲染，连点两下时靠这个挡住第二次
  const batchLockRef = useRef(false);

  useEffect(() => {
    if (!batchOpen) return;
    setBatchSelection((current) =>
      current.filter((id) => conversation?.turns.some((turn) => turn.id === id) ?? false),
    );
  }, [batchOpen, conversation]);

  const {
    regenerableTurns,
    regenerableIds,
    errorTurnIds,
    errorImageCount,
    activeImageCount,
    queuedImageCount,
    favoriteImageCount,
  } = useMemo(() => {
    if (!conversation) {
      return {
        regenerableTurns: [] as ImageTurn[],
        regenerableIds: [] as string[],
        errorTurnIds: [] as string[],
        errorImageCount: 0,
        activeImageCount: 0,
        queuedImageCount: 0,
        favoriteImageCount: 0,
      };
    }
    const nextRegenerableTurns: ImageTurn[] = [];
    const nextRegenerableIds: string[] = [];
    const nextErrorTurnIds: string[] = [];
    let nextErrorImageCount = 0;
    let nextActiveImageCount = 0;
    let nextQueuedImageCount = 0;
    let nextFavoriteImageCount = 0;

    for (const turn of conversation.turns) {
      const hasPrompt = Boolean(turn.prompt.trim());
      const isRegenerable = hasPrompt && turn.status !== "queued" && turn.status !== "generating";
      let turnHasError = turn.status === "error";

      for (const image of turn.images) {
        if (image.status === "loading" && !turn.resultsDeleted && !image.removed) {
          nextActiveImageCount += 1;
          if (loadingState(turn, image) === "queued") nextQueuedImageCount += 1;
        } else if (image.status === "error") {
          turnHasError = true;
          if (retryReason(turn, image)) {
            nextErrorImageCount += 1;
          }
        } else if (image.status === "success" && hasPrompt && favoriteUrls[image.url ?? ""]) {
          nextFavoriteImageCount += 1;
        }
      }

      if (isRegenerable) {
        nextRegenerableTurns.push(turn);
        nextRegenerableIds.push(turn.id);
        if (turnHasError) {
          nextErrorTurnIds.push(turn.id);
        }
      }
    }

    return {
      regenerableTurns: nextRegenerableTurns,
      regenerableIds: nextRegenerableIds,
      errorTurnIds: nextErrorTurnIds,
      errorImageCount: nextErrorImageCount,
      activeImageCount: nextActiveImageCount,
      queuedImageCount: nextQueuedImageCount,
      favoriteImageCount: nextFavoriteImageCount,
    };
  }, [conversation, favoriteUrls]);

  const { failureGroups, details } = useMemo(() => {
    const groups = new Map<ErrorReason, string[]>();
    const details = new Map<string, string[]>();
    for (const turn of conversation?.turns ?? []) {
      for (const image of turn.images) {
        const reason = retryReason(turn, image);
        if (!reason) continue;
        const ids = groups.get(reason) ?? [];
        ids.push(image.id);
        groups.set(reason, ids);
        if (reason === "unknown") {
          const message = image.error?.trim() || "未提供错误信息";
          const group = details.get(message) ?? [];
          group.push(image.id);
          details.set(message, group);
        }
      }
    }
    return { failureGroups: groups, details };
  }, [conversation]);

  const selectedFailures = new Set(reasons.flatMap((reason) => failureGroups.get(reason) ?? []));
  let selectedDetailCount = 0;
  for (const [message, ids] of details) {
    if (!selectedDetails.has(message)) continue;
    selectedDetailCount += ids.length;
    ids.forEach((id) => selectedFailures.add(id));
  }

  if (!conversation) {
    return null;
  }

  const selectedTurns = regenerableTurns.filter((turn) => batchSelection.includes(turn.id));
  const selectedImageCount = selectedTurns.reduce(
    (sum, turn) => sum + Math.max(1, turn.count || turn.images.length || 1),
    0,
  );

  const toggleBatchTurn = (turnId: string, checked: boolean) => {
    setBatchSelection((current) =>
      checked ? Array.from(new Set([...current, turnId])) : current.filter((id) => id !== turnId),
    );
  };

  const handleExport = (option: ExportOption) => {
    const { filename, content, mime } = option.build(conversation);
    downloadTextFile(filename, content, mime);
    setMenuOpen(false);
  };

  const handleBatchRegenerateErrors = async (imageIds?: ReadonlySet<string>) => {
    if (batchLockRef.current || errorImageCount === 0) return;
    batchLockRef.current = true;
    setBatchSubmitting(true);
    try {
      await onBatchRegenerateErrors(conversation.id, imageIds);
      setFailureDialogMode(null);
      setMenuOpen(false);
      setBatchOpen(false);
      setBatchSelection([]);
    } finally {
      batchLockRef.current = false;
      setBatchSubmitting(false);
    }
  };

  const handleBatchDeleteErrors = async (imageIds: ReadonlySet<string>) => {
    if (batchLockRef.current || errorImageCount === 0 || imageIds.size === 0) return;
    batchLockRef.current = true;
    setBatchSubmitting(true);
    try {
      if (await onBatchDeleteErrors(conversation.id, imageIds)) {
        setFailureDialogMode(null);
        setMenuOpen(false);
      }
    } finally {
      batchLockRef.current = false;
      setBatchSubmitting(false);
    }
  };

  const openPromptEditor = () => {
    // 固定本次预览范围，后续状态变化的图片不自动加入。
    const byScope: ReplaceSourcesByScope = { failed: [], success: [], favorite: [], all: [] };
    conversation.turns.forEach((turn, index) => {
      if (turn.promptDeleted || !turn.prompt.trim()) return;
      const turnCount = Math.max(1, turn.count || turn.images.length || 1);
      const failed = turn.images.filter((image) => retryReason(turn, image));
      const success = turn.resultsDeleted ? [] : turn.images.filter((image) => image.status === "success" && !image.removed);
      const favorites = success.filter((image) => Boolean(favoriteUrls[image.url ?? ""]));
      const hasTimeout = failed.some((image) => retryReason(turn, image) === "timeout");
      if (failed.length) {
        byScope.failed.push({
          turnId: turn.id,
          turnNumber: index + 1,
          original: turn.prompt,
          count: failed.length,
          imageIds: failed.map((image) => image.id),
          canOverwrite: failed.length === turn.images.length,
          hasTimeout,
        });
      }
      if (success.length) {
        byScope.success.push({
          turnId: turn.id,
          turnNumber: index + 1,
          original: turn.prompt,
          count: turnCount,
          imageIds: [],
          canOverwrite: false,
          hasTimeout: false,
        });
      }
      if (favorites.length) {
        byScope.favorite.push({
          turnId: turn.id,
          turnNumber: index + 1,
          original: turn.prompt,
          count: turnCount,
          imageIds: [],
          canOverwrite: false,
          hasTimeout: false,
        });
      }
      if (!turn.resultsDeleted && (failed.length || success.length)) {
        byScope.all.push({
          turnId: turn.id,
          turnNumber: index + 1,
          original: turn.prompt,
          count: turnCount,
          imageIds: [],
          canOverwrite: false,
          hasTimeout,
        });
      }
    });
    setMenuOpen(false);
    setReplaceSources(byScope);
  };

  const handleRetryEdited = async (items: EditedRetry[]) => {
    if (batchLockRef.current || !items.length) return;
    batchLockRef.current = true;
    setBatchSubmitting(true);
    try {
      if (await onRetryEdited(conversation.id, items)) setReplaceSources(null);
    } finally {
      batchLockRef.current = false;
      setBatchSubmitting(false);
    }
  };

  const handleBatchRegenerateFavorites = async () => {
    if (batchLockRef.current || favoriteImageCount === 0) return;
    batchLockRef.current = true;
    setBatchSubmitting(true);
    try {
      await onBatchRegenerateFavorites(conversation.id);
      setMenuOpen(false);
      setBatchOpen(false);
      setBatchSelection([]);
    } finally {
      batchLockRef.current = false;
      setBatchSubmitting(false);
    }
  };

  const handleBatchConfirm = async () => {
    if (batchLockRef.current || selectedTurns.length === 0) return;
    batchLockRef.current = true;
    setBatchSubmitting(true);
    try {
      await onBatchRegenerate(conversation.id, selectedTurns.map((turn) => turn.id));
      setBatchOpen(false);
      setBatchSelection([]);
    } finally {
      batchLockRef.current = false;
      setBatchSubmitting(false);
    }
  };

  const normalizedQuery = batchQuery.trim().toLowerCase();
  const indexedTurns = conversation.turns
    .map((turn, turnIndex) => ({ turn, turnIndex }))
    .filter(({ turn }) => !normalizedQuery || turn.prompt.toLowerCase().includes(normalizedQuery));
  // 弹窗倒序优先展示最新轮次，避免 3000+ 轮一次性全量挂载 Checkbox
  const reversedIndexedTurns = indexedTurns.slice().reverse();
  const visibleDialogTurns = reversedIndexedTurns.slice(0, batchVisibleCount);
  const hiddenDialogTurnCount = Math.max(0, reversedIndexedTurns.length - visibleDialogTurns.length);
  const badgeDotColor = errorImageCount > 0 ? "bg-status-warning-dot" : activeImageCount > 0 ? "bg-primary" : "";

  // 桌面与移动端标题栏入口共用同一套任务锁和重试、替换、批量操作弹窗。
  const renderMenu = (position: "mobile" | "desktop") => {
    const open = menuOpen === position;
    return (
      <Popover open={open} onOpenChange={(next) => setMenuOpen(next ? position : false)}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="relative size-8 rounded-full bg-surface-sunken/80 text-muted-foreground hover:text-foreground"
            title="会话操作与导出"
            aria-label="会话操作与导出"
          >
            {batchSubmitting || stopping || prioritizing ? (
              <LoaderCircle className="size-3 animate-spin sm:size-3.5" />
            ) : (
              <Ellipsis className="size-4" />
            )}
            {badgeDotColor ? (
              <span className={cn("absolute right-1 top-1 size-2 rounded-full ring-2 ring-surface", badgeDotColor)} />
            ) : null}
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align={position === "desktop" ? "start" : "end"}
          side="bottom"
          className="max-h-[70vh] w-72 overflow-y-auto rounded-2xl p-1.5"
        >
          <div className="px-2.5 pb-1 pt-1 text-xs font-medium text-subtle-foreground">
            批量与任务
          </div>
          {queuedImageCount > 0 && onPrioritizeQueued ? (
            <button
              type="button"
              disabled={prioritizing || stopping}
              onClick={() => {
                setMenuOpen(false);
                void onPrioritizeQueued(conversation.id);
              }}
              className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left text-foreground transition-colors hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-45"
            >
              <span className="mt-0.5 text-focus-accent">
                {prioritizing ? <LoaderCircle className="size-3.5 animate-spin" /> : <ArrowUpToLine className="size-3.5" />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-xs font-medium">
                  优先执行本会话（{queuedImageCount}）
                </span>
                <span className="mt-0.5 block text-xs leading-4 text-subtle-foreground">
                  将本会话全部排队任务插队到最前面，下次空闲优先执行
                </span>
              </span>
            </button>
          ) : null}
          {queuedImageCount > 0 ? (
            <button
              type="button"
              disabled={stopping}
              onClick={() => {
                setMenuOpen(false);
                void onStopQueued(conversation.id);
              }}
              className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left text-status-danger-fg transition-colors hover:bg-status-danger-fg/10 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <span className="mt-0.5">
                {stopping ? <LoaderCircle className="size-3.5 animate-spin" /> : <Square className="size-3.5" />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-xs font-medium">
                  停止排队（{queuedImageCount}）
                </span>
                <span className="mt-0.5 block text-xs leading-4 text-status-danger-fg">
                  生成中的任务继续完成，排队任务可稍后重试
                </span>
              </span>
            </button>
          ) : null}
          <button
            type="button"
            disabled={errorImageCount === 0 || batchSubmitting}
            onClick={() => void handleBatchRegenerateErrors()}
            className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
          >
            <span className="mt-0.5 text-status-danger-fg">
              {batchSubmitting ? <LoaderCircle className="size-3.5 animate-spin" /> : <RotateCcw className="size-3.5" />}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-xs font-medium text-foreground">
                重试出错图片{errorImageCount > 0 ? <span className="ml-1 text-status-danger-fg">（{errorImageCount}）</span> : null}
              </span>
              <span className="mt-0.5 block text-xs leading-4 text-subtle-foreground">
                只重跑失败的单张图，已有成功结果不变
              </span>
            </span>
          </button>
          <button
            type="button"
            disabled={errorImageCount === 0 || batchSubmitting}
            onClick={() => {
              setMenuOpen(false);
              setReasons(defaultReasons);
              setSelectedDetails(new Set());
              setShowDetails(false);
              setFailureDialogMode("retry");
            }}
            className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-surface-sunken disabled:opacity-45 disabled:hover:bg-transparent"
          >
            <SlidersHorizontal className="mt-0.5 size-3.5 text-muted-foreground" />
            <span>
              <span className="block text-xs font-medium">按失败原因重试…</span>
              <span className="mt-0.5 block text-xs text-subtle-foreground">多选失败原因，确认张数后重新提交</span>
            </span>
          </button>
          <button
            type="button"
            disabled={errorImageCount === 0 || batchSubmitting}
            onClick={() => {
              setMenuOpen(false);
              setReasons([]);
              setSelectedDetails(new Set());
              setShowDetails(false);
              setFailureDialogMode("delete");
            }}
            className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-surface-sunken disabled:opacity-45 disabled:hover:bg-transparent"
          >
            <Trash2 className="mt-0.5 size-3.5 text-status-danger-fg" />
            <span>
              <span className="block text-xs font-medium">按失败原因删除…</span>
              <span className="mt-0.5 block text-xs text-subtle-foreground">多选失败原因，确认张数后删除失败记录</span>
            </span>
          </button>
          <button
            type="button"
            disabled={batchSubmitting}
            onClick={openPromptEditor}
            className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-surface-sunken disabled:opacity-45 disabled:hover:bg-transparent"
          >
            <Replace className="mt-0.5 size-3.5 text-foreground" />
            <span>
              <span className="block text-xs font-medium">批量替换提示词…</span>
              <span className="mt-0.5 block text-xs text-subtle-foreground">按范围预览改动，替换后重新生成</span>
            </span>
          </button>
          <button
            type="button"
            disabled={favoriteImageCount === 0 || batchSubmitting}
            onClick={() => void handleBatchRegenerateFavorites()}
            className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
          >
            <span className="mt-0.5 text-status-warning-fg">
              <Star className="size-3.5" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-xs font-medium text-foreground">
                重生成收藏图片{favoriteImageCount > 0 ? <span className="ml-1 text-status-warning-fg">（{favoriteImageCount}）</span> : null}
              </span>
              <span className="mt-0.5 block text-xs leading-4 text-subtle-foreground">
                按收藏张数各再生成一张，原图保留
              </span>
            </span>
          </button>
          <button
            type="button"
            disabled={regenerableIds.length === 0 || batchSubmitting}
            onClick={() => {
              setMenuOpen(false);
              setBatchSelection([]);
              setBatchQuery("");
              setBatchVisibleCount(50);
              setBatchOpen(true);
            }}
            className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
          >
            <span className="mt-0.5 text-subtle-foreground">
              <ListChecks className="size-3.5" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-xs font-medium text-foreground">
                按轮次勾选重生成…
              </span>
              <span className="mt-0.5 block text-xs leading-4 text-subtle-foreground">
                手动挑选指定轮次重新生成
              </span>
            </span>
          </button>

          <div className="my-1 border-t border-border" />
          <div className="px-2.5 pb-1 pt-1 text-xs font-medium text-subtle-foreground">
            导出本会话
          </div>
          {open && EXPORT_OPTIONS.map((option) => {
            const count = option.count(conversation);
            const disabled = count === 0;
            return (
              <button
                key={option.key}
                type="button"
                disabled={disabled}
                onClick={() => handleExport(option)}
                className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
              >
                <span className="mt-0.5 text-subtle-foreground">{option.icon}</span>
                <span className="min-w-0 flex-1">
                  <span className="block text-xs font-medium text-foreground">
                    {option.label}
                    {disabled ? null : <span className="ml-1 text-subtle-foreground">（{count}）</span>}
                  </span>
                  <span className="mt-0.5 block text-xs leading-4 text-subtle-foreground">{option.description}</span>
                </span>
              </button>
            );
          })}
        </PopoverContent>
      </Popover>
    );
  };

  return (
    <>
      {renderMenu("desktop")}
      {mobileTarget && createPortal(renderMenu("mobile"), mobileTarget)}

      <Dialog open={!!replaceSources} onOpenChange={(open) => {
        if (!open && !batchSubmitting) setReplaceSources(null);
      }}>
        <DialogContent showCloseButton={!batchSubmitting} className="flex max-h-[90dvh] w-[min(94vw,640px)] flex-col overflow-hidden rounded-2xl p-4 sm:p-6">
          {replaceSources && (
            <RetryPromptEditor
              sourcesByScope={replaceSources}
              submitting={batchSubmitting}
              onCancel={() => setReplaceSources(null)}
              onRetry={handleRetryEdited}
            />
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={failureDialogMode !== null} onOpenChange={(open) => { if (!open && !batchSubmitting) setFailureDialogMode(null); }}>
        <DialogContent showCloseButton={!batchSubmitting} className="w-[min(94vw,460px)] rounded-2xl p-4 sm:p-6">
          <DialogHeader>
            <DialogTitle>{failureDialogMode === "delete" ? "按失败原因删除" : "按失败原因重试"}</DialogTitle>
            <div className="mt-1 flex items-center justify-between text-xs text-muted-foreground">
              已选 {selectedFailures.size} / {errorImageCount} 张
              <button type="button" className="text-foreground" onClick={() => {
                const all = selectedFailures.size === errorImageCount;
                setReasons(all ? [] : [...failureGroups.keys()].filter((key) => key !== "unknown"));
                setSelectedDetails(new Set(all ? [] : details.keys()));
              }}>{selectedFailures.size === errorImageCount ? "清空选择" : "全选失败图片"}</button>
            </div>
          </DialogHeader>
          <div className="max-h-[48dvh] min-w-0 space-y-1 overflow-y-auto">
            {(Object.keys(ERROR_LABELS) as ErrorReason[]).map((reason) => {
              const count = failureGroups.get(reason)?.length;
              if (!count) return null;
              if (reason === "unknown") {
                return (
                  <div key={reason} className="min-w-0">
                    <div className="flex items-center gap-2 rounded-lg px-2 hover:bg-surface-sunken">
                      <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 py-2 text-sm">
                        <Checkbox
                          checked={selectedDetailCount === count ? true : selectedDetailCount ? "indeterminate" : false}
                          className="data-[state=indeterminate]:border-border-strong data-[state=indeterminate]:bg-border-strong"
                          onCheckedChange={(checked) => setSelectedDetails(new Set(checked ? details.keys() : []))}
                        />
                        {ERROR_LABELS.unknown}
                        <span className="ml-auto text-xs text-muted-foreground tabular-nums">
                          {selectedDetailCount ? selectedDetailCount + " / " : ""}{count} 张
                        </span>
                      </label>
                      <button
                        type="button"
                        aria-expanded={showDetails}
                        className="inline-flex items-center gap-1 py-2 text-xs text-muted-foreground"
                        onClick={() => setShowDetails((open) => !open)}
                      >
                        {showDetails ? "收起" : "明细"}
                        <ChevronDown className={cn("size-3.5 transition-transform", showDetails && "rotate-180")} />
                      </button>
                    </div>
                    {showDetails && (
                      <div className="ml-4 space-y-1 border-l border-border pl-2">
                        {Array.from(details, ([message, ids]) => (
                          <label key={message} title={message} className="flex cursor-pointer items-start gap-2 rounded-lg px-2 py-2 text-xs leading-5 hover:bg-surface-sunken">
                            <Checkbox
                              className="mt-0.5"
                              checked={selectedDetails.has(message)}
                              onCheckedChange={(checked) => setSelectedDetails((prev) => {
                                const next = new Set(prev);
                                if (checked) next.add(message);
                                else next.delete(message);
                                return next;
                              })}
                            />
                            <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">{message}</span>
                            <span className="shrink-0 text-muted-foreground tabular-nums">{ids.length} 张</span>
                          </label>
                        ))}
                      </div>
                    )}
                  </div>
                );
              }
              return (
                <label key={reason} className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-2 text-sm hover:bg-surface-sunken">
                  <Checkbox
                    checked={reasons.includes(reason)}
                    onCheckedChange={(checked) => setReasons((prev) =>
                      checked ? [...prev, reason] : prev.filter((key) => key !== reason),
                    )}
                  />
                  {ERROR_LABELS[reason]}
                  <span className="ml-auto text-xs text-muted-foreground tabular-nums">{count} 张</span>
                </label>
              );
            })}
            {failureGroups.size === 0 ? (
              <p className="text-sm text-muted-foreground">
                {failureDialogMode === "delete" ? "没有可删除的失败图片" : "没有可重试的图片"}
              </p>
            ) : null}
          </div>
          {failureDialogMode === "delete" ? (() => {
            const deletePreview = selectedFailures.size > 0
              ? deleteErrorsByImageIds(conversation.turns, selectedFailures)
              : null;
            const deletedTurnCount = deletePreview?.deletedTurnIds.length ?? 0;
            return (
              <p className="text-xs leading-5 text-muted-foreground">
                仅删除当前会话中勾选的失败图片记录，不影响已生成的成功图片；若某轮次删除后不再有剩余图片，将一并移除该轮次。
                {deletedTurnCount > 0 ? `其中 ${deletedTurnCount} 个轮次将被整轮移除。` : null}
              </p>
            );
          })() : (
            <p className="text-xs leading-5 text-muted-foreground">
              仅重新提交当前会话中勾选的失败图片，会消耗额度。
              {failureGroups.has("timeout") ? "超时任务可能仍在生成，重新提交可能会重复出图。" : null}
            </p>
          )}
          <DialogFooter className="flex-row flex-wrap justify-end">
            <Button variant="outline" disabled={batchSubmitting} onClick={() => setFailureDialogMode(null)}>取消</Button>
            {failureDialogMode === "delete" ? (
              <Button variant="destructive" disabled={!selectedFailures.size || batchSubmitting} onClick={() => void handleBatchDeleteErrors(selectedFailures)}>
                确认删除 {selectedFailures.size} 张
              </Button>
            ) : (
              <Button disabled={!selectedFailures.size || batchSubmitting} onClick={() => void handleBatchRegenerateErrors(selectedFailures)}>
                确认重试 {selectedFailures.size} 张
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={batchOpen}
        onOpenChange={(open) => {
          setBatchOpen(open);
          if (!open) {
            setBatchSelection([]);
            setBatchQuery("");
          }
        }}
      >
        <DialogContent className="w-[min(94vw,640px)] rounded-2xl">
          <DialogHeader className="gap-1">
            <DialogTitle>按轮次勾选重新生成</DialogTitle>
            <p className="text-xs leading-5 text-muted-foreground">
              勾选轮次后每轮各新增一次生成，不覆盖原有结果，会重新消耗额度。
            </p>
          </DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              value={batchQuery}
              onChange={(event) => {
                setBatchQuery(event.target.value);
                setBatchVisibleCount(50);
              }}
              placeholder="搜索提示词…"
              className="h-7 min-w-[160px] flex-1 rounded-full px-3 text-xs"
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 rounded-full px-2.5 text-xs"
              onClick={() => setBatchSelection(regenerableIds)}
              disabled={regenerableIds.length === 0}
            >
              全选
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 rounded-full px-2.5 text-xs"
              onClick={() => setBatchSelection(regenerableIds.filter((id) => !batchSelection.includes(id)))}
              disabled={regenerableIds.length === 0}
            >
              反选
            </Button>
            <button
              type="button"
              className="text-xs text-subtle-foreground transition-colors hover:text-foreground disabled:opacity-50"
              onClick={() => setBatchSelection([])}
              disabled={batchSelection.length === 0}
            >
              清空
            </button>
          </div>
          <div className="max-h-[46vh] space-y-1.5 overflow-y-auto pr-1">
            {visibleDialogTurns.map(({ turn, turnIndex }) => {
              const eligible = regenerableIds.includes(turn.id);
              const checked = batchSelection.includes(turn.id);
              const imageCount = Math.max(1, turn.count || turn.images.length || 1);
              const hasError = errorTurnIds.includes(turn.id);
              return (
                <div
                  key={turn.id}
                  onClick={() => {
                    if (eligible) {
                      toggleBatchTurn(turn.id, !checked);
                    }
                  }}
                  className={cn(
                    "flex items-start gap-2.5 rounded-xl border px-3 py-2 text-xs transition-colors",
                    eligible
                      ? "cursor-pointer border-border bg-surface hover:bg-surface-sunken"
                      : "cursor-not-allowed border-border bg-surface-sunken opacity-60",
                  )}
                >
                  <Checkbox
                    className="mt-0.5"
                    checked={checked}
                    disabled={!eligible}
                    onClick={(event) => event.stopPropagation()}
                    onCheckedChange={(value) => toggleBatchTurn(turn.id, Boolean(value))}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-subtle-foreground">
                      <span className="font-medium text-foreground">第 {turnIndex + 1} 轮</span>
                      <span>{turnStatusLabel(turn.status)}</span>
                      {hasError ? <span className="text-status-danger-fg">有失败图</span> : null}
                      <span>{turn.model}</span>
                      <span>{imageCount} 张</span>
                      <span>{formatConversationTime(turn.createdAt)}</span>
                    </span>
                    <span className="mt-0.5 block truncate text-foreground" title={turn.prompt || "（无提示词）"}>
                      {turn.prompt || "（无提示词）"}
                    </span>
                    {!eligible ? (
                      <span className="mt-0.5 block text-xs text-subtle-foreground">
                        {turn.prompt.trim() ? "正在生成，等这一轮结束后再选" : "没有提示词，无法重新生成"}
                      </span>
                    ) : null}
                  </span>
                </div>
              );
            })}
            {hiddenDialogTurnCount > 0 ? (
              <div className="flex justify-center pt-1">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 rounded-full px-3 text-xs"
                  onClick={() => setBatchVisibleCount((current) => current + 50)}
                >
                  加载更早的 {Math.min(50, hiddenDialogTurnCount)} 轮（还有 {hiddenDialogTurnCount} 轮）
                </Button>
              </div>
            ) : null}
          </div>
          <DialogFooter className="items-center gap-2">
            <span className="mr-auto text-xs text-muted-foreground">
              已选 {selectedTurns.length} 个任务 · 共 {selectedImageCount} 张图
            </span>
            <Button type="button" variant="ghost" onClick={() => setBatchOpen(false)}>
              取消
            </Button>
            <Button
              type="button"
              onClick={() => void handleBatchConfirm()}
              disabled={selectedTurns.length === 0 || batchSubmitting}
            >
              {batchSubmitting ? <LoaderCircle className="size-4 animate-spin" /> : null}
              确认重新生成
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
});
