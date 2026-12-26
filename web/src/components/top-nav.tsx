"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { LoaderCircle, Menu } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";

import { HeaderActions } from "@/components/header-actions";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetClose, SheetContent, SheetFooter, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import webConfig from "@/constants/common-env";
import {
  fetchAccountsSummary,
  fetchImageTaskSummary,
  fetchThirdPartyApps,
  type ImageTaskSummaryResponse,
  type ThirdPartyAppsSettings,
} from "@/lib/api";
import { getValidatedAuthSession, invalidateValidatedAuthSession } from "@/lib/auth-session";
import { cn } from "@/lib/utils";
import { clearStoredAuthSession, type StoredAuthSession } from "@/store/auth";

const adminNavItems = [
  { href: "/image", label: "生图" },
  { href: "/accounts", label: "号池管理" },
  { href: "/image-manager", label: "图片管理" },
  { href: "/logs", label: "日志管理" },
  { href: "/debug", label: "调试" },
  { href: "/settings", label: "设置" },
];

const userNavItems = [{ href: "/image", label: "画图" }];

function buildThirdPartyHref(appUrl: string, baseUrl: string, apiKey: string) {
  const url = appUrl.trim();
  try {
    const target = new URL(url);
    target.searchParams.set("apiKey", apiKey);
    target.searchParams.set("baseUrl", baseUrl);
    return target.toString();
  } catch {
    return `${url}${url.includes("?") ? "&" : "?"}apiKey=${encodeURIComponent(apiKey)}&baseUrl=${encodeURIComponent(baseUrl)}`;
  }
}

export function TopNav() {
  const pathname = usePathname();
  const router = useRouter();
  const [session, setSession] = useState<StoredAuthSession | null | undefined>(undefined);
  const [thirdPartyApps, setThirdPartyApps] = useState<ThirdPartyAppsSettings | null>(null);
  const [isCanvasDialogOpen, setIsCanvasDialogOpen] = useState(false);
  const [availableQuota, setAvailableQuota] = useState<number | null>(null);
  const [taskSummary, setTaskSummary] = useState<ImageTaskSummaryResponse>({ queued: 0, running: 0, active: 0 });
  const taskSummarySeqRef = useRef(0);
  const prevActiveTasksRef = useRef(0);

  useEffect(() => {
    let active = true;

    const load = async () => {
      if (pathname === "/login") {
        if (!active) {
          return;
        }
        setSession(null);
        return;
      }

      const storedSession = await getValidatedAuthSession();
      if (!active) {
        return;
      }
      setSession(storedSession);
    };

    void load();
    return () => {
      active = false;
    };
  }, [pathname]);

  useEffect(() => {
    if (!session) {
      setThirdPartyApps(null);
      return;
    }
    let active = true;
    const load = async () => {
      try {
        const data = await fetchThirdPartyApps();
        if (active) {
          setThirdPartyApps(data.third_party_apps);
        }
      } catch {
        if (active) {
          setThirdPartyApps(null);
        }
      }
    };
    const reload = () => void load();

    void load();
    window.addEventListener("third-party-apps-updated", reload);
    return () => {
      active = false;
      window.removeEventListener("third-party-apps-updated", reload);
    };
  }, [session]);

  // 号池额度角标：改用轻量汇总接口，窗口聚焦时 30 秒节流刷新，生图任务清空时同步刷新一次
  useEffect(() => {
    if (!session || session.role !== "admin") {
      setAvailableQuota(null);
      return;
    }
    let active = true;
    let lastLoadedAt = 0;
    const load = async (force = false) => {
      const now = Date.now();
      if (!force && now - lastLoadedAt < 30_000) {
        return;
      }
      lastLoadedAt = now;
      try {
        const data = await fetchAccountsSummary();
        if (active) {
          setAvailableQuota(data.available_quota);
        }
      } catch {
        // 额度读取失败时保留上一次的数值
      }
    };
    const handleFocus = () => void load(false);
    const handleForceRefresh = () => void load(true);
    void load(true);
    window.addEventListener("focus", handleFocus);
    window.addEventListener("accounts-summary-refresh", handleForceRefresh);
    return () => {
      active = false;
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("accounts-summary-refresh", handleForceRefresh);
    };
  }, [session]);

  const refreshTaskSummary = useCallback(async () => {
    const seq = ++taskSummarySeqRef.current;
    try {
      const data = await fetchImageTaskSummary();
      if (seq !== taskSummarySeqRef.current) return;
      const next = {
        queued: Math.max(0, Number(data.queued || 0)),
        running: Math.max(0, Number(data.running || 0)),
        active: Math.max(0, Number(data.active || 0)),
      };
      const hadActive = prevActiveTasksRef.current > 0;
      prevActiveTasksRef.current = next.active;
      setTaskSummary(next);
      if (hadActive && next.active === 0) {
        window.dispatchEvent(new Event("accounts-summary-refresh"));
      }
    } catch {
      // 汇总读取失败时保留上一次计数
    }
  }, []);

  // 全局生图任务状态：切页/聚焦/生图提交取消时同步；空闲时零轮询
  useEffect(() => {
    if (!session) {
      taskSummarySeqRef.current += 1;
      prevActiveTasksRef.current = 0;
      setTaskSummary({ queued: 0, running: 0, active: 0 });
      return;
    }
    let lastFocusRefresh = 0;
    const handleImmediate = () => void refreshTaskSummary();
    const handleFocus = () => {
      const now = Date.now();
      if (now - lastFocusRefresh < 10_000) return;
      lastFocusRefresh = now;
      void refreshTaskSummary();
    };
    const handleVisibility = () => {
      if (document.visibilityState === "visible") handleFocus();
    };
    void refreshTaskSummary();
    window.addEventListener("image-active-tasks-changed", handleImmediate);
    window.addEventListener("focus", handleFocus);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("image-active-tasks-changed", handleImmediate);
      window.removeEventListener("focus", handleFocus);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [session, pathname, refreshTaskSummary]);

  // 仅当存在进行中任务且页面可见时，每 5 秒轻量同步一次，确保在图片管理/号池等页面也能实时递减清零
  useEffect(() => {
    if (!session || taskSummary.active <= 0) {
      return;
    }
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void refreshTaskSummary();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [session, taskSummary.active, refreshTaskSummary]);

  const handleLogout = async () => {
    invalidateValidatedAuthSession();
    await clearStoredAuthSession();
    router.replace("/login");
  };

  if (pathname === "/login" || session === undefined || !session) {
    return null;
  }

  const navItems = session.role === "admin" ? adminNavItems : userNavItems;
  const roleLabel = session.role === "admin" ? "管理员" : "普通用户";
  const displayName = session.name.trim() || roleLabel;
  const baseUrl = webConfig.apiUrl.replace(/\/$/, "") || window.location.origin;
  const canvas = thirdPartyApps?.infinite_canvas;
  const canvasHref = canvas?.enabled && canvas.url.trim() ? buildThirdPartyHref(canvas.url, baseUrl, session.key) : "";
  const canvasDisplayHref = canvasHref ? decodeURIComponent(canvasHref) : "";

  const handleCanvasOpen = () => {
    if (!canvasHref) {
      return;
    }
    setIsCanvasDialogOpen(true);
  };

  const confirmCanvasOpen = () => {
    if (canvasHref) {
      window.open(canvasHref, "_blank", "noopener,noreferrer");
    }
    setIsCanvasDialogOpen(false);
  };

  return (
    <>
      <header className="border-b border-stone-100/50 dark:border-white/10">
        <div className="flex h-10 flex-col justify-center gap-1 px-3 py-0 sm:h-12 sm:flex-row sm:items-center sm:justify-between sm:gap-3 sm:px-6 sm:py-0">
          <div className="flex items-center justify-between gap-2 sm:justify-start sm:gap-3">
            <Sheet>
              <SheetTrigger className="inline-flex size-8 items-center justify-center text-stone-700 transition hover:text-stone-950 sm:hidden dark:text-stone-200 dark:hover:text-white">
                <Menu className="size-4" />
                <span className="sr-only">打开导航</span>
              </SheetTrigger>
              <SheetContent side="left">
                <SheetHeader>
                  <SheetTitle>chatgpt2api</SheetTitle>
                  <span className="text-xs text-stone-500 dark:text-stone-400">{roleLabel} · {displayName}</span>
                </SheetHeader>
                <nav className="mt-8 flex flex-col gap-1">
                  {canvasHref ? (
                    <SheetClose asChild>
                      <button
                        type="button"
                        className="flex items-center rounded-xl px-3 py-2.5 text-left text-sm font-medium text-stone-600 transition hover:bg-stone-100 hover:text-stone-950 dark:text-stone-300 dark:hover:bg-white/10 dark:hover:text-white"
                        onClick={handleCanvasOpen}
                      >
                        无限画布
                      </button>
                    </SheetClose>
                  ) : null}
                  {navItems.map((item) => {
                    const active = pathname === item.href;
                    const className = cn(
                      "flex items-center rounded-xl px-3 py-2.5 text-sm font-medium transition",
                      active ? "bg-stone-950 text-white dark:bg-white dark:text-stone-950" : "text-stone-600 hover:bg-stone-100 hover:text-stone-950 dark:text-stone-300 dark:hover:bg-white/10 dark:hover:text-white",
                    );
                    return (
                      <SheetClose asChild key={item.href}>
                        <Link href={item.href} className={className}>{item.label}</Link>
                      </SheetClose>
                    );
                  })}
                </nav>
                <SheetFooter>
                  <button
                    type="button"
                    className="rounded-xl border border-stone-200 px-3 py-2.5 text-left text-sm font-medium text-stone-500 transition hover:text-stone-950 dark:border-white/10 dark:text-stone-300 dark:hover:text-white"
                    onClick={() => void handleLogout()}
                  >
                    退出
                  </button>
                </SheetFooter>
              </SheetContent>
            </Sheet>
            <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
              <Link
                href="/image"
                className="shrink-0 py-1 text-sm font-bold tracking-tight text-stone-950 transition hover:text-stone-700 sm:text-[15px] dark:text-stone-50 dark:hover:text-white"
              >
                chatgpt2api
              </Link>
              {(availableQuota !== null && availableQuota > 0) || taskSummary.active > 0 ? (
                <div className="flex shrink-0 items-center gap-1 text-[10px] font-semibold tabular-nums sm:text-[11px]">
                  {availableQuota !== null && availableQuota > 0 ? (
                    <Link
                      href="/accounts"
                      title={`可用生图额度 ${availableQuota}（点击查看号池）`}
                      className="inline-flex h-5 items-center rounded-full bg-emerald-50 px-1.5 text-emerald-700 transition hover:bg-emerald-100 dark:bg-emerald-950/60 dark:text-emerald-300"
                    >
                      {availableQuota}
                    </Link>
                  ) : null}
                  {taskSummary.active > 0 ? (
                    <Link
                      href="/image"
                      title={`进行中 ${taskSummary.running} · 排队 ${taskSummary.queued}（点击返回生图页）`}
                      className="inline-flex h-5 items-center gap-1 rounded-full bg-amber-50 px-1.5 text-amber-700 transition hover:bg-amber-100 dark:bg-amber-950/60 dark:text-amber-300"
                    >
                      <LoaderCircle className="size-3 animate-spin" />
                      <span>{taskSummary.active}</span>
                      <span className="hidden lg:inline">处理中</span>
                    </Link>
                  ) : null}
                </div>
              ) : null}
            </div>
            <HeaderActions className="ml-auto sm:hidden" showGithubText={false} />
          </div>
          <nav className="hide-scrollbar -mx-1 hidden min-w-0 flex-1 gap-1 overflow-x-auto px-1 sm:mx-0 sm:flex sm:justify-center sm:gap-8 sm:overflow-visible sm:px-0">
            {canvasHref ? (
              <button
                type="button"
                onClick={handleCanvasOpen}
                className="relative shrink-0 whitespace-nowrap rounded-full px-2.5 py-1 text-[13px] font-medium text-stone-500 transition hover:text-stone-900 sm:rounded-none sm:px-0 sm:text-[15px] dark:text-stone-400 dark:hover:text-stone-100"
              >
                无限画布
              </button>
            ) : null}
            {navItems.map((item) => {
              const active = pathname === item.href;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={cn(
                    "relative shrink-0 whitespace-nowrap rounded-full px-2.5 py-1 text-[13px] font-medium transition sm:rounded-none sm:px-0 sm:text-[15px]",
                    active
                      ? "bg-stone-950 text-white sm:bg-transparent sm:font-semibold sm:text-stone-950 dark:bg-white dark:text-stone-950 dark:sm:bg-transparent dark:sm:text-white"
                      : "text-stone-500 hover:text-stone-900 dark:text-stone-400 dark:hover:text-stone-100",
                  )}
                >
                  {item.label}
                  {active ? <span className="absolute inset-x-0 -bottom-[1px] hidden h-0.5 bg-stone-950 dark:bg-white sm:block" /> : null}
                </Link>
              );
            })}
          </nav>
          <div className="hidden items-center justify-end gap-2 sm:flex sm:gap-3">
            <HeaderActions />
            <span className="hidden rounded-md bg-stone-100 px-2 py-1 text-[10px] font-medium text-stone-500 dark:bg-white/8 dark:text-stone-300 sm:inline-block sm:text-[11px]">
              {roleLabel} · {displayName}
            </span>
            <button
              type="button"
              className="py-1 text-xs text-stone-400 transition hover:text-stone-700 dark:text-stone-500 dark:hover:text-stone-200 sm:text-sm"
              onClick={() => void handleLogout()}
            >
              退出
            </button>
          </div>
        </div>
      </header>
      <Dialog open={isCanvasDialogOpen} onOpenChange={setIsCanvasDialogOpen}>
        <DialogContent showCloseButton={false} className="rounded-2xl p-6">
          <DialogHeader className="gap-2">
            <DialogTitle>跳转到三方应用</DialogTitle>
            <DialogDescription className="text-sm leading-6">
              该入口仅供个人测试使用，建议自行本机部署后再长期使用。跳转地址会默认带上本项目地址和当前密钥，用于自动填充连接信息；如果不放心，可以取消后手动前往应用并自行输入。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <div className="text-xs font-medium text-stone-500">完整跳转地址</div>
            <div className="max-h-28 overflow-auto break-all rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 font-mono text-xs leading-5 text-stone-700">
              {canvasDisplayHref}
            </div>
          </div>
          <DialogFooter className="pt-2">
            <DialogClose asChild>
              <Button type="button" variant="outline" className="rounded-xl border-stone-200 bg-white text-stone-700">
                取消
              </Button>
            </DialogClose>
            <Button type="button" className="rounded-xl bg-stone-950 text-white hover:bg-stone-800" onClick={confirmCanvasOpen}>
              继续跳转
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
