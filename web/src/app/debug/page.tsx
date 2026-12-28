"use client";

import { LoaderCircle } from "lucide-react";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAuthGuard } from "@/lib/use-auth-guard";

import { ChatPanel } from "./components/chat-panel";
import { PptPanel } from "./components/ppt-panel";
import { PsdPanel } from "./components/psd-panel";
import { SearchPanel } from "./components/search-panel";
import { SkillPanel } from "./components/skill-panel";

const tabs = [
  { value: "skills", title: "搜索Skills" },
  { value: "search", title: "搜索" },
  { value: "ppt", title: "PPT生成" },
  { value: "psd", title: "PSD生成" },
  { value: "chat", title: "对话" },
];

export default function DebugPage() {
  const { isCheckingAuth, session } = useAuthGuard(["admin"]);

  if (isCheckingAuth || !session || session.role !== "admin") {
    return (
      <div className="flex min-h-[40vh] items-center justify-center">
        <LoaderCircle className="size-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-[1160px] px-4 pt-6 pb-20 sm:px-6 lg:px-10 lg:pt-10">
      <header className="mb-7">
        <h1 className="apple-title text-[28px] leading-[1.12] font-semibold sm:text-[36px]">接口调试</h1>
        <p className="mt-2 text-sm text-muted-foreground">测试搜索、文件生成与对话接口，查看请求和返回结果。</p>
      </header>
      <Tabs defaultValue="skills" className="min-w-0 gap-5 [overflow-wrap:anywhere]">
        <TabsList aria-label="调试工具" className="hide-scrollbar sticky top-[calc(4rem+env(safe-area-inset-top))] z-20 max-w-full justify-start overflow-x-auto rounded-full bg-surface-sunken p-1">
          {tabs.map(({ value, title }) => (
            <TabsTrigger key={value} value={value} className="flex-none rounded-full px-4 py-2 text-sm sm:px-5">
              {title}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="skills" className="min-h-0 min-w-0">
          <SkillPanel />
        </TabsContent>
        <TabsContent value="search" className="min-h-0 min-w-0">
          <SearchPanel />
        </TabsContent>
        <TabsContent value="ppt" className="min-h-0 min-w-0">
          <PptPanel />
        </TabsContent>
        <TabsContent value="psd" className="min-h-0 min-w-0">
          <PsdPanel />
        </TabsContent>
        <TabsContent value="chat" className="min-h-0 min-w-0">
          <ChatPanel />
        </TabsContent>
      </Tabs>
    </div>
  );
}
