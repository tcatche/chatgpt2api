"use client";

import { useEffect, useRef, useState } from "react";
import { LoaderCircle, SlidersHorizontal, DatabaseBackup, KeyRound, BookOpen, PanelsTopLeft, ShieldCheck, Server, Network } from "lucide-react";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAuthGuard } from "@/lib/use-auth-guard";

import { BackupSettingsCard } from "./components/backup-settings-card";
import { ApiDocsCard } from "./components/api-docs-card";
import { ConfigCard } from "./components/config-card";
import { CPAPoolDialog } from "./components/cpa-pool-dialog";
import { CPAPoolsCard } from "./components/cpa-pools-card";
import { ImportBrowserDialog } from "./components/import-browser-dialog";
import { ProxyRuntimeCard } from "./components/proxy-runtime-card";
import { SettingsHeader } from "./components/settings-header";
import { Sub2APIConnections } from "./components/sub2api-connections";
import { ThirdPartyAppsCard } from "./components/third-party-apps-card";
import { UserKeysCard } from "./components/user-keys-card";
import { useSettingsStore } from "./store";

const settingsTabs = [
  { value: "basic", icon: SlidersHorizontal, title: "基础配置" },
  { value: "backup", icon: DatabaseBackup, title: "备份" },
  { value: "keys", icon: KeyRound, title: "用户密钥" },
  { value: "api-docs", icon: BookOpen, title: "接口接入" },
  { value: "canvas", icon: PanelsTopLeft, title: "画布入口" },
  { value: "proxy", icon: ShieldCheck, title: "FlareSolverr" },
  { value: "cpa", icon: Server, title: "CPA" },
  { value: "sub2api", icon: Network, title: "Sub2API" },
];

function SettingsDataController() {
  const didLoadRef = useRef(false);
  const initialize = useSettingsStore((state) => state.initialize);
  const loadPools = useSettingsStore((state) => state.loadPools);
  const loadBackups = useSettingsStore((state) => state.loadBackups);
  const pools = useSettingsStore((state) => state.pools);
  const backupState = useSettingsStore((state) => state.backupState);

  useEffect(() => {
    if (didLoadRef.current) {
      return;
    }
    didLoadRef.current = true;
    void initialize();
  }, [initialize]);

  useEffect(() => {
    const hasRunningJobs = pools.some((pool) => {
      const status = pool.import_job?.status;
      return status === "pending" || status === "running";
    });
    if (!hasRunningJobs) {
      return;
    }

    const timer = window.setInterval(() => {
      void loadPools(true);
    }, 1500);
    return () => window.clearInterval(timer);
  }, [loadPools, pools]);

  useEffect(() => {
    if (!backupState?.running) {
      return;
    }
    const timer = window.setInterval(() => {
      void loadBackups(true);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [backupState?.running, loadBackups]);

  return null;
}

function SettingsPageContent() {
  const [active, setActive] = useState("basic");
  // 首次访问才加载分类，之后保持表单和本地草稿挂载。
  const [visited, setVisited] = useState(() => new Set(["basic"]));
  const [desktop, setDesktop] = useState(false);
  useEffect(() => {
    const media = window.matchMedia("(min-width: 64rem)");
    const sync = () => setDesktop(media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);

  function selectCategory(value: string) {
    setVisited((prev) => prev.has(value) ? prev : new Set(prev).add(value));
    setActive(value);
    window.scrollTo({ top: 0 });
  }

  return (
    <div className="mx-auto max-w-[1160px] px-4 pt-6 pb-20 sm:px-6 lg:px-10 lg:pt-10">
      <SettingsDataController />
      <SettingsHeader />
      <Tabs value={active} onValueChange={selectCategory} orientation={desktop ? "vertical" : "horizontal"}
        className="min-w-0 gap-5 lg:items-start lg:gap-8">
        <div className="sticky top-[calc(3.5rem+env(safe-area-inset-top))] z-20 min-w-0 bg-canvas/90 py-2 backdrop-blur-xl lg:top-[76px] lg:w-[220px] lg:shrink-0 lg:bg-transparent lg:py-0 lg:backdrop-blur-none">
          <TabsList aria-label="设置分类" className="hide-scrollbar flex w-full justify-start gap-1.5 overflow-x-auto rounded-none bg-transparent p-1 pb-1 lg:gap-1">
            {settingsTabs.map(({ value, title, icon: Icon }) => (
              <TabsTrigger key={value} value={value}
                className="flex-none gap-2.5 rounded-full px-3.5 py-2 text-sm font-normal text-muted-foreground hover:bg-surface-sunken/60 data-[state=active]:bg-surface data-[state=active]:font-medium data-[state=active]:text-foreground data-[state=active]:shadow-xs data-[state=active]:[&_svg]:text-focus-accent lg:rounded-xl lg:py-2.5">
                <Icon />{title}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
        {visited.has("basic") && (
          <TabsContent forceMount value="basic" className="min-w-0 flex-1 max-w-[820px] data-[state=inactive]:hidden">
            <ConfigCard />
          </TabsContent>
        )}
        {visited.has("proxy") && (
          <TabsContent forceMount value="proxy" className="min-w-0 flex-1 max-w-[820px] data-[state=inactive]:hidden">
            <ProxyRuntimeCard />
          </TabsContent>
        )}
        {visited.has("backup") && (
          <TabsContent forceMount value="backup" className="min-w-0 flex-1 max-w-[820px] data-[state=inactive]:hidden">
            <BackupSettingsCard />
          </TabsContent>
        )}
        {visited.has("keys") && (
          <TabsContent forceMount value="keys" className="min-w-0 flex-1 max-w-[820px] data-[state=inactive]:hidden">
            <UserKeysCard />
          </TabsContent>
        )}
        {visited.has("canvas") && (
          <TabsContent forceMount value="canvas" className="min-w-0 flex-1 max-w-[820px] data-[state=inactive]:hidden">
            <ThirdPartyAppsCard />
          </TabsContent>
        )}
        {visited.has("api-docs") && (
          <TabsContent forceMount value="api-docs" className="min-w-0 flex-1 max-w-[820px] data-[state=inactive]:hidden">
            <ApiDocsCard />
          </TabsContent>
        )}
        {visited.has("cpa") && (
          <TabsContent forceMount value="cpa" className="min-w-0 flex-1 max-w-[820px] data-[state=inactive]:hidden">
            <CPAPoolsCard />
          </TabsContent>
        )}
        {visited.has("sub2api") && (
          <TabsContent forceMount value="sub2api" className="min-w-0 flex-1 max-w-[820px] data-[state=inactive]:hidden">
            <Sub2APIConnections />
          </TabsContent>
        )}
      </Tabs>
      <CPAPoolDialog />
      <ImportBrowserDialog />
    </div>
  );
}

export default function SettingsPage() {
  const { isCheckingAuth, session } = useAuthGuard(["admin"]);

  if (isCheckingAuth || !session || session.role !== "admin") {
    return (
      <div className="flex min-h-[40vh] items-center justify-center">
        <LoaderCircle className="size-5 animate-spin text-subtle-foreground" />
      </div>
    );
  }

  return <SettingsPageContent />;
}
