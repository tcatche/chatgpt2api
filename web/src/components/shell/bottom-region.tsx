"use client";

import { createContext, useCallback, useContext, useId, useLayoutEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useWorkspaceRuntime } from "./workspace-runtime";

const priorities = ["immersive", "editing", "selection"] as const;
type Override = typeof priorities[number];
type Mode = Override | "creation" | "navigation" | "none";
type Claim = { id: string; path: string; mode: Override };
type Register = (claim: Claim) => () => void;

const ModeContext = createContext<Mode>("none");
const RegisterContext = createContext<Register | null>(null);

export function BottomRegionProvider({ children }: { children: ReactNode }) {
  const { pathname, isAdmin } = useWorkspaceRuntime();
  const [claims, setClaims] = useState<Claim[]>([]);
  const register = useCallback((claim: Claim) => {
    setClaims((items) => [...items.filter((item) => item.id !== claim.id), claim]);
    return () => setClaims((items) => items.filter((item) => item !== claim));
  }, []);
  const override = priorities.find((mode) => claims.some((item) => item.path === pathname && item.mode === mode));
  const fallback = pathname === "/image" ? "creation" : isAdmin ? "navigation" : "none";
  const mode = pathname === "/login" ? "none" : override ?? fallback;

  return (
    <RegisterContext.Provider value={register}>
      <ModeContext.Provider value={mode}>{children}</ModeContext.Provider>
    </RegisterContext.Provider>
  );
}

export function useBottomRegion() {
  return useContext(ModeContext);
}

export function useBottomRegionMode(mode: Override | null) {
  const id = useId();
  const { pathname } = useWorkspaceRuntime();
  const register = useContext(RegisterContext);
  useLayoutEffect(() => {
    if (mode && register) return register({ id, path: pathname, mode });
  }, [id, mode, pathname, register]);
}

const HeaderTarget = createContext<HTMLDivElement | null>(null);
const HeaderRef = createContext<((node: HTMLDivElement | null) => void) | null>(null);

export function WorkspaceHeaderSlotProvider({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  return (
    <HeaderRef.Provider value={setTarget}>
      <HeaderTarget.Provider value={target}>{children}</HeaderTarget.Provider>
    </HeaderRef.Provider>
  );
}

export function WorkspaceHeaderSlot({ fallback }: { fallback: ReactNode }) {
  const ref = useContext(HeaderRef);
  return (
    <div className="min-h-0 min-w-0 flex-1 md:hidden">
      <div ref={ref} className="peer flex min-w-0 items-center gap-1 sm:gap-2 empty:hidden" />
      <div className="hidden truncate peer-empty:block">{fallback}</div>
    </div>
  );
}

// 页面直接渲染返回的 Portal，内容与页面共用生命周期。
export function useWorkspaceHeaderSlot(content: ReactNode) {
  const target = useContext(HeaderTarget);
  return target ? createPortal(content, target) : null;
}
