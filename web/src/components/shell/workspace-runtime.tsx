"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import webConfig from "@/constants/common-env";
import { fetchAccountsSummary, fetchImageTaskSummary, fetchThirdPartyApps, type ImageTaskSummaryResponse } from "@/lib/api";
import { getValidatedAuthSession, invalidateValidatedAuthSession } from "@/lib/auth-session";
import { clearStoredAuthSession, type StoredAuthSession } from "@/store/auth";

export function normalizePathname(path: string) {
  return path.replace(/\/+$/, "") || "/";
}

type Quota = number | "idle" | "loading" | "error";
type Runtime = {
  pathname: string;
  session: StoredAuthSession | null;
  isAdmin: boolean;
  availableQuota: Quota;
  taskSummary: ImageTaskSummaryResponse;
  canvasUrl: string;
  canvasOpen: boolean;
  setCanvasOpen: (open: boolean) => void;
  confirmCanvas: () => void;
  logout: () => Promise<void>;
};

const RuntimeContext = createContext<Runtime | null>(null);
const emptyTasks = { queued: 0, running: 0, active: 0 };

export function useWorkspaceRuntime() {
  const runtime = useContext(RuntimeContext);
  if (!runtime) throw new Error("缺少 WorkspaceRuntimeProvider");
  return runtime;
}

export function WorkspaceRuntimeProvider({ children }: { children: ReactNode }) {
  const pathname = normalizePathname(usePathname());
  const router = useRouter();
  const [session, setSession] = useState<StoredAuthSession | null>(null);
  const [availableQuota, setQuota] = useState<Quota>("idle");
  const [taskSummary, setTasks] = useState(emptyTasks);
  const [canvasUrl, setCanvasUrl] = useState("");
  const [canvasOpen, setCanvasOpen] = useState(false);
  const authSeq = useRef(0);
  const taskSeq = useRef(0);
  const quotaSeq = useRef(0);
  const canvasSeq = useRef(0);
  const previousActive = useRef(0);
  const stop = useRef<(() => void) | null>(null);
  const current = useRef<StoredAuthSession | null>(null);
  const refreshTasks = useRef<(() => void) | null>(null);
  const exiting = useRef(false);

  const reset = useCallback(() => {
    ++authSeq.current;
    stop.current?.();
    current.current = null;
    previousActive.current = 0;
    setSession(null);
    setQuota("idle");
    setTasks(emptyTasks);
    setCanvasUrl("");
    setCanvasOpen(false);
  }, []);

  useEffect(() => {
    if (pathname === "/login") {
      exiting.current = false;
      reset();
      return;
    }
    if (exiting.current) return;
    let cancelled = false;
    const seq = ++authSeq.current;
    void getValidatedAuthSession().catch(() => null).then((next) => {
      if (cancelled || seq !== authSeq.current) return;
      const previous = current.current;
      if (!next || next.key !== previous?.key || next.role !== previous.role || next.subjectId !== previous.subjectId) {
        reset();
      } else {
        refreshTasks.current?.();
      }
      current.current = next;
      setSession(next);
    });
    return () => { cancelled = true; };
  }, [pathname, reset]);

  const signedIn = !!session && pathname !== "/login";
  const isAdmin = session?.role === "admin";
  useEffect(() => {
    if (!signedIn || exiting.current) return;
    let timer: number | undefined;
    let lastQuota = 0;
    let lastFocus = 0;
    const visible = () => document.visibilityState === "visible";

    async function loadCanvas() {
      const seq = ++canvasSeq.current;
      try {
        const { infinite_canvas: canvas } = (await fetchThirdPartyApps()).third_party_apps;
        if (seq !== canvasSeq.current) return;
        const target = canvas.enabled && canvas.url.trim() ? new URL(canvas.url.trim(), location.origin) : null;
        const url = target && ["https:", "http:"].includes(target.protocol) ? target.href : "";
        setCanvasUrl(url);
        setCanvasOpen(false);
      } catch {
        if (seq === canvasSeq.current) {
          setCanvasUrl("");
          setCanvasOpen(false);
        }
      }
    }

    async function loadQuota() {
      if (!isAdmin) return;
      lastQuota = Date.now();
      const seq = ++quotaSeq.current;
      setQuota((prev) => prev === "idle" ? "loading" : prev);
      try {
        const { available_quota: quota } = await fetchAccountsSummary();
        if (seq === quotaSeq.current) setQuota(Number.isFinite(quota) ? quota : "error");
      } catch {
        if (seq === quotaSeq.current) setQuota((prev) => typeof prev === "number" ? prev : "error");
      }
    }

    async function loadTasks() {
      window.clearTimeout(timer);
      const seq = ++taskSeq.current;
      try {
        const data = await fetchImageTaskSummary();
        if (seq !== taskSeq.current) return;
        const next = {
          running: Math.max(0, Number(data.running) || 0),
          queued: Math.max(0, Number(data.queued) || 0),
          active: Math.max(0, Number(data.active) || 0),
        };
        const finished = previousActive.current > 0 && next.active === 0;
        previousActive.current = next.active;
        setTasks(next);
        if (finished) window.dispatchEvent(new Event("accounts-summary-refresh"));
      } catch {
        // 读取失败时保留最近的有效计数。
      } finally {
        if (seq === taskSeq.current && previousActive.current > 0 && visible()) {
          timer = window.setTimeout(loadTasks, 5000);
        }
      }
    }

    const focus = () => {
      if (!visible()) return;
      const now = Date.now();
      if (now - lastQuota >= 30_000) void loadQuota();
      if (now - lastFocus >= 10_000) {
        lastFocus = now;
        void loadTasks();
      }
    };
    const visibility = () => {
      window.clearTimeout(timer);
      if (visible()) {
        lastFocus = 0;
        focus();
      }
    };

    refreshTasks.current = loadTasks;
    void loadCanvas();
    void loadQuota();
    void loadTasks();
    window.addEventListener("third-party-apps-updated", loadCanvas);
    window.addEventListener("accounts-summary-refresh", loadQuota);
    window.addEventListener("image-active-tasks-changed", loadTasks);
    window.addEventListener("focus", focus);
    document.addEventListener("visibilitychange", visibility);
    const cleanup = () => {
      ++taskSeq.current;
      ++quotaSeq.current;
      ++canvasSeq.current;
      window.clearTimeout(timer);
      window.removeEventListener("third-party-apps-updated", loadCanvas);
      window.removeEventListener("accounts-summary-refresh", loadQuota);
      window.removeEventListener("image-active-tasks-changed", loadTasks);
      window.removeEventListener("focus", focus);
      document.removeEventListener("visibilitychange", visibility);
      stop.current = null;
      refreshTasks.current = null;
    };
    stop.current = cleanup;
    return cleanup;
  }, [signedIn, isAdmin, session?.key, session?.subjectId]);

  const logout = async () => {
    exiting.current = true;
    reset();
    invalidateValidatedAuthSession();
    await clearStoredAuthSession();
    router.replace("/login");
  };

  const confirmCanvas = () => {
    if (session && canvasUrl) {
      const target = new URL(canvasUrl);
      target.searchParams.set("apiKey", session.key);
      target.searchParams.set("baseUrl", webConfig.apiUrl.replace(/\/$/, "") || location.origin);
      window.open(target.href, "_blank", "noopener,noreferrer");
    }
    setCanvasOpen(false);
  };

  return (
    <RuntimeContext.Provider value={{
      pathname, session, isAdmin, availableQuota, taskSummary,
      canvasUrl, canvasOpen, setCanvasOpen, confirmCanvas, logout,
    }}>
      {children}
    </RuntimeContext.Provider>
  );
}
