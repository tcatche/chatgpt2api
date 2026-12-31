"use client";

import { useBottomRegionMode } from "@/components/shell/bottom-region";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import { Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Download, ImageOff, Plus, Route, Star, Tag, Trash2, X } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useCachedImageSource } from "@/hooks/use-cached-image-source";
import { resolveCachedImage } from "@/lib/image-cache";
import { cn } from "@/lib/utils";

const photoGlass = "rounded-full border border-white/15 bg-neutral-900/65 text-white shadow-lg backdrop-blur-2xl backdrop-saturate-150";
const photoLabel = cn(photoGlass, "inline-flex items-center px-3 py-1.5 text-xs font-medium tabular-nums");
const photoControl = cn(photoGlass, "grid size-10 place-items-center transition-colors hover:bg-neutral-700/80");
const photoAction = "grid size-10 place-items-center rounded-full transition-[background-color,scale] hover:bg-white/15 active:scale-[0.98] sm:size-11";

type LightboxImage = {
  id: string;
  src: string;
  sizeLabel?: string;
  dimensions?: string;
};

type ImageLightboxProps = {
  images: LightboxImage[];
  currentIndex: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onIndexChange: (index: number) => void;
  /** 同会话内上一组图片（上一个生图任务）；不传则不显示上下切换 */
  hasPreviousGroup?: boolean;
  /** 同会话内下一组图片（下一个生图任务） */
  hasNextGroup?: boolean;
  onPreviousGroup?: () => void;
  onNextGroup?: () => void;
  /** 当前组在会话中的位置标签，例如「第 2 / 5 轮」 */
  groupLabel?: string;
  /** 当前这张图是否已收藏；不传则不显示收藏按钮 */
  isFavorite?: (index: number) => boolean;
  onViewSource?: (index: number) => void;
  onToggleFavorite?: (index: number) => void;
  /** 当前这张图已添加的标签；配合 onSetTags 传入时显示标签按钮 */
  getTags?: (index: number) => string[];
  /** 全局可选标签列表 */
  availableTags?: string[];
  /** 当前这张图是否支持编辑标签 */
  canEditTags?: (index: number) => boolean;
  /** 更新当前这张图的标签（新增或删除） */
  onSetTags?: (index: number, nextTags: string[]) => void | Promise<void>;
  /** 打开标签浮层时的回调（用于按需刷新全局标签） */
  onTagPopoverOpen?: (index: number) => void;
  /** 请求删除当前这张图；不传则不显示删除按钮 */
  onRequestDelete?: (index: number) => void;
};

type ImageTransform = {
  scale: number;
  x: number;
  y: number;
};

type TouchPoints = {
  [index: number]: React.Touch;
};

type TouchGesture =
  | {
      type: "swipe";
      startX: number;
      startY: number;
    }
  | {
      type: "pan";
      startX: number;
      startY: number;
      startTransform: ImageTransform;
    }
  | {
      type: "pinch";
      startDistance: number;
      startCenterX: number;
      startCenterY: number;
      startTransform: ImageTransform;
    };

const minScale = 1;
const maxScale = 4;

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function getTouchDistance(touches: TouchPoints) {
  const first = touches[0];
  const second = touches[1];
  return Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY);
}

function getTouchCenter(touches: TouchPoints) {
  const first = touches[0];
  const second = touches[1];
  return {
    x: (first.clientX + second.clientX) / 2,
    y: (first.clientY + second.clientY) / 2,
  };
}

function normalizeTransform(transform: ImageTransform) {
  if (transform.scale <= minScale) {
    return { scale: minScale, x: 0, y: 0 };
  }

  const maxX = window.innerWidth * (transform.scale - 1) * 0.5;
  const maxY = window.innerHeight * (transform.scale - 1) * 0.5;
  return {
    scale: transform.scale,
    x: clamp(transform.x, -maxX, maxX),
    y: clamp(transform.y, -maxY, maxY),
  };
}

export function ImageLightbox({
  images,
  currentIndex,
  open,
  onOpenChange,
  onIndexChange,
  hasPreviousGroup = false,
  hasNextGroup = false,
  onPreviousGroup,
  onNextGroup,
  groupLabel,
  isFavorite,
  onToggleFavorite,
  onViewSource,
  getTags,
  availableTags = [],
  canEditTags,
  onSetTags,
  onTagPopoverOpen,
  onRequestDelete,
}: ImageLightboxProps) {
  const current = images[currentIndex];
  useBottomRegionMode(open && Boolean(current) ? "immersive" : null);
  const gestureRef = useRef<TouchGesture | null>(null);
  const lastTapRef = useRef(0);
  const pendingTransformRef = useRef<ImageTransform | null>(null);
  const rafRef = useRef<number | null>(null);
  const [dialogContainer, setDialogContainer] = useState<HTMLDivElement | null>(null);
  const [tagPopoverOpen, setTagPopoverOpen] = useState(false);
  const [tagInput, setTagInput] = useState("");
  const [transform, setTransform] = useState<ImageTransform>({ scale: 1, x: 0, y: 0 });
  const [isGesturing, setIsGesturing] = useState(false);
  const currentImageSrc = useCachedImageSource(current?.src || "", open && Boolean(current));
  // 切换图片或重新打开时重置加载失败标记
  const [imageBroken, setImageBroken] = useState(false);
  const [loadedDimensions, setLoadedDimensions] = useState<{ src: string; text: string } | null>(null);
  useEffect(() => {
    setImageBroken(false);
  }, [currentImageSrc]);
  const favorited = Boolean(isFavorite?.(currentIndex));
  const currentTags = useMemo(
    () => (getTags ? getTags(currentIndex) : []),
    [getTags, currentIndex],
  );
  const showTagButton = Boolean(onSetTags && (canEditTags ? canEditTags(currentIndex) : true));
  const mergedTagOptions = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const tag of [...availableTags, ...currentTags]) {
      const normalized = tag.trim();
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      list.push(normalized);
    }
    return list;
  }, [availableTags, currentTags]);
  const hasPrev = currentIndex > 0;
  const hasNext = currentIndex < images.length - 1;

  const cancelScheduledTransform = useCallback(() => {
    if (rafRef.current != null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    pendingTransformRef.current = null;
  }, []);

  const scheduleTransform = useCallback((next: ImageTransform) => {
    pendingTransformRef.current = next;
    if (rafRef.current != null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const pending = pendingTransformRef.current;
      pendingTransformRef.current = null;
      if (pending) {
        setTransform(pending);
      }
    });
  }, []);

  const flushScheduledTransform = useCallback(() => {
    if (rafRef.current != null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    const pending = pendingTransformRef.current;
    pendingTransformRef.current = null;
    if (pending) {
      setTransform(pending);
    }
  }, []);

  const resetTransform = useCallback(() => {
    cancelScheduledTransform();
    setTransform({ scale: 1, x: 0, y: 0 });
    setIsGesturing(false);
    gestureRef.current = null;
  }, [cancelScheduledTransform]);

  const goPrev = useCallback(() => {
    if (hasPrev) onIndexChange(currentIndex - 1);
  }, [hasPrev, currentIndex, onIndexChange]);

  const goNext = useCallback(() => {
    if (hasNext) onIndexChange(currentIndex + 1);
  }, [hasNext, currentIndex, onIndexChange]);

  const goPreviousGroup = useCallback(() => {
    if (hasPreviousGroup) onPreviousGroup?.();
  }, [hasPreviousGroup, onPreviousGroup]);

  const goNextGroup = useCallback(() => {
    if (hasNextGroup) onNextGroup?.();
  }, [hasNextGroup, onNextGroup]);

  useEffect(() => {
    resetTransform();
    setTagPopoverOpen(false);
    setTagInput("");
  }, [current?.id, open, resetTransform]);

  useEffect(() => {
    return () => {
      if (rafRef.current != null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!open || tagPopoverOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
        return;
      }
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        goPrev();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        goNext();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        goPreviousGroup();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        goNextGroup();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, tagPopoverOpen, goPrev, goNext, goPreviousGroup, goNextGroup]);

  const handleToggleTagOption = useCallback(
    (tag: string) => {
      if (!onSetTags) return;
      const exists = currentTags.includes(tag);
      const nextTags = exists
        ? currentTags.filter((item) => item !== tag)
        : [...currentTags, tag];
      void onSetTags(currentIndex, nextTags);
    },
    [currentIndex, currentTags, onSetTags],
  );

  const handleAddCustomTag = useCallback(() => {
    if (!onSetTags) return;
    const tag = tagInput.trim();
    if (!tag) return;
    if (tag === "参考图" || tag === "生成图") {
      toast.message("这是系统自动识别的图片分类");
      return;
    }
    if (currentTags.includes(tag)) {
      toast.message("该标签已添加");
      setTagInput("");
      return;
    }
    void onSetTags(currentIndex, [...currentTags, tag]);
    setTagInput("");
  }, [currentIndex, currentTags, onSetTags, tagInput]);

  const handleDownload = useCallback(async () => {
    if (!current) return;
    let downloadSrc = currentImageSrc;
    if (!downloadSrc) {
      try {
        downloadSrc = (await resolveCachedImage(current.src)).src;
      } catch {
        downloadSrc = current.src;
      }
    }
    const link = document.createElement("a");
    link.href = downloadSrc;
    const extension = /\.(webp|jpe?g|png|gif)(?:[?#]|$)/i.exec(current.src)?.[1]?.toLowerCase() || "png";
    link.download = `image-${current.id}.${extension}`;
    link.click();
  }, [current, currentImageSrc]);

  const toggleZoom = useCallback(() => {
    setTransform((currentTransform) =>
      currentTransform.scale > minScale ? { scale: 1, x: 0, y: 0 } : { scale: 2.5, x: 0, y: 0 },
    );
  }, []);

  const handleTouchStart = useCallback(
    (event: React.TouchEvent<HTMLDivElement>) => {
      if (event.touches.length === 2) {
        event.preventDefault();
        const startDistance = getTouchDistance(event.touches);
        if (startDistance < 1) {
          gestureRef.current = null;
          return;
        }
        const center = getTouchCenter(event.touches);
        cancelScheduledTransform();
        setIsGesturing(true);
        gestureRef.current = {
          type: "pinch",
          startDistance,
          startCenterX: center.x,
          startCenterY: center.y,
          startTransform: transform,
        };
        return;
      }

      if (event.touches.length !== 1) {
        gestureRef.current = null;
        return;
      }

      const touch = event.touches[0];
      if (transform.scale > minScale) {
        cancelScheduledTransform();
        setIsGesturing(true);
        gestureRef.current = {
          type: "pan",
          startX: touch.clientX,
          startY: touch.clientY,
          startTransform: transform,
        };
      } else {
        gestureRef.current = {
          type: "swipe",
          startX: touch.clientX,
          startY: touch.clientY,
        };
      }
    },
    [transform, cancelScheduledTransform],
  );

  const handleTouchMove = useCallback(
    (event: React.TouchEvent<HTMLDivElement>) => {
      const gesture = gestureRef.current;
      if (!gesture) return;

      if (gesture.type === "pinch" && event.touches.length === 2) {
        event.preventDefault();
        const targetScale = clamp(
          (getTouchDistance(event.touches) / gesture.startDistance) * gesture.startTransform.scale,
          minScale,
          maxScale,
        );
        const effectiveRatio = targetScale / gesture.startTransform.scale;
        const center = getTouchCenter(event.touches);
        const viewportCenterX = window.innerWidth / 2;
        const viewportCenterY = window.innerHeight / 2;
        const nextX =
          center.x -
          viewportCenterX -
          (gesture.startCenterX - viewportCenterX - gesture.startTransform.x) * effectiveRatio;
        const nextY =
          center.y -
          viewportCenterY -
          (gesture.startCenterY - viewportCenterY - gesture.startTransform.y) * effectiveRatio;
        scheduleTransform(
          normalizeTransform({ scale: targetScale, x: nextX, y: nextY }),
        );
        return;
      }

      if (gesture.type === "pan" && event.touches.length === 1) {
        event.preventDefault();
        const touch = event.touches[0];
        scheduleTransform(
          normalizeTransform({
            scale: gesture.startTransform.scale,
            x: gesture.startTransform.x + touch.clientX - gesture.startX,
            y: gesture.startTransform.y + touch.clientY - gesture.startY,
          }),
        );
        return;
      }

      if (event.touches.length !== 1) {
        gestureRef.current = null;
      }
    },
    [scheduleTransform],
  );

  const handleTouchEnd = useCallback(
    (event: React.TouchEvent<HTMLDivElement>) => {
      flushScheduledTransform();
      setIsGesturing(false);

      const gesture = gestureRef.current;
      gestureRef.current = null;
      if (!gesture) return;

      if (gesture.type !== "swipe" || event.changedTouches.length !== 1) {
        return;
      }

      const touch = event.changedTouches[0];
      const deltaX = touch.clientX - gesture.startX;
      const deltaY = touch.clientY - gesture.startY;
      const now = Date.now();

      if (Math.abs(deltaX) < 10 && Math.abs(deltaY) < 10 && now - lastTapRef.current < 280) {
        event.preventDefault();
        lastTapRef.current = 0;
        toggleZoom();
        return;
      }
      lastTapRef.current = now;

      if (Math.abs(deltaX) < 48 || Math.abs(deltaX) < Math.abs(deltaY) * 1.4) {
        return;
      }

      if (deltaX > 0) {
        goPrev();
      } else {
        goNext();
      }
    },
    [goPrev, goNext, toggleZoom, flushScheduledTransform],
  );

  const handleTouchCancel = useCallback(() => {
    cancelScheduledTransform();
    setIsGesturing(false);
    gestureRef.current = null;
  }, [cancelScheduledTransform]);

  if (!current) return null;

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-[#000000] data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          ref={setDialogContainer}
          className="fixed inset-0 z-50 flex items-center justify-center outline-none"
          onPointerDownOutside={(e) => e.preventDefault()}
        >
          <DialogPrimitive.Title className="sr-only">
            图片预览
          </DialogPrimitive.Title>

          <div className="absolute top-[calc(env(safe-area-inset-top)+1rem)] right-16 left-4 z-10 flex flex-wrap items-center gap-2">
            {groupLabel ? (
              <span className={cn(photoLabel, "hidden sm:inline-flex")}>
                {groupLabel}
              </span>
            ) : null}
            {current.sizeLabel || current.dimensions || (loadedDimensions?.src === currentImageSrc && loadedDimensions.text) ? (
              <span className={photoLabel}>
                {[
                  current.sizeLabel,
                  current.dimensions || (loadedDimensions?.src === currentImageSrc ? loadedDimensions.text : ""),
                ].filter(Boolean).join(" · ")}
              </span>
            ) : null}
            {images.length > 1 ? (
              <span className={photoLabel}>
                {currentIndex + 1} / {images.length}
              </span>
            ) : null}
          </div>

          <div className="absolute top-[calc(env(safe-area-inset-top)+1rem)] right-4 z-20 flex items-center gap-2">
            <DialogPrimitive.Close className={photoControl}>
              <X className="size-4" />
              <span className="sr-only">关闭</span>
            </DialogPrimitive.Close>
          </div>

          {hasPrev && transform.scale <= minScale && (
            <button
              type="button"
              onClick={goPrev}
              className={cn(photoControl, "absolute left-4 z-10")}
              aria-label="上一张"
            >
              <ChevronLeft className="size-5" />
            </button>
          )}

          <div
            className="flex h-full w-full touch-none items-center justify-center overflow-hidden"
            onClick={() => onOpenChange(false)}
            onTouchStart={handleTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
            onTouchCancel={handleTouchCancel}
          >
            {currentImageSrc && !imageBroken ? (
              <img
                src={currentImageSrc}
                alt=""
                className={cn(
                  "max-h-[90vh] max-w-[90vw] object-contain will-change-transform",
                  isGesturing ? "" : "transition-transform duration-150 ease-out",
                  transform.scale > minScale ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in",
                )}
                style={{
                  transform: `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})`,
                }}
                onClick={(e) => e.stopPropagation()}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  toggleZoom();
                }}
                onLoad={(e) => {
                  const { naturalWidth, naturalHeight } = e.currentTarget;
                  if (naturalWidth > 0 && naturalHeight > 0 && currentImageSrc) {
                    setLoadedDimensions({ src: currentImageSrc, text: `${naturalWidth} x ${naturalHeight}` });
                  }
                }}
                onError={() => setImageBroken(true)}
                draggable={false}
              />
            ) : currentImageSrc ? (
              <div className="flex h-[min(50vh,420px)] w-[min(70vw,520px)] flex-col items-center justify-center gap-3 rounded-xl bg-white/10 text-white/60">
                <ImageOff className="size-10" />
                <span className="text-sm">图片已失效或已被删除</span>
              </div>
            ) : (
              <div className="h-[min(70vh,720px)] w-[min(80vw,720px)] animate-pulse rounded-lg bg-white/10" aria-label="正在读取本地图片缓存" />
            )}
          </div>

          {hasNext && transform.scale <= minScale && (
            <button
              type="button"
              onClick={goNext}
              className={cn(photoControl, "absolute right-4 z-10")}
              aria-label="下一张"
            >
              <ChevronRight className="size-5" />
            </button>
          )}

          {hasPreviousGroup && transform.scale <= minScale && (
            <button
              type="button"
              onClick={goPreviousGroup}
              className={cn(photoControl, "absolute bottom-[calc(env(safe-area-inset-bottom)+1.5rem)] left-4 z-10")}
              aria-label="上一个生图任务"
              title="上一个生图任务"
            >
              <ChevronUp className="size-5" />
            </button>
          )}

          {hasNextGroup && transform.scale <= minScale && (
            <button
              type="button"
              onClick={goNextGroup}
              className={cn(photoControl, "absolute bottom-[calc(env(safe-area-inset-bottom)+1.5rem)] right-4 z-10")}
              aria-label="下一个生图任务"
              title="下一个生图任务"
            >
              <ChevronDown className="size-5" />
            </button>
          )}

          <div className={cn(photoGlass, "absolute bottom-[calc(env(safe-area-inset-bottom)+1rem)] left-1/2 z-20 flex -translate-x-1/2 items-center gap-1 p-1 sm:gap-2")}>
            {onViewSource ? (
              <button
                type="button"
                onClick={() => onViewSource(currentIndex)}
                className={photoAction}
                aria-label="查看来源"
                title="查看来源"
              >
                <Route className="size-5" />
              </button>
            ) : null}
            {onToggleFavorite ? (
              <button
                type="button"
                onClick={() => onToggleFavorite(currentIndex)}
                className={cn(
                  photoAction,
                  favorited && "bg-white/15 text-status-warning-dot",
                )}
                aria-label={favorited ? "取消收藏" : "收藏"}
                aria-pressed={favorited}
                title={favorited ? "取消收藏" : "收藏"}
              >
                <Star className={cn("size-5", favorited && "fill-current")} />
              </button>
            ) : null}
            {showTagButton ? (
              <PopoverPrimitive.Root
                open={tagPopoverOpen}
                onOpenChange={(nextOpen) => {
                  setTagPopoverOpen(nextOpen);
                  if (nextOpen) {
                    setTagInput("");
                    onTagPopoverOpen?.(currentIndex);
                  }
                }}
              >
                <PopoverPrimitive.Trigger asChild>
                  <button
                    type="button"
                    className={cn(
                      photoAction,
                      "relative",
                      (currentTags.length > 0 || tagPopoverOpen) && "bg-white/15",
                    )}
                    aria-label={currentTags.length > 0 ? `添加标签（已选 ${currentTags.length} 个）` : "添加标签"}
                    title={currentTags.length > 0 ? `标签（已选 ${currentTags.length} 个）` : "添加标签"}
                  >
                    <Tag className="size-5" />
                    {currentTags.length > 0 ? (
                      <span className="pointer-events-none absolute top-1 right-1 inline-flex min-w-4 items-center justify-center rounded-full bg-white px-1 text-[10px] leading-4 font-semibold text-neutral-900 tabular-nums">
                        {currentTags.length > 9 ? "9+" : currentTags.length}
                      </span>
                    ) : null}
                  </button>
                </PopoverPrimitive.Trigger>
                <PopoverPrimitive.Portal container={dialogContainer ?? undefined}>
                  <PopoverPrimitive.Content
                    side="top"
                    align="center"
                    sideOffset={12}
                    collisionPadding={12}
                    onClick={(e) => e.stopPropagation()}
                    className="z-[60] w-[min(90vw,300px)] rounded-2xl border border-border bg-surface-elevated p-3 text-foreground shadow-float outline-none"
                  >
                    <div className="space-y-2.5">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-medium text-foreground">添加标签</span>
                        <span className="text-[11px] text-muted-foreground">
                          {currentTags.length > 0 ? `已选 ${currentTags.length} 个 · 再点移除` : "点击标签快速添加"}
                        </span>
                      </div>
                      {mergedTagOptions.length > 0 ? (
                        <div className="flex max-h-44 flex-wrap gap-1.5 overflow-y-auto border-b border-border pb-2.5 [scrollbar-width:thin]">
                          {mergedTagOptions.map((tag) => {
                            const active = currentTags.includes(tag);
                            return (
                              <button
                                key={tag}
                                type="button"
                                aria-pressed={active}
                                title={active ? `点击移除标签：${tag}` : `点击添加标签：${tag}`}
                                onClick={() => handleToggleTagOption(tag)}
                                className={cn(
                                  "inline-flex max-w-full cursor-pointer items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors",
                                  active
                                    ? "border-primary bg-primary text-primary-foreground hover:opacity-90"
                                    : "border-border bg-surface text-foreground hover:bg-surface-sunken",
                                )}
                              >
                                {active ? <Check className="size-3 shrink-0" /> : null}
                                <span className="min-w-0 truncate">{tag}</span>
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <p className="border-b border-border pb-2.5 text-xs text-muted-foreground">
                          暂无已有标签，可在下方输入创建
                        </p>
                      )}
                      <div className="flex gap-1.5">
                        <Input
                          value={tagInput}
                          onChange={(e) => setTagInput(e.target.value)}
                          placeholder="输入新标签名"
                          className="h-8 rounded-full text-base md:text-xs"
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                              e.preventDefault();
                              handleAddCustomTag();
                            }
                          }}
                        />
                        <Button
                          type="button"
                          size="icon"
                          variant="outline"
                          aria-label="确认添加标签"
                          className="size-8 shrink-0 rounded-full"
                          onClick={handleAddCustomTag}
                        >
                          <Plus className="size-3.5" />
                        </Button>
                      </div>
                    </div>
                  </PopoverPrimitive.Content>
                </PopoverPrimitive.Portal>
              </PopoverPrimitive.Root>
            ) : null}
            <button
              type="button"
              onClick={() => void handleDownload()}
              className={photoAction}
              aria-label="下载图片"
              title="下载图片"
            >
              <Download className="size-5" />
            </button>
            {onRequestDelete ? (
              <button
                type="button"
                onClick={() => onRequestDelete(currentIndex)}
                className={cn(photoAction, "hover:bg-destructive-bg-hover")}
                aria-label="删除图片"
                title="删除图片"
              >
                <Trash2 className="size-5" />
              </button>
            ) : null}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
