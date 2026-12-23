"use client";
import { ArrowUp, Brush, ChevronDown, ImagePlus, Info, LoaderCircle, Plus, RectangleHorizontal, RectangleVertical, Square, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type CSSProperties, type DragEvent, type RefObject } from "react";

import { ImageLightbox } from "@/components/image-lightbox";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import type { ImageModel } from "@/lib/api";
import type { StoredReferenceImage } from "@/store/image-conversations";
import { cn } from "@/lib/utils";

type ImageComposerProps = {
  prompt: string;
  imageCount: string;
  imageRatio: string;
  imageTier: string;
  imageWidth: string;
  imageHeight: string;
  imageQuality: string;
  imageModel: ImageModel;
  imageModels: ImageModel[];
  activeTaskCount: number;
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
  onSubmit: () => void | Promise<void>;
  onReferenceImageChange: (files: File[]) => void | Promise<void>;
  onRemoveReferenceImage: (index: number) => void;
  onOpenSketch: () => void;
  /** 会话级操作：导出 / 批量重新生成 */
  conversationToolbar?: React.ReactNode;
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

const qualityOptions = [
  { value: "auto", label: "自动" },
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
  { value: "xhigh", label: "超高" },
  { value: "max", label: "最高" },
];
const aspectOptions = [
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
  prompt,
  imageCount,
  imageRatio,
  imageTier,
  imageWidth,
  imageHeight,
  imageQuality,
  imageModel,
  imageModels,
  activeTaskCount,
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
  onSubmit,
  onReferenceImageChange,
  onRemoveReferenceImage,
  onOpenSketch,
  conversationToolbar,
}: ImageComposerProps) {
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState(0);
  const [isSizeMenuOpen, setIsSizeMenuOpen] = useState(false);
  const [isDraggingImage, setIsDraggingImage] = useState(false);
  const [isMobileExpanded, setIsMobileExpanded] = useState(false);
  const [sizeMenuPos, setSizeMenuPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const composerCardRef = useRef<HTMLDivElement>(null);
  const sizeMenuRef = useRef<HTMLDivElement>(null);
  const sizeMenuBtnRef = useRef<HTMLButtonElement>(null);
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

  useEffect(() => {
    if (!isSizeMenuOpen) {
      return;
    }
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest('[data-slot="select-content"], [data-slot="select-trigger"]')
      ) {
        return;
      }
      if (!sizeMenuRef.current?.contains(target as Node)) {
        setIsSizeMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", handlePointerDown);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
    };
  }, [isSizeMenuOpen]);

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
        sizeMenuRef.current?.contains(target) ||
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
  }, [isMobileExpanded, textareaRef]);

  const showMobileExpanded = isMobileExpanded || isSizeMenuOpen || isDraggingImage;
  const attachmentCount = referenceImages.length + maskImages.length;

  const handleComposerSubmit = () => {
    setIsMobileExpanded(false);
    textareaRef.current?.blur();
    void onSubmit();
  };

  return (
    <div className="shrink-0 flex justify-center px-1.5 sm:px-0">
      <div ref={composerCardRef} style={{ width: "min(980px, 100%)" }}>
        <p className="mb-1 hidden px-2 text-[11px] leading-5 text-stone-400 dark:text-stone-500 sm:block">
          提示：用 <span className="font-mono text-stone-600 dark:text-stone-300">|||</span> 分隔提示词，可一次生成多个任务
        </p>

        {referenceImages.length > 0 ? (
          <div
            className={cn(
              "mb-1.5 gap-2 overflow-x-auto px-1 pb-1 sm:mb-3 sm:flex sm:flex-wrap sm:overflow-visible sm:pb-0",
              showMobileExpanded ? "flex" : "hidden",
            )}
          >
            {referenceImages.map((image, index) => (
              <div key={`${image.name}-${index}`} className="relative size-14 shrink-0 sm:size-16">
                <button
                  type="button"
                  onClick={() => {
                    setLightboxIndex(index);
                    setLightboxOpen(true);
                  }}
                  className="group size-14 overflow-hidden rounded-2xl border border-stone-200 bg-stone-50 transition hover:border-stone-300 sm:size-16"
                  aria-label={`预览参考图 ${image.name || index + 1}`}
                >
                  <img
                    src={image.url || image.dataUrl || ""}
                    alt={image.name || `参考图 ${index + 1}`}
                    className="h-full w-full object-cover"
                  />
                </button>
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    onRemoveReferenceImage(index);
                  }}
                  className="absolute -right-1 -top-1 inline-flex size-5 items-center justify-center rounded-full border border-stone-200 bg-white text-stone-500 transition hover:border-stone-300 hover:text-stone-800"
                  aria-label={`移除参考图 ${image.name || index + 1}`}
                >
                  <X className="size-3" />
                </button>
              </div>
            ))}
            {maskImages.map((mask, index) => (
              <button
                key={`mask-${mask.name}-${index}`}
                type="button"
                onClick={() => {
                  setLightboxIndex(referenceImages.length + index);
                  setLightboxOpen(true);
                }}
                className="relative size-14 shrink-0 overflow-hidden rounded-2xl border border-stone-300 bg-stone-300 sm:size-16"
                aria-label={`预览标注遮罩 ${index + 1}（透明区域将重绘）`}
                title="标注遮罩：透明区域将重绘"
              >
                <img src={mask.url || mask.dataUrl || ""} alt={`标注遮罩 ${index + 1}`} className="h-full w-full object-contain" />
                <span className="absolute inset-x-0 bottom-0 bg-stone-900/75 py-0.5 text-center text-[10px] text-white">遮罩</span>
              </button>
            ))}
          </div>
        ) : null}

        <div
          className={cn(
            "overflow-hidden border border-stone-200 bg-white shadow-[0_14px_60px_-42px_rgba(15,23,42,0.45)] transition dark:border-white/10 dark:bg-stone-950/80 sm:rounded-[32px] sm:shadow-none",
            showMobileExpanded ? "rounded-[22px]" : "rounded-full",
            isDraggingImage && "border-stone-900 bg-stone-50",
          )}
        >
          <div
            className={cn(
              "relative cursor-text",
              !showMobileExpanded && "flex items-center gap-1.5 px-2 py-1.5 sm:block sm:p-0",
            )}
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
            {!showMobileExpanded ? (
              <div
                className="flex shrink-0 items-center gap-1 sm:hidden"
                onClick={(event) => event.stopPropagation()}
              >
                <button
                  type="button"
                  onClick={() => setIsMobileExpanded(true)}
                  className="relative inline-flex size-7 items-center justify-center rounded-full border border-stone-200 bg-white text-stone-600 transition active:bg-stone-100 dark:border-white/10 dark:bg-white/10 dark:text-stone-200"
                  aria-label="展开工具栏"
                  title="展开参考图与参数设置"
                >
                  <Plus className="size-3.5" />
                  {attachmentCount > 0 ? (
                    <span className="absolute -right-1 -top-1 inline-flex min-w-4 items-center justify-center rounded-full bg-stone-900 px-1 text-[9px] font-semibold leading-4 text-white dark:bg-white dark:text-stone-950">
                      {attachmentCount}
                    </span>
                  ) : null}
                </button>
                {conversationToolbar}
              </div>
            ) : null}
            <Textarea
              ref={textareaRef}
              rows={1}
              value={prompt}
              onFocus={() => setIsMobileExpanded(true)}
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
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  handleComposerSubmit();
                }
              }}
              style={{ "--composer-h": `${textareaHeight}px` } as CSSProperties}
              className={cn(
                "resize-none border-0 bg-transparent text-stone-900 shadow-none placeholder:text-stone-400 focus-visible:ring-0 dark:text-stone-100 dark:placeholder:text-stone-500 sm:h-[var(--composer-h)] sm:rounded-[32px] sm:px-5 sm:pt-4 sm:pb-14 sm:text-[15px] sm:leading-7",
                showMobileExpanded
                  ? "h-24 rounded-[22px] px-3.5 pt-2.5 pb-2 text-[15px] leading-6"
                  : "h-8 min-h-0 flex-1 overflow-hidden px-1.5 py-1.5 text-sm leading-5 sm:flex-none",
              )}
            />
            {!showMobileExpanded ? (
              <div
                className="flex shrink-0 items-center gap-1.5 sm:hidden"
                onClick={(event) => event.stopPropagation()}
              >
                {activeTaskCount > 0 ? (
                  <div className="flex shrink-0 items-center gap-1 rounded-full bg-amber-50 px-2 py-1 text-[10px] font-medium text-amber-700">
                    <LoaderCircle className="size-3 animate-spin" />
                    {activeTaskCount}
                  </div>
                ) : null}
                <button
                  type="button"
                  onClick={handleComposerSubmit}
                  disabled={!prompt.trim()}
                  className="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-stone-950 text-white transition disabled:cursor-not-allowed disabled:bg-stone-300"
                  aria-label={referenceImages.length > 0 ? "编辑图片" : "生成图片"}
                >
                  <ArrowUp className="size-3.5" />
                </button>
              </div>
            ) : null}
            {/* 拖动手柄：仅桌面端展示，移动端通过折叠/展开释放空间 */}
            <div
              role="separator"
              aria-orientation="horizontal"
              aria-label="拖动调整输入框高度"
              onMouseDown={handleResizeStart}
              onTouchStart={handleResizeStart}
              className="group relative z-30 hidden h-4 w-full cursor-ns-resize items-center justify-center touch-none sm:absolute sm:inset-x-0 sm:bottom-[3.25rem] sm:flex"
            >
              <span className="h-1 w-10 rounded-full bg-stone-200 transition group-hover:bg-stone-400 group-active:bg-stone-400" />
            </div>
            {isDraggingImage ? (
              <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-[22px] border-2 border-dashed border-stone-900 bg-white/85 text-sm font-medium text-stone-900 backdrop-blur-[1px] sm:rounded-[32px]">
                <div className="flex items-center gap-2 rounded-full bg-stone-950 px-4 py-2 text-white shadow-lg">
                  <ImagePlus className="size-4" />
                  <span>松开以上传参考图</span>
                </div>
              </div>
            ) : null}

            <div
              className={cn(
                "rounded-b-[22px] border-t border-stone-100 bg-white px-2.5 pb-2 pt-1.5 dark:border-white/10 dark:bg-stone-950/95 sm:absolute sm:inset-x-0 sm:bottom-0 sm:block sm:rounded-b-none sm:border-t-0 sm:bg-gradient-to-t sm:from-white sm:via-white/95 sm:to-transparent sm:px-5 sm:pb-2.5 sm:pt-3 sm:dark:from-stone-950 sm:dark:via-stone-950/95 sm:dark:to-stone-950/0",
                !showMobileExpanded && "hidden",
              )}
              onClick={(event) => event.stopPropagation()}
            >
              <div className="flex items-center justify-between gap-1.5 sm:items-end sm:gap-2.5">
                <div className="hide-scrollbar flex min-w-0 flex-1 flex-nowrap items-center gap-1.5 overflow-x-auto sm:gap-2">
                  <label
                    className="order-0 relative inline-flex shrink-0 cursor-pointer items-center justify-center gap-1 overflow-hidden rounded-full border border-stone-200 bg-white px-2 py-1 text-[10px] font-medium text-stone-600 shadow-none transition hover:bg-stone-50 sm:gap-1.5 sm:px-2.5 sm:py-1.5 sm:text-[11px]"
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
                    <span className="pointer-events-none hidden sm:inline">{referenceImages.length > 0 ? "添加参考图" : "上传"}</span>
                  </label>
                  <Button
                    type="button"
                    variant="outline"
                    className="order-1 h-auto shrink-0 gap-1 rounded-full border-stone-200 bg-white px-2 py-1 text-[10px] font-medium text-stone-600 shadow-none hover:bg-stone-50 sm:gap-1.5 sm:px-2.5 sm:py-1.5 sm:text-[11px]"
                    onClick={onOpenSketch}
                    aria-label="绘制草图"
                  >
                    <Brush className="size-3 sm:size-3.5" />
                    <span className="hidden sm:inline">草图</span>
                  </Button>
                  <span className="order-3 flex items-center gap-1.5">{conversationToolbar}</span>
                  {activeTaskCount > 0 && (
                    <div className="order-4 flex shrink-0 items-center gap-1 rounded-full bg-amber-50 px-2 py-1 text-[10px] font-medium text-amber-700 sm:gap-1.5 sm:px-2.5 sm:py-1.5 sm:text-[11px]">
                      <LoaderCircle className="size-3 animate-spin" />
                      {activeTaskCount}<span className="hidden sm:inline"> 个任务处理中</span>
                    </div>
                  )}
                  <div className="order-2 relative flex h-7 min-w-0 shrink items-center rounded-full bg-transparent text-[11px] sm:h-auto sm:shrink-0 sm:text-xs">
                    <button
                      ref={sizeMenuBtnRef}
                      type="button"
                      className="inline-flex h-7 w-fit max-w-[calc(100vw-12rem)] items-center justify-between gap-1.5 rounded-full bg-stone-100 px-2.5 text-left text-[11px] font-semibold text-stone-900 sm:h-8 sm:max-w-none sm:px-3 sm:text-xs"
                      onClick={() => {
                        if (!isSizeMenuOpen && sizeMenuBtnRef.current) {
                          const rect = sizeMenuBtnRef.current.getBoundingClientRect();
                          const menuWidth = Math.min(460, window.innerWidth - 32);
                          setSizeMenuPos({ top: rect.top - 8, left: Math.max(16, Math.min(rect.left, window.innerWidth - menuWidth - 16)) });
                        }
                        setIsSizeMenuOpen((open) => !open);
                      }}
                    >
                      <span className="truncate">{imageSizeLabel}</span>
                      <ChevronDown className={cn("size-4 shrink-0 opacity-60 transition", isSizeMenuOpen && "rotate-180")} />
                    </button>
                    {isSizeMenuOpen ? (
                      <div
                        ref={sizeMenuRef}
                        className="fixed z-[80] max-h-[62dvh] overflow-y-auto rounded-[24px] border border-stone-200/70 bg-white p-4 shadow-[0_30px_90px_-34px_rgba(15,23,42,0.42)] sm:max-h-none sm:overflow-visible"
                        style={{
                          top: sizeMenuPos.top,
                          left: sizeMenuPos.left,
                          transform: "translateY(-100%)",
                          width: "min(460px, calc(100vw - 2rem))",
                        }}
                      >
                        <h3 className="mb-3 text-base font-semibold text-stone-950">图像设置</h3>
                        <div className="mb-3">
                          <div className="mb-2 text-sm font-medium text-stone-900">模型</div>
                          <Select
                            value={imageModel}
                            onValueChange={(value) => {
                              onImageModelChange(value as ImageModel);
                            }}
                          >
                            <SelectTrigger className="h-10 rounded-xl border-stone-200 bg-white text-sm shadow-none">
                              <div className="flex min-w-0 items-center gap-2">
                                <img
                                  src="/openai.svg"
                                  alt=""
                                  aria-hidden="true"
                                  className="size-4 shrink-0 text-stone-700"
                                />
                                <span className="truncate">{selectedModelLabel}</span>
                              </div>
                            </SelectTrigger>
                            <SelectContent className="z-[120]">
                              {modelOptions.map((option) => (
                                <SelectItem
                                  key={option.value}
                                  value={option.value}
                                  className="pl-10"
                                  style={{
                                    backgroundImage: "url('/openai.svg')",
                                    backgroundRepeat: "no-repeat",
                                    backgroundPosition: "12px center",
                                    backgroundSize: "16px 16px",
                                  }}
                                >
                                  {option.label}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="mb-3">
                          <div className="mb-2 text-sm font-medium text-stone-900">质量</div>
                          <div className={cn("grid gap-2", supportsExtendedQuality ? "grid-cols-3 sm:grid-cols-6" : "grid-cols-4")}>
                            {visibleQualityOptions.map((option) => {
                              const active = option.value === imageQuality;
                              return (
                                <button
                                  key={option.value}
                                  type="button"
                                  className={cn(
                                    "h-9 cursor-pointer rounded-full border border-stone-200 bg-white text-sm text-stone-800 transition hover:border-stone-300 hover:bg-stone-50",
                                    active && "border-stone-950 bg-white font-medium text-stone-950",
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
                          <div className="mb-2 flex items-center gap-1.5 text-sm font-medium text-stone-900">
                            尺寸 <Info className="size-3.5 text-stone-400" />
                          </div>
                          <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
                            <div className="flex items-center rounded-lg bg-stone-100 px-3 py-1.5 text-sm text-stone-700">
                              <span className="mr-2 text-stone-500">W</span>
                              <Input
                                type="number"
                                inputMode="numeric"
                                min="1"
                                value={imageWidth}
                                onChange={(event) => onImageWidthChange(event.target.value)}
                                className="h-7 border-0 bg-transparent px-0 text-sm font-medium text-stone-800 shadow-none focus-visible:ring-0"
                              />
                            </div>
                            <span className="text-stone-400">×</span>
                            <div className="flex items-center rounded-lg bg-stone-100 px-3 py-1.5 text-sm text-stone-700">
                              <span className="mr-2 text-stone-500">H</span>
                              <Input
                                type="number"
                                inputMode="numeric"
                                min="1"
                                value={imageHeight}
                                onChange={(event) => onImageHeightChange(event.target.value)}
                                className="h-7 border-0 bg-transparent px-0 text-sm font-medium text-stone-800 shadow-none focus-visible:ring-0"
                              />
                            </div>
                          </div>
                        </div>
                        <div className="mb-3">
                          <div className="mb-2 flex items-center gap-1.5 text-sm font-medium text-stone-900">
                            宽高比 <Info className="size-3.5 text-stone-400" />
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
                                    "flex h-[64px] cursor-pointer flex-col items-center justify-center gap-1 rounded-2xl border border-stone-200 bg-white text-sm text-stone-800 transition hover:border-stone-300 hover:bg-stone-50",
                                    active && "border-stone-950",
                                    disabled && "cursor-not-allowed border-stone-100 bg-stone-50 text-stone-300 hover:border-stone-100 hover:bg-stone-50",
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
                        <div className="border-t border-stone-100 pt-3">
                          <div className="mb-2 text-sm font-medium text-stone-900">生成数量</div>
                          <div className="grid grid-cols-4 gap-2 sm:grid-cols-5">
                            {countOptions.map((option) => {
                              const active = imageCount === option;
                              return (
                                <button
                                  key={option}
                                  type="button"
                                  className={cn(
                                    "h-9 cursor-pointer rounded-full border border-stone-200 bg-white text-sm text-stone-800 transition hover:border-stone-300 hover:bg-stone-50",
                                    active && "border-stone-950 bg-white font-medium text-stone-950",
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
                              className="h-9 rounded-full border-stone-200 bg-white px-3 text-center text-sm font-medium text-stone-800 shadow-none focus-visible:ring-0"
                            />
                          </div>
                        </div>
                      </div>
                    ) : null}
                  </div>

                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setIsSizeMenuOpen(false);
                      setIsMobileExpanded(false);
                      textareaRef.current?.blur();
                    }}
                    className="inline-flex size-8 shrink-0 items-center justify-center rounded-full border border-stone-200 bg-white text-stone-500 transition active:bg-stone-100 sm:hidden dark:border-white/10 dark:bg-white/10 dark:text-stone-300"
                    aria-label="收起输入框"
                    title="收起输入框"
                  >
                    <ChevronDown className="size-4" />
                  </button>
                  <button
                    type="button"
                    onClick={handleComposerSubmit}
                    disabled={!prompt.trim()}
                    className="inline-flex size-9 shrink-0 items-center justify-center rounded-full bg-stone-950 text-white transition hover:bg-stone-800 disabled:cursor-not-allowed disabled:bg-stone-300 sm:size-11"
                    aria-label={referenceImages.length > 0 ? "编辑图片" : "生成图片"}
                  >
                    <ArrowUp className="size-3.5 sm:size-4" />
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
