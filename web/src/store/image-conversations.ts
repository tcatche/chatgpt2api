"use client";

import type { ImageModel } from "@/lib/api";
import { httpRequest } from "@/lib/request";

export type ImageConversationMode = "generate" | "edit";

export type StoredReferenceImage = {
  name: string;
  type: string;
  dataUrl?: string;
  url?: string;
  thumbnailUrl?: string;
};

export type StoredImage = {
  id: string;
  submissionSource?: "client" | "server";
  taskId?: string;
  batchId?: string;
  errorCode?: string;
  status?: "loading" | "success" | "error";
  /** 图片文件已在图片管理里删除，不能参与批量重试 */
  removed?: boolean;
  taskStatus?: "queued" | "running";
  progress?: string;
  b64_json?: string;
  url?: string;
  thumbnailUrl?: string;
  revised_prompt?: string;
  error?: string;
  startTime?: number;
  elapsedSecs?: number;
  elapsedUpdatedAt?: number;
  durationMs?: number;
};

export type ImageTurnStatus = "queued" | "generating" | "success" | "error";

export type ImageTurn = {
  id: string;
  prompt: string;
  model: ImageModel;
  mode: ImageConversationMode;
  referenceImages: StoredReferenceImage[];
  maskImages: StoredReferenceImage[];
  count: number;
  size: string;
  ratio: string;
  tier: string;
  quality: string;
  images: StoredImage[];
  createdAt: string;
  status: ImageTurnStatus;
  error?: string;
  promptDeleted?: boolean;
  resultsDeleted?: boolean;
};

export type ImageConversation = {
  id: string;
  title: string;
  model: ImageModel;
  createdAt: string;
  updatedAt: string;
  turns: ImageTurn[];
};

export type ImageConversationStats = {
  queued: number;
  running: number;
};

export type ImageConversationSummary = {
  id: string;
  title: string;
  model: ImageModel;
  createdAt: string;
  updatedAt: string;
  turnCount: number;
  imageCount: number;
  failedCount: number;
  pinned: boolean;
  cover: string;
  coverUrl: string;
  stats: ImageConversationStats;
};

type ImageConversationSummaryResponse = {
  items: ImageConversationSummary[];
};

type ImageConversationResponse = {
  conversation: ImageConversation;
};

function normalizeSummary(item: ImageConversationSummary): ImageConversationSummary {
  return {
    id: String(item.id || ""),
    title: String(item.title || ""),
    model: (item.model as ImageModel) || "gpt-image-2",
    createdAt: String(item.createdAt || ""),
    updatedAt: String(item.updatedAt || ""),
    turnCount: Number(item.turnCount || 0),
    imageCount: Number(item.imageCount || 0),
    failedCount: Number(item.failedCount || 0),
    pinned: Boolean(item.pinned),
    cover: item.cover || "",
    coverUrl: item.coverUrl || "",
    stats: {
      queued: Number(item.stats?.queued || 0),
      running: Number(item.stats?.running || 0),
    },
  };
}

type MutationAck = {
  ok: boolean;
  count?: number;
};

function normalizeStoredImage(image: StoredImage): StoredImage {
  const normalized = {
    ...image,
    submissionSource: image.submissionSource === "client" || image.submissionSource === "server"
      ? image.submissionSource : undefined,
    taskId: typeof image.taskId === "string" && image.taskId ? image.taskId : undefined,
    taskStatus: image.taskStatus === "queued" || image.taskStatus === "running" ? image.taskStatus : undefined,
    url: typeof image.url === "string" && image.url ? image.url : undefined,
    thumbnailUrl: typeof image.thumbnailUrl === "string" && image.thumbnailUrl ? image.thumbnailUrl : undefined,
    revised_prompt: typeof image.revised_prompt === "string" ? image.revised_prompt : undefined,
    startTime: typeof image.startTime === "number" ? image.startTime : undefined,
    elapsedSecs: typeof image.elapsedSecs === "number" ? image.elapsedSecs : undefined,
    elapsedUpdatedAt: typeof image.elapsedUpdatedAt === "number" ? image.elapsedUpdatedAt : undefined,
    durationMs: typeof image.durationMs === "number" ? image.durationMs : undefined,
  };
  // 历史脏数据兜底：已删除的图片一律规范为 error，避免优先落入 success 分支渲染成坏图
  if (normalized.removed) {
    return {
      ...normalized,
      status: "error",
      taskStatus: undefined,
      error: normalized.error || "图片已在图片管理中删除",
    };
  }
  if (image.status === "loading" || image.status === "error" || image.status === "success") {
    return normalized;
  }
  return {
    ...normalized,
    status: image.b64_json || image.url ? "success" : "loading",
  };
}

function normalizeReferenceImage(image: StoredReferenceImage): StoredReferenceImage {
  return {
    name: image.name || "reference.png",
    type: image.type || "image/png",
    dataUrl: typeof image.dataUrl === "string" && image.dataUrl ? image.dataUrl : undefined,
    url: typeof image.url === "string" && image.url ? image.url : undefined,
    thumbnailUrl: typeof image.thumbnailUrl === "string" && image.thumbnailUrl ? image.thumbnailUrl : undefined,
  };
}

function hasReferenceSource(image: StoredReferenceImage) {
  return Boolean(image.dataUrl || image.url);
}

function dataUrlMimeType(dataUrl: string) {
  const match = dataUrl.match(/^data:(.*?);base64,/);
  return match?.[1] || "image/png";
}

function getLegacyReferenceImages(source: Record<string, unknown>): StoredReferenceImage[] {
  if (Array.isArray(source.referenceImages)) {
    return source.referenceImages
      .filter((image): image is StoredReferenceImage => {
        if (!image || typeof image !== "object") {
          return false;
        }
        const candidate = image as StoredReferenceImage & { removed?: boolean };
        return !candidate.removed && hasReferenceSource(candidate);
      })
      .map(normalizeReferenceImage);
  }

  if (source.sourceImage && typeof source.sourceImage === "object") {
    const image = source.sourceImage as { dataUrl?: unknown; fileName?: unknown };
    if (typeof image.dataUrl === "string" && image.dataUrl) {
      return [
        {
          name: typeof image.fileName === "string" && image.fileName ? image.fileName : "reference.png",
          type: dataUrlMimeType(image.dataUrl),
          dataUrl: image.dataUrl,
        },
      ];
    }
  }

  return [];
}

function normalizeTurn(turn: ImageTurn & Record<string, unknown>): ImageTurn {
  const normalizedImages = Array.isArray(turn.images) ? turn.images.map(normalizeStoredImage) : [];
  const derivedStatus: ImageTurnStatus =
    normalizedImages.some((image) => image.status === "loading")
      ? "generating"
      : normalizedImages.some((image) => image.status === "error")
        ? "error"
        : "success";

  return {
    id: String(turn.id || `${Date.now()}`),
    prompt: String(turn.prompt || ""),
    model: (turn.model as ImageModel) || "gpt-image-2",
    mode: turn.mode === "edit" ? "edit" : "generate",
    referenceImages: getLegacyReferenceImages(turn),
    maskImages: Array.isArray(turn.maskImages)
      ? turn.maskImages
          .filter((image): image is StoredReferenceImage => Boolean(image && hasReferenceSource(image)))
          .map(normalizeReferenceImage)
      : [],
    count: Math.max(1, Number(turn.count || normalizedImages.length || 1)),
    size: typeof turn.size === "string" ? turn.size : "",
    ratio: typeof turn.ratio === "string" && turn.ratio ? turn.ratio : "1:1",
    tier: typeof turn.tier === "string" && turn.tier ? turn.tier : "1k",
    quality: typeof turn.quality === "string" && turn.quality ? turn.quality : "auto",
    images: normalizedImages,
    createdAt: String(turn.createdAt || new Date().toISOString()),
    status:
      turn.status === "queued" ||
      turn.status === "generating" ||
      turn.status === "success" ||
      turn.status === "error"
        ? turn.status
        : derivedStatus,
    error: typeof turn.error === "string" ? turn.error : undefined,
    promptDeleted: turn.promptDeleted === true,
    resultsDeleted: turn.resultsDeleted === true,
  };
}

function normalizeConversation(conversation: ImageConversation & Record<string, unknown>): ImageConversation {
  const turns = Array.isArray(conversation.turns)
    ? conversation.turns.map((turn) => normalizeTurn(turn as ImageTurn & Record<string, unknown>))
    : [
        normalizeTurn({
          id: String(conversation.id || `${Date.now()}`),
          prompt: String(conversation.prompt || ""),
          model: (conversation.model as ImageModel) || "gpt-image-2",
          mode: conversation.mode === "edit" ? "edit" : "generate",
          referenceImages: getLegacyReferenceImages(conversation),
          maskImages: [],
          count: Number(conversation.count || 1),
          size: typeof conversation.size === "string" ? conversation.size : "",
          ratio: typeof conversation.ratio === "string" && conversation.ratio ? conversation.ratio : "1:1",
          tier: typeof conversation.tier === "string" && conversation.tier ? conversation.tier : "1k",
          quality: typeof conversation.quality === "string" && conversation.quality ? conversation.quality : "auto",
          images: Array.isArray(conversation.images) ? (conversation.images as StoredImage[]) : [],
          createdAt: String(conversation.createdAt || new Date().toISOString()),
          status:
            conversation.status === "generating" || conversation.status === "success" || conversation.status === "error"
              ? conversation.status
              : "success",
          error: typeof conversation.error === "string" ? conversation.error : undefined,
        }),
      ];
  const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;

  return {
    id: String(conversation.id || `${Date.now()}`),
    title: String(conversation.title || ""),
    model: (conversation.model as ImageModel) || lastTurn?.model || "gpt-image-2",
    createdAt: String(conversation.createdAt || lastTurn?.createdAt || new Date().toISOString()),
    updatedAt: String(conversation.updatedAt || lastTurn?.createdAt || new Date().toISOString()),
    turns,
  };
}

export type ImageConversationSortBy = "updatedAt" | "createdAt";

function parseConversationTimeMs(value?: string): number {
  if (!value) return Number.NEGATIVE_INFINITY;
  // 保留显式时区。没有时区的日期时间按浏览器本地时间解析。
  const iso = value.trim().replace(" ", "T").replace(/\.(\d+)/, (_, fraction: string) =>
    "." + fraction.slice(0, 3).padEnd(3, "0"),
  );
  const time = Date.parse(iso);
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY;
}

export function sortImageConversations(
  summaries: ImageConversationSummary[],
  sortBy: ImageConversationSortBy = "updatedAt",
): ImageConversationSummary[] {
  return summaries
    .map((item) => ({
      item,
      time: parseConversationTimeMs(sortBy === "createdAt" ? item.createdAt || item.updatedAt : item.updatedAt),
    }))
    .sort((a, b) =>
      Number(b.item.pinned) - Number(a.item.pinned) ||
      b.time - a.time ||
      (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0),
    )
    .map(({ item }) => item);
}

export type CardChanges = { pinned?: boolean; cover?: string };

export async function updateConversationCard(id: string, changes: CardChanges) {
  const result = await httpRequest<{ summary: ImageConversationSummary }>(
    `/api/image-conversations/${encodeURIComponent(id)}/card`,
    { method: "PATCH", body: changes },
  );
  return normalizeSummary(result.summary);
}

function thumbnail(url: string | undefined, key: string) {
  if (!url || url.startsWith("data:")) return "inline:" + key;
  const path = url.split(/[?#]/, 1)[0];
  const index = path.indexOf("/images/");
  return index < 0 ? url : "/image-thumbnails/" + path.slice(index + 8);
}

// 本地生成、删除或重试后立即更新卡片，不重新请求整份列表。
export function summaryFromConversation(
  conversation: ImageConversation, previous?: ImageConversationSummary,
): ImageConversationSummary {
  let imageCount = 0;
  let failedCount = 0;
  let reference = "";
  let result = "";
  let chosen = "";
  for (const turn of conversation.turns) {
    if (turn.resultsDeleted) continue;
    turn.referenceImages.forEach((image, index) => {
      if (!image.url && !image.dataUrl) return;
      const key = `reference:${index}:${turn.id}`;
      if (!reference) reference = thumbnail(image.url, key);
      if (key === previous?.cover) chosen = thumbnail(image.url, key);
    });
    for (const image of turn.images) {
      if (image.removed) continue;
      if (image.status === "error") failedCount++;
      if (image.status !== "success" || (!image.url && !image.b64_json)) continue;
      imageCount++;
      const key = `result:${image.id}:${turn.id}`;
      if (!result) result = thumbnail(image.url, key);
      if (key === previous?.cover) chosen = thumbnail(image.url, key);
    }
  }
  const { id, title, model, createdAt, updatedAt } = conversation;
  return {
    id, title, model, createdAt, updatedAt, imageCount, failedCount,
    pinned: previous?.pinned ?? false,
    cover: chosen ? previous?.cover ?? "" : "",
    coverUrl: chosen || reference || result,
    turnCount: conversation.turns.length,
    stats: getImageConversationStats(conversation),
  };
}

export async function listImageConversations(): Promise<ImageConversationSummary[]> {
  const result = await httpRequest<ImageConversationSummaryResponse>("/api/image-conversations");
  return sortImageConversations((result.items || []).map(normalizeSummary));
}

export async function getImageConversation(id: string): Promise<ImageConversation | null> {
  try {
    const result = await httpRequest<ImageConversationResponse>(
      `/api/image-conversations/${encodeURIComponent(id)}`,
    );
    return result.conversation ? normalizeConversation(result.conversation) : null;
  } catch {
    return null;
  }
}

export async function saveImageConversations(conversations: ImageConversation[]): Promise<void> {
  if (conversations.length === 0) {
    return;
  }
  await httpRequest<MutationAck>("/api/image-conversations", {
    method: "POST",
    body: { conversations },
  });
}

export async function saveImageConversation(
  conversation: ImageConversation, options?: { createOnly?: boolean },
): Promise<void> {
  await httpRequest<MutationAck>("/api/image-conversations", {
    method: "POST",
    body: { conversations: [conversation], create_only: Boolean(options?.createOnly) },
  });
}

export async function patchImageConversationTurns(
  id: string,
  turns: ImageTurn[],
  updatedAt: string,
  deleteTurnIds: string[] = [],
  options?: { model?: string; allowCreateTurns?: boolean },
): Promise<void> {
  if (turns.length === 0 && deleteTurnIds.length === 0 && options?.model === undefined) {
    return;
  }
  await httpRequest<MutationAck>(
    `/api/image-conversations/${encodeURIComponent(id)}/turns`,
    {
      method: "PATCH",
      body: {
        turns,
        delete_turn_ids: deleteTurnIds,
        model: options?.model,
        allow_create_turns: options?.allowCreateTurns,
        updatedAt,
      },
    },
  );
}

export async function renameImageConversation(id: string, title: string): Promise<void> {
  await httpRequest<MutationAck>(
    `/api/image-conversations/${encodeURIComponent(id)}/rename`,
    {
      method: "POST",
      body: { title },
    },
  );
}

export async function deleteImageConversation(id: string): Promise<void> {
  await httpRequest<MutationAck>(`/api/image-conversations/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export async function clearImageConversations(): Promise<void> {
  await httpRequest<MutationAck>("/api/image-conversations", {
    method: "DELETE",
  });
}

export type FailureMark = "" | "rewrite" | "ignored";

export type PromptFailureOccurrence = {
  conversation_id: string;
  conversation_title: string;
  turn_id: string;
  turn_number: number;
  image_id: string;
  reason: string;
  error: string;
  created_at: string;
};

export type PromptFailureGroup = {
  prompt_hash: string;
  prompt: string;
  normalized_prompt: string;
  fail_count: number;
  success_count: number;
  conversation_count: number;
  latest_at: string;
  mark: FailureMark;
  reasons: Record<string, number>;
  occurrences: PromptFailureOccurrence[];
};

export type PromptFailureListResponse = {
  items: PromptFailureGroup[];
  total_prompts: number;
  total_failed_images: number;
  has_active_tasks: boolean;
  marks_corrupted?: boolean;
};

export type CleanupFailureTarget = {
  conversation_id: string;
  turn_id: string;
  image_id: string;
};

export type CleanupPromptFailuresResponse = {
  ok: boolean;
  partial?: boolean;
  removed_images: number;
  deleted_turns: number;
  affected_conversations: number;
  affected_conversation_ids: string[];
};

export async function listPromptFailures(): Promise<PromptFailureListResponse> {
  return httpRequest<PromptFailureListResponse>("/api/image-conversations/failures");
}

export async function setPromptFailureMarks(
  promptHashes: string[],
  mark: FailureMark,
): Promise<{ ok: boolean; updated: number }> {
  return httpRequest<{ ok: boolean; updated: number }>("/api/image-conversations/failures/marks", {
    method: "POST",
    body: { prompt_hashes: promptHashes, mark },
  });
}

export async function cleanupPromptFailures(payload: {
  prompt_hashes: string[];
  targets: CleanupFailureTarget[];
  reasons?: string[];
  min_fail_count?: number;
  only_never_succeeded?: boolean;
}): Promise<CleanupPromptFailuresResponse> {
  return httpRequest<CleanupPromptFailuresResponse>("/api/image-conversations/failures/cleanup", {
    method: "POST",
    body: payload,
  });
}

export function getImageConversationStats(conversation: ImageConversation | null): ImageConversationStats {
  if (!conversation) {
    return { queued: 0, running: 0 };
  }

  return conversation.turns.reduce(
    (acc, turn) => {
      if (turn.resultsDeleted) {
        return acc;
      }
      if (turn.status === "queued") {
        acc.queued += 1;
      } else if (turn.status === "generating") {
        acc.running += 1;
      }
      return acc;
    },
    { queued: 0, running: 0 },
  );
}
