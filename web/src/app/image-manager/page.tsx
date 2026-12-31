"use client";

import Link from "next/link";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, Brush, CalendarDays, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, Copy, Download, Ellipsis, HardDrive, Images, LoaderCircle, MessagesSquare, Minimize2, Plus, RefreshCw, Route, SearchX, SlidersHorizontal, Star, Tag, Trash2, X } from "lucide-react";
import { toast } from "sonner";

import { ConversationFilter, UNLINKED_CONVERSATION_ID, conversationDisplayLabel } from "@/app/image-manager/components/conversation-filter";
import { ImageSourcesDialog } from "@/app/image-manager/components/image-sources-dialog";
import { TagFilter } from "@/app/image-manager/components/tag-filter";
import { TagManagerDialog } from "@/app/image-manager/components/tag-manager-dialog";
import { DateRangeFilter } from "@/components/date-range-filter";
import { ImageLightbox } from "@/components/image-lightbox";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useBottomRegion, useBottomRegionMode, useWorkspaceHeaderSlot } from "@/components/shell/bottom-region";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogClose, DialogTrigger, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { compressAllImages, deleteManagedImages, deleteToTarget, downloadImages, downloadSingleImage, fetchImageSources, fetchImageStorage, fetchImageTags, fetchManagedImages, setImageFavorite, setImageTags, type ImageSource, type ImageStorageStats, type ImageTagCount, type ManagedImage, type ManagedImageConversation } from "@/lib/api";
import { useAuthGuard } from "@/lib/use-auth-guard";
import { cn } from "@/lib/utils";

const chip = "relative inline-flex h-9 shrink-0 select-none items-center gap-1.5 overflow-hidden rounded-full bg-surface-sunken/70 px-3.5 text-xs font-medium text-foreground transition-colors hover:bg-surface-sunken aria-pressed:bg-foreground aria-pressed:text-canvas";
const danger = "text-status-danger-fg hover:bg-status-danger-fg/10 hover:text-status-danger-fg";
const reveal = "transition-opacity md:[@media(hover:hover)_and_(pointer:fine)]:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100";
const hideOnHover = "transition-opacity md:[@media(hover:hover)_and_(pointer:fine)]:group-hover:opacity-0 md:[@media(hover:hover)_and_(pointer:fine)]:group-focus-within:opacity-0";

function formatMb(value: number) {
  return value >= 1024 ? (value / 1024).toFixed(1) + " GB" : value + " MB";
}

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

function normalizeTagCounts(data: { tags: string[]; items?: ImageTagCount[] }): ImageTagCount[] {
  if (Array.isArray(data.items)) {
    return data.items;
  }
  return (data.tags ?? []).map((tag) => ({ tag, count: 0 }));
}

function formatSize(size: number) {
  return size > 1024 * 1024 ? `${(size / 1024 / 1024).toFixed(2)} MB` : `${Math.ceil(size / 1024)} KB`;
}

function imageKey(item: ManagedImage) {
  return item.rel || item.url;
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
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [deleteStartDate, setDeleteStartDate] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<ManagedImage | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [tagCounts, setTagCounts] = useState<ImageTagCount[]>([]);
  const allTags = useMemo(() => tagCounts.map((item) => item.tag), [tagCounts]);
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
  useLayoutEffect(() => {
    const lastIndex = Math.max(0, lightboxImages.length - 1);
    setLightboxIndex((index) => Math.min(index, lastIndex));
    if (!lightboxImages.length) setLightboxOpen(false);
  }, [lightboxImages.length]);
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
    window.scrollTo({ top: 0, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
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
    setLoadError("");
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
      const validPage = Math.max(1, Math.min(data.page || requestedPage, data.page_count || 1));
      if (validPage !== requestedPage) setPage(validPage);
      setTagCounts(normalizeTagCounts(tagsData));
      setConversations(data.conversations ?? []);
      setUnlinkedCount(data.unlinked_count ?? 0);
      setUnlinkedTotal(data.unlinked_total ?? 0);
    } catch (error) {
      if (reqId === requestSeqRef.current) {
        const message = error instanceof Error && error.message ? error.message : "加载图片失败";
        setLoadError(message);
        toast.error(message);
      }
    } finally {
      if (reqId === requestSeqRef.current) {
        setIsLoading(false);
      }
    }
  }, [startDate, endDate, selectedConversationId, selectedTags, kind, page, pageSize]);

  const loadImagesRef = useRef(loadImages);
  useLayoutEffect(() => {
    loadImagesRef.current = loadImages;
  }, [loadImages]);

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
      setTagCounts(normalizeTagCounts(tagsData));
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
      setTagCounts(normalizeTagCounts(tagsData));
    } catch (error) {
      setItems((prev) => prev.map((i) => i.rel === item.rel ? { ...i, tags: previousTags } : i));
      toast.error(error instanceof Error ? error.message : "收藏操作失败");
    }
  };

  const handleTagRenamed = useCallback((oldTag: string, newTag: string) => {
    setItems((prev) => prev.map((item) => {
      const current = item.tags ?? [];
      if (!current.includes(oldTag)) return item;
      return { ...item, tags: Array.from(new Set(current.map((t) => (t === oldTag ? newTag : t)))) };
    }));
    setTagCounts((prev) => {
      const hasTarget = prev.some((item) => item.tag === newTag);
      if (hasTarget) return prev.filter((item) => item.tag !== oldTag);
      return prev.map((item) => (item.tag === oldTag ? { ...item, tag: newTag } : item));
    });
    const hadSelected = selectedTags.includes(oldTag);
    if (hadSelected) {
      setSelectedTags((prev) => Array.from(new Set(prev.map((t) => (t === oldTag ? newTag : t)))));
    } else {
      void loadImagesRef.current();
    }
  }, [selectedTags]);

  const handleTagDeleted = useCallback((tag: string) => {
    setItems((prev) => prev.map((item) => ({
      ...item,
      tags: (item.tags ?? []).filter((t) => t !== tag),
    })));
    setTagCounts((prev) => prev.filter((item) => item.tag !== tag));
    const hadSelected = selectedTags.includes(tag);
    if (hadSelected) {
      setSelectedTags((prev) => prev.filter((t) => t !== tag));
    } else {
      void loadImagesRef.current();
    }
  }, [selectedTags]);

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
    setIsLoading(true);
    setLoadError("");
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

  useBottomRegionMode(selectedPaths.length > 0 ? "selection" : null);
  const bottomMode = useBottomRegion();
  const [storageOpen, setStorageOpen] = useState(false);
  const [tagManagerOpen, setTagManagerOpen] = useState(false);
  const selectedCustomTags = useMemo(
    () => selectedTags.filter((tag) => tag && tag !== FAVORITE_TAG),
    [selectedTags],
  );
  const [busy, setBusy] = useState<"compress" | "clean" | null>(null);
  const locked = isSelectingAll || isDeleting || busy !== null;
  const filters = Number(Boolean(startDate || endDate)) + Number(Boolean(selectedConversationId)) + selectedTags.length + Number(Boolean(kind));
  const used = storage && storage.disk_total_mb > 0
    ? Math.max(0, Math.min(100, 100 - 100 * storage.disk_free_mb / storage.disk_total_mb)) : 0;
  const free = storage?.disk_free_mb;
  const tone = free === undefined ? "text-muted-foreground" : free < 200 ? "text-status-danger-fg" : free < 500 ? "text-status-warning-fg" : "text-status-success-fg";
  const meter = (
    <span className={cn("block h-1.5 overflow-hidden rounded-full bg-border-strong", tone)}>
      <span className="block h-full bg-current" style={{ width: used + "%" }} />
    </span>
  );
  const exportButton = (variant: "ghost" | "outline" = "ghost") => (
    <Button variant={variant} size="sm" className="w-full justify-start text-xs tabular-nums"
      disabled={!totalCount || isExportingUrls} onClick={() => void handleExportFilteredUrls()}>
      <Download />{isExportingUrls ? "正在导出…" : `导出当前筛选 URL（${totalCount}）`}
    </Button>
  );
  const refresh = () => { void loadImages(); void loadStorage(); };
  const initialStatsLoading = isLoading && unfilteredTotalCount === 0 && totalCount === 0;
  const skeletonAspect = thumbnailRatio === "auto" ? DEFAULT_THUMBNAIL_RATIO : thumbnailRatio;
  const header = useWorkspaceHeaderSlot(
    <>
      <span className="shrink-0 text-base font-semibold">图库</span>
      <span className="mr-auto truncate text-xs text-muted-foreground tabular-nums" title={`${totalCount} 张，共 ${unfilteredTotalCount} 张`}>
        {initialStatsLoading ? "加载中…" : `${totalCount} 张${filters > 0 ? ` · 筛选自 ${unfilteredTotalCount} 张` : ""}`}
      </span>
      <Popover>
        <PopoverTrigger asChild>
          <Button size="icon" variant="ghost" className="size-8" aria-label="图库更多操作"><Ellipsis /></Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-60 p-1">
          <Button variant="ghost" size="sm" className="w-full justify-start" onClick={() => setTagManagerOpen(true)}>
            <Tag />标签管理
          </Button>
          <Button variant="ghost" size="sm" className="w-full justify-start" onClick={() => setStorageOpen(true)}>
            <HardDrive />存储与磁盘运维
          </Button>
          {exportButton()}
          <Button variant="ghost" size="sm" className="w-full justify-start" disabled={isLoading} onClick={refresh}>
            <RefreshCw className={isLoading ? "animate-spin" : ""} />刷新
          </Button>
        </PopoverContent>
      </Popover>
    </>
  );
  const selectionControls = (
    <div className="flex shrink-0 items-center gap-3 whitespace-nowrap text-xs text-muted-foreground">
      <label className="flex cursor-pointer items-center gap-1.5">
        <Checkbox checked={currentPageSelected} disabled={locked || !currentRows.length}
          onCheckedChange={(checked) => togglePaths(currentRows.map(imageKey), Boolean(checked))} />本页全选
      </label>
      <label className="flex cursor-pointer items-center gap-1.5">
        <Checkbox checked={allSelected} disabled={locked || !totalCount}
          onCheckedChange={(checked) => void handleToggleSelectAllMatching(Boolean(checked))} />
        {isSelectingAll ? "全选中…" : "全选结果"}
      </label>
    </div>
  );
  const selectionActions = (
    <>
      <span className="font-medium tabular-nums">已选 {selectedPaths.length} 张</span>
      <div className="hidden border-x border-border px-3 md:block">{selectionControls}</div>
      <Button size="sm" className="max-md:px-2.5" disabled={locked || isDownloading} onClick={() => void handleBatchDownload()}>
        {isDownloading ? <LoaderCircle className="animate-spin" /> : <Download />}
        <span>下载<span className="hidden md:inline">所选</span></span>
      </Button>
      <Button size="sm" variant="ghost" className={cn(danger, "max-md:px-2.5")} disabled={locked} onClick={() => setDeleteMode("selected")}>
        <Trash2 /><span>删除<span className="hidden md:inline">所选</span></span>
      </Button>
      <Button size="sm" variant="ghost" className="max-md:px-2.5" disabled={locked} onClick={() => setSelectedPaths([])}>
        <span>取消<span className="hidden md:inline">选择</span></span>
      </Button>
    </>
  );
  const filterControls = (
    <>
      <ConversationFilter conversations={conversations} unlinkedCount={unlinkedCount}
        triggerClassName="md:w-auto md:max-w-48" value={selectedConversationId} onChange={setSelectedConversationId} />
      <DateRangeFilter startDate={startDate} endDate={endDate} onChange={(start, end) => { setStartDate(start); setEndDate(end); }} />
      <Select value={thumbnailRatio} onValueChange={handleThumbnailRatioChange}>
        <SelectTrigger
          className={cn("h-9 gap-1.5 rounded-full border-0 px-3.5 text-xs font-medium transition-colors md:w-auto",
            thumbnailRatio === DEFAULT_THUMBNAIL_RATIO ? "bg-surface-sunken/70 hover:bg-surface-sunken" : "bg-foreground text-canvas")}
          aria-label="缩略图显示比例" title="缩略图显示比例（保存在本机浏览器）"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {THUMBNAIL_RATIOS.map(({ value, label }) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
        </SelectContent>
      </Select>
    </>
  );

  return (
    <section className={cn("mx-auto min-w-0 max-w-[1320px] px-4 pt-6 pb-20 sm:px-6 lg:px-10 lg:pt-10",
      selectedPaths.length > 0 && "pb-24 max-md:pb-[calc(5rem+env(safe-area-inset-bottom))]")}>
      {header}
      <div className="mb-6 hidden flex-wrap items-end justify-between gap-4 md:flex">
        <div>
          <h1 className="apple-title text-[28px] leading-[1.12] font-semibold sm:text-[38px]">视觉图库</h1>
          <p className="mt-2 text-sm text-muted-foreground tabular-nums" aria-live="polite">
            {initialStatsLoading ? (
              <>
                正在加载图库…
                {free !== undefined && ` · 磁盘剩余 ${formatMb(free)}`}
              </>
            ) : (
              <>
                共 {unfilteredTotalCount} 张作品{filters > 0 && ` · 已筛选 ${totalCount} 张`}
                {free !== undefined && ` · 磁盘剩余 ${formatMb(free)}`}
              </>
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" className="rounded-full" onClick={() => setTagManagerOpen(true)}>
            <Tag />标签管理
          </Button>
          <Button variant="secondary" className="rounded-full tabular-nums" onClick={() => setStorageOpen(true)}
            title="存储与磁盘运维" aria-label="存储与磁盘运维">
            <HardDrive className={tone} />{free === undefined ? "存储与磁盘运维" : `剩余 ${formatMb(free)}`}
          </Button>
          <Button variant="outline" className="rounded-full" disabled={isLoading || storageLoading} onClick={refresh}>
            <RefreshCw className={isLoading || storageLoading ? "animate-spin" : ""} />刷新
          </Button>
        </div>
      </div>
      <div className="mb-6 flex flex-wrap items-center gap-2">
        <div className="hidden items-center gap-2 md:flex">
          {filterControls}
        </div>
        <Dialog>
          <DialogTrigger asChild>
            <Button variant="secondary" size="sm" className={cn("relative h-9 rounded-full md:hidden", filters > 0 && "bg-foreground text-canvas hover:bg-foreground/90")}>
              <SlidersHorizontal />筛选
              {filters > 0 && <span className="absolute -top-1.5 -right-1.5 min-w-4 rounded-full bg-primary px-1 text-xs text-primary-foreground tabular-nums">{filters}</span>}
            </Button>
          </DialogTrigger>
          <DialogContent className="max-w-sm">
            <DialogHeader><DialogTitle>图库筛选</DialogTitle></DialogHeader>
            {filterControls}
            {selectionControls}
            {exportButton()}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={clearFilters}>清除筛选</Button>
              <DialogClose asChild><Button>完成</Button></DialogClose>
            </div>
          </DialogContent>
        </Dialog>
        <div className="hide-scrollbar flex min-w-0 flex-1 items-center gap-2 overflow-x-auto whitespace-nowrap md:contents">
          <button className={chip} aria-pressed={selectedTags.includes(FAVORITE_TAG)} onClick={() => toggleFilterTag(FAVORITE_TAG)}>
            <Star className="size-3.5 fill-status-warning-dot text-status-warning-dot" />收藏
          </button>
          {(["reference", "generated"] as const).map((value) => (
            <button key={value} className={chip} aria-pressed={kind === value} onClick={() => setKind(kind === value ? "" : value)}>
              {value === "reference" ? "参考图" : "生成图"}
            </button>
          ))}
          <TagFilter
            tags={tagCounts}
            selectedTags={selectedTags}
            onToggleTag={toggleFilterTag}
            onClearCustomTags={() => {
              setSelectedTags((prev) => prev.filter((t) => t === FAVORITE_TAG));
              setPage(1);
            }}
            onOpenManager={() => setTagManagerOpen(true)}
          />
          {selectedCustomTags.map((tag) => (
            <button
              key={tag}
              type="button"
              className={cn(chip, "bg-foreground pr-2 text-canvas hover:bg-foreground/90")}
              title={`点击移除标签筛选：${tag}`}
              onClick={() => toggleFilterTag(tag)}
            >
              <span className="max-w-40 truncate">{tag}</span>
              <X className="size-3.5 shrink-0 opacity-75" />
            </button>
          ))}
        </div>
        {filters > 0 && <button className={chip} onClick={clearFilters}>清除</button>}
        <div className="ml-auto hidden md:block">{selectionControls}</div>
        <label className="flex shrink-0 items-center ml-1 gap-2 whitespace-nowrap text-xs md:hidden">
          <Checkbox checked={currentPageSelected} disabled={locked || !currentRows.length}
            onCheckedChange={(checked) => togglePaths(currentRows.map(imageKey), Boolean(checked))} />全选
        </label>
      </div>
      {selectedPaths.length > 0 && bottomMode === "selection" && (
        <div role="toolbar" aria-label="批量操作" className="fixed inset-x-0 bottom-0 z-40 whitespace-nowrap md:inset-x-auto md:bottom-5 md:left-1/2 md:-translate-x-1/2">
          <div className="liquid-dock hidden items-center gap-3 rounded-full px-5 py-2.5 text-sm md:flex">
            {selectionActions}
          </div>
          <div className="apple-nav flex h-[calc(56px+env(safe-area-inset-bottom))] items-center justify-between gap-1 border-t border-b-0 border-border px-3 pb-[env(safe-area-inset-bottom)] text-xs whitespace-nowrap md:hidden">
            {selectionActions}
          </div>
        </div>
      )}

      <Sheet open={storageOpen} onOpenChange={setStorageOpen}>
        <SheetContent side="right" className="w-full gap-5 bg-chrome px-5 pb-[calc(1.5rem+env(safe-area-inset-bottom))] text-sm sm:max-w-md">
          <SheetHeader className="border-b border-border px-0">
            <SheetTitle className="flex items-center gap-2"><HardDrive className="size-5" />存储与磁盘运维</SheetTitle>
          </SheetHeader>
          <div className="bento-card space-y-4 p-4 tabular-nums">
            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">磁盘总量 {storage && formatMb(storage.disk_total_mb)}</span>
              <Button size="sm" variant="outline" disabled={storageLoading} onClick={() => void loadStorage()}>
                <RefreshCw className={storageLoading ? "animate-spin" : ""} />刷新
              </Button>
            </div>
            {storage ? (
              <>
                <div className={cn("flex justify-between font-medium", tone)}>
                  <span>剩余空间 {formatMb(storage.disk_free_mb)}</span><span>已用 {used.toFixed(1)}%</span>
                </div>
                {meter}
                <div className="flex justify-between flex-wrap gap-2 rounded-2xl bg-surface-sunken/60 p-3">
                  <span>图片 {storage.image_count} 张</span><span>占用 {formatMb(storage.image_size_mb)}</span>
                </div>
              </>
            ) : <p>{storageLoading ? "正在读取磁盘…" : "无法读取磁盘，请刷新重试"}</p>}
          </div>
          <div className="space-y-2">
            <Button variant="outline" size="sm" className="w-full justify-start" disabled={locked} onClick={async () => {
              setBusy("compress");
              setCompressResult("");
              try {
                const result = await compressAllImages();
                setCompressResult(`已压缩 ${result.compressed} 张，节省 ${result.saved_mb} MB`);
                void loadStorage();
                void loadImagesRef.current();
              } catch { setCompressResult("压缩失败"); }
              finally { setBusy(null); }
            }}>
              {busy === "compress" ? <LoaderCircle className="animate-spin" /> : <Minimize2 />}无损压缩优化
            </Button>
            {compressResult && <p role="status" className="px-3 text-xs text-muted-foreground">{compressResult}</p>}
            {exportButton("outline")}
          </div>
          <div className="space-y-3 rounded-2xl bg-surface-sunken/60 p-4">
            <h3 className="font-medium">删除图片</h3>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" className={cn(danger, "flex-1")} variant="outline" disabled={locked} onClick={() => {
                setStorageOpen(false);
                setDeleteMode("byDate");
              }}><CalendarDays />按日期删除</Button>
              <Button size="sm" className={cn(danger, "flex-1")} variant="outline" disabled={locked} onClick={() => {
                setStorageOpen(false);
                setDeleteConversationId("");
                setDeleteMode("byConversation");
              }}><MessagesSquare />按会话删除</Button>
            </div>
          </div>
          <form className="space-y-3 rounded-2xl bg-surface-sunken/60 p-4" onSubmit={async (event) => {
            event.preventDefault();
            if (locked || !targetFreeMb) return;
            const epoch = filterEpoch.current;
            setBusy("clean");
            try {
              const result = await deleteToTarget(targetFreeMb);
              toast.success(`已删除 ${result.removed} 张图片，释放 ${result.freed_mb ?? 0} MB`);
              void loadStorage();
              if (epoch === filterEpoch.current) {
                setSelectedPaths([]);
                void loadImages();
              }
            } catch { toast.error("清理失败"); }
            finally { setBusy(null); }
          }}>
            <label htmlFor="target-free" className="font-medium">清理至目标剩余空间</label>
            <p className="text-xs text-muted-foreground">执行清理会永久删除图片，请先核对目标值。</p>
            <div className="flex items-center gap-2 whitespace-nowrap">
              <Input id="target-free" className="h-9 min-w-0 flex-1 rounded-full bg-surface text-base tabular-nums md:text-sm" type="number" min={50} required
                value={targetFreeMb || ""} onChange={(event) => setTargetFreeMb(Number(event.target.value))} />
              MB 剩余
              <Button type="submit" variant="destructive" disabled={locked}>
                {busy === "clean" ? <LoaderCircle className="animate-spin" /> : <Brush />}执行
              </Button>
            </div>
          </form>
        </SheetContent>
      </Sheet>

      {/* Delete by date dialog */}
      <Dialog open={deleteMode === "byDate"} onOpenChange={() => setDeleteMode(null)}>
        <DialogContent className="sm:max-w-md rounded-2xl">
          <DialogHeader><DialogTitle>删除截至所选日期的图片（包含当天）</DialogTitle></DialogHeader>
          <div className="space-y-4">
            <div className="flex items-center gap-2">
              <label htmlFor="delete-cutoff" className="text-sm text-muted-foreground shrink-0">截止日期</label>
              <Input id="delete-cutoff" className="h-9 min-w-0 flex-1 text-base md:text-sm" type="date" disabled={isDeleting} value={deleteStartDate} onChange={(e) => setDeleteStartDate(e.target.value)} />
            </div>
            <p className="text-sm text-muted-foreground">
              {deleteStartDate
                ? `确认永久删除截至 ${deleteStartDate}（包含当天）的所有图片及其缩略图吗？此操作不可撤销。`
                : "请选择截止日期。删除范围包含所选日期当天及此前的图片和缩略图。"}
            </p>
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
              确认删除（含当天）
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
              <label className="text-sm text-muted-foreground shrink-0">会话</label>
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
            <p className="text-xs text-muted-foreground">
              {deleteConversationId
                ? `将删除「${conversationDisplayLabel(conversations, deleteConversationId, "未关联")}」的全部 ${deleteTargetConversationTotal} 张图片（不受当前日期与筛选影响），包含缩略图与标签。`
                : "选择会话或「未关联」后，将删除其全部图片。"}
            </p>
            <p className="text-xs text-status-danger-fg">此操作不可撤销；对应会话的历史记录里这些图会显示为失效图片。</p>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDeleteMode(null)}>取消</Button>
            <Button variant="destructive" disabled={!deleteConversationId || locked}
              onClick={() => void confirmDelete()}>
              {isDeleting ? <LoaderCircle className="size-4 animate-spin" /> : null}
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {isLoading && currentRows.length === 0 ? (
        <div role="status" aria-live="polite" className="space-y-4">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <LoaderCircle className="size-3.5 animate-spin text-focus-accent" />
            <span>正在加载图片…</span>
          </div>
          <div className="grid grid-cols-2 gap-4 md:grid-cols-4 md:gap-5" aria-hidden="true">
            {Array.from({ length: 8 }).map((_, index) => (
              <div key={index} className="min-w-0">
                <div
                  style={{ aspectRatio: skeletonAspect }}
                  className="w-full animate-pulse rounded-[20px] bg-surface-sunken shadow-[var(--card-shadow)]"
                />
                <div className="mt-2.5 space-y-2 px-1 pb-2">
                  <div className="h-3.5 w-3/4 animate-pulse rounded-full bg-surface-sunken" />
                  <div className="flex items-center gap-1.5">
                    <div className="h-5 w-14 animate-pulse rounded-full bg-surface-sunken/80" />
                    <div className="h-5 w-16 animate-pulse rounded-full bg-surface-sunken/70" />
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : !isLoading && loadError && currentRows.length === 0 ? (
        <div role="alert" className="bento-card flex flex-col items-center justify-center px-6 py-16 text-center">
          <div className="mb-4 grid size-14 place-items-center rounded-full bg-status-danger-fg/10 text-status-danger-fg">
            <AlertCircle className="size-6" />
          </div>
          <h2 className="text-base font-semibold text-foreground">加载图库失败</h2>
          <p className="mt-1.5 max-w-md text-xs leading-relaxed text-muted-foreground break-all">{loadError}</p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
            <Button type="button" className="rounded-full" onClick={() => void loadImages(page)}>
              <RefreshCw className="size-4" />
              重新加载
            </Button>
          </div>
        </div>
      ) : !isLoading && currentRows.length === 0 ? (
        <div className="bento-card flex flex-col items-center justify-center px-6 py-16 text-center">
          <div className="mb-4 grid size-14 place-items-center rounded-full bg-surface-sunken text-muted-foreground">
            {filters > 0 ? <SearchX className="size-6" /> : <Images className="size-6" />}
          </div>
          <h2 className="text-base font-semibold text-foreground">
            {filters > 0 ? "没有符合筛选条件的图片" : "图库还没有图片"}
          </h2>
          <p className="mt-1.5 max-w-md text-xs leading-relaxed text-muted-foreground">
            {filters > 0
              ? "当前会话、日期或标签筛选下暂无匹配作品，试试调整或清空筛选条件。"
              : "在图像创作中生成作品或上传参考图后，图片会自动归档并展示在这里。"}
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
            {filters > 0 ? (
              <Button type="button" className="rounded-full" onClick={clearFilters}>
                清除全部筛选
              </Button>
            ) : (
              <>
                <Button asChild className="rounded-full">
                  <Link href="/image">前往图像创作</Link>
                </Button>
                <Button type="button" variant="outline" className="rounded-full" onClick={refresh}>
                  <RefreshCw className="size-4" />
                  刷新
                </Button>
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="relative">
          {isLoading ? (
            <div className="pointer-events-none sticky top-20 z-20 flex h-0 justify-center overflow-visible">
              <div
                role="status"
                aria-live="polite"
                className="flex h-fit items-center gap-2 rounded-full liquid-dock px-4 py-1.5 text-xs font-medium text-foreground"
              >
                <LoaderCircle className="size-3.5 animate-spin text-focus-accent" />
                <span>正在加载图片…</span>
              </div>
            </div>
          ) : null}
          <div className={cn("grid grid-cols-2 gap-4 transition-opacity duration-200 md:grid-cols-4 md:gap-5", isLoading && "pointer-events-none opacity-55")}>
        {currentRows.map((item, imageIndex) => {
          const key = imageKey(item);
          const selected = selectedSet.has(key);
          const favorite = isFavorite(item);
          const conversation = item.conversation_id ? item.conversation_title || "未命名会话" : "未关联会话";
          const itemTags = item.tags ?? [];
          return (
            <article key={key} className="min-w-0">
              <div className={cn("group relative isolate overflow-hidden rounded-[20px] bg-surface-sunken shadow-[var(--card-shadow)]", selected && "viewfinder-selected after:rounded-[16px]")}>
                <div className="relative">
                  <button type="button" style={{ aspectRatio: resolveThumbnailAspect(item, thumbnailRatio) }}
                    className="block w-full cursor-zoom-in focus-visible:outline-offset-[-4px]"
                    onClick={() => { setLightboxIndex(imageIndex); setLightboxOpen(true); }}>
                    <img src={item.url} alt={item.name} loading="lazy" decoding="async" className="block h-full w-full object-contain transition-transform duration-300 group-hover:scale-[1.015]" />
                  </button>
                  <label className={cn("absolute top-2 left-2 cursor-pointer rounded-full bg-black/40 backdrop-blur-md", !selected && reveal)}>
                    <Checkbox aria-label={`选择图片 ${imageIndex + 1}`} className="m-1.5 grid size-5 place-items-center rounded-full border-white/90 bg-transparent"
                      checked={selected} disabled={locked} onCheckedChange={(checked) => togglePaths([key], Boolean(checked))} />
                  </label>
                  <button className={cn("absolute top-2 right-2 grid size-8 place-items-center rounded-full bg-black/45 text-white backdrop-blur-md", !favorite && reveal)}
                    title={favorite ? "取消收藏" : "收藏"} aria-pressed={favorite} onClick={() => void handleToggleFavorite(item)}>
                    <Star className={cn("size-4", favorite && "fill-status-warning-dot text-status-warning-dot")} />
                  </button>
                  <div
                    className={cn(
                      "pointer-events-none absolute inset-x-0 bottom-0 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 bg-gradient-to-t from-black/75 via-black/40 to-transparent px-2.5 pt-7 pb-2 text-[11px] leading-tight text-white/95 tabular-nums [text-shadow:0_1px_2px_rgb(0_0_0_/_60%)]",
                      hideOnHover,
                    )}
                  >
                    <span className="whitespace-nowrap">
                      {item.width && item.height ? `${item.width}×${item.height}` : "—"} · {formatSize(item.size)}
                    </span>
                    <time className="whitespace-nowrap text-white/85" title={item.created_at}>
                      <span className="sm:hidden">{item.created_at.slice(5, 16)}</span>
                      <span className="hidden sm:inline">{item.created_at}</span>
                    </time>
                  </div>
                </div>
                <div className={cn(
                  "flex items-center justify-between bg-black/75 px-1 py-0.5 text-white backdrop-blur-md [&_button]:grid [&_button]:h-8 [&_button]:flex-1 [&_button]:place-items-center [&_button]:rounded-full [&_button:hover]:bg-white/20 [&_svg]:size-4",
                  "md:[@media(hover:hover)_and_(pointer:fine)]:absolute md:[@media(hover:hover)_and_(pointer:fine)]:inset-x-2 md:[@media(hover:hover)_and_(pointer:fine)]:bottom-2 md:[@media(hover:hover)_and_(pointer:fine)]:mx-auto md:[@media(hover:hover)_and_(pointer:fine)]:max-w-48 md:[@media(hover:hover)_and_(pointer:fine)]:rounded-full md:[@media(hover:hover)_and_(pointer:fine)]:bg-black/50 md:[@media(hover:hover)_and_(pointer:fine)]:p-0.5",
                  reveal,
                )}>
                  <button title="查看来源" onClick={() => void showSources(item)}><Route /></button>
                  <button title="下载图片" onClick={() => void handleSingleDownload(item)}><Download /></button>
                  <button title="复制地址" onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(item.url);
                      toast.success("图片地址已复制");
                    } catch { toast.error("无法复制图片地址"); }
                  }}><Copy /></button>
                  <button title="删除图片" className="hover:bg-destructive-bg-hover" disabled={locked} onClick={() => openDeleteDialog(item)}><Trash2 /></button>
                </div>
              </div>
              <div className="mt-2.5 space-y-1.5 px-1 pb-2 text-xs text-muted-foreground">
                <div className="flex min-w-0 items-center gap-1.5">
                  {item.conversation_id ? (
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 items-center gap-1 text-left font-medium text-foreground transition-colors hover:text-focus-accent"
                      title={`按会话筛选：${conversation}`}
                      onClick={() => { setSelectedConversationId(item.conversation_id || ""); setPage(1); }}
                    >
                      <MessagesSquare className="size-3 shrink-0 text-muted-foreground" />
                      <span className="truncate">{conversation}</span>
                    </button>
                  ) : (
                    <span className="min-w-0 flex-1 truncate">{conversation}</span>
                  )}
                  {item.is_reference && (
                    <Badge variant="outline" className="shrink-0 rounded-full px-1.5 py-0 text-[11px]">
                      参考图
                    </Badge>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  {itemTags.map((tag) => (
                    <Badge key={tag} variant="secondary" title={tag} className="min-w-0 max-w-full gap-0.5 rounded-full py-0 pr-0.5 text-xs">
                      <span className="min-w-0 truncate">{tag}</span>
                      <button
                        type="button"
                        aria-label={`移除标签 ${tag}`}
                        className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-full hover:bg-border-strong"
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
                        className={cn(
                          "inline-flex h-5 shrink-0 items-center justify-center gap-0.5 rounded-full border border-dashed border-border-strong text-[11px] text-subtle-foreground transition-colors hover:border-foreground hover:text-foreground",
                          itemTags.length === 0 ? "px-2" : "w-5",
                        )}
                        title="添加标签"
                        aria-label="添加标签"
                      >
                        <Plus className="size-3" />
                        {itemTags.length === 0 ? <span>标签</span> : null}
                      </button>
                    </PopoverTrigger>
                    <PopoverContent align="start" className="w-64 rounded-2xl p-3">
                      <div className="space-y-2">
                        <div className="text-xs font-medium text-muted-foreground">添加标签</div>
                        {allTags.filter((t) => !itemTags.includes(t)).length > 0 ? (
                          <div className="flex max-h-40 flex-wrap gap-1 overflow-auto border-b border-border pb-2">
                            {allTags.filter((t) => !itemTags.includes(t)).map((tag) => (
                              <button
                                key={tag}
                                type="button"
                                className="max-w-full"
                                title={tag}
                                onClick={() => {
                                  void handleSetTags(item, [...itemTags, tag]);
                                  setTagEditTarget(null);
                                }}
                              >
                                <Badge variant="outline" className="min-w-0 max-w-full cursor-pointer rounded-full text-xs hover:bg-surface-sunken">
                                  <span className="min-w-0 truncate">{tag}</span>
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
                            className="h-8 rounded-full text-base md:text-xs"
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                                e.preventDefault();
                                handleAddTag(item);
                              }
                            }}
                          />
                          <Button
                            size="icon"
                            variant="outline"
                            aria-label="确认添加标签"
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
            </article>
          );
        })}
          </div>
        </div>
      )}
      {totalCount > 0 ? (
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border mt-8 py-5 text-xs tabular-nums text-muted-foreground">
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
          <SelectTrigger className="h-9 w-[104px] rounded-full border-border bg-surface text-xs text-muted-foreground">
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
            className="size-9 rounded-full border-border bg-surface"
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
            className="size-9 rounded-full border-border bg-surface"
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
            className="size-9 rounded-full border-border bg-surface"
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
            className="size-9 rounded-full border-border bg-surface"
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
              className="h-9 w-24 rounded-full border-border bg-surface px-2.5 text-center text-base md:text-sm"
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-9 rounded-full border-border bg-surface px-3 text-xs"
              disabled={!jumpPageInput.trim()}
              onClick={handleJumpPage}
            >
              跳转
            </Button>
          </div>
        ) : null}
      </div>
      ) : null}

      <Dialog open={dialogVisible} onOpenChange={(open) => { if (!open) closeDialog(); }}>
        <DialogContent className="max-w-sm overflow-hidden rounded-2xl">
          <DialogHeader>
            <DialogTitle className="pr-8">确认删除</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            确定要删除这张图片吗？此操作不可恢复。
          </p>
          {deleteTarget ? (
            <div className="flex items-center gap-3 overflow-hidden rounded-xl border border-border bg-surface-sunken p-3">
              <img
                src={deleteTarget.url}
                alt=""
                loading="lazy"
                decoding="async"
                className="size-16 shrink-0 rounded-lg object-cover"
              />
              <div className="min-w-0 overflow-hidden text-xs text-muted-foreground">
                <div className="truncate font-medium text-foreground">{deleteTarget.name}</div>
                <div className="truncate">{deleteTarget.created_at}</div>
                <div>{formatSize(deleteTarget.size)}</div>
              </div>
            </div>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={closeDialog}>
              取消
            </Button>
            <Button variant="destructive" onClick={() => void handleDelete()}>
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
        getTags={(index) => currentRows[index]?.tags ?? []}
        availableTags={allTags}
        canEditTags={(index) => Boolean(currentRows[index])}
        onSetTags={(index, nextTags) => {
          const item = currentRows[index];
          if (item) void handleSetTags(item, nextTags);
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
      <ImageSourcesDialog
        open={Boolean(sourceImage)}
        sources={sources}
        onOpenChange={(open) => {
          if (!open) {
            sourceRequest.current += 1;
            setSourceImage(null);
          }
        }}
        onNavigate={rememberView}
      />
      <Dialog open={deleteMode === "selected"} onOpenChange={(open) => (!open ? setDeleteMode(null) : null)}>
        <DialogContent showCloseButton={false} className="rounded-2xl p-6">
          <DialogHeader className="gap-2">
            <DialogTitle>删除所选图片</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            确认删除 {selectedCount} 张图片吗？仍在使用的参考图、遮罩和共用图片会跳过。删除后无法恢复。
          </p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteMode(null)} disabled={isDeleting}>
              取消
            </Button>
            <Button variant="destructive" onClick={() => void confirmDelete()} disabled={isDeleting || selectedCount === 0}>
              {isDeleting ? <LoaderCircle className="size-4 animate-spin" /> : null}
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <TagManagerDialog
        open={tagManagerOpen}
        onOpenChange={setTagManagerOpen}
        conversations={conversations}
        tagCounts={tagCounts}
        defaultConversationId={selectedConversationId}
        onTagRenamed={handleTagRenamed}
        onTagDeleted={handleTagDeleted}
        onRulesApplied={() => {
          void loadImagesRef.current();
        }}
        onFilterByTag={(nextTag) => {
          setSelectedTags([nextTag]);
        }}
      />
    </section>
  );
}

export default function ImageManagerPage() {
  const { isCheckingAuth, session } = useAuthGuard(["admin"]);
  if (isCheckingAuth || !session || session.role !== "admin") {
    return <div className="flex min-h-[40vh] items-center justify-center"><LoaderCircle className="size-5 animate-spin text-subtle-foreground" /></div>;
  }
  return <ImageManagerContent />;
}
