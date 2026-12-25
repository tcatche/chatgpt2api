"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  Copy,
  Download,
  ExternalLink,
  EyeOff,
  LoaderCircle,
  PencilLine,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import {
  cleanupPromptFailures,
  listPromptFailures,
  setPromptFailureMarks,
  type CleanupFailureTarget,
  type CleanupPromptFailuresResponse,
  type FailureMark,
  type PromptFailureGroup,
} from "@/store/image-conversations";
import { ERROR_LABELS, type ErrorReason } from "../image-activity";

type SuccessFilter = "all" | "never" | "sometimes";
type MarkFilter = "active" | "all" | "rewrite" | "ignored";
type ReasonPreset = "all" | "prompt_only" | "custom";

type CleanupSnapshot = {
  promptHashes: string[];
  targets: CleanupFailureTarget[];
  promptCount: number;
  imageCount: number;
  conversationCount: number;
  reasonList: string[];
  minFailCount: number;
  onlyNeverSucceeded: boolean;
};

// 排除明显的偶发环境/手动因素（额度、无号、限流、网络、超时、上游异常、用户终止、其他错误）
const PROMPT_ISSUE_REASONS: ErrorReason[] = [
  "content_rejected",
  "no_image_generated",
  "reference_error",
];
const FAIL_COUNT_PRESETS = [1, 2, 3, 5] as const;
const BATCH_SEPARATOR_PATTERN = /\|{3,}|｜{3,}/;

function reasonLabel(reason: string): string {
  return Object.hasOwn(ERROR_LABELS, reason)
    ? ERROR_LABELS[reason as ErrorReason]
    : reason || "其他错误";
}

function downloadText(filename: string, content: string, mime: string) {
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

function timestampSuffix() {
  const d = new Date();
  const pad = (v: number) => String(v).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

type FailureManagerDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hasActiveTasks: boolean;
  onJumpToTurn: (conversationId: string, turnId: string) => void;
  onCleanedConversations: (affectedIds: string[]) => Promise<void>;
  formatTime: (value: string) => string;
};

export function FailureManagerDialog({
  open,
  onOpenChange,
  hasActiveTasks,
  onJumpToTurn,
  onCleanedConversations,
  formatTime,
}: FailureManagerDialogProps) {
  const [items, setItems] = useState<PromptFailureGroup[]>([]);
  const [totalFailedImages, setTotalFailedImages] = useState(0);
  const [serverHasActiveTasks, setServerHasActiveTasks] = useState(false);
  const [marksCorrupted, setMarksCorrupted] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState(false);
  const requestSeqRef = useRef(0);

  const [query, setQuery] = useState("");
  const [minFailCount, setMinFailCount] = useState<number>(1);
  const [successFilter, setSuccessFilter] = useState<SuccessFilter>("all");
  const [markFilter, setMarkFilter] = useState<MarkFilter>("active");
  const [reasonPreset, setReasonPreset] = useState<ReasonPreset>("all");
  const [customReasons, setCustomReasons] = useState<Set<string>>(new Set());

  const [selectedHashes, setSelectedHashes] = useState<Set<string>>(new Set());
  const [expandedHashes, setExpandedHashes] = useState<Set<string>>(new Set());
  const [exportOpen, setExportOpen] = useState(false);
  const [cleanupSnapshot, setCleanupSnapshot] = useState<CleanupSnapshot | null>(null);

  const cleanupBlockedByActiveTasks = hasActiveTasks || serverHasActiveTasks;
  const controlsDisabled = busy || loading;

  const loadFailures = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    setLoadError("");
    try {
      const data = await listPromptFailures();
      if (seq !== requestSeqRef.current) return;
      setItems(data.items);
      setTotalFailedImages(data.total_failed_images);
      setServerHasActiveTasks(Boolean(data.has_active_tasks));
      setMarksCorrupted(Boolean(data.marks_corrupted));
      setSelectedHashes((prev) => {
        const valid = new Set(data.items.map((item) => item.prompt_hash));
        return new Set([...prev].filter((h) => valid.has(h)));
      });
    } catch (error) {
      if (seq !== requestSeqRef.current) return;
      const message = error instanceof Error ? error.message : "读取失败记录失败";
      setLoadError(message);
      toast.error(message);
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (open) {
      void loadFailures();
      return;
    }
    // 弹窗关闭时令在途请求失效，并清空勾选和二次确认状态，避免重开时误操作旧勾选项
    requestSeqRef.current += 1;
    setLoading(false);
    setLoadError("");
    setMarksCorrupted(false);
    setSelectedHashes(new Set());
    setCleanupSnapshot(null);
    setExportOpen(false);
  }, [open, loadFailures]);

  // 统计全量实际出现过的失败原因及次数
  const availableReasons = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of items) {
      for (const [reason, count] of Object.entries(item.reasons)) {
        counts.set(reason, (counts.get(reason) ?? 0) + count);
      }
    }
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
  }, [items]);

  // 当前生效的失败原因过滤集合（null 表示不过滤，包含全部原因）
  const activeReasonSet = useMemo<Set<string> | null>(() => {
    if (reasonPreset === "all") return null;
    if (reasonPreset === "prompt_only") return new Set(PROMPT_ISSUE_REASONS);
    return customReasons;
  }, [reasonPreset, customReasons]);

  const normalizedQuery = query.trim().toLowerCase();
  const safeMinFail = Math.max(1, Math.floor(minFailCount || 1));

  // 计算每条在当前搜索与失败原因筛选下的匹配明细并过滤
  const filteredRows = useMemo(() => {
    return items.flatMap((item) => {
      if (markFilter === "active" && item.mark === "ignored") return [];
      if (markFilter === "rewrite" && item.mark !== "rewrite") return [];
      if (markFilter === "ignored" && item.mark !== "ignored") return [];

      if (successFilter === "never" && item.success_count > 0) return [];
      if (successFilter === "sometimes" && item.success_count === 0) return [];

      let candidateOccurrences = item.occurrences;
      if (normalizedQuery) {
        const matchesPrompt =
          item.prompt.toLowerCase().includes(normalizedQuery) ||
          item.normalized_prompt.toLowerCase().includes(normalizedQuery);
        if (!matchesPrompt) {
          // 仅命中会话名时，先收敛到对应会话的明细，避免跨会话误统计或误清理
          candidateOccurrences = item.occurrences.filter((occ) =>
            occ.conversation_title.toLowerCase().includes(normalizedQuery),
          );
          if (candidateOccurrences.length === 0) return [];
        }
      }

      const matchedOccurrences = activeReasonSet
        ? candidateOccurrences.filter((occ) => activeReasonSet.has(occ.reason))
        : candidateOccurrences;
      const matchedFailCount = matchedOccurrences.length;
      if (matchedFailCount < safeMinFail) return [];

      const matchedConvIds = new Set(matchedOccurrences.map((occ) => occ.conversation_id));
      const matchedReasons: Record<string, number> = {};
      for (const occ of matchedOccurrences) {
        matchedReasons[occ.reason] = (matchedReasons[occ.reason] ?? 0) + 1;
      }
      return [{
        item,
        matchedFailCount,
        matchedOccurrences,
        matchedConversationCount: matchedConvIds.size,
        matchedReasons,
      }];
    });
  }, [items, markFilter, successFilter, normalizedQuery, activeReasonSet, safeMinFail]);

  const filteredHashSet = useMemo(
    () => new Set(filteredRows.map((row) => row.item.prompt_hash)),
    [filteredRows],
  );

  // 筛选范围收缩或标记隐藏时同步收敛勾选项，避免切回筛选后旧勾选悄悄复活
  useEffect(() => {
    setSelectedHashes((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const h of prev) {
        if (filteredHashSet.has(h)) next.add(h);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [filteredHashSet]);

  const selectedRows = useMemo(
    () => filteredRows.filter((row) => selectedHashes.has(row.item.prompt_hash)),
    [filteredRows, selectedHashes],
  );
  const allFilteredSelected = filteredRows.length > 0 && selectedRows.length === filteredRows.length;

  const toggleSelectAll = (checked: boolean) => {
    if (checked) {
      setSelectedHashes(new Set(filteredHashSet));
    } else {
      setSelectedHashes(new Set());
    }
  };

  const toggleOne = (hash: string, checked: boolean) => {
    setSelectedHashes((prev) => {
      const next = new Set(prev);
      if (checked) next.add(hash);
      else next.delete(hash);
      return next;
    });
  };

  const toggleExpand = (hash: string) => {
    setExpandedHashes((prev) => {
      const next = new Set(prev);
      if (next.has(hash)) next.delete(hash);
      else next.add(hash);
      return next;
    });
  };

  const handleMark = async (hashes: string[], mark: FailureMark) => {
    if (!hashes.length || controlsDisabled || loadError) return;
    setBusy(true);
    try {
      await setPromptFailureMarks(hashes, mark);
      const target = new Set(hashes);
      setItems((prev) => prev.map((item) => (target.has(item.prompt_hash) ? { ...item, mark } : item)));
      const label = mark === "rewrite" ? "已标为「待改写」" : mark === "ignored" ? "已标为「已忽略」" : "已清除标记";
      toast.success(`${label}（${hashes.length} 条）`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "更新标记失败");
    } finally {
      setBusy(false);
    }
  };

  const handleExport = (format: "batch" | "lines" | "json") => {
    const targetRows = selectedRows.length > 0 ? selectedRows : filteredRows;
    if (targetRows.length === 0) {
      toast.message("当前筛选下没有可导出的失败提示词");
      return;
    }
    const stamp = timestampSuffix();
    let batchConflict = false;
    if (format === "batch") {
      batchConflict = targetRows.some((row) => BATCH_SEPARATOR_PATTERN.test(row.item.prompt));
      // ||| 分隔保留提示词内部换行，改完可直接粘回生图输入框批跑
      const content = targetRows.map((row) => row.item.prompt).join("\n|||\n") + "\n";
      downloadText(`失败提示词-批量-${stamp}.txt`, content, "text/plain");
    } else if (format === "lines") {
      // 逐行 TXT：使用去换行空格后的归一化文本，确保严格一行一条
      const content = targetRows.map((row) => row.item.normalized_prompt).join("\n") + "\n";
      downloadText(`失败提示词-逐行-${stamp}.txt`, content, "text/plain");
    } else {
      const payload = targetRows.map((row) => ({
        prompt: row.item.prompt,
        normalized_prompt: row.item.normalized_prompt,
        matched_fail_count: row.matchedFailCount,
        total_fail_count: row.item.fail_count,
        success_count: row.item.success_count,
        mark: row.item.mark || null,
        matched_reasons: row.matchedReasons,
        total_reasons: row.item.reasons,
        occurrences: row.matchedOccurrences,
      }));
      downloadText(`失败任务汇总-${stamp}.json`, JSON.stringify(payload, null, 2) + "\n", "application/json");
    }
    setExportOpen(false);
    if (batchConflict) {
      toast.warning(`已导出 ${targetRows.length} 条去重提示词（部分原文含 ||| 分隔符，粘贴批跑前请检查拆分位置）`);
    } else {
      toast.success(`已导出 ${targetRows.length} 条去重提示词`);
    }
  };

  const openCleanupConfirm = () => {
    if (controlsDisabled || cleanupBlockedByActiveTasks || loadError || selectedRows.length === 0) return;
    const convIds = new Set<string>();
    const targets: CleanupFailureTarget[] = [];
    for (const row of selectedRows) {
      for (const occ of row.matchedOccurrences) {
        convIds.add(occ.conversation_id);
        targets.push({
          conversation_id: occ.conversation_id,
          turn_id: occ.turn_id,
          image_id: occ.image_id,
        });
      }
    }
    if (targets.length === 0) return;
    setCleanupSnapshot({
      promptHashes: selectedRows.map((row) => row.item.prompt_hash),
      targets,
      promptCount: selectedRows.length,
      imageCount: targets.length,
      conversationCount: convIds.size,
      reasonList: activeReasonSet ? Array.from(activeReasonSet) : [],
      minFailCount: safeMinFail,
      onlyNeverSucceeded: successFilter === "never",
    });
  };

  const handleConfirmCleanup = async () => {
    if (!cleanupSnapshot || busy || cleanupBlockedByActiveTasks) return;
    const snapshot = cleanupSnapshot;
    setBusy(true);
    let res: CleanupPromptFailuresResponse;
    try {
      res = await cleanupPromptFailures({
        prompt_hashes: snapshot.promptHashes,
        targets: snapshot.targets,
        reasons: snapshot.reasonList,
        min_fail_count: snapshot.minFailCount,
        only_never_succeeded: snapshot.onlyNeverSucceeded,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "清理失败记录出错");
      // 关闭旧确认框并重拉服务端状态（例如其他标签页刚发起任务导致 409）
      setCleanupSnapshot(null);
      try {
        await loadFailures();
      } finally {
        setBusy(false);
      }
      return;
    }

    setCleanupSnapshot(null);
    setSelectedHashes(new Set());

    try {
      if (res.partial) {
        toast.warning(
          `部分会话写入失败，已实际清理 ${res.removed_images} 张失败记录（删除 ${res.deleted_turns} 个纯失败轮次，涉及 ${res.affected_conversations} 个会话）`,
        );
        if (res.affected_conversation_ids.length > 0) {
          try {
            await onCleanedConversations(res.affected_conversation_ids);
          } catch {
            toast.warning("会话列表刷新失败，请手动刷新页面");
          }
        }
      } else if (res.removed_images > 0) {
        toast.success(
          `已清理 ${res.removed_images} 张失败记录（删除 ${res.deleted_turns} 个纯失败轮次，涉及 ${res.affected_conversations} 个会话）`,
        );
        try {
          await onCleanedConversations(res.affected_conversation_ids);
        } catch {
          toast.warning("清理已完成，但会话列表刷新失败，请手动刷新页面");
        }
      } else {
        toast.message("没有符合条件的失败记录被清理（可能已在其他位置更新）");
      }
      await loadFailures();
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
        <DialogContent
          showCloseButton={!busy}
          className="flex h-[min(90dvh,840px)] w-[min(96vw,960px)] max-w-[960px] flex-col overflow-hidden rounded-2xl p-4 sm:p-6"
        >
          <DialogHeader className="shrink-0 gap-1">
            <div className="flex flex-wrap items-center gap-2 pr-8">
              <DialogTitle className="flex items-center gap-2 text-lg">
                <AlertTriangle className="size-5 text-rose-500" />
                失败管理
              </DialogTitle>
              <span className="text-xs text-stone-500 tabular-nums">
                全会话去重 {items.length} 条提示词 · 共 {totalFailedImages} 张失败图
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="ml-auto h-7 rounded-full px-2.5 text-xs text-stone-500"
                disabled={loading || busy}
                onClick={() => void loadFailures()}
              >
                <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
                刷新
              </Button>
            </div>
            <p className="text-xs leading-5 text-stone-500">
              跨会话自动合并仅差空格/换行的相同提示词（仅统计当前保留的会话记录）。可按失败次数、出图情况与失败原因筛出顽固词，导出改写或安全清理（绝不动成功图；有生图任务进行中时暂禁清理）。
            </p>
          </DialogHeader>

          {cleanupBlockedByActiveTasks ? (
            <div className="shrink-0 rounded-xl border border-amber-200 bg-amber-50/90 px-3 py-2 text-xs text-amber-800 dark:border-amber-800/70 dark:bg-amber-950/50 dark:text-amber-200">
              当前有生图任务进行中，已暂停「清理失败记录」以避免并发冲突；仍可正常查看、标记和导出，待任务全部结束后点击刷新即可清理。
            </div>
          ) : null}

          {marksCorrupted ? (
            <div className="shrink-0 rounded-xl border border-amber-200 bg-amber-50/90 px-3 py-2 text-xs text-amber-800 dark:border-amber-800/70 dark:bg-amber-950/50 dark:text-amber-200">
              检测到排查标记数据存在异常，部分原有「待改写 / 已忽略」状态可能未正确显示，且为防止覆盖已拒绝写入新标记。
            </div>
          ) : null}

          {loadError ? (
            <div className="flex shrink-0 items-center justify-between gap-2 rounded-xl border border-rose-200 bg-rose-50/90 px-3 py-2 text-xs text-rose-700 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-200">
              <span className="truncate">加载失败记录出错：{loadError}（已暂停修改操作，避免误操作旧数据）</span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-6 shrink-0 rounded-md border-rose-300 px-2 text-xs text-rose-700 hover:bg-rose-100 dark:border-rose-800 dark:text-rose-200"
                disabled={loading || busy}
                onClick={() => void loadFailures()}
              >
                重试
              </Button>
            </div>
          ) : null}

          {/* 筛选区 */}
          <div className="max-h-[38dvh] shrink-0 space-y-2 overflow-y-auto rounded-xl border border-stone-200/80 bg-stone-50/70 p-3 text-xs sm:max-h-none sm:overflow-visible dark:border-white/10 dark:bg-white/5">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[180px] flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-stone-400" />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜索提示词或会话名…"
                  className="h-8 rounded-lg bg-white pr-7 pl-8 text-xs dark:bg-stone-900"
                />
                {query ? (
                  <button
                    type="button"
                    aria-label="清空搜索"
                    onClick={() => setQuery("")}
                    className="absolute top-1/2 right-2 -translate-y-1/2 text-stone-400 hover:text-stone-700"
                  >
                    <X className="size-3.5" />
                  </button>
                ) : null}
              </div>

              {/* 失败次数阈值 */}
              <div className="flex flex-wrap items-center gap-1">
                <span className="text-stone-500">失败 ≥</span>
                {FAIL_COUNT_PRESETS.map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setMinFailCount(n)}
                    className={cn(
                      "h-7 rounded-full border px-2 tabular-nums transition",
                      safeMinFail === n
                        ? "border-stone-900 bg-stone-900 text-white dark:border-white dark:bg-white dark:text-stone-900"
                        : "border-stone-200 bg-white text-stone-600 hover:bg-stone-100 dark:border-white/15 dark:bg-stone-900 dark:text-stone-300",
                    )}
                  >
                    {n}次
                  </button>
                ))}
                <Input
                  type="number"
                  min={1}
                  max={999}
                  value={minFailCount}
                  onChange={(e) => setMinFailCount(Math.max(1, Number(e.target.value) || 1))}
                  aria-label="自定义最少失败次数"
                  className="h-7 w-14 rounded-lg bg-white px-2 text-center text-xs tabular-nums dark:bg-stone-900"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              {/* 成功情况 */}
              <div className="flex items-center gap-1">
                <span className="text-stone-500">出图：</span>
                {([
                  ["all", "全部"],
                  ["never", "无成功记录"],
                  ["sometimes", "有成功记录"],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setSuccessFilter(key)}
                    className={cn(
                      "h-6 rounded-full px-2 transition",
                      successFilter === key
                        ? "bg-stone-900 text-white dark:bg-white dark:text-stone-900"
                        : "text-stone-600 hover:bg-stone-200/70 dark:text-stone-300 dark:hover:bg-white/10",
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {/* 排查标记 */}
              <div className="flex items-center gap-1">
                <span className="text-stone-500">状态：</span>
                {([
                  ["active", "未忽略"],
                  ["all", "全部"],
                  ["rewrite", "待改写"],
                  ["ignored", "已忽略"],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setMarkFilter(key)}
                    className={cn(
                      "h-6 rounded-full px-2 transition",
                      markFilter === key
                        ? "bg-stone-900 text-white dark:bg-white dark:text-stone-900"
                        : "text-stone-600 hover:bg-stone-200/70 dark:text-stone-300 dark:hover:bg-white/10",
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {/* 失败原因预设 */}
              <div className="flex flex-wrap items-center gap-1">
                <span className="text-stone-500">原因：</span>
                <button
                  type="button"
                  onClick={() => setReasonPreset("all")}
                  className={cn(
                    "h-6 rounded-full px-2 transition",
                    reasonPreset === "all"
                      ? "bg-stone-900 text-white dark:bg-white dark:text-stone-900"
                      : "text-stone-600 hover:bg-stone-200/70 dark:text-stone-300 dark:hover:bg-white/10",
                  )}
                >
                  全部原因
                </button>
                <button
                  type="button"
                  title="仅保留内容审核未通过、未生成图片、参考图异常；自动排除额度不足、无号、限流、网络、超时、用户终止及其他错误"
                  onClick={() => setReasonPreset("prompt_only")}
                  className={cn(
                    "h-6 rounded-full px-2 transition",
                    reasonPreset === "prompt_only"
                      ? "bg-rose-600 text-white"
                      : "text-rose-700 hover:bg-rose-50 dark:text-rose-300 dark:hover:bg-rose-950/50",
                  )}
                >
                  疑似提示词问题
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (reasonPreset !== "custom") {
                      setCustomReasons(
                        new Set(
                          reasonPreset === "prompt_only"
                            ? PROMPT_ISSUE_REASONS
                            : availableReasons.map(([r]) => r),
                        ),
                      );
                      setReasonPreset("custom");
                    }
                  }}
                  className={cn(
                    "h-6 rounded-full px-2 transition",
                    reasonPreset === "custom"
                      ? "bg-stone-900 text-white dark:bg-white dark:text-stone-900"
                      : "text-stone-600 hover:bg-stone-200/70 dark:text-stone-300 dark:hover:bg-white/10",
                  )}
                >
                  自选原因
                </button>
              </div>
            </div>

            {reasonPreset === "custom" && availableReasons.length > 0 ? (
              <div className="flex flex-wrap gap-1.5 border-t border-stone-200/70 pt-2 dark:border-white/10">
                {availableReasons.map(([reason, count]) => {
                  const checked = customReasons.has(reason);
                  return (
                    <button
                      key={reason}
                      type="button"
                      onClick={() => {
                        setCustomReasons((prev) => {
                          const next = new Set(prev);
                          if (next.has(reason)) next.delete(reason);
                          else next.add(reason);
                          return next;
                        });
                      }}
                      className={cn(
                        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] transition",
                        checked
                          ? "border-stone-900 bg-stone-900 text-white dark:border-white dark:bg-white dark:text-stone-900"
                          : "border-stone-200 bg-white text-stone-500 hover:bg-stone-100 dark:border-white/15 dark:bg-stone-900 dark:text-stone-400",
                      )}
                    >
                      {reasonLabel(reason)}
                      <span className="tabular-nums opacity-75">{count}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>

          {/* 批量操作条 */}
          <div className="flex shrink-0 flex-wrap items-center gap-2 text-xs">
            <label className="flex cursor-pointer items-center gap-2 font-medium text-stone-700 dark:text-stone-200">
              <Checkbox
                checked={allFilteredSelected}
                disabled={filteredRows.length === 0 || controlsDisabled || Boolean(loadError)}
                onCheckedChange={(v) => toggleSelectAll(Boolean(v))}
              />
              全选当前结果（{filteredRows.length} 条）
            </label>
            {selectedRows.length > 0 ? (
              <span className="text-stone-500 tabular-nums">已选 {selectedRows.length} 条</span>
            ) : null}

            <div className="ml-auto flex flex-wrap items-center gap-1.5">
              <Popover open={exportOpen} onOpenChange={setExportOpen}>
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 rounded-lg px-2.5 text-xs"
                    disabled={filteredRows.length === 0 || controlsDisabled}
                  >
                    <Download className="size-3.5" />
                    导出{selectedRows.length > 0 ? `已选 (${selectedRows.length})` : `当前 (${filteredRows.length})`}
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="end" className="w-56 p-1.5 text-xs">
                  <button
                    type="button"
                    onClick={() => handleExport("batch")}
                    className="flex w-full flex-col rounded-lg px-2.5 py-2 text-left hover:bg-stone-100 dark:hover:bg-white/10"
                  >
                    <span className="font-medium">导出提示词（||| 分隔）</span>
                    <span className="text-[11px] text-stone-400">保留多行格式，改完可直贴回生图框</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleExport("lines")}
                    className="flex w-full flex-col rounded-lg px-2.5 py-2 text-left hover:bg-stone-100 dark:hover:bg-white/10"
                  >
                    <span className="font-medium">导出提示词（逐行 TXT）</span>
                    <span className="text-[11px] text-stone-400">每条严格一行，内部换行转为空格</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleExport("json")}
                    className="flex w-full flex-col rounded-lg px-2.5 py-2 text-left hover:bg-stone-100 dark:hover:bg-white/10"
                  >
                    <span className="font-medium">导出汇总明细（JSON）</span>
                    <span className="text-[11px] text-stone-400">含失败/成功次数、原因分布与原会话</span>
                  </button>
                </PopoverContent>
              </Popover>

              {selectedRows.length > 0 ? (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 rounded-lg px-2 text-xs"
                    disabled={controlsDisabled || Boolean(loadError)}
                    onClick={() => void handleMark(selectedRows.map((r) => r.item.prompt_hash), "rewrite")}
                  >
                    <PencilLine className="size-3.5" />
                    待改写
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 rounded-lg px-2 text-xs"
                    disabled={controlsDisabled || Boolean(loadError)}
                    onClick={() => void handleMark(selectedRows.map((r) => r.item.prompt_hash), "ignored")}
                  >
                    <EyeOff className="size-3.5" />
                    忽略
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 rounded-lg border-rose-200 px-2.5 text-xs text-rose-600 hover:bg-rose-50 dark:border-rose-900 dark:text-rose-300"
                    disabled={controlsDisabled || cleanupBlockedByActiveTasks || Boolean(loadError)}
                    title={cleanupBlockedByActiveTasks ? "当前有生图任务进行中，待任务全部结束后再清理" : undefined}
                    onClick={openCleanupConfirm}
                  >
                    <Trash2 className="size-3.5" />
                    清理失败记录
                  </Button>
                </>
              ) : null}
            </div>
          </div>

          {/* 列表区 */}
          <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1 [scrollbar-width:thin]">
            {loading && items.length === 0 ? (
              <div className="flex h-40 items-center justify-center gap-2 text-sm text-stone-500">
                <LoaderCircle className="size-4 animate-spin" />
                正在汇总全会话失败记录…
              </div>
            ) : loadError && items.length === 0 ? (
              <div className="flex h-40 flex-col items-center justify-center gap-2 text-sm text-stone-500">
                <span>暂时无法获取失败记录，请点击重试</span>
              </div>
            ) : filteredRows.length === 0 ? (
              <div className="flex h-40 flex-col items-center justify-center gap-1 text-sm text-stone-500">
                <span>{items.length === 0 ? "太棒了，当前所有会话都没有失败记录" : "当前筛选条件下没有匹配的失败提示词"}</span>
                {items.length > 0 ? (
                  <button
                    type="button"
                    className="text-xs text-sky-600 hover:underline"
                    onClick={() => {
                      setQuery("");
                      setMinFailCount(1);
                      setSuccessFilter("all");
                      setMarkFilter("all");
                      setReasonPreset("all");
                    }}
                  >
                    重置全部筛选条件
                  </button>
                ) : null}
              </div>
            ) : (
              filteredRows.map(({ item, matchedFailCount, matchedOccurrences, matchedConversationCount, matchedReasons }) => {
                const checked = selectedHashes.has(item.prompt_hash);
                const expanded = expandedHashes.has(item.prompt_hash);
                const reasonEntries = Object.entries(matchedReasons).sort((a, b) => b[1] - a[1]);

                return (
                  <div
                    key={item.prompt_hash}
                    className={cn(
                      "rounded-xl border p-3 transition",
                      checked
                        ? "border-stone-400 bg-stone-50/90 dark:border-stone-500 dark:bg-white/10"
                        : "border-stone-200/80 bg-white dark:border-white/10 dark:bg-stone-900/50",
                    )}
                  >
                    <div className="flex items-start gap-2.5">
                      <Checkbox
                        className="mt-0.5"
                        checked={checked}
                        disabled={controlsDisabled || Boolean(loadError)}
                        onCheckedChange={(v) => toggleOne(item.prompt_hash, Boolean(v))}
                      />
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] tabular-nums">
                          <span className="rounded-full bg-rose-50 px-2 py-0.5 font-semibold text-rose-600 dark:bg-rose-950/60 dark:text-rose-300">
                            失败 {matchedFailCount} 次
                            {matchedFailCount !== item.fail_count ? ` / 总 ${item.fail_count}` : ""}
                          </span>
                          {item.success_count === 0 ? (
                            <span className="rounded-full bg-amber-50 px-2 py-0.5 font-medium text-amber-700 dark:bg-amber-950/60 dark:text-amber-300">
                              无成功记录
                            </span>
                          ) : (
                            <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                              有成功 {item.success_count} 次
                            </span>
                          )}
                          <span className="text-stone-400">{matchedConversationCount} 个会话</span>
                          {item.mark === "rewrite" ? (
                            <span className="rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 font-medium text-amber-800 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">
                              待改写
                            </span>
                          ) : item.mark === "ignored" ? (
                            <span className="rounded-full border border-stone-300 bg-stone-100 px-2 py-0.5 text-stone-500 dark:border-white/15 dark:bg-white/10 dark:text-stone-400">
                              已忽略
                            </span>
                          ) : null}
                          <div className="ml-auto flex flex-wrap items-center gap-1">
                            {reasonEntries.map(([reason, count]) => (
                              <span
                                key={reason}
                                className="rounded-md bg-stone-100 px-1.5 py-0.5 text-[10px] text-stone-600 dark:bg-white/10 dark:text-stone-300"
                              >
                                {reasonLabel(reason)} ×{count}
                              </span>
                            ))}
                          </div>
                        </div>

                        <p className="line-clamp-3 break-words whitespace-pre-wrap text-xs leading-5 text-stone-800 dark:text-stone-100">
                          {item.prompt}
                        </p>

                        <div className="flex flex-wrap items-center gap-2 pt-0.5 text-[11px] text-stone-500">
                          <span>最近：{formatTime(item.latest_at)}</span>
                          <div className="ml-auto flex flex-wrap items-center gap-1.5">
                            <button
                              type="button"
                              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-stone-100 dark:hover:bg-white/10"
                              onClick={async () => {
                                try {
                                  await navigator.clipboard.writeText(item.prompt);
                                  toast.success("已复制提示词");
                                } catch {
                                  toast.error("复制失败，请检查浏览器剪贴板权限");
                                }
                              }}
                            >
                              <Copy className="size-3" />
                              复制
                            </button>
                            <button
                              type="button"
                              disabled={controlsDisabled || Boolean(loadError)}
                              className={cn(
                                "inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-stone-100 disabled:opacity-50 dark:hover:bg-white/10",
                                item.mark === "rewrite" && "font-medium text-amber-700 dark:text-amber-300",
                              )}
                              onClick={() => void handleMark([item.prompt_hash], item.mark === "rewrite" ? "" : "rewrite")}
                            >
                              <PencilLine className="size-3" />
                              {item.mark === "rewrite" ? "取消待改写" : "待改写"}
                            </button>
                            <button
                              type="button"
                              disabled={controlsDisabled || Boolean(loadError)}
                              className={cn(
                                "inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-stone-100 disabled:opacity-50 dark:hover:bg-white/10",
                                item.mark === "ignored" && "font-medium text-stone-700 dark:text-stone-200",
                              )}
                              onClick={() => void handleMark([item.prompt_hash], item.mark === "ignored" ? "" : "ignored")}
                            >
                              <EyeOff className="size-3" />
                              {item.mark === "ignored" ? "恢复显示" : "忽略"}
                            </button>
                            <button
                              type="button"
                              aria-expanded={expanded}
                              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-sky-700 hover:bg-sky-50 dark:text-sky-300 dark:hover:bg-sky-950/40"
                              onClick={() => toggleExpand(item.prompt_hash)}
                            >
                              明细 ({matchedOccurrences.length})
                              <ChevronDown className={cn("size-3 transition-transform", expanded && "rotate-180")} />
                            </button>
                          </div>
                        </div>

                        {expanded ? (
                          <div className="mt-2 space-y-1 border-t border-stone-100 pt-2 dark:border-white/10">
                            {matchedOccurrences.map((occ, idx) => (
                              <div
                                key={`${occ.conversation_id}-${occ.turn_id}-${occ.image_id}-${idx}`}
                                className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-stone-50 px-2.5 py-1.5 text-[11px] dark:bg-white/5"
                              >
                                <span className="max-w-[180px] truncate font-medium text-stone-700 dark:text-stone-200" title={occ.conversation_title}>
                                  {occ.conversation_title}
                                </span>
                                <span className="text-stone-400">第 {occ.turn_number} 轮</span>
                                <span className="rounded bg-rose-100/80 px-1.5 py-0.5 text-[10px] text-rose-700 dark:bg-rose-950 dark:text-rose-300">
                                  {reasonLabel(occ.reason)}
                                </span>
                                <span className="min-w-0 flex-1 truncate text-stone-500" title={occ.error}>
                                  {occ.error}
                                </span>
                                <button
                                  type="button"
                                  disabled={controlsDisabled}
                                  className="inline-flex shrink-0 items-center gap-1 text-sky-700 hover:underline disabled:opacity-50 dark:text-sky-300"
                                  onClick={() => {
                                    if (controlsDisabled) return;
                                    onOpenChange(false);
                                    onJumpToTurn(occ.conversation_id, occ.turn_id);
                                  }}
                                >
                                  <ExternalLink className="size-3" />
                                  跳转
                                </button>
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* 清理失败记录二次确认弹窗（使用打开时冻结的快照，避免确认期间范围漂移） */}
      <Dialog
        open={cleanupSnapshot !== null}
        onOpenChange={(next) => {
          if (!busy && !next) setCleanupSnapshot(null);
        }}
      >
        <DialogContent className="max-w-md rounded-2xl">
          <DialogHeader>
            <DialogTitle>确认清理失败记录</DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-2 pt-1 text-xs leading-5 text-stone-600 dark:text-stone-300">
                <p>
                  即将清理已勾选的 <strong>{cleanupSnapshot?.promptCount ?? 0}</strong> 条去重提示词（均满足失败 ≥ {cleanupSnapshot?.minFailCount ?? 1} 次
                  {cleanupSnapshot?.onlyNeverSucceeded ? " 且无成功记录" : ""}），仅清理本次确认范围内来自{" "}
                  <strong>{cleanupSnapshot?.conversationCount ?? 0}</strong> 个会话的{" "}
                  <strong>{cleanupSnapshot?.imageCount ?? 0}</strong> 张失败占位图。
                </p>
                {cleanupSnapshot && cleanupSnapshot.reasonList.length > 0 ? (
                  <p>
                    仅清理当前筛选原因：{cleanupSnapshot.reasonList.map(reasonLabel).join("、")}；同一提示词下的其他原因记录会保留。
                  </p>
                ) : null}
                {cleanupBlockedByActiveTasks ? (
                  <p className="rounded-lg bg-amber-50 px-2.5 py-2 text-amber-800 dark:bg-amber-950/60 dark:text-amber-200">
                    检测到当前有正在进行的生图任务，无法执行清理，请等待任务全部结束后再重试。
                  </p>
                ) : null}
                <p className="rounded-lg bg-emerald-50 px-2.5 py-2 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-200">
                  安全保护：绝不删除任何已成功生成的图片文件，且超出本次确认列表的新增失败记录不会被误删。整轮全部为失败图时将自动移除空轮次；混合轮次仅消掉失败占位。
                </p>
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="flex-row justify-end gap-2">
            <Button variant="outline" disabled={busy} onClick={() => setCleanupSnapshot(null)}>
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={busy || cleanupBlockedByActiveTasks || !cleanupSnapshot}
              onClick={() => void handleConfirmCleanup()}
            >
              {busy ? <LoaderCircle className="size-4 animate-spin" /> : null}
              确认清理 {cleanupSnapshot?.imageCount ?? 0} 条失败
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
