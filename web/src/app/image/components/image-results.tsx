"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Brush, Clock3, Download, Ellipsis, EyeOff, ImageIcon, ImageOff, LoaderCircle, RotateCcw, Sparkles, Star, Trash2 } from "lucide-react";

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
            "absolute top-1.5 right-1.5 flex size-7 items-center justify-center rounded-full bg-black/55 text-white transition hover:bg-black/75",
            !current && "sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100 sm:data-[state=open]:opacity-100",
          )}>
          {current ? <ImageIcon className="size-3.5" /> : <Ellipsis className="size-4" />}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-44 rounded-xl border-stone-200 p-1.5">
        <button type="button" onClick={() => {
          setOpen(false);
          void onCardChange(conversationId, { cover: current ? "" : imageKey });
        }} className="flex h-9 w-full items-center gap-2 rounded-lg px-2 text-sm hover:bg-stone-100">
          <ImageIcon className="size-4" />{current ? "恢复默认封面" : "设为会话封面"}
        </button>
      </PopoverContent>
    </Popover>
  );
}

type ImageResultsProps = CoverActions & {
  turns: ImageTurn[];
  initialTurnId?: string;
  keepFromTurnId?: string;
  selectedConversation: ImageConversation | null;
  onOpenLightbox: (group: ImageLightboxGroup) => void;
  onContinueEdit: (conversationId: string, image: StoredImage | StoredReferenceImage) => void;
  onAnnotateImage: (conversationId: string, image: StoredImage, source: string) => void;
  onDeletePrompt: (conversationId: string, turnId: string) => void;
  onReuseTurnConfig: (conversationId: string, turnId: string) => void | Promise<void>;
  onRegenerateTurn: (conversationId: string, turnId: string) => void | Promise<void>;
  onRetryImage: (conversationId: string, turnId: string, imageId: string) => void | Promise<void>;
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
  return <div className="px-3 py-2.5 text-[10px] text-stone-400 sm:text-[11px]">{formatElapsed(seconds)}</div>;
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
  onReuseTurnConfig: (conversationId: string, turnId: string) => void | Promise<void>;
  onRegenerateTurn: (conversationId: string, turnId: string) => void | Promise<void>;
  onRetryImage: (conversationId: string, turnId: string, imageId: string) => void | Promise<void>;
  onDismissErrors: (conversationId: string, turnId: string) => void | Promise<void>;
  onToggleFavorite: (url: string) => void | Promise<void>;
  onUpdateImageDimensions: (id: string, width: number, height: number) => void;
  formatConversationTime: (value: string) => string;
};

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
  onReuseTurnConfig,
  onRegenerateTurn,
  onRetryImage,
  onDismissErrors,
  onToggleFavorite,
  onUpdateImageDimensions,
  formatConversationTime,
}: ImageTurnCardProps) {
  const referenceLightboxImages = useMemo(() => buildTurnLightboxImages(turn, "references"), [turn]);
  const successfulTurnImages = useMemo(() => buildTurnLightboxImages(turn, "results"), [turn]);
  const isTurnInProgress = turn.status === "queued" || turn.status === "generating";
  const aspectRatio = useMemo(() => resolveAspectRatio(turn.ratio, turn.size), [turn.ratio, turn.size]);

  return (
    <div
      className="flex flex-col gap-3 sm:gap-4"
      data-turn-id={turn.id}
      style={{ contentVisibility: "auto", containIntrinsicSize: "auto 380px" }}
    >
      {!turn.promptDeleted ? (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-stone-400">
            <span className="font-medium text-stone-500">第 {turnIndex + 1} 轮</span>
            <span>{turn.mode === "edit" ? "编辑图" : "文生图"}</span>
            <span className={cn(turn.status === "queued" && "font-medium text-amber-600")}>
              {getTurnStatusLabel(turn.status)}
            </span>
            <span>{formatConversationTime(turn.createdAt)}</span>
          </div>
          <div className="whitespace-pre-line break-words text-left text-[14px] leading-6 text-stone-900 sm:text-[15px] sm:leading-7">{turn.prompt}</div>
        </div>
      ) : null}

      {!turn.resultsDeleted ? (
        <div className="flex justify-start">
          <div className="w-full p-1">
            {turn.referenceImages.length > 0 ? (
              <div className="mb-5 flex flex-col items-start">
                <div className="mb-3 text-[11px] font-medium uppercase tracking-wide text-stone-400">本轮参考图</div>
                <div className="flex flex-wrap justify-start gap-3">
                  {turn.referenceImages.map((image, index) => (
                    <div data-image-key={`reference:${index}`} key={`${turn.id}-${image.name}-${index}`} className="flex flex-col items-start gap-2">
                      <div className="group relative size-24">
                        <button
                          type="button"
                          onClick={() => onOpenLightbox({ turnId: turn.id, kind: "references", images: referenceLightboxImages, index })}
                          className="group relative h-24 w-24 overflow-hidden rounded-xl bg-stone-100/60 text-left ring-1 ring-stone-200/70 transition hover:ring-stone-300"
                          aria-label={`预览参考图 ${image.name || index + 1}`}
                        >
                          <ReferenceThumb
                            src={image.url || image.dataUrl || ""}
                            alt={image.name || `参考图 ${index + 1}`}
                          />
                        </button>
                        <CoverMenu conversationId={conversationId} imageKey={`reference:${index}:${turn.id}`}
                          cover={cover} onCardChange={onCardChange} />
                      </div>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="rounded-full text-[11px] text-stone-500 hover:bg-stone-100 hover:text-stone-900"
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
                        className="group relative h-24 w-24 overflow-hidden rounded-xl bg-stone-200/70 bg-[length:12px_12px] bg-[linear-gradient(45deg,#d6d3d1_25%,transparent_25%,transparent_75%,#d6d3d1_75%),linear-gradient(45deg,#d6d3d1_25%,transparent_25%,transparent_75%,#d6d3d1_75%)] bg-[position:0_0,6px_6px] text-left ring-1 ring-stone-200 transition hover:ring-stone-300"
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
                      <span className="text-[11px] text-stone-500">标注遮罩 · 透明处重绘</span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-2 sm:gap-5 xl:grid-cols-3">
              {turn.images.map((image, index) => {
                const imageSrc = image.status === "success" ? getStoredImageSrc(image) : "";
                if (image.status === "success" && imageSrc) {
                  const currentIndex = successfulTurnImages.findIndex((item) => item.id === image.id);
                  const sizeLabel = image.b64_json ? formatBase64ImageSize(image.b64_json) : "";
                  const dimensions = imageDimensions.get(image.id);
                  const imageMeta = [sizeLabel, dimensions].filter(Boolean).join(" · ");
                  const imageUrl = image.url || "";
                  const favorited = imageUrl ? Boolean(favoriteUrls[imageUrl]) : false;

                  return (
                    <div
                      key={image.id}
                      data-image-key={`result:${image.id}`}
                      className="group relative overflow-hidden rounded-2xl bg-white ring-1 ring-stone-200/70 transition hover:ring-stone-300/90 hover:shadow-[0_10px_40px_-24px_rgba(15,23,42,0.35)]"
                    >
                      <LazyImage
                        src={imageSrc}
                        alt={`Generated result ${index + 1}`}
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
                      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 border-t border-stone-100 px-3 py-2.5 text-[10px] sm:text-[11px]">
                        <div data-slot="image-result-meta" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-stone-400">
                          <span className="font-medium text-stone-500">结果 {index + 1}</span>
                          {image.durationMs != null ? <span className="whitespace-nowrap">{formatDuration(image.durationMs)}</span> : null}
                          {imageMeta ? <span className="whitespace-nowrap">{imageMeta}</span> : null}
                        </div>
                        <div data-slot="image-result-actions" className="flex items-center gap-0.5">
                          {imageUrl ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              className={cn(
                                "h-7 w-7 rounded-lg px-0 text-[11px] hover:bg-stone-100 sm:w-fit sm:px-2",
                                favorited ? "bg-amber-50 text-amber-600 hover:bg-amber-100" : "text-stone-500 hover:text-stone-900",
                              )}
                              onClick={() => void onToggleFavorite(imageUrl)}
                              title={favorited ? "取消收藏" : "收藏"}
                              aria-label={favorited ? "取消收藏" : "收藏"}
                              aria-pressed={favorited}
                            >
                              <Star className={cn("size-3", favorited && "fill-amber-500 text-amber-500")} />
                              <span className="hidden sm:inline">{favorited ? "已收藏" : "收藏"}</span>
                            </Button>
                          ) : null}
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 w-7 rounded-lg px-0 text-[11px] text-stone-500 hover:bg-stone-100 hover:text-stone-900 sm:w-fit sm:px-2"
                            onClick={() => onAnnotateImage(
                              conversationId,
                              image,
                              getImmediateCachedImageSource(imageSrc) || imageSrc,
                            )}
                            title="编辑"
                            aria-label="编辑"
                          >
                            <Brush className="size-3" />
                            <span className="hidden sm:inline">编辑</span>
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 w-7 rounded-lg px-0 text-[11px] text-stone-500 hover:bg-stone-100 hover:text-stone-900 sm:w-fit sm:px-2"
                            onClick={() => onContinueEdit(conversationId, image)}
                            title="引用"
                            aria-label="引用"
                          >
                            <Sparkles className="size-3" />
                            <span className="hidden sm:inline">引用</span>
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 w-7 rounded-lg px-0 text-[11px] text-stone-500 hover:bg-stone-100 hover:text-stone-900 sm:w-fit sm:px-2"
                            onClick={() => void downloadStoredImage(image, index)}
                            title="下载"
                            aria-label="下载"
                          >
                            <Download className="size-3" />
                            <span className="hidden sm:inline">下载</span>
                          </Button>
                        </div>
                      </div>
                    </div>
                  );
                }

                if (image.status === "error") {
                  const isRemoved = Boolean(image.removed);
                  return (
                    <div key={image.id} className="overflow-hidden rounded-2xl bg-white ring-1 ring-stone-200/70">
                      <div
                        className={cn(
                          "overflow-hidden border-b",
                          isRemoved ? "border-stone-100 bg-stone-50" : "border-rose-100 bg-rose-50",
                        )}
                        style={{ aspectRatio }}
                      >
                        <div
                          className={cn(
                            "flex h-full min-h-16 flex-col items-center justify-center gap-1.5 px-2 py-2 text-center text-[11px] leading-4 sm:gap-3 sm:px-6 sm:py-8 sm:text-sm sm:leading-6",
                            isRemoved ? "text-stone-500" : "text-rose-600",
                          )}
                        >
                          <p className="font-medium">图片 {index + 1}/{turn.images.length}</p>
                          <span className="line-clamp-2 sm:line-clamp-none" title={image.error}>
                            {image.errorCode === "timeout" || (!image.errorCode && image.error?.includes("超时"))
                              ? "生成超时，重新生成可能再次消耗额度"
                              : image.error || "生成失败"}
                          </span>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => void onRetryImage(conversationId, turn.id, image.id)}
                              className={cn(
                                "rounded-full px-2 py-1 text-[10px] font-medium shadow-sm transition sm:px-3 sm:text-xs",
                                isRemoved
                                  ? "bg-white text-stone-600 hover:bg-stone-100"
                                  : "bg-white text-rose-600 hover:bg-rose-100",
                              )}
                            >
                              {isRemoved ? "再次生成" : "重新生成这一张"}
                            </button>
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center justify-between gap-2 px-3 py-2.5 text-[10px] sm:text-[11px]">
                        <div className="min-w-0 flex items-center gap-2 text-stone-400">
                          <span className="font-medium text-stone-500">结果 {index + 1}</span>
                          {image.durationMs != null ? <span>{formatDuration(image.durationMs)}</span> : null}
                        </div>
                      </div>
                    </div>
                  );
                }

                const imageTaskStatus = image.taskStatus || (turn.status === "queued" ? "queued" : "running");
                const imageStatusLabel = imageTaskStatus === "queued" ? "排队中" : getProgressLabel(image.progress);
                const showElapsed = imageTaskStatus === "running" && image.elapsedSecs != null;
                return (
                  <div key={image.id} className="overflow-hidden rounded-2xl bg-white ring-1 ring-stone-200/70">
                    <div
                      className="relative overflow-hidden border-b border-stone-100 bg-stone-50"
                      style={{ aspectRatio }}
                    >
                      <div className="flex h-full flex-col items-center justify-center gap-1.5 px-2 py-3 text-center text-stone-500 sm:gap-3 sm:px-6 sm:py-8">
                        <div className="rounded-full bg-white p-2 shadow-sm sm:p-3">
                          {imageTaskStatus === "queued" ? (
                            <Clock3 className="size-4 sm:size-5" />
                          ) : (
                            <LoaderCircle className="size-4 animate-spin sm:size-5" />
                          )}
                        </div>
                        <p className="text-[11px] font-medium leading-4 sm:text-sm">
                          图片 {index + 1}/{turn.images.length}
                        </p>
                        <p className="text-[10px] leading-4 text-stone-400 sm:text-xs">
                          {imageStatusLabel}
                        </p>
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

            <div className="mt-4 flex flex-wrap items-center gap-1.5 text-[11px] text-stone-500 sm:gap-2 sm:text-xs">
              <span className="rounded-full bg-stone-100/80 px-3 py-1">{turn.count} 张</span>
              <span className="rounded-full bg-stone-100/80 px-3 py-1">{turn.model}</span>
              <span
                className={cn(
                  "rounded-full px-3 py-1",
                  turn.status === "queued" ? "bg-amber-50 text-amber-700" : "bg-stone-100/80",
                )}
              >
                {getTurnStatusLabel(turn.status)}
              </span>
              <span className="ml-auto flex items-center gap-0.5">
                <button
                  type="button"
                  onClick={() => void onReuseTurnConfig(conversationId, turn.id)}
                  className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-stone-500 transition hover:bg-stone-100 hover:text-stone-900"
                  title="复用配置"
                  aria-label="复用配置"
                >
                  <Sparkles className="size-3" />
                  <span className="hidden sm:inline">复用配置</span>
                </button>
                <button
                  type="button"
                  onClick={() => void onRegenerateTurn(conversationId, turn.id)}
                  className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-stone-500 transition hover:bg-stone-100 hover:text-stone-900"
                  title="全部重新生成"
                  aria-label="全部重新生成"
                >
                  <RotateCcw className="size-3" />
                  <span className="hidden sm:inline">全部重新生成</span>
                </button>
                {/* 生成中的轮次先不给删除入口，等出结果再操作 */}
                {!isTurnInProgress ? (
                  <button
                    type="button"
                    onClick={() => onDeletePrompt(conversationId, turn.id)}
                    className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-stone-400 transition hover:bg-rose-50 hover:text-rose-500"
                    aria-label="删除本轮"
                    title="删除本轮"
                  >
                    <Trash2 className="size-3" />
                    <span className="hidden sm:inline">删除本轮</span>
                  </button>
                ) : null}
              </span>
            </div>

            {turn.status === "error" && turn.error ? (
              <div className="mt-4 flex items-center justify-between border-l-2 border-amber-300 bg-amber-50/70 px-4 py-3 text-sm leading-6 text-amber-700">
                <span>{turn.error}</span>
                <button
                  type="button"
                  onClick={() => void onDismissErrors(conversationId, turn.id)}
                  className="ml-3 inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-100 px-2.5 py-1 text-[11px] font-medium text-amber-700 transition hover:bg-amber-200 hover:text-amber-900"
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
  onReuseTurnConfig,
  onRegenerateTurn,
  onRetryImage,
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

  const updateImageDimensions = useCallback((id: string, width: number, height: number) => {
    const dimensions = formatImageDimensions(width, height);
    // 使用模块级缓存，不触发 React 重渲染，消除级联重渲染
    if (imageDimensions.get(id) !== dimensions) {
      imageDimensions.set(id, dimensions);
    }
  }, []);

  if (!selectedConversation) {
    return (
      <div className="flex h-full min-h-[260px] items-center justify-center text-center sm:min-h-[420px]">
        <div className="w-full max-w-4xl">
          <h1
            className="text-2xl font-semibold tracking-tight text-stone-950 sm:text-3xl md:text-5xl"
            style={{
              fontFamily: '"Palatino Linotype","Book Antiqua","URW Palladio L","Times New Roman",serif',
            }}
          >
            Turn ideas into images
          </h1>
          <p
            className="mx-auto mt-3 max-w-[280px] text-sm italic tracking-[0.01em] text-stone-500 sm:mt-4 sm:max-w-none sm:text-[15px]"
            style={{
              fontFamily: '"Palatino Linotype","Book Antiqua","URW Palladio L","Times New Roman",serif',
            }}
          >
            在同一窗口里保留本地历史与任务状态，并从已有结果图继续发起新的无状态编辑。
          </p>
        </div>
      </div>
    );
  }

  if (turns.length === 0) {
    return <p className="py-12 text-center text-sm text-stone-400">当前筛选下没有图片</p>;
  }
  // 浏览历史时保留已展开的首轮，避免尾部追加任务把顶部的轮次挤出渲染范围。
  const keepIndex = keepFromTurnId ? turns.findIndex((turn) => turn.id === keepFromTurnId) : -1;
  const defaultStart = Math.max(0, turns.length - visibleTurnCount);
  const hiddenTurnCount = keepIndex < 0 ? defaultStart : Math.min(defaultStart, keepIndex);
  const visibleTurns = turns.slice(hiddenTurnCount);

  return (
    <div className="mx-auto flex w-full max-w-[980px] flex-col gap-6 sm:gap-10">
      {hiddenTurnCount > 0 ? (
        <div className="flex justify-center pt-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="rounded-full border-stone-200 bg-white px-4 text-xs text-stone-600 shadow-none hover:bg-stone-50"
            onClick={() => setVisibleTurnCount(visibleTurns.length + LOAD_MORE_TURNS_STEP)}
          >
            加载更早的 {Math.min(LOAD_MORE_TURNS_STEP, hiddenTurnCount)} 轮（还有 {hiddenTurnCount} 轮）
          </Button>
        </div>
      ) : null}
      {visibleTurns.map((turn, offset) => (
        <ImageTurnCard
          key={turn.id}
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
          onReuseTurnConfig={onReuseTurnConfig}
          onRegenerateTurn={onRegenerateTurn}
          onRetryImage={onRetryImage}
          onDismissErrors={onDismissErrors}
          onToggleFavorite={onToggleFavorite}
          onUpdateImageDimensions={updateImageDimensions}
          formatConversationTime={formatConversationTime}
        />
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

const ReferenceThumb = memo(function ReferenceThumb({ src, alt }: { src: string; alt: string }) {
  const thumbSrc = useMemo(() => getImageThumbnailUrl(src), [src]);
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
      className="absolute inset-0 h-full w-full object-cover transition duration-200 group-hover:scale-[1.02]"
      onError={() => {
        if (displaySrc !== src) setDisplaySrc(src);
      }}
    />
  );
});

const LazyImage = memo(function LazyImage({ src, alt, aspectRatio, className, onLoad, onOpen }: {
  src: string;
  alt: string;
  aspectRatio: string;
  className: string;
  onLoad?: (event: React.SyntheticEvent<HTMLImageElement>) => void;
  onOpen?: () => void;
}) {
  const thumbSrc = useMemo(() => getImageThumbnailUrl(src), [src]);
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
        <div className={cn("flex h-full w-full flex-col items-center justify-center gap-1.5 bg-stone-100 text-stone-400", className)}>
          <ImageOff className="size-5" />
          <span className="text-[11px]">图片已失效</span>
        </div>
      </div>
    );
  }

  return (
    <div ref={imgRef} className="relative w-full bg-stone-100" style={!isLoaded ? { aspectRatio } : undefined}>
      {!isLoaded ? (
        <div className="pointer-events-none absolute inset-0 animate-pulse bg-stone-100" />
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
              "block w-full transition duration-200 group-hover:brightness-90",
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
