"use client";

import { createContext, useContext, type ReactNode } from "react";
import { CheckCircle2, CircleAlert, Clock3, ExternalLink, LoaderCircle } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import webConfig from "@/constants/common-env";
import { useVersionCheck, type DockerBuildStatus } from "@/hooks/use-version-check";
import { cn } from "@/lib/utils";

function typeVariant(type: string): "success" | "danger" | "info" | "violet" | "outline" {
  if (type === "新增") return "success";
  if (type === "修复") return "danger";
  if (type === "调整") return "info";
  if (type === "文档") return "violet";
  return "outline";
}

type VersionState = ReturnType<typeof useVersionCheck>;
const VersionContext = createContext<VersionState | null>(null);

export function VersionReleaseDialog({ className }: { className?: string }) {
  const version = useContext(VersionContext);
  if (!version) {
    return (
      <VersionReleaseProvider>
        <VersionReleaseDialog className={className} />
      </VersionReleaseProvider>
    );
  }
  return (
    <button
      type="button"
      className={cn(
        "relative inline-flex h-8 items-center rounded-full px-2.5 text-xs font-medium text-muted-foreground tabular-nums transition-colors hover:bg-surface-sunken/70 hover:text-foreground",
        className,
      )}
      onClick={version.openReleaseModal}
      title="查看版本更新"
    >
      v{webConfig.appVersion}
      {version.hasNewVersion && (
        <span className="absolute top-0.5 right-0 size-2 rounded-full bg-status-success-dot">
          <span className="sr-only">有新版本</span>
        </span>
      )}
    </button>
  );
}

export function VersionReleaseProvider({ children }: { children: ReactNode }) {
  const version = useVersionCheck();
  const { open, setOpen, latestVersion, releases, checking, dockerBuild, hasNewVersion, checkLatestRelease } = version;

  return (
    <VersionContext.Provider value={version}>
      {children}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="w-[min(94vw,680px)]">
          <DialogHeader>
            <DialogTitle>版本更新</DialogTitle>
            <DialogDescription className="sr-only">查看当前版本、最新版本和更新记录</DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-2 gap-3">
            <VersionCard label="当前版本" value={webConfig.appVersion} />
            <VersionCard
              label="最新版本"
              value={latestVersion}
              action={
                <button
                  type="button"
                  disabled={checking}
                  className="text-xs font-medium text-focus-accent underline-offset-2 hover:underline disabled:opacity-60"
                  onClick={() => void checkLatestRelease(true)}
                >
                  {checking ? "检查中..." : "检查更新"}
                </button>
              }
              footer={hasNewVersion ? <DockerBuildBadge status={dockerBuild} /> : null}
            />
          </div>
          <div className="thin-scroll max-h-[56dvh] space-y-5 overflow-y-auto pr-1">
            {releases.map((release) => (
              <div key={release.version} className="border-l border-border pl-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-foreground">
                    {release.version === "Unreleased" ? "未发布" : release.version}
                  </span>
                  <span className="text-xs text-muted-foreground">{release.date}</span>
                  {release.version === latestVersion ? <Badge variant="success">最新</Badge> : null}
                  {release.version === webConfig.appVersion ? <Badge variant="outline">当前</Badge> : null}
                </div>
                <div className="mt-2 space-y-1.5">
                  {release.items.map((item, index) => (
                    <div key={index} className="flex items-start gap-2 text-sm leading-6 text-foreground">
                      <Badge variant={typeVariant(item.type)} className="mt-0.5 shrink-0">
                        {item.type}
                      </Badge>
                      <span className="min-w-0 flex-1">{item.content}</span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
          <Button variant="outline" size="sm" asChild>
            <a href={`https://github.com/${webConfig.updateRepo}`} target="_blank" rel="noreferrer">
              前往 GitHub 更新
            </a>
          </Button>
        </DialogContent>
      </Dialog>
    </VersionContext.Provider>
  );
}

function DockerBuildBadge({ status }: { status: DockerBuildStatus }) {
  if (status.state === "idle") return null;

  const content = (() => {
    switch (status.state) {
      case "checking":
        return (
          <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
            <LoaderCircle className="size-3 animate-spin" />
            正在检查镜像构建状态…
          </span>
        );
      case "ready":
        return (
          <span className="inline-flex items-center gap-1 text-xs font-medium text-status-success-fg">
            <CheckCircle2 className="size-3" />
            镜像已构建完成，可拉取更新
          </span>
        );
      case "building":
        return (
          <span className="inline-flex items-center gap-1 text-xs font-medium text-status-warning-fg">
            <LoaderCircle className="size-3 animate-spin" />
            镜像构建中，请稍后再拉取
          </span>
        );
      case "failed":
        return (
          <span className="inline-flex items-center gap-1 text-xs font-medium text-status-danger-fg">
            <CircleAlert className="size-3" />
            镜像构建失败
          </span>
        );
      case "missing":
        return (
          <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
            <Clock3 className="size-3" />
            未检测到该版本的镜像构建
          </span>
        );
      default:
        return (
          <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
            暂无法获取镜像构建状态
          </span>
        );
    }
  })();

  if (status.htmlUrl) {
    return (
      <a
        href={status.htmlUrl}
        target="_blank"
        rel="noreferrer"
        className="mt-1.5 inline-flex items-center gap-1 underline-offset-2 hover:underline"
        title="查看 GitHub Actions 构建详情"
      >
        {content}
        <ExternalLink className="size-2.5 text-muted-foreground" />
      </a>
    );
  }

  return <div className="mt-1.5">{content}</div>;
}

function VersionCard({
  label,
  value,
  action,
  footer,
}: {
  label: string;
  value: string;
  action?: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="min-w-0 rounded-2xl bg-surface-sunken/60 p-3 sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs text-muted-foreground">{label}</div>
        {action}
      </div>
      <div className="mt-1 text-base font-semibold break-all text-foreground">{value}</div>
      {footer}
    </div>
  );
}
