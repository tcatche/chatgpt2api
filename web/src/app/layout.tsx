import type { Metadata, Viewport } from "next";
import "./globals.css";
import { DebugConsole } from "@/components/debug-console";
import { ThemeScript } from "@/components/theme-script";
import { AppShell, StudioToaster } from "@/components/shell/app-shell";
import { BottomRegionProvider } from "@/components/shell/bottom-region";
import { WorkspaceRuntimeProvider } from "@/components/shell/workspace-runtime";

export const metadata: Metadata = {
  title: "ChatGPT 号池管理",
  description: "ChatGPT account pool management dashboard",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#F5F5F7" },
    { media: "(prefers-color-scheme: dark)", color: "#000000" },
  ],
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <ThemeScript />
      </head>
      <body
        className="antialiased"
        style={{
          fontFamily:
            '"SF Pro Display","SF Pro Text","PingFang SC","Microsoft YaHei","Helvetica Neue",sans-serif',
        }}
      >
        <StudioToaster />
        <DebugConsole />
        <WorkspaceRuntimeProvider>
          <BottomRegionProvider>
            <AppShell>{children}</AppShell>
          </BottomRegionProvider>
        </WorkspaceRuntimeProvider>
      </body>
    </html>
  );
}
