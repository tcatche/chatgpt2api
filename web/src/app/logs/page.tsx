"use client";

import { useCallback, useEffect, useRef, useMemo, useState } from "react";
import { ChevronLeft, ChevronRight, ImageIcon, LoaderCircle, RefreshCw, Copy, X, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { DateRangeFilter } from "@/components/date-range-filter";
import { ImageLightbox } from "@/components/image-lightbox";
import { ImageThumbnail, getImageThumbnailUrl } from "@/components/image-thumbnail";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { useBottomRegion, useBottomRegionMode } from "@/components/shell/bottom-region";
import { deleteSystemLogs, fetchSystemLogs, type SystemLog } from "@/lib/api";
import { useAuthGuard } from "@/lib/use-auth-guard";

const LogType = {
  Call: "call",
  Account: "account",
} as const;

const typeLabels: Record<string, string> = {
  [LogType.Call]: "调用日志",
  [LogType.Account]: "账号管理日志",
};

function getDetailText(item: SystemLog, key: string) {
  const value = item.detail?.[key];
  return typeof value === "string" || typeof value === "number" ? String(value) : "-";
}

function formatDuration(item: SystemLog) {
  const value = item.detail?.duration_ms;
  return typeof value === "number" ? `${(value / 1000).toFixed(2)} s` : "-";
}

function getUrls(item: SystemLog | null) {
  const urls = item?.detail?.urls;
  return Array.isArray(urls) ? urls.filter((url): url is string => typeof url === "string") : [];
}

function getStatus(item: SystemLog) {
  const status = item.detail?.status;
  if (status === "success") return "成功";
  if (status === "failed") return "失败";
  return "-";
}

function Status({ item }: { item: SystemLog }) {
  const status = getStatus(item);
  if (status === "-") return null;
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-xs", status === "失败" ? "text-status-danger-fg" : "text-status-success-fg")}>
      <span className={cn("size-1.5 rounded-full", status === "失败" ? "bg-status-danger-dot" : "bg-status-success-dot")} />{status}
    </span>
  );
}

function LogsContent() {
  const [items, setItems] = useState<SystemLog[]>([]);
  const [type, setType] = useState<string>(LogType.Call);
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const request = useRef(0);
  const [desktop, setDesktop] = useState(false);
  const [wrap, setWrap] = useState(true);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [lightboxIndex, setLightboxIndex] = useState(0);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [isLoading, setIsLoading] = useState(true);
  const [isDeleting, setIsDeleting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [deletingItems, setDeletingItems] = useState<SystemLog[]>([]);
  const bottomMode = useBottomRegion();
  useBottomRegionMode(selectedIds.length > 0 ? "selection" : null);
  const detailLog = items.find(item => item.id === detailId) ?? null;
  const detailUrls = getUrls(detailLog);
  const detailImages = detailUrls.map((url, index) => ({ id: `${index}`, src: url }));
  const isCallLog = type === LogType.Call;
  const pageSize = 10;
  const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
  const safePage = Math.min(page, pageCount);
  const currentRows = items.slice((safePage - 1) * pageSize, safePage * pageSize);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const currentPageSelected = currentRows.length > 0 && currentRows.every((item) => selectedSet.has(item.id));
  const allSelected = items.length > 0 && items.every((item) => selectedSet.has(item.id));

  const previews = desktop && isCallLog && !detailLog;
  const columns = previews
    ? "lg:grid-cols-[24%_18%_14%_64px_minmax(0,1fr)]"
    : isCallLog
      ? "lg:grid-cols-[22%_16%_12%_56px_minmax(0,1fr)_36px]"
      : "lg:grid-cols-[22%_24%_minmax(0,1fr)_36px]";

  const loadLogs = useCallback(async () => {
    const seq = ++request.current;
    setIsLoading(true);
    try {
      const data = await fetchSystemLogs({ type, start_date: startDate, end_date: endDate });
      if (seq !== request.current) return;
      setItems(data.items);
      setSelectedIds((current) => current.filter((id) => data.items.some((item) => item.id === id)));
      setDetailId(id => data.items.some(item => item.id === id) ? id : null);
    } catch (error) {
      if (seq !== request.current) return;
      toast.error(error instanceof Error ? error.message : "加载日志失败");
    } finally {
      if (seq === request.current) setIsLoading(false);
    }
  }, [type, startDate, endDate]);

  function resetResults() {
    request.current++;
    setDetailId(null);
    setLightboxOpen(false);
    setItems([]);
    setSelectedIds([]);
    setPage(1);
  }

  function changeDates(start: string, end: string) {
    if (start === startDate && end === endDate) return;
    resetResults();
    setStartDate(start);
    setEndDate(end);
  }

  const toggleIds = (ids: string[], checked: boolean) => {
    setSelectedIds((current) => checked ? Array.from(new Set([...current, ...ids])) : current.filter((id) => !ids.includes(id)));
  };

  const confirmDelete = async () => {
    const ids = deletingItems.map((item) => item.id);
    if (ids.length === 0) return;
    setIsDeleting(true);
    try {
      const data = await deleteSystemLogs(ids);
      toast.success(`已删除 ${data.removed} 条日志`);
      setDeletingItems([]);
      setSelectedIds((current) => current.filter((id) => !ids.includes(id)));
      setDetailId(current => current && ids.includes(current) ? null : current);
      setItems(current => current.filter(item => !ids.includes(item.id)));
      await loadLogs();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "删除日志失败");
    } finally {
      setIsDeleting(false);
    }
  };

  useEffect(() => {
    const media = window.matchMedia("(min-width: 64rem)");
    const sync = () => setDesktop(media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    void loadLogs();
    return () => { request.current++; };
  }, [loadLogs]);

  const json = JSON.stringify(detailLog?.detail ?? {}, null, 2);
  const errorMessage = detailLog?.detail?.error;
  const inspector = detailLog && (
    <div key={detailLog.id} className="min-w-0 text-sm">
      <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-border bg-surface/85 px-4 py-3 backdrop-blur-xl sm:px-5">
        <h2 className="font-semibold">日志详情</h2>
        <Status item={detailLog} />
        <span className="text-xs tabular-nums text-muted-foreground">{formatDuration(detailLog)}</span>
        <Button variant="ghost" size="icon" aria-label="删除日志" className="ml-auto text-status-danger-fg" onClick={() => setDeletingItems([detailLog])}><Trash2 /></Button>
        <Button variant="ghost" size="icon" aria-label="关闭详情" onClick={() => setDetailId(null)}><X /></Button>
      </div>
      <div className="min-w-0 space-y-5 p-5 sm:p-6 break-all">
        {Boolean(errorMessage) && <p className="rounded-xl bg-status-danger-fg/10 p-3 whitespace-pre-wrap text-status-danger-fg">{typeof errorMessage === "string" ? errorMessage : JSON.stringify(errorMessage)}</p>}
        <p>{detailLog.summary}</p>
        <dl className="space-y-3 text-[13px] tabular-nums">
          {Object.entries({time:detailLog.time, type:detailLog.type, ...detailLog.detail})
            .filter(([key,value]) => !["error","urls"].includes(key) && typeof value !== "object")
            .map(([key,value]) => (
              <div key={key} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-4">
                <dt className="text-muted-foreground">{key}</dt><dd className="text-right">{String(value)}</dd>
              </div>
            ))}
        </dl>
        {detailUrls.length > 0 && <div className="grid grid-cols-4 gap-2">
          {detailUrls.map((url,index) => (
            <button key={index} aria-label={`查看图片 ${index+1}`} className="aspect-square overflow-hidden rounded-xl" onClick={() => { setLightboxIndex(index); setLightboxOpen(true); }}>
              <ImageThumbnail src={url} thumbnailSrc={getImageThumbnailUrl(url)} className="size-full" />
            </button>
          ))}
        </div>}
        <div className="flex items-center gap-2">
          <strong className="mr-auto font-mono">JSON</strong>
          <label className="flex items-center gap-1 text-xs"><Checkbox checked={wrap} onCheckedChange={v => setWrap(!!v)} />自动换行</label>
          <Button variant="secondary" size="sm" onClick={async () => {
            try {
              await navigator.clipboard.writeText(json);
              toast.success("JSON 已复制");
            } catch { toast.error("无法访问剪贴板"); }
          }}><Copy />复制</Button>
        </div>
        <pre className={cn("thin-scroll overflow-x-auto rounded-2xl bg-surface-sunken/70 p-4 font-mono text-xs leading-5", wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre")}>{json}</pre>
      </div>
    </div>
  );

  return (
    <section className={cn("mx-auto max-w-[1260px] px-4 pt-6 pb-20 tabular-nums sm:px-6 lg:px-10 lg:pt-10", selectedIds.length && "pb-[calc(6rem+env(safe-area-inset-bottom))]")}>
      <header className="mb-7 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="apple-title text-[28px] leading-[1.12] font-semibold sm:text-[36px]">系统日志</h1>
          <p className="mt-2 text-sm text-muted-foreground tabular-nums" aria-live="polite">
            {typeLabels[type]} · {isLoading ? "正在加载…" : `共 ${items.length} 条`}
          </p>
        </div>
        <div className="flex max-w-full items-center gap-2 sm:gap-3">
          <div role="group" aria-label="日志类型" className="flex rounded-full bg-surface-sunken p-1">
            {Object.entries(typeLabels).map(([key, label]) => (
              <button key={key} aria-pressed={type === key} aria-label={label} onClick={() => {
                if (type === key) return;
                resetResults();
                setType(key);
              }} className="rounded-full px-3 py-2 text-xs font-medium whitespace-nowrap text-muted-foreground transition-colors hover:text-foreground aria-pressed:bg-surface aria-pressed:text-foreground aria-pressed:shadow-xs sm:px-4 sm:text-sm">
                {label}
              </button>
            ))}
          </div>
          <Button variant="secondary" className="max-sm:size-9 max-sm:p-0" aria-label="刷新" disabled={isLoading} onClick={() => void loadLogs()}>
            <RefreshCw className={isLoading ? "animate-spin" : ""} />
            <span className="hidden sm:inline">刷新</span>
          </Button>
        </div>
      </header>
      <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 text-[13px] text-muted-foreground [&_[data-slot=popover-trigger]]:rounded-full">
        <DateRangeFilter startDate={startDate} endDate={endDate} onChange={changeDates} />
        <Button size="sm" variant="ghost" className="px-2 text-muted-foreground" disabled={!startDate && !endDate} onClick={() => changeDates("", "")}>清除筛选</Button>
        <div className="flex items-center gap-5 sm:ml-auto">
          <label className="flex h-8 cursor-pointer items-center gap-2">
            <Checkbox checked={currentPageSelected} onCheckedChange={v => toggleIds(currentRows.map(item => item.id), !!v)} />本页全选
          </label>
          <label className="flex h-8 items-center cursor-pointer gap-2">
            <Checkbox checked={allSelected} onCheckedChange={v => toggleIds(items.map(item => item.id), !!v)} />全选结果
          </label>
        </div>
      </div>
      {selectedIds.length > 0 && bottomMode === "selection" && <div className="liquid-dock fixed inset-x-3 bottom-[calc(0.75rem+env(safe-area-inset-bottom))] z-40 flex items-center justify-between gap-1 rounded-full px-5 py-2.5 text-sm whitespace-nowrap max-md:px-3 max-md:text-xs max-md:[&_button]:px-2 md:inset-x-auto md:bottom-5 md:left-1/2 md:-translate-x-1/2 md:gap-3">
        已选 {selectedIds.length} 条
        <Button size="sm" variant="ghost" className="text-status-danger-fg" disabled={isDeleting} onClick={() => setDeletingItems(items.filter(item => selectedSet.has(item.id)))}><Trash2 />删除所选</Button>
        <Button size="sm" variant="ghost" onClick={() => setSelectedIds([])}>取消选择</Button>
      </div>}
      <div className={cn("grid min-w-0 grid-cols-1 items-start gap-6", detailLog && "lg:grid-cols-[minmax(0,1fr)_38%] xl:grid-cols-[minmax(0,1fr)_460px]")}>
        <div className="bento-card min-w-0 divide-y divide-border overflow-hidden text-xs">
          <div className={cn("relative hidden items-center gap-x-2 bg-surface-sunken/40 py-3.5 pr-14 pl-[52px] text-muted-foreground lg:grid", columns, previews && "pr-[184px]")}>
            <span>时间</span><span>类型 / 状态</span>
            {isCallLog && <><span>令牌名称</span><span className="text-right">耗时</span></>}
            <span>简述</span><span className={previews ? "absolute right-14" : ""}>图片</span>
          </div>
          {currentRows.map(item => {
            const count = getUrls(item).length;
            return (
              <div key={item.id} className={cn("flex items-center gap-2 px-3 transition-colors hover:bg-surface-sunken/45 sm:px-4", detailId === item.id && "bg-focus-accent/5 shadow-[inset_3px_0_var(--focus-accent)]")}>
                <label className="grid size-7 shrink-0 place-items-center"><Checkbox aria-label={`选择日志 ${item.time}`} checked={selectedSet.has(item.id)} onCheckedChange={v => toggleIds([item.id],!!v)} /></label>
                <button onClick={() => setDetailId(item.id)} className={cn("grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1.5 py-3 text-left lg:py-3.5", columns)}>
                  <time className="truncate text-muted-foreground lg:whitespace-normal lg:leading-5">{item.time}</time>
                  <span className="col-start-1 row-start-2 flex min-w-0 items-center gap-2 whitespace-nowrap lg:col-auto lg:row-auto lg:flex-wrap lg:gap-1">
                    {typeLabels[item.type] || item.type}<Status item={item} />
                    {isCallLog && <span className="truncate text-muted-foreground lg:hidden">{getDetailText(item,"key_name")}</span>}
                  </span>
                  {isCallLog && <>
                    <span className="hidden truncate lg:block">{getDetailText(item,"key_name")}</span>
                    <span className="col-start-2 row-start-1 text-right lg:col-auto lg:row-auto">{formatDuration(item)}</span>
                  </>}
                  <span className="col-start-1 row-start-3 truncate text-sm lg:col-auto lg:row-auto">{item.summary || "—"}</span>
                  <span className={cn("col-start-2 row-start-3 flex items-center justify-end gap-1 text-muted-foreground lg:col-auto lg:row-auto", previews && "lg:hidden")}>
                    <ImageIcon className="size-3.5" />{count}
                  </span>
                </button>
                {previews && (
                  <div className="flex w-[120px] shrink-0 items-center justify-end gap-1">
                    {getUrls(item).slice(0, 3).map((url, index) => (
                      <button key={index} aria-label={`预览图片 ${index + 1}`} className="size-8 overflow-hidden rounded-xl"
                        onClick={() => {
                          setDetailId(item.id);
                          setLightboxIndex(index);
                          setLightboxOpen(true);
                        }}>
                        <ImageThumbnail src={url} className="size-full bg-surface-sunken" />
                      </button>
                    ))}
                    {count > 3 ? <span>+{count - 3}</span> : !count && "—"}
                  </div>
                )}
                <Button size="icon" variant="ghost" aria-label="删除日志" className="hidden size-8 hover:text-status-danger-fg lg:flex" onClick={() => setDeletingItems([item])}><Trash2 /></Button>
              </div>
            );
          })}
          {!items.length && <p className="p-12 text-center text-muted-foreground">{isLoading ? "正在加载日志…" : "暂无日志"}</p>}
          <div className="flex items-center justify-end gap-3 px-4 py-3.5 sm:px-6">
            第 {safePage} / {pageCount} 页
            <Button variant="outline" size="icon" aria-label="上一页" disabled={safePage <= 1} onClick={() => setPage(safePage-1)}><ChevronLeft /></Button>
            <Button variant="outline" size="icon" aria-label="下一页" disabled={safePage >= pageCount} onClick={() => setPage(safePage+1)}><ChevronRight /></Button>
          </div>
        </div>
        {desktop ? detailLog && (
          <aside key={detailId} className="bento-card thin-scroll sticky top-[72px] max-h-[calc(100dvh-6rem)] min-w-0 overflow-y-auto overscroll-contain">{inspector}</aside>
        ) : (
          <Sheet open={!!detailLog} onOpenChange={open => { if (!open) setDetailId(null); }}>
            <SheetContent aria-describedby={undefined} showCloseButton={false} className="w-full rounded-none sm:rounded-l-[24px] pb-[env(safe-area-inset-bottom)] sm:max-w-lg">
              <SheetTitle className="sr-only">日志详情</SheetTitle>
              {inspector}
            </SheetContent>
          </Sheet>
        )}
      </div>
      <ImageLightbox
        images={detailImages}
        currentIndex={lightboxIndex}
        open={lightboxOpen && !!detailLog}
        onOpenChange={setLightboxOpen}
        onIndexChange={setLightboxIndex}
      />
      <Dialog open={deletingItems.length > 0} onOpenChange={(open) => (!open ? setDeletingItems([]) : null)}>
        <DialogContent showCloseButton={false}>
          <DialogHeader className="gap-2">
            <DialogTitle>{deletingItems.length === 1 ? "删除日志" : "删除所选日志"}</DialogTitle>
            <DialogDescription className="text-sm leading-6">
              确认删除 {deletingItems.length} 条日志吗？删除后无法恢复。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeletingItems([])} disabled={isDeleting}>
              取消
            </Button>
            <Button variant="destructive" onClick={() => void confirmDelete()} disabled={isDeleting || !deletingItems.length}>
              {isDeleting ? <LoaderCircle className="size-4 animate-spin" /> : null}
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

export default function LogsPage() {
  const { isCheckingAuth, session } = useAuthGuard(["admin"]);
  if (isCheckingAuth || !session || session.role !== "admin") {
    return <div className="flex min-h-[40vh] items-center justify-center"><LoaderCircle className="size-5 animate-spin text-muted-foreground" /></div>;
  }
  return <LogsContent />;
}
