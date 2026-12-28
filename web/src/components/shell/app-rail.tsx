"use client";

import { HeaderActions } from "@/components/header-actions";
import { Bug, CircleUserRound, Images, Logs, LogOut, Settings, Users, WandSparkles } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { useWorkspaceRuntime } from "./workspace-runtime";

export const destinations = [
  { href: "/image", label: "生图", icon: WandSparkles },
  { href: "/image-manager", label: "图库", icon: Images },
  { href: "/accounts", label: "号池", icon: Users },
  { href: "/logs", label: "日志", icon: Logs },
  { href: "/settings", label: "设置", icon: Settings },
  { href: "/debug", label: "调试", icon: Bug },
];

export function BrandMark() {
  return (
    <svg role="img" aria-label="ChatGPT2API" viewBox="0 0 32 32" className="size-7 shrink-0 fill-current">
      {[0, 60, 120, 180, 240, 300].map((angle) => (
        <path key={angle} transform={`rotate(${angle} 16 16)`} d="M13.8 10.5 18.55 2.24A14 14 0 0 1 28.87 10.5Z" />
      ))}
    </svg>
  );
}

export function Identity() {
  const { session, isAdmin } = useWorkspaceRuntime();
  const role = isAdmin ? "管理员" : "普通用户";
  return (
    <div className="min-w-0 text-left">
      <div className="text-xs text-muted-foreground">{role}</div>
      {session?.name.trim() && <div className="mt-1 break-all text-sm font-medium">{session.name}</div>}
    </div>
  );
}

export function LogoutButton() {
  const { logout } = useWorkspaceRuntime();
  return (
    <Button variant="outline" onClick={logout} className="w-full text-status-danger-fg">
      <LogOut /> 退出登录
    </Button>
  );
}

export function UserMenu() {
  return (
    <Popover>
      <PopoverTrigger aria-label="用户菜单" className="hidden size-9 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-surface-sunken/70 hover:text-foreground md:flex">
        <CircleUserRound className="size-5" />
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={8} className="w-72 space-y-3 p-4">
        <Identity />
        <HeaderActions showTheme={false} className="justify-between border-t border-border pt-3" />
        <LogoutButton />
      </PopoverContent>
    </Popover>
  );
}
