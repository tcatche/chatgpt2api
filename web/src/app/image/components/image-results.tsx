"use client";

import { toast } from "sonner";
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpToLine, Copy, Brush, Clock3, Download, Ellipsis, EyeOff, ImageIcon, ImageOff, LoaderCircle, RotateCcw, Sparkles, Star, Trash2 } from "lucide-react";

import { getImageThumbnailUrl } from "@/components/image-thumbnail";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { getImmediateCachedImageSource, resolveCachedImage } from "@/lib/image-cache";
import { cn } from "@/lib/utils";
import type { CardChanges, ImageConversation, ImageTurn, ImageTurnStatus, StoredImage, StoredReferenceImage } from "@/store/image-conversations";

export type ImageLightboxItem = {
  id: string;
  src: string;
  sizeLabel?: string;
  dimensions?: string;
  /** 结果图的原始 url，供灯箱查询收藏状态 */
  favoriteKey?: string;
  /** 结果图在会话里的 id，删除时用它定位 */
  imageId?: string;
};

export type ImageLightboxGroupKind = "results" | "references";

export type ImageLightboxGroup = {
  turnId: string;
  kind: ImageLightboxGroupKind;
  images: ImageLightboxItem[];
  index: number;
};

type CoverActions = {
  cover: string;
  onCardChange: (id: string, changes: CardChanges) => Promise<void>;
};

function CoverMenu({ conversationId, imageKey, cover, onCardChange }: CoverActions & {
  conversationId: string;
  imageKey: string;
}) {
  const [open, setOpen] = useState(false);
  const current = cover === imageKey;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" aria-label="图片封面操作" title={current ? "当前会话封面" : "封面操作"}
          className={cn(
            "absolute top-1.5 right-1.5 flex size-7 items-center justify-center rounded-full bg-black/55 text-white transition-colors hover:bg-black/75",
            "sm:opacity-0 sm:pointer-coarse:opacity-100 sm:group-hover:opacity-100 sm:focus-visible:opacity-100 sm:data-[state=open]:opacity-100",
          )}>
          {current ? <ImageIcon className="size-3.5" /> : <Ellipsis className="size-4" />}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-44 rounded-xl border-border p-1.5">
        <button type="button" onClick={() => {
          setOpen(false);
          void onCardChange(conversationId, { cover: current ? "" : imageKey });
        }} className="flex h-9 w-full items-center gap-2 rounded-lg px-2 text-sm hover:bg-surface-sunken">
          <ImageIcon className="size-4" />{current ? "恢复默认封面" : "设为会话封面"}
        </button>
      </PopoverContent>
    </Popover>
  );
}

type ImageResultsProps = CoverActions & {
  onUpload: () => void;
  onCompose: () => void;
  turns: ImageTurn[];
  initialTurnId?: string;
  keepFromTurnId?: string;
  selectedConversation: ImageConversation | null;
  onOpenLightbox: (group: ImageLightboxGroup) => void;
  onContinueEdit: (conversationId: string, image: StoredImage | StoredReferenceImage) => void;
  onAnnotateImage: (conversationId: string, image: StoredImage, source: string) => void;
  onDeletePrompt: (conversationId: string, turnId: string) => void;
  onDeleteImage: (conversationId: string, turnId: string, imageId: string) => void;
  onReuseTurnConfig: (conversationId: string, turnId: string) => void | Promise<void>;
  onRegenerateTurn: (conversationId: string, turnId: string) => void | Promise<void>;
  onRetryImage: (conversationId: string, turnId: string, imageId: string) => void | Promise<void>;
  onPrioritizeTasks?: (conversationId: string, taskIds: string[]) => void | Promise<void>;
  prioritizedTaskIds?: ReadonlySet<string>;
  onDismissErrors: (conversationId: string, turnId: string) => void | Promise<void>;
  favoriteUrls: Record<string, boolean>;
  onToggleFavorite: (url: string) => void | Promise<void>;
  formatConversationTime: (value: string) => string;
};

// Blob URL 缓存：避免 base64 超长字符串在 DOM 中，改用短小的 blob: URL
const b64BlobUrlCache = new Map<string, string>();

// 结果图尺寸缓存：灯箱跨轮次切换时也要显示同一份尺寸，放模块级避免随组件丢失
const imageDimensions = new Map<string, string>();

function getStoredImageSrc(image: StoredImage) {
  if (image.b64_json) {
    let url = b64BlobUrlCache.get(image.b64_json);
    if (!url) {
      const binary = atob(image.b64_json);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const blob = new Blob([bytes], { type: "image/png" });
      url = URL.createObjectURL(blob);
      b64BlobUrlCache.set(image.b64_json, url);
    }
    return url;
  }
  return image.url || "";
}

/** 该轮是否至少有一张可在灯箱里展示的图，用于决定上下切换时能否停在它上面。 */
export function hasTurnLightboxImages(turn: ImageTurn, kind: ImageLightboxGroupKind) {
  if (kind === "references") {
    return turn.referenceImages.length + turn.maskImages.length > 0;
  }
  return turn.images.some((image) => image.status === "success" && Boolean(image.b64_json || image.url));
}

export function buildTurnLightboxImages(turn: ImageTurn, kind: ImageLightboxGroupKind): ImageLightboxItem[] {
  if (kind === "references") {
    return [
      ...turn.referenceImages.map((image, index) => ({
        id: `${turn.id}-reference-${index}`,
        src: image.url || image.dataUrl || "",
      })),
      ...turn.maskImages.map((image, index) => ({
        id: `${turn.id}-mask-${index}`,
        src: image.url || image.dataUrl || "",
      })),
    ];
  }
  return turn.images.flatMap((image) => {
    const src = image.status === "success" ? getStoredImageSrc(image) : "";
    if (!src) return [];
    return [{
      id: image.id,
      src,
      sizeLabel: image.b64_json ? formatBase64ImageSize(image.b64_json) : undefined,
      dimensions: imageDimensions.get(image.id),
      favoriteKey: image.url,
      imageId: image.id,
    }];
  });
}

async function downloadStoredImage(image: StoredImage, index: number) {
  let blob: Blob | null = null;
  try {
    if (image.b64_json) {
      const binary = atob(image.b64_json);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      blob = new Blob([bytes], { type: "image/png" });
    } else if (image.url) {
      blob = (await resolveCachedImage(image.url)).blob;
    } else {
      return;
    }
  } catch (err) {
    console.error("Failed to download image:", err);
    // 如果 fetch 失败，尝试直接在新窗口打开
    if (image.url) {
      window.open(image.url, "_blank");
    }
    return;
  }
  if (!blob) return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  const extension = /\.(webp|jpe?g|png|gif)(?:[?#]|$)/i.exec(image.url || "")?.[1]?.toLowerCase() || "png";
  a.download = `image-${index + 1}.${extension}`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

const INITIAL_VISIBLE_TURNS = 50;
const LOAD_MORE_TURNS_STEP = 50;

function resolveAspectRatio(ratio?: string, size?: string): string {
  const sizeMatch = typeof size === "string" ? size.trim().match(/^(\d+)\s*[xX×]\s*(\d+)$/) : null;
  if (sizeMatch) {
    const w = Number(sizeMatch[1]);
    const h = Number(sizeMatch[2]);
    if (w > 0 && h > 0) {
      return `${w} / ${h}`;
    }
  }
  const ratioMatch = typeof ratio === "string" ? ratio.trim().match(/^(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)$/) : null;
  if (ratioMatch) {
    const w = Number(ratioMatch[1]);
    const h = Number(ratioMatch[2]);
    if (w > 0 && h > 0) {
      return `${w} / ${h}`;
    }
  }
  return "1 / 1";
}

/** 仅负责单张生成中卡片的耗时跳秒，避免 500ms 定时器触发整个会话重渲染。 */
const LoadingElapsedTimer = memo(function LoadingElapsedTimer({
  elapsedSecs,
  elapsedUpdatedAt,
}: {
  elapsedSecs: number;
  elapsedUpdatedAt?: number;
}) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (elapsedUpdatedAt == null) return;
    setNow(Date.now());
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 500);
    return () => window.clearInterval(timer);
  }, [elapsedUpdatedAt]);

  const seconds =
    elapsedUpdatedAt != null
      ? Math.max(elapsedSecs, elapsedSecs + (now - elapsedUpdatedAt) / 1000)
      : elapsedSecs;
  return <div className="px-3 py-2.5 text-xs text-subtle-foreground sm:text-xs">{formatElapsed(seconds)}</div>;
});

type ImageTurnCardProps = CoverActions & {
  conversationId: string;
  turn: ImageTurn;
  turnIndex: number;
  favoriteUrls: Record<string, boolean>;
  onOpenLightbox: (group: ImageLightboxGroup) => void;
  onContinueEdit: (conversationId: string, image: StoredImage | StoredReferenceImage) => void;
  onAnnotateImage: (conversationId: string, image: StoredImage, source: string) => void;
  onDeletePrompt: (conversationId: string, turnId: string) => void;
  onDeleteImage: ImageResultsProps["onDeleteImage"];
  onReuseTurnConfig: (conversationId: string, turnId: string) => void | Promise<void>;
  onRegenerateTurn: (conversationId: string, turnId: string) => void | Promise<void>;
  onRetryImage: (conversationId: string, turnId: string, imageId: string) => void | Promise<void>;
  onPrioritizeTasks?: (conversationId: string, taskIds: string[]) => void | Promise<void>;
  prioritizedTaskIds?: ReadonlySet<string>;
  onDismissErrors: (conversationId: string, turnId: string) => void | Promise<void>;
  onToggleFavorite: (url: string) => void | Promise<void>;
  onUpdateImageDimensions: (id: string, width: number, height: number) => void;
  formatConversationTime: (value: string) => string;
};

function TurnPrompt({ text }: { text: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node || expanded) return;
    const observer = new ResizeObserver(() => setClipped(node.scrollHeight > node.clientHeight + 1));
    observer.observe(node);
    return () => observer.disconnect();
  }, [text, expanded]);
  return (
    <div className="flex min-w-0 items-start gap-2">
      <p ref={ref} className={cn("min-w-0 max-w-[72ch] flex-1 whitespace-pre-wrap text-[14px] leading-6 text-foreground/90 [overflow-wrap:anywhere]", !expanded && "line-clamp-2 sm:line-clamp-3")}>{text}</p>
      {clipped && <button className="py-1 text-xs text-muted-foreground" onClick={() => setExpanded(!expanded)}>{expanded ? "收起" : "展开"}</button>}
      <button title="复制提示词" className="rounded-full p-1.5 text-muted-foreground hover:bg-accent" onClick={async () => {
        try { await navigator.clipboard.writeText(text); toast.success("提示词已复制"); }
        catch { toast.error("复制失败，请手动复制"); }
      }}><Copy className="size-4" /></button>
    </div>
  );
}

const ImageTurnCard = memo(function ImageTurnCard({
  conversationId,
  turn,
  turnIndex,
  favoriteUrls,
  onOpenLightbox,
  onContinueEdit,
  cover,
  onCardChange,
  onAnnotateImage,
  onDeletePrompt,
  onDeleteImage,
  onReuseTurnConfig,
  onRegenerateTurn,
  onRetryImage,
  onPrioritizeTasks,
  prioritizedTaskIds,
  onDismissErrors,
  onToggleFavorite,
  onUpdateImageDimensions,
  formatConversationTime,
}: ImageTurnCardProps) {
  const referenceLightboxImages = useMemo(() => buildTurnLightboxImages(turn, "references"), [turn]);
  const successfulTurnImages = useMemo(() => buildTurnLightboxImages(turn, "results"), [turn]);
  const isTurnInProgress = turn.status === "queued" || turn.status === "generating";
  const queuedTurnTaskIds = useMemo(
    () =>
      turn.resultsDeleted
        ? []
        : turn.images
            .filter((image) => !image.removed && image.status === "loading" && (image.taskStatus || (turn.status === "queued" ? "queued" : "running")) === "queued")
            .map((image) => image.taskId || image.id),
    [turn.images, turn.resultsDeleted, turn.status],
  );
  const allQueuedPrioritized =
    queuedTurnTaskIds.length > 0 &&
    Boolean(prioritizedTaskIds) &&
    queuedTurnTaskIds.every((id) => prioritizedTaskIds!.has(id));
  const aspectRatio = useMemo(() => resolveAspectRatio(turn.ratio, turn.size), [turn.ratio, turn.size]);

  return (
    <div
      className="flex scroll-mt-12 flex-col gap-3"
      data-turn-id={turn.id}
      style={{ contentVisibility: "auto", containIntrinsicSize: "auto 380px" }}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground tabular-nums">
        <span className="font-mono font-semibold text-foreground">#{turnIndex + 1}</span>
        <span>{turn.mode === "edit" ? "编辑图" : "文生图"}</span>
        {turn.status !== "success" && (
          <span className={cn("flex items-center gap-1", isTurnInProgress ? "text-status-warning-fg" : "text-status-danger-fg")}>
            <span className="size-1.5 rounded-full bg-current" />{getTurnStatusLabel(turn.status)}
          </span>
        )}
        <time>{formatConversationTime(turn.createdAt)}</time>
        <span className="hidden font-mono lg:inline">{turn.model} · {turn.count} 张</span>
        {!turn.resultsDeleted && (
              <span className="ml-auto flex items-center gap-0.5">
                {queuedTurnTaskIds.length > 0 && onPrioritizeTasks ? (
                  <button
                    type="button"
                    onClick={() => void onPrioritizeTasks(conversationId, queuedTurnTaskIds)}
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs font-medium transition-colors",
                      allQueuedPrioritized
                        ? "bg-focus-accent/12 text-focus-accent hover:bg-focus-accent/20"
                        : "text-focus-accent hover:bg-surface-sunken",
                    )}
                    title={queuedTurnTaskIds.length > 1 ? `将本轮 ${queuedTurnTaskIds.length} 张排队图一起插队到最前面` : "将本轮排队图插队到最前面"}
                    aria-label="优先本轮"
                  >
                    <ArrowUpToLine className="size-3" />
                    <span>{allQueuedPrioritized ? "已优先" : queuedTurnTaskIds.length > 1 ? `优先本轮 (${queuedTurnTaskIds.length})` : "优先"}</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => void onReuseTurnConfig(conversationId, turn.id)}
                  className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-surface-sunken hover:text-foreground"
                  title="复用配置"
                  aria-label="复用配置"
                >
                  <Sparkles className="size-3" />
                  <span className="hidden sm:inline">复用配置</span>
                </button>
                <button
                  type="button"
                  onClick={() => void onRegenerateTurn(conversationId, turn.id)}
                  className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-surface-sunken hover:text-foreground"
                  title="重新生成"
                  aria-label="重新生成"
                >
                  <RotateCcw className="size-3" />
                  <span className="hidden sm:inline">重新生成</span>
                </button>
                {/* 生成中的轮次先不给删除入口，等出结果再操作 */}
                {!isTurnInProgress ? (
                  <button
                    type="button"
                    onClick={() => onDeletePrompt(conversationId, turn.id)}
                    className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs font-medium text-subtle-foreground transition-colors hover:bg-status-danger-fg/10 hover:text-status-danger-fg"
                    aria-label="删除"
                    title="删除"
                  >
                    <Trash2 className="size-3" />
                    <span className="hidden sm:inline">删除</span>
                  </button>
                ) : null}
              </span>
        )}
      </div>
      {!turn.promptDeleted && <TurnPrompt text={turn.prompt} />}

      {!turn.resultsDeleted ? (
        <div className="flex justify-start">
          <div className="min-w-0 w-full">
            {turn.referenceImages.length > 0 ? (
              <div className="mb-2 flex flex-col items-start">
                <div className="mb-1 text-xs font-medium text-subtle-foreground">本轮参考图</div>
                <div className="flex flex-wrap justify-start gap-3">
                  {turn.referenceImages.map((image, index) => (
                    <div data-image-key={`reference:${index}`} key={`${turn.id}-${image.name}-${index}`} className="flex flex-col items-start gap-2">
                      <div className="group relative size-16">
                        <button
                          type="button"
                          onClick={() => onOpenLightbox({ turnId: turn.id, kind: "references", images: referenceLightboxImages, index })}
                          className="group relative h-16 w-16 overflow-hidden rounded-xl bg-surface-sunken text-left ring-1 ring-border transition-colors hover:ring-border-strong"
                          aria-label={`预览参考图 ${image.name || index + 1}`}
                        >
                          <ReferenceThumb
                            src={image.url || image.dataUrl || ""}
                            thumbnailSrc={image.thumbnailUrl}
                            alt={image.name || `参考图 ${index + 1}`}
                          />
                        </button>
                        <CoverMenu conversationId={conversationId} imageKey={`reference:${index}:${turn.id}`}
                          cover={cover} onCardChange={onCardChange} />
                      </div>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="rounded-full text-xs text-muted-foreground hover:bg-surface-sunken hover:text-foreground"
                        onClick={() => onContinueEdit(conversationId, image)}
                      >
                        <Sparkles className="size-3" />
                        引用
                      </Button>
                    </div>
                  ))}
                  {turn.maskImages.map((mask, index) => (
                    <div key={`${turn.id}-mask-${index}`} className="flex flex-col items-start gap-2">
                      <button
                        type="button"
                        onClick={() => onOpenLightbox({ turnId: turn.id, kind: "references", images: referenceLightboxImages, index: turn.referenceImages.length + index })}
                        className="group relative h-16 w-16 overflow-hidden rounded-xl bg-accent bg-[length:12px_12px] bg-[linear-gradient(45deg,var(--border-strong)_25%,transparent_25%,transparent_75%,var(--border-strong)_75%),linear-gradient(45deg,var(--border-strong)_25%,transparent_25%,transparent_75%,var(--border-strong)_75%)] bg-[position:0_0,6px_6px] text-left ring-1 ring-border transition-colors hover:ring-border-strong"
                        aria-label={`预览标注遮罩 ${index + 1}`}
                      >
                        <img
                          src={mask.url || mask.dataUrl || ""}
                          alt={`标注遮罩 ${index + 1}：透明区域将重绘`}
                          loading="lazy"
                          decoding="async"
                          className="absolute inset-0 h-full w-full object-contain"
                        />
                      </button>
                      <span className="text-xs text-muted-foreground">标注遮罩 · 透明处重绘</span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            <div className={cn("grid items-start gap-3 sm:gap-4",
              turn.images.length === 1 ? "max-w-[240px] grid-cols-1" :
              turn.images.length === 2 ? "max-w-[496px] grid-cols-2" :
              turn.images.length === 3 ? "max-w-[752px] grid-cols-2 sm:grid-cols-3" :
              "max-w-[1008px] grid-cols-2 sm:grid-cols-3 xl:grid-cols-4"
            )}>
              {turn.images.map((image, index) => {
                const imageSrc = image.status === "success" ? getStoredImageSrc(image) : "";
                if (image.status === "success" && imageSrc) {
                  const currentIndex = successfulTurnImages.findIndex((item) => item.id === image.id);
                  const sizeLabel = image.b64_json ? formatBase64ImageSize(image.b64_json) : "";
                  const dimensions = imageDimensions.get(image.id) || turn.size;
                  const imageMeta = [sizeLabel, dimensions].filter(Boolean).join(" · ");
                  const imageUrl = image.url || "";
                  const favorited = imageUrl ? Boolean(favoriteUrls[imageUrl]) : false;

                  return (
                    <div
                      key={image.id}
                      data-image-key={`result:${image.id}`}
                      className="group relative min-w-0 overflow-hidden rounded-[20px] bg-surface-sunken shadow-[var(--card-shadow)]"
                    >
                      <LazyImage
                        src={imageSrc}
                        thumbnailSrc={image.thumbnailUrl}
                        alt={`生成结果 ${index + 1}`}
                        aspectRatio={aspectRatio}
                        className="block w-full cursor-zoom-in overflow-hidden"
                        onLoad={(event) => {
                          onUpdateImageDimensions(
                            image.id,
                            event.currentTarget.naturalWidth,
                            event.currentTarget.naturalHeight,
                          );
                        }}
                        onOpen={() => onOpenLightbox({ turnId: turn.id, kind: "results", images: successfulTurnImages, index: currentIndex })}
                      />
                      <CoverMenu conversationId={conversationId} imageKey={`result:${image.id}:${turn.id}`}
                        cover={cover} onCardChange={onCardChange} />
                      {favorited && <Star className="pointer-events-none absolute top-2 left-2 hidden size-7 rounded-full bg-black/45 fill-status-warning-dot p-1.5 text-status-warning-dot backdrop-blur-md group-focus-within:opacity-0 group-hover:opacity-0 sm:block" />}
                      <div className="text-xs text-white tabular-nums transition-opacity sm:opacity-0 sm:pointer-coarse:opacity-100 sm:group-focus-within:opacity-100 sm:group-hover:opacity-100">
                        <div data-slot="image-result-meta" className="pointer-events-none absolute top-1.5 left-1.5 flex max-w-[calc(100%-3rem)] flex-wrap gap-x-2 rounded-2xl bg-black/45 px-2 py-1 backdrop-blur-md empty:hidden">
                          {image.durationMs != null ? <span className="whitespace-nowrap">{formatDuration(image.durationMs)}</span> : null}
                          {imageMeta ? <span className="whitespace-nowrap">{imageMeta}</span> : null}
                        </div>
                        <div data-slot="image-result-actions" className="flex items-center justify-evenly bg-black/55 backdrop-blur-md sm:absolute sm:inset-x-2 sm:bottom-2 sm:rounded-full sm:p-0.5">
                          {imageUrl ? (
                            <Button
                              variant="ghost"
                              size="sm"
                            className="size-8 shrink rounded-full p-0 has-[>svg]:px-0 text-white hover:bg-white/20 hover:text-white"
                              onClick={() => void onToggleFavorite(imageUrl)}
                              title={favorited ? "取消收藏" : "收藏"}
                              aria-label={favorited ? "取消收藏" : "收藏"}
                              aria-pressed={favorited}
                            >
                              <Star className={cn("size-3", favorited && "fill-status-warning-dot text-status-warning-dot")} />
                            </Button>
                          ) : null}
                          <Button
                            variant="ghost"
                            size="sm"
                            className="size-8 shrink rounded-full p-0 has-[>svg]:px-0 text-white hover:bg-white/20 hover:text-white"
                            onClick={() => onAnnotateImage(
                              conversationId,
                              image,
                              getImmediateCachedImageSource(imageSrc) || imageSrc,
                            )}
                            title="编辑"
                            aria-label="编辑"
                          >
                            <Brush className="size-3" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="size-8 shrink rounded-full p-0 has-[>svg]:px-0 text-white hover:bg-white/20 hover:text-white"
                            onClick={() => onContinueEdit(conversationId, image)}
                            title="引用"
                            aria-label="引用"
                          >
                            <Sparkles className="size-3" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="size-8 shrink rounded-full p-0 has-[>svg]:px-0 text-white hover:bg-white/20 hover:text-white"
                            onClick={() => void downloadStoredImage(image, index)}
                            title="下载"
                            aria-label="下载"
                          >
                            <Download className="size-3" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="size-8 shrink rounded-full p-0 text-white hover:bg-destructive-bg-hover hover:text-white"
                            onClick={() => onDeleteImage(conversationId, turn.id, image.id)}
                            title="从会话删除图片"
                            aria-label="从会话删除图片"
                          >
                            <Trash2 className="size-3" />
                          </Button>
                        </div>
                      </div>
                    </div>
                  );
                }

                if (image.status === "error") {
                  const isRemoved = Boolean(image.removed);
                  return (
                    <div key={image.id} className="overflow-hidden rounded-[20px] bg-surface shadow-[var(--card-shadow)]">
                      <div
                        className={cn(
                        "min-h-36 overflow-auto border-b",
                          isRemoved ? "border-border bg-surface-sunken" : "border-status-danger-fg/30 bg-status-danger-fg/10",
                        )}
                        style={{ aspectRatio }}
                      >
                        <div
                          className={cn(
                          "flex min-h-full flex-col items-center justify-center gap-2 p-2 text-center text-xs leading-5 [overflow-wrap:anywhere]",
                            isRemoved ? "text-muted-foreground" : "text-status-danger-fg",
                          )}
                        >
                          <p className="font-medium">图片 {index + 1}/{turn.images.length}</p>
                          <span className="max-h-20 overflow-auto" title={image.error}>
                            {image.errorCode === "timeout" || (!image.errorCode && image.error?.includes("超时"))
                              ? "生成超时，重新生成可能再次消耗额度"
                              : image.error || "生成失败"}
                          </span>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => void onRetryImage(conversationId, turn.id, image.id)}
                              className={cn(
                                "rounded-full px-2 py-1 text-xs font-medium shadow-none transition-colors sm:px-3 sm:text-xs",
                                isRemoved
                                  ? "bg-surface text-muted-foreground hover:bg-surface-sunken"
                                  : "bg-surface text-status-danger-fg hover:bg-status-danger-fg/15",
                              )}
                            >
                              {isRemoved ? "再次生成" : "重新生成这一张"}
                            </button>
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center justify-between gap-2 px-3 py-2.5 text-xs sm:text-xs">
                        <div className="min-w-0 flex items-center gap-2 text-subtle-foreground">
                          <span className="font-medium text-muted-foreground">结果 {index + 1}</span>
                          {image.durationMs != null ? <span>{formatDuration(image.durationMs)}</span> : null}
                        </div>
                      </div>
                    </div>
                  );
                }

                const imageTaskStatus = image.taskStatus || (turn.status === "queued" ? "queued" : "running");
                const imageStatusLabel = imageTaskStatus === "queued" ? "排队中" : getProgressLabel(image.progress);
                const showElapsed = imageTaskStatus === "running" && image.elapsedSecs != null;
                const taskKey = image.taskId || image.id;
                const isPrioritized = imageTaskStatus === "queued" && Boolean(prioritizedTaskIds?.has(taskKey));
                return (
                  <div key={image.id} className="overflow-hidden rounded-[20px] bg-surface shadow-[var(--card-shadow)]">
                    <div
                      className="relative overflow-hidden border-b border-border bg-surface-sunken"
                      style={{ aspectRatio }}
                    >
                      <div className="flex h-full flex-col items-center justify-center gap-1.5 px-2 py-3 text-center text-muted-foreground sm:gap-3 sm:px-6 sm:py-8">
                        <div className="rounded-full bg-surface p-2 shadow-none sm:p-3">
                          {imageTaskStatus === "queued" ? (
                            <Clock3 className="size-4 sm:size-5" />
                          ) : (
                            <LoaderCircle className="size-4 animate-spin sm:size-5" />
                          )}
                        </div>
                        <p className="text-xs font-medium leading-4 sm:text-sm">
                          图片 {index + 1}/{turn.images.length}
                        </p>
                        <p className="text-xs leading-4 text-subtle-foreground sm:text-xs">
                          {imageStatusLabel}
                        </p>
                        {imageTaskStatus === "queued" && onPrioritizeTasks ? (
                          <button
                            type="button"
                            onClick={() => void onPrioritizeTasks(conversationId, [taskKey])}
                            title={isPrioritized ? "已在优先队列，点击可再次置顶" : "将这张图插队到最前面，下次空闲优先执行"}
                            className={cn(
                              "mt-0.5 inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
                              isPrioritized
                                ? "bg-focus-accent/15 text-focus-accent hover:bg-focus-accent/25"
                                : "bg-surface text-foreground hover:bg-surface/80",
                            )}
                          >
                            <ArrowUpToLine className="size-3" />
                            {isPrioritized ? "已优先" : "插队"}
                          </button>
                        ) : null}
                      </div>
                    </div>
                    {showElapsed ? (
                      <LoadingElapsedTimer
                        elapsedSecs={image.elapsedSecs!}
                        elapsedUpdatedAt={image.elapsedUpdatedAt}
                      />
                    ) : null}
                  </div>
                );
              })}
            </div>

            <div className="mt-2 font-mono text-xs text-muted-foreground lg:hidden">{turn.model} · {turn.count} 张</div>

            {turn.status === "error" && turn.error ? (
              <div className="mt-4 flex items-center justify-between rounded-2xl bg-status-warning-fg/10 px-4 py-3 text-sm leading-6 text-status-warning-fg">
                <span>{turn.error}</span>
                <button
                  type="button"
                  onClick={() => void onDismissErrors(conversationId, turn.id)}
                  className="ml-3 inline-flex shrink-0 items-center gap-1 rounded-full bg-status-warning-fg/15 px-2.5 py-1 text-xs font-medium text-status-warning-fg transition-colors hover:bg-status-warning-fg/25 hover:text-status-warning-fg"
                >
                  <EyeOff className="size-3" />
                  忽略错误
                </button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
});

export const ImageResults = memo(function ImageResults({
  onUpload, onCompose,
  selectedConversation,
  turns,
  initialTurnId,
  keepFromTurnId,
  onOpenLightbox,
  onContinueEdit,
  cover,
  onCardChange,
  onAnnotateImage,
  onDeletePrompt,
  onDeleteImage,
  onReuseTurnConfig,
  onRegenerateTurn,
  onRetryImage,
  onPrioritizeTasks,
  prioritizedTaskIds,
  onDismissErrors,
  favoriteUrls,
  onToggleFavorite,
  formatConversationTime,
}: ImageResultsProps) {
  const [visibleTurnCount, setVisibleTurnCount] = useState(() => {
    const target = initialTurnId ? turns.findIndex((turn) => turn.id === initialTurnId) : -1;
    return target < 0 ? INITIAL_VISIBLE_TURNS : Math.max(INITIAL_VISIBLE_TURNS, turns.length - target);
  });
  const originalIndices = useMemo(
    () => new Map(selectedConversation?.turns.map((turn, index) => [turn.id, index])),
    [selectedConversation?.turns],
  );

  const batchStarts = useMemo(() => {
    const all = selectedConversation?.turns ?? [];
    // 批次标识属于图片。单张重试可能产生多个标识，混合轮次不猜测归属。
    const ids = all.map((turn) => {
      if (turn.resultsDeleted) return;
      const images = turn.images.filter((image) => !image.removed);
      const id = images[0]?.batchId;
      return id && images.every((image) => image.batchId === id) ? id : undefined;
    });
    const starts = new Map<string, number>();
    for (let i = 0; i < all.length;) {
      const { id } = all[i];
      const batchId = ids[i];
      let end = i + 1;
      while (batchId && end < all.length && ids[end] === batchId) end++;
      if (end - i >= 2) starts.set(id, end - i);
      i = end;
    }
    return starts;
  }, [selectedConversation?.turns]);

  const updateImageDimensions = useCallback((id: string, width: number, height: number) => {
    const dimensions = formatImageDimensions(width, height);
    // 使用模块级缓存，不触发 React 重渲染，消除级联重渲染
    if (imageDimensions.get(id) !== dimensions) {
      imageDimensions.set(id, dimensions);
    }
  }, []);

  if (!selectedConversation?.turns.length) {
    return (
      <div className="flex min-h-full flex-col items-center justify-center gap-3 px-4 py-6 text-center">
        <h2 className="apple-title text-[28px] font-semibold sm:text-[34px]">开始创作新画面</h2>
        <p className="text-sm text-muted-foreground">描述你想象的画面，或从一张参考图开始。</p>
        <div className="mt-3 flex gap-2">
          <Button variant="outline" onClick={onUpload}>上传参考图</Button>
          <Button onClick={onCompose}>输入提示词</Button>
        </div>
      </div>
    );
  }

  if (turns.length === 0) {
    return <p className="py-12 text-center text-sm text-subtle-foreground">当前筛选下没有图片</p>;
  }
  // 浏览历史时保留已展开的首轮，避免尾部追加任务把顶部的轮次挤出渲染范围。
  const keepIndex = keepFromTurnId ? turns.findIndex((turn) => turn.id === keepFromTurnId) : -1;
  const defaultStart = Math.max(0, turns.length - visibleTurnCount);
  const hiddenTurnCount = keepIndex < 0 ? defaultStart : Math.min(defaultStart, keepIndex);
  const visibleTurns = turns.slice(hiddenTurnCount);

  return (
    <div className="mx-auto w-full max-w-[1160px] space-y-10 px-4 pt-4 pb-10 sm:px-6 lg:px-10">
      {hiddenTurnCount > 0 ? (
        <div className="flex justify-center pt-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="rounded-full border-border bg-surface px-4 text-xs text-muted-foreground shadow-none hover:bg-surface-sunken"
            onClick={() => setVisibleTurnCount(visibleTurns.length + LOAD_MORE_TURNS_STEP)}
          >
            加载更早的 {Math.min(LOAD_MORE_TURNS_STEP, hiddenTurnCount)} 轮（还有 {hiddenTurnCount} 轮）
          </Button>
        </div>
      ) : null}
      {visibleTurns.map((turn, offset) => (
        <Fragment key={turn.id}>
          {batchStarts.has(turn.id) && (
            <div className="flex items-center gap-3 text-xs text-muted-foreground tabular-nums before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">
              {new Date(turn.createdAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })} · 批量生成 {batchStarts.get(turn.id)} 轮
            </div>
          )}
          <ImageTurnCard
            conversationId={selectedConversation.id}
            turn={turn}
            turnIndex={originalIndices.get(turn.id) ?? offset}
            favoriteUrls={favoriteUrls}
            onOpenLightbox={onOpenLightbox}
            onContinueEdit={onContinueEdit}
            cover={cover}
            onCardChange={onCardChange}
            onAnnotateImage={onAnnotateImage}
            onDeletePrompt={onDeletePrompt}
            onDeleteImage={onDeleteImage}
            onReuseTurnConfig={onReuseTurnConfig}
            onRegenerateTurn={onRegenerateTurn}
            onRetryImage={onRetryImage}
            onPrioritizeTasks={onPrioritizeTasks}
            prioritizedTaskIds={prioritizedTaskIds}
            onDismissErrors={onDismissErrors}
            onToggleFavorite={onToggleFavorite}
            onUpdateImageDimensions={updateImageDimensions}
            formatConversationTime={formatConversationTime}
          />
        </Fragment>
      ))}
    </div>
  );
});

function getTurnStatusLabel(status: ImageTurnStatus) {
  if (status === "queued") {
    return "排队中";
  }
  if (status === "generating") {
    return "处理中";
  }
  if (status === "success") {
    return "已完成";
  }
  return "失败";
}

const PROGRESS_LABELS: Record<string, string> = {
  getting_account: "确认可用账号",
  uploading: "上传图片",
  bootstrapping: "预热首页",
  getting_token: "获取 token",
  preparing_conversation: "准备会话",
  starting_generation: "启动生成",
  generating: "生成中",
  receiving_image: "接收图片中",
};

function getProgressLabel(progress?: string) {
  if (!progress) {
    return "生成中";
  }
  return PROGRESS_LABELS[progress] || "生成中";
}

function formatElapsed(seconds: number): string {
  return `${seconds.toFixed(1)}s`;
}

function formatDuration(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

const base64SizeCache = new Map<string, string>();
function formatBase64ImageSize(base64: string) {
  let cached = base64SizeCache.get(base64);
  if (cached !== undefined) return cached;
  const normalized = base64.replace(/\s/g, "");
  const padding = normalized.endsWith("==") ? 2 : normalized.endsWith("=") ? 1 : 0;
  const bytes = Math.max(0, Math.floor((normalized.length * 3) / 4) - padding);

  if (bytes >= 1024 * 1024) {
    cached = `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  } else if (bytes >= 1024) {
    cached = `${(bytes / 1024).toFixed(1)} KB`;
  } else {
    cached = `${bytes} B`;
  }
  base64SizeCache.set(base64, cached);
  return cached;
}

function formatImageDimensions(width: number, height: number) {
  return `${width} x ${height}`;
}

const ReferenceThumb = memo(function ReferenceThumb({ src, thumbnailSrc, alt }: {
  src: string;
  thumbnailSrc?: string;
  alt: string;
}) {
  const thumbSrc = useMemo(() => getImageThumbnailUrl(src, thumbnailSrc), [src, thumbnailSrc]);
  const [displaySrc, setDisplaySrc] = useState(thumbSrc);

  useEffect(() => {
    setDisplaySrc(thumbSrc);
  }, [thumbSrc]);

  return (
    <img
      src={displaySrc}
      alt={alt}
      loading="lazy"
      decoding="async"
      className="absolute inset-0 h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.015]"
      onError={() => {
        if (displaySrc !== src) setDisplaySrc(src);
      }}
    />
  );
});

const LazyImage = memo(function LazyImage({ src, thumbnailSrc, alt, aspectRatio, className, onLoad, onOpen }: {
  src: string;
  thumbnailSrc?: string;
  alt: string;
  aspectRatio: string;
  className: string;
  onLoad?: (event: React.SyntheticEvent<HTMLImageElement>) => void;
  onOpen?: () => void;
}) {
  const thumbSrc = useMemo(() => getImageThumbnailUrl(src, thumbnailSrc), [src, thumbnailSrc]);
  const [displaySrc, setDisplaySrc] = useState(thumbSrc);
  const [isVisible, setIsVisible] = useState(false);
  const [isLoaded, setIsLoaded] = useState(false);
  const [isBroken, setIsBroken] = useState(false);
  const imgRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setDisplaySrc(thumbSrc);
    setIsLoaded(false);
    setIsBroken(false);
  }, [thumbSrc]);

  useEffect(() => {
    const element = imgRef.current;
    if (!element) return;

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setIsVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "400px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // 只有真正无地址或加载报错时才显示「图片已失效」，加载中保持同比例骨架屏，避免闪现失效和高度跳动
  if (!src || isBroken) {
    return (
      <div ref={imgRef} className="relative w-full" style={{ aspectRatio }}>
        <div className={cn("flex h-full w-full flex-col items-center justify-center gap-1.5 bg-surface-sunken text-subtle-foreground", className)}>
          <ImageOff className="size-5" />
          <span className="text-xs">图片已失效</span>
        </div>
      </div>
    );
  }

  return (
    <div ref={imgRef} className="relative w-full bg-surface-sunken" style={!isLoaded ? { aspectRatio } : undefined}>
      {!isLoaded ? (
        <div className="pointer-events-none absolute inset-0 animate-pulse bg-surface-sunken" />
      ) : null}
      {isVisible && displaySrc ? (
        <button
          type="button"
          onClick={onOpen}
          className={cn(className, !isLoaded && "h-full")}
        >
          <img
            src={displaySrc}
            alt={alt}
            loading="lazy"
            decoding="async"
            className={cn(
              "block w-full transition-transform duration-300 group-hover:scale-[1.015]",
              isLoaded ? "h-auto object-contain opacity-100" : "h-full object-cover opacity-0",
            )}
            onLoad={(event) => {
              setIsLoaded(true);
              if (displaySrc === src) {
                onLoad?.(event);
              }
            }}
            onError={() => {
              if (displaySrc !== src) {
                setDisplaySrc(src);
              } else {
                setIsBroken(true);
              }
            }}
          />
        </button>
      ) : null}
    </div>
  );
});
