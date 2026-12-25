"use client";

import { useEffect, useRef, useState } from "react";
import { LoaderCircle, Plus, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import type { ReplacementResult, ReplacementRule } from "../prompt-replace.worker";

export type ReplaceScope = "failed" | "success" | "favorite" | "all";
export type RetrySource = {
  turnId: string;
  turnNumber: number;
  original: string;
  count: number;
  imageIds: string[];
  canOverwrite: boolean;
  hasTimeout: boolean;
};
export type EditedRetry = RetrySource & {
  prompt: string;
  overwrite: boolean;
  scope: ReplaceScope;
};
export type ReplaceSourcesByScope = Record<ReplaceScope, RetrySource[]>;

type Props = {
  sourcesByScope: ReplaceSourcesByScope;
  submitting: boolean;
  onCancel: () => void;
  onRetry: (items: EditedRetry[]) => Promise<void>;
};

const SCOPES: Array<{ key: ReplaceScope; label: string }> = [
  { key: "failed", label: "失败" },
  { key: "success", label: "成功" },
  { key: "favorite", label: "收藏" },
  { key: "all", label: "全部" },
];

const emptyRule = { find: "", replacement: "", regex: false };
const pageSize = 8;

function PromptComparison({ original, prompt }: EditedRetry) {
  let start = 0;
  let end = 0;
  const limit = Math.min(original.length, prompt.length);
  while (start < limit && original[start] === prompt[start]) start++;
  while (end < limit - start && original.at(-end - 1) === prompt.at(-end - 1)) end++;
  return (
    <div className="grid gap-1.5 text-xs leading-5">
      {[original, prompt].map((text, i) => (
        <div key={i} className="flex items-start gap-2">
          <span className="shrink-0 text-stone-500">{i ? "替换后" : "原文"}</span>
          <div className="max-h-28 min-w-0 overflow-y-auto break-all whitespace-pre-wrap">
            {text.slice(0, start)}
            <mark className={i ? "bg-emerald-100 text-emerald-950" : "bg-rose-100 text-rose-950"}>
              {text.slice(start, text.length - end)}
            </mark>
            {text.slice(text.length - end)}
          </div>
        </div>
      ))}
    </div>
  );
}

export function RetryPromptEditor({ sourcesByScope, submitting, onCancel, onRetry }: Props) {
  const [scope, setScope] = useState<ReplaceScope>(
    () => SCOPES.find((item) => sourcesByScope[item.key].length > 0)?.key ?? "failed",
  );
  const [overwritePref, setOverwritePref] = useState(true);
  const [rules, setRules] = useState<ReplacementRule[]>([emptyRule]);
  const [result, setResult] = useState<ReplacementResult | null>(null);
  const [excluded, setExcluded] = useState(new Set<string>());
  const [page, setPage] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const sources = sourcesByScope[scope];
  const canChooseOverwrite = scope === "failed";
  const effectiveOverwrite = canChooseOverwrite && overwritePref;
  const incomplete = rules.some((rule) => !rule.find);

  function changeScope(next: ReplaceScope) {
    if (next === scope) return;
    setScope(next);
    setResult(null);
    setExcluded(new Set());
    setPage(0);
  }

  function changeRules(next: ReplacementRule[]) {
    setResult(null);
    setPage(0);
    setRules(next);
  }

  function edit(index: number, patch: Partial<ReplacementRule>) {
    changeRules(rules.map((rule, i) => i === index ? { ...rule, ...patch } : rule));
  }

  useEffect(() => {
    if (incomplete || !sources.length) return;
    let worker: Worker | undefined;
    let timeout: number | undefined;
    const finish = (data: ReplacementResult) => {
      window.clearTimeout(timeout);
      worker?.terminate();
      setResult(data);
    };
    const timer = window.setTimeout(() => {
      const failed = () => finish({ prompts: [], error: "无法载入预览，请刷新后重试" });
      try {
        worker = new Worker(new URL("../prompt-replace.worker.ts", import.meta.url));
        worker.onmessage = ({ data }: MessageEvent<ReplacementResult>) => finish(data);
        worker.onerror = failed;
        timeout = window.setTimeout(() => finish({ prompts: [], error: "预览超时，请简化替换规则" }), 5000);
        worker.postMessage({ rules, prompts: sources.map((item) => item.original) });
      } catch {
        failed();
      }
    }, 200);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(timeout);
      worker?.terminate();
    };
  }, [rules, sources, incomplete]);

  const matches: EditedRetry[] = [];
  let blank = 0;
  if (result && result.prompts.length === sources.length) {
    result.prompts.forEach((prompt, index) => {
      const item = sources[index];
      if (prompt === item.original) return;
      if (!prompt.trim()) blank++;
      else matches.push({ ...item, prompt, scope, overwrite: effectiveOverwrite && item.canOverwrite });
    });
  }
  const selected = matches.filter((item) => !excluded.has(item.turnId));
  const count = selected.reduce((sum, item) => sum + item.count, 0);
  const overwriteCount = selected.filter((item) => item.overwrite).length;
  const appendCount = selected.length - overwriteCount;
  const pageCount = Math.ceil(matches.length / pageSize);
  const status = !sources.length ? "当前范围没有可替换的提示词"
    : incomplete ? "请填好每条规则的查找内容"
    : !result ? "正在预览…"
    : result.error || (matches.length ? "匹配 " + matches.length + " 轮，已选 " + selected.length + " 轮" : "没有可提交的改动");

  return (
    <>
      <DialogHeader>
        <DialogTitle>批量替换提示词</DialogTitle>
        <p className="text-xs leading-5 text-stone-500">
          按所选范围替换提示词并重新生成，仅提交提示词有改动的轮次。规则按顺序替换全部匹配项，区分大小写。
        </p>
      </DialogHeader>
      <div ref={listRef} className="min-h-0 space-y-3 overflow-y-auto px-1 pb-1">
        <fieldset disabled={submitting} className="min-w-0 space-y-2">
          <div className="space-y-1.5 pb-1">
            <div className="flex flex-wrap items-center gap-1.5 text-xs" role="group" aria-label="替换范围">
              <span className="mr-1 text-stone-500">替换范围</span>
              {SCOPES.map(({ key, label }) => {
                const active = scope === key;
                const turnCount = sourcesByScope[key].length;
                return (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={active}
                    disabled={!active && turnCount === 0}
                    onClick={() => changeScope(key)}
                    className={cn(
                      "inline-flex h-7 items-center gap-1 rounded-full border px-2.5 transition disabled:cursor-not-allowed disabled:opacity-45",
                      active
                        ? "border-stone-900 bg-stone-900 text-white dark:border-white dark:bg-white dark:text-stone-900"
                        : "border-stone-200 bg-white text-stone-600 hover:bg-stone-50 dark:border-white/15 dark:bg-transparent dark:text-stone-300 dark:hover:bg-white/10",
                    )}
                  >
                    {label}
                    <span className="tabular-nums opacity-80">{turnCount}轮</span>
                  </button>
                );
              })}
            </div>
            <div className="flex flex-wrap gap-x-5 gap-y-2 pt-1 text-sm font-medium">
              <label className={cn("flex items-center gap-1.5", canChooseOverwrite ? "cursor-pointer" : "cursor-not-allowed opacity-50")}>
                <input
                  type="radio"
                  name="retry-mode"
                  disabled={!canChooseOverwrite}
                  checked={effectiveOverwrite}
                  onChange={() => setOverwritePref(true)}
                />
                覆盖原提示词
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="radio"
                  name="retry-mode"
                  checked={!effectiveOverwrite}
                  onChange={() => setOverwritePref(false)}
                />
                保留原提示词
              </label>
            </div>
            <p className="text-xs leading-5 text-stone-500">
              {!canChooseOverwrite
                ? "仅「失败」范围支持覆盖原提示词，当前范围将在会话中追加新轮次（按原轮次设定张数生成）。"
                : effectiveOverwrite
                  ? "整轮全部失败时原地重试，原提示词会被替换。其余轮次自动追加，保留原图和记录。"
                  : "在当前会话追加新轮次，原提示词和失败记录均保留。"}
            </p>
          </div>
          {rules.map((rule, i) => (
            <div key={i} className="space-y-2 rounded-xl border border-stone-200 bg-stone-50/70 p-3 dark:border-white/15 dark:bg-white/5">
              <div className="flex items-center gap-3 text-xs">
                <span className="mr-auto font-medium">规则 {i + 1}</span>
                <label className="flex cursor-pointer items-center gap-1.5">
                  <Checkbox checked={rule.regex} onCheckedChange={(value) => edit(i, { regex: value === true })} />
                  正则表达式
                </label>
                {rules.length > 1 && (
                  <button type="button" aria-label={"移除规则 " + (i + 1)} className="p-1 text-stone-500 hover:text-rose-600"
                    onClick={() => changeRules(rules.filter((_, index) => index !== i))}>
                    <Trash2 className="size-4" />
                  </button>
                )}
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <Textarea rows={2} aria-label={"查找内容 " + (i + 1)}
                  className="min-h-14 resize-y rounded-lg px-3 py-2 text-sm dark:bg-stone-900"
                  placeholder={rule.regex ? "输入正则，无需两侧斜杠" : "查找内容"} value={rule.find}
                  onChange={(event) => edit(i, { find: event.target.value })} />
                <Textarea rows={2} aria-label={"替换为 " + (i + 1)}
                  className="min-h-14 resize-y rounded-lg px-3 py-2 text-sm dark:bg-stone-900"
                  placeholder={rule.regex ? "替换为，可用 $1 等捕获组" : "替换为，留空即删除"} value={rule.replacement}
                  onChange={(event) => edit(i, { replacement: event.target.value })} />
              </div>
            </div>
          ))}
          <Button size="sm" type="button" variant="ghost" onClick={() => changeRules([...rules, emptyRule])}>
            <Plus />添加替换规则
          </Button>
        </fieldset>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-xs">
          <span role="status" className={result?.error ? "text-rose-600" : "font-medium"}>
            {status}{blank > 0 ? "，跳过 " + blank + " 轮空提示词" : ""}
          </span>
          {matches.length > 0 && (
            <button type="button" disabled={submitting} className="text-sky-700 dark:text-sky-300"
              onClick={() => setExcluded(selected.length === matches.length
                ? new Set(matches.map((item) => item.turnId)) : new Set())}>
              {selected.length === matches.length ? "取消全选" : "全选匹配轮次"}
            </button>
          )}
        </div>
        {matches.slice(page * pageSize, (page + 1) * pageSize).map((item) => (
          <div key={item.turnId} className="space-y-2 rounded-xl border p-3">
            <label className="flex cursor-pointer items-center gap-2 text-xs font-medium">
              <Checkbox disabled={submitting} checked={!excluded.has(item.turnId)}
                onCheckedChange={(checked) => setExcluded((prev) => {
                  const next = new Set(prev);
                  if (checked) next.delete(item.turnId);
                  else next.add(item.turnId);
                  return next;
                })} />
              第 {item.turnNumber} 轮 · {item.count} 张
              <span className={item.overwrite ? "ml-auto text-amber-700 dark:text-amber-400" : "ml-auto text-sky-700 dark:text-sky-300"}>
                {item.overwrite ? "覆盖" : effectiveOverwrite ? "自动追加" : "追加"}
              </span>
            </label>
            <PromptComparison {...item} />
          </div>
        ))}
        {pageCount > 1 && (
          <div className="flex items-center justify-center gap-3 text-xs">
            <Button size="sm" variant="outline" disabled={!page} onClick={() => {
              setPage(page - 1);
              listRef.current?.scrollTo(0, 0);
            }}>上一页</Button>
            {page + 1} / {pageCount}
            <Button size="sm" variant="outline" disabled={page + 1 >= pageCount} onClick={() => {
              setPage(page + 1);
              listRef.current?.scrollTo(0, 0);
            }}>下一页</Button>
          </div>
        )}
      </div>
      <div className="space-y-3 border-t pt-3">
        <p className="text-xs leading-5 text-stone-500">
          {count > 0 && (
            <span className="font-medium">
              {overwriteCount > 0 ? `覆盖 ${overwriteCount} 轮，追加 ${appendCount} 轮。` : `追加 ${appendCount} 轮。`}
            </span>
          )}
          沿用原参考图和参数，{scope === "failed" ? "重试" : "重新生成"}会消耗额度。
          {selected.some((item) => item.hasTimeout) && "超时任务可能重复出图。"}
        </p>
        <DialogFooter className="flex-row justify-between">
          <Button variant="outline" disabled={submitting} onClick={onCancel}>取消</Button>
          <Button disabled={!count || submitting} onClick={() => void onRetry(selected)}>
            {submitting && <LoaderCircle className="animate-spin" />}
            {scope === "failed" ? `确认重试 ${count} 张` : `确认生成 ${count} 张`}
          </Button>
        </DialogFooter>
      </div>
    </>
  );
}
