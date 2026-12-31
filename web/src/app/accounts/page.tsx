"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Close as PopoverClose } from "@radix-ui/react-popover";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { useBottomRegion, useBottomRegionMode } from "@/components/shell/bottom-region";
import {
  ArrowDownWideNarrow,
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Copy,
  Download,
  Ellipsis,
  Link2,
  LoaderCircle,
  LogIn,
  Pencil,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  deleteAccounts,
  fetchAccounts,
  fetchModels,
  fetchRefreshProgress,
  fetchReLoginProgress,
  reLoginAccounts,
  refreshAccounts,
  testProxy,
  updateAccount,
  type Account,
  type AccountRefreshResponse,
  type AccountStatus,
  type Model,
} from "@/lib/api";
import { useAuthGuard } from "@/lib/use-auth-guard";
import { cn } from "@/lib/utils";

import { AccountImportDialog } from "./components/account-import-dialog";

const accountStatusOptions: { label: string; value: AccountStatus | "all" }[] = [
  { label: "全部状态", value: "all" },
  { label: "正常", value: "正常" },
  { label: "限流", value: "限流" },
  { label: "异常", value: "异常" },
  { label: "禁用", value: "禁用" },
];

const menuStyle = "grid w-[min(92vw,288px)] gap-1 p-2 [&_button]:h-auto [&_button]:py-2 [&_button]:text-left [&_button]:whitespace-normal [&_button]:justify-start";

async function copyValue(value: string) {
  try {
    await navigator.clipboard.writeText(value);
    toast.success("已复制");
  } catch {
    toast.error("无法访问剪贴板");
  }
}

function AccountState({ account }: { account: Account }) {
  const status = account.status;
  return (
    <span title={accountStatusTitle(account)} className={cn("inline-flex items-center gap-1 text-xs",
      status === "异常" && "text-status-danger-fg", status === "限流" && "text-status-warning-fg")}>
      <span className={cn("size-1.5 rounded-full", status === "正常" ? "bg-status-success-dot" :
        status === "异常" ? "bg-status-danger-dot" : status === "限流" ? "bg-status-warning-dot" : "bg-subtle-foreground")} />
      {status}
    </span>
  );
}

const metricCards = [
  { key: "total", filter: "all", label: "总数", dot: "bg-focus-accent" },
  { key: "active", filter: "正常", label: "正常", dot: "bg-status-success-dot" },
  { key: "limited", filter: "限流", label: "限流", dot: "bg-status-warning-dot" },
  { key: "abnormal", filter: "异常", label: "异常", dot: "bg-status-danger-dot" },
  { key: "disabled", filter: "禁用", label: "禁用", dot: "bg-subtle-foreground" },
  { key: "quota", filter: "available", label: "可用额度", dot: "bg-focus-accent" },
] as const;

const recoveryWindows = [
  { key: "within1", label: "1 小时内", hours: 1 },
  { key: "within3", label: "3 小时内", hours: 3 },
  { key: "within6", label: "6 小时内", hours: 6 },
  { key: "within12", label: "12 小时内", hours: 12 },
  { key: "within24", label: "24 小时内", hours: 24 },
] as const;
const recoveryExtras = [
  { key: "due", label: "已到期待刷新" },
  { key: "later", label: "超过 24 小时" },
  { key: "undated", label: "时间未知" },
] as const;
const recoveryOptions = [...recoveryWindows, ...recoveryExtras];
type RecoveryKey = (typeof recoveryOptions)[number]["key"];
type StatusFilter = (typeof metricCards)[number]["filter"] | RecoveryKey;

function restoreTime(value?: string | null) {
  const time = Date.parse(value?.trim().replace(" ", "T") ?? "");
  return Number.isFinite(time) ? time : null;
}

function recoveryBuckets(account: Account, now: number): RecoveryKey[] {
  if (account.status !== "限流") return [];
  const at = restoreTime(account.restore_at);
  if (at === null) return ["undated"];
  const remaining = at - now;
  if (remaining <= 0) return ["due"];
  if (remaining > 24 * 3_600_000) return ["later"];
  return recoveryWindows.filter(({ hours }) => remaining <= hours * 3_600_000).map(({ key }) => key);
}

function RecoveryTimeline({ counts, selected, onChange }: {
  counts: Map<RecoveryKey, number>;
  selected: RecoveryKey | undefined;
  onChange: (filter: StatusFilter) => void;
}) {
  const total = (counts.get("within24") ?? 0) + recoveryExtras.reduce((sum, item) => sum + (counts.get(item.key) ?? 0), 0);
  if (!total && !selected) return null;

  return (
    <section className="bento-card mb-6 p-5 text-xs tabular-nums sm:p-6">
      <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 className="flex items-center gap-2 text-base font-semibold tracking-tight"><Clock3 className="size-4 text-status-warning-fg" />额度恢复节奏</h2>
        <span className="text-muted-foreground">限流 {total} · 按预计恢复时间累计，实际额度以刷新为准</span>
        {selected && <button className="ml-auto text-focus-accent hover:underline" onClick={() => onChange("all")}>清除时间筛选</button>}
      </div>
      <div className="grid grid-cols-2 gap-x-5 gap-y-4 sm:grid-cols-4 xl:grid-cols-8">
        {recoveryOptions.map(({ key, label }) => {
          const count = counts.get(key) ?? 0;
          return (
            <button key={key} aria-pressed={selected === key} disabled={!count && selected !== key}
              onClick={() => onChange(selected === key ? "all" : key)}
              className="min-w-0 rounded-xl py-1 text-left text-muted-foreground transition-colors enabled:hover:text-focus-accent aria-pressed:text-focus-accent">
              <span className="flex flex-wrap items-baseline justify-between gap-1">
                {label} <strong className="text-sm font-semibold">{count}</strong>
              </span>
              <span className="mt-2 block h-1.5 overflow-hidden rounded-full bg-surface-sunken">
                <span className="block h-full rounded-full bg-status-warning-dot" style={{ width: (100 * count) / Math.max(1, total) + "%" }} />
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

const sortColumns = [
  { key: "created_at", label: "创建时间", width: "w-24" },
  { key: "quota", label: "额度", width: "w-14" },
  { key: "restore_at", label: "恢复时间", width: "w-28" },
  { key: "expires_at", label: "Token 过期", width: "w-28" },
  { key: "image_inflight", label: "在途", width: "w-14" },
  { key: "success", label: "成功", width: "w-14" },
  { key: "fail", label: "失败", width: "w-14" },
  { key: "abnormal_count", label: "异常次数", width: "w-20" },
] as const;

type SortKey = (typeof sortColumns)[number]["key"];
type AccountSort = { key: SortKey; direction: "asc" | "desc" };

function createdTime(value?: string | null) {
  if (!value) return null;
  const iso = value.replace(" ", "T");
  const time = Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(iso) ? iso : iso + "Z");
  return Number.isFinite(time) ? time : null;
}

function sortValue(account: Account, key: SortKey) {
  switch (key) {
    case "created_at":
      return createdTime(account.created_at);
    case "restore_at":
      return restoreTime(account.restore_at);
    case "expires_at":
      return readJwtExpiresAt(account.access_token);
    default:
      return account[key] ?? 0;
  }
}

function formatQuota(account: Account) {
  return String(Math.max(0, account.quota));
}

function formatRestoreAt(value: string | null | undefined, now: number) {
  const at = restoreTime(value);
  if (at === null) return { absolute: "—", relative: "" };
  const date = new Date(at);
  const minutes = Math.ceil((at - now) / 60_000);
  const hours = Math.floor(minutes / 60);
  const relative = minutes <= 0 ? "已到恢复时间"
    : hours >= 24 ? `剩余 ${Math.floor(hours / 24)} 天 ${hours % 24} 小时`
    : hours ? `剩余 ${hours} 小时 ${minutes % 60} 分`
    : `剩余 ${minutes} 分钟`;

  const pad = (num: number) => String(num).padStart(2, "0");
  // 恢复时间都在近期，年份没有参考价值，只保留 月-日 时:分:秒
  const absolute = `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;

  return { absolute, relative };
}

function sumAvailableQuota(accounts: Account[]) {
  const availableAccounts = accounts.filter((account) => account.status === "正常");
  return availableAccounts.reduce((sum, account) => sum + Math.max(0, account.quota), 0);
}

function summarizeAccounts(accounts: Account[]) {
  const total = accounts.length;
  const active = accounts.filter((item) => item.status === "正常").length;
  const limited = accounts.filter((item) => item.status === "限流").length;
  const abnormal = accounts.filter((item) => item.status === "异常").length;
  const disabled = accounts.filter((item) => item.status === "禁用").length;
  const quota = sumAvailableQuota(accounts);

  return { total, active, limited, abnormal, disabled, quota };
}

type PoolSummary = ReturnType<typeof summarizeAccounts>;
type RefreshComparison = {
  before: PoolSummary;
  after: PoolSummary;
  refreshed: number;
  failed: number;
  time: string;
};

function formatAccountTimestamp(value?: string | null) {
  if (!value) {
    return "";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return String(value);
  }
  const pad = (num: number) => String(num).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

function accountStatusTitle(account: Account) {
  const lines: string[] = [];
  if (account.last_refresh_error) {
    const at = formatAccountTimestamp(account.last_refresh_error_at);
    lines.push(`最近异常：${account.last_refresh_error}${at ? `（${at}）` : ""}`);
  }
  if (account.last_token_refresh_error) {
    const at = formatAccountTimestamp(account.last_token_refresh_error_at);
    lines.push(`续期失败：${account.last_token_refresh_error}${at ? `（${at}）` : ""}`);
  }
  const invalidCount = Number(account.invalid_count || 0);
  if (invalidCount > 0) {
    const at = formatAccountTimestamp(account.last_invalid_at);
    lines.push(`连续失效：${invalidCount} 次${at ? `，最近 ${at}` : ""}`);
  }
  return lines.join("\n");
}

function readJwtExpiresAt(token?: string | null) {
  if (!token) {
    return null;
  }
  const parts = token.split(".");
  if (parts.length < 2) {
    return null;
  }
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
    const payload = JSON.parse(atob(padded)) as { exp?: unknown };
    const exp = Number(payload.exp);
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : null;
  } catch {
    return null;
  }
}

function formatTokenExpiry(token?: string | null) {
  const expiresAt = readJwtExpiresAt(token);
  if (!expiresAt) {
    return { absolute: "—", relative: "", tone: "text-muted-foreground" };
  }

  const date = new Date(expiresAt);
  const diffMs = expiresAt - Date.now();
  const totalMinutes = Math.ceil(Math.abs(diffMs) / 60000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  const relative =
    diffMs <= 0
      ? "已过期"
      : days > 0
        ? `剩余 ${days}d ${hours}h`
        : hours > 0
          ? `剩余 ${hours}h ${minutes}m`
          : `剩余 ${minutes}m`;
  const tone =
    diffMs <= 0
      ? "text-status-danger-fg"
      : diffMs < 24 * 60 * 60 * 1000
        ? "text-status-warning-fg"
        : "text-muted-foreground";

  const pad = (num: number) => String(num).padStart(2, "0");
  const absolute = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
  return { absolute, relative, tone };
}

function maskToken(token?: string) {
  if (!token) return "—";
  if (token.length <= 12) return token;
  return `${token.slice(0, 4)}...${token.slice(-4)}`;
}

function downloadTokens(accounts: Account[]) {
  const content = `${accounts.map((account) => account.access_token).join("\n")}\n`;
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `accounts-${Date.now()}.txt`;
  link.click();
  URL.revokeObjectURL(url);
}

function downloadAbnormalAccounts(accounts: Account[]) {
  const lines = accounts.map(
    (account) =>
      `${account.email || ""}----${account.password || ""}----${account.totp_secret || ""}----${account.access_token}`,
  );
  const content = `${lines.join("\n")}\n`;
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `abnormal-accounts-${Date.now()}.txt`;
  link.click();
  URL.revokeObjectURL(url);
}

function displayAccountType(account: Account) {
  return account.type || "Free";
}

function displayAccountSource(account: Account) {
  const source = String(account.source_type || "").trim().toLowerCase();
  if (!source) {
    return "web";
  }
  if (source === "web") {
    return "web";
  }
  return source;
}

function refreshAccountsSummary() {
  window.dispatchEvent(new Event("accounts-summary-refresh"));
}

function AccountsPageContent() {
  const didLoadRef = useRef(false);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [availableModels, setAvailableModels] = useState<Model[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [typeFilter, setTypeFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [sort, setSort] = useState<AccountSort | null>(null);
  const [comparison, setComparison] = useState<RefreshComparison | null>(null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState("10");
  const [editingAccount, setEditingAccount] = useState<Account | null>(null);
  const [editStatus, setEditStatus] = useState<AccountStatus>("正常");
  const [editProxy, setEditProxy] = useState("");
  const [isTestingProxy, setIsTestingProxy] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isLoadingModels, setIsLoadingModels] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [refreshingTokens, setRefreshingTokens] = useState<Set<string>>(new Set());
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteRequest, setDeleteRequest] = useState<{
    scope: "single" | "selected" | "abnormal";
    tokens: string[];
  } | null>(null);
  const [isUpdating, setIsUpdating] = useState(false);
  const [isRelogining, setIsRelogining] = useState(false);
  const [progress, setProgress] = useState<{
    visible: boolean;
    current: number;
    total: number;
    message: string;
    email: string;
  }>({
    visible: false,
    current: 0,
    total: 0,
    message: "",
    email: "",
  });
  const progressRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const [refreshSummary, setRefreshSummary] = useState<PoolSummary | null>(null);

  const loadAccounts = async (silent = false) => {
    if (!silent) {
      setIsLoading(true);
    }
    try {
      const data = await fetchAccounts();
      setAccounts(data.items);
      setSelectedIds((prev) => prev.filter((id) => data.items.some((item) => item.access_token === id)));
    } catch (error) {
      const message = error instanceof Error ? error.message : "加载账户失败";
      toast.error(message);
    } finally {
      if (!silent) {
        setIsLoading(false);
      }
    }
  };

  const loadModels = async () => {
    setIsLoadingModels(true);
    try {
      const data = await fetchModels();
      setAvailableModels(Array.isArray(data.data) ? data.data : []);
    } catch (error) {
      const message = error instanceof Error ? error.message : "加载模型列表失败";
      toast.error(message);
    } finally {
      setIsLoadingModels(false);
    }
  };

  useEffect(() => {
    if (didLoadRef.current) {
      return;
    }
    didLoadRef.current = true;
    void loadAccounts();
    void loadModels();

    // 清理进度条定时器
    return () => {
      if (progressRef.current) clearInterval(progressRef.current);
    };
  }, []);

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const timer = window.setInterval(tick, 60_000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);

  const recoveryFilter = recoveryOptions.find(({ key }) => key === statusFilter)?.key;
  const recoveryCounts = useMemo(() => {
    const counts = new Map<RecoveryKey, number>();
    for (const account of accounts) {
      for (const key of recoveryBuckets(account, now)) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [accounts, now]);

  const filteredAccounts = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    const matched = accounts.filter((account) => {
      const searchMatched =
        normalizedQuery.length === 0 || (account.email ?? "").toLowerCase().includes(normalizedQuery);
      const typeMatched = typeFilter === "all" || displayAccountType(account) === typeFilter;
      if (!searchMatched || !typeMatched) return false;
      if (recoveryFilter) return recoveryBuckets(account, now).includes(recoveryFilter);
      if (statusFilter === "available") return account.status === "正常" && account.quota > 0;
      return statusFilter === "all" || account.status === statusFilter;
    });
    if (!sort) return matched;
    const direction = sort.direction === "asc" ? 1 : -1;
    return matched
      .map((account) => ({ account, value: sortValue(account, sort.key) }))
      .sort((a, b) => {
        if (a.value === b.value) return 0;
        if (a.value === null) return 1;
        if (b.value === null) return -1;
        return direction * (a.value - b.value);
      })
      .map(({ account }) => account);
  }, [accounts, query, sort, statusFilter, typeFilter, recoveryFilter, now]);

  const pageCount = Math.max(1, Math.ceil(filteredAccounts.length / Number(pageSize)));
  const safePage = Math.min(page, pageCount);
  const startIndex = (safePage - 1) * Number(pageSize);
  const currentRows = filteredAccounts.slice(startIndex, startIndex + Number(pageSize));
  const allCurrentSelected =
    currentRows.length > 0 && currentRows.every((row) => selectedIds.includes(row.access_token));

  const summary = useMemo(() => summarizeAccounts(accounts), [accounts]);

  const accountTypeOptions = useMemo(
    () => [
      { label: "全部类型", value: "all" },
      ...Array.from(new Set(accounts.map(displayAccountType))).map((type) => ({ label: type, value: type })),
    ],
    [accounts],
  );

  const selectedTokens = useMemo(() => {
    const selectedSet = new Set(selectedIds);
    return filteredAccounts.filter((item) => selectedSet.has(item.access_token)).map((item) => item.access_token);
  }, [filteredAccounts, selectedIds]);

  useLayoutEffect(() => {
    setSelectedIds([]);
    setDeleteRequest(null);
  }, [query, typeFilter, statusFilter]);

  useEffect(() => {
    // 恢复时间窗口和账号状态也会在没有手动切换筛选时改变。
    if (selectedTokens.length >= selectedIds.length) return;
    const stillVisible = new Set(selectedTokens);
    // 只从最新选择中移除失效项，不能把切换筛选时已清空的选择写回。
    setSelectedIds((prev) => prev.filter((token) => stillVisible.has(token)));
  }, [selectedTokens, selectedIds.length]);

  const abnormalTokens = useMemo(() => {
    return accounts.filter((item) => item.status === "异常").map((item) => item.access_token);
  }, [accounts]);

  const paginationItems = useMemo(() => {
    const items: (number | "...")[] = [];
    const start = Math.max(1, safePage - 1);
    const end = Math.min(pageCount, safePage + 1);

    if (start > 1) items.push(1);
    if (start > 2) items.push("...");
    for (let current = start; current <= end; current += 1) items.push(current);
    if (end < pageCount - 1) items.push("...");
    if (end < pageCount) items.push(pageCount);

    return items;
  }, [pageCount, safePage]);

  const confirmDelete = async () => {
    if (!deleteRequest || isDeleting) return;
    const { scope, tokens } = deleteRequest;
    const eligible = new Set(scope === "abnormal" ? abnormalTokens
      : scope === "selected" ? selectedTokens : filteredAccounts.map((item) => item.access_token));
    if (!tokens.length || tokens.some((token) => !eligible.has(token)) ||
        (scope !== "single" && tokens.length !== eligible.size)) {
      setDeleteRequest(null);
      toast.error("账户列表已变化，请重新确认删除范围");
      return;
    }

    setIsDeleting(true);
    try {
      const data = await deleteAccounts(tokens);
      setDeleteRequest(null);
      setAccounts(data.items);
      setSelectedIds((prev) => prev.filter((id) => data.items.some((item) => item.access_token === id)));
      refreshAccountsSummary();
      toast.success(`删除 ${data.removed ?? 0} 个账户`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "删除账户失败";
      toast.error(message);
    } finally {
      setIsDeleting(false);
    }
  };

  const applyRefresh = (result: AccountRefreshResponse) => {
    setComparison({
      before: summary,
      after: summarizeAccounts(result.items),
      refreshed: result.refreshed,
      failed: result.errors?.length ?? 0,
      time: new Date().toLocaleTimeString("zh-CN"),
    });
    setAccounts(result.items);
    const tokens = new Set(result.items.map((item) => item.access_token));
    setSelectedIds((prev) => prev.filter((id) => tokens.has(id)));
  };

  const handleRefreshAccounts = async (accessTokens: string[]) => {
    if (accessTokens.length === 0) {
      toast.error("没有需要刷新的账户");
      return;
    }

    if (accessTokens.length === 1) {
      setRefreshingTokens((prev) => new Set([...prev, accessTokens[0]]));
      try {
        const { progress_id } = await refreshAccounts(accessTokens);
        // 单账号：轮询等待完成
        const result = await pollRefreshProgress(progress_id);
        applyRefresh(result);
        refreshAccountsSummary();
      } catch (error) {
        const message = error instanceof Error ? error.message : "刷新账户失败";
        toast.error(message);
      } finally {
        setRefreshingTokens((prev) => {
          const next = new Set(prev);
          next.delete(accessTokens[0]);
          return next;
        });
      }
      return;
    }

    setIsRefreshing(true);

    // 计算非选中账号的基数（统计卡片联动用）
    const selectedTokenSet = new Set(accessTokens);
    const baseAccountsList = accounts.filter((a) => !selectedTokenSet.has(a.access_token));
    const baseActive = baseAccountsList.filter((a) => a.status === "正常").length;
    const baseLimited = baseAccountsList.filter((a) => a.status === "限流").length;
    const baseAbnormal = baseAccountsList.filter((a) => a.status === "异常").length;
    const baseDisabled = baseAccountsList.filter((a) => a.status === "禁用").length;
    const baseQuota = sumAvailableQuota(baseAccountsList);

    // 显示进度条（只显示当前任务，不含分类统计）
    const total = accessTokens.length;
    setProgress({
      visible: true,
      current: 0,
      total,
      message: "正在刷新账号信息...",
      email: "",
    });

    try {
      const { progress_id } = await refreshAccounts(accessTokens);

      // 轮询进度到完成
      const data = await new Promise<AccountRefreshResponse>((resolve, reject) => {
        const pollTimer = setInterval(async () => {
          try {
            const p = await fetchRefreshProgress(progress_id);
            if (p.done) {
              clearInterval(pollTimer);
              if (p.error) {
                reject(new Error(p.error));
                return;
              }
              if (!p.result) {
                reject(new Error("刷新结果为空"));
                return;
              }
              // 更新最终进度显示
              setProgress((prev) => ({
                ...prev,
                current: prev.total,
                message: "刷新完成",
              }));
              // 清除联动统计
              setRefreshSummary(null);
              resolve(p.result);
            } else {
              // 实时更新进度
              setProgress((prev) => ({
                ...prev,
                current: p.processed,
              }));
              // 实时更新统计卡片：基数 + 已刷新的累加结果
              const runningActive = baseActive + ((p.status_counts?.["正常"]) ?? 0);
              const runningLimited = baseLimited + ((p.status_counts?.["限流"]) ?? 0);
              const runningAbnormal = baseAbnormal + ((p.status_counts?.["异常"]) ?? 0);
              const runningDisabled = baseDisabled + ((p.status_counts?.["禁用"]) ?? 0);
              setRefreshSummary({
                total: accounts.length,
                active: runningActive,
                limited: runningLimited,
                abnormal: runningAbnormal,
                disabled: runningDisabled,
                quota: baseQuota + (p.total_quota ?? 0),
              });
            }
          } catch (err) {
            clearInterval(pollTimer);
            reject(err);
          }
        }, 300);
      });

      applyRefresh(data);

      const relogined = data.relogined ?? 0;

      // 显示重新登录进度
      if (relogined > 0) {
        setProgress({
          visible: true,
          current: 0,
          total: relogined,
          message: `正在尝试对 ${relogined} 个账号进行移除异常状态`,
          email: "",
        });
        // 模拟重新登录进度
        let reCount = 0;
        await new Promise<void>((resolve) => {
          const timer = setInterval(() => {
            reCount += 1;
            if (reCount >= relogined) {
              clearInterval(timer);
              setProgress({
                visible: true,
                current: relogined,
                total: relogined,
                message: "移除异常状态完成",
                email: "",
              });
              setTimeout(() => setProgress({ visible: false, current: 0, total: 0, message: "", email: "" }), 800);
              resolve();
            } else {
              setProgress((prev) => ({ ...prev, current: reCount }));
            }
          }, 150);
          setTimeout(resolve, 2000);
        });
      } else {
        setProgress({
          visible: true,
          current: total,
          total,
          message: "刷新完成",
          email: "",
        });
        setTimeout(() => setProgress({ visible: false, current: 0, total: 0, message: "", email: "" }), 800);
      }

      refreshAccountsSummary();
      if ((data.errors ?? []).length > 0) {
        const firstError = data.errors?.[0]?.error;
        toast.error(
          `刷新成功 ${data.refreshed} 个，失败 ${(data.errors ?? []).length} 个${firstError ? `，首个错误：${firstError}` : ""}`,
        );
      } else {
        toast.success(`刷新成功 ${data.refreshed} 个账户${relogined > 0 ? `，已触发 ${relogined} 个账号重新登录` : ""}`);
      }
    } catch (error) {
      setProgress({ visible: false, current: 0, total: 0, message: "", email: "" });
      setRefreshSummary(null);
      const message = error instanceof Error ? error.message : "刷新账户失败";
      toast.error(message);
    } finally {
      setIsRefreshing(false);
    }
  };

  const pollRefreshProgress = (progressId: string) => {
    return new Promise<AccountRefreshResponse>((resolve, reject) => {
      const timer = setInterval(async () => {
        try {
          const p = await fetchRefreshProgress(progressId);
          if (p.done) {
            clearInterval(timer);
            if (p.error) {
              reject(new Error(p.error));
            } else if (p.result) {
              resolve(p.result);
            } else {
              reject(new Error("刷新结果为空"));
            }
          }
        } catch (err) {
          clearInterval(timer);
          reject(err);
        }
      }, 500);
    });
  };

  const handleReLogin = async (accessTokens: string[]) => {
    if (accessTokens.length === 0) {
      toast.error("请先选择要恢复的账户");
      return;
    }

    // 只处理异常账号，过滤非异常账号
    const abnormalTokens = accessTokens.filter((token) => {
      const account = accounts.find((a) => a.access_token === token);
      return account?.status === "异常";
    });

    if (abnormalTokens.length === 0) {
      toast.error("选中账号中没有异常账号");
      return;
    }

    if (abnormalTokens.length < accessTokens.length) {
      toast.info(`已过滤 ${accessTokens.length - abnormalTokens.length} 个非异常账号`);
    }

    setIsRelogining(true);

    // 计算非选中账号的基数（统计卡片联动用）
    const selectedTokenSet = new Set(abnormalTokens);
    const baseAccountsList = accounts.filter((a) => !selectedTokenSet.has(a.access_token));
    const baseActive = baseAccountsList.filter((a) => a.status === "正常").length;
    const baseLimited = baseAccountsList.filter((a) => a.status === "限流").length;
    const baseAbnormal = baseAccountsList.filter((a) => a.status === "异常").length;
    const baseDisabled = baseAccountsList.filter((a) => a.status === "禁用").length;

    // 显示进度条（真实进度）
    const total = abnormalTokens.length;
    setProgress({ visible: true, current: 0, total, message: "正在尝试恢复异常账号...", email: "" });

    try {
      const { progress_id } = await reLoginAccounts(abnormalTokens);

      // 轮询进度到完成
      await new Promise<void>((resolve, reject) => {
        const pollTimer = setInterval(async () => {
          try {
            const p = await fetchReLoginProgress(progress_id);
            if (p.done) {
              clearInterval(pollTimer);
              if (p.error) {
                reject(new Error(p.error));
                return;
              }
              setProgress((prev) => ({ ...prev, current: prev.total, message: "恢复流程已完成" }));
              setRefreshSummary(null);
              resolve();
            } else {
              // 实时更新进度
              const results = p.results ?? [];
              // 找到最新一条有错误的结果
              const lastErrorResult = [...results].reverse().find((r) => r.error);
              const emailHint = lastErrorResult
                ? `失败: ${lastErrorResult.token} ${lastErrorResult.error ?? ""}`
                : `已处理 ${p.processed}/${p.total}`;
              setProgress((prev) => ({
                ...prev,
                current: p.processed,
                email: emailHint,
                message: "正在尝试恢复异常账号...",
              }));

              // 实时更新统计卡片：基数 + 已处理的恢复结果
              let runningActive = baseActive;
              let runningAbnormal = baseAbnormal;
              let runningDisabled = baseDisabled;
              for (const r of results) {
                if (r.status === "成功") {
                  runningActive += 1;
                  runningAbnormal -= 1;
                } else if (r.status === "禁用") {
                  runningDisabled += 1;
                  runningAbnormal -= 1;
                }
                // "异常"或"跳过"：保持异常状态不变
              }
              setRefreshSummary({
                total: accounts.length,
                active: runningActive,
                limited: baseLimited,
                abnormal: runningAbnormal,
                disabled: runningDisabled,
                quota: summary.quota,
              });
            }
          } catch (err) {
            clearInterval(pollTimer);
            reject(err);
          }
        }, 300);
      });

      // 等待后台线程完成，再拉取最新数据
      await new Promise<void>((resolve) => setTimeout(resolve, 500));
      try {
        const freshData = await fetchAccounts();
        setAccounts(freshData.items);
        setSelectedIds((prev) => prev.filter((id) => freshData.items.some((item) => item.access_token === id)));
      } catch { /* 静默失败 */ }

      setProgress({
        visible: true,
        current: total,
        total,
        message: "恢复完成",
        email: "",
      });
      setTimeout(() => setProgress({ visible: false, current: 0, total: 0, message: "", email: "" }), 800);

      refreshAccountsSummary();
      toast.success(`恢复流程已全部完成`);
    } catch (error) {
      setProgress({ visible: false, current: 0, total: 0, message: "", email: "" });
      setRefreshSummary(null);
      const message = error instanceof Error ? error.message : "重新登录失败";
      toast.error(message);
    } finally {
      setIsRelogining(false);
    }
  };

  const openEditDialog = (account: Account) => {
    setEditingAccount(account);
    setEditStatus(account.status);
    setEditProxy(account.proxy ?? "");
  };

  const handleTestAccountProxy = async () => {
    const candidate = editProxy.trim();
    if (!candidate) {
      toast.error("请先填写代理地址");
      return;
    }
    setIsTestingProxy(true);
    try {
      const data = await testProxy(candidate);
      data.result.ok
        ? toast.success(`代理可用（${data.result.latency_ms} ms，HTTP ${data.result.status}）`)
        : toast.error(`代理不可用：${data.result.error ?? "未知错误"}`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "测试代理失败");
    } finally {
      setIsTestingProxy(false);
    }
  };

  const handleUpdateAccount = async () => {
    if (!editingAccount) {
      return;
    }

    setIsUpdating(true);
    try {
      const data = await updateAccount(editingAccount.access_token, {
        status: editStatus,
        proxy: editProxy.trim(),
      });
      setAccounts(data.items);
      setSelectedIds((prev) => prev.filter((id) => data.items.some((item) => item.access_token === id)));
      setEditingAccount(null);
      refreshAccountsSummary();
      toast.success("账号信息已更新");
    } catch (error) {
      const message = error instanceof Error ? error.message : "更新账号失败";
      toast.error(message);
    } finally {
      setIsUpdating(false);
    }
  };

  const toggleSelectAll = (checked: boolean) => {
    if (checked) {
      setSelectedIds((prev) => Array.from(new Set([...prev, ...currentRows.map((item) => item.access_token)])));
      return;
    }
    setSelectedIds((prev) => prev.filter((id) => !currentRows.some((row) => row.access_token === id)));
  };

  const abnormalAccounts = useMemo(
    () =>
      accounts.filter(
        (item) =>
          item.status === "异常" &&
          Boolean(item.email?.trim()) &&
          Boolean(item.password?.trim()) &&
          Boolean(item.totp_secret?.trim()),
      ),
    [accounts],
  );

  const busy = isLoading || isRefreshing || isDeleting || isRelogining || isUpdating;
  const selectionBox = (account: Account) => (
    <Checkbox aria-label={`选择 ${account.email || "账号"}`} checked={selectedIds.includes(account.access_token)}
      onCheckedChange={(checked) => setSelectedIds((prev) => checked
        ? Array.from(new Set([...prev, account.access_token]))
        : prev.filter((token) => token !== account.access_token))} />
  );
  useBottomRegionMode(selectedTokens.length > 0 ? "selection" : null);
  const bottomMode = useBottomRegion();
  const liveSummary = refreshSummary ?? summary;

  return (
    <div className={cn("mx-auto max-w-[1180px] px-4 pt-6 pb-20 tabular-nums sm:px-6 lg:px-10 lg:pt-10", selectedTokens.length && "pb-[calc(6rem+env(safe-area-inset-bottom))]")}>
      <header className="mb-7 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="apple-title text-[28px] leading-[1.12] font-semibold sm:text-[38px]">号池管理</h1>
          <p className="mt-2 text-sm text-muted-foreground tabular-nums">
            共 {liveSummary.total} 个账号 · 可用额度 {liveSummary.quota} · 限流 {liveSummary.limited}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" disabled={busy} onClick={() => void loadAccounts()}>
            <RefreshCw className={isLoading ? "animate-spin" : ""} />刷新
          </Button>
          <Popover>
            <PopoverTrigger asChild><Button variant="secondary" size="icon" aria-label="号池更多操作"><Ellipsis /></Button></PopoverTrigger>
            <PopoverContent align="end" className={menuStyle}>
              <PopoverClose asChild><Button variant="ghost" disabled={busy || !accounts.length} onClick={() => void handleRefreshAccounts(accounts.map(a => a.access_token))}><RefreshCw />一键刷新所有账号信息和额度</Button></PopoverClose>
              <PopoverClose asChild><Button variant="ghost" disabled={!abnormalAccounts.length} onClick={() => downloadAbnormalAccounts(abnormalAccounts)}><Download />导出异常账号 ({abnormalAccounts.length})</Button></PopoverClose>
              <PopoverClose asChild><Button variant="ghost" disabled={!accounts.length} onClick={() => downloadTokens(accounts)}><Download />导出全部 Token</Button></PopoverClose>
              <PopoverClose asChild><Button variant="ghost" className="text-status-danger-fg" disabled={busy || !abnormalTokens.length} onClick={() => setDeleteRequest({scope:"abnormal",tokens:abnormalTokens})}><Trash2 />移除全池异常账号 ({abnormalTokens.length})</Button></PopoverClose>
            </PopoverContent>
          </Popover>
          <AccountImportDialog disabled={busy} onImported={(items) => {
            refreshAccountsSummary();
            setAccounts(items);
            setSelectedIds([]);
            setPage(1);
          }} />
        </div>
      </header>
      {selectedTokens.length > 0 && bottomMode === "selection" && (
        <div className="liquid-dock fixed inset-x-3 bottom-[calc(0.75rem+env(safe-area-inset-bottom))] z-40 flex items-center justify-between gap-1 rounded-full px-5 py-2.5 text-sm whitespace-nowrap max-md:px-3 max-md:text-xs max-md:[&_button]:px-2 md:inset-x-auto md:bottom-5 md:left-1/2 md:-translate-x-1/2 md:gap-3">
          <span>已选 {selectedTokens.length}</span>
          <Button size="sm" variant="ghost" disabled={busy || selectedTokens.some(token => refreshingTokens.has(token))} onClick={() => void handleRefreshAccounts(selectedTokens)}>刷新<span className="hidden md:inline">选中</span></Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void handleReLogin(selectedTokens)}><span className="md:hidden">恢复</span><span className="hidden md:inline">尝试恢复异常</span></Button>
          <Button size="sm" variant="ghost" className="text-status-danger-fg" disabled={busy} onClick={() => setDeleteRequest({scope:"selected",tokens:selectedTokens})}>删除<span className="hidden md:inline">所选</span></Button>
          <Button size="sm" variant="ghost" onClick={() => setSelectedIds([])}>取消<span className="hidden md:inline">选择</span></Button>
        </div>
      )}
      {/* 进度条 */}
      {progress.visible && (
        <div className="bento-card mb-6 overflow-hidden">
          <div className="px-5 py-4 sm:px-6">
            <div className="flex items-center justify-between text-sm">
              <span className="min-w-0 truncate text-muted-foreground">
                {progress.message}
                {progress.email && <span className="ml-1 font-medium text-foreground">{progress.email}</span>}
              </span>
              <span className="font-medium text-foreground">
                {progress.current}/{progress.total}
              </span>
            </div>
            <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-surface-sunken">
              <div
                className="h-full rounded-full bg-primary transition-[width] duration-200"
                style={{ width: `${progress.total > 0 ? (progress.current / progress.total) * 100 : 0}%` }}
              />
            </div>
          </div>
        </div>
      )}

      <Dialog open={Boolean(deleteRequest)} onOpenChange={(open) => { if (!open && !isDeleting) setDeleteRequest(null); }}>
        <DialogContent showCloseButton={false} className="gap-5">
          <DialogHeader>
            <DialogTitle>{deleteRequest?.scope === "abnormal" ? "移除全池异常账号" : "确认删除账户"}</DialogTitle>
            <DialogDescription>
              {deleteRequest?.scope === "abnormal"
                ? "将删除整个号池中的异常账户，包含当前筛选范围外的账户。"
                : deleteRequest?.scope === "selected" ? "将删除当前筛选下所有已勾选的账户，包含其他分页。" : "将删除此账户。"}
              共 {deleteRequest?.tokens.length} 个，删除后无法撤销。
            </DialogDescription>
          </DialogHeader>
          <div className="break-all text-sm text-muted-foreground">
            {deleteRequest?.tokens.slice(0, 3).map((token) =>
              accounts.find((item) => item.access_token === token)?.email || "（无邮箱）"
            ).join("、")}
            {(deleteRequest?.tokens.length ?? 0) > 3 ? "…" : ""}
          </div>
          <DialogFooter>
            <Button variant="outline" disabled={isDeleting} onClick={() => setDeleteRequest(null)}>取消</Button>
            <Button variant="destructive" disabled={isDeleting} onClick={() => void confirmDelete()}>
              {isDeleting ? "删除中…" : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(editingAccount)} onOpenChange={(open) => (!open ? setEditingAccount(null) : null)}>
        <DialogContent showCloseButton={false} className="gap-5">
          <DialogHeader className="gap-2">
            <DialogTitle>编辑账户</DialogTitle>
            <DialogDescription className="text-sm leading-6">
              <span className="break-all">{editingAccount?.email || "手动修改账号状态和专属代理"}</span>
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <label className="text-sm font-medium text-foreground">状态</label>
              <Select value={editStatus} onValueChange={(value) => setEditStatus(value as AccountStatus)}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {accountStatusOptions
                    .filter((option) => option.value !== "all")
                    .map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium text-foreground">账号代理</label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input
                  value={editProxy}
                  onChange={(event) => setEditProxy(event.target.value)}
                  placeholder="留空走全局代理，例如 http://127.0.0.1:7890"
                />
                <Button
                  variant="outline"
                  className="h-11 sm:w-24"
                  onClick={() => void handleTestAccountProxy()}
                  disabled={isTestingProxy}
                >
                  {isTestingProxy ? <LoaderCircle className="size-4 animate-spin" /> : <Link2 className="size-4" />}
                  测试
                </Button>
              </div>
            </div>
          </div>
          <DialogFooter className="pt-2">
            <Button
              variant="secondary"
              className="h-10 px-5"
              onClick={() => setEditingAccount(null)}
              disabled={isUpdating}
            >
              取消
            </Button>
            <Button
              className="h-10 px-5"
              onClick={() => void handleUpdateAccount()}
              disabled={isUpdating}
            >
              {isUpdating ? <LoaderCircle className="size-4 animate-spin" /> : null}
              保存修改
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <section aria-label="号池概览">
        <div className="mb-6 grid grid-cols-2 gap-3.5 sm:grid-cols-3 lg:grid-cols-6">
          {metricCards.map((item) => {
            const value = liveSummary[item.key];
            const reset = item.filter === "all";
            const selected = statusFilter === item.filter && (!reset || (!query && typeFilter === "all"));
            return (
              <button
                type="button"
                key={item.key}
                aria-pressed={selected}
                title={reset ? "清空所有筛选" : selected ? "取消状态筛选" :
                  item.filter === "available" ? "仅查看有剩余额度的正常账户" : "仅查看" + item.label}
                onClick={() => {
                  if (reset) {
                    setQuery("");
                    setTypeFilter("all");
                  }
                  setStatusFilter(selected ? "all" : item.filter);
                  setPage(1);
                }}
                className={cn("bento-card flex min-w-0 flex-col gap-3 p-4 text-left transition-[transform,box-shadow] hover:-translate-y-0.5 sm:p-5",
                  selected && "ring-2 ring-focus-accent")}
              >
                <span className="flex items-center gap-2 text-sm text-muted-foreground">
                  <span aria-hidden="true" className={cn("size-2 rounded-full", item.dot)} />{item.label}
                </span>
                <span className="text-[26px] leading-none font-semibold tracking-[-0.03em] break-all tabular-nums sm:text-[30px]">{value}</span>
              </button>
            );
          })}
        </div>
        <RecoveryTimeline
          counts={recoveryCounts}
          selected={recoveryFilter}
          onChange={(filter) => {
            setStatusFilter(filter);
            setPage(1);
          }}
        />
        {comparison && (
          <div role="status" className="bento-card mb-6 p-5 sm:p-6 text-xs text-muted-foreground">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="font-medium text-foreground">最近一次刷新 · 全池变化</span>
              <span>{comparison.time}</span>
              <span>成功 {comparison.refreshed} 个，失败 {comparison.failed} 个</span>
              <button className="ml-auto hover:underline" type="button" onClick={() => setComparison(null)}>收起</button>
            </div>
            <div className="mt-2 flex flex-wrap gap-x-5 gap-y-2 tabular-nums">
              {metricCards.map(({ key, label }) => {
                const delta = comparison.after[key] - comparison.before[key];
                return (
                  <span key={key}>
                    {label} {comparison.before[key]} → {comparison.after[key]}
                    {delta !== 0 && <strong className="ml-1 text-foreground">({delta > 0 ? "+" : ""}{delta})</strong>}
                  </span>
                );
              })}
            </div>
          </div>
        )}
        <details className="bento-card mb-6 px-5 py-3.5 sm:px-6">
          <summary className="cursor-pointer text-sm font-medium marker:text-muted-foreground">系统可用模型 · {isLoadingModels ? "加载中" : availableModels.length}</summary>
          <div className="flex flex-wrap gap-2 pt-4">
            {availableModels.map(({id}) => (
              <button key={id} className="rounded-full bg-surface-sunken px-3 py-1 text-xs break-all hover:underline" onClick={() => copyValue(id)}>{id}</button>
            ))}
          </div>
        </details>
      </section>
      <section className="bento-card overflow-hidden" aria-label="账号目录">
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)] items-center gap-3 border-b border-border px-4 py-4 sm:px-6 md:grid-cols-[minmax(0,1fr)_140px_180px_auto] lg:grid-cols-[minmax(0,1fr)_150px_200px]">
              <div className="relative col-span-full min-w-0 md:col-auto">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setPage(1);
                }}
                placeholder="搜索邮箱"
                className="h-10 rounded-full border-0 bg-surface-sunken/70 pl-10"
              />
            </div>
            <Select
              value={typeFilter}
              onValueChange={(value) => {
                setTypeFilter(value);
                setPage(1);
              }}
            >
                <SelectTrigger aria-label="账号类型" className="h-10 min-w-0 rounded-full border-0 bg-surface-sunken/70 px-3">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {accountTypeOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={statusFilter}
              onValueChange={(value) => {
                setStatusFilter(value as StatusFilter);
                setPage(1);
              }}
            >
                <SelectTrigger aria-label="账号状态" className="h-10 min-w-0 rounded-full border-0 bg-surface-sunken/70 px-3">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {accountStatusOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
                <SelectItem value="available">正常且有额度</SelectItem>
                {recoveryOptions.map(({ key, label }) => (
                  <SelectItem key={key} value={key}>限流 · {label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          <div className="col-span-full flex items-center justify-between gap-2 md:col-auto lg:hidden">
            <label className="flex cursor-pointer items-center gap-2 text-xs whitespace-nowrap">
                  <Checkbox checked={allCurrentSelected} onCheckedChange={(v) => toggleSelectAll(!!v)} />本页全选
            </label>
            <Popover>
              <PopoverTrigger asChild>
                <Button variant="secondary" size="sm" aria-label="账号排序">
                  <ArrowUpDown />{sort ? sortColumns.find(({ key }) => key === sort.key)?.label : "排序"}
                  {sort && (sort.direction === "asc" ? " ↑" : " ↓")}
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="grid w-56 gap-1 p-2">
                {sortColumns.map(({ key, label }) => (
                  <PopoverClose key={key} asChild>
                    <Button variant="ghost" className="justify-between" onClick={() => {
                      setSort({ key, direction: sort?.key === key && sort.direction === "desc" ? "asc" : "desc" });
                      setPage(1);
                    }}>
                      {label}{sort?.key === key && (sort.direction === "asc" ? "升序" : "降序")}
                    </Button>
                  </PopoverClose>
                ))}
                <PopoverClose asChild>
                  <Button variant="secondary" onClick={() => { setSort(null); setPage(1); }}>恢复默认排序</Button>
                </PopoverClose>
              </PopoverContent>
            </Popover>
          </div>
            </div>

        {isLoading && accounts.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-3 px-6 py-14 text-center">
              <div className="rounded-full bg-surface-sunken p-3 text-muted-foreground">
                <LoaderCircle className="size-5 animate-spin" />
              </div>
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">正在加载账户</p>
                <p className="text-sm text-muted-foreground">从后端同步账号列表和状态。</p>
              </div>
            </div>
        ) : (
          <div className="min-w-0">
              <div className="divide-y divide-border lg:hidden">
                {currentRows.map((account) => {
                  const token = account.access_token;
                  const count = account.abnormal_count ?? 0;
                  const restore = account.restore_at && formatRestoreAt(account.restore_at, now);
                  return (
                    <div key={token} className="flex items-center gap-3 px-4 py-3.5">
                      {selectionBox(account)}
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-2">
                          <button className="min-w-0 flex-1 truncate text-left text-sm font-medium" disabled={!account.email}
                            onClick={() => account.email && copyValue(account.email)}>{account.email || "无邮箱"}</button>
                          <strong className={cn("text-lg tabular-nums", account.quota <= 0 && "text-status-danger-fg")}>{formatQuota(account)}</strong>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          <AccountState account={account} />
                      <span className="max-w-full truncate rounded-full bg-surface-sunken px-2.5 py-0.5">{displayAccountType(account)} / {displayAccountSource(account)}</span>
                          {restore && <span className="max-w-full truncate">{restore.absolute}</span>}
                          <span className={count ? "text-status-danger-fg" : ""}>异常 {count}</span>
                          <Popover>
                            <PopoverTrigger asChild><Button className="ml-auto size-8" size="icon" variant="ghost" aria-label="账号操作"><Ellipsis /></Button></PopoverTrigger>
                            <PopoverContent align="end" className={menuStyle}>
                              <p className="break-all p-2 text-xs">{account.email || maskToken(token)}</p>
                              <PopoverClose asChild><Button variant="ghost" disabled={busy} onClick={() => openEditDialog(account)}><Pencil />编辑状态与代理</Button></PopoverClose>
                              <PopoverClose asChild><Button variant="ghost" onClick={() => copyValue(token)}><Copy />复制 Token</Button></PopoverClose>
                              <PopoverClose asChild><Button variant="ghost" disabled={busy || refreshingTokens.has(token)} onClick={() => void handleRefreshAccounts([token])}><RefreshCw />刷新</Button></PopoverClose>
                              {account.status === "异常" && <PopoverClose asChild><Button variant="ghost" disabled={busy} onClick={() => void handleReLogin([token])}><LogIn />尝试恢复异常</Button></PopoverClose>}
                              <PopoverClose asChild><Button variant="ghost" className="text-status-danger-fg" disabled={busy} onClick={() => setDeleteRequest({scope:"single", tokens:[token]})}><Trash2 />删除</Button></PopoverClose>
                            </PopoverContent>
                          </Popover>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
              <div className="thin-scroll hidden max-h-[65dvh] overflow-auto lg:block">
                <table className="w-full text-left text-xs whitespace-nowrap tabular-nums [&_td:nth-child(n+6)]:text-right">
                <thead className="sticky top-0 z-10 border-b border-border bg-surface text-xs text-muted-foreground">
                  <tr>
                    <th className="w-10 pr-1.5 pl-4 py-3.5">
                      <Checkbox aria-label="本页全选"
                        checked={allCurrentSelected}
                        onCheckedChange={(checked) => toggleSelectAll(Boolean(checked))}
                      />
                    </th>
                    <th className="w-44 px-2 py-3.5">账号 / Token</th>
                    <th className="w-16 px-2 py-3.5">类型</th>
                    <th className="w-16 px-2 py-3.5">来源</th>
                    <th className="w-16 px-2 py-3.5">状态</th>
                    {sortColumns.map(({ key, label, width }) => {
                      const direction = sort?.key === key ? sort.direction : null;
                      const next = direction === "desc" ? "asc" : direction === "asc" ? null : "desc";
                      return (
                        <th
                          key={key}
                          className={cn(width, "text-right px-2 py-3.5")}
                          aria-sort={direction === "asc" ? "ascending" : direction === "desc" ? "descending" : undefined}
                        >
                          <button
                            type="button"
                            className={cn("inline-flex items-center gap-1 whitespace-nowrap hover:text-foreground", direction && "text-foreground")}
                            onClick={() => {
                              setSort(next ? { key, direction: next } : null);
                              setPage(1);
                            }}
                            title={next ? "点击按" + label + (next === "asc" ? "升序" : "降序") : "点击恢复默认排序"}
                          >
                            {label}
                            {direction ? (
                              <ArrowDownWideNarrow className={cn("size-3.5", direction === "asc" && "rotate-180")} />
                            ) : <ArrowUpDown className="size-3.5" />}
                          </button>
                        </th>
                      );
                    })}
                    <th className="w-14 sticky right-0 border-l border-border/60 bg-surface py-3.5 pr-4 pl-2 text-center">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {currentRows.map((account) => {

                    return (
                      <tr
                        key={account.access_token}
                        className="border-b border-border text-sm text-muted-foreground transition-colors hover:bg-surface-sunken/45"
                      >
                        <td className="pr-1.5 pl-4 py-3.5">
                      {selectionBox(account)}
                        </td>
                        <td className="px-2 py-3.5">
                          <div className="w-36 xl:w-40 space-y-0.5">
                            <div className="flex items-center gap-1">
                              <span
                                className="truncate text-xs leading-5 text-foreground"
                                title={account.email || "（无邮箱）"}
                              >
                                {account.email || "—"}
                              </span>
                              <button
                                type="button"
                                className="rounded-full p-1 text-muted-foreground transition-colors hover:bg-surface-sunken hover:text-foreground disabled:opacity-40"
                                title={account.email ? `复制邮箱 ${account.email}` : "无邮箱可复制"}
                                aria-label="复制邮箱"
                                disabled={!account.email}
                            onClick={() => account.email && copyValue(account.email)}
                              >
                                <Copy className="size-3.5" />
                              </button>
                            </div>
                            <div className="flex items-center gap-1">
                              <span
                                className="truncate font-mono text-xs leading-5 text-muted-foreground"
                                title={account.access_token}
                              >
                                {maskToken(account.access_token)}
                              </span>
                              <button
                                type="button"
                                className="rounded-full p-1 text-muted-foreground transition-colors hover:bg-surface-sunken hover:text-foreground"
                                title="复制 token"
                                aria-label="复制 token"
                            onClick={() => void copyValue(account.access_token)}
                              >
                                <Copy className="size-3.5" />
                              </button>
                            </div>
                          </div>
                        </td>
                        <td className="px-2 py-3.5">
                          <span className="rounded-full bg-surface-sunken px-2.5 py-0.5 text-xs text-muted-foreground">
                            {displayAccountType(account)}
                          </span>
                        </td>
                        <td className="px-2 py-3.5">
                          <span className="rounded-full bg-surface-sunken px-2.5 py-0.5 text-xs text-muted-foreground">
                            {displayAccountSource(account)}
                          </span>
                        </td>
                        <td className="px-2 py-3.5">
                      <AccountState account={account} />
                        </td>
                        <td className="px-2 py-3.5 text-xs leading-5 text-muted-foreground">
                          {(() => {
                            const time = createdTime(account.created_at);
                            if (time === null) return account.created_at?.slice(0, 10) || "—";
                            return new Date(time).toLocaleDateString("zh-CN", {
                              month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
                            });
                          })()}
                        </td>
                        <td className="px-2 py-3.5">
                      <strong className={account.quota <= 0 ? "text-status-danger-fg" : "text-foreground"}>{formatQuota(account)}</strong>
                        </td>
                        <td className="px-2 py-3.5 text-xs leading-5 text-muted-foreground">
                          {(() => {
                            const restore = formatRestoreAt(account.restore_at, now);
                            return (
                              <div className="space-y-0.5">
                                {restore.relative ? <div className="font-medium text-foreground">{restore.relative}</div> : null}
                                <div>{restore.absolute}</div>
                              </div>
                            );
                          })()}
                        </td>
                        <td className="px-2 py-3.5 text-xs leading-5 text-muted-foreground">
                          {(() => {
                            const expiry = formatTokenExpiry(account.access_token);
                            if (expiry.absolute === "—") {
                              return <span className="text-muted-foreground">—</span>;
                            }
                            return (
                              <div className="space-y-0.5">
                                <div className={expiry.tone}>{expiry.relative}</div>
                                <div>{expiry.absolute}</div>
                              </div>
                            );
                          })()}
                        </td>
                        <td className="px-2 py-3.5">
                          {(() => {
                            const inflight = account.image_inflight ?? 0;
                            return (
                              <span
                                className={
                                  inflight > 0
                                    ? "font-semibold text-status-warning-fg"
                                    : "text-muted-foreground"
                                }
                                title={
                                  inflight > 0
                                    ? "当前正在生成的图片数。号池空闲时此值持续 > 0，说明并发槽位泄漏、该账号已被静默排除出调度"
                                    : "当前无在途生图任务"
                                }
                              >
                                {inflight}
                              </span>
                            );
                          })()}
                        </td>
                        <td className="px-2 py-3.5 text-muted-foreground">{account.success}</td>
                        <td className="px-2 py-3.5 text-muted-foreground">{account.fail}</td>
                        <td className="px-2 py-3.5">
                          {(() => {
                            const count = account.abnormal_count ?? 0;
                            return (
                              <span
                                className={cn(
                                  "tabular-nums",
                                count > 0 ? "font-medium text-status-danger-fg"
                                      : "text-muted-foreground",
                                )}
                                title={`该邮箱累计进入异常状态 ${count} 次（换新 Token 重新导入不会清零）`}
                              >
                                {count}
                              </span>
                            );
                          })()}
                        </td>
                        <td className="sticky right-0 border-l border-border/60 bg-surface py-3.5 pr-4 pl-2 !text-center">
                          <Popover>
                            <PopoverTrigger asChild>
                              <Button
                                type="button"
                                size="icon"
                                variant="ghost"
                                className="size-8 rounded-full text-muted-foreground hover:bg-surface-sunken hover:text-foreground"
                                aria-label="账号操作"
                                title="账号操作"
                              >
                                {refreshingTokens.has(account.access_token) ? (
                                  <LoaderCircle className="size-4 animate-spin" />
                                ) : (
                                  <Ellipsis className="size-4" />
                                )}
                              </Button>
                            </PopoverTrigger>
                            <PopoverContent align="end" className="grid w-44 gap-1 p-1.5 [&_button]:h-auto [&_button]:justify-start [&_button]:py-2 [&_button]:text-left">
                              <PopoverClose asChild>
                                <Button variant="ghost" size="sm" disabled={isUpdating} onClick={() => openEditDialog(account)}>
                                  <Pencil className="size-3.5" />编辑状态与代理
                                </Button>
                              </PopoverClose>
                              <PopoverClose asChild>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  disabled={isRefreshing || refreshingTokens.has(account.access_token)}
                                  onClick={() => void handleRefreshAccounts([account.access_token])}
                                >
                                  <RefreshCw className={cn("size-3.5", (isRefreshing || refreshingTokens.has(account.access_token)) && "animate-spin")} />
                                  刷新账号
                                </Button>
                              </PopoverClose>
                              {account.status === "异常" ? (
                                <PopoverClose asChild>
                                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => void handleReLogin([account.access_token])}>
                                    <LogIn className="size-3.5" />尝试恢复异常
                                  </Button>
                                </PopoverClose>
                              ) : null}
                              <PopoverClose asChild>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="text-status-danger-fg hover:text-status-danger-fg"
                                  disabled={isDeleting}
                                  onClick={() => setDeleteRequest({ scope: "single", tokens: [account.access_token] })}
                                >
                                  <Trash2 className="size-3.5" />删除账号
                                </Button>
                              </PopoverClose>
                            </PopoverContent>
                          </Popover>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              </div>
              {!isLoading && currentRows.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-3 px-6 py-14 text-center">
                  <div className="rounded-full bg-surface-sunken p-3 text-muted-foreground">
                    <Search className="size-5" />
                  </div>
                  <div className="space-y-1">
                    <p className="text-sm font-medium text-foreground">没有匹配的账户</p>
                    <p className="text-sm text-muted-foreground">调整筛选条件或搜索关键字后重试。</p>
                  </div>
                </div>
              ) : null}

            <div className="border-t border-border px-4 py-4 sm:px-6">
              <div className="flex items-center flex-wrap justify-center gap-2 whitespace-nowrap">
                <div className="max-w-full text-sm whitespace-normal sm:mr-auto text-muted-foreground">
                显示第 {filteredAccounts.length === 0 ? 0 : startIndex + 1} -{" "}
                {Math.min(startIndex + Number(pageSize), filteredAccounts.length)} 条，共{" "}
                {filteredAccounts.length} 条
                </div>

                <span className="shrink-0 text-sm leading-none text-muted-foreground">
                  {safePage} / {pageCount} 页
                </span>
                <Select
                  value={pageSize}
                  onValueChange={(value) => {
                    setPageSize(value);
                    setPage(1);
                  }}
                >
                  <SelectTrigger className="h-9 w-[112px] shrink-0 rounded-full border-0 bg-surface-sunken/70 text-sm leading-none">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="10">10 / 页</SelectItem>
                    <SelectItem value="20">20 / 页</SelectItem>
                    <SelectItem value="50">50 / 页</SelectItem>
                    <SelectItem value="100">100 / 页</SelectItem>
                  </SelectContent>
                </Select>
                <Button
                  variant="outline"
                  size="icon"
                  className="size-8"
                  disabled={safePage <= 1}
                  onClick={() => setPage((prev) => Math.max(1, prev - 1))}
                >
                  <ChevronLeft className="size-4" />
                </Button>
                {paginationItems.map((item, index) =>
                  item === "..." ? (
                    <span key={`ellipsis-${index}`} className="px-1 text-sm text-muted-foreground">
                      ...
                    </span>
                  ) : (
                    <Button
                      key={item}
                      variant={item === safePage ? "default" : "outline"}
                      className="size-8 p-0"
                      onClick={() => setPage(item)}
                    >
                      {item}
                    </Button>
                  ),
                )}
                <Button
                  variant="outline"
                  size="icon"
                  className="size-8"
                  disabled={safePage >= pageCount}
                  onClick={() => setPage((prev) => Math.min(pageCount, prev + 1))}
                >
                  <ChevronRight className="size-4" />
                </Button>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

export default function AccountsPage() {
  const { isCheckingAuth, session } = useAuthGuard(["admin"]);

  if (isCheckingAuth || !session || session.role !== "admin") {
    return (
      <div className="flex min-h-[40vh] items-center justify-center">
        <LoaderCircle className="size-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return <AccountsPageContent />;
}
