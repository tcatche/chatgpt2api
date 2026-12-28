"use client";

import { type ReactNode, useEffect, useState } from "react";
import { Toaster } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { VersionReleaseProvider } from "@/components/version-release-dialog";
import { useBottomRegion, WorkspaceHeaderSlotProvider } from "./bottom-region";
import { MobileTabBar } from "./mobile-tab-bar";
import { WorkspaceHeader } from "./workspace-header";
import { useWorkspaceRuntime } from "./workspace-runtime";

export function StudioToaster() {
  const [dark, setDark] = useState(false);
  useEffect(() => {
    const root = document.documentElement;
    const sync = () => setDark(root.classList.contains("dark"));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);
  const top = "calc(64px + env(safe-area-inset-top))";
  return (
    <Toaster
      position="top-center"
      theme={dark ? "dark" : "light"}
      offset={{ top }}
      mobileOffset={{ top }}
      toastOptions={{ style: {
        background: "var(--surface-elevated)", color: "var(--foreground)",
        border: "1px solid var(--border)", borderRadius: 12, boxShadow: "var(--shadow-float)",
      } }}
    />
  );
}

function CanvasDialog() {
  const { canvasOpen, setCanvasOpen, canvasUrl, confirmCanvas } = useWorkspaceRuntime();
  return (
    <Dialog open={canvasOpen} onOpenChange={setCanvasOpen}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>打开第三方无限画布？</DialogTitle>
          <DialogDescription className="leading-6">
            继续将通过链接向下方站点发送当前密钥和接口地址。请确认你信任该站点，建议使用自行部署的画布。也可以取消后手动前往并填写连接信息。
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-28 overflow-auto break-all rounded-xl bg-surface-sunken p-3 font-mono text-xs">{canvasUrl}</div>
        <DialogFooter>
          <DialogClose asChild><Button variant="outline">取消</Button></DialogClose>
          <Button onClick={confirmCanvas}>继续跳转</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const { pathname, session } = useWorkspaceRuntime();
  const mode = useBottomRegion();
  if (pathname === "/login" || !session) return <main className="min-h-dvh bg-canvas">{children}</main>;
  const workspace = pathname === "/image";
  return (
    <WorkspaceHeaderSlotProvider>
      <VersionReleaseProvider>
        <div className={workspace
          ? "flex h-dvh min-h-0 flex-col overflow-hidden bg-canvas"
          : "flex min-h-dvh flex-col bg-canvas bg-[image:var(--ambient-glow)] bg-size-[100%_100dvh] bg-no-repeat"
        }>
          <WorkspaceHeader />
          <main className={cn(
            "min-h-0 min-w-0 flex-1",
            workspace ? "overflow-hidden" : mode === "navigation" && "max-md:pb-[calc(4.5rem+env(safe-area-inset-bottom))]",
          )}>
            {children}
          </main>
          <MobileTabBar />
          <CanvasDialog />
        </div>
      </VersionReleaseProvider>
    </WorkspaceHeaderSlotProvider>
  );
}
