"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { ArrowRight, LoaderCircle } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { BrandMark } from "@/components/shell/app-rail";
import { Input } from "@/components/ui/input";
import { HeaderActions } from "@/components/header-actions";
import { login } from "@/lib/api";
import { invalidateValidatedAuthSession } from "@/lib/auth-session";
import { useRedirectIfAuthenticated } from "@/lib/use-auth-guard";
import { getDefaultRouteForRole, setStoredAuthSession } from "@/store/auth";

function ApertureMark() {
  return (
    <svg aria-hidden="true" viewBox="0 0 64 64" className="size-16 text-focus-accent">
      <defs>
        <linearGradient id="aperture-blade" x1="0" y1="0" x2="1" y2="1">
          <stop stopColor="currentColor" stopOpacity=".48" />
          <stop offset="1" stopColor="currentColor" />
        </linearGradient>
      </defs>
      <circle cx="32" cy="32" r="32" fill="currentColor" fillOpacity=".08" />
      {[0, 60, 120, 180, 240, 300].map((angle) => (
        <path key={angle} transform={`rotate(${angle} 32 32)`} fill="url(#aperture-blade)"
          d="M28.5 22.5 36.6 8.4A24 24 0 0 1 54 22.5Z" />
      ))}
    </svg>
  );
}

export default function LoginPage() {
  const router = useRouter();
  const [authKey, setAuthKey] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const { isCheckingAuth } = useRedirectIfAuthenticated();

  const handleLogin = async () => {
    const normalizedAuthKey = authKey.trim();
    if (!normalizedAuthKey) {
      toast.error("请输入密钥");
      return;
    }

    setIsSubmitting(true);
    try {
      const data = await login(normalizedAuthKey);
      invalidateValidatedAuthSession();
      await setStoredAuthSession({
        key: normalizedAuthKey,
        role: data.role,
        subjectId: data.subject_id,
        name: data.name,
      });
      router.replace(getDefaultRouteForRole(data.role));
    } catch (error) {
      const message = error instanceof Error ? error.message : "登录失败";
      toast.error(message);
    } finally {
      setIsSubmitting(false);
    }
  };

  if (isCheckingAuth) {
    return <div className="grid min-h-dvh place-items-center bg-canvas"><LoaderCircle className="size-5 animate-spin text-muted-foreground" /></div>;
  }

  return (
    <div className="flex min-h-dvh flex-col bg-canvas bg-[image:var(--ambient-glow)] bg-no-repeat pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
      <header className="mx-auto flex w-full max-w-[1280px] items-center justify-between gap-2 px-6 py-5">
        <div className="flex items-center gap-2 text-[15px] font-semibold tracking-tight"><BrandMark />ChatGPT2API</div>
        <HeaderActions showGithubText={false} />
      </header>
      <section className="flex flex-1 flex-col items-center justify-center px-5 pb-16">
        <ApertureMark />
        <h1 className="apple-title mt-5 text-center text-[32px] leading-[1.1] font-semibold sm:text-[42px]">ChatGPT2API</h1>
        <p className="mt-3 text-center text-[15px] text-muted-foreground">使用管理员或用户密钥进入工作室。</p>
        <form className="bento-card mt-8 w-full max-w-[400px] space-y-5 p-6 sm:p-7" onSubmit={(event) => {
          event.preventDefault();
          if (!isSubmitting) void handleLogin();
        }}>
          <div className="space-y-2">
            <label htmlFor="auth-key" className="text-sm font-medium">密钥</label>
            <Input id="auth-key" type="password" autoComplete="current-password"
              value={authKey} onChange={(event) => setAuthKey(event.target.value)}
              placeholder="请输入密钥" className="h-11 rounded-xl bg-surface-sunken/65 font-mono text-base sm:text-sm" />
          </div>
          <Button type="submit" className="h-11 w-full" disabled={isSubmitting}>
            进入工作室
            {isSubmitting ? <LoaderCircle className="size-4 animate-spin" /> : <ArrowRight />}
          </Button>
        </form>
      </section>
    </div>
  );
}
