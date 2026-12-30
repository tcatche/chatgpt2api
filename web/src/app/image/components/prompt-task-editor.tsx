"use client";

import { useMemo, useState } from "react";
import { Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { PromptTaskDetail } from "@/lib/api";
import { cn } from "@/lib/utils";
import { PROMPT_TASK_MAX_PROMPTS } from "../prompt-task-utils";
import { splitBatchPrompts } from "./image-composer";

type Props = {
  task: PromptTaskDetail | null;
  busy: boolean;
  onCancel: () => void;
  onDelete: () => void;
  onSave: (name: string, prompts: string[]) => void;
};

export function PromptTaskEditor({ task, busy, onCancel, onDelete, onSave }: Props) {
  const [name, setName] = useState(task?.name ?? "");
  const [text, setText] = useState(task?.prompts.join("\n|||\n") ?? "");
  const [expanded, setExpanded] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const prompts = useMemo(() => splitBatchPrompts(text), [text]);
  const overflow = prompts.length > PROMPT_TASK_MAX_PROMPTS;

  return (
    <fieldset disabled={busy} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 sm:p-6">
        <h3 className="text-lg font-semibold">{task ? "编辑任务" : "新建任务"}</h3>
        <label className="block space-y-2 text-sm font-medium">
          任务名
          <Input className="mt-2 rounded-full bg-surface-sunken" placeholder="例如，四季人像" value={name}
            onChange={(event) => setName(event.target.value)} />
        </label>
        <div className="space-y-2">
          <div className="flex items-center gap-2 text-sm">
            <label htmlFor="task-prompts" className="font-medium">提示词</label>
            <span className={cn("text-xs tabular-nums", overflow ? "text-status-danger-fg" : "text-muted-foreground")}>
              {prompts.length} / {PROMPT_TASK_MAX_PROMPTS} 条{overflow && "，请删减后保存"}
            </span>
            <button type="button" className="ml-auto text-xs text-focus-accent" onClick={() => setText("")}>清空</button>
          </div>
          <textarea id="task-prompts" value={text} rows={6} onChange={(event) => setText(event.target.value)}
            placeholder={"同一条提示词可以换行，用 ||| 或 ｜｜｜ 分隔多条提示词。"}
            className="w-full resize-y rounded-2xl bg-surface-sunken p-4 text-sm leading-relaxed outline-none focus:ring-2 focus:ring-focus-accent/40" />
          <p className="text-xs text-muted-foreground">用 ||| 或 ｜｜｜（三个及以上竖线）拆条，单竖线和换行保留在同一条内。每张参考图会依次使用全部提示词。</p>
        </div>
        {prompts.length > 0 && (
          <section>
            <div className="mb-2 flex items-center justify-between text-sm font-medium">
              拆条预览
              {prompts.length > 30 && (
                <button type="button" className="text-xs text-focus-accent" onClick={() => setExpanded(!expanded)}>
                  {expanded ? "收起至前 30 条" : `展开全部 ${prompts.length} 条`}
                </button>
              )}
            </div>
            <ol className="divide-y divide-border">
              {(expanded ? prompts : prompts.slice(0, 30)).map((prompt, index) => (
                <li key={index} className="flex items-start gap-3 py-2 text-sm">
                  <span className="pt-1 text-xs text-subtle-foreground tabular-nums">{index + 1}</span>
                  <p className="min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere">{prompt}</p>
                  <Button type="button" variant="ghost" size="icon" className="size-7" aria-label={`删除第 ${index + 1} 条`}
                    onClick={() => setText(prompts.filter((_, i) => i !== index).join("\n|||\n"))}><X /></Button>
                </li>
              ))}
            </ol>
          </section>
        )}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border p-4">
        {confirm ? (
          <>
            <p className="w-full text-sm">确定删除此任务？只删除模板，保留已有会话和图片。</p>
            <Button type="button" variant="secondary" className="ml-auto" onClick={() => setConfirm(false)}>取消</Button>
            <Button type="button" variant="destructive" onClick={onDelete}>确认删除</Button>
          </>
        ) : (
          <>
            {task && <Button type="button" variant="ghost" size="sm" className="text-status-danger-fg" onClick={() => setConfirm(true)}>
              <Trash2 />删除任务
            </Button>}
            <Button type="button" variant="secondary" className="ml-auto" onClick={onCancel}>取消</Button>
            <Button type="button" disabled={!name.trim() || !prompts.length || overflow} onClick={() => onSave(name.trim(), prompts)}>保存</Button>
          </>
        )}
      </div>
    </fieldset>
  );
}
