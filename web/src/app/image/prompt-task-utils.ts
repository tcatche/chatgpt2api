import type { PromptTaskExecuteTarget, PromptTaskExecutionRecord } from "@/lib/api";
import type { ImageConversation, ImageConversationSummary } from "@/store/image-conversations";

export const PROMPT_TASK_MAX_PROMPTS = 500;
export const PROMPT_TASK_MAX_REFERENCES = 50;
export const PROMPT_TASK_MAX_IMAGES = 3000;
export const PROMPT_TASK_MAX_COUNT = 10;
export const PROMPT_TASK_WARN_IMAGES = 100;

export function getReferenceRunStatus(
  execution: PromptTaskExecutionRecord | null | undefined, promptRevision: number,
) {
  if (!execution) return "unrun";
  return execution.prompt_revision === promptRevision ? "executed" : "outdated";
}

export function summarizeExecutionPlan(
  targets: readonly Pick<PromptTaskExecuteTarget, "conversation_id">[], promptCount: number, count: number,
) {
  const referenceCount = targets.length;
  const turnCount = referenceCount * promptCount;
  const imageCount = turnCount * count;
  const existingIds = targets.flatMap((target) => target.conversation_id ? [target.conversation_id] : []);
  return {
    referenceCount, turnCount, imageCount,
    appendConversationCount: new Set(existingIds).size,
    newConversationCount: referenceCount - existingIds.length,
    overReferenceLimit: referenceCount > PROMPT_TASK_MAX_REFERENCES,
    overImageLimit: imageCount > PROMPT_TASK_MAX_IMAGES,
    warnHeavy: imageCount > PROMPT_TASK_WARN_IMAGES,
  };
}

export function buildDefaultNewConversationTitle(taskName: string, fileName: string) {
  const stem = fileName.trim().replace(/\.[^.]+$/, "").trim();
  return `${taskName.trim() || "未命名任务"} · ${stem || "参考图"}`;
}

export function shouldAutoPollConversation(
  summary: Pick<ImageConversationSummary, "id" | "stats">, selectedId: string | null,
  hydrated?: ImageConversation | null,
) {
  if (summary.stats.queued + summary.stats.running === 0) return false;
  if (summary.id === selectedId) return true;
  return !!hydrated?.turns.some((turn) =>
    !turn.resultsDeleted && (turn.status === "queued" || turn.status === "generating") &&
    turn.images.some((image) => !image.removed && image.status === "loading" && image.submissionSource !== "server"),
  );
}
