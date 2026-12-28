"use client";

import Link from "next/link";
import { Ellipsis, GalleryHorizontalEnd, Menu } from "lucide-react";
import { HeaderActions } from "@/components/header-actions";
import { Sheet, SheetClose, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { destinations, Identity, LogoutButton } from "./app-rail";
import { useBottomRegion } from "./bottom-region";
import { useWorkspaceRuntime } from "./workspace-runtime";

const tab = "flex min-w-0 flex-col items-center justify-center gap-1 text-[11px] font-medium tracking-tight text-muted-foreground transition-colors hover:text-focus-accent";
const row = "flex w-full items-center gap-3 rounded-2xl px-3 py-3 text-sm font-medium transition-colors hover:bg-surface-sunken/70";

export function WorkspaceMenu({ more = false, creation = false }: { more?: boolean; creation?: boolean }) {
  const { pathname, isAdmin, canvasUrl, setCanvasOpen } = useWorkspaceRuntime();
  const links = isAdmin ? destinations.slice(more ? 4 : 0) : [];
  return (
    <Sheet>
      <SheetTrigger
        aria-label={more ? "更多" : "打开工作区"}
        className={more
          ? cn(tab, links.some(({ href }) => href === pathname) && "text-focus-accent")
          : creation ? cn(tab, "w-11 shrink-0") : "grid size-9 shrink-0 place-items-center rounded-full hover:bg-surface-sunken/70 md:hidden"}
      >
        {more ? <><Ellipsis className="size-5" />更多</> : <><Menu className="size-5" />{creation && "切换"}</>}
      </SheetTrigger>
      <SheetContent side={more ? "bottom" : "left"} className={cn("gap-2 px-4 pb-[calc(1rem+env(safe-area-inset-bottom))]", more ? "rounded-t-3xl pt-2" : "rounded-r-3xl")}>
        <SheetHeader className="px-0">
          <SheetTitle>{more ? "更多" : "工作区"}</SheetTitle>
          <Identity />
        </SheetHeader>
        <nav>
          {links.map(({ href, label, icon: Icon }) => (
            <SheetClose key={href} asChild>
              <Link href={href} aria-current={pathname === href ? "page" : undefined} className={cn(row, pathname === href && "bg-surface-sunken text-focus-accent")}>
                <Icon className="size-4" />{label}
              </Link>
            </SheetClose>
          ))}
          {canvasUrl && (
            <SheetClose className={row} onClick={() => setCanvasOpen(true)}>
              <GalleryHorizontalEnd className="size-4" />无限画布
            </SheetClose>
          )}
        </nav>
        <HeaderActions showTheme={false} className="justify-between border-t border-border py-2" />
        <LogoutButton />
      </SheetContent>
    </Sheet>
  );
}

export function MobileTabBar() {
  const { pathname, isAdmin } = useWorkspaceRuntime();
  const mode = useBottomRegion();
  if (!isAdmin || mode !== "navigation") return null;
  return (
    <nav aria-label="工作区导航" className="apple-nav fixed inset-x-0 bottom-0 z-30 grid h-[calc(56px+env(safe-area-inset-bottom))] grid-cols-5 border-t border-b-0 border-border pb-[env(safe-area-inset-bottom)] md:hidden">
      {destinations.slice(0, 4).map(({ href, label, icon: Icon }) => (
        <Link key={href} href={href} aria-current={pathname === href ? "page" : undefined} className={cn(tab, pathname === href && "text-focus-accent")}>
          <Icon className="size-5" strokeWidth={pathname === href ? 2.4 : 1.75} />{label}
        </Link>
      ))}
      <WorkspaceMenu more />
    </nav>
  );
}
