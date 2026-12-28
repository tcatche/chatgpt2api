"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ChevronRight, Copy, LoaderCircle } from "lucide-react";
import { toast } from "sonner";

import { ImageLightbox } from "@/components/image-lightbox";
import { ImageThumbnail } from "@/components/image-thumbnail";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { ImageSource, ImageSourceReference } from "@/lib/api";

const INITIAL_VISIBLE_SOURCES = 20;
const LOAD_MORE_SOURCES_STEP = 20;

type ImageSourcesDialogProps = {
  open: boolean;
  sources: ImageSource[] | null;
  onOpenChange: (open: boolean) => void;
  onNavigate?: () => void;
};

export function ImageSourcesDialog({
  open,
  sources,
  onOpenChange,
  onNavigate,
}: ImageSourcesDialogProps) {
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_SOURCES);
  const [previewImages, setPreviewImages] = useState<Array<{ id: string; src: string }>>([]);
  const [previewIndex, setPreviewIndex] = useState(0);
  const [previewOpen, setPreviewOpen] = useState(false);

  useEffect(() => {
    if (!open) {
      setPreviewOpen(false);
      return;
    }
    setVisibleCount(INITIAL_VISIBLE_SOURCES);
  }, [open, sources]);

  const openRefPreview = (refs: ImageSourceReference[], index: number) => {
    setPreviewImages(
      refs.map((item, idx) => ({
        id: item.name || `ref-${idx + 1}`,
        src: item.url,
      })),
    );
    setPreviewIndex(index);
    setPreviewOpen(true);
  };

  const copyPrompt = async (prompt: string) => {
    try {
      await navigator.clipboard.writeText(prompt);
      toast.success("提示词已复制");
    } catch {
      toast.error("无法复制提示词");
    }
  };

  const visibleSources = sources ? sources.slice(0, visibleCount) : [];
  const remainingCount = sources ? Math.max(0, sources.length - visibleSources.length) : 0;

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="flex max-h-[85dvh] w-[min(94vw,600px)] flex-col overflow-hidden">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              图片来源
              {sources && sources.length > 0 ? (
                <span className="text-xs font-normal text-muted-foreground tabular-nums">
                  共 {sources.length} 条
                </span>
              ) : null}
            </DialogTitle>
          </DialogHeader>

          <div className="thin-scroll min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
            {sources === null ? (
              <div className="flex items-center justify-center py-8">
                <LoaderCircle className="size-5 animate-spin text-muted-foreground" />
              </div>
            ) : null}

            {sources?.length === 0 ? (
              <p className="py-6 text-center text-sm text-muted-foreground">当前账号没有可查看的来源会话。</p>
            ) : null}

            {visibleSources.map((source) => {
              const params = new URLSearchParams({
                conversation: source.conversation_id,
                turn: source.turn_id,
                kind: source.kind,
                image: source.image_id,
              });
              const prompt = (source.prompt || "").trim();
              const refs = source.reference_images || [];
              return (
                <div
                  key={params.toString()}
                  className="space-y-3 rounded-2xl border border-border bg-surface-sunken/45 p-4"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="secondary" className="shrink-0">
                      {source.kind === "result" ? "生成于" : "用作参考图"}
                    </Badge>
                    <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground" title={source.title || "未命名会话"}>
                      {source.title || "未命名会话"}
                    </span>
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                      第 {source.turn_number} 轮
                    </span>
                    <Button asChild size="sm" variant="secondary" className="h-7 shrink-0 px-2.5 text-xs">
                      <Link href={`/image/?${params}`} onClick={onNavigate}>
                        前往来源
                        <ChevronRight className="size-3.5" />
                      </Link>
                    </Button>
                  </div>

                  {source.model ? (
                    <div className="font-mono text-xs text-subtle-foreground">{source.model}</div>
                  ) : null}

                  {refs.length > 0 ? (
                    <div className="space-y-1.5">
                      <div className="text-xs font-medium text-muted-foreground">
                        参考图（{refs.length}）
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {refs.map((ref, idx) => (
                          <button
                            key={`${ref.url}-${idx}`}
                            type="button"
                            onClick={() => openRefPreview(refs, idx)}
                            title={ref.name || `查看参考图 ${idx + 1}`}
                            aria-label={`预览参考图 ${ref.name || idx + 1}`}
                            className="size-16 shrink-0 overflow-hidden rounded-xl ring-1 ring-border transition-transform hover:scale-[1.03] hover:ring-focus-accent"
                          >
                            <ImageThumbnail
                              src={ref.url}
                              thumbnailSrc={ref.thumbnail_url}
                              alt={ref.name || `参考图 ${idx + 1}`}
                              className="size-full"
                            />
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-muted-foreground">提示词</span>
                      {prompt ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                          onClick={() => void copyPrompt(prompt)}
                        >
                          <Copy className="size-3" />
                          复制
                        </Button>
                      ) : null}
                    </div>
                    {prompt ? (
                      <div className="thin-scroll max-h-40 overflow-y-auto rounded-xl bg-surface p-3 text-xs leading-5 whitespace-pre-wrap break-words text-foreground">
                        {prompt}
                      </div>
                    ) : (
                      <p className="rounded-xl bg-surface/60 px-3 py-2 text-xs text-subtle-foreground">
                        无提示词记录
                      </p>
                    )}
                  </div>
                </div>
              );
            })}

            {remainingCount > 0 ? (
              <div className="flex justify-center pt-1">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setVisibleCount((prev) => prev + LOAD_MORE_SOURCES_STEP)}
                >
                  展开更多（还有 {remainingCount} 条）
                </Button>
              </div>
            ) : null}
          </div>
        </DialogContent>
      </Dialog>

      <ImageLightbox
        images={previewImages}
        currentIndex={previewIndex}
        open={previewOpen}
        onOpenChange={setPreviewOpen}
        onIndexChange={setPreviewIndex}
      />
    </>
  );
}
