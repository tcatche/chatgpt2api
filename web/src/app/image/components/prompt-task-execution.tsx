"use client";

import { useEffect, useRef, useState } from "react";
import { LoaderCircle, Upload } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  executePromptTask, uploadImageInput, type PromptReferenceItem, type PromptTaskDetail,
  type PromptTaskExecuteReceipt, type PromptTaskExecuteTarget,
} from "@/lib/api";
import type { ApiError } from "@/lib/request";
import { cn } from "@/lib/utils";
import {
  buildDefaultNewConversationTitle, PROMPT_TASK_MAX_COUNT, PROMPT_TASK_MAX_IMAGES,
  PROMPT_TASK_MAX_REFERENCES, summarizeExecutionPlan,
} from "../prompt-task-utils";
import { aspectOptions, qualityOptions } from "./image-composer";
import { controlClass, ReferenceGrid, SelectedReferences, type Selection } from "./prompt-task-references";

export type PromptTaskDefaults = {
  imageModels: string[];
  defaultModel: string;
  defaultRatio: string;
  defaultTier: string;
  defaultWidth: string;
  defaultHeight: string;
  defaultQuality: string;
  defaultCount: number;
};

type Props = {
  defaults: PromptTaskDefaults;
  task: PromptTaskDetail;
  references: PromptReferenceItem[];
  refreshing: boolean;
  refreshReferences: () => Promise<void>;
  reloadTask: () => Promise<void>;
  hidden: boolean;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  activeTaskCount: number;
  onSuccess: (receipt: PromptTaskExecuteReceipt) => Promise<void>;
};

function validQuality(model: string, quality: string) {
  return model.toLowerCase().includes("image-2.5") || !["xhigh", "max"].includes(quality);
}

function availablePreset(model: string, tier: string) {
  return model.toLowerCase().includes("codex") || !["2k", "4k"].includes(tier);
}

function initialParams(d: PromptTaskDefaults) {
  const model = d.imageModels.includes(d.defaultModel) ? d.defaultModel : (d.imageModels[0] ?? d.defaultModel);
  const preset = d.defaultRatio === "auto"
    ? aspectOptions.find((p) => p.ratio === "auto" && p.tier === "auto")
    : aspectOptions.find((p) => p.ratio === d.defaultRatio && p.tier === d.defaultTier &&
        p.width === d.defaultWidth && p.height === d.defaultHeight && availablePreset(model, p.tier));
  return {
    model, width: preset?.width ?? d.defaultWidth, height: preset?.height ?? d.defaultHeight,
    ratio: preset?.ratio ?? "custom", tier: preset?.tier ?? "custom",
    quality: validQuality(model, d.defaultQuality) ? d.defaultQuality : "auto",
    count: Math.max(1, Math.min(PROMPT_TASK_MAX_COUNT, d.defaultCount)),
  };
}

type Params = ReturnType<typeof initialParams>;

function Parameters({ params, models, change }: {
  params: Params; models: string[]; change: (patch: Partial<Params>) => void;
}) {
  const { model, ratio, tier, quality, count } = params;
  const modelChoices = model && !models.includes(model) ? [model, ...models] : models;
  const preset = aspectOptions.find((p) => p.ratio === ratio && p.tier === tier);
  return (
    <div className="grid grid-cols-2 gap-2 text-xs text-muted-foreground lg:grid-cols-[2fr_1.4fr_1fr_1fr]">
      <label>模型
        <select className={cn(controlClass, "mt-1 text-foreground")} value={model} onChange={(event) => {
          const next = event.target.value;
          change({ model: next, quality: validQuality(next, quality) ? quality : "auto",
            ...(!availablePreset(next, tier) && { ratio: "auto", tier: "auto", width: "1024", height: "1024" }) });
        }}>
          {modelChoices.map((value) => <option key={value} value={value}>{value}</option>)}
        </select>
      </label>
      <label>比例 / 档位
        <select className={cn(controlClass, "mt-1 text-foreground")} value={preset?.label ?? "custom"}
          onChange={(event) => {
            const option = aspectOptions.find((p) => p.label === event.target.value);
            change(option ? { ratio: option.ratio, tier: option.tier, width: option.width, height: option.height }
              : { ratio: "custom", tier: "custom" });
          }}>
          {aspectOptions.map((p) => <option key={p.label} value={p.label} disabled={!availablePreset(model, p.tier)}>
            {p.tier === "auto" ? "自动" : `${p.ratio} · ${p.tier}`}
          </option>)}
          <option value="custom">自定义</option>
        </select>
      </label>
      <label>画质
        <select className={cn(controlClass, "mt-1 text-foreground")} value={quality} onChange={(e) => change({ quality: e.target.value })}>
          {qualityOptions.filter((q) => validQuality(model, q.value)).map((q) => <option key={q.value} value={q.value}>{q.label}</option>)}
        </select>
      </label>
      <label>每条张数
        <select className={cn(controlClass, "mt-1 text-foreground")} value={count} onChange={(e) => change({ count: Number(e.target.value) })}>
          {Array.from({ length: PROMPT_TASK_MAX_COUNT }, (_, i) => <option key={i} value={i + 1}>{i + 1} 张</option>)}
        </select>
      </label>
      {!preset && (["width", "height"] as const).map((key) => (
        <label key={key}>{key === "width" ? "宽度" : "高度"} (px)
          <input className={cn(controlClass, "mt-1 text-foreground")} inputMode="numeric"
            value={params[key]} onChange={(event) => change({ [key]: event.target.value.replace(/\D/g, "") })} />
        </label>
      ))}
    </div>
  );
}

// 等全部工作线程结束再允许重试，保留部分成功的上传结果。
async function uploadPending(selection: Selection[], uploaded: Map<File, string>) {
  const pending = selection.flatMap(({ file }) => file && !uploaded.has(file) ? [file] : []);
  const workers = Array.from({ length: Math.min(3, pending.length) }, async () => {
    while (pending.length) {
      const file = pending.shift()!;
      const { rel } = await uploadImageInput(file);
      if (!rel) throw new Error(`${file.name} 上传后缺少参考图路径`);
      uploaded.set(file, rel);
    }
  });
  const failed = (await Promise.allSettled(workers)).find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}

export function PromptTaskExecution({
  defaults, task, references, refreshing, refreshReferences, reloadTask,
  hidden, busy, setBusy, activeTaskCount, onSuccess,
}: Props) {
  const [params, setParams] = useState(() => initialParams(defaults));
  const [selected, setSelected] = useState<Selection[]>([]);
  const [missing, setMissing] = useState<string[]>([]);
  const [notice, setNotice] = useState("");
  const previews = useRef(new Set<string>());
  const uploaded = useRef(new Map<File, string>());
  const retry = useRef<{ fingerprint: string; id: string } | null>(null);
  const submitting = useRef(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const urls = previews.current;
    return () => { for (const url of urls) URL.revokeObjectURL(url); };
  }, []);

  function relFor(item: Selection) {
    return item.file ? uploaded.current.get(item.file) ?? "" : item.rel;
  }

  function change(items: Selection[]) {
    retry.current = null;
    setNotice("");
    setMissing(missing.filter((rel) => items.some((item) => relFor(item) === rel)));
    const retained = new Set(items.map((item) => item.preview));
    for (const item of selected) {
      if (item.file && !retained.has(item.preview)) {
        URL.revokeObjectURL(item.preview);
        previews.current.delete(item.preview);
        uploaded.current.delete(item.file);
      }
    }
    setSelected(items);
  }

  function addFiles(files: FileList) {
    if (busy) return;
    const next = [...selected];
    for (const file of Array.from(files)) {
      if (next.length >= PROMPT_TASK_MAX_REFERENCES) {
        toast.message(`最多选择 ${PROMPT_TASK_MAX_REFERENCES} 张参考图，超出部分未添加`);
        break;
      }
      if (!file.type.startsWith("image/") || file.size > 50 * 1024 * 1024) {
        toast.error(`${file.name} 未添加，请选择不超过 50 MB 的图片`);
        continue;
      }
      const preview = URL.createObjectURL(file);
      previews.current.add(preview);
      next.push({ file, preview, rel: "", name: file.name, conversation_id: null,
        new_conversation_title: buildDefaultNewConversationTitle(task.name, file.name) });
    }
    if (next.length !== selected.length) change(next);
  }

  const plan = summarizeExecutionPlan(selected, task.prompts.length, params.count);
  const invalidTarget = selected.some((item) => item.conversation_id &&
    !references.find((ref) => ref.rel === item.rel)?.conversations.some((c) => c.id === item.conversation_id));
  const problem = plan.overReferenceLimit ? `最多选择 ${PROMPT_TASK_MAX_REFERENCES} 张参考图`
    : plan.overImageLimit ? `单次最多生成 ${PROMPT_TASK_MAX_IMAGES} 张，请减少选图或每条张数`
    : invalidTarget ? "部分目标会话已失效，请重新选择目标会话"
    : selected.some((item) => !item.conversation_id && !item.new_conversation_title?.trim()) ? "请填写新会话名"
    : params.ratio !== "auto" && ![params.width, params.height].every((v) => /^[1-9]\d*$/.test(v)) ? "宽高须为正整数" : "";

  async function submit() {
    if (submitting.current || busy || problem || !selected.length || missing.length) return;
    submitting.current = true;
    setBusy(true);
    setNotice("");
    try {
      await uploadPending(selected, uploaded.current);
      const targets: PromptTaskExecuteTarget[] = selected.map((item) => ({
        rel: relFor(item), name: item.name, conversation_id: item.conversation_id,
        new_conversation_title: item.conversation_id ? undefined : item.new_conversation_title?.trim(),
      }));
      const { width, height, ...options } = params;
      const size = options.ratio === "auto" ? "auto" : `${width}x${height}`;
      const body = { ...options, size, targets, prompt_revision: task.prompt_revision };
      const fingerprint = JSON.stringify([task.id, body]);
      if (retry.current?.fingerprint !== fingerprint) {
        const id = crypto.randomUUID?.() ?? `${Date.now()}-${crypto.getRandomValues(new Uint32Array(4)).join("-")}`;
        retry.current = { fingerprint, id };
      }
      const receipt = await executePromptTask(task.id, { ...body, execution_id: retry.current.id });
      retry.current = null;
      toast.success(`已提交 ${receipt.image_count} 张图片，涉及 ${receipt.affected_conversation_ids.length} 个会话`);
      change([]);
      await onSuccess(receipt);
    } catch (error) {
      const { status, detail, message } = error as ApiError;
      const data = detail as { missing_rels?: string[]; missing_conversation_ids?: string[] } | undefined;
      if (status === 400 && data?.missing_rels?.length) {
        setMissing(data.missing_rels);
      } else if (status === 409 && data?.missing_conversation_ids?.length) {
        const ids = data.missing_conversation_ids;
        const names = selected.filter((item) => item.conversation_id && ids.includes(item.conversation_id)).map((item) => item.name);
        setNotice(`目标会话已被删除，请为以下参考图重新选定会话：${names.join("、")}`);
        await refreshReferences();
      } else if (status === 409 && message.includes("提示词")) {
        retry.current = null;
        setNotice("任务提示词已更新，请核对最新版本及生成总量后再执行");
        await reloadTask();
      } else {
        setNotice(message || "提交失败，请重试");
      }
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <fieldset disabled={busy} className={cn("min-h-0 min-w-0 flex-1 flex-col", hidden ? "hidden" : "flex")}>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4 sm:p-5">
        <Parameters params={params} models={defaults.imageModels} change={(patch) => {
          retry.current = null;
          setParams({ ...params, ...patch });
        }} />
        <input hidden ref={input} type="file" multiple accept="image/*" onChange={(event) => {
          if (event.target.files) addFiles(event.target.files);
          event.target.value = "";
        }} />
        <button type="button" className="flex w-full flex-wrap items-center justify-center gap-2 rounded-2xl border border-dashed border-border-strong bg-surface-sunken/40 px-3 py-4 text-sm hover:border-focus-accent"
          onClick={() => input.current?.click()} onDragOver={(event) => event.preventDefault()}
          onDrop={(event) => { event.preventDefault(); addFiles(event.dataTransfer.files); }}>
          <Upload className="size-4 text-focus-accent" />拖入或点击添加新图
          <span className="text-xs text-muted-foreground">单张 ≤ 50 MB · 确认执行时上传</span>
        </button>
        <SelectedReferences task={task} selected={selected} change={change} references={references} />
        <ReferenceGrid task={task} selected={selected} change={change} references={references}
          refreshing={refreshing} refreshReferences={refreshReferences} />
      </div>
      <footer className="max-h-[42%] shrink-0 space-y-2 overflow-y-auto border-t border-border bg-surface/95 p-4 text-xs tabular-nums sm:px-5">
        {plan.warnHeavy && <p className="rounded-xl bg-amber-500/10 px-3 py-2 text-amber-800 dark:text-amber-300">
          本次生成量较大，当前已有 {activeTaskCount} 个活跃任务，排队可能较久。
        </p>}
        {!!missing.length && <div role="alert" className="text-status-danger-fg">
          参考图已不存在：{selected.filter((item) => missing.includes(relFor(item))).map((item) => item.name).join("、")}
          <Button type="button" size="sm" variant="ghost" onClick={() => change(selected.filter((item) => !missing.includes(relFor(item))))}>一键移除失效图</Button>
        </div>}
        {notice && <p role="alert" className="wrap-anywhere text-status-danger-fg">{notice}</p>}
        {problem && <p className="text-status-danger-fg">{problem}</p>}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div aria-live="polite" className="space-y-1">
            <p>已选 {plan.referenceCount} 张图 × {task.prompts.length} 条提示词 × {params.count} 张 = <strong className="text-sm text-focus-accent">共 {plan.imageCount} 张</strong></p>
            <p className="text-muted-foreground">追加 {plan.appendConversationCount} 个已有会话、新建 {plan.newConversationCount} 个会话</p>
          </div>
          <Button type="button" className="ml-auto w-full sm:w-auto" disabled={busy || !selected.length || !!problem || !!missing.length}
            onClick={submit}>{busy && <LoaderCircle className="animate-spin" />}确认执行</Button>
        </div>
      </footer>
    </fieldset>
  );
}
