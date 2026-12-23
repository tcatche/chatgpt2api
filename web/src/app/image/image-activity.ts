import type { ImageConversation, ImageTurn, StoredImage } from "@/store/image-conversations";

export const ERROR_LABELS = {
  quota_exhausted: "额度不足",
  no_available_account: "暂无可用账号",
  rate_limited: "请求限流",
  network_error: "网络异常",
  timeout: "生成超时",
  content_rejected: "内容审核未通过",
  reference_error: "参考图异常",
  no_image_generated: "未生成图片",
  image_fetch_failed: "图片获取失败",
  upstream_failure: "上游服务异常",
  cancelled: "主动取消",
  unknown: "其他错误",
} as const;

export type ErrorReason = keyof typeof ERROR_LABELS;

export function retryReason(turn: ImageTurn, image: StoredImage): ErrorReason | null {
  if (!turn.prompt.trim() || turn.resultsDeleted || image.status !== "error" || image.removed || image.error === "图片已删除") return null;
  const code = image.errorCode;
  if (code && code !== "unknown" && Object.hasOwn(ERROR_LABELS, code)) return code as ErrorReason;
  // 请求在浏览器端失败时，任务没有进入服务端的分类流程。
  const message = image.error ?? "";
  if (/内容政策|内容策略|内容违规|审核未通过|content[_ -]polic(?:y|ies)|rejected by upstream policy/i.test(message)) return "content_rejected";
  if (/timeout|超时|timed? out/i.test(message)) return "timeout";
  if (/图片\s*(?:URL|地址|链接)\s*解析失败|图片下载失败|下载图片失败|result could not be retrieved/i.test(message)) return "image_fetch_failed";
  if (/未生成图片|未返回图片|仅返回文本|no image result found|without generating images/i.test(message)) return "no_image_generated";
  if (/上游服务异常|internal server error|service unavailable|\b500\b/i.test(message)) return "upstream_failure";
  if (/network error|failed to fetch|网络异常|网络错误/i.test(message)) return "network_error";
  return "unknown";
}

export type ImageFilter = "all" | "loading" | "queued" | "running" | "success" | "error" | "favorite";

function loadingState(turn: ImageTurn, image: StoredImage) {
  return image.taskStatus ?? (turn.status === "queued" ? "queued" : "running");
}

export function filterTurns(conversation: ImageConversation, filter: ImageFilter, favorites: Record<string, boolean>) {
  if (filter === "all") return conversation.turns;
  return conversation.turns.flatMap((turn) => {
    if (turn.resultsDeleted) return [];
    const images = turn.images.filter((image) => {
      if (image.removed) return false;
      if (filter === "favorite") return image.status === "success" && favorites[image.url ?? ""];
      if (filter === "queued" || filter === "running") {
        return image.status === "loading" && loadingState(turn, image) === filter;
      }
      return image.status === filter;
    });
    return images.length ? [{ ...turn, images }] : [];
  });
}

export function imageActivity(conversation: ImageConversation, favorites: Record<string, boolean>) {
  const counts = { all: 0, loading: 0, success: 0, error: 0, favorite: 0, queued: 0, running: 0 };
  const batches = new Map<string, { total: number; queued: number; running: number; success: number; error: number }>();
  for (const turn of conversation.turns) {
    if (turn.resultsDeleted) continue;
    for (const image of turn.images) {
      if (image.removed || !image.status) continue;
      counts.all++;
      counts[image.status]++;
      if (image.status === "success" && favorites[image.url ?? ""]) counts.favorite++;
      const state = image.status === "loading" ? loadingState(turn, image) : image.status;
      if (state === "queued" || state === "running") counts[state]++;
      // 旧记录没有批次标识，只追踪仍在执行的单张任务。
      if (!image.batchId && image.status !== "loading") continue;
      const key = image.batchId || image.id;
      const batch = batches.get(key) ?? { total: 0, queued: 0, running: 0, success: 0, error: 0 };
      batch.total++;
      batch[state]++;
      batches.set(key, batch);
    }
  }
  return { counts, batches };
}
