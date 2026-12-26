"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, Copy, Download, ImageIcon, LoaderCircle, Maximize2, MessagesSquare, Plus, RefreshCw, Route, Search, Star, Tag, Trash2, X } from "lucide-react";
import { toast } from "sonner";

import { ConversationFilter, UNLINKED_CONVERSATION_ID, conversationDisplayLabel } from "@/app/image-manager/components/conversation-filter";
import { DateRangeFilter } from "@/components/date-range-filter";
import { ImageLightbox } from "@/components/image-lightbox";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { compressAllImages, deleteImageTag, deleteManagedImages, deleteToTarget, downloadImages, downloadSingleImage, fetchImageSources, fetchImageStorage, fetchImageTags, fetchManagedImages, setImageFavorite, setImageTags, type ImageSource, type ImageStorageStats, type ManagedImage, type ManagedImageConversation } from "@/lib/api";
import { useAuthGuard } from "@/lib/use-auth-guard";
import { cn } from "@/lib/utils";

const LONG_PRESS_MS = 800;
const IMAGE_MANAGER_CHECKBOX_CLASS = "border-stone-300 bg-white/80 dark:border-white/35 dark:bg-white/5 data-[state=checked]:border-stone-950 dark:data-[state=checked]:border-white";

// 缩略图显示比例：存在浏览器本地，只影响当前设备
// 收藏用保留标签实现，不新增后端字段
const FAVORITE_TAG = "收藏";
const THUMBNAIL_RATIO_STORAGE_KEY = "chatgpt2api:image-manager:thumbnail-ratio";
const PAGE_SIZE_STORAGE_KEY = "chatgpt2api:image-manager:page-size";
const PAGE_SIZE_OPTIONS = [12, 24, 48] as const;
const DEFAULT_THUMBNAIL_RATIO = "9 / 16";
const THUMBNAIL_RATIOS = [
  { value: "9 / 16", label: "9:16 竖版" },
  { value: "3 / 4", label: "3:4 竖版" },
  { value: "1 / 1", label: "1:1 方形" },
  { value: "4 / 3", label: "4:3 横版" },
  { value: "16 / 9", label: "16:9 横版" },
  { value: "auto", label: "原始比例" },
];
const MIN_THUMBNAIL_ASPECT = 9 / 16;
const MAX_THUMBNAIL_ASPECT = 16 / 9;

function resolveThumbnailAspect(item: ManagedImage, ratio: string) {
  if (ratio !== "auto") {
    return ratio;
  }
  if (!item.width || !item.height) {
    return DEFAULT_THUMBNAIL_RATIO;
  }
  // 原始比例模式下限制极端长宽，避免单张图把整行撑得过高
  const value = Math.min(MAX_THUMBNAIL_ASPECT, Math.max(MIN_THUMBNAIL_ASPECT, item.width / item.height));
  return String(value);
}

function fileTimestamp(date = new Date()) {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function downloadUrlList(urls: string[], prefix: string) {
  const unique = Array.from(new Set(urls.filter(Boolean)));
  if (unique.length === 0) {
    toast.message("当前筛选结果没有可导出的图片地址");
    return;
  }
  const blob = new Blob([`${unique.join("\n")}\n`], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${prefix}-${fileTimestamp()}.txt`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
  toast.success(`已导出 ${unique.length} 条图片地址`);
}

function formatSize(size: number) {
  return size > 1024 * 1024 ? `${(size / 1024 / 1024).toFixed(2)} MB` : `${Math.ceil(size / 1024)} KB`;
}

function imageKey(item: ManagedImage) {
  return item.rel || item.url;
}

function useLongPress(onLongPress: () => void, ms = LONG_PRESS_MS) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeRef = useRef(false);

  const start = useCallback((e: React.MouseEvent | React.TouchEvent) => {
    activeRef.current = true;
    timerRef.current = setTimeout(() => {
      if (activeRef.current) {
        onLongPress();
      }
    }, ms);
  }, [onLongPress, ms]);

  const stop = useCallback(() => {
    activeRef.current = false;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  return {
    onMouseDown: start,
    onMouseUp: stop,
    onMouseLeave: stop,
    onTouchStart: start,
    onTouchEnd: stop,
  };
}

function showDeleteResult(result: { removed: number; protected?: number }) {
  const message = `已删除 ${result.removed} 张图片`;
  if (result.protected) {
    toast.message(`${message}，已跳过 ${result.protected} 张参考图、遮罩或共用图片`);
  } else {
    toast.success(message);
  }
}

type ImageKind = "" | "reference" | "generated";
type ManagerView = {
  startDate: string;
  endDate: string;
  selectedConversationId: string;
  selectedTags: string[];
  kind: ImageKind;
  page: number;
};

function ImageManagerContent() {
  // 仅保存当前历史条目，浏览器返回时恢复，不影响另一次打开图片管理。
  const [previous] = useState<ManagerView | undefined>(() =>
    typeof window === "undefined" ? undefined : window.history.state?.imageManagerView,
  );
  const [kind, setKind] = useState<ImageKind>(previous?.kind ?? "");
  const [sourceImage, setSourceImage] = useState<ManagedImage | null>(null);
  const [sources, setSources] = useState<ImageSource[] | null>(null);
  const sourceRequest = useRef(0);

  const showSources = async (image: ManagedImage) => {
    const seq = ++sourceRequest.current;
    setLightboxOpen(false);
    setSourceImage(image);
    setSources(null);
    try {
      const data = await fetchImageSources(image.path || image.rel);
      if (seq === sourceRequest.current) setSources(data.items);
    } catch (error) {
      if (seq !== sourceRequest.current) return;
      setSourceImage(null);
      toast.error(error instanceof Error ? error.message : "读取图片来源失败");
    }
  };

  const [items, setItems] = useState<ManagedImage[]>([]);
  const [startDate, setStartDate] = useState(previous?.startDate ?? "");
  const [endDate, setEndDate] = useState(previous?.endDate ?? "");
  const [lightboxIndex, setLightboxIndex] = useState(0);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [page, setPage] = useState(previous?.page ?? 1);
  const [pageSize, setPageSize] = useState<number>(24);
  const [totalCount, setTotalCount] = useState(0);
  const [unfilteredTotalCount, setUnfilteredTotalCount] = useState(0);
  const [pageCount, setPageCount] = useState(1);
  const [jumpPageInput, setJumpPageInput] = useState("");
  const [isExportingUrls, setIsExportingUrls] = useState(false);
  const [isSelectingAll, setIsSelectingAll] = useState(false);
  const requestSeqRef = useRef(0);
  const filterEpoch = useRef(0);
  const listCardRef = useRef<HTMLDivElement>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [deleteStartDate, setDeleteStartDate] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<ManagedImage | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [allTags, setAllTags] = useState<string[]>([]);
  const [storage, setStorage] = useState<ImageStorageStats | null>(null);
  const [storageLoading, setStorageLoading] = useState(false);
  const [compressResult, setCompressResult] = useState<string>("");
  const [targetFreeMb, setTargetFreeMb] = useState(500);

  const loadStorage = useCallback(async () => {
    try {
      setStorageLoading(true);
      const data = await fetchImageStorage();
      setStorage(data);
    } catch { /* ignore */ }
    finally { setStorageLoading(false); }
  }, []);

  useEffect(() => { void loadStorage(); }, [loadStorage]);

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(THUMBNAIL_RATIO_STORAGE_KEY);
      if (stored && THUMBNAIL_RATIOS.some((option) => option.value === stored)) {
        setThumbnailRatio(stored);
      }
      const storedPageSize = Number(window.localStorage.getItem(PAGE_SIZE_STORAGE_KEY));
      if ((PAGE_SIZE_OPTIONS as readonly number[]).includes(storedPageSize)) {
        setPageSize(storedPageSize);
      }
    } catch {
      // localStorage 不可用时沿用默认比例
    }
  }, []);

  const handleThumbnailRatioChange = (value: string) => {
    setThumbnailRatio(value);
    try {
      window.localStorage.setItem(THUMBNAIL_RATIO_STORAGE_KEY, value);
    } catch {
      // 写入失败只影响下次打开时的记忆
    }
  };
  const [selectedTags, setSelectedTags] = useState<string[]>(previous?.selectedTags ?? []);
  const [selectedConversationId, setSelectedConversationId] = useState(previous?.selectedConversationId ?? "");
  const [conversations, setConversations] = useState<ManagedImageConversation[]>([]);
  const [unlinkedCount, setUnlinkedCount] = useState(0);
  const [unlinkedTotal, setUnlinkedTotal] = useState(0);
  const [tagEditTarget, setTagEditTarget] = useState<ManagedImage | null>(null);
  const [tagInput, setTagInput] = useState("");
  const [dialogVisible, setDialogVisible] = useState(false);
  const deleteTargetRef = useRef<ManagedImage | null>(null);
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [deleteMode, setDeleteMode] = useState<"selected" | "byDate" | "byConversation" | null>(null);
  const [deleteConversationId, setDeleteConversationId] = useState("");
  const [thumbnailRatio, setThumbnailRatio] = useState(DEFAULT_THUMBNAIL_RATIO);
  const [isDownloading, setIsDownloading] = useState(false);

  const safePage = Math.min(page, pageCount);
  const currentRows = items;
  const lightboxImages = useMemo(
    () =>
      items.map((item) => ({
        id: item.name,
        src: item.url,
        sizeLabel: formatSize(item.size),
        dimensions: item.width && item.height ? `${item.width} x ${item.height}` : undefined,
      })),
    [items],
  );
  const selectedSet = useMemo(() => new Set(selectedPaths), [selectedPaths]);
  const selectedCount = deleteMode === "byDate" ? 0 : selectedPaths.length;
  const deleteTargetConversationTotal = deleteConversationId === UNLINKED_CONVERSATION_ID
    ? unlinkedTotal
    : conversations.find((item) => item.id === deleteConversationId)?.image_total ?? 0;
  const currentPageSelected = useMemo(
    () => currentRows.length > 0 && currentRows.every((item) => selectedSet.has(imageKey(item))),
    [currentRows, selectedSet],
  );
  const allSelected = totalCount > 0 && selectedPaths.length >= totalCount;

  const scrollToListTop = useCallback(() => {
    if (typeof window === "undefined") {
      return;
    }
    const target = listCardRef.current;
    if (target) {
      const top = target.getBoundingClientRect().top + window.scrollY - 12;
      window.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
    } else {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  }, []);

  const goToPage = useCallback((nextPage: number) => {
    const clamped = Math.min(pageCount, Math.max(1, nextPage));
    setPage(clamped);
    scrollToListTop();
  }, [pageCount, scrollToListTop]);

  const handleJumpPage = useCallback(() => {
    const parsed = Number.parseInt(jumpPageInput.trim(), 10);
    if (!Number.isFinite(parsed)) {
      return;
    }
    goToPage(parsed);
    setJumpPageInput("");
  }, [goToPage, jumpPageInput]);

  const loadImages = useCallback(async (targetPage?: number) => {
    const reqId = ++requestSeqRef.current;
    const requestedPage = targetPage ?? page;
    setIsLoading(true);
    try {
      const [data, tagsData] = await Promise.all([
        fetchManagedImages({
          start_date: startDate,
          end_date: endDate,
          conversation_id: selectedConversationId,
          tags: selectedTags,
          kind,
          page: requestedPage,
          page_size: pageSize,
        }),
        fetchImageTags(),
      ]);
      if (reqId !== requestSeqRef.current) {
        return;
      }
      setItems(data.items);
      setTotalCount(data.total ?? data.items.length);
      setUnfilteredTotalCount(data.unfiltered_total ?? data.total ?? data.items.length);
      setPageCount(Math.max(1, data.page_count ?? 1));
      if (data.page && data.page !== requestedPage) {
        setPage(data.page);
      }
      setAllTags(tagsData.tags);
      setConversations(data.conversations ?? []);
      setUnlinkedCount(data.unlinked_count ?? 0);
      setUnlinkedTotal(data.unlinked_total ?? 0);
    } catch (error) {
      if (reqId === requestSeqRef.current) {
        toast.error(error instanceof Error ? error.message : "加载图片失败");
      }
    } finally {
      if (reqId === requestSeqRef.current) {
        setIsLoading(false);
      }
    }
  }, [startDate, endDate, selectedConversationId, selectedTags, kind, page, pageSize]);

  const handleToggleSelectAllMatching = useCallback(async (checked: boolean) => {
    if (!checked) {
      setSelectedPaths([]);
      return;
    }
    if (totalCount === 0 || isSelectingAll) return;
    const epoch = filterEpoch.current;
    setIsSelectingAll(true);
    try {
      const data = await fetchManagedImages({
        start_date: startDate,
        end_date: endDate,
        conversation_id: selectedConversationId,
        tags: selectedTags,
        kind,
      });
      if (epoch === filterEpoch.current) setSelectedPaths(data.items.map(imageKey));
    } catch (error) {
      if (epoch === filterEpoch.current) toast.error(error instanceof Error ? error.message : "获取全部结果失败");
    } finally {
      if (epoch === filterEpoch.current) setIsSelectingAll(false);
    }
  }, [totalCount, isSelectingAll, startDate, endDate, selectedConversationId, selectedTags, kind]);

  const handleExportFilteredUrls = useCallback(async () => {
    if (totalCount === 0 || isExportingUrls) return;
    setIsExportingUrls(true);
    try {
      const data = await fetchManagedImages({
        start_date: startDate,
        end_date: endDate,
        conversation_id: selectedConversationId,
        tags: selectedTags,
        kind,
      });
      const urls = data.items.flatMap((item) => (item.url ? [item.url] : []));
      downloadUrlList(urls, "图片管理-筛选结果");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "导出失败");
    } finally {
      setIsExportingUrls(false);
    }
  }, [totalCount, isExportingUrls, startDate, endDate, selectedConversationId, selectedTags, kind]);

  const closeDialog = useCallback(() => {
    setDialogVisible(false);
    setTimeout(() => setDeleteTarget(null), 200);
  }, []);

  const openDeleteDialog = useCallback((item: ManagedImage) => {
    if (item.is_reference) {
      toast.message("图片仍被用作参考图，请先通过「查看来源」确认引用它的轮次");
      return;
    }
    deleteTargetRef.current = item;
    setDeleteTarget(item);
    setDialogVisible(true);
  }, []);

  const handleDelete = async () => {
    if (!deleteTarget) return;
    const epoch = filterEpoch.current;
    const target = deleteTarget;
    // 先在列表里移除，接口在后台跑；失败再把这张图放回原位
    const removedIndex = items.findIndex((item) => item.rel === target.rel);
    const removedItem = removedIndex >= 0 ? items[removedIndex] : null;
    const removedSelection = selectedPaths.includes(imageKey(target));
    setItems((prev) => prev.filter((item) => item.rel !== target.rel));
    setSelectedPaths((prev) => prev.filter((p) => p !== imageKey(target)));
    closeDialog();
    try {
      const result = await deleteManagedImages({ paths: [target.rel] });
      if (result.protected) throw new Error("图片仍被用作参考图、遮罩或由多个会话共用，已保留原图");
      toast.success("图片已删除");
      if (epoch !== filterEpoch.current) return;
      setTotalCount((prev) => Math.max(0, prev - 1));
      setUnfilteredTotalCount((prev) => Math.max(0, prev - 1));
      if (items.length <= 1 && page > 1) {
        setPage((prev) => Math.max(1, prev - 1));
      } else {
        void loadImages(page);
      }
      void loadStorage();
    } catch (error) {
      if (epoch === filterEpoch.current && removedItem) {
        setItems((prev) => {
          const next = [...prev];
          next.splice(Math.min(removedIndex, next.length), 0, removedItem);
          return next;
        });
      }
      if (epoch === filterEpoch.current && removedSelection) {
        setSelectedPaths((prev) => [...prev, imageKey(target)]);
      }
      toast.error(error instanceof Error ? error.message : "删除失败");
    }
  };

  const handleSetTags = async (item: ManagedImage, tags: string[]) => {
    // 先本地高亮，再回写接口；失败时回滚成原来的标签
    const previousTags = item.tags ?? [];
    setItems((prev) => prev.map((i) => i.rel === item.rel ? { ...i, tags } : i));
    try {
      const result = await setImageTags(item.rel, tags);
      setItems((prev) => prev.map((i) => i.rel === item.rel ? { ...i, tags: result.tags } : i));
      const tagsData = await fetchImageTags();
      setAllTags(tagsData.tags);
    } catch (error) {
      setItems((prev) => prev.map((i) => i.rel === item.rel ? { ...i, tags: previousTags } : i));
      toast.error(error instanceof Error ? error.message : "设置标签失败");
    }
  };

  const handleAddTag = (item: ManagedImage) => {
    const tag = tagInput.trim();
    if (!tag) return;
    if (tag === "参考图" || tag === "生成图") {
      toast.message("这是系统自动识别的图片分类");
      return;
    }
    const current = item.tags ?? [];
    if (current.includes(tag)) {
      toast.error("标签已存在");
      return;
    }
    void handleSetTags(item, [...current, tag]);
    setTagInput("");
  };

  const handleRemoveTag = (item: ManagedImage, tag: string) => {
    void handleSetTags(item, (item.tags ?? []).filter((t) => t !== tag));
  };

  const toggleFilterTag = (tag: string) => {
    setSelectedTags((prev) => prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]);
    setPage(1);
  };

  const isFavorite = (item: ManagedImage) => (item.tags ?? []).includes(FAVORITE_TAG);

  const handleToggleFavorite = async (item: ManagedImage) => {
    const previousTags = item.tags ?? [];
    const nextFavorite = !isFavorite(item);
    const optimisticTags = nextFavorite
      ? Array.from(new Set([...previousTags, FAVORITE_TAG]))
      : previousTags.filter((tag) => tag !== FAVORITE_TAG);
    setItems((prev) => prev.map((i) => i.rel === item.rel ? { ...i, tags: optimisticTags } : i));
    try {
      const result = await setImageFavorite(item.url, nextFavorite);
      setItems((prev) => prev.map((i) => i.rel === item.rel ? { ...i, tags: result.tags } : i));
      const tagsData = await fetchImageTags();
      setAllTags(tagsData.tags);
    } catch (error) {
      setItems((prev) => prev.map((i) => i.rel === item.rel ? { ...i, tags: previousTags } : i));
      toast.error(error instanceof Error ? error.message : "收藏操作失败");
    }
  };

  const [pressingTag, setPressingTag] = useState<string | null>(null);
  const pressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [tagDeleteTarget, setTagDeleteTarget] = useState<string | null>(null);

  const handleDeleteTag = async (tag: string) => {
    try {
      const result = await deleteImageTag(tag);
      setAllTags((prev) => prev.filter((t) => t !== tag));
      setSelectedTags((prev) => prev.filter((t) => t !== tag));
      setItems((prev) => prev.map((item) => ({
        ...item,
        tags: (item.tags ?? []).filter((t) => t !== tag),
      })));
      toast.success(`标签"${tag}"已删除，影响 ${result.removed_from} 张图片`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "删除标签失败");
    }
  };

  const startTagPress = useCallback((tag: string) => {
    setPressingTag(tag);
    pressTimerRef.current = setTimeout(() => {
      setPressingTag(null);
      setTagDeleteTarget(tag);
    }, LONG_PRESS_MS);
  }, []);

  const stopTagPress = useCallback(() => {
    setPressingTag(null);
    if (pressTimerRef.current) {
      clearTimeout(pressTimerRef.current);
      pressTimerRef.current = null;
    }
  }, []);

  const clearFilters = () => {
    setKind("");
    setStartDate("");
    setEndDate("");
    setSelectedTags([]);
    setSelectedConversationId("");
  };

  const togglePaths = (paths: string[], checked: boolean) => {
    setSelectedPaths((current) => checked ? Array.from(new Set([...current, ...paths])) : current.filter((path) => !paths.includes(path)));
  };

  const confirmDelete = async () => {
    if (!deleteMode || isSelectingAll || isDeleting) return;
    const epoch = filterEpoch.current;
    if (deleteMode === "byConversation") {
      if (!deleteConversationId) return;
    } else if (selectedCount === 0) {
      return;
    }
    setIsDeleting(true);
    try {
      const data = deleteMode === "byConversation"
        ? await deleteManagedImages({ conversation_id: deleteConversationId })
        : await deleteManagedImages({ paths: selectedPaths });
      showDeleteResult(data);
      if (epoch !== filterEpoch.current) return;
      const resetConversationFilter =
        deleteMode === "byConversation" && selectedConversationId === deleteConversationId;
      setDeleteMode(null);
      setDeleteConversationId("");
      setSelectedPaths([]);
      if (resetConversationFilter) {
        // 当前正按被删除的会话筛选，重置后由筛选 effect 触发刷新
        setSelectedConversationId("");
      } else {
        await loadImages();
      }
      void loadStorage();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "删除图片失败");
    } finally {
      setIsDeleting(false);
    }
  };

  const handleBatchDownload = async () => {
    const paths = selectedPaths;
    if (paths.length === 0) return;
    setIsDownloading(true);
    try {
      await downloadImages(paths);
      toast.success(`已下载 ${paths.length} 张图片`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "下载失败");
    } finally {
      setIsDownloading(false);
    }
  };

  const handleSingleDownload = async (item: ManagedImage) => {
    await downloadSingleImage(item.rel);
  };

  const filterKey = JSON.stringify([startDate, endDate, selectedConversationId, selectedTags, kind]);
  const lastFilter = useRef(filterKey);
  useLayoutEffect(() => {
    if (lastFilter.current === filterKey) return;
    lastFilter.current = filterKey;
    // 即使切回原筛选，也不能接收上一次全选、列表或删除回滚的结果。
    filterEpoch.current += 1;
    requestSeqRef.current += 1;
    setIsSelectingAll(false);
    setSelectedPaths([]);
    setItems([]);
    setTotalCount(0);
    setPageCount(1);
    setDeleteMode(null);
    setDialogVisible(false);
    setDeleteTarget(null);
    setLightboxOpen(false);
    setPage(1);
  }, [filterKey]);

  const rememberView = () => {
    const imageManagerView: ManagerView = { startDate, endDate, selectedConversationId, selectedTags, kind, page };
    window.history.replaceState({ ...window.history.state, imageManagerView }, "");
  };

  useEffect(() => {
    void loadImages(page);
  }, [loadImages, page]);

  return (
    <section className="space-y-5">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div className="space-y-1">
          <div className="text-xs font-semibold tracking-[0.18em] text-stone-500 uppercase">Images</div>
          <h1 className="text-2xl font-semibold tracking-tight">图片管理</h1>
        </div>
        <div className="flex flex-wrap gap-2">
          <ConversationFilter
            conversations={conversations}
            unlinkedCount={unlinkedCount}
            value={selectedConversationId}
            onChange={setSelectedConversationId}
          />
          <DateRangeFilter startDate={startDate} endDate={endDate} onChange={(start, end) => { setStartDate(start); setEndDate(end); }} />
          <Select value={thumbnailRatio} onValueChange={handleThumbnailRatioChange}>
            <SelectTrigger
              className="h-10 w-[8.75rem] shrink-0 rounded-xl border-stone-200 bg-white text-stone-700 [&>span]:line-clamp-none [&>span]:whitespace-nowrap [&_[data-slot=select-value]]:whitespace-nowrap"
              title="缩略图显示比例（保存在本机浏览器）"
              aria-label="缩略图显示比例"
            >
              <span className="flex shrink-0 items-center whitespace-nowrap">
                <Maximize2 className="inline size-4 shrink-0 text-stone-400" style={{ marginRight: "0.375rem" }} />
                <SelectValue />
              </span>
            </SelectTrigger>
            <SelectContent>
              {THUMBNAIL_RATIOS.map((option) => (
                <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button variant="outline" onClick={clearFilters} className="h-10 rounded-xl border-stone-200 bg-white px-4 text-stone-700">
            清除筛选条件
          </Button>
          <Button onClick={() => void loadImages()} disabled={isLoading} className="h-10 rounded-xl bg-stone-950 px-4 text-white hover:bg-stone-800">
            {isLoading ? <LoaderCircle className="size-4 animate-spin" /> : <Search className="size-4" />}
            查询
          </Button>
        </div>
      </div>

      {/* 收藏分类常驻在标签行，即使还没有任何图片被收藏也能一键筛选 */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium text-stone-500">
          <Tag className="mr-1 inline size-3.5" />
          标签筛选：
        </span>
        {/* 收藏常驻在最前，即使一张都没收藏也能一键筛选 */}
        <span className="relative inline-flex items-center">
          <button type="button" onClick={() => toggleFilterTag(FAVORITE_TAG)}>
            <Badge
              variant={selectedTags.includes(FAVORITE_TAG) ? "default" : "outline"}
              className="cursor-pointer rounded-md border-amber-200 bg-amber-50 text-amber-700 transition-all hover:opacity-80"
            >
              <Star className={cn("mr-0.5 size-3", selectedTags.includes(FAVORITE_TAG) ? "fill-current" : "")} />
              收藏
            </Badge>
          </button>
          {allTags.includes(FAVORITE_TAG) ? (
            <button
              type="button"
              onClick={() => setTagDeleteTarget(FAVORITE_TAG)}
              className="ml-0.5 rounded-full p-0.5 text-amber-500/70 transition hover:bg-amber-100 hover:text-amber-700"
              title="删除「收藏」分类（会清空所有收藏）"
              aria-label="删除收藏分类"
            >
              <X className="size-3" />
            </button>
          ) : null}
        </span>
        {(["reference", "generated"] as const).map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={kind === value}
            onClick={() => setKind(kind === value ? "" : value)}
          >
            <Badge variant={kind === value ? "default" : "outline"} className="cursor-pointer rounded-md">
              <ImageIcon className="mr-1 size-3" />
              {value === "reference" ? "参考图" : "生成图"}
            </Badge>
          </button>
        ))}
        {allTags.filter((tag) => tag !== FAVORITE_TAG).map((tag) => {
            const isPressing = pressingTag === tag;
            return (
              <span
                key={tag}
                className="relative inline-flex items-center"
                onMouseDown={() => startTagPress(tag)}
                onMouseUp={stopTagPress}
                onMouseLeave={stopTagPress}
                onTouchStart={() => startTagPress(tag)}
                onTouchEnd={stopTagPress}
              >
                <button
                  type="button"
                  onClick={() => toggleFilterTag(tag)}
                >
                  <Badge
                    variant={selectedTags.includes(tag) ? "default" : "outline"}
                    className={`cursor-pointer rounded-md transition-all hover:opacity-80 ${isPressing ? "ring-2 ring-red-400 ring-offset-1" : ""}`}
                  >
                    {tag}
                  </Badge>
                </button>
                {isPressing ? (
                  <span className="pointer-events-none absolute inset-0 overflow-hidden rounded-md">
                    <span className="absolute inset-0 animate-[grow_800ms_linear_forwards] rounded-md bg-red-400/20" />
                  </span>
                ) : null}
              </span>
            );
          })}
          {kind || selectedTags.length > 0 ? (
            <button type="button" onClick={() => { setSelectedTags([]); setKind(""); }}>
              <Badge variant="secondary" className="cursor-pointer rounded-md">
                <X className="mr-0.5 size-3" />
                清除
              </Badge>
            </button>
          ) : null}
      </div>

      {/* Storage Stats Panel */}
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3 mb-4">
        {storage ? (
          <>
            <div className="rounded-xl border border-stone-200 bg-white/80 p-3">
              <div className="text-xs text-stone-500">磁盘总量</div>
              <div className="text-lg font-bold text-stone-800">{storage.disk_total_mb >= 1024 ? `${(storage.disk_total_mb / 1024).toFixed(1)} GB` : `${storage.disk_total_mb} MB`}</div>
            </div>
            <div className="rounded-xl border border-stone-200 bg-white/80 p-3">
              <div className="text-xs text-stone-500">剩余空间</div>
              <div className={`text-lg font-bold ${storage.disk_free_mb < 200 ? "text-red-500" : storage.disk_free_mb < 500 ? "text-yellow-500" : "text-green-600"}`}>{storage.disk_free_mb >= 1024 ? `${(storage.disk_free_mb / 1024).toFixed(1)} GB` : `${storage.disk_free_mb} MB`}</div>
            </div>
            <div className="rounded-xl border border-stone-200 bg-white/80 p-3">
              <div className="text-xs text-stone-500">图片数量</div>
              <div className="text-lg font-bold text-stone-800">{storage.image_count}</div>
            </div>
            <div className="rounded-xl border border-stone-200 bg-white/80 p-3">
              <div className="text-xs text-stone-500">图片占用</div>
              <div className="text-lg font-bold text-stone-800">{storage.image_size_mb >= 1024 ? `${(storage.image_size_mb / 1024).toFixed(1)} GB` : `${storage.image_size_mb} MB`}</div>
            </div>
            <div className="rounded-xl border border-stone-200 bg-white/80 p-3 col-span-2 flex items-center gap-2 flex-wrap">
              <span className="text-xs text-stone-500 w-full">快捷操作</span>
              <Button size="sm" variant="outline" className="h-7 text-xs" disabled={storageLoading} onClick={() => { void loadStorage(); }}>
                <RefreshCw className={`size-3 mr-1 ${storageLoading ? "animate-spin" : ""}`} />刷新
              </Button>
              <Button size="sm" variant="outline" className="h-7 text-xs"
                onClick={async () => {
                  try { const r = await compressAllImages(); setCompressResult(`已压缩${r.saved_mb}MB`); void loadStorage(); }
                  catch { setCompressResult("压缩失败"); }
                }}>
                🗜️ 压缩优化
              </Button>
              <Button size="sm" variant="outline" className="h-7 text-xs border-rose-200 text-rose-600"
                onClick={() => setDeleteMode("byDate")}>
                🗑️ 按日期删除
              </Button>
              <Button size="sm" variant="outline" className="h-7 text-xs border-rose-200 text-rose-600"
                onClick={() => { setDeleteConversationId(""); setDeleteMode("byConversation"); }}>
                🗑️ 按会话删除
              </Button>
              <Popover>
                <PopoverTrigger asChild>
                  <Button size="sm" variant="outline" className="h-7 text-xs">
                    <Download className="mr-1 size-3" />
                    导出
                    <ChevronDown className="ml-1 size-3 opacity-60" />
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="start" className="w-56 p-1">
                  <button
                    type="button"
                    disabled={totalCount === 0 || isExportingUrls}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-stone-700 transition hover:bg-stone-100 disabled:opacity-50"
                    onClick={() => void handleExportFilteredUrls()}
                  >
                    <Download className="size-3.5 text-stone-400" />
                    {isExportingUrls ? "正在导出..." : `导出当前筛选 URL（${totalCount}）`}
                  </button>
                </PopoverContent>
              </Popover>
              <form onSubmit={async (e) => { e.preventDefault();
                try {
                  const r = await deleteToTarget(targetFreeMb);
                  toast.success(`已删除 ${r.removed} 张图片，释放 ${r.freed_mb ?? 0}MB`);
                  void loadStorage();
                } catch { toast.error("清理失败"); }
              }} className="flex items-center gap-1">
                <Button size="sm" variant="outline" className="h-7 text-xs border-amber-200 text-amber-700" type="submit">
                  🧹 清理至
                </Button>
                <Input className="h-7 w-14 text-xs text-center px-1" type="number" min={50} value={targetFreeMb}
                  onChange={(e) => setTargetFreeMb(Number(e.target.value) || 500)} />
                <span className="text-xs text-stone-400">MB 剩余</span>
              </form>
              {compressResult ? <span className="text-xs text-green-600 ml-1">{compressResult}</span> : null}
            </div>
          </>
        ) : (
          <div className="rounded-xl border border-stone-200 bg-white/80 p-3 col-span-full text-center text-sm text-stone-400">
            {storageLoading ? "加载存储信息..." : "存储信息加载失败"}
          </div>
        )}
      </div>

      {/* Delete by date dialog */}
      <Dialog open={deleteMode === "byDate"} onOpenChange={() => setDeleteMode(null)}>
        <DialogContent className="sm:max-w-md rounded-2xl">
          <DialogHeader><DialogTitle>按日期删除图片</DialogTitle></DialogHeader>
          <div className="space-y-4">
            <div className="flex items-center gap-2">
              <label className="text-sm text-stone-600 shrink-0">删除</label>
              <Input className="h-9 text-sm" type="date" value={deleteStartDate} onChange={(e) => setDeleteStartDate(e.target.value)} />
              <span className="text-sm text-stone-400">之前的图片</span>
            </div>
            <p className="text-xs text-stone-500">此操作不可撤销，将永久删除所有匹配日期的图片及其缩略图。</p>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDeleteMode(null)}>取消</Button>
            <Button variant="destructive" disabled={!deleteStartDate || isDeleting || isSelectingAll}
              onClick={async () => {
                if (!deleteStartDate) return;
                const epoch = filterEpoch.current;
                try {
                  setIsDeleting(true);
                  const r = await deleteManagedImages({ end_date: deleteStartDate, all_matching: true });
                  showDeleteResult(r);
                  if (epoch !== filterEpoch.current) return;
                  setSelectedPaths([]);
                  setDeleteMode(null);
                  void loadStorage();
                  void loadImages();
                } catch { toast.error("删除失败"); }
                finally { setIsDeleting(false); }
              }}>
              {isDeleting ? <LoaderCircle className="size-4 animate-spin" /> : null}
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete by conversation dialog */}
      <Dialog open={deleteMode === "byConversation"} onOpenChange={() => setDeleteMode(null)}>
        <DialogContent className="sm:max-w-md rounded-2xl">
          <DialogHeader><DialogTitle>按会话删除图片</DialogTitle></DialogHeader>
          <div className="space-y-4">
            <div className="flex items-center gap-2">
              <label className="text-sm text-stone-600 shrink-0">会话</label>
              <ConversationFilter
                conversations={conversations}
                unlinkedCount={unlinkedTotal}
                value={deleteConversationId}
                onChange={setDeleteConversationId}
                includeAll={false}
                countField="image_total"
                placeholder="选择要删除的会话"
                triggerClassName="flex-1"
              />
            </div>
            <p className="text-xs text-stone-500">
              {deleteConversationId
                ? `将删除「${conversationDisplayLabel(conversations, deleteConversationId, "未关联")}」的全部 ${deleteTargetConversationTotal} 张图片（不受当前日期与筛选影响），包含缩略图与标签。`
                : "选择会话或「未关联」后，将删除其全部图片。"}
            </p>
            <p className="text-xs text-rose-500">此操作不可撤销；对应会话的历史记录里这些图会显示为失效图片。</p>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDeleteMode(null)}>取消</Button>
            <Button variant="destructive" disabled={!deleteConversationId || isDeleting}
              onClick={() => void confirmDelete()}>
              {isDeleting ? <LoaderCircle className="size-4 animate-spin" /> : null}
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Card ref={listCardRef} className="rounded-2xl border-white/80 bg-white/90 shadow-sm">
        <CardContent className="p-0">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-stone-100 px-5 py-4">
            <div className="flex flex-wrap items-center gap-3 text-sm text-stone-600">
              <ImageIcon className="size-4" />
              共 {totalCount} 张
              {kind || selectedTags.length > 0 ? <span className="text-stone-400">（筛选自 {unfilteredTotalCount} 张）</span> : null}
              <label className="flex items-center gap-2">
                <Checkbox className={IMAGE_MANAGER_CHECKBOX_CLASS} checked={currentPageSelected} disabled={isSelectingAll || isDeleting} onCheckedChange={(checked) => togglePaths(currentRows.map(imageKey), Boolean(checked))} />
                本页全选
              </label>
              <label className="flex items-center gap-2">
                <Checkbox className={IMAGE_MANAGER_CHECKBOX_CLASS} checked={allSelected} disabled={isSelectingAll || isDeleting || totalCount === 0} onCheckedChange={(checked) => void handleToggleSelectAllMatching(Boolean(checked))} />
                {isSelectingAll ? "全选中..." : "全选结果"}
              </label>
              {selectedPaths.length > 0 ? <span>已选 {selectedPaths.length} 张</span> : null}
            </div>
            <div className="flex items-center gap-2">
              <Button variant="ghost" className="h-8 rounded-lg px-3 text-stone-500" onClick={() => void loadImages()} disabled={isLoading}>
                <RefreshCw className={`size-4 ${isLoading ? "animate-spin" : ""}`} />
                刷新
              </Button>
              <button type="button" className="text-sm text-stone-500 hover:text-stone-900 disabled:text-stone-300" onClick={() => setSelectedPaths([])} disabled={isSelectingAll || selectedPaths.length === 0 || isDeleting}>
                取消选择
              </button>
              <Button variant="outline" className="h-8 rounded-lg border-stone-200 bg-white px-3 text-stone-600 hover:bg-stone-50" onClick={() => void handleBatchDownload()} disabled={isSelectingAll || selectedPaths.length === 0 || isDownloading || isDeleting}>
                {isDownloading ? <LoaderCircle className="size-4 animate-spin" /> : <Download className="size-4" />}
                下载所选
              </Button>
              <Button variant="outline" className="h-8 rounded-lg border-rose-200 bg-white px-3 text-rose-600 hover:bg-rose-50" onClick={() => setDeleteMode("selected")} disabled={isSelectingAll || selectedPaths.length === 0 || isDeleting}>
                <Trash2 className="size-4" />
                删除所选
              </Button>
            </div>
          </div>
          <div className="grid gap-0 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {currentRows.map((item, imageIndex) => {
              return (
              <div key={item.rel} className="group border-r border-b border-stone-100 p-4 transition hover:bg-stone-50 dark:hover:bg-white/5">
                <div className="relative">
                  <button
                    type="button"
                    style={{ aspectRatio: resolveThumbnailAspect(item, thumbnailRatio) }}
                    className="relative block w-full cursor-zoom-in overflow-hidden rounded-lg bg-stone-100 text-left"
                    onClick={() => {
                      setLightboxIndex(imageIndex);
                      setLightboxOpen(true);
                    }}
                  >
                    <img
                      src={item.url}
                      alt={item.name}
                      loading="lazy"
                      decoding="async"
                      className="h-full w-full object-contain transition group-hover:scale-[1.02]"
                    />
                    <span className="absolute right-2 bottom-2 rounded-full bg-black/50 p-2 text-white opacity-100 transition sm:opacity-0 sm:group-hover:opacity-100">
                      <Maximize2 className="size-4" />
                    </span>
                  </button>
                  <button
                    type="button"
                    className={cn(
                      "absolute top-2 left-2 z-10 inline-flex size-7 items-center justify-center rounded-full text-white shadow-sm transition",
                      isFavorite(item)
                        ? "bg-amber-500 hover:bg-amber-600"
                        : "bg-black/45 hover:bg-amber-500",
                    )}
                    title={isFavorite(item) ? "取消收藏" : "收藏（加入「收藏」分类）"}
                    aria-label={isFavorite(item) ? "取消收藏" : "收藏"}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleToggleFavorite(item);
                    }}
                  >
                    <Star className={cn("size-3.5", isFavorite(item) ? "fill-current" : "")} />
                  </button>
                  <button
                    type="button"
                    className="absolute top-2 right-2 z-10 inline-flex size-7 items-center justify-center rounded-full bg-black/50 text-white opacity-100 transition hover:bg-red-600 sm:opacity-0 sm:group-hover:opacity-100"
                    title="删除图片"
                    onClick={(e) => {
                      e.stopPropagation();
                      openDeleteDialog(item);
                    }}
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                </div>
                <div className="mt-3 space-y-2 text-xs text-stone-500">
                  <div className="flex items-center justify-between gap-1">
                    <div className="min-w-0">
                      {item.conversation_id ? (
                        <button
                          type="button"
                          className="flex w-full items-center gap-1 text-[11px] text-stone-500 transition hover:text-stone-900"
                          title={`按会话筛选：${item.conversation_title || item.conversation_id}`}
                          onClick={() => {
                            setSelectedConversationId(item.conversation_id || "");
                            setPage(1);
                          }}
                        >
                          <MessagesSquare className="size-3 shrink-0" />
                          <span className="truncate">{item.conversation_title || "未命名会话"}</span>
                        </button>
                      ) : (
                        <span className="flex w-full items-center gap-1 text-[11px] text-stone-400">
                          <MessagesSquare className="size-3 shrink-0" />
                          {item.is_reference ? "参考图" : "未关联会话"}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      className="inline-flex shrink-0 items-center gap-1 rounded-md px-1 py-0.5 text-[11px] text-stone-500 hover:bg-stone-100 hover:text-stone-900"
                      onClick={() => void showSources(item)}
                      title="查看来源"
                    >
                      <Route className="size-3" /> 查看来源
                    </button>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1 font-medium text-stone-700">
                      <CalendarDays className="size-3.5" />
                      {item.created_at}
                    </div>
                    <div className="flex items-center gap-1">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-8 rounded-lg text-stone-400 hover:bg-stone-100 hover:text-stone-700"
                        onClick={() => void handleSingleDownload(item)}
                        title="下载图片"
                      >
                        <Download className="size-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-8 rounded-lg text-stone-400 hover:bg-stone-100 hover:text-stone-700"
                        onClick={() => {
                          void navigator.clipboard.writeText(item.url);
                          toast.success("图片地址已复制");
                        }}
                      >
                        <Copy className="size-4" />
                      </Button>
                      <Checkbox className={IMAGE_MANAGER_CHECKBOX_CLASS} checked={selectedSet.has(imageKey(item))} disabled={isSelectingAll || isDeleting} onCheckedChange={(checked) => togglePaths([imageKey(item)], Boolean(checked))} />
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span>{formatSize(item.size)}</span>
                    <span>{item.width && item.height ? `${item.width} x ${item.height}` : "-"}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    {item.is_reference ? (
                      <Badge variant="outline" className="rounded-md border-sky-200 bg-sky-50 py-0 text-[10px] text-sky-700">
                        参考图
                      </Badge>
                    ) : null}
                    {(item.tags ?? []).map((tag) => (
                      <Badge key={tag} variant="secondary" className="gap-0.5 rounded-md py-0 pr-0.5 text-[10px]">
                        {tag}
                        <button
                          type="button"
                          className="inline-flex size-3.5 items-center justify-center rounded-full hover:bg-stone-300"
                          onClick={() => handleRemoveTag(item, tag)}
                        >
                          <X className="size-2.5" />
                        </button>
                      </Badge>
                    ))}
                    <Popover open={tagEditTarget?.rel === item.rel} onOpenChange={(open) => { setTagEditTarget(open ? item : null); setTagInput(""); }}>
                      <PopoverTrigger asChild>
                        <button
                          type="button"
                          className="inline-flex size-5 items-center justify-center rounded-full border border-dashed border-stone-300 text-stone-400 hover:border-stone-500 hover:text-stone-600"
                          title="添加标签"
                        >
                          <Plus className="size-3" />
                        </button>
                      </PopoverTrigger>
                      <PopoverContent align="start" className="w-56 p-2">
                        <div className="space-y-2">
                          <div className="text-xs font-medium text-stone-500">添加标签</div>
                          {allTags.filter((t) => !(item.tags ?? []).includes(t)).length > 0 ? (
                            <div className="flex flex-wrap gap-1 border-b border-stone-100 pb-2">
                              {allTags.filter((t) => !(item.tags ?? []).includes(t)).map((tag) => (
                                <button
                                  key={tag}
                                  type="button"
                                  onClick={() => {
                                    void handleSetTags(item, [...(item.tags ?? []), tag]);
                                    setTagEditTarget(null);
                                  }}
                                >
                                  <Badge variant="outline" className="cursor-pointer rounded-md text-[10px] hover:bg-stone-100">
                                    {tag}
                                  </Badge>
                                </button>
                              ))}
                            </div>
                          ) : null}
                          <div className="flex gap-1">
                            <Input
                              value={tagInput}
                              onChange={(e) => setTagInput(e.target.value)}
                              placeholder="输入标签名"
                              className="h-8 text-xs"
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  handleAddTag(item);
                                }
                              }}
                            />
                            <Button
                              size="icon"
                              variant="outline"
                              className="size-8 shrink-0"
                              onClick={() => handleAddTag(item)}
                            >
                              <Plus className="size-3.5" />
                            </Button>
                          </div>
                        </div>
                      </PopoverContent>
                    </Popover>
                  </div>
                </div>
              </div>
            )})}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-stone-100 px-4 py-3 text-sm text-stone-500">
            <span>第 {safePage} / {pageCount} 页，共 {totalCount} 张</span>
            <Select
              value={String(pageSize)}
              onValueChange={(value) => {
                const next = Number(value);
                if (!(PAGE_SIZE_OPTIONS as readonly number[]).includes(next)) return;
                setPageSize(next);
                setPage(1);
                scrollToListTop();
                try {
                  window.localStorage.setItem(PAGE_SIZE_STORAGE_KEY, String(next));
                } catch {
                  // 忽略本地存储写入失败
                }
              }}
            >
              <SelectTrigger className="h-9 w-[104px] rounded-lg border-stone-200 bg-white text-xs text-stone-600">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PAGE_SIZE_OPTIONS.map((size) => (
                  <SelectItem key={size} value={String(size)}>
                    {size} 张/页
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <div className="flex items-center gap-1.5">
              <Button
                variant="outline"
                size="icon"
                className="size-9 rounded-lg border-stone-200 bg-white"
                disabled={safePage <= 1}
                title="首页"
                aria-label="首页"
                onClick={() => goToPage(1)}
              >
                <ChevronsLeft className="size-4" />
              </Button>
              <Button
                variant="outline"
                size="icon"
                className="size-9 rounded-lg border-stone-200 bg-white"
                disabled={safePage <= 1}
                title="上一页"
                aria-label="上一页"
                onClick={() => goToPage(safePage - 1)}
              >
                <ChevronLeft className="size-4" />
              </Button>
              <Button
                variant="outline"
                size="icon"
                className="size-9 rounded-lg border-stone-200 bg-white"
                disabled={safePage >= pageCount}
                title="下一页"
                aria-label="下一页"
                onClick={() => goToPage(safePage + 1)}
              >
                <ChevronRight className="size-4" />
              </Button>
              <Button
                variant="outline"
                size="icon"
                className="size-9 rounded-lg border-stone-200 bg-white"
                disabled={safePage >= pageCount}
                title="末页"
                aria-label="末页"
                onClick={() => goToPage(pageCount)}
              >
                <ChevronsRight className="size-4" />
              </Button>
            </div>
            {pageCount > 1 ? (
              <div className="flex items-center gap-1.5">
                <Input
                  type="number"
                  min={1}
                  max={pageCount}
                  inputMode="numeric"
                  value={jumpPageInput}
                  onChange={(event) => setJumpPageInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      handleJumpPage();
                    }
                  }}
                  placeholder={`1-${pageCount}`}
                  aria-label="跳转到指定页码"
                  className="h-9 w-24 rounded-lg border-stone-200 bg-white px-2.5 text-center text-sm"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-9 rounded-lg border-stone-200 bg-white px-3 text-xs"
                  disabled={!jumpPageInput.trim()}
                  onClick={handleJumpPage}
                >
                  跳转
                </Button>
              </div>
            ) : null}
          </div>
          {!isLoading && totalCount === 0 ? <div className="px-6 py-14 text-center text-sm text-stone-500">没有找到图片</div> : null}
        </CardContent>
      </Card>

      <Dialog open={dialogVisible} onOpenChange={(open) => { if (!open) closeDialog(); }}>
        <DialogContent className="max-w-sm overflow-hidden rounded-2xl">
          <DialogHeader>
            <DialogTitle className="pr-8">确认删除</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-stone-600">
            确定要删除这张图片吗？此操作不可恢复。
          </p>
          {deleteTarget ? (
            <div className="flex items-center gap-3 overflow-hidden rounded-xl border border-stone-200 bg-stone-50 p-3">
              <img
                src={deleteTarget.url}
                alt=""
                loading="lazy"
                decoding="async"
                className="size-16 shrink-0 rounded-lg object-cover"
              />
              <div className="min-w-0 overflow-hidden text-xs text-stone-500">
                <div className="truncate font-medium text-stone-700">{deleteTarget.name}</div>
                <div className="truncate">{deleteTarget.created_at}</div>
                <div>{formatSize(deleteTarget.size)}</div>
              </div>
            </div>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={closeDialog} className="rounded-xl">
              取消
            </Button>
            <Button variant="destructive" onClick={() => void handleDelete()} className="rounded-xl">
              <Trash2 className="mr-1 size-4" />
              删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ImageLightbox
        images={lightboxImages}
        currentIndex={lightboxIndex}
        open={lightboxOpen}
        onOpenChange={setLightboxOpen}
        onIndexChange={setLightboxIndex}
        isFavorite={(index) => {
          const item = currentRows[index];
          return item ? isFavorite(item) : false;
        }}
        onToggleFavorite={(index) => {
          const item = currentRows[index];
          if (item) handleToggleFavorite(item);
        }}
        onViewSource={(index) => {
          const item = currentRows[index];
          if (item) void showSources(item);
        }}
        onRequestDelete={(index) => {
          const item = currentRows[index];
          if (item) openDeleteDialog(item);
        }}
      />
      <Dialog open={Boolean(sourceImage)} onOpenChange={(open) => {
        if (!open) {
          sourceRequest.current += 1;
          setSourceImage(null);
        }
      }}>
        <DialogContent className="w-[min(94vw,460px)] rounded-2xl">
          <DialogHeader>
            <DialogTitle>图片来源</DialogTitle>
          </DialogHeader>
          <div className="max-h-[60dvh] space-y-2 overflow-y-auto">
            {sources === null ? <LoaderCircle className="mx-auto size-5 animate-spin" /> : null}
            {sources?.length === 0 ? (
              <p className="py-4 text-sm text-stone-500">当前账号没有可查看的来源会话。</p>
            ) : null}
            {sources?.map((source) => {
              const params = new URLSearchParams({
                conversation: source.conversation_id,
                turn: source.turn_id,
                kind: source.kind,
                image: source.image_id,
              });
              return (
                <a
                  key={params.toString()}
                  href={`/image?${params}`}
                  onClick={rememberView}
                  className="flex items-center gap-2 rounded-xl border border-stone-200 px-3 py-2.5 text-sm hover:bg-stone-50 dark:border-white/10 dark:hover:bg-white/5"
                >
                  <Badge variant="secondary">{source.kind === "result" ? "生成于" : "用作参考图"}</Badge>
                  <span className="min-w-0 flex-1 truncate">{source.title || "未命名会话"}</span>
                  <span className="shrink-0 text-xs text-stone-500">第 {source.turn_number} 轮</span>
                  <ChevronRight className="size-4" />
                </a>
              );
            })}
          </div>
        </DialogContent>
      </Dialog>
      <Dialog open={deleteMode === "selected"} onOpenChange={(open) => (!open ? setDeleteMode(null) : null)}>
        <DialogContent showCloseButton={false} className="rounded-2xl p-6">
          <DialogHeader className="gap-2">
            <DialogTitle>删除所选图片</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-stone-600">
            确认删除 {selectedCount} 张图片吗？仍在使用的参考图、遮罩和共用图片会跳过。删除后无法恢复。
          </p>
          <DialogFooter>
            <Button variant="outline" className="rounded-xl" onClick={() => setDeleteMode(null)} disabled={isDeleting}>
              取消
            </Button>
            <Button className="rounded-xl bg-rose-600 text-white hover:bg-rose-700" onClick={() => void confirmDelete()} disabled={isDeleting || selectedCount === 0}>
              {isDeleting ? <LoaderCircle className="size-4 animate-spin" /> : null}
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={Boolean(tagDeleteTarget)} onOpenChange={(open) => { if (!open) setTagDeleteTarget(null); }}>
        <DialogContent className="max-w-sm rounded-2xl">
          <DialogHeader>
            <DialogTitle>删除标签</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-stone-600">
            确定要删除标签 <span className="font-semibold">"{tagDeleteTarget}"</span> 吗？将从所有图片中移除该标签。
          </p>
          <DialogFooter>
            <Button variant="outline" className="rounded-xl" onClick={() => setTagDeleteTarget(null)}>
              取消
            </Button>
            <Button
              variant="destructive"
              className="rounded-xl"
              onClick={() => {
                if (tagDeleteTarget) void handleDeleteTag(tagDeleteTarget);
                setTagDeleteTarget(null);
              }}
            >
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

export default function ImageManagerPage() {
  const { isCheckingAuth, session } = useAuthGuard(["admin"]);
  if (isCheckingAuth || !session || session.role !== "admin") {
    return <div className="flex min-h-[40vh] items-center justify-center"><LoaderCircle className="size-5 animate-spin text-stone-400" /></div>;
  }
  return <ImageManagerContent />;
}
