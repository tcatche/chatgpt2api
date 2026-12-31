"use client";
import Link from "next/link";
import { WorkspaceMenu } from "@/components/shell/mobile-tab-bar";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { Images, ListOrdered } from "lucide-react";
import { ArrowUp, Brush, ChevronDown, ImagePlus, Info, LoaderCircle, Plus, RectangleHorizontal, RectangleVertical, Square, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type CSSProperties, type DragEvent, type RefObject } from "react";

import { ImageLightbox } from "@/components/image-lightbox";
import { getImageThumbnailUrl } from "@/components/image-thumbnail";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import type { ImageModel } from "@/lib/api";
import type { StoredReferenceImage } from "@/store/image-conversations";
import { cn } from "@/lib/utils";

export function splitBatchPrompts(value: string) {
  return value.split(/[|]{3,}|｜{3,}/).map((item) => item.trim()).filter(Boolean);
}

type ImageComposerProps = {
  isAdmin: boolean;
  editing: boolean;
  onEditingChange: (value: boolean) => void;
  onExpand: () => void;
  prompt: string;
  imageCount: string;
  imageRatio: string;
  imageTier: string;
  imageWidth: string;
  imageHeight: string;
  imageQuality: string;
  imageModel: ImageModel;
  imageModels: ImageModel[];
  referenceImages: StoredReferenceImage[];
  maskImages: StoredReferenceImage[];
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  fileInputRef: RefObject<HTMLInputElement | null>;
  onPromptChange: (value: string) => void;
  onImageCountChange: (value: string) => void;
  onImageRatioChange: (value: string) => void;
  onImageTierChange: (value: string) => void;
  onImageWidthChange: (value: string) => void;
  onImageHeightChange: (value: string) => void;
  onImageQualityChange: (value: string) => void;
  onImageModelChange: (value: ImageModel) => void;
  submitting?: boolean;
  onSubmit: () => boolean | void | Promise<boolean | void>;
  onReferenceImageChange: (files: File[]) => void | Promise<void>;
  onRemoveReferenceImage: (index: number) => void;
  onOpenSketch: () => void;
};

const imageFileNamePattern = /\.(avif|bmp|gif|heic|heif|ico|jpe?g|png|svg|tiff?|webp)$/i;

function isImageFile(file: File) {
  return file.type.startsWith("image/") || (!file.type && imageFileNamePattern.test(file.name));
}

function hasDraggedImages(dataTransfer: DataTransfer) {
  const items = Array.from(dataTransfer.items || []);
  if (items.length > 0) {
    return items.some((item) => item.kind === "file" && (item.type.startsWith("image/") || !item.type));
  }
  return Array.from(dataTransfer.files || []).some(isImageFile);
}

function getDraggedImageFiles(dataTransfer: DataTransfer) {
  return Array.from(dataTransfer.files || []).filter(isImageFile);
}

export const qualityOptions = [
  { value: "auto", label: "自动" },
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
  { value: "xhigh", label: "超高" },
  { value: "max", label: "最高" },
];
export const aspectOptions = [
  { ratio: "1:1", tier: "1k", width: "1024", height: "1024", label: "1:1", icon: Square },
  { ratio: "2:3", tier: "1k", width: "1024", height: "1536", label: "2:3", icon: RectangleVertical },
  { ratio: "3:2", tier: "1k", width: "1536", height: "1024", label: "3:2", icon: RectangleHorizontal },
  { ratio: "3:4", tier: "1k", width: "1024", height: "1365", label: "3:4", icon: RectangleVertical },
  { ratio: "4:3", tier: "1k", width: "1365", height: "1024", label: "4:3", icon: RectangleHorizontal },
  { ratio: "9:16", tier: "1k", width: "1088", height: "1920", label: "9:16", icon: RectangleVertical },
  { ratio: "16:9", tier: "1k", width: "1920", height: "1088", label: "16:9", icon: RectangleHorizontal },
  { ratio: "1:1", tier: "2k", width: "2048", height: "2048", label: "1:1(2k)", icon: Square },
  { ratio: "16:9", tier: "2k", width: "2560", height: "1440", label: "16:9(2k)", icon: RectangleHorizontal },
  { ratio: "9:16", tier: "2k", width: "1440", height: "2560", label: "9:16(2k)", icon: RectangleVertical },
  { ratio: "16:9", tier: "4k", width: "3840", height: "2160", label: "16:9(4k)", icon: RectangleHorizontal },
  { ratio: "9:16", tier: "4k", width: "2160", height: "3840", label: "9:16(4k)", icon: RectangleVertical },
  { ratio: "auto", tier: "auto", width: "1024", height: "1024", label: "auto", icon: null },
];
const countOptions = Array.from({ length: 10 }, (_, index) => String(index + 1));

/** 按「比例 + 档位」查预设尺寸，恢复参数时用它保证宽高和比例一致。 */
export function resolveSizePreset(ratio: string, tier: string) {
  const matched = aspectOptions.find((option) => option.ratio === ratio && option.tier === tier);
  return matched ? { width: matched.width, height: matched.height } : null;
}

// 输入框可拖动调高：最小 56px（移动端省空间），最大不超过视口的一半
const COMPOSER_MIN_HEIGHT = 56;
const COMPOSER_HEIGHT_STORAGE_KEY = "chatgpt2api:image_composer_height";
function clampComposerHeight(value: number) {
  const max = typeof window === "undefined" ? 480 : Math.max(COMPOSER_MIN_HEIGHT, Math.round(window.innerHeight * 0.5));
  return Math.min(max, Math.max(COMPOSER_MIN_HEIGHT, Math.round(value)));
}

export function ImageComposer({
  isAdmin, editing: isMobileExpanded, onEditingChange: setIsMobileExpanded, onExpand,
  prompt,
  imageCount,
  imageRatio,
  imageTier,
  imageWidth,
  imageHeight,
  imageQuality,
  imageModel,
  imageModels,
  referenceImages,
  maskImages,
  textareaRef,
  fileInputRef,
  onPromptChange,
  onImageCountChange,
  onImageRatioChange,
  onImageTierChange,
  onImageWidthChange,
  onImageHeightChange,
  onImageQualityChange,
  onImageModelChange,
  submitting = false,
  onSubmit,
  onReferenceImageChange,
  onRemoveReferenceImage,
  onOpenSketch,
}: ImageComposerProps) {
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState(0);
  const [isSizeMenuOpen, setIsSizeMenuOpen] = useState(false);
  const [isDraggingImage, setIsDraggingImage] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const prompts = useMemo(() => splitBatchPrompts(prompt), [prompt]);
  const composerCardRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 640px)");
    const sync = () => setIsMobileExpanded(!desktop.matches && document.activeElement === textareaRef.current);
    desktop.addEventListener("change", sync);
    return () => desktop.removeEventListener("change", sync);
  }, [setIsMobileExpanded, textareaRef]);
  const [textareaHeight, setTextareaHeight] = useState<number>(() => {
    if (typeof window === "undefined") {
      return COMPOSER_MIN_HEIGHT;
    }
    const stored = Number(window.localStorage.getItem(COMPOSER_HEIGHT_STORAGE_KEY));
    return Number.isFinite(stored) && stored >= COMPOSER_MIN_HEIGHT ? stored : COMPOSER_MIN_HEIGHT;
  });
  const resizeStateRef = useRef<{ startY: number; startHeight: number } | null>(null);
  const lightboxImages = useMemo(
    () => [
      ...referenceImages.map((image, index) => ({ id: `${image.name}-${index}`, src: image.url || image.dataUrl || "" })),
      ...maskImages.map((image, index) => ({ id: `mask-${image.name}-${index}`, src: image.url || image.dataUrl || "" })),
    ],
    [referenceImages, maskImages],
  );
  const modelOptions = useMemo(
    () => imageModels.map((model) => ({ value: model, label: model })),
    [imageModels],
  );
  const qualityLabel = qualityOptions.find((option) => option.value === imageQuality)?.label || "自动";
  // 宽高是可手改的，和当前比例档位的预设不一致时直接显示真实尺寸，避免「界面写 9:16、实际出 1:1」
  const ratioPreset = resolveSizePreset(imageRatio, imageTier);
  const sizeMismatch = ratioPreset
    ? ratioPreset.width !== imageWidth || ratioPreset.height !== imageHeight
    : false;
  const ratioLabel =
    imageRatio === "auto" ? "auto" : sizeMismatch ? `${imageWidth}×${imageHeight}` : `${imageRatio}(${imageTier})`;
  const imageSizeLabel = `${qualityLabel} · ${ratioLabel} · ${imageCount || 1} 张`;
  const selectedModelLabel = modelOptions.find((option) => option.value === imageModel)?.label || imageModel;
  const isCodexModel = imageModel.toLowerCase().includes("codex");
  const supportsExtendedQuality = imageModel.toLowerCase().includes("image-2.5");
  const visibleQualityOptions = supportsExtendedQuality
    ? qualityOptions
    : qualityOptions.filter((option) => option.value !== "xhigh" && option.value !== "max");

  useEffect(() => {
    if (!supportsExtendedQuality && (imageQuality === "xhigh" || imageQuality === "max")) {
      onImageQualityChange("auto");
    }
  }, [imageQuality, onImageQualityChange, supportsExtendedQuality]);


  const handleTextareaPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const imageFiles = Array.from(event.clipboardData.files).filter((file) => file.type.startsWith("image/"));
    if (imageFiles.length === 0) {
      return;
    }

    event.preventDefault();
    void onReferenceImageChange(imageFiles);
  };

  // 拖拽输入框下沿调整高度：鼠标和触摸共用一套逻辑
  const handleResizeMove = (clientY: number) => {
    const state = resizeStateRef.current;
    if (!state) return;
    setTextareaHeight(clampComposerHeight(state.startHeight + (state.startY - clientY)));
  };

  const handleResizeEnd = () => {
    if (!resizeStateRef.current) return;
    resizeStateRef.current = null;
    document.body.style.removeProperty("cursor");
    document.body.style.removeProperty("user-select");
    setTextareaHeight((current) => {
      const next = clampComposerHeight(current);
      if (typeof window !== "undefined") {
        window.localStorage.setItem(COMPOSER_HEIGHT_STORAGE_KEY, String(next));
      }
      return next;
    });
  };

  useEffect(() => {
    const onMouseMove = (event: MouseEvent) => handleResizeMove(event.clientY);
    const onTouchMove = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (touch) handleResizeMove(touch.clientY);
    };
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", handleResizeEnd);
    window.addEventListener("touchmove", onTouchMove, { passive: true });
    window.addEventListener("touchend", handleResizeEnd);
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", handleResizeEnd);
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("touchend", handleResizeEnd);
    };
  }, []);

  const handleResizeStart = (event: React.MouseEvent | React.TouchEvent) => {
    const clientY = "touches" in event ? event.touches[0]?.clientY : event.clientY;
    if (clientY == null) return;
    event.preventDefault();
    resizeStateRef.current = { startY: clientY, startHeight: textareaHeight };
    document.body.style.cursor = "ns-resize";
    document.body.style.userSelect = "none";
  };

  const handleComposerDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedImages(event.dataTransfer)) {
      return;
    }

    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setIsSizeMenuOpen(false);
    setIsDraggingImage(true);
  };

  const handleComposerDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedImages(event.dataTransfer)) {
      return;
    }

    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setIsDraggingImage(true);
  };

  const handleComposerDragLeave = (event: DragEvent<HTMLDivElement>) => {
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) {
      return;
    }
    setIsDraggingImage(false);
  };

  const handleComposerDrop = (event: DragEvent<HTMLDivElement>) => {
    const imageFiles = getDraggedImageFiles(event.dataTransfer);
    if (event.dataTransfer.files.length > 0 || imageFiles.length > 0) {
      event.preventDefault();
      event.stopPropagation();
    }

    setIsDraggingImage(false);
    if (imageFiles.length === 0) {
      return;
    }

    void onReferenceImageChange(imageFiles);
  };

  // 移动端点击输入区外任意位置自动失焦并折叠回单行胶囊
  useEffect(() => {
    if (!isMobileExpanded) {
      return;
    }
    const handleOutsidePointerDown = (event: PointerEvent) => {
      if (typeof window !== "undefined" && window.innerWidth >= 640) {
        return;
      }
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }
      if (
        composerCardRef.current?.contains(target) ||
        target.closest('[data-radix-popper-content-wrapper], [role="dialog"], [data-slot="select-content"], [data-slot="select-trigger"]')
      ) {
        return;
      }
      setIsSizeMenuOpen(false);
      setIsMobileExpanded(false);
      textareaRef.current?.blur();
    };
    window.addEventListener("pointerdown", handleOutsidePointerDown, true);
    return () => {
      window.removeEventListener("pointerdown", handleOutsidePointerDown, true);
    };
  }, [isMobileExpanded, textareaRef, setIsMobileExpanded]);

  const showMobileExpanded = isMobileExpanded || isSizeMenuOpen || isDraggingImage;
  const attachmentCount = referenceImages.length + maskImages.length;

  const handleComposerSubmit = async () => {
    if (submitting) return;
    const submitted = await onSubmit();
    if (submitted !== false) {
      setIsSizeMenuOpen(false);
      setIsMobileExpanded(false);
      textareaRef.current?.blur();
    }
  };

  const firstAttachment = referenceImages[0] ?? maskImages[0];
  const firstAttachmentRaw = firstAttachment?.url || firstAttachment?.dataUrl || "";
  const firstAttachmentThumb = firstAttachment
    ? getImageThumbnailUrl(firstAttachmentRaw, firstAttachment.thumbnailUrl)
    : "";
  return (
    <div className="relative flex shrink-0 justify-center sm:px-4 sm:pb-4">
      {!showMobileExpanded && (
        <div className="apple-nav flex h-[calc(58px+env(safe-area-inset-bottom))] w-full min-w-0 items-center gap-2 border-t border-b-0 border-border px-3 pb-[env(safe-area-inset-bottom)] whitespace-nowrap sm:hidden">
          {isAdmin && <WorkspaceMenu creation />}
          <button onClick={onExpand} className="flex h-10 min-w-0 flex-1 items-center gap-2 rounded-full bg-surface-sunken/80 px-4 text-left text-sm transition-colors hover:bg-surface-sunken">
            {attachmentCount ? (
              <img
                alt="草稿参考图"
                src={firstAttachmentThumb}
                onError={(event) => {
                  if (firstAttachmentRaw && event.currentTarget.getAttribute("src") !== firstAttachmentRaw) {
                    event.currentTarget.src = firstAttachmentRaw;
                  }
                }}
                className="size-7 shrink-0 rounded-lg object-cover"
              />
            ) : <Plus className="size-4 shrink-0" />}
            <span className={cn("truncate", !prompt && "text-muted-foreground")}>
              {prompts.length > 1 ? `已输 ${prompts.length} 条` : prompt || (attachmentCount ? `已附 ${attachmentCount} 张图` : "描述画面")}
            </span>
          </button>
          {isAdmin && (
            <Link href="/image-manager" className="flex w-11 flex-col items-center gap-1 text-xs text-muted-foreground"><Images className="size-5" />图库</Link>
          )}
        </div>
      )}
      <Dialog open={batchOpen} onOpenChange={setBatchOpen}>
        <DialogContent className="flex max-h-[88dvh] w-[min(92vw,896px)] flex-col gap-3">
          <DialogHeader><DialogTitle>批量编辑 · {prompts.length} 条</DialogTitle></DialogHeader>
          <div className="grid min-h-0 gap-3 sm:grid-cols-2">
            <Textarea aria-label="批量提示词" placeholder="用 ||| 分隔每条提示词" className="h-[30dvh] resize-none overflow-y-auto text-base sm:h-[54dvh]" value={prompt} onChange={(e) => onPromptChange(e.target.value)} />
            <ol className="max-h-[25dvh] space-y-2 overflow-y-auto rounded-2xl bg-surface-sunken/60 p-3 text-sm sm:max-h-[54dvh]">
              {prompts.map((item, index) => <li key={index} className="flex gap-2 whitespace-pre-wrap [overflow-wrap:anywhere]"><span className="font-mono text-muted-foreground">{index + 1}.</span>{item}</li>)}
            </ol>
          </div>
          <div className="flex justify-between">
            <Button variant="outline" onClick={() => onPromptChange(prompt.split(/\r?\n/).filter((line) => line.trim()).join("\n"))}>清理空行</Button>
            <Button onClick={() => setBatchOpen(false)}>完成</Button>
          </div>
        </DialogContent>
      </Dialog>
      <div ref={composerCardRef} className={cn("liquid-dock relative w-full min-w-0 max-w-[840px] rounded-[26px] p-3.5 max-sm:mb-[env(safe-area-inset-bottom)] sm:block sm:p-4", !showMobileExpanded && "hidden")}>

        {referenceImages.length > 0 ? (
          <div className="hide-scrollbar flex gap-2 overflow-x-auto px-1 pt-1.5 pb-2">
            {referenceImages.map((image, index) => {
              const rawSrc = image.url || image.dataUrl || "";
              const thumbSrc = getImageThumbnailUrl(rawSrc, image.thumbnailUrl);
              return (
              <div key={`${image.name}-${index}`} className="relative size-14 shrink-0 sm:size-16">
                <button
                  type="button"
                  onClick={() => {
                    setLightboxIndex(index);
                    setLightboxOpen(true);
                  }}
                  className="group size-14 overflow-hidden rounded-xl border border-border bg-surface-sunken transition-colors hover:border-border-strong sm:size-16"
                  aria-label={`预览参考图 ${image.name || index + 1}`}
                >
                  <img
                    src={thumbSrc}
                    alt={image.name || `参考图 ${index + 1}`}
                    onError={(event) => {
                      if (rawSrc && event.currentTarget.getAttribute("src") !== rawSrc) {
                        event.currentTarget.src = rawSrc;
                      }
                    }}
                    className="h-full w-full object-cover"
                  />
                </button>
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    onRemoveReferenceImage(index);
                  }}
                  className="absolute -right-1 -top-1 inline-flex size-5 items-center justify-center rounded-full border border-border bg-surface text-muted-foreground transition-colors hover:border-border-strong hover:text-foreground"
                  aria-label={`移除参考图 ${image.name || index + 1}`}
                >
                  <X className="size-3" />
                </button>
              </div>
              );
            })}
            {maskImages.map((mask, index) => (
              <button
                key={`mask-${mask.name}-${index}`}
                type="button"
                onClick={() => {
                  setLightboxIndex(referenceImages.length + index);
                  setLightboxOpen(true);
                }}
                className="relative size-14 shrink-0 overflow-hidden rounded-xl border border-border-strong bg-border-strong sm:size-16"
                aria-label={`预览标注遮罩 ${index + 1}（透明区域将重绘）`}
                title="标注遮罩：透明区域将重绘"
              >
                <img src={mask.url || mask.dataUrl || ""} alt={`标注遮罩 ${index + 1}`} className="h-full w-full object-contain" />
                <span className="absolute inset-x-0 bottom-0 bg-black/75 py-0.5 text-center text-xs text-white">遮罩</span>
              </button>
            ))}
          </div>
        ) : null}

        <div
          className={cn(isDraggingImage && "ring-2 ring-focus-accent")}
        >
          <div
            className="relative cursor-text focus-within:rounded-2xl focus-within:ring-1 focus-within:ring-focus-accent"
            onDragEnter={handleComposerDragEnter}
            onDragOver={handleComposerDragOver}
            onDragLeave={handleComposerDragLeave}
            onDrop={handleComposerDrop}
            onClick={() => {
              textareaRef.current?.focus();
            }}
          >
            <ImageLightbox
              images={lightboxImages}
              currentIndex={lightboxIndex}
              open={lightboxOpen}
              onOpenChange={setLightboxOpen}
              onIndexChange={setLightboxIndex}
            />
            <Textarea
              ref={textareaRef}
              rows={1}
              value={prompt}
              onFocus={() => { if (window.innerWidth < 640) setIsMobileExpanded(true); }}
              onChange={(event) => onPromptChange(event.target.value)}
              onPaste={handleTextareaPaste}
              placeholder={
                referenceImages.length > 0
                  ? "描述你希望如何修改参考图（可用 ||| 批量分隔）"
                  : showMobileExpanded
                    ? "输入画面描述（支持粘贴图片，用 ||| 批量分隔）"
                    : "输入画面描述…"
              }
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  handleComposerSubmit();
                }
              }}
              style={{ "--composer-h": `${textareaHeight}px` } as CSSProperties}
              className="h-24 min-h-0 resize-none border-0 bg-transparent px-1 pt-2 text-base leading-6 shadow-none focus-visible:ring-0 sm:h-[var(--composer-h)] sm:max-h-[50dvh] sm:text-[15px] md:text-[15px]"
            />
            {/* 拖动手柄：仅桌面端展示，移动端通过折叠/展开释放空间 */}
            <div
              role="separator"
              aria-orientation="horizontal"
              aria-label="拖动调整输入框高度"
              onMouseDown={handleResizeStart}
              onTouchStart={handleResizeStart}
              className="group relative z-30 hidden h-4 w-full cursor-ns-resize items-center justify-center touch-none sm:absolute sm:inset-x-0 sm:top-0 sm:flex"
            >
              <span className="h-1 w-10 rounded-full bg-accent transition-colors group-hover:bg-border-strong group-active:bg-border-strong" />
            </div>
            {isDraggingImage ? (
              <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-2xl border-2 border-dashed border-focus-accent bg-surface text-sm font-medium text-foreground backdrop-blur-[1px] sm:rounded-2xl">
                <div className="flex items-center gap-2 rounded-full bg-primary px-4 py-2 text-primary-foreground shadow-float">
                  <ImagePlus className="size-4" />
                  <span>松开以上传参考图</span>
                </div>
              </div>
            ) : null}

            <div
              className="pt-2"
              onClick={(event) => event.stopPropagation()}
            >
              <div className="flex items-center justify-between gap-1.5 sm:gap-2.5">
                <div className="hide-scrollbar flex min-w-0 flex-1 flex-nowrap items-center gap-1.5 overflow-x-auto sm:gap-2">
                  <label
                    className="relative inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 overflow-hidden rounded-full bg-surface-sunken/80 px-3 text-xs transition-colors hover:bg-surface-sunken focus-within:ring-2 focus-within:ring-focus-accent"
                    aria-label={referenceImages.length > 0 ? "添加参考图" : "上传"}
                  >
                    <input
                      id="image-reference-input"
                      ref={fileInputRef}
                      type="file"
                      accept="image/*"
                      multiple
                      className="absolute inset-0 z-10 size-full cursor-pointer opacity-0"
                      onChange={(event) => {
                        void onReferenceImageChange(Array.from(event.target.files || []));
                      }}
                    />
                    <ImagePlus className="pointer-events-none size-3 sm:size-3.5" />
                    <span className="hidden sm:inline">参考图</span>
                  </label>
                  <Button
                    type="button"
                    variant="secondary"
                    className="h-8 gap-1.5 rounded-full bg-surface-sunken/80 px-3 text-xs hover:bg-surface-sunken"
                    onClick={onOpenSketch}
                    aria-label="绘制草图"
                  >
                    <Brush className="size-3 sm:size-3.5" />
                    <span className="hidden sm:inline">草图</span>
                  </Button>
                  <Popover open={isSizeMenuOpen} onOpenChange={setIsSizeMenuOpen}>
                    <PopoverTrigger title={selectedModelLabel + " · " + imageSizeLabel} aria-label="图像设置" className="inline-flex h-8 shrink-0 items-center gap-1 rounded-full bg-surface-sunken/80 px-3 text-xs tabular-nums transition-colors hover:bg-surface-sunken sm:gap-2">
                      <span className="hidden max-w-28 truncate border-r border-border-strong pr-2 lg:block">{selectedModelLabel}</span>
                      <span className="truncate"><span className="hidden sm:inline">{imageSizeLabel}</span><span className="sm:hidden">{imageCount || 1} 张</span></span><ChevronDown className="size-3 shrink-0" />
                    </PopoverTrigger>
                  <PopoverContent side="top" className="rounded-2xl max-h-[min(75dvh,var(--radix-popover-content-available-height))] w-[min(460px,calc(100vw-2rem))] overflow-y-auto p-4">
                        <h3 className="mb-3 text-base font-semibold text-foreground">图像设置</h3>
                        <div className="mb-3">
                          <div className="mb-2 text-sm font-medium text-foreground">模型</div>
                          <Select
                            value={imageModel}
                            onValueChange={(value) => {
                              onImageModelChange(value as ImageModel);
                            }}
                          >
                            <SelectTrigger className="h-10 rounded-full border-border bg-surface text-sm shadow-none">
                              <div className="flex min-w-0 items-center gap-2">
                                <img
                                  src="/openai.svg"
                                  alt=""
                                  aria-hidden="true"
                                  className="size-4 shrink-0 dark:invert"
                                />
                                <span className="truncate">{selectedModelLabel}</span>
                              </div>
                            </SelectTrigger>
                            <SelectContent className="z-[120]">
                              {modelOptions.map((option) => (
                                <SelectItem key={option.value} value={option.value}>
                                  <span className="flex items-center gap-2">
                                    <img src="/openai.svg" alt="" aria-hidden="true" className="size-3.5 shrink-0 dark:invert" />
                                    {option.label}
                                  </span>
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="mb-3">
                          <div className="mb-2 text-sm font-medium text-foreground">质量</div>
                          <div className={cn("grid gap-2", supportsExtendedQuality ? "grid-cols-3 sm:grid-cols-6" : "grid-cols-4")}>
                            {visibleQualityOptions.map((option) => {
                              const active = option.value === imageQuality;
                              return (
                                <button
                                  key={option.value}
                                  type="button"
                                  className={cn(
                                    "h-9 cursor-pointer rounded-full border border-border bg-surface text-sm text-foreground transition-colors hover:border-border-strong hover:bg-surface-sunken",
                                    active && "border-focus-accent bg-surface font-medium text-foreground",
                                  )}
                                  onClick={() => onImageQualityChange(option.value)}
                                >
                                  {option.label}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                        <div className="mb-3">
                          <div className="mb-2 flex items-center gap-1.5 text-sm font-medium text-foreground">
                            尺寸 <Info className="size-3.5 text-subtle-foreground" />
                          </div>
                          <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
                            <div className="flex items-center rounded-2xl bg-surface-sunken px-3 py-1.5 text-sm text-foreground">
                              <span className="mr-2 text-muted-foreground">W</span>
                              <Input
                                type="number"
                                inputMode="numeric"
                                min="1"
                                value={imageWidth}
                                onChange={(event) => onImageWidthChange(event.target.value)}
                                className="h-7 border-0 bg-transparent px-0 text-base sm:text-sm font-medium text-foreground shadow-none focus-visible:ring-0"
                              />
                            </div>
                            <span className="text-subtle-foreground">×</span>
                            <div className="flex items-center rounded-2xl bg-surface-sunken px-3 py-1.5 text-sm text-foreground">
                              <span className="mr-2 text-muted-foreground">H</span>
                              <Input
                                type="number"
                                inputMode="numeric"
                                min="1"
                                value={imageHeight}
                                onChange={(event) => onImageHeightChange(event.target.value)}
                                className="h-7 border-0 bg-transparent px-0 text-base sm:text-sm font-medium text-foreground shadow-none focus-visible:ring-0"
                              />
                            </div>
                          </div>
                        </div>
                        <div className="mb-3">
                          <div className="mb-2 flex items-center gap-1.5 text-sm font-medium text-foreground">
                            宽高比 <Info className="size-3.5 text-subtle-foreground" />
                          </div>
                          <div className="grid grid-cols-4 gap-2 sm:grid-cols-5">
                            {aspectOptions.map((option) => {
                              const active = option.ratio === imageRatio && option.tier === imageTier && option.width === imageWidth && option.height === imageHeight;
                              const Icon = option.icon;
                              const disabled = !isCodexModel && (option.tier === "2k" || option.tier === "4k");
                              return (
                                <button
                                  key={`${option.ratio}-${option.tier}-${option.label}`}
                                  type="button"
                                  disabled={disabled}
                                  className={cn(
                                    "flex h-[64px] cursor-pointer flex-col items-center justify-center gap-1 rounded-2xl border border-border bg-surface text-sm text-foreground transition-colors hover:border-border-strong hover:bg-surface-sunken",
                                    active && "border-focus-accent",
                                    disabled && "cursor-not-allowed border-border bg-surface-sunken text-subtle-foreground hover:border-border hover:bg-surface-sunken",
                                  )}
                                  onClick={() => {
                                    if (disabled) {
                                      return;
                                    }
                                    onImageRatioChange(option.ratio);
                                    onImageTierChange(option.tier);
                                    onImageWidthChange(option.width);
                                    onImageHeightChange(option.height);
                                  }}
                                >
                                  {Icon ? (
                                    <>
                                      <Icon className="size-3.5 stroke-[1.8]" />
                                      <span>{option.label}</span>
                                    </>
                                  ) : (
                                    <span>{option.label}</span>
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                        <div className="border-t border-border pt-3">
                          <div className="mb-2 text-sm font-medium text-foreground">生成数量</div>
                          <div className="grid grid-cols-4 gap-2 sm:grid-cols-5">
                            {countOptions.map((option) => {
                              const active = imageCount === option;
                              return (
                                <button
                                  key={option}
                                  type="button"
                                  className={cn(
                                    "h-9 cursor-pointer rounded-full border border-border bg-surface text-sm text-foreground transition-colors hover:border-border-strong hover:bg-surface-sunken",
                                    active && "border-focus-accent bg-surface font-medium text-foreground",
                                  )}
                                  onClick={() => onImageCountChange(option)}
                                >
                                  {option} 张
                                </button>
                              );
                            })}
                            <Input
                              type="number"
                              inputMode="numeric"
                              min="1"
                              max="100"
                              step="1"
                              value={imageCount}
                              onChange={(event) => onImageCountChange(event.target.value)}
                              className="h-9 rounded-full border-border bg-surface px-3 text-center text-base sm:text-sm font-medium text-foreground shadow-none focus-visible:ring-0"
                            />
                          </div>
                        </div>
                    </PopoverContent>
                  </Popover>
                  <button title="批量编辑" aria-label="批量编辑" onClick={() => setBatchOpen(true)}
                    className="flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-surface-sunken/80 px-3 text-xs tabular-nums transition-colors hover:bg-surface-sunken">
                    <ListOrdered className="size-4" />
                    <span className="hidden sm:inline">批量编辑</span>
                    {prompts.length > 1 && `· ${prompts.length}`}
                  </button>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setIsSizeMenuOpen(false);
                      setIsMobileExpanded(false);
                      textareaRef.current?.blur();
                    }}
                    className="inline-flex size-8 shrink-0 items-center justify-center rounded-full border border-border bg-surface text-muted-foreground transition-colors active:bg-surface-sunken sm:hidden"
                    aria-label="收起输入框"
                    title="收起输入框"
                  >
                    <ChevronDown className="size-4" />
                  </button>
                  <Button
                    type="button"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => void handleComposerSubmit()}
                    disabled={!prompt.trim() || submitting}
                    className="h-10 gap-1 rounded-full px-4 sm:px-5"
                    aria-label={referenceImages.length > 0 ? "编辑图片" : "生成图片"}
                  >
                    {submitting ? (
                      <>
                        提交中 <LoaderCircle className="size-4 animate-spin" />
                      </>
                    ) : (
                      <>
                        生成 <ArrowUp className="size-4" />
                      </>
                    )}
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
