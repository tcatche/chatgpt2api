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
  cancelled: "用户终止",
  unknown: "其他错误",
} as const;

export type ErrorReason = keyof typeof ERROR_LABELS;

// 与 services/image_errors.py 保持一致，兼容旧会话和未进入任务队列的请求。
const ERROR_ALIASES: Partial<Record<string, ErrorReason>> = {
  content_policy_violation: "content_rejected",
  moderation_blocked: "content_rejected",
  upstream_text_reply: "no_image_generated",
  image_download_failed: "image_fetch_failed",
  server_error: "upstream_failure",
  internal_server_error: "upstream_failure",
  invalid_image: "reference_error",
  insufficient_quota: "quota_exhausted",
  rate_limit_exceeded: "rate_limited",
};

function matchRetryReasonText(message: string): ErrorReason | null {
  if (/已取消|主动取消|用户终止|\bcancell?ed\b/i.test(message)) return "cancelled";
  if (/敏感词|审核未通过|内容违规|内容政策|内容策略|违反.{0,12}使用政策|content[_ -]polic(?:y|ies)|moderation[_ -]blocked|safety system|rejected by upstream policy/i.test(message)) return "content_rejected";
  if (/参考图|遮罩图|reference image|invalid_image/i.test(message)) return "reference_error";
  if (/gateway timeout|(?:^\s*|(?:HTTP(?:\/[\d.]+)?|status(?:[_ ]code)?|响应码|状态码|请求失败|HTTP错误|error)\s*[:：=]?\s*)5\d\d\b/i.test(message)) return "upstream_failure";
  if (/超时|继续等待 .*仍未找到|timed? out|timeout/i.test(message)) return "timeout";
  if (/(?:没有|暂无|无)可用(?:的)?(?:账号|账户)|no available (?:account|token)|no account in the pool/i.test(message)) return "no_available_account";
  if (/额度(?:已)?(?:不足|用尽|耗尽|用完)|没有额度|无可用额度|没有可用的?生图额度|生图额度为零|no available (?:[\w.-]+ )*image quota|insufficient[_ ]quota|quota[_ ](?:exceeded|exhausted)/i.test(message)) return "quota_exhausted";
  if (/限流|请求过于频繁|频率限制|频次限制|速率限制|生成次数限制|rate[_ -]?limit|frequency[_ -]?limit|too many requests|(?:^\s*|(?:HTTP(?:\/[\d.]+)?|status(?:[_ ]code)?|响应码|状态码|请求失败|HTTP错误|error)\s*[:：=]?\s*)429\b/i.test(message)) return "rate_limited";
  if (/图片\s*(?:URL|链接|地址)\s*解析失败|图片下载失败|下载图片失败|(?:获取|读取)图片结果失败|image_download|download url not found|failed to download (?:the )?image|result could not be retrieved/i.test(message)) return "image_fetch_failed";
  if (/未生成图片|未返回图片|没有生成图片|(?:只|仅)返回(?:了)?(?:纯)?(?:文本|文字)|no image result found|without generating images|instead of generating an image|(?:only )?returned (?:a )?text (?:reply|description)/i.test(message)) return "no_image_generated";
  if (/上游(?:服务|服务器|内部)(?:异常|错误|不可用)|internal server error|service unavailable|upstream.{0,60}response was incomplete|bad gateway/i.test(message)) return "upstream_failure";
  if (/网络|连接失败|连接中断|连接重置|failed to fetch|network|connection (?:reset|refused|aborted|failed)|could not resolve host|failed to connect/i.test(message)) return "network_error";
  return null;
}

export function retryReason(turn: ImageTurn, image: StoredImage): ErrorReason | null {
  if (!turn.prompt.trim() || turn.resultsDeleted || image.status !== "error" || image.removed || image.error === "图片已删除") return null;
  const code = image.errorCode;
  const resolvedCode: ErrorReason | null =
    code && code !== "unknown" && Object.hasOwn(ERROR_LABELS, code)
      ? (code as ErrorReason)
      : code && Object.hasOwn(ERROR_ALIASES, code)
        ? ERROR_ALIASES[code]!
        : null;
  const textReason = matchRetryReasonText(image.error ?? "");
  // 历史记录曾因“无法生成”把频率限制/额度不足误标为 content_rejected，按文本纠偏
  if (resolvedCode === "content_rejected" && (textReason === "rate_limited" || textReason === "quota_exhausted")) {
    return textReason;
  }
  if (resolvedCode) return resolvedCode;
  if (textReason) return textReason;
  return code === "upstream_error" ? "upstream_failure" : "unknown";
}

export type ImageFilter = "all" | "loading" | "queued" | "running" | "success" | "error" | "favorite";

export function isLiveTurnImage(image: StoredImage): boolean {
  return !image.removed && !(image.status === "error" && image.error === "图片已删除");
}

export function deriveTurnStatus(turn: Pick<ImageTurn, "status" | "images">): Pick<ImageTurn, "status" | "error"> {
  const liveImages = turn.images.filter(isLiveTurnImage);
  const loadingCount = liveImages.filter((image) => image.status === "loading").length;
  const failedCount = liveImages.filter((image) => image.status === "error").length;
  const successCount = liveImages.filter((image) => image.status === "success").length;
  if (loadingCount > 0) {
    // 如果任何图片的 taskStatus 为 running，则状态为 generating
    const hasRunning = liveImages.some((image) => image.status === "loading" && image.taskStatus === "running");
    if (hasRunning) {
      return { status: "generating", error: undefined };
    }
    return { status: turn.status === "queued" ? "queued" : "generating", error: undefined };
  }
  if (failedCount > 0) {
    return { status: "error", error: `其中 ${failedCount} 张未成功生成` };
  }
  if (successCount > 0) {
    return { status: "success", error: undefined };
  }
  // 所有图片都被忽略（images 为空），视为完成
  return { status: "success", error: undefined };
}

export function deleteErrorsByImageIds(
  turns: ImageTurn[],
  imageIds: ReadonlySet<string>,
): { turns: ImageTurn[]; removedImages: number; deletedTurnIds: string[] } {
  if (imageIds.size === 0) {
    return { turns, removedImages: 0, deletedTurnIds: [] };
  }
  let removedImages = 0;
  const deletedTurnIds: string[] = [];
  const nextTurns: ImageTurn[] = [];

  for (const turn of turns) {
    let removedInTurn = 0;
    const keptImages = turn.images.filter((image) => {
      if (retryReason(turn, image) && imageIds.has(image.id)) {
        removedInTurn += 1;
        return false;
      }
      return true;
    });
    if (removedInTurn === 0) {
      nextTurns.push(turn);
      continue;
    }
    removedImages += removedInTurn;
    if (!keptImages.some(isLiveTurnImage)) {
      deletedTurnIds.push(turn.id);
      continue;
    }
    const derived = deriveTurnStatus({ ...turn, images: keptImages });
    nextTurns.push({
      ...turn,
      ...derived,
      count: keptImages.length,
      images: keptImages,
    });
  }

  return {
    turns: removedImages > 0 ? nextTurns : turns,
    removedImages,
    deletedTurnIds,
  };
}

export function loadingState(turn: ImageTurn, image: StoredImage) {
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
