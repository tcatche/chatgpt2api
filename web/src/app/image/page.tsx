"use client";

import { flushSync } from "react-dom";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, PanelLeftClose, PanelLeftOpen, LoaderCircle } from "lucide-react";
import { toast } from "sonner";

import { ConversationActivity } from "@/app/image/components/conversation-activity";
import {
  deleteErrorsByImageIds,
  deriveTurnStatus,
  filterTurns,
  isLiveTurnImage,
  loadingState,
  retryReason,
  type ImageFilter,
} from "@/app/image/image-activity";
import { useBottomRegionMode, useWorkspaceHeaderSlot } from "@/components/shell/bottom-region";
import { ImageComposer, splitBatchPrompts, resolveSizePreset } from "@/app/image/components/image-composer";
import type { EditedRetry } from "@/app/image/components/retry-prompt-editor";
import { ConversationToolbar } from "@/app/image/components/conversation-toolbar";
import { FailureManagerDialog } from "@/app/image/components/failure-manager-dialog";
import { PromptTaskDialog } from "@/app/image/components/prompt-task-dialog";
import { shouldAutoPollConversation } from "@/app/image/prompt-task-utils";
import type { ApiError } from "@/lib/request";
import { ImageDrawingDialog } from "@/app/image/components/image-drawing-dialog";
import { ImageResults, buildTurnLightboxImages, hasTurnLightboxImages, type ImageLightboxGroup, type ImageLightboxGroupKind, type ImageLightboxItem } from "@/app/image/components/image-results";
import { ImageSidebar } from "@/app/image/components/image-sidebar";
import { ImageLightbox } from "@/components/image-lightbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import {
  cancelImageTasks,
  deleteManagedImages,
  fetchImageModelCatalog,
  fetchImageTags,
  fetchImageTasks,
  lookupImageTags,
  prioritizeImageTasks,
  setImageFavorite,
  setImageTags,
  submitImageTaskBatch,
  uploadImageInput,
  type ImageBatchTaskItem,
  type ImageModel,
  type ImageTask,
} from "@/lib/api";
import { deleteCachedImageSources, resolveCachedImage } from "@/lib/image-cache";
import { useAuthGuard } from "@/lib/use-auth-guard";
import { useSettingsStore } from "@/app/settings/store";
import {
  deleteImageConversation,
  getImageConversation,
  getImageConversationStats,
  listImageConversations,
  patchImageConversationTurns,
  renameImageConversation,
  saveImageConversation,
  sortImageConversations,
  summaryFromConversation,
  updateConversationCard,
  type CardChanges,
  type ImageConversation,
  type ImageConversationMode,
  type ImageConversationSortBy,
  type ImageConversationSummary,
  type ImageTurn,
  type StoredImage,
  type StoredReferenceImage,
} from "@/store/image-conversations";

const ACTIVE_CONVERSATION_STORAGE_KEY = "chatgpt2api:image_active_conversation_id";
const IMAGE_RATIO_STORAGE_KEY = "chatgpt2api:image_last_ratio";
const IMAGE_TIER_STORAGE_KEY = "chatgpt2api:image_last_tier";
const IMAGE_QUALITY_STORAGE_KEY = "chatgpt2api:image_last_quality";
const IMAGE_MODEL_STORAGE_KEY = "chatgpt2api:image_last_model";
const IMAGE_COUNT_STORAGE_KEY = "chatgpt2api:image_last_count";
const SCROLL_POSITIONS_STORAGE_KEY = "chatgpt2api:image_scroll_positions";
const CONVERSATION_SORT_STORAGE_KEY = "chatgpt2api:image_conversation_sort_by";
const SCROLL_TO_LATEST_THRESHOLD = 160;
const FAVORITE_TAG = "收藏";
const FALLBACK_IMAGE_MODELS: ImageModel[] = [
  "gpt-image-2.5-sunburst",
  "gpt-image-2.5-flare",
  "gpt-image-2",
  "gpt-5-5-thinking",
  "gpt-5-5",
  "gpt-5-3",
];

function readImagePreference(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeImagePreference(key: string, value: string | null) {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // 存储不可用时，页面仍沿用当前会话的选择。
  }
}

function readConversationSortBy(): ImageConversationSortBy {
  return readImagePreference(CONVERSATION_SORT_STORAGE_KEY) === "createdAt" ? "createdAt" : "updatedAt";
}

function loadScrollPositions(): Map<string, number> {
  if (typeof window === "undefined") return new Map();
  try {
    const raw = window.sessionStorage.getItem(SCROLL_POSITIONS_STORAGE_KEY);
    if (!raw) return new Map();
    const parsed = JSON.parse(raw) as Record<string, number>;
    return new Map(Object.entries(parsed));
  } catch {
    return new Map();
  }
}

function saveScrollPositions(positions: Map<string, number>) {
  if (typeof window === "undefined") return;
  try {
    const obj: Record<string, number> = {};
    positions.forEach((value, key) => { obj[key] = value; });
    window.sessionStorage.setItem(SCROLL_POSITIONS_STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // sessionStorage may be full or unavailable
  }
}

function clampImageCount(value: string) {
  return String(Math.min(100, Math.max(1, Math.floor(Number(value) || 1))));
}
function parseImageSize(size: string) {
  const match = size.match(/^(\d+)x(\d+)$/);
  return match ? { width: match[1], height: match[2] } : { width: "1024", height: "1024" };
}

const activeConversationQueueIds = new Set<string>();
let pollAbortController: AbortController | null = null;

// 批量重新生成产生的轮次带此前缀，便于「撤销上次批量」精确清理
const BATCH_REGENERATE_ID_PREFIX = "batch-regen-";

// 任务状态轮询：前台 2 秒一次，后台标签页降频为 10 秒并在切回前台时立即唤醒；连续失败后降频重试。
const TASK_POLL_INTERVAL_MS = 2000;
const TASK_POLL_HIDDEN_INTERVAL_MS = 10000;
const TASK_POLL_SLOW_RETRY_AFTER = 10;
const TASK_POLL_SLOW_RETRY_DELAY_MS = 10000;
const TASK_POLL_GIVE_UP_AFTER = 60;
const MAX_HYDRATED_CONVERSATIONS = 4;

function getResultsDistanceFromBottom(element: HTMLElement) {
  return element.scrollHeight - element.scrollTop - element.clientHeight;
}

function buildConversationTitle(prompt: string) {
  const trimmed = prompt.trim();
  if (trimmed.length <= 12) {
    return trimmed;
  }
  return `${trimmed.slice(0, 12)}...`;
}

const BATCH_SOFT_LIMIT_PROMPTS = 20;
const BATCH_SOFT_LIMIT_IMAGES = 50;


type SubmittedDraft = {
  submittedDraftKey: string;
  submittedVersion: number;
  snapshot: ComposerDraft | undefined;
};

type PendingBatch = SubmittedDraft & {
  prompts: string[];
  count: number;
  model: ImageModel;
  mode: ImageConversationMode;
  size: string;
  ratio: string;
  tier: string;
  quality: string;
  referenceImages: StoredReferenceImage[];
  maskImages: StoredReferenceImage[];
  conversationId: string;
  targetConversation: ImageConversation | null;
};

function showImageAction(message: string) {
  toast.success(message, {
    duration: 1500,
    position: window.matchMedia("(max-width: 639px)").matches ? "bottom-center" : "top-center",
    style: { pointerEvents: "none" },
  });
}

function formatConversationTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}


function createId() {
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function readFileAsDataUrl(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("读取参考图失败"));
    reader.readAsDataURL(file);
  });
}

const ACCEPTED_REFERENCE_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
]);

function isAcceptedReferenceImage(file: File) {
  const type = String(file.type || "").toLowerCase();
  if (ACCEPTED_REFERENCE_IMAGE_TYPES.has(type)) {
    return true;
  }
  if (type && type !== "application/octet-stream") {
    return false;
  }
  return /\.(png|jpe?g|webp|gif)$/i.test(file.name || "");
}

function dataUrlToFile(dataUrl: string, fileName: string, mimeType?: string) {
  const [header, content] = dataUrl.split(",", 2);
  const matchedMimeType = header.match(/data:(.*?);base64/)?.[1];
  const binary = atob(content || "");
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new File([bytes], fileName, { type: mimeType || matchedMimeType || "image/png" });
}

async function uploadReferenceImages(images: StoredReferenceImage[]): Promise<StoredReferenceImage[]> {
  const cache = new Map<string, StoredReferenceImage>();
  const result: StoredReferenceImage[] = [];
  for (const image of images) {
    const key = image.url || image.dataUrl || "";
    if (!key) {
      continue;
    }
    const existing = cache.get(key);
    if (existing) {
      result.push(existing);
      continue;
    }
    let stored: StoredReferenceImage;
    if (image.url) {
      stored = { name: image.name, type: image.type, url: image.url, thumbnailUrl: image.thumbnailUrl };
    } else {
      const file = dataUrlToFile(image.dataUrl!, image.name || "reference.png", image.type);
      const uploaded = await uploadImageInput(file);
      const encodedRel = uploaded.rel ? uploaded.rel.split("/").map(encodeURIComponent).join("/") : "";
      stored = {
        name: image.name || uploaded.name,
        type: image.type || uploaded.type,
        url: uploaded.url,
        thumbnailUrl: encodedRel ? `/image-thumbnails/${encodedRel}` : undefined,
      };
    }
    cache.set(key, stored);
    result.push(stored);
  }
  return result;
}

function normalizeStoredImageModel(value: string | null, availableModels: ImageModel[]): ImageModel {
  const normalized = String(value || "").trim();
  if (normalized && availableModels.includes(normalized)) {
    return normalized;
  }
  return availableModels.includes("gpt-image-2") ? "gpt-image-2" : availableModels[0] || "gpt-image-2";
}

function buildReferenceImageFromResult(image: StoredImage, fileName: string): StoredReferenceImage | null {
  if (!image.b64_json) {
    return null;
  }

  return {
    name: fileName,
    type: "image/png",
    dataUrl: `data:image/png;base64,${image.b64_json}`,
  };
}

async function fetchImageAsFile(url: string, fileName: string) {
  const blob = (await resolveCachedImage(url)).blob;
  if (!blob) throw new Error("读取结果图失败");
  return new File([blob], fileName, { type: blob.type || "image/png" });
}

function getTurnResultSources(turn: ImageTurn | null | undefined) {
  return turn?.images.flatMap((image) => (image.url ? [image.url] : [])) || [];
}

/** 把结果图 URL 还原成图片管理里的相对路径，用于按路径删除磁盘文件。 */
function _storageRelFromResultUrl(url: string | undefined) {
  const text = String(url || "").split("?")[0].split("#")[0];
  const marker = "/images/";
  const index = text.indexOf(marker);
  if (index >= 0) {
    return decodeURIComponent(text.slice(index + marker.length));
  }
  return "";
}

function getConversationResultSources(conversation: ImageConversation | null | undefined) {
  return conversation?.turns.flatMap(getTurnResultSources) || [];
}

async function buildReferenceImageFromStoredImage(image: StoredImage, fileName: string): Promise<StoredReferenceImage | null> {
  const publicBase = useSettingsStore.getState().config?.image_storage?.public_base_url?.replace(/\/+$/, "");
  if (image.url && (_storageRelFromResultUrl(image.url) || (publicBase && image.url.startsWith(publicBase + "/")))) {
    // 站内图保留原路径，使来源追溯及删除保护都能识别这次引用。
    return { name: fileName, type: "image/png", url: image.url, thumbnailUrl: image.thumbnailUrl };
  }
  const direct = buildReferenceImageFromResult(image, fileName);
  if (direct) return direct;
  if (!image.url) return null;
  const file = await fetchImageAsFile(image.url, fileName);
  return { name: file.name, type: file.type || "image/png", dataUrl: await readFileAsDataUrl(file) };
}

function taskDataToStoredImage(image: StoredImage, task: ImageTask): StoredImage {
  if (task.status === "success") {
    const first = task.data?.[0];
    if (!first?.b64_json && !first?.url) {
      return {
        ...image,
        taskId: task.id,
        status: "error",
        taskStatus: undefined,
        progress: undefined,
        error: "未返回图片数据",
        errorCode: "no_image_generated",
      };
    }
    return {
      ...image,
      taskId: task.id,
      status: "success",
      taskStatus: undefined,
      progress: undefined,
      b64_json: first.b64_json,
      url: first.url,
      thumbnailUrl: first.thumbnail_url ?? image.thumbnailUrl,
      revised_prompt: first.revised_prompt,
      error: undefined,
      errorCode: undefined,
      durationMs: task.duration_ms ?? image.durationMs,
    };
  }

  if (task.status === "error") {
    return {
      ...image,
      taskId: task.id,
      status: "error",
      taskStatus: undefined,
      progress: undefined,
      error: task.error || "生成失败",
      errorCode: task.error_code || (image.error === (task.error || "生成失败") ? image.errorCode : undefined),
      durationMs: task.duration_ms ?? image.durationMs,
    };
  }

  const newTaskStatus = task.status === "queued" ? "queued" : task.status === "running" ? "running" : image.taskStatus;
  const shouldSetStartTime = newTaskStatus === "running" && !image.startTime;
  const startTime = shouldSetStartTime ? Date.now() : image.startTime;
  // elapsedSecs 仅使用后端返回的值，确保计时从 image_stream_resolve_start 开始
  const elapsedSecs =
    newTaskStatus === "running" && typeof task.elapsed_secs === "number"
      ? task.elapsed_secs
      : undefined;

  return {
    ...image,
    taskId: task.id,
    status: "loading",
    taskStatus: newTaskStatus,
    progress: task.progress || image.progress,
    error: undefined,
    errorCode: undefined,
    startTime,
    elapsedSecs,
    elapsedUpdatedAt: elapsedSecs != null ? Date.now() : undefined,
  };
}

function sleep(ms: number) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function sleepWithVisibility(ms: number) {
  if (typeof document === "undefined") {
    return sleep(ms);
  }
  return new Promise<void>((resolve) => {
    const finish = () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      resolve();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        finish();
      }
    };
    const timer = window.setTimeout(finish, ms);
    document.addEventListener("visibilitychange", onVisibilityChange);
  });
}

function pickFallbackConversationId(conversations: ImageConversationSummary[]) {
  const activeConversation = conversations.find(
    (conversation) => conversation.stats.queued + conversation.stats.running > 0,
  );
  return activeConversation?.id ?? conversations[0]?.id ?? null;
}

function finalizeIdleQueuedTurn(turn: ImageTurn): ImageTurn {
  if (
    (turn.status !== "queued" && turn.status !== "generating") ||
    turn.images.some((image) => image.status === "loading")
  ) {
    return turn;
  }
  const derived = deriveTurnStatus(turn);
  if (derived.status === turn.status && derived.error === turn.error) {
    return turn;
  }
  return {
    ...turn,
    ...derived,
  };
}

function imageResultChanged(before: StoredImage, after: StoredImage) {
  return before.status !== after.status || before.taskId !== after.taskId ||
    before.url !== after.url || before.b64_json !== after.b64_json ||
    before.revised_prompt !== after.revised_prompt || before.durationMs !== after.durationMs ||
    before.error !== after.error || before.errorCode !== after.errorCode;
}

function imageProgressChanged(before: StoredImage, after: StoredImage) {
  return before.taskStatus !== after.taskStatus || before.progress !== after.progress ||
    before.startTime !== after.startTime || before.elapsedSecs !== after.elapsedSecs;
}

async function recoverConversationHistory(conversation: ImageConversation): Promise<ImageConversation> {
  const taskIds = new Set<string>();
  for (const turn of conversation.turns) {
    if (turn.resultsDeleted) continue;
    for (const image of turn.images) {
      if (!image.removed && image.taskId && (image.status === "loading" || image.status === "error")) {
        taskIds.add(image.taskId);
      }
    }
  }
  const taskMap = new Map<string, ImageTask>();
  if (taskIds.size > 0) {
    try {
      const { items } = await fetchImageTasks([...taskIds]);
      for (const task of items) taskMap.set(task.id, task);
    } catch {
      // 查询失败保留原任务状态，仍可修复缺少任务 ID 的中断记录。
    }
  }

  const changedTurns: ImageTurn[] = [];
  const turns = conversation.turns.map((turn) => {
    if (turn.resultsDeleted) return turn;
    let resultChanged = false;
    let progressChanged = false;
    const images = turn.images.map((image) => {
      if (image.removed || (image.status !== "loading" && image.status !== "error")) return image;
      if (!image.taskId) {
        if (image.status !== "loading") return image;
        resultChanged = true;
        return { ...image, status: "error" as const, error: "页面刷新或任务中断，未找到可恢复的任务 ID" };
      }
      const task = taskMap.get(image.taskId);
      if (!task) return image;
      const next = taskDataToStoredImage(image, task);
      if (imageResultChanged(image, next)) resultChanged = true;
      else if (imageProgressChanged(image, next)) progressChanged = true;
      else return image;
      return next;
    });
    if (!resultChanged && !progressChanged) {
      const finalized = finalizeIdleQueuedTurn(turn);
      if (finalized !== turn) changedTurns.push(finalized);
      return finalized;
    }
    const next = { ...turn, images, ...deriveTurnStatus({ ...turn, images }) };
    if (resultChanged) changedTurns.push(next);
    return next;
  });

  if (changedTurns.length === 0) {
    return turns.some((turn, i) => turn !== conversation.turns[i]) ? { ...conversation, turns } : conversation;
  }
  const updatedAt = new Date().toISOString();
  try {
    await patchImageConversationTurns(conversation.id, changedTurns, updatedAt, [], { allowCreateTurns: false });
    return { ...conversation, turns, updatedAt };
  } catch (error) {
    toast.error(error instanceof Error ? error.message : "保存恢复的生图记录失败");
    return { ...conversation, turns };
  }
}

const SIDEBAR_KEY = "chatgpt2api:image_sidebar_collapsed";
type ComposerDraft = {
  imagePrompt: string;
  imageCount: string;
  imageRatio: string;
  imageTier: string;
  imageWidth: string;
  imageHeight: string;
  imageQuality: string;
  imageModel: ImageModel;
  referenceImages: StoredReferenceImage[];
  maskImages: StoredReferenceImage[];
};
const drafts = new Map<string, ComposerDraft>();
let draftOwner = "";

function ImagePageContent({ isAdmin, owner }: { isAdmin: boolean; owner: string }) {
  const [collapsed, setCollapsed] = useState(false);
  const [conversationSortBy, setConversationSortBy] = useState<ImageConversationSortBy>(readConversationSortBy);
  const conversationSortByRef = useRef(conversationSortBy);
  const [editing, setEditing] = useState(false);
  const carryDraft = useRef(false);
  const restored = useRef(false);
  useLayoutEffect(() => {
    if (owner !== draftOwner) {
      drafts.clear();
      draftOwner = owner;
    }
    setCollapsed(readImagePreference(SIDEBAR_KEY) === "true");
  }, [owner]);
  const toggleSidebar = () => {
    setCollapsed(!collapsed);
    writeImagePreference(SIDEBAR_KEY, String(!collapsed));
  };
  const changeConversationSortBy = useCallback((next: ImageConversationSortBy) => {
    conversationSortByRef.current = next;
    setConversationSortBy(next);
    writeImagePreference(CONVERSATION_SORT_STORAGE_KEY, next);
  }, []);
  // 提交节流：连点发送时忽略重复触发，避免并发创建多个会话
  const submitLockRef = useRef(false);
  // 批量/生成类操作在点击瞬间加锁（ref 同步），React 状态还没重渲染也不会重复创建任务
  const actionLocksRef = useRef<Set<string>>(new Set());
  const submittingChunks = useRef(new Map<string, ReturnType<typeof submitImageTaskBatch>>());
  const [stoppingQueues, setStoppingQueues] = useState<Set<string>>(new Set());
  const [prioritizingQueues, setPrioritizingQueues] = useState<Set<string>>(new Set());
  const [prioritizedTaskIds, setPrioritizedTaskIds] = useState<Set<string>>(new Set());
  const batchExecutingRef = useRef(false);
  const conversationsRef = useRef<ImageConversationSummary[]>([]);
  const refreshRevision = useRef(0);
  const pausedQueues = useRef(new Set<string>());
  // 临时过期提示只用于显示。同轮其他图片完成时，PATCH 仍携带该槽位的服务端快照。
  const localExpirySnapshots = useRef(new WeakMap<StoredImage, StoredImage>());
  const lastAppliedTurnRef = useRef<string | null>(null);
  const hydratedConversationsRef = useRef<Map<string, ImageConversation>>(new Map());
  const hydratingConversationsRef = useRef<Map<string, Promise<ImageConversation | null>>>(new Map());
  const hydrateConversationRef = useRef<((id: string) => Promise<ImageConversation | null>) | null>(null);
  const loadCancelledRef = useRef(false);
  const resultsViewportRef = useRef<HTMLDivElement>(null);
  const lastConversationIdRef = useRef<string | null>(null);
  const shouldStickToBottomRef = useRef(true);
  const [keepFromTurnId, setKeepFromTurnId] = useState<string>();
  const scrollRafRef = useRef<number | null>(null);
  const scrollSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const scrollPositionsRef = useRef<Map<string, number>>(loadScrollPositions());
  const isRestoringScrollRef = useRef(false);
  const scrollRestoreGenerationRef = useRef(0);


  const [imagePrompt, setImagePrompt] = useState("");
  const [imageCount, setImageCount] = useState("3");
  const [imageRatio, setImageRatio] = useState("auto");
  const [imageTier, setImageTier] = useState("1k");
  const [imageWidth, setImageWidth] = useState("1024");
  const [imageHeight, setImageHeight] = useState("1024");
  const [imageQuality, setImageQuality] = useState("auto");
  const [imageModel, setImageModel] = useState<ImageModel>("gpt-image-2");
  const [imageModels, setImageModels] = useState<ImageModel[]>(FALLBACK_IMAGE_MODELS);
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [isFailureManagerOpen, setIsFailureManagerOpen] = useState(false);
  const [isPromptTaskOpen, setIsPromptTaskOpen] = useState(false);
  const [jumpRevision, setJumpRevision] = useState(0);
  const [referenceImages, setReferenceImages] = useState<StoredReferenceImage[]>([]);
  const [maskImages, setMaskImages] = useState<StoredReferenceImage[]>([]);
  const [conversations, setConversations] = useState<ImageConversationSummary[]>([]);
  const [selectedConversationId, setSelectedConversationId] = useState<string | null>(null);
  const selectedConversationIdRef = useRef<string | null>(null);
  const [activeConversation, setActiveConversation] = useState<ImageConversation | null>(null);
  const [isConversationLoading, setIsConversationLoading] = useState(false);
  const [pendingBatch, setPendingBatch] = useState<PendingBatch | null>(null);
  const [isExecutingBatch, setIsExecutingBatch] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isLoadingHistory, setIsLoadingHistory] = useState(true);
  const [lightboxImages, setLightboxImages] = useState<ImageLightboxItem[]>([]);
  const [lightboxGroup, setLightboxGroup] = useState<{ turnId: string; kind: ImageLightboxGroupKind } | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState(0);
  const [drawingDialog, setDrawingDialog] = useState<
    | { mode: "sketch" }
    | { mode: "annotate"; conversationId: string; image: StoredImage; source: string }
    | null
  >(null);
  const scrollToLatestBtnRef = useRef<HTMLButtonElement>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<
    | { type: "one"; id: string }
    | { type: "turn"; conversationId: string; turnId: string }
    | { type: "image"; conversationId: string; turnId: string; imageId: string }
    | null
  >(null);

  const parsedCount = useMemo(() => Number(clampImageCount(imageCount)), [imageCount]);
  const selectedConversation = activeConversation;

  // 收藏与标签状态：图片 url -> 是否已收藏 / 标签列表 / 存储相对路径
  const [favoriteUrls, setFavoriteUrls] = useState<Record<string, boolean>>({});
  const [imageTagsByUrl, setImageTagsByUrl] = useState<Record<string, string[]>>({});
  const [imageRelByUrl, setImageRelByUrl] = useState<Record<string, string>>({});
  const [allImageTags, setAllImageTags] = useState<string[]>([]);
  const imageTagsByUrlRef = useRef<Record<string, string[]>>({});
  const imageRelByUrlRef = useRef<Record<string, string>>({});
  imageTagsByUrlRef.current = imageTagsByUrl;
  imageRelByUrlRef.current = imageRelByUrl;
  const [filter, setFilter] = useState<ImageFilter>("all");
  useBottomRegionMode(drawingDialog || lightboxOpen ? "immersive" : editing ? "editing" : null);
  const focusComposer = useCallback(() => {
    if (window.innerWidth < 640) flushSync(() => setEditing(true));
    textareaRef.current?.focus();
  }, []);
  const uploadReference = useCallback(() => {
    if (window.matchMedia("(max-width: 639px)").matches) setEditing(true);
    fileInputRef.current?.click();
  }, []);

  // 切换时先恢复目标会话，避免将上一帧的输入写进目标草稿。
  const draftKey = isLoadingHistory ? null : selectedConversationId ?? "__draft__";
  const composerVersionRef = useRef(0);
  const cleared = useRef(false);
  const boundKey = useRef<string | null>(null);
  useLayoutEffect(() => {
    composerVersionRef.current += 1;
    if (!draftKey) return;
    const changed = boundKey.current !== draftKey;
    const first = boundKey.current === null;
    boundKey.current = draftKey;
    if (cleared.current) {
      cleared.current = false;
      return;
    }
    const saved = drafts.get(draftKey);
    const carry = carryDraft.current && draftKey === "__draft__" &&
      !(saved?.imagePrompt.trim() || saved?.referenceImages.length || saved?.maskImages.length);
    carryDraft.current = false;
    if (changed) restored.current = !!saved && !carry;
    if (!changed || carry) {
      drafts.set(draftKey, { imagePrompt, imageCount, imageRatio, imageTier, imageWidth, imageHeight, imageQuality, imageModel, referenceImages, maskImages });
      return;
    }
    if (saved) {
      setImagePrompt(saved.imagePrompt);
      setImageCount(saved.imageCount);
      setImageRatio(saved.imageRatio);
      setImageTier(saved.imageTier);
      setImageWidth(saved.imageWidth);
      setImageHeight(saved.imageHeight);
      setImageQuality(saved.imageQuality);
      setImageModel(saved.imageModel);
      setReferenceImages(saved.referenceImages);
      setMaskImages(saved.maskImages);
    } else if (!first) {
      setImagePrompt("");
      setReferenceImages([]);
      setMaskImages([]);
    }
  }, [draftKey, imagePrompt, imageCount, imageRatio, imageTier, imageWidth, imageHeight, imageQuality, imageModel, referenceImages, maskImages]);

  const sourceTarget = useRef<{ conversationId: string; turnId: string; imageKey: string } | null>(null);
  const filteredTurns = useMemo(
    () => selectedConversation ? filterTurns(selectedConversation, filter, favoriteUrls) : [],
    [selectedConversation, filter, favoriteUrls],
  );

  useEffect(() => {
    setFilter("all");
    setKeepFromTurnId(undefined);
  }, [selectedConversationId]);

  useEffect(() => {
    const conversation = activeConversation;
    if (!conversation || !isAdmin) {
      setFavoriteUrls({});
      setImageTagsByUrl({});
      setImageRelByUrl({});
      return;
    }
    setFavoriteUrls({});
    setImageTagsByUrl({});
    setImageRelByUrl({});
    const urls = Array.from(
      new Set(
        conversation.turns.flatMap((turn) =>
          turn.images.flatMap((image) => (image.status === "success" && image.url ? [image.url] : [])),
        ),
      ),
    );
    if (urls.length === 0) return;
    let cancelled = false;
    void lookupImageTags(urls)
      .then((data) => {
        if (cancelled) {
          return;
        }
        const nextFavorites: Record<string, boolean> = {};
        const nextTags: Record<string, string[]> = {};
        const nextRels: Record<string, string> = {};
        for (const item of data.items) {
          nextFavorites[item.url] = item.tags.includes(FAVORITE_TAG);
          nextTags[item.url] = item.tags;
          nextRels[item.url] = item.rel;
        }
        setFavoriteUrls((current) => ({ ...nextFavorites, ...current }));
        setImageTagsByUrl((current) => ({ ...nextTags, ...current }));
        setImageRelByUrl((current) => ({ ...nextRels, ...current }));
      })
      .catch(() => {
        // 标签读取失败不影响出图，星标保持未收藏状态
      });
    return () => {
      cancelled = true;
    };
  }, [activeConversation?.id, isAdmin]);

  const getLightboxImageTagKey = useCallback(
    (index: number): string | null => {
      const item = lightboxImages[index];
      if (!item) return null;
      const candidate = item.favoriteKey || item.src;
      if (!candidate || candidate.startsWith("data:") || candidate.startsWith("blob:")) {
        return null;
      }
      return candidate;
    },
    [lightboxImages],
  );

  const refreshAllImageTags = useCallback(async () => {
    if (!isAdmin) return;
    try {
      const data = await fetchImageTags();
      setAllImageTags(data.tags);
    } catch {
      // 忽略刷新失败，保留已有列表
    }
  }, [isAdmin]);

  // 打开大图或切换图片时，若该图尚未查询标签（如刚生成的新图或参考图），按需补查
  useEffect(() => {
    if (!lightboxOpen || !isAdmin) return;
    const url = getLightboxImageTagKey(lightboxIndex);
    if (!url || imageRelByUrlRef.current[url]) return;
    let cancelled = false;
    void lookupImageTags([url])
      .then((data) => {
        if (cancelled) return;
        const found = data.items.find((item) => item.url === url);
        if (!found) return;
        setImageRelByUrl((prev) => ({ ...prev, [url]: found.rel }));
        setImageTagsByUrl((prev) => (url in prev ? prev : { ...prev, [url]: found.tags }));
        setFavoriteUrls((prev) => (url in prev ? prev : { ...prev, [url]: found.tags.includes(FAVORITE_TAG) }));
      })
      .catch(() => {
        // 忽略单张补查失败
      });
    return () => {
      cancelled = true;
    };
  }, [lightboxOpen, lightboxIndex, isAdmin, getLightboxImageTagKey]);

  const handleToggleFavorite = useCallback(
    async (url: string) => {
      const current = favoriteUrls[url] ?? false;
      const next = !current;
      const previousTags = imageTagsByUrlRef.current[url];
      const optimisticTags = previousTags
        ? next
          ? Array.from(new Set([...previousTags, FAVORITE_TAG]))
          : previousTags.filter((tag) => tag !== FAVORITE_TAG)
        : undefined;
      setFavoriteUrls((prev) => ({ ...prev, [url]: next }));
      if (optimisticTags) {
        setImageTagsByUrl((prev) => ({ ...prev, [url]: optimisticTags }));
      }
      try {
        const result = await setImageFavorite(url, next);
        setFavoriteUrls((prev) => ({ ...prev, [url]: result.favorite }));
        setImageTagsByUrl((prev) => ({ ...prev, [url]: result.tags }));
        if (result.rel) {
          setImageRelByUrl((prev) => ({ ...prev, [url]: result.rel }));
        }
      } catch (error) {
        setFavoriteUrls((prev) => ({ ...prev, [url]: current }));
        if (previousTags) {
          setImageTagsByUrl((prev) => ({ ...prev, [url]: previousTags }));
        }
        toast.error(error instanceof Error ? error.message : "收藏失败");
      }
    },
    [favoriteUrls],
  );

  const handleSetLightboxTags = useCallback(
    async (index: number, nextTags: string[]) => {
      if (!isAdmin) return;
      const url = getLightboxImageTagKey(index);
      if (!url) return;
      let rel = imageRelByUrlRef.current[url];
      if (!rel) {
        try {
          const looked = await lookupImageTags([url]);
          const found = looked.items.find((item) => item.url === url);
          rel = found?.rel ?? "";
          if (rel) {
            setImageRelByUrl((prev) => ({ ...prev, [url]: rel }));
          }
        } catch {
          rel = "";
        }
      }
      if (!rel) {
        toast.error("未找到该图片的存储路径，暂时无法设置标签");
        return;
      }
      const previousTags = imageTagsByUrlRef.current[url] ?? [];
      const previousFavorite = favoriteUrls[url] ?? previousTags.includes(FAVORITE_TAG);
      setImageTagsByUrl((prev) => ({ ...prev, [url]: nextTags }));
      setFavoriteUrls((prev) => ({ ...prev, [url]: nextTags.includes(FAVORITE_TAG) }));
      try {
        const result = await setImageTags(rel, nextTags);
        setImageTagsByUrl((prev) => ({ ...prev, [url]: result.tags }));
        setFavoriteUrls((prev) => ({ ...prev, [url]: result.tags.includes(FAVORITE_TAG) }));
        setAllImageTags((prev) => Array.from(new Set([...prev, ...result.tags])));
        void refreshAllImageTags();
      } catch (error) {
        setImageTagsByUrl((prev) => ({ ...prev, [url]: previousTags }));
        setFavoriteUrls((prev) => ({ ...prev, [url]: previousFavorite }));
        toast.error(error instanceof Error ? error.message : "设置标签失败");
      }
    },
    [favoriteUrls, getLightboxImageTagKey, isAdmin, refreshAllImageTags],
  );
  const activeTaskCount = useMemo(
    () =>
      conversations.reduce(
        (sum, conversation) => sum + conversation.stats.queued + conversation.stats.running,
        0,
      ),
    [conversations],
  );
  useEffect(() => {
    window.dispatchEvent(new Event("image-active-tasks-changed"));
  }, [activeTaskCount]);
  const deleteConfirmTitle =
    deleteConfirm?.type === "turn"
      ? "删除本轮"
      : deleteConfirm?.type === "one"
        ? "删除对话"
        : "从会话删除图片？";
  const deleteConfirmDescription =
    deleteConfirm?.type === "turn"
      ? "「仅删除记录」会从会话里移除本轮的提示词、参考图和结果，但图片文件保留在图片管理里；「删除本轮和图片」会连磁盘上的图片一起删掉，无法恢复。"
      : deleteConfirm?.type === "one"
        ? "仅删除会话会保留已生成的图片（可在图片管理里找到）；删除会话和图片会一并移除这些图片文件。"
        : "此操作会从当前会话移除这张图片，不会删除图库中的文件。";
  const pendingBatchImageCount = pendingBatch ? pendingBatch.prompts.length * pendingBatch.count : 0;
  const pendingBatchOverLimit = pendingBatch
    ? pendingBatch.prompts.length > BATCH_SOFT_LIMIT_PROMPTS || pendingBatchImageCount > BATCH_SOFT_LIMIT_IMAGES
    : false;

  useEffect(() => {
    conversationsRef.current = conversations;
  }, [conversations]);

  const scrollResultsToLatest = useCallback((behavior: ScrollBehavior = "smooth") => {
    const element = resultsViewportRef.current;
    if (!element) {
      return;
    }

    shouldStickToBottomRef.current = true;
    const btn = scrollToLatestBtnRef.current;
    if (btn) btn.style.display = "none";

    if (behavior === "instant") {
      // 长会话轮次启用了 content-visibility: auto，先瞬移跳过中间轮次，再在底部轮次完成布局后对齐一次
      const convId = lastConversationIdRef.current;
      element.scrollTop = element.scrollHeight;
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const current = resultsViewportRef.current;
          if (!current || lastConversationIdRef.current !== convId) return;
          current.scrollTop = current.scrollHeight;
          shouldStickToBottomRef.current = true;
          const button = scrollToLatestBtnRef.current;
          if (button) button.style.display = "none";
        });
      });
      return;
    }

    element.scrollTo({
      top: element.scrollHeight,
      behavior,
    });
  }, []);

  const handleResultsScroll = useCallback(() => {
    if (scrollRafRef.current !== null) {
      return;
    }

    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const element = resultsViewportRef.current;
      if (!element) {
        return;
      }

      // 恢复滚动位置期间不处理滚动事件
      if (isRestoringScrollRef.current) {
        return;
      }

      // 保存当前会话的滚动位置（debounce 300ms 写入 sessionStorage）
      const convId = lastConversationIdRef.current;
      if (convId) {
        scrollPositionsRef.current.set(convId, element.scrollTop);
        if (scrollSaveTimerRef.current) clearTimeout(scrollSaveTimerRef.current);
        scrollSaveTimerRef.current = setTimeout(() => {
          scrollSaveTimerRef.current = null;
          saveScrollPositions(scrollPositionsRef.current);
        }, 300);
      }

      const isAwayFromLatest = getResultsDistanceFromBottom(element) > SCROLL_TO_LATEST_THRESHOLD;
      shouldStickToBottomRef.current = !isAwayFromLatest;
      // 直接操作 DOM 控制按钮显隐，避免 setState 触发全组件重渲染
      const btn = scrollToLatestBtnRef.current;
      if (btn) {
        if (isAwayFromLatest) {
          btn.style.display = "";
        } else {
          btn.style.display = "none";
        }
      }
    });
  }, []);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
      }
      if (scrollSaveTimerRef.current !== null) {
        clearTimeout(scrollSaveTimerRef.current);
        saveScrollPositions(scrollPositionsRef.current);
      }
    };
  }, []);

  const loadHistory = useCallback(async () => {
    try {
      const storedRatio = readImagePreference(IMAGE_RATIO_STORAGE_KEY);
      const storedTier = readImagePreference(IMAGE_TIER_STORAGE_KEY);
      const storedQuality = readImagePreference(IMAGE_QUALITY_STORAGE_KEY);
      const storedCount = readImagePreference(IMAGE_COUNT_STORAGE_KEY);
      const nextRatio = storedRatio || "1:1";
      const nextTier = storedTier || "1k";
      setImageRatio(nextRatio);
      setImageTier(nextTier);
      const restoredPreset = resolveSizePreset(nextRatio, nextTier);
      setImageWidth(restoredPreset?.width ?? "1024");
      setImageHeight(restoredPreset?.height ?? "1024");
      setImageQuality(storedQuality || "auto");
      setImageCount(storedCount ? clampImageCount(storedCount) : "1");

      const storedConversationId = readImagePreference(ACTIVE_CONVERSATION_STORAGE_KEY);
      const params = new URLSearchParams(window.location.search);
      const sourceId = params.get("conversation");
      const turnId = params.get("turn");
      const preloadId = (sourceId || storedConversationId || "").trim();
      if (preloadId) {
        // 与会话列表并行预加载目标会话，避免首屏多等一轮往返
        void hydrateConversationRef.current?.(preloadId).catch(() => null);
      }

      const revision = ++refreshRevision.current;
      const items = await listImageConversations();
      if (loadCancelledRef.current || revision !== refreshRevision.current) {
        return;
      }

      // 若并行预加载比列表更早返回并恢复了任务状态，先将最新摘要合入列表再排序和选中
      const mergedItems = sortImageConversations(
        items.map((item) => {
          const cached = hydratedConversationsRef.current.get(item.id);
          return cached ? summaryFromConversation(cached, item) : item;
        }),
        conversationSortByRef.current,
      );
      conversationsRef.current = mergedItems;
      setConversations(mergedItems);
      if (sourceId && turnId) {
        if (mergedItems.some((item) => item.id === sourceId)) {
          sourceTarget.current = {
            conversationId: sourceId,
            turnId,
            imageKey: `${params.get("kind")}:${params.get("image")}`,
          };
          setSelectedConversationId(sourceId);
          return;
        }
        toast.message("来源会话已删除或不可访问");
      }
      const nextSelectedConversationId = !storedConversationId && drafts.has("__draft__") ? null :
        (storedConversationId && mergedItems.some((conversation) => conversation.id === storedConversationId)
          ? storedConversationId
          : null) ?? pickFallbackConversationId(mergedItems);
      setSelectedConversationId(nextSelectedConversationId);
    } catch (error) {
      const message = error instanceof Error ? error.message : "读取会话记录失败";
      toast.error(message);
    } finally {
      if (!loadCancelledRef.current) {
        setIsLoadingHistory(false);
      }
    }
  }, [
    setImageRatio,
    setImageTier,
    setImageWidth,
    setImageHeight,
    setImageQuality,
    setImageCount,
    setConversations,
    setSelectedConversationId,
    setIsLoadingHistory,
  ]);

  // Handle bfcache (back/forward cache) — re-sync task status on page restore
  useEffect(() => {
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        void loadHistory();
      }
    };
    window.addEventListener("pageshow", handlePageShow);
    return () => window.removeEventListener("pageshow", handlePageShow);
  }, [loadHistory]);

  useEffect(() => {
    loadCancelledRef.current = false;
    void loadHistory();
    return () => {
      loadCancelledRef.current = true;
      // 组件卸载时保存当前滚动位置到 sessionStorage
      const element = resultsViewportRef.current;
      const convId = lastConversationIdRef.current;
      if (element && convId) {
        scrollPositionsRef.current.set(convId, element.scrollTop);
        saveScrollPositions(scrollPositionsRef.current);
      }
      activeConversationQueueIds.clear();
      if (pollAbortController) {
        pollAbortController.abort();
        pollAbortController = null;
      }
    };
  }, [loadHistory]);

  useEffect(() => {
    let cancelled = false;

    const loadImageModels = async () => {
      try {
        const catalog = await fetchImageModelCatalog();
        const available = Array.from(new Set(catalog.models));
        if (cancelled || available.length === 0) {
          return;
        }
        setImageModels(available);
        const storedModel = readImagePreference(IMAGE_MODEL_STORAGE_KEY);
        const configuredDefaultModel = String(catalog.default_image_model || "").trim();
        setImageModel((current) => {
          if (restored.current && available.includes(current)) return current;
          if (configuredDefaultModel && available.includes(configuredDefaultModel)) {
            return configuredDefaultModel;
          }
          if (available.includes(current)) {
            return current;
          }
          return normalizeStoredImageModel(storedModel, available);
        });
      } catch {
        if (!cancelled) {
          setImageModels(FALLBACK_IMAGE_MODELS);
        }
      }
    };

    void loadImageModels();
    return () => {
      cancelled = true;
    };
  }, []);


  // 切换会话时保存旧会话滚动位置，并隐藏容器防止闪烁
  useLayoutEffect(() => {
    if (!selectedConversation) {
      lastConversationIdRef.current = null;
      shouldStickToBottomRef.current = true;
      const btn = scrollToLatestBtnRef.current;
      if (btn) btn.style.display = "none";
      return;
    }

    const element = resultsViewportRef.current;
    if (!element) {
      return;
    }

    const didSwitchConversation = lastConversationIdRef.current !== selectedConversation.id;

    if (didSwitchConversation) {
      isRestoringScrollRef.current = false;
      element.style.visibility = "";
      // 递增 generation，使之前未完成的 rAF 回调失效
      scrollRestoreGenerationRef.current += 1;

      // 先保存旧会话的滚动位置（lastConversationIdRef 还是旧值）
      const oldConvId = lastConversationIdRef.current;
      if (oldConvId) {
        scrollPositionsRef.current.set(oldConvId, element.scrollTop);
        saveScrollPositions(scrollPositionsRef.current);
      }
      // 更新为新会话 ID
      lastConversationIdRef.current = selectedConversation.id;

      // 如果有保存的滚动位置，隐藏容器防止用户看到 scrollTop=0 的内容
      const savedScrollTop = scrollPositionsRef.current.get(selectedConversation.id);
      if (savedScrollTop != null && savedScrollTop > 0) {
        element.style.visibility = "hidden";
        isRestoringScrollRef.current = true;
      }
    }
  }, [selectedConversation?.id]);

  // 恢复滚动位置或跟随最新内容
  useEffect(() => {
    if (!selectedConversation) {
      return;
    }

    const element = resultsViewportRef.current;
    if (!element) {
      return;
    }

    const target = sourceTarget.current;
    if (target && target.conversationId === selectedConversation.id) {
      if (isConversationLoading) return;
      scrollPositionsRef.current.delete(selectedConversation.id);
      shouldStickToBottomRef.current = false;
      const frame = requestAnimationFrame(() => {
        const turn = Array.from(element.querySelectorAll<HTMLElement>("[data-turn-id]"))
          .find((node) => node.dataset.turnId === target.turnId);
        const image = target.imageKey
          ? Array.from(turn?.querySelectorAll<HTMLElement>("[data-image-key]") ?? [])
              .find((node) => node.dataset.imageKey === target.imageKey)
          : undefined;
        sourceTarget.current = null;
        element.style.visibility = "";
        isRestoringScrollRef.current = false;
        const highlightTarget = target.imageKey ? image : turn;
        if (!highlightTarget) {
          toast.message(target.imageKey ? "原图位置已变更或图片已删除" : "目标轮次已删除或已变更");
          turn?.scrollIntoView({ block: "center" });
          return;
        }
        highlightTarget.scrollIntoView({ block: "center" });
        highlightTarget.animate(
          [{ outline: "2px solid var(--focus-accent)", outlineOffset: "3px" }, { outline: "3px solid transparent", outlineOffset: "6px" }],
          { duration: matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 1500, easing: "ease-out" },
        );
      });
      return () => cancelAnimationFrame(frame);
    }
    const savedScrollTop = scrollPositionsRef.current.get(selectedConversation.id);

    // 只有进入会话时才恢复历史位置，生成和轮询更新不能回写旧的 scrollTop。
    if (isRestoringScrollRef.current && savedScrollTop != null && savedScrollTop > 0) {
      // 捕获当前 generation，用于检测是否已被新的切换取代
      const generation = scrollRestoreGenerationRef.current;
      // 容器已在 useLayoutEffect 中设为 visibility:hidden，用户看不到滚动过程
      requestAnimationFrame(() => {
        // 如果 generation 已变，说明用户又切换了，放弃本次恢复
        if (scrollRestoreGenerationRef.current !== generation) return;
        element.scrollTop = savedScrollTop;
        // 再等一帧确保 scrollTop 生效后再显示容器
        requestAnimationFrame(() => {
          // 再次检查 generation
          if (scrollRestoreGenerationRef.current !== generation) return;
          const isAwayFromLatest = getResultsDistanceFromBottom(element) > SCROLL_TO_LATEST_THRESHOLD;
          shouldStickToBottomRef.current = !isAwayFromLatest;
          const btn = scrollToLatestBtnRef.current;
          if (btn) btn.style.display = isAwayFromLatest ? "" : "none";
          // 显示容器 — 用户直接看到正确位置的内容
          element.style.visibility = "";
          isRestoringScrollRef.current = false;
        });
      });
      // 恢复后清除保存的位置，下次内容更新时走正常的 shouldFollowLatest 逻辑
      scrollPositionsRef.current.delete(selectedConversation.id);
      return;
    }

    // 无保存位置，按正常逻辑处理
    if (isRestoringScrollRef.current) return;
    if (shouldStickToBottomRef.current) {
      const frame = requestAnimationFrame(() => {
        if (shouldStickToBottomRef.current) scrollResultsToLatest("smooth");
      });
      return () => cancelAnimationFrame(frame);
    }

    const btn = scrollToLatestBtnRef.current;
    if (btn) btn.style.display = "";
  }, [selectedConversation?.id, selectedConversation?.updatedAt, selectedConversation?.turns.length, scrollResultsToLatest, isConversationLoading, jumpRevision]);

  useEffect(() => {
    // 等历史列表恢复选中项后再写入，避免首次渲染把上次会话清掉。
    if (isLoadingHistory || typeof window === "undefined") return;

    writeImagePreference(ACTIVE_CONVERSATION_STORAGE_KEY, selectedConversationId);
  }, [isLoadingHistory, selectedConversationId]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    writeImagePreference(IMAGE_RATIO_STORAGE_KEY, imageRatio);
    writeImagePreference(IMAGE_TIER_STORAGE_KEY, imageTier);
    writeImagePreference(IMAGE_QUALITY_STORAGE_KEY, imageQuality);
    writeImagePreference(IMAGE_MODEL_STORAGE_KEY, imageModel);
  }, [imageRatio, imageTier, imageQuality, imageModel]);

  useEffect(() => {
    if (typeof window !== "undefined" && parsedCount > 0) {
      writeImagePreference(IMAGE_COUNT_STORAGE_KEY, String(parsedCount));
    }
  }, [parsedCount]);

  useEffect(() => {
    if (selectedConversationId && !conversations.some((conversation) => conversation.id === selectedConversationId)) {
      const sorted = sortImageConversations(conversations, conversationSortByRef.current);
      setSelectedConversationId(pickFallbackConversationId(sorted));
    }
  }, [conversations, selectedConversationId]);

  const putHydratedConversation = useCallback((conversation: ImageConversation) => {
    const cache = hydratedConversationsRef.current;
    cache.delete(conversation.id);
    cache.set(conversation.id, conversation);
    if (cache.size <= MAX_HYDRATED_CONVERSATIONS) {
      return;
    }
    for (const key of cache.keys()) {
      if (cache.size <= MAX_HYDRATED_CONVERSATIONS) {
        break;
      }
      if (key === conversation.id || key === selectedConversationIdRef.current || activeConversationQueueIds.has(key)) {
        continue;
      }
      cache.delete(key);
    }
  }, []);

  const applyHydratedConversation = useCallback((conversation: ImageConversation) => {
    putHydratedConversation(conversation);
    if (selectedConversationIdRef.current === conversation.id) {
      setActiveConversation(conversation);
    }
    const prevSummary = conversationsRef.current.find((item) => item.id === conversation.id);
    const nextSummary = summaryFromConversation(conversation, prevSummary);
    if (
      prevSummary &&
      prevSummary.title === nextSummary.title &&
      prevSummary.model === nextSummary.model &&
      prevSummary.updatedAt === nextSummary.updatedAt &&
      prevSummary.turnCount === nextSummary.turnCount &&
      prevSummary.imageCount === nextSummary.imageCount &&
      prevSummary.failedCount === nextSummary.failedCount &&
      prevSummary.cover === nextSummary.cover &&
      prevSummary.coverUrl === nextSummary.coverUrl &&
      prevSummary.stats.queued === nextSummary.stats.queued &&
      prevSummary.stats.running === nextSummary.stats.running
    ) {
      return;
    }
    const nextConversations = sortImageConversations([
      nextSummary,
      ...conversationsRef.current.filter((item) => item.id !== conversation.id),
    ], conversationSortByRef.current);
    conversationsRef.current = nextConversations;
    setConversations(nextConversations);
  }, [putHydratedConversation]);

  const hydrateConversation = useCallback(
    async (id: string): Promise<ImageConversation | null> => {
      const cached = hydratedConversationsRef.current.get(id);
      if (cached) {
        putHydratedConversation(cached);
        return cached;
      }
      const inFlight = hydratingConversationsRef.current.get(id);
      if (inFlight) {
        return inFlight;
      }
      let task!: Promise<ImageConversation | null>;
      task = (async () => {
        const loaded = await getImageConversation(id);
        if (!loaded || hydratingConversationsRef.current.get(id) !== task) {
          return null;
        }
        // 恢复中断的轮次 / 同步任务状态（仅针对该会话）
        const recovered = await recoverConversationHistory(loaded);
        if (hydratingConversationsRef.current.get(id) !== task) {
          return null;
        }
        putHydratedConversation(recovered);
        if (selectedConversationIdRef.current === recovered.id) {
          setActiveConversation(recovered);
        }
        const prevSummary = conversationsRef.current.find((item) => item.id === recovered.id);
        if (prevSummary) {
          const nextConversations = sortImageConversations([
            summaryFromConversation(recovered, prevSummary),
            ...conversationsRef.current.filter((item) => item.id !== recovered.id),
          ], conversationSortByRef.current);
          conversationsRef.current = nextConversations;
          setConversations(nextConversations);
        }
        return recovered;
      })();
      hydratingConversationsRef.current.set(id, task);
      try {
        return await task;
      } finally {
        if (hydratingConversationsRef.current.get(id) === task) {
          hydratingConversationsRef.current.delete(id);
        }
      }
    },
    [putHydratedConversation],
  );
  hydrateConversationRef.current = hydrateConversation;

  const refreshSummaries = useCallback(async () => {
    const revision = ++refreshRevision.current;
    const before = new Map(conversationsRef.current.map((item) => [item.id, item]));
    const items = await listImageConversations();
    if (loadCancelledRef.current || revision !== refreshRevision.current) return;
    const latest = new Map(conversationsRef.current.map((item) => [item.id, item]));
    const merged: ImageConversationSummary[] = [];
    for (const item of items) {
      const current = latest.get(item.id);
      latest.delete(item.id);
      if (!current && before.has(item.id)) continue;
      const cached = hydratedConversationsRef.current.get(item.id);
      if (current && (current !== before.get(item.id) ||
          (cached && (activeConversationQueueIds.has(item.id) ||
            shouldAutoPollConversation(current, selectedConversationIdRef.current, cached))))) {
        merged.push(current);
      } else {
        // 摘要已推进，切回后台会话时必须重新读取正文。
        if (cached && item.id !== selectedConversationIdRef.current &&
            (current?.stats.queued || current?.stats.running || item.updatedAt !== current?.updatedAt)) {
          hydratedConversationsRef.current.delete(item.id);
        }
        merged.push(item);
      }
    }
    for (const item of latest.values()) {
      if (!before.has(item.id)) merged.push(item);
    }
    const sorted = sortImageConversations(merged, conversationSortByRef.current);
    conversationsRef.current = sorted;
    setConversations(sorted);
  }, []);

  const refreshAffectedConversations = useCallback(async (affectedIds: string[]) => {
    const resumeClients = new Set<string>();
    for (const id of affectedIds) {
      const cached = hydratedConversationsRef.current.get(id);
      const summary = conversationsRef.current.find((item) => item.id === id);
      if (cached && summary && shouldAutoPollConversation(summary, null, cached)) resumeClients.add(id);
      hydratedConversationsRef.current.delete(id);
      hydratingConversationsRef.current.delete(id);
      pausedQueues.current.delete(id);
    }
    window.dispatchEvent(new Event("image-active-tasks-changed"));
    try {
      await refreshSummaries();
    } finally {
      const id = selectedConversationIdRef.current;
      if (id && affectedIds.includes(id)) resumeClients.add(id);
      await Promise.all(Array.from(resumeClients, async (targetId) => {
        if (!conversationsRef.current.some((item) => item.id === targetId)) return;
        const loaded = await hydrateConversation(targetId);
        if (targetId !== id) return;
        if (loaded && selectedConversationIdRef.current === id) {
          // 同步追加的后台轮次时保留当前输入区参数。
          lastAppliedTurnRef.current = loaded.turns.at(-1)?.id ?? null;
        }
        if (!loaded && selectedConversationIdRef.current === id) {
          setActiveConversation(null);
          toast.error("读取最新会话失败，请刷新后重试");
        }
      }));
    }
  }, [hydrateConversation, refreshSummaries]);

  const handleSaveFailure = useCallback(async (id: string, error: unknown) => {
    const status = (error as ApiError)?.status;
    toast.error(status === 404 ? "会话已删除，正在刷新列表" :
      `保存生图历史失败：${error instanceof Error ? error.message : "未知错误"}，正在同步最新会话`);
    try {
      await refreshAffectedConversations([id]);
      if (status !== 404 && conversationsRef.current.some((item) => item.id === id)) {
        await hydrateConversation(id);
      }
    } catch {
      toast.error("会话同步失败，请刷新后重试");
    }
  }, [hydrateConversation, refreshAffectedConversations]);

  const persistConversationDelta = useCallback(
    async (prev: ImageConversation | null, next: ImageConversation) => {
      if (!prev) {
        await saveImageConversation(next, { createOnly: true });
        return;
      }
      if (prev.id !== next.id) throw new Error("会话 ID 不一致");
      const prevById = new Map(prev.turns.map((turn) => [turn.id, turn]));
      const nextIds = new Set(next.turns.map((turn) => turn.id));
      const changedTurns = next.turns.filter((turn) => prevById.get(turn.id) !== turn).map((turn) => {
        const snapshots = localExpirySnapshots.current;
        if (!turn.images.some((image) => snapshots.has(image))) return turn;
        const images = turn.images.map((image) => snapshots.get(image) ?? image);
        return { ...turn, images, ...deriveTurnStatus({ ...turn, images }) };
      });
      const deletedTurnIds = prev.turns.filter((turn) => !nextIds.has(turn.id)).map((turn) => turn.id);
      await patchImageConversationTurns(next.id, changedTurns, next.updatedAt, deletedTurnIds, {
        model: prev.model !== next.model ? next.model : undefined,
        allowCreateTurns: changedTurns.some((turn) => !prevById.has(turn.id)),
      });
    }, [],
  );

  const persistConversation = useCallback(async (conversation: ImageConversation, isNew = false): Promise<boolean> => {
    const id = conversation.id;
    const prev = hydratedConversationsRef.current.get(id) ?? null;
    try {
      if (!prev && !isNew) {
        throw new Error("会话正在重新加载");
      }
      // 保存完成前不发布待提交轮次，避免已有队列或自动轮询提前消费。
      await persistConversationDelta(prev, conversation);
      if (prev && hydratedConversationsRef.current.get(id) !== prev) {
        await refreshAffectedConversations([id]);
        if (selectedConversationIdRef.current !== id) await hydrateConversation(id);
      } else {
        applyHydratedConversation(conversation);
      }
      return true;
    } catch (error) {
      await handleSaveFailure(id, error);
      return false;
    }
  }, [applyHydratedConversation, handleSaveFailure, hydrateConversation, persistConversationDelta, refreshAffectedConversations]);

  const updateConversation = useCallback(
    async (
      conversationId: string,
      updater: (current: ImageConversation | null) => ImageConversation,
      options: { persist?: boolean } = {},
    ) => {
      const current = hydratedConversationsRef.current.get(conversationId) ?? (await hydrateConversation(conversationId));
      if (!current) return;
      const nextConversation = updater(current);
      if (nextConversation === current) return;
      if (options.persist === false) applyHydratedConversation(nextConversation);
      else await persistConversation(nextConversation);
    },
    [applyHydratedConversation, hydrateConversation, persistConversation],
  );

  useEffect(() => {
    selectedConversationIdRef.current = selectedConversationId;
    if (!selectedConversationId) {
      setActiveConversation(null);
      setIsConversationLoading(false);
      return;
    }
    const cached = hydratedConversationsRef.current.get(selectedConversationId);
    if (cached) {
      setActiveConversation(cached);
      setIsConversationLoading(false);
      return;
    }
    setActiveConversation(null);
    setIsConversationLoading(true);
    let cancelled = false;
    void hydrateConversation(selectedConversationId)
      .then((loaded) => {
        if (!cancelled && !loaded) {
          toast.error("读取会话失败，请稍后重试");
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsConversationLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedConversationId, hydrateConversation]);

  useEffect(() => {
    if (!selectedConversationId) return;
    // 优先跟随会话最近一轮用过的模型，其次才是会话级模型
    const conversation = hydratedConversationsRef.current.get(selectedConversationId);
    const latestTurnModel = conversation?.turns[conversation.turns.length - 1]?.model;
    const summary = conversationsRef.current.find((item) => item.id === selectedConversationId);
    const preferred = [latestTurnModel, summary?.model].find(
      (model): model is ImageModel => Boolean(model && imageModels.includes(model)),
    );
    if (preferred && !restored.current) {
      setImageModel(preferred);
    }
  }, [imageModels, selectedConversationId]);

  // 切换会话时，用该会话最近一轮的参数回填输入区；新会话保持当前默认值
  useEffect(() => {
    if (!selectedConversationId) {
      lastAppliedTurnRef.current = null;
      return;
    }
    const conversation = hydratedConversationsRef.current.get(selectedConversationId);
    const latestTurn = conversation?.turns[conversation.turns.length - 1];
    if (!latestTurn) {
      return;
    }
    if (lastAppliedTurnRef.current === latestTurn.id) {
      return;
    }
    lastAppliedTurnRef.current = latestTurn.id;
    if (restored.current) return;
    setImageCount(String(Math.max(1, latestTurn.count || 1)));
    setImageRatio(latestTurn.ratio || "1:1");
    setImageTier(latestTurn.tier || "1k");
    setImageQuality(latestTurn.quality || "auto");
    const sizeMatch = /^(\d+)x(\d+)$/.exec(String(latestTurn.size || ""));
    if (sizeMatch) {
      setImageWidth(sizeMatch[1]);
      setImageHeight(sizeMatch[2]);
    } else {
      // 老数据可能没存 size，按比例档位补齐，避免只改比例不改宽高
      const preset = resolveSizePreset(latestTurn.ratio || "1:1", latestTurn.tier || "1k");
      if (preset) {
        setImageWidth(preset.width);
        setImageHeight(preset.height);
      }
    }
    if (latestTurn.model && imageModels.includes(latestTurn.model)) {
      setImageModel(latestTurn.model);
    }
  }, [activeConversation, selectedConversationId, imageModels]);

  const handleConversationModelChange = useCallback(
    async (model: ImageModel) => {
      setImageModel(model);
      if (!selectedConversationId) return;
      await updateConversation(selectedConversationId, (current) => {
        if (!current) {
          throw new Error("图片对话不存在");
        }
        return { ...current, model, updatedAt: new Date().toISOString() };
      });
    },
    [selectedConversationId, updateConversation],
  );

  // 以提交前的位置判断是否跟随，避免追加轮次或清空参考图改变视口高度后误判。
  const prepareComposerScroll = (conversationId: string) => {
    const viewport = resultsViewportRef.current;
    const readingHistory = viewport && conversationId === lastConversationIdRef.current &&
      getResultsDistanceFromBottom(viewport) > SCROLL_TO_LATEST_THRESHOLD;
    shouldStickToBottomRef.current = !readingHistory;
    setKeepFromTurnId(readingHistory
      ? viewport.querySelector<HTMLElement>("[data-turn-id]")?.dataset.turnId
      : undefined);
  };

  const clearComposerInputs = useCallback((submitted = true) => {
    cleared.current = submitted;
    restored.current = false;
    setImagePrompt("");
    setReferenceImages([]);
    setMaskImages([]);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  }, []);

  const finishSubmission = (conversationId: string, { submittedDraftKey, submittedVersion, snapshot }: SubmittedDraft) => {
    // 上传期间原会话也可能已写入新草稿，只移除本次提交的快照。
    if (drafts.get(submittedDraftKey) === snapshot) drafts.delete(submittedDraftKey);
    if (boundKey.current !== submittedDraftKey || composerVersionRef.current !== submittedVersion) return;
    prepareComposerScroll(conversationId);
    setSelectedConversationId(conversationId);
    clearComposerInputs();
  };

  const handleCreateDraft = () => {
    shouldStickToBottomRef.current = true;
    const btn = scrollToLatestBtnRef.current;
    if (btn) btn.style.display = "none";
    carryDraft.current = !!selectedConversationId && Boolean(imagePrompt.trim() || referenceImages.length || maskImages.length);
    setSelectedConversationId(null);
    focusComposer();
  };

  const handleDeleteConversation = async (id: string, options: { withImages?: boolean } = {}) => {
    const removedConversation = hydratedConversationsRef.current.get(id) ?? null;
    // 先把会话从列表里摘掉，接口在后台跑；失败时把原文回填，避免主人干等
    const removedIndex = conversations.findIndex((item) => item.id === id);
    const removedSummary = removedIndex >= 0 ? conversations[removedIndex] : null;
    if (removedSummary && removedSummary.stats.queued + removedSummary.stats.running > 0) {
      toast.error("会话仍有排队或生成中的任务，请先停止排队或等待完成");
      return;
    }
    const nextConversations = sortImageConversations(
      conversations.filter((item) => item.id !== id),
      conversationSortByRef.current,
    );
    conversationsRef.current = nextConversations;
    setConversations(nextConversations);
    hydratedConversationsRef.current.delete(id);
    const previousSelectedId = selectedConversationId;
    if (selectedConversationId === id) {
      setSelectedConversationId(pickFallbackConversationId(nextConversations));
      clearComposerInputs(false);
    }

    try {
      // 图片归属是靠会话记录反查的，必须先删图片再删会话，否则会查不到
      if (options.withImages) {
        await deleteManagedImages({ conversation_id: id });
      }
      await deleteImageConversation(id);
      drafts.delete(id);
      await deleteCachedImageSources(getConversationResultSources(removedConversation));
    } catch (error) {
      const message = error instanceof Error ? error.message : "删除会话失败";
      toast.error(message);
      // 接口失败就把界面恢复成删除前的样子
      if (removedSummary) {
        const restored = [...conversationsRef.current];
        restored.splice(Math.min(removedIndex, restored.length), 0, removedSummary);
        const sorted = sortImageConversations(restored, conversationSortByRef.current);
        conversationsRef.current = sorted;
        setConversations(sorted);
      }
      if (previousSelectedId === id) {
        setSelectedConversationId(id);
        void hydrateConversation(id);
      }
      if (removedConversation) {
        hydratedConversationsRef.current.set(id, removedConversation);
      }
    }
  };

  // 删除整轮：提示词、参考图和结果一起处理，不再拆成"删提示词/删结果"两个入口
  const handleDeleteTurn = async (
    conversationId: string,
    turnId: string,
    options: { withImages?: boolean } = {},
  ) => {
    const conversation = hydratedConversationsRef.current.get(conversationId) ?? null;
    if (!conversation) {
      return;
    }
    const targetTurn = conversation.turns.find((turn) => turn.id === turnId);
    const removedSources = getTurnResultSources(targetTurn);

    // 连图片一起删：先删磁盘文件（此时会话还留着，后端才能反查到图片归属）
    if (options.withImages && removedSources.length > 0) {
      try {
        const result = await deleteManagedImages({ paths: removedSources.map(_storageRelFromResultUrl).filter(Boolean) });
        if (result.protected) toast.message(`已保留 ${result.protected} 张仍被引用的图片`);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "删除图片失败");
      }
    }

    const turns = conversation.turns.filter((turn) => turn.id !== turnId);
    if (turns.length === 0) {
      await handleDeleteConversation(conversationId, options);
      return;
    }

    const nextConversation = {
      ...conversation,
      updatedAt: new Date().toISOString(),
      turns,
    };
    if (!await persistConversation(nextConversation)) return;
    if (removedSources.length > 0) {
      await deleteCachedImageSources(removedSources);
    }
  };

  // 大图里删除单张结果：只把这张标成已删除，其余图片不受影响
  const handleDeleteLightboxImage = useCallback(
    async (conversationId: string, turnId: string, imageId: string) => {
      const conversation = hydratedConversationsRef.current.get(conversationId) ?? null;
      if (!conversation) {
        return;
      }
      const targetTurn = conversation.turns.find((turn) => turn.id === turnId);
      const targetImage = targetTurn?.images.find((image) => image.id === imageId);
      if (!targetTurn || !targetImage) {
        return;
      }

      const nextConversation = {
        ...conversation,
        updatedAt: new Date().toISOString(),
        turns: conversation.turns.map((turn) => {
          if (turn.id !== turnId) {
            return turn;
          }
          const images = turn.images.map((image) =>
            image.id === imageId
              ? { ...image, status: "error" as const, url: undefined, b64_json: undefined, removed: true, error: "图片已删除" }
              : image,
          );
          const derived = deriveTurnStatus({ ...turn, images });
          return { ...turn, ...derived, images };
        }),
      };

      if (!await persistConversation(nextConversation)) return;
      const source = targetImage.url;
      if (source) {
        await deleteCachedImageSources([source]);
      }
    },
    [persistConversation],
  );

  const pendingCards = useRef(new Set<string>());
  const handleCardChange = useCallback(async (id: string, changes: CardChanges) => {
    if (pendingCards.current.has(id)) return;
    pendingCards.current.add(id);
    try {
      const { pinned, cover, coverUrl } = await updateConversationCard(id, changes);
      const next = conversationsRef.current.map((item) => {
        if (item.id !== id) return item;
        return changes.cover === undefined ? { ...item, pinned } : { ...item, cover, coverUrl };
      });
      conversationsRef.current = sortImageConversations(next);
      setConversations(conversationsRef.current);
      if (changes.cover !== undefined) showImageAction(cover ? "已设为会话封面" : "已恢复默认封面");
      else showImageAction(pinned ? "会话已置顶" : "已取消置顶");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "更新会话卡片失败");
    } finally {
      pendingCards.current.delete(id);
    }
  }, []);

  const handleRenameConversation = async (id: string, title: string) => {
    const updatedAt = new Date().toISOString();
    const nextConversations = conversations.map((item) =>
      item.id === id ? { ...item, title, updatedAt } : item,
    );
    conversationsRef.current = sortImageConversations(nextConversations);
    setConversations(conversationsRef.current);
    const hydrated = hydratedConversationsRef.current.get(id);
    if (hydrated) {
      const nextHydrated = { ...hydrated, title, updatedAt };
      hydratedConversationsRef.current.set(id, nextHydrated);
      if (selectedConversationIdRef.current === id) {
        setActiveConversation(nextHydrated);
      }
    }
    try {
      await renameImageConversation(id, title);
    } catch (error) {
      const message = error instanceof Error ? error.message : "重命名失败";
      toast.error(message);
    }
  };

  const openDeleteConversationConfirm = (id: string) => {
    setIsHistoryOpen(false);
    setDeleteConfirm({ type: "one", id });
  };

  const openDeleteTurnConfirm = useCallback((conversationId: string, turnId: string) => {
    setDeleteConfirm({ type: "turn", conversationId, turnId });
  }, []);

  const openDeleteImageConfirm = useCallback((conversationId: string, turnId: string, imageId: string) => {
    setDeleteConfirm({ type: "image", conversationId, turnId, imageId });
  }, []);

  const handleConfirmDelete = async (mode: "default" | "withImages" = "default") => {
    const target = deleteConfirm;
    setDeleteConfirm(null);
    if (!target) {
      return;
    }
    if (target.type === "image") {
      await handleDeleteLightboxImage(target.conversationId, target.turnId, target.imageId);
      return;
    }
    if (target.type === "turn") {
      await handleDeleteTurn(target.conversationId, target.turnId, { withImages: mode === "withImages" });
      return;
    }
    await handleDeleteConversation(target.id, { withImages: mode === "withImages" });
  };

  const appendReferenceImages = useCallback(async (files: File[]) => {
    if (files.length === 0) {
      return;
    }

    const accepted = files.filter(isAcceptedReferenceImage);
    if (accepted.length === 0) {
      toast.error("不支持的图片格式，请使用 JPG / PNG / WebP / GIF");
      return;
    }
    if (accepted.length < files.length) {
      toast.error("部分图片格式不支持，已跳过（请使用 JPG / PNG / WebP / GIF）");
    }

    try {
      const previews = await Promise.all(
        accepted.map(async (file) => ({
          name: file.name,
          type: file.type || "image/png",
          dataUrl: await readFileAsDataUrl(file),
        })),
      );

      setReferenceImages((prev) => [...prev, ...previews]);
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "读取参考图失败";
      toast.error(message);
    }
  }, []);

  const handleReferenceImageChange = useCallback(
    async (files: File[]) => {
      if (files.length === 0) {
        return;
      }

      await appendReferenceImages(files);
    },
    [appendReferenceImages],
  );

  const handleRemoveReferenceImage = useCallback((index: number) => {
    if (referenceImages.length <= 1 && fileInputRef.current) {
      fileInputRef.current.value = "";
    }
    setReferenceImages((prev) => prev.filter((_, currentIndex) => currentIndex !== index));
    setMaskImages([]);
  }, [referenceImages.length]);

  const handleContinueEdit = useCallback(
    async (conversationId: string, image: StoredImage | StoredReferenceImage) => {
      try {
        const nextReference = "id" in image
          ? await buildReferenceImageFromStoredImage(
              image,
              `conversation-${conversationId}-${Date.now()}.png`,
            )
          : image;
        if (!nextReference) {
          return;
        }

        setSelectedConversationId(conversationId);
        setReferenceImages((prev) => [...prev, nextReference]);
        setMaskImages([]);
        focusComposer();
        showImageAction("已加入参考图");
      } catch (error) {
        const message = error instanceof Error ? error.message : "读取结果图失败";
        toast.error(message);
      }
    },
    [],
  );

  const handleAnnotateImage = useCallback(
    (conversationId: string, image: StoredImage, source: string) => {
      setDrawingDialog({ mode: "annotate", conversationId, image, source });
    },
    [],
  );

  const handleApplyDrawing = useCallback(
    async (file: File) => {
      if (!drawingDialog) return;
      const dataUrl = await readFileAsDataUrl(file);
      const storedDrawing: StoredReferenceImage = { name: file.name, type: file.type || "image/png", dataUrl };

      if (drawingDialog.mode === "sketch") {
        setReferenceImages((current) => [...current, storedDrawing]);
        focusComposer();
        toast.success("草图已加入参考图，请描述希望生成的完整画面");
        return;
      }

      const source = await buildReferenceImageFromStoredImage(
        drawingDialog.image,
        `annotated-source-${Date.now()}.png`,
      );
      if (!source) {
        throw new Error("无法读取要标注编辑的图片");
      }
      setSelectedConversationId(drawingDialog.conversationId);
      setReferenceImages([source]);
      setMaskImages([storedDrawing]);
      focusComposer();
      toast.success("标注区域已应用，请描述需要如何修改");
    },
    [drawingDialog],
  );

  const handleReuseTurnConfig = useCallback(async (conversationId: string, turnId: string) => {
    const conversation = hydratedConversationsRef.current.get(conversationId) ?? null;
    const turn = conversation?.turns.find((item) => item.id === turnId);
    if (!conversation || !turn || !turn.prompt.trim()) {
      return;
    }

    setSelectedConversationId(conversationId);
    setImagePrompt(turn.prompt);
    setImageCount(String(Math.max(1, turn.count || turn.images.length || 1)));
    setImageRatio(turn.ratio);
    setImageTier(turn.tier);
    const parsedSize = parseImageSize(turn.size);
    setImageWidth(parsedSize.width);
    setImageHeight(parsedSize.height);
    setImageQuality(turn.quality);
    setImageModel(turn.model);
    setReferenceImages(turn.referenceImages);
    setMaskImages(turn.maskImages);
    await updateConversation(conversationId, (current) => ({
      ...(current ?? conversation),
      model: turn.model,
      updatedAt: new Date().toISOString(),
    }));
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
    focusComposer();
    toast.success("已复用这条提示词配置");
  }, [updateConversation]);

  const openLightbox = useCallback((group: ImageLightboxGroup) => {
    if (group.images.length === 0) {
      return;
    }

    setLightboxGroup({ turnId: group.turnId, kind: group.kind });
    setLightboxImages(group.images);
    setLightboxIndex(Math.max(0, Math.min(group.index, group.images.length - 1)));
    setLightboxOpen(true);
  }, []);

  // 灯箱上下切换：只落在同一会话里有同类图片的轮次上，跳过被删除或空的轮次
  const lightboxGroupTurns = useMemo(() => {
    if (!lightboxGroup || !selectedConversation) {
      return [];
    }
    return filteredTurns.filter(
      (turn) => !turn.resultsDeleted && hasTurnLightboxImages(turn, lightboxGroup.kind),
    );
  }, [lightboxGroup, selectedConversation, filteredTurns]);

  const lightboxGroupPosition = lightboxGroup
    ? lightboxGroupTurns.findIndex((turn) => turn.id === lightboxGroup.turnId)
    : -1;

  const lightboxTurnLabel = useMemo(() => {
    if (!lightboxGroup || !selectedConversation) {
      return undefined;
    }
    const index = selectedConversation.turns.findIndex((turn) => turn.id === lightboxGroup.turnId);
    return index < 0 ? undefined : `第 ${index + 1} / ${selectedConversation.turns.length} 轮`;
  }, [lightboxGroup, selectedConversation]);

  const goToAdjacentLightboxTurn = useCallback((direction: -1 | 1) => {
    if (!lightboxGroup || lightboxGroupPosition < 0) {
      return;
    }
    const target = lightboxGroupTurns[lightboxGroupPosition + direction];
    if (!target) {
      return;
    }
    const images = buildTurnLightboxImages(target, lightboxGroup.kind);
    if (images.length === 0) {
      return;
    }
    setLightboxGroup({ turnId: target.id, kind: lightboxGroup.kind });
    setLightboxImages(images);
    setLightboxIndex((current) => Math.min(current, images.length - 1));
  }, [lightboxGroup, lightboxGroupPosition, lightboxGroupTurns]);

  const createLoadingImages = (turnId: string, count: number, batchId: string) =>
    Array.from({ length: count }, (_, index) => {
      const imageId = `${turnId}-${index}`;
      return {
        id: imageId,
        taskId: imageId,
        submissionSource: "client" as const,
        batchId,
        status: "loading" as const,
        taskStatus: "queued" as const,
      };
    });

  const canPoll = useCallback((id: string) => {
    const cached = hydratedConversationsRef.current.get(id);
    if (loadCancelledRef.current || !cached) return false;
    const summary = conversationsRef.current.find((item) => item.id === id);
    if (!summary) return false;
    // 暂停后台同步后，用户主动新增的客户端任务仍可接管队列。
    if (pausedQueues.current.has(id)) {
      if (!shouldAutoPollConversation(summary, null, cached)) return false;
      pausedQueues.current.delete(id);
    }
    return shouldAutoPollConversation(summary, selectedConversationIdRef.current, cached);
  }, []);

  const runConversationQueue = useCallback(
    async (conversationId: string) => {
      // 同一会话只跑一个驱动循环；循环内部会持续吸收新加入的轮次
      if (activeConversationQueueIds.has(conversationId) || !canPoll(conversationId)) {
        return;
      }

      const collectPendingTurns = (conversation: ImageConversation | null) =>
        (conversation?.turns ?? []).filter(
          (turn) =>
            !turn.resultsDeleted &&
            (turn.status === "queued" || turn.status === "generating") &&
            turn.images.some((image) => !image.removed && image.status === "loading"),
        );

      const snapshot = hydratedConversationsRef.current.get(conversationId) ?? null;
      if (!snapshot || collectPendingTurns(snapshot).length === 0) {
        return;
      }

      activeConversationQueueIds.add(conversationId);
      const applyTasks = async (tasks: ImageTask[]) => {
        const taskMap = new Map(tasks.map((task) => [task.id, task]));
        if (taskMap.size === 0) {
          return;
        }
        const current = hydratedConversationsRef.current.get(conversationId);
        if (!current) {
          return;
        }
        let conversationChanged = false;
        let needsPersist = false;
        const turns = current.turns.map((turn) => {
          let turnChanged = false;
          let clientChanged = false;
          const images = turn.images.map((image) => {
            // 停止操作可能比先发出的轮询更早返回，不能把已终止的图片改回排队。
            if (image.removed || image.status !== "loading") {
              return image;
            }
            const taskId = image.taskId || image.id;
            const task = taskMap.get(taskId);
            if (!task) {
              return image;
            }
            const nextImage = taskDataToStoredImage({ ...image, taskId }, task);
            const isDurableChange = imageResultChanged(image, nextImage);
            const isUiChange = isDurableChange || imageProgressChanged(image, nextImage);
            if (!isUiChange) {
              return image;
            }
            if (image.submissionSource !== "server") {
              clientChanged = true;
              if (isDurableChange) {
                needsPersist = true;
              }
            }
            turnChanged = true;
            return nextImage;
          });
          if (!turnChanged) {
            return turn;
          }
          conversationChanged = true;
          const derived = deriveTurnStatus({ ...turn, images });
          if (clientChanged && (derived.status !== turn.status || derived.error !== turn.error)) {
            needsPersist = true;
          }
          return {
            ...turn,
            ...derived,
            images,
          };
        });
        if (!conversationChanged) {
          return;
        }
        const nextConversation: ImageConversation = {
          ...current,
          updatedAt: needsPersist ? new Date().toISOString() : current.updatedAt,
          turns,
        };
        applyHydratedConversation(nextConversation);
        if (needsPersist) {
          try {
            await persistConversationDelta(current, nextConversation);
          } catch (error) {
            await handleSaveFailure(conversationId, error);
          }
        }
      };

      const markImagesFailed = async (taskIds: string[], message: string, errorCode?: string, localOnly = false) => {
        if (taskIds.length === 0 || !hydratedConversationsRef.current.has(conversationId)) {
          return;
        }
        await updateConversation(conversationId, (current) => {
          const conversation = current ?? snapshot;
          const turns = conversation.turns.map((turn) => {
            let turnChanged = false;
            const images = turn.images.map((image) => {
              if (image.status !== "loading" || !taskIds.includes(image.taskId || image.id)) {
                return image;
              }
              turnChanged = true;
              const failed = { ...image, status: "error" as const, taskStatus: undefined, error: message, errorCode };
              if (localOnly) localExpirySnapshots.current.set(failed, image);
              return failed;
            });
            if (!turnChanged) {
              return turn;
            }
            const derived = deriveTurnStatus({ ...turn, images });
            return { ...turn, ...derived, images };
          });
          return {
            ...conversation,
            updatedAt: new Date().toISOString(),
            turns,
          };
        }, { persist: !localOnly });
      };

      const submitPendingBatch = async (missingTaskIds?: string[]) => {
        // 每次都按最新会话重新计算待提交轮次，循环期间新加入的轮次会被一并提交
        const turns = collectPendingTurns(hydratedConversationsRef.current.get(conversationId) ?? null);
        const items: ImageBatchTaskItem[] = [];
        for (const turn of turns) {
          const images = turn.images.filter(
            (image) =>
              image.submissionSource !== "server" && !image.removed &&
              image.status === "loading" &&
              (!missingTaskIds || (image.taskId ? missingTaskIds.includes(image.taskId) : false)),
          );
          if (images.length === 0) {
            continue;
          }
          let referenceUrls: string[] = [];
          let maskUrls: string[] = [];
          if (turn.mode === "edit") {
            try {
              const [references, masks] = await Promise.all([
                uploadReferenceImages(turn.referenceImages),
                uploadReferenceImages(turn.maskImages),
              ]);
              referenceUrls = references.flatMap((image) => (image.url ? [image.url] : []));
              maskUrls = masks.flatMap((image) => (image.url ? [image.url] : []));
            } catch (error) {
              const message = error instanceof Error ? error.message : "参考图上传失败";
              await markImagesFailed(images.map((image) => image.taskId || image.id), message, "reference_error");
              toast.error(`参考图上传失败：${message}`);
              continue;
            }
          }
          for (const image of images) {
            items.push({
              client_task_id: image.taskId || image.id,
              mode: turn.mode,
              prompt: turn.prompt,
              model: turn.model,
              size: turn.size,
              quality: turn.quality,
              reference_urls: referenceUrls,
              mask_urls: maskUrls,
            });
          }
        }
        const batchSize = 200;
        for (let start = 0; start < items.length; start += batchSize) {
          const chunk = items.slice(start, start + batchSize);
          // 停止期间暂缓后续分片，仍需提交的任务由下一轮 missing_ids 补交。
          if (actionLocksRef.current.has("cancel:" + conversationId)) return;
          const latest = hydratedConversationsRef.current.get(conversationId);
          if (!latest || !canPoll(conversationId)) return;
          const stillLoading = new Set(
            latest.turns.flatMap((turn) =>
              turn.images.filter((image) => image.submissionSource !== "server" && image.status === "loading").map((image) => image.taskId || image.id),
            ),
          );
          const pendingChunk = chunk.filter((item) => stillLoading.has(item.client_task_id));
          if (pendingChunk.length === 0) {
            continue;
          }
          try {
            const request = submitImageTaskBatch(pendingChunk);
            submittingChunks.current.set(conversationId, request);
            await request;
            window.dispatchEvent(new Event("image-active-tasks-changed"));
          } catch (error) {
            const message = error instanceof Error ? error.message : "任务提交失败";
            await markImagesFailed(pendingChunk.map((item) => item.client_task_id), message);
            toast.error(`任务提交失败：${message}`);
          } finally {
            submittingChunks.current.delete(conversationId);
          }
        }
      };

      try {
        let consecutiveErrors = 0;
        let pollErrorNotified = false;
        await submitPendingBatch();

        while (canPoll(conversationId)) {
          // 每轮重新读取会话，循环期间新提交的轮次最迟在一个轮询周期内被接上
          const pendingTurns = collectPendingTurns(
            hydratedConversationsRef.current.get(conversationId) ?? null,
          );
          if (pendingTurns.length === 0) {
            break;
          }
          // 还在 loading 却没有 taskId，说明尚未提交，先补提交再轮询
          const hasUnsubmitted = pendingTurns.some((turn) =>
            turn.images.some((image) => image.submissionSource !== "server" && image.status === "loading" && !image.taskId),
          );
          if (hasUnsubmitted) {
            await submitPendingBatch();
          }
          // 补提交会给图片写上 taskId，必须重新取一次快照
          const pollTurns = hasUnsubmitted
            ? collectPendingTurns(hydratedConversationsRef.current.get(conversationId) ?? null)
            : pendingTurns;
          const loadingTaskIds = Array.from(
            new Set(
              pollTurns.flatMap((turn) =>
                turn.images.flatMap((image) =>
                  !image.removed && image.status === "loading" && image.taskId ? [image.taskId] : [],
                ),
              ),
            ),
          );
          if (loadingTaskIds.length === 0) {
            break;
          }

          const isHidden = typeof document !== "undefined" && document.visibilityState === "hidden";
          const waitMs = consecutiveErrors >= TASK_POLL_SLOW_RETRY_AFTER
            ? TASK_POLL_SLOW_RETRY_DELAY_MS
            : isHidden
              ? TASK_POLL_HIDDEN_INTERVAL_MS
              : TASK_POLL_INTERVAL_MS;
          await sleepWithVisibility(waitMs);
          if (!canPoll(conversationId)) break;
          try {
            const taskList = await fetchImageTasks(loadingTaskIds);
            if (!canPoll(conversationId)) break;
            consecutiveErrors = 0;
            pollErrorNotified = false;
            if (taskList.items.length > 0) {
              await applyTasks(taskList.items);
            }
            if (taskList.missing_ids.length > 0) {
              const missing = new Set(taskList.missing_ids);
              const expired = pollTurns.flatMap((turn) => turn.images.flatMap((image) =>
                image.submissionSource === "server" && image.taskId && missing.has(image.taskId) ? [image.taskId] : [],
              ));
              await markImagesFailed(expired, "任务记录已过期或丢失，未自动重试", undefined, true);
              if (expired.length < missing.size) await submitPendingBatch(taskList.missing_ids);
            }
          } catch (pollError) {
            consecutiveErrors += 1;
            if (consecutiveErrors >= TASK_POLL_GIVE_UP_AFTER) {
              throw pollError;
            }
            if (!pollErrorNotified) {
              pollErrorNotified = true;
              toast.error("图片状态同步失败，正在自动重试…");
            }
          }
        }

      } catch (error) {
        const current = hydratedConversationsRef.current.get(conversationId);
        if (!current || loadCancelledRef.current) return;
        const loading = collectPendingTurns(current).flatMap((turn) =>
          turn.images.filter((image) => !image.removed && image.status === "loading"),
        );
        const clientIds = loading.filter((image) => image.submissionSource !== "server")
          .map((image) => image.taskId || image.id);
        if (clientIds.length < loading.length) {
          pausedQueues.current.add(conversationId);
          toast.message("部分后台任务状态同步暂时中断，刷新后可继续同步");
        }
        if (clientIds.length) {
          const message = error instanceof Error ? error.message : "生成图片失败";
          await markImagesFailed(clientIds, message);
          toast.error(message);
        }
      } finally {
        activeConversationQueueIds.delete(conversationId);
        // 只接住退出期间刚加入本会话的任务，其他会话由列表变化驱动。
        const latest = hydratedConversationsRef.current.get(conversationId);
        if (latest && latest !== snapshot && canPoll(conversationId) && collectPendingTurns(latest).length) {
          void runConversationQueue(conversationId);
        }
      }
    },
    [applyHydratedConversation, canPoll, handleSaveFailure, persistConversationDelta, updateConversation],
  );

  const handleRegenerateTurn = useCallback(
    async (conversationId: string, turnId: string) => {
      const lockKey = `regenerate:${conversationId}:${turnId}`;
      if (actionLocksRef.current.has(lockKey)) {
        return;
      }
      actionLocksRef.current.add(lockKey);
      try {
        const conversation = hydratedConversationsRef.current.get(conversationId) ?? null;
        const sourceTurn = conversation?.turns.find((turn) => turn.id === turnId);
        if (!conversation || !sourceTurn || !sourceTurn.prompt.trim()) {
          return;
        }

        const now = new Date().toISOString();
        const nextTurnId = createId();
        const count = Math.max(1, sourceTurn.count || sourceTurn.images.length || 1);
        const nextTurn: ImageTurn = {
          id: nextTurnId,
          prompt: sourceTurn.prompt,
          model: sourceTurn.model,
          mode: sourceTurn.mode,
          referenceImages: sourceTurn.referenceImages,
          maskImages: sourceTurn.maskImages,
          count,
          size: sourceTurn.size,
          ratio: sourceTurn.ratio,
          tier: sourceTurn.tier,
          quality: sourceTurn.quality,
          images: createLoadingImages(nextTurnId, count, now),
          createdAt: now,
          status: "queued",
        };
        const nextConversation = {
          ...conversation,
          updatedAt: now,
          turns: [...conversation.turns, nextTurn],
        };

        setSelectedConversationId(conversationId);
        if (!await persistConversation(nextConversation)) return;
        void runConversationQueue(conversationId);
        toast.success("已加入重新生成队列");
      } finally {
        actionLocksRef.current.delete(lockKey);
      }
    },
    [persistConversation, runConversationQueue],
  );

  const handleBatchRegenerate = useCallback(
    async (conversationId: string, turnIds: string[]) => {
      const lockKey = `batch-regenerate:${conversationId}`;
      if (actionLocksRef.current.has(lockKey)) {
        return;
      }
      actionLocksRef.current.add(lockKey);
      try {
        const conversation = hydratedConversationsRef.current.get(conversationId) ?? null;
        if (!conversation) {
          return;
        }
        const selectedIds = new Set(turnIds);
        const sourceTurns = conversation.turns.filter(
          (turn) => selectedIds.has(turn.id) && Boolean(turn.prompt.trim()),
        );
        if (sourceTurns.length === 0) {
          return;
        }

        const now = new Date().toISOString();
        const nextTurns: ImageTurn[] = sourceTurns.map((sourceTurn) => {
          const nextTurnId = `${BATCH_REGENERATE_ID_PREFIX}${createId()}`;
          const count = Math.max(1, sourceTurn.count || sourceTurn.images.length || 1);
          return {
            id: nextTurnId,
            prompt: sourceTurn.prompt,
            model: sourceTurn.model,
            mode: sourceTurn.mode,
            referenceImages: sourceTurn.referenceImages,
            maskImages: sourceTurn.maskImages,
            count,
            size: sourceTurn.size,
            ratio: sourceTurn.ratio,
            tier: sourceTurn.tier,
            quality: sourceTurn.quality,
            images: createLoadingImages(nextTurnId, count, now),
            createdAt: now,
            status: "queued",
          };
        });

        const nextConversation = {
          ...conversation,
          updatedAt: now,
          turns: [...conversation.turns, ...nextTurns],
        };

        // 一次性写入全部新轮次，再触发一次队列，避免逐条保存 + 多次入队
        shouldStickToBottomRef.current = true;
        const btn = scrollToLatestBtnRef.current;
        if (btn) btn.style.display = "none";
        setSelectedConversationId(conversationId);
        if (!await persistConversation(nextConversation)) return;
        void runConversationQueue(conversationId);
        toast.success(`已加入 ${nextTurns.length} 个重新生成任务`);
      } finally {
        actionLocksRef.current.delete(lockKey);
      }
    },
    [persistConversation, runConversationQueue],
  );

  // 批量重生成收藏图：每个轮次按收藏张数补出新任务，原图保留
  const handleBatchRegenerateFavorites = useCallback(
    async (conversationId: string) => {
      const lockKey = `batch-favorites:${conversationId}`;
      if (actionLocksRef.current.has(lockKey)) {
        return;
      }
      actionLocksRef.current.add(lockKey);
      try {
        const conversation = hydratedConversationsRef.current.get(conversationId) ?? null;
        if (!conversation) {
          return;
        }

        const now = new Date().toISOString();
        const nextTurns: ImageTurn[] = conversation.turns.flatMap((sourceTurn) => {
          if (!sourceTurn.prompt.trim()) {
            return [];
          }
          const favoritedCount = sourceTurn.images.filter(
            (image) => image.status === "success" && favoriteUrls[image.url ?? ""],
          ).length;
          if (favoritedCount === 0) {
            return [];
          }
          const nextTurnId = `${BATCH_REGENERATE_ID_PREFIX}${createId()}`;
          return [{
            id: nextTurnId,
            prompt: sourceTurn.prompt,
            model: sourceTurn.model,
            mode: sourceTurn.mode,
            referenceImages: sourceTurn.referenceImages,
            maskImages: sourceTurn.maskImages,
            count: favoritedCount,
            size: sourceTurn.size,
            ratio: sourceTurn.ratio,
            tier: sourceTurn.tier,
            quality: sourceTurn.quality,
            images: createLoadingImages(nextTurnId, favoritedCount, now),
            createdAt: now,
            status: "queued" as const,
          }];
        });
        if (nextTurns.length === 0) {
          return;
        }

        const nextConversation = {
          ...conversation,
          updatedAt: now,
          turns: [...conversation.turns, ...nextTurns],
        };

        shouldStickToBottomRef.current = true;
        const btn = scrollToLatestBtnRef.current;
        if (btn) btn.style.display = "none";
        setSelectedConversationId(conversationId);
        if (!await persistConversation(nextConversation)) return;
        void runConversationQueue(conversationId);
        toast.success(`已加入 ${nextTurns.length} 个收藏图重新生成任务`);
      } finally {
        actionLocksRef.current.delete(lockKey);
      }
    },
    [favoriteUrls, persistConversation, runConversationQueue],
  );

  const handleRetryEdited = useCallback(
    async (conversationId: string, items: EditedRetry[]) => {
      const lockKey = "batch-errors:" + conversationId;
      if (!items.length || actionLocksRef.current.has(lockKey)) return false;
      actionLocksRef.current.add(lockKey);
      try {
        // 其他标签页可能已经重试成功。覆盖前重新读取会话，保留模式只追加，无需额外读取。
        const needsOverwrite = items.some((item) => item.overwrite);
        const server = needsOverwrite ? await getImageConversation(conversationId) : null;
        if (needsOverwrite && !server) {
          toast.error("无法核对当前会话，未覆盖任何提示词，请稍后重试");
          return false;
        }
        const conversation = hydratedConversationsRef.current.get(conversationId);
        if (!conversation) return false;
        const sources = new Map(conversation.turns.map((turn) => [turn.id, turn]));
        const saved = new Map(server?.turns.map((turn) => [turn.id, turn]));
        const now = new Date().toISOString();
        let total = 0;
        const replacements = new Map<string, ImageTurn>();
        const additions: ImageTurn[] = [];
        for (const item of items) {
          const ids = new Set(item.imageIds);
          const count = item.scope === "failed" ? ids.size : Math.max(1, Math.floor(item.count));
          const matchesSelection = (turn: ImageTurn | undefined): turn is ImageTurn => {
            if (!turn || turn.promptDeleted || turn.prompt !== item.original) return false;
            if (item.scope === "failed") {
              return (
                ids.size > 0 &&
                ids.size === item.count &&
                (!item.overwrite || turn.images.length === item.count) &&
                turn.images.filter((image) => ids.has(image.id) && retryReason(turn, image)).length === item.count
              );
            }
            if (item.overwrite || turn.resultsDeleted) return false;
            if (Math.max(1, turn.count || turn.images.length || 1) !== item.count) return false;
            if (item.scope === "success") {
              return turn.images.some((image) => image.status === "success" && !image.removed);
            }
            if (item.scope === "favorite") {
              return turn.images.some(
                (image) => image.status === "success" && !image.removed && Boolean(favoriteUrls[image.url ?? ""]),
              );
            }
            return turn.images.some(
              (image) => (image.status === "success" && !image.removed) || Boolean(retryReason(turn, image)),
            );
          };
          const source = sources.get(item.turnId);
          if (!count || !matchesSelection(source) || (item.overwrite && !matchesSelection(saved.get(item.turnId))) ||
              !item.prompt.trim() || item.prompt === item.original) {
            toast.error("提示词或任务状态已变化，请刷新会话后重新选择");
            return false;
          }

          // 覆盖保留轮次 ID 和位置，但生成全新的任务 ID，避免队列复用旧的失败结果。
          const batchId = BATCH_REGENERATE_ID_PREFIX + createId();
          const next: ImageTurn = {
            ...source,
            id: item.overwrite ? source.id : batchId,
            createdAt: item.overwrite ? source.createdAt : now,
            prompt: item.prompt,
            count,
            images: createLoadingImages(batchId, count, now),
            status: "queued",
            error: undefined,
          };
          if (item.overwrite) replacements.set(source.id, next);
          else additions.push(next);
          total += count;
        }

        // 同一个增量请求保存覆盖和追加的轮次，写入成功后再交给队列。
        await patchImageConversationTurns(conversationId, [...replacements.values(), ...additions], now);
        const latest = hydratedConversationsRef.current.get(conversationId);
        if (latest) {
          if (selectedConversationIdRef.current === conversationId) {
            setFilter("all");
            shouldStickToBottomRef.current = true;
          }
          applyHydratedConversation({
            ...latest, updatedAt: latest.updatedAt > now ? latest.updatedAt : now,
            turns: [...latest.turns.map((turn) => replacements.get(turn.id) ?? turn), ...additions],
          });
          void runConversationQueue(conversationId);
        }
        toast.success(
          replacements.size > 0
            ? `已提交 ${total} 张，覆盖 ${replacements.size} 轮，追加 ${additions.length} 轮`
            : `已提交 ${total} 张，追加 ${additions.length} 轮`,
        );
        return true;
      } catch (error) {
        await handleSaveFailure(conversationId, error);
        return false;
      } finally {
        actionLocksRef.current.delete(lockKey);
      }
    },
    [applyHydratedConversation, favoriteUrls, handleSaveFailure, runConversationQueue],
  );

  // 批量重跑失败图：只把 status=error 的单张结果换成 loading，成功的结果不动
  const handleBatchRegenerateErrors = useCallback(
    async (conversationId: string, imageIds?: ReadonlySet<string>) => {
      const lockKey = `batch-errors:${conversationId}`;
      if (actionLocksRef.current.has(lockKey)) {
        return;
      }
      actionLocksRef.current.add(lockKey);
      try {
        const conversation = hydratedConversationsRef.current.get(conversationId) ?? null;
        if (!conversation) {
          return;
        }
        const now = new Date().toISOString();
        const replacedUrls: string[] = [];
        let replacedCount = 0;
        const turns = conversation.turns.map((turn) => {
          if (!turn.prompt.trim()) {
            return turn;
          }
          let changed = false;
          const images = turn.images.map((image) => {
            // 已删除的图不参与批量重试，避免把主人主动删掉的图又生成回来
            if (!retryReason(turn, image) || (imageIds && !imageIds.has(image.id))) {
              return image;
            }
            changed = true;
            replacedCount += 1;
            if (image.url) {
              replacedUrls.push(image.url);
            }
            const nextImageId = `${turn.id}-${createId()}`;
            return {
              id: nextImageId, taskId: nextImageId, submissionSource: "client" as const,
              batchId: now, status: "loading" as const, taskStatus: "queued" as const,
            };
          });
          if (!changed) {
            return turn;
          }
          const derived = deriveTurnStatus({ ...turn, status: "queued", images });
          return { ...turn, ...derived, images };
        });
        if (replacedCount === 0) {
          toast.message("没有需要重新生成的失败图片");
          return;
        }
        shouldStickToBottomRef.current = true;
        const btn = scrollToLatestBtnRef.current;
        if (btn) btn.style.display = "none";
        if (!await persistConversation({ ...conversation, updatedAt: now, turns })) return;
        await deleteCachedImageSources(replacedUrls);
        void runConversationQueue(conversationId);
        toast.success(`已重新提交 ${replacedCount} 张失败图片`);
      } finally {
        actionLocksRef.current.delete(lockKey);
      }
    },
    [persistConversation, runConversationQueue],
  );

  // 按失败原因批量删除失败图：保留成功图和进行中任务，整轮无剩余有效图时一并移除该轮次
  const handleBatchDeleteErrors = useCallback(
    async (conversationId: string, imageIds: ReadonlySet<string>): Promise<boolean> => {
      const lockKey = `batch-errors:${conversationId}`;
      if (imageIds.size === 0 || actionLocksRef.current.has(lockKey)) {
        return false;
      }
      actionLocksRef.current.add(lockKey);
      try {
        const conversation = hydratedConversationsRef.current.get(conversationId) ?? null;
        if (!conversation) {
          return false;
        }
        let latestConversation = conversation;
        let deletion = deleteErrorsByImageIds(latestConversation.turns, imageIds);
        if (deletion.removedImages === 0) {
          toast.message("没有可删除的失败图片");
          return true;
        }
        if (deletion.deletedTurnIds.length > 0) {
          let server: ImageConversation | null = null;
          try {
            server = await getImageConversation(conversationId);
          } catch {
            server = null;
          }
          if (!server) {
            toast.error("无法核对当前会话，未删除任何记录，请稍后重试");
            return false;
          }
          latestConversation = hydratedConversationsRef.current.get(conversationId) ?? latestConversation;
          deletion = deleteErrorsByImageIds(latestConversation.turns, imageIds);
          if (deletion.removedImages === 0) {
            toast.message("没有可删除的失败图片");
            return true;
          }
          const serverTurnsById = new Map(server.turns.map((turn) => [turn.id, turn]));
          const hasUnexpectedLiveImages = deletion.deletedTurnIds.some((turnId) => {
            const serverTurn = serverTurnsById.get(turnId);
            if (!serverTurn || serverTurn.resultsDeleted) return false;
            return serverTurn.images.some(
              (image) => isLiveTurnImage(image) && !(retryReason(serverTurn, image) && imageIds.has(image.id)),
            );
          });
          if (hasUnexpectedLiveImages) {
            await refreshAffectedConversations([conversationId]);
            toast.error("部分失败图片状态已变化，已同步最新会话，请重新确认");
            return true;
          }
        }
        const now = new Date().toISOString();
        if (!await persistConversation({ ...latestConversation, updatedAt: now, turns: deletion.turns })) {
          return false;
        }
        toast.success(
          deletion.deletedTurnIds.length > 0
            ? `已删除 ${deletion.removedImages} 张失败图片（同步移除 ${deletion.deletedTurnIds.length} 个纯失败轮次）`
            : `已删除 ${deletion.removedImages} 张失败图片`,
        );
        return true;
      } finally {
        actionLocksRef.current.delete(lockKey);
      }
    },
    [persistConversation, refreshAffectedConversations],
  );

  const handleStopQueued = useCallback(
    async (conversationId: string) => {
      const lockKey = "cancel:" + conversationId;
      if (actionLocksRef.current.has(lockKey)) return;
      const conversation = hydratedConversationsRef.current.get(conversationId);
      if (!conversation) return;
      const ids = new Set<string>();
      const serverIds = new Set<string>();
      for (const turn of conversation.turns) {
        if (turn.resultsDeleted) continue;
        for (const image of turn.images) {
          if (!image.removed && image.status === "loading" && loadingState(turn, image) === "queued") {
            ids.add(image.taskId || image.id);
            if (image.submissionSource === "server") serverIds.add(image.taskId || image.id);
          }
        }
      }
      if (!ids.size) return;
      actionLocksRef.current.add(lockKey);
      setStoppingQueues((prev) => new Set(prev).add(conversationId));
      try {
        // 等本会话正在提交的分片登记完毕，避免把提交途中的任务误判成未提交。
        const submitting = submittingChunks.current.get(conversationId);
        if (submitting) await submitting.catch(() => undefined);
        const result = await cancelImageTasks([...ids]);
        window.dispatchEvent(new Event("image-active-tasks-changed"));
        const missingServer = result.missing_ids.some((id) => serverIds.has(id));
        const stopped = new Set([...result.cancelled_ids, ...result.missing_ids.filter((id) => !serverIds.has(id))]);
        if (missingServer) toast.message("部分后台任务未找到，停止结果以服务端状态为准");
        let count = 0;
        if (stopped.size && hydratedConversationsRef.current.has(conversationId)) {
          await updateConversation(conversationId, (current) => {
            const base = current ?? conversation;
            const turns = base.turns.map((turn) => {
              if (turn.resultsDeleted) return turn;
              let changed = false;
              const images = turn.images.map((image) => {
                const id = image.taskId || image.id;
                if (image.removed || image.status !== "loading" || image.taskStatus === "running" ||
                    !ids.has(id) || !stopped.has(id)) return image;
                changed = true;
                count++;
                return {
                  id: image.id, batchId: image.batchId, submissionSource: image.submissionSource, status: "error" as const,
                  taskId: image.submissionSource === "server" ? image.taskId : undefined,
                  error: "用户终止", errorCode: "cancelled",
                };
              });
              if (!changed) return turn;
              return { ...turn, ...deriveTurnStatus({ ...turn, images }), images };
            });
            return count ? { ...base, updatedAt: new Date().toISOString(), turns } : base;
          });
        }
        if (count || result.cancelled) {
          showImageAction(`已停止 ${Math.max(count, result.cancelled)} 个排队任务，生成中的任务不受影响`);
        } else if (!missingServer) {
          toast.message("没有仍在排队的任务，生成中的任务会继续完成");
        }
        if (missingServer) {
          await refreshAffectedConversations([conversationId]);
        }
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "停止排队失败");
      } finally {
        actionLocksRef.current.delete(lockKey);
        setStoppingQueues((prev) => {
          const next = new Set(prev);
          next.delete(conversationId);
          return next;
        });
      }
    },
    [refreshAffectedConversations, updateConversation],
  );

  const handlePrioritizeTasks = useCallback(
    async (conversationId: string, taskIds: string[]) => {
      const uniqueIds = Array.from(new Set(taskIds.filter(Boolean)));
      if (!uniqueIds.length) return;
      const lockKey = "prioritize:" + conversationId;
      if (actionLocksRef.current.has(lockKey)) return;
      actionLocksRef.current.add(lockKey);
      setPrioritizingQueues((prev) => new Set(prev).add(conversationId));
      try {
        const submitting = submittingChunks.current.get(conversationId);
        if (submitting) await submitting.catch(() => undefined);
        const result = await prioritizeImageTasks(uniqueIds);
        if (result.prioritized_ids.length > 0) {
          setPrioritizedTaskIds((prev) => {
            const next = new Set(prev);
            for (const id of result.prioritized_ids) next.add(id);
            return next;
          });
          showImageAction(
            result.prioritized_ids.length > 1
              ? `已将 ${result.prioritized_ids.length} 张排队图插队到最前面，下次空闲优先执行`
              : "已插队到最前面，下次空闲优先执行",
          );
        } else {
          toast.message("所选任务已开始生成或已完成，无需插队");
        }
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "插队失败");
      } finally {
        actionLocksRef.current.delete(lockKey);
        setPrioritizingQueues((prev) => {
          const next = new Set(prev);
          next.delete(conversationId);
          return next;
        });
      }
    },
    [],
  );

  const handlePrioritizeConversationQueued = useCallback(
    async (conversationId: string) => {
      const conversation = hydratedConversationsRef.current.get(conversationId);
      if (!conversation) return;
      const ids: string[] = [];
      for (const turn of conversation.turns) {
        if (turn.resultsDeleted) continue;
        for (const image of turn.images) {
          if (!image.removed && image.status === "loading" && loadingState(turn, image) === "queued") {
            ids.push(image.taskId || image.id);
          }
        }
      }
      if (!ids.length) {
        toast.message("当前会话没有排队中的任务");
        return;
      }
      await handlePrioritizeTasks(conversationId, ids);
    },
    [handlePrioritizeTasks],
  );

  const handleRetryImage = useCallback(
    async (conversationId: string, turnId: string, imageId: string) => {
      const lockKey = `retry-image:${conversationId}:${turnId}:${imageId}`;
      if (actionLocksRef.current.has(lockKey)) {
        return;
      }
      actionLocksRef.current.add(lockKey);
      try {
        const conversation = hydratedConversationsRef.current.get(conversationId) ?? null;
        if (!conversation) {
          return;
        }
        const replacedImage = conversation.turns
          .find((turn) => turn.id === turnId)
          ?.images.find((image) => image.id === imageId);

        const now = new Date().toISOString();
        const retryImageId = `${turnId}-${createId()}`;
        const nextConversation = {
          ...conversation,
          updatedAt: now,
          turns: conversation.turns.map((turn) => {
            if (turn.id !== turnId) {
              return turn;
            }
            if (!turn.prompt.trim()) {
              return turn;
            }

            const images = turn.images.map((image) =>
              image.id === imageId
                ? {
                    id: retryImageId,
                    taskId: retryImageId,
                    submissionSource: "client" as const,
                    taskStatus: "queued" as const,
                    batchId: now,
                    status: "loading" as const,
                  }
                : image,
            );
            const derived = deriveTurnStatus({ ...turn, status: "queued", images });
            return {
              ...turn,
              ...derived,
              images,
            };
          }),
        };

        setSelectedConversationId(conversationId);
        if (!await persistConversation(nextConversation)) return;
        await deleteCachedImageSources([replacedImage?.url]);
        void runConversationQueue(conversationId);
      } finally {
        actionLocksRef.current.delete(lockKey);
      }
    },
    [persistConversation, runConversationQueue],
  );

  const handleDismissErrors = useCallback(
    async (conversationId: string, turnId: string) => {
      await updateConversation(conversationId, (current) => {
        const conversation = current ?? hydratedConversationsRef.current.get(conversationId) ?? null;
        if (!conversation) return current!;
        return {
          ...conversation,
          updatedAt: new Date().toISOString(),
          turns: conversation.turns.map((turn) => {
            if (turn.id !== turnId) return turn;
            const successImages = turn.images.filter((image) => image.status !== "error");
            const derived = deriveTurnStatus({ ...turn, images: successImages });
            return {
              ...turn,
              ...derived,
              count: successImages.length,
              images: successImages,
            };
          }),
        };
      });
    },
    [updateConversation],
  );

  useEffect(() => {
    // 选中会话的正文由选中效果加载，后台只接管已有本地待提交图片的缓存。
    for (const summary of conversations) {
      if (canPoll(summary.id)) void runConversationQueue(summary.id);
    }
  }, [activeConversation, conversations, selectedConversationId, canPoll, runConversationQueue]);

  const hasBackgroundTasks = conversations.some((summary) =>
    summary.stats.queued + summary.stats.running > 0 &&
    !shouldAutoPollConversation(summary, selectedConversationId, hydratedConversationsRef.current.get(summary.id)),
  );
  useEffect(() => {
    if (!hasBackgroundTasks) return;
    let disposed = false;
    let pending = false;
    let timer: number;
    const schedule = () => {
      window.clearTimeout(timer);
      if (!disposed && !pending) timer = window.setTimeout(tick, document.hidden ? 20000 : 8000);
    };
    const tick = async () => {
      pending = true;
      try {
        await refreshSummaries();
      } catch {
        // 保留上次摘要，等待下一次低频同步。
      } finally {
        pending = false;
        schedule();
      }
    };
    schedule();
    document.addEventListener("visibilitychange", schedule);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [hasBackgroundTasks, refreshSummaries]);

  const executeBatch = async (batch: PendingBatch) => {
    if (batchExecutingRef.current) {
      return;
    }
    batchExecutingRef.current = true;
    setIsExecutingBatch(true);
    try {
      const now = new Date().toISOString();
      let resolvedReferences = batch.referenceImages;
      let resolvedMasks = batch.maskImages;
      if (batch.mode === "edit") {
        try {
          resolvedReferences = await uploadReferenceImages(batch.referenceImages);
          resolvedMasks = await uploadReferenceImages(batch.maskImages);
        } catch (error) {
          const message = error instanceof Error ? error.message : "参考图上传失败";
          toast.error(`参考图上传失败：${message}`);
          return;
        }
      }
      const draftTurns: ImageTurn[] = batch.prompts.map((prompt) => {
        const turnId = createId();
        return {
          id: turnId,
          prompt,
          model: batch.model,
          mode: batch.mode,
          referenceImages: resolvedReferences,
          maskImages: resolvedMasks,
          count: batch.count,
          size: batch.size,
          ratio: batch.ratio,
          tier: batch.tier,
          quality: batch.quality,
          images: createLoadingImages(turnId, batch.count, now),
          createdAt: now,
          status: "queued",
        };
      });
      const targetConversation = hydratedConversationsRef.current.get(batch.conversationId);
      if (batch.targetConversation && !targetConversation) {
        toast.error("会话已变更，请重新选择后提交");
        return;
      }
      const baseConversation: ImageConversation = targetConversation
        ? {
            ...targetConversation,
            model: targetConversation.model || batch.model,
            updatedAt: now,
            turns: [...targetConversation.turns, ...draftTurns],
          }
        : {
            id: batch.conversationId,
            title: buildConversationTitle(batch.prompts[0] ?? ""),
            model: batch.model,
            createdAt: now,
            updatedAt: now,
            turns: draftTurns,
          };

      if (!await persistConversation(baseConversation, !targetConversation)) return;
      finishSubmission(batch.conversationId, batch);
      setPendingBatch(null);
      void runConversationQueue(batch.conversationId);
      toast.success(`已拆分为 ${batch.prompts.length} 个任务，共 ${batch.prompts.length * batch.count} 张图`);
    } finally {
      batchExecutingRef.current = false;
      setIsExecutingBatch(false);
    }
  };

  const handleSubmit = async (): Promise<boolean> => {
    if (submitLockRef.current) {
      return false;
    }
    const prompt = imagePrompt.trim();
    if (!prompt) {
      toast.error("请输入提示词");
      return false;
    }

    const prompts = splitBatchPrompts(prompt);
    if (prompts.length === 0) {
      toast.error("请输入提示词");
      return false;
    }

    submitLockRef.current = true;
    setIsSubmitting(true);
    try {
      const submittedDraftKey = selectedConversationId ?? "__draft__";
      const submission: SubmittedDraft = {
        submittedDraftKey,
        submittedVersion: composerVersionRef.current,
        snapshot: drafts.get(submittedDraftKey),
      };
      const effectiveImageMode: ImageConversationMode = referenceImages.length > 0 ? "edit" : "generate";

      let targetConversation = selectedConversationId
        ? hydratedConversationsRef.current.get(selectedConversationId) ?? null
        : null;
      if (selectedConversationId && !targetConversation) {
        targetConversation = await hydrateConversation(selectedConversationId);
      }
      if (selectedConversationId && !targetConversation) {
        toast.error("当前会话读取失败，请重试后再发送");
        return false;
      }

      const imageSize = `${imageWidth || 1024}x${imageHeight || 1024}`;
      if (prompts.length > 1) {
        setPendingBatch({
          ...submission,
          prompts,
          count: parsedCount,
          model: targetConversation?.model || imageModel,
          mode: effectiveImageMode,
          size: imageSize,
          ratio: imageRatio,
          tier: imageTier,
          quality: imageQuality,
          referenceImages: effectiveImageMode === "edit" ? referenceImages : [],
          maskImages: effectiveImageMode === "edit" ? maskImages : [],
          conversationId: targetConversation?.id ?? createId(),
          targetConversation,
        });
        return true;
      }

      let resolvedReferences: StoredReferenceImage[] = [];
      let resolvedMasks: StoredReferenceImage[] = [];
      if (effectiveImageMode === "edit") {
        try {
          resolvedReferences = await uploadReferenceImages(referenceImages);
          resolvedMasks = await uploadReferenceImages(maskImages);
        } catch (error) {
          const message = error instanceof Error ? error.message : "参考图上传失败";
          toast.error(`参考图上传失败：${message}`);
          return false;
        }
      }

      if (targetConversation) {
        targetConversation = hydratedConversationsRef.current.get(targetConversation.id) ?? null;
        if (!targetConversation) {
          toast.error("会话已变更，请重新选择后提交");
          return false;
        }
      }
      const now = new Date().toISOString();
      const conversationId = targetConversation?.id ?? createId();
      const turnId = createId();
      const singlePrompt = prompts[0] ?? prompt;
      const draftTurn: ImageTurn = {
        id: turnId,
        prompt: singlePrompt,
        model: targetConversation?.model || imageModel,
        mode: effectiveImageMode,
        referenceImages: resolvedReferences,
        maskImages: resolvedMasks,
        count: parsedCount,
        size: imageSize,
        ratio: imageRatio,
        tier: imageTier,
        quality: imageQuality,
        images: createLoadingImages(turnId, parsedCount, now),
        createdAt: now,
        status: "queued",
      };

      const baseConversation: ImageConversation = targetConversation
        ? {
            ...targetConversation,
            model: targetConversation.model || imageModel,
            updatedAt: now,
            turns: [...targetConversation.turns, draftTurn],
          }
        : {
            id: conversationId,
            title: buildConversationTitle(singlePrompt),
            model: imageModel,
            createdAt: now,
            updatedAt: now,
            turns: [draftTurn],
        };

      if (!await persistConversation(baseConversation, !targetConversation)) return false;
      finishSubmission(conversationId, submission);
      void runConversationQueue(conversationId);

      const targetStats = getImageConversationStats(baseConversation);
      if (targetStats.running > 0 || targetStats.queued > 1) {
        toast.success("已加入当前对话队列");
      } else if (!targetConversation) {
        toast.success("已创建新对话并开始处理");
      } else {
        toast.success("已发送到当前对话");
      }
      return true;
    } finally {
      submitLockRef.current = false;
      setIsSubmitting(false);
    }
  };

  const jumpToConversation = (conversationId: string, turnId: string) => {
    sourceTarget.current = { conversationId, turnId, imageKey: "" };
    setFilter("all");
    setKeepFromTurnId(turnId);
    if (selectedConversationId === conversationId) setJumpRevision((v) => v + 1);
    else setSelectedConversationId(conversationId);
  };

  const title = selectedConversation?.title || conversations.find((item) => item.id === selectedConversationId)?.title || "新对话";
  const [mobileTools, setMobileTools] = useState<HTMLDivElement | null>(null);
  const header = useWorkspaceHeaderSlot(
    <>
      <button className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-full text-sm font-semibold" title={title}
        aria-label={`打开会话列表，当前会话为${title}`} onClick={() => setIsHistoryOpen(true)}>
        <PanelLeftOpen className="size-4 shrink-0" />
        <span className="truncate">{title}</span>
      </button>
      <div ref={setMobileTools} className="shrink-0 empty:hidden" />
    </>
  );
  return (
    <>
      {header}
      <section className="flex h-full min-h-0 min-w-0 overflow-hidden">
        {!collapsed && <div className="hidden h-full min-h-0 w-[272px] shrink-0 flex-col border-r border-border bg-chrome/65 px-3 backdrop-blur-md md:flex">
          <div className="flex h-16 shrink-0 items-center justify-between pl-2 text-base font-semibold">
            会话
            <button className="grid size-8 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-surface-sunken hover:text-foreground" title="收起会话栏" onClick={toggleSidebar}><PanelLeftClose className="size-4" /></button>
          </div>
          <ImageSidebar
            conversations={conversations}
            isLoadingHistory={isLoadingHistory}
            selectedConversationId={selectedConversationId}
            sortBy={conversationSortBy}
            onSortByChange={changeConversationSortBy}
            onCreateDraft={handleCreateDraft}
            onOpenPromptTasks={isAdmin ? () => setIsPromptTaskOpen(true) : undefined}
            onOpenFailureManager={() => setIsFailureManagerOpen(true)}
            onSelectConversation={setSelectedConversationId}
            onDeleteConversation={openDeleteConversationConfirm}
            onCardChange={handleCardChange}
            onRenameConversation={handleRenameConversation}
            formatConversationTime={formatConversationTime}
          />
        </div>}

        <Dialog open={isHistoryOpen} onOpenChange={setIsHistoryOpen}>
          <DialogContent className="flex h-[min(82dvh,760px)] max-w-md flex-col gap-2 overflow-hidden bg-chrome p-3">
            <DialogHeader className="p-2"><DialogTitle>历史会话</DialogTitle></DialogHeader>
            <div className="min-h-0 flex-1">
              <ImageSidebar
                conversations={conversations}
                isLoadingHistory={isLoadingHistory}
                selectedConversationId={selectedConversationId}
                sortBy={conversationSortBy}
                onSortByChange={changeConversationSortBy}
                onCreateDraft={() => {
                  handleCreateDraft();
                  setIsHistoryOpen(false);
                }}
                onOpenPromptTasks={isAdmin ? () => {
                  setIsHistoryOpen(false);
                  setIsPromptTaskOpen(true);
                } : undefined}
                onOpenFailureManager={() => {
                  setIsHistoryOpen(false);
                  setIsFailureManagerOpen(true);
                }}
                onSelectConversation={(id) => {
                  setSelectedConversationId(id);
                  setIsHistoryOpen(false);
                }}
                onDeleteConversation={openDeleteConversationConfirm}
                onCardChange={handleCardChange}
                onRenameConversation={handleRenameConversation}
                formatConversationTime={formatConversationTime}
              />
            </div>
          </DialogContent>
        </Dialog>

        {isAdmin && (
          <PromptTaskDialog
            open={isPromptTaskOpen}
            onOpenChange={setIsPromptTaskOpen}
            conversations={conversations}
            imageModels={imageModels}
            defaultModel={imageModel}
            defaultRatio={imageRatio}
            defaultTier={imageTier}
            defaultWidth={imageWidth}
            defaultHeight={imageHeight}
            defaultQuality={imageQuality}
            defaultCount={parsedCount}
            activeTaskCount={activeTaskCount}
            formatTime={formatConversationTime}
            onExecuted={refreshAffectedConversations}
            onJumpToConversation={jumpToConversation}
          />
        )}

        <FailureManagerDialog
          open={isFailureManagerOpen}
          onOpenChange={setIsFailureManagerOpen}
          hasActiveTasks={activeTaskCount > 0}
          formatTime={formatConversationTime}
          onJumpToTurn={jumpToConversation}
          onCleanedConversations={refreshAffectedConversations}
        />

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="mx-auto w-full max-w-[1160px] shrink-0 items-center justify-between gap-4 md:flex md:px-6 md:pt-5 md:pb-3 lg:px-10">
            <div className="hidden min-w-0 items-center gap-2 md:flex md:min-w-32 md:flex-1">
              {collapsed && (
                <button className="grid size-9 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-surface-sunken hover:text-foreground"
                  title="展开会话栏" onClick={toggleSidebar}>
                  <PanelLeftOpen className="size-4" />
                </button>
              )}
              <h1 className="truncate text-[22px] font-semibold tracking-[-0.025em]" title={title}>{title}</h1>
              <ConversationToolbar
                key={selectedConversation?.id}
                mobileTarget={mobileTools}
                conversation={selectedConversation}
                favoriteUrls={favoriteUrls}
                onBatchRegenerate={handleBatchRegenerate}
                onBatchRegenerateErrors={handleBatchRegenerateErrors}
                onBatchDeleteErrors={handleBatchDeleteErrors}
                onRetryEdited={handleRetryEdited}
                onBatchRegenerateFavorites={handleBatchRegenerateFavorites}
                stopping={stoppingQueues.has(selectedConversation?.id ?? "")}
                onStopQueued={handleStopQueued}
                prioritizing={prioritizingQueues.has(selectedConversation?.id ?? "")}
                onPrioritizeQueued={handlePrioritizeConversationQueued}
                formatConversationTime={formatConversationTime}
              />
            </div>
            {selectedConversation && selectedConversation.turns.length > 0 ? (
              <ConversationActivity
                key={selectedConversation.id}
                conversation={selectedConversation}
                favorites={favoriteUrls}
                filter={filter}
                onChange={(next) => {
                  setFilter(next);
                  setKeepFromTurnId(undefined);
                  shouldStickToBottomRef.current = true;
                  requestAnimationFrame(() => scrollResultsToLatest("instant"));
                }}
              />
            ) : null}
          </div>
          <div className="relative min-h-0 flex-1">
            <div
              ref={resultsViewportRef}
              onScroll={handleResultsScroll}
              className="h-full overflow-y-auto overscroll-contain"
              style={{ contain: "layout style paint" }}
            >
              {isConversationLoading && selectedConversationId ? (
                <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
                  <LoaderCircle className="size-4 animate-spin" />
                  正在读取会话…
                </div>
              ) : (
                <ImageResults
                  key={`${selectedConversation?.id}:${filter}:${jumpRevision}`}
                  onUpload={uploadReference}
                  onCompose={focusComposer}
                  selectedConversation={selectedConversation}
                  turns={filteredTurns}
                  initialTurnId={sourceTarget.current?.turnId}
                  keepFromTurnId={keepFromTurnId}
                  onOpenLightbox={openLightbox}
                  onContinueEdit={handleContinueEdit}
                  onCardChange={handleCardChange}
                  cover={conversations.find((item) => item.id === selectedConversationId)?.cover ?? ""}
                  onAnnotateImage={handleAnnotateImage}
                  onDeletePrompt={openDeleteTurnConfirm}
                  onDeleteImage={openDeleteImageConfirm}
                  onReuseTurnConfig={handleReuseTurnConfig}
                  onRegenerateTurn={handleRegenerateTurn}
                  onRetryImage={handleRetryImage}
                  onPrioritizeTasks={handlePrioritizeTasks}
                  prioritizedTaskIds={prioritizedTaskIds}
                  onDismissErrors={handleDismissErrors}
                  favoriteUrls={favoriteUrls}
                  onToggleFavorite={handleToggleFavorite}
                  formatConversationTime={formatConversationTime}
                />
              )}
            </div>

            <button
              ref={scrollToLatestBtnRef}
              type="button"
              aria-label="回到底部"
              title="回到底部"
              onClick={() => scrollResultsToLatest("instant")}
              className="liquid-dock absolute bottom-4 left-1/2 z-20 inline-flex size-10 -translate-x-1/2 items-center justify-center rounded-full text-foreground transition-transform hover:-translate-y-0.5 focus-visible:ring-2 focus-visible:ring-focus-accent"
              style={{ display: "none" }}
            >
              <ArrowDown className="size-5" />
            </button>
          </div>

          <ImageComposer
            isAdmin={isAdmin}
            editing={editing}
            onEditingChange={setEditing}
            onExpand={focusComposer}
            prompt={imagePrompt}
            imageCount={imageCount}
            imageRatio={imageRatio}
            imageTier={imageTier}
            imageWidth={imageWidth}
            imageHeight={imageHeight}
            imageQuality={imageQuality}
            imageModel={imageModel}
            imageModels={imageModels}
            referenceImages={referenceImages}
            maskImages={maskImages}
            textareaRef={textareaRef}
            fileInputRef={fileInputRef}
            onPromptChange={setImagePrompt}
            onImageCountChange={(value) => setImageCount(value ? clampImageCount(value) : "")}
            onImageRatioChange={setImageRatio}
            onImageTierChange={setImageTier}
            onImageWidthChange={setImageWidth}
            onImageHeightChange={setImageHeight}
            onImageQualityChange={setImageQuality}
            onImageModelChange={(model) => void handleConversationModelChange(model)}
            submitting={isSubmitting}
            onSubmit={handleSubmit}
            onReferenceImageChange={handleReferenceImageChange}
            onRemoveReferenceImage={handleRemoveReferenceImage}
            onOpenSketch={() => setDrawingDialog({ mode: "sketch" })}
          />
        </div>
      </section>

      <ImageLightbox
        images={lightboxImages}
        currentIndex={lightboxIndex}
        open={lightboxOpen}
        onOpenChange={setLightboxOpen}
        onIndexChange={setLightboxIndex}
        hasPreviousGroup={lightboxGroupPosition > 0}
        hasNextGroup={lightboxGroupPosition >= 0 && lightboxGroupPosition < lightboxGroupTurns.length - 1}
        onPreviousGroup={() => goToAdjacentLightboxTurn(-1)}
        onNextGroup={() => goToAdjacentLightboxTurn(1)}
        groupLabel={lightboxGroupTurns.length > 1 ? lightboxTurnLabel : undefined}
        isFavorite={(index) => {
          const key = lightboxImages[index]?.favoriteKey;
          return key ? Boolean(favoriteUrls[key]) : false;
        }}
        onToggleFavorite={
          lightboxGroup?.kind === "results"
            ? (index) => {
                const key = lightboxImages[index]?.favoriteKey;
                if (key) void handleToggleFavorite(key);
              }
            : undefined
        }
        getTags={
          isAdmin
            ? (index) => {
                const url = getLightboxImageTagKey(index);
                return url ? (imageTagsByUrl[url] ?? []) : [];
              }
            : undefined
        }
        availableTags={isAdmin ? allImageTags : undefined}
        canEditTags={isAdmin ? (index) => Boolean(getLightboxImageTagKey(index)) : undefined}
        onSetTags={isAdmin ? handleSetLightboxTags : undefined}
        onTagPopoverOpen={isAdmin ? () => void refreshAllImageTags() : undefined}
        onRequestDelete={
          lightboxGroup?.kind === "results" && selectedConversation
            ? (index) => {
                const item = lightboxImages[index];
                const imageId = item?.imageId ?? item?.id;
                if (!imageId || !lightboxGroup) return;
                void handleDeleteLightboxImage(selectedConversation.id, lightboxGroup.turnId, imageId);
                const remaining = lightboxImages.filter((_, i) => i !== index);
                setLightboxImages(remaining);
                setLightboxIndex(Math.min(index, Math.max(0, remaining.length - 1)));
                if (!remaining.length) setLightboxOpen(false);
              }
            : undefined
        }
      />

      <ImageDrawingDialog
        mode={drawingDialog?.mode || "sketch"}
        open={drawingDialog !== null}
        source={drawingDialog?.mode === "annotate" ? drawingDialog.source : undefined}
        onOpenChange={(open) => {
          if (!open) setDrawingDialog(null);
        }}
        onApply={handleApplyDrawing}
      />

      {pendingBatch ? (
        <Dialog open onOpenChange={(open) => (!open ? setPendingBatch(null) : null)}>
          <DialogContent showCloseButton={false} className="rounded-2xl p-6">
            <DialogHeader className="gap-2">
              <DialogTitle>批量生成确认</DialogTitle>
              <DialogDescription className="text-sm leading-6">
                将生成 {pendingBatch.prompts.length} 个任务，共 {pendingBatchImageCount} 张图。
              </DialogDescription>
            </DialogHeader>
            <div className="max-h-[42vh] space-y-1 overflow-y-auto rounded-2xl bg-surface-sunken p-3 text-sm leading-6 text-foreground">
              {pendingBatch.prompts.map((item, index) => (
                <div key={index} className="truncate" title={item}>
                  {index + 1}. {item}
                </div>
              ))}
            </div>
            {pendingBatchOverLimit ? (
              <p className="rounded-2xl bg-status-warning-fg/10 px-3 py-2 text-sm leading-6 text-status-warning-fg">
                任务或图片数量较多（建议不超过 {BATCH_SOFT_LIMIT_PROMPTS} 个任务 / {BATCH_SOFT_LIMIT_IMAGES} 张图），将消耗较多额度。
              </p>
            ) : null}
            <DialogFooter>
              <Button variant="outline" onClick={() => setPendingBatch(null)} disabled={isExecutingBatch}>
                取消
              </Button>
              <Button
                onClick={() => pendingBatch && void executeBatch(pendingBatch)}
                disabled={isExecutingBatch}
              >
                {isExecutingBatch ? <LoaderCircle className="size-4 animate-spin" /> : null}
                开始生成
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}

      {deleteConfirm ? (
        <Dialog open onOpenChange={(open) => (!open ? setDeleteConfirm(null) : null)}>
          <DialogContent showCloseButton={false} className="rounded-2xl p-6">
            <DialogHeader className="gap-2">
              <DialogTitle>{deleteConfirmTitle}</DialogTitle>
              <DialogDescription className="text-sm leading-6">
                {deleteConfirmDescription}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" onClick={() => setDeleteConfirm(null)}>
                取消
              </Button>
              {deleteConfirm.type === "image" ? (
                <Button variant="destructive" onClick={() => void handleConfirmDelete()}>从会话删除</Button>
              ) : deleteConfirm.type === "one" ? (
                <>
                  <Button
                    variant="outline"
                    className="border-border"
                    onClick={() => void handleConfirmDelete()}
                  >
                    仅删除会话
                  </Button>
                  <Button
                    variant="destructive"
                    onClick={() => void handleConfirmDelete("withImages")}
                  >
                    删除会话和图片
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    variant="outline"
                    className="border-border"
                    onClick={() => void handleConfirmDelete()}
                  >
                    仅删除记录
                  </Button>
                  <Button
                    variant="destructive"
                    onClick={() => void handleConfirmDelete("withImages")}
                  >
                    删除本轮和图片
                  </Button>
                </>
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}


    </>
  );
}

export default function ImagePage() {
  const { isCheckingAuth, session } = useAuthGuard();

  if (isCheckingAuth || !session) {
    return (
      <div className="flex min-h-[40vh] items-center justify-center">
        <LoaderCircle className="size-5 animate-spin text-subtle-foreground" />
      </div>
    );
  }

  return <ImagePageContent owner={session.role + "/" + session.subjectId} isAdmin={session.role === "admin"} />;
}
