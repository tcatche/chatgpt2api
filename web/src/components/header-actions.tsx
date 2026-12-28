"use client";

import Image from "next/image";
import { ThemeToggle } from "@/components/theme-toggle";
import { VersionReleaseDialog } from "@/components/version-release-dialog";
import { cn } from "@/lib/utils";

export function HeaderActions({
  className,
  showGithubText = true,
  showTheme = true,
}: {
  className?: string;
  showGithubText?: boolean;
  showTheme?: boolean;
}) {
  return (
    <div className={cn("flex items-center gap-1", className)}>
      {showTheme && <ThemeToggle />}
      <a
        href="https://github.com/basketikun/chatgpt2api"
        target="_blank"
        rel="noreferrer"
        className="inline-flex h-8 min-w-8 rounded-full px-2.5 items-center justify-center gap-1.5 text-sm text-muted-foreground transition-colors hover:bg-surface-sunken/70 hover:text-foreground"
        aria-label="GitHub 仓库"
      >
        <Image unoptimized width={16} height={16} src="/github.svg" alt="" className="size-4 dark:invert" />
        {showGithubText ? <span>GitHub</span> : null}
      </a>
      <VersionReleaseDialog />
    </div>
  );
}
