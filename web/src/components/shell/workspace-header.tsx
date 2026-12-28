"use client";

import Link from "next/link";
import { useState } from "react";
import { ArrowRight, CircleAlert, LoaderCircle } from "lucide-react";
import { ThemeToggle } from "@/components/theme-toggle";
import { VersionReleaseDialog } from "@/components/version-release-dialog";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { BrandMark, destinations, UserMenu } from "./app-rail";
import { useBottomRegion, WorkspaceHeaderSlot } from "./bottom-region";
import { WorkspaceMenu } from "./mobile-tab-bar";
import { useWorkspaceRuntime } from "./workspace-runtime";

const indicator = "inline-flex shrink-0 items-center gap-1.5 rounded-full bg-surface-sunken/80 px-2 py-1 text-xs font-medium tabular-nums transition-colors hover:bg-surface-sunken lg:px-3";
const navItem = "shrink-0 rounded-full px-2 py-1.5 text-[13px] transition-colors lg:px-3 lg:text-sm";
const inactive = "text-muted-foreground hover:bg-surface-sunken/60 hover:text-foreground";

function QuotaLink() {
  const { availableQuota: quota } = useWorkspaceRuntime();
  const label = typeof quota === "number" ? `可用额度 ${quota}` : quota === "error" ? "额度读取失败" : "额度加载中";
  return (
    <Link href="/accounts" aria-label={label} title={label} className={cn(indicator,
      typeof quota !== "number" ? "text-muted-foreground" : quota > 0 ? "text-foreground" : "text-status-danger-fg")}>
      {typeof quota === "number" ? (
        <>
          <span className={cn("size-1.5 rounded-full", quota > 0 ? "bg-status-success-dot" : "bg-status-danger-dot")} />
          <span className="hidden lg:inline">额度</span>
          <span>{quota}</span>
        </>
      ) : quota === "error" ? (
        <><CircleAlert className="size-4" />未知</>
      ) : (
        <LoaderCircle className="size-4 animate-spin" />
      )}
    </Link>
  );
}

function ActiveTasks() {
  const { taskSummary: { active, queued, running } } = useWorkspaceRuntime();
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger className={cn(indicator, "text-status-warning-fg")} aria-label={`${active} 个任务处理中`}>
        <span className="size-1.5 animate-pulse rounded-full bg-status-warning-dot" />
        {active}<span className="hidden lg:inline">处理中</span>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-48 space-y-3 text-sm tabular-nums">
        <dl className="grid grid-cols-[1fr_auto] gap-2">
          <dt>生成中</dt><dd>{running}</dd>
          <dt>排队中</dt><dd>{queued}</dd>
        </dl>
        <Button asChild size="sm" variant="outline" className="w-full">
          <Link href="/image" onClick={() => setOpen(false)}>前往生图 <ArrowRight /></Link>
        </Button>
      </PopoverContent>
    </Popover>
  );
}

export function WorkspaceHeader() {
  const { pathname, isAdmin, taskSummary, canvasUrl, setCanvasOpen } = useWorkspaceRuntime();
  const mode = useBottomRegion();
  const title = destinations.find(({ href }) => href === pathname)?.label ?? "工作区";
  return (
    <header className="apple-nav sticky top-0 z-40 h-14 w-full shrink-0 max-md:h-[calc(3.5rem+env(safe-area-inset-top))] max-md:pt-[env(safe-area-inset-top)]">
      <div className="mx-auto flex h-full w-full max-w-[1440px] items-center justify-between gap-3 px-4 md:px-6">
        <Link href="/image" aria-label="ChatGPT2API" className="hidden shrink-0 items-center gap-2 text-[15px] font-semibold tracking-[-0.02em] md:flex">
          <BrandMark />
          ChatGPT2API
        </Link>
        <div className="flex min-w-0 flex-1 items-center gap-1 md:hidden">
          {mode !== "navigation" && (
            <div className={cn(isAdmin && mode === "creation" && "hidden sm:block")}>
              <WorkspaceMenu />
            </div>
          )}
          <WorkspaceHeaderSlot fallback={<span className="text-base font-semibold">{title}</span>} />
        </div>
        {(isAdmin || canvasUrl) && (
          <nav aria-label="工作区" className="hide-scrollbar hidden min-w-0 items-center gap-1 overflow-x-auto py-1 md:flex">
            {isAdmin && destinations.map(({ href, label }) => (
              <Link key={href} href={href} aria-current={pathname === href ? "page" : undefined}
                className={cn(navItem, pathname === href ? "bg-surface-sunken font-medium text-foreground" : inactive)}>
                {label}
              </Link>
            ))}
            {canvasUrl && (
              <button type="button" className={cn(navItem, inactive)} onClick={() => setCanvasOpen(true)}>画布</button>
            )}
          </nav>
        )}
        <div className="flex shrink-0 items-center gap-1 lg:gap-2">
          {isAdmin && <QuotaLink />}
          {taskSummary.active > 0 && <ActiveTasks />}
          <VersionReleaseDialog className="hidden xl:inline-flex" />
          <ThemeToggle />
          <UserMenu />
        </div>
      </div>
    </header>
  );
}
