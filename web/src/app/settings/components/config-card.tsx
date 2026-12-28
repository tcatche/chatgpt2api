"use client";

import { Cloud, LoaderCircle, PlugZap, RefreshCw, Save } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import type { ImageStorageMode } from "@/lib/api";
import { refreshImageModelCatalog, testProxy, type ProxyTestResult } from "@/lib/api";

import { useSettingsStore } from "../store";

export function ConfigCard() {
  const [isTestingProxy, setIsTestingProxy] = useState(false);
  const [proxyTestResult, setProxyTestResult] = useState<ProxyTestResult | null>(null);
  const [isRefreshingImageModels, setIsRefreshingImageModels] = useState(false);
  const logLevelOptions = ["debug", "info", "warning", "error"];
  const fallbackImageModels = ["gpt-image-2.5-sunburst", "gpt-image-2.5-flare", "gpt-image-2"];
  const config = useSettingsStore((state) => state.config);
  const isLoadingConfig = useSettingsStore((state) => state.isLoadingConfig);
  const isSavingConfig = useSettingsStore((state) => state.isSavingConfig);
  const setRefreshAccountIntervalMinute = useSettingsStore((state) => state.setRefreshAccountIntervalMinute);
  const setImageRetentionDays = useSettingsStore((state) => state.setImageRetentionDays);
  const setImagePollTimeoutSecs = useSettingsStore((state) => state.setImagePollTimeoutSecs);
  const setImageAccountConcurrency = useSettingsStore((state) => state.setImageAccountConcurrency);
  const setImageMaxConcurrency = useSettingsStore((state) => state.setImageMaxConcurrency);
  const setImageWebpOutput = useSettingsStore((state) => state.setImageWebpOutput);
  const setDefaultImageModel = useSettingsStore((state) => state.setDefaultImageModel);
  const setImageSettleEnabled = useSettingsStore((state) => state.setImageSettleEnabled);
  const setImageRemoveConversationAfterResult = useSettingsStore((state) => state.setImageRemoveConversationAfterResult);
  const setImageRemoveConversationAlways = useSettingsStore((state) => state.setImageRemoveConversationAlways);
  const setImageSettleSecs = useSettingsStore((state) => state.setImageSettleSecs);
  const setAutoRemoveInvalidAccounts = useSettingsStore((state) => state.setAutoRemoveInvalidAccounts);
  const setAutoRemoveRateLimitedAccounts = useSettingsStore((state) => state.setAutoRemoveRateLimitedAccounts);
  const setAutoReloginAfterRefresh = useSettingsStore((state) => state.setAutoReloginAfterRefresh);
  const setLogLevel = useSettingsStore((state) => state.setLogLevel);
  const setProxy = useSettingsStore((state) => state.setProxy);
  const setBaseUrl = useSettingsStore((state) => state.setBaseUrl);
  const setGlobalSystemPrompt = useSettingsStore((state) => state.setGlobalSystemPrompt);
  const setDefaultUpstreamModelName = useSettingsStore((state) => state.setDefaultUpstreamModelName);
  const setDefaultThinkingEffort = useSettingsStore((state) => state.setDefaultThinkingEffort);
  const setSensitiveWordsText = useSettingsStore((state) => state.setSensitiveWordsText);
  const setAIReviewField = useSettingsStore((state) => state.setAIReviewField);
  const setImageStorageField = useSettingsStore((state) => state.setImageStorageField);
  const testImageStorage = useSettingsStore((state) => state.testImageStorage);
  const syncImagesToWebDAV = useSettingsStore((state) => state.syncImagesToWebDAV);
  const isTestingImageStorage = useSettingsStore((state) => state.isTestingImageStorage);
  const isSyncingImageStorage = useSettingsStore((state) => state.isSyncingImageStorage);
  const saveConfig = useSettingsStore((state) => state.saveConfig);
  const loadConfig = useSettingsStore((state) => state.loadConfig);

  const availableImageModels = config?.image_models || fallbackImageModels;

  const handleSaveImageModels = async () => {
    await saveConfig();
  };

  const handleRefreshImageModels = async () => {
    setIsRefreshingImageModels(true);
    try {
      const result = await refreshImageModelCatalog();
      await loadConfig();
      if (result.refreshed) {
        toast.success(`已从上游更新 ${result.models.length} 个生图模型`);
      } else {
        toast.warning(`拉取失败，继续使用已缓存列表：${result.error || "未知错误"}`);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "拉取生图模型失败");
    } finally {
      setIsRefreshingImageModels(false);
    }
  };

  const handleTestProxy = async () => {
    const candidate = String(config?.proxy || "").trim();
    if (!candidate) {
      toast.error("请先填写代理地址");
      return;
    }
    setIsTestingProxy(true);
    setProxyTestResult(null);
    try {
      const data = await testProxy(candidate);
      setProxyTestResult(data.result);
      if (data.result.ok) {
        toast.success(`代理可用（${data.result.latency_ms} ms，HTTP ${data.result.status}）`);
      } else {
        toast.error(`代理不可用：${data.result.error ?? "未知错误"}`);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "测试代理失败");
    } finally {
      setIsTestingProxy(false);
    }
  };

  if (isLoadingConfig) {
    return (
      <Card className="bento-card min-w-0 p-6 [overflow-wrap:anywhere]">
        <CardContent className="flex items-center justify-center p-4">
          <LoaderCircle className="size-5 animate-spin text-subtle-foreground" />
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="bento-card min-w-0 p-6 [overflow-wrap:anywhere]">
      <CardContent className="space-y-6 p-0">
        <h2 className="text-lg font-semibold tracking-tight">基础配置</h2>
        <div className="text-sm leading-6 text-muted-foreground">
          管理员登录密钥继续从部署配置读取，不再在此页面展示；如需分发给其他人，请在下方创建普通用户密钥。
        </div>
        <div className="grid gap-5 lg:grid-cols-2">
          <div className="space-y-2">
            <label className="text-sm text-foreground">账号刷新间隔</label>
            <Input
              value={String(config?.refresh_account_interval_minute || "")}
              onChange={(event) => setRefreshAccountIntervalMinute(event.target.value)}
              placeholder="分钟"
            />
            <p className="text-xs text-muted-foreground">单位分钟，控制账号自动刷新频率。</p>
          </div>
          <div className="space-y-2">
            <label className="text-sm text-foreground">全局代理</label>
            <Input
              value={String(config?.proxy || "")}
              onChange={(event) => {
                setProxy(event.target.value);
                setProxyTestResult(null);
              }}
              placeholder="http://127.0.0.1:7890"
              className="font-mono"
            />
            <p className="text-xs leading-5 text-muted-foreground">
              留空表示不使用代理。支持协议://账号:密码@主机:端口，也可直接粘贴代理商的 主机:端口:账号:密码；示例 http://user:pass@127.0.0.1:7890、127.0.0.1:7890:user:pass。账号密码含 @/: 等特殊字符时需 URL 编码。
            </p>
            {proxyTestResult ? (
              <div
                className={`rounded-xl px-3 py-2 text-xs leading-6 ${
                  proxyTestResult.ok
                    ? "bg-status-success-fg/10 text-status-success-fg"
                    : "bg-status-danger-fg/10 text-status-danger-fg"
                }`}
              >
                {proxyTestResult.ok
                  ? `代理可用：HTTP ${proxyTestResult.status}，用时 ${proxyTestResult.latency_ms} ms`
                  : `代理不可用：${proxyTestResult.error ?? "未知错误"}（用时 ${proxyTestResult.latency_ms} ms）`}
              </div>
            ) : null}
            <div className="flex justify-end">
              <Button
                type="button"
                variant="outline"
                onClick={() => void handleTestProxy()}
                disabled={isTestingProxy}
              >
                {isTestingProxy ? <LoaderCircle className="size-4 animate-spin" /> : <PlugZap className="size-4" />}
                测试代理
              </Button>
            </div>
          </div>
          <div className="space-y-2">
            <label className="text-sm text-foreground">图片访问地址</label>
            <Input
              value={String(config?.base_url || "")}
              onChange={(event) => setBaseUrl(event.target.value)}
              placeholder="https://example.com"
              className="font-mono"
            />
            <p className="text-xs text-muted-foreground">用于生成图片结果的访问前缀地址。</p>
          </div>
          <div className="space-y-2">
            <label className="text-sm text-foreground">默认请求上游模型名称</label>
            <Input
              value={String(config?.default_upstream_model_name || "")}
              onChange={(event) => setDefaultUpstreamModelName(event.target.value)}
              placeholder="gpt-5-5"
              className="font-mono"
            />
            <p className="text-xs text-muted-foreground">gpt-image-2 发起图片请求时使用的上游模型名称，默认 gpt-5-5。</p>
          </div>
          <div className="space-y-2">
            <label className="text-sm text-foreground">默认思考强度</label>
            <Select
              value={String(config?.default_thinking_effort || "auto")}
              onValueChange={(value) => setDefaultThinkingEffort(value as "auto" | "standard" | "extended" | "max")}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="auto">Auto（不传递）</SelectItem>
                <SelectItem value="standard">Standard</SelectItem>
                <SelectItem value="extended">Extended</SelectItem>
                <SelectItem value="max">Max</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">模型名称以 -standard、-extended 或 -max 结尾时，模型后缀优先。</p>
          </div>
          <div className="space-y-2">
            <label className="text-sm text-foreground">图片自动清理</label>
            <Input
              value={String(config?.image_retention_days || "")}
              onChange={(event) => setImageRetentionDays(event.target.value)}
              placeholder="30"
            />
            <p className="text-xs text-muted-foreground">自动删除多少天前的本地图片。</p>
          </div>
          <div className="space-y-2">
            <label className="text-sm text-foreground">图片轮询超时</label>
            <Input
              value={String(config?.image_poll_timeout_secs || "")}
              onChange={(event) => setImagePollTimeoutSecs(event.target.value)}
              placeholder="120"
            />
            <p className="text-xs text-muted-foreground">单位秒，等待上游图片结果的最长时间。</p>
          </div>
          <div className="space-y-2">
            <label className="text-sm text-foreground">单账号图片并发</label>
            <Input
              value={String(config?.image_account_concurrency || "")}
              onChange={(event) => setImageAccountConcurrency(event.target.value)}
              placeholder="1"
            />
            <p className="text-xs text-muted-foreground">限制每个账号同时处理的图片请求数量，默认 3。</p>
          </div>
          <div className="space-y-2">
            <label className="text-sm text-foreground">全局图片并发</label>
            <Input
              value={String(config?.image_max_concurrency || "")}
              onChange={(event) => setImageMaxConcurrency(event.target.value)}
              placeholder="3"
            />
            <p className="text-xs text-muted-foreground">全部账号合计同时执行的生图任务上限，默认 3；设为 1 即串行，超出后按提交顺序排队。</p>
          </div>
          <div className="space-y-2">
            <div className="flex items-center gap-3 border-t border-border pt-3">
              <Checkbox
                checked={Boolean(config?.image_webp_output !== false)}
                onCheckedChange={(checked) => setImageWebpOutput(Boolean(checked))}
              />
              <span className="text-sm text-foreground">生成图转 WebP 存储</span>
            </div>
            <p className="text-xs leading-5 text-muted-foreground">开启后生图结果按 WebP（质量 90）存储，体积约为 PNG 的 1/6~1/10，手机加载更快；关闭则保留上游原 PNG。仅影响新生成的图片。</p>
          </div>
          <div className="space-y-4 border-t border-border pt-6 lg:col-span-2">
            <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
              <div>
                <label className="text-sm font-medium text-foreground">生图模型</label>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">从 ChatGPT 官方上游拉取模型；失败时继续使用最近成功列表或内置回退列表。</p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className="h-9 px-3"
                  onClick={() => void handleRefreshImageModels()}
                  disabled={isRefreshingImageModels}
                >
                  <RefreshCw className={`size-4 ${isRefreshingImageModels ? "animate-spin" : ""}`} />
                  拉取最新列表
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="h-9 px-3"
                  onClick={() => void handleSaveImageModels()}
                  disabled={isSavingConfig}
                >
                  {isSavingConfig ? <LoaderCircle className="size-4 animate-spin" /> : <Save className="size-4" />}
                  保存全局模型
                </Button>
              </div>
            </div>
            <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_auto]">
              <div className="space-y-2">
                <label className="text-sm text-foreground">当前使用模型</label>
                <Select
                  value={String(config?.default_image_model || "gpt-image-2")}
                  onValueChange={setDefaultImageModel}
                >
                  <SelectTrigger>
                    <SelectValue placeholder="选择默认模型" />
                  </SelectTrigger>
                  <SelectContent>
                    {availableImageModels.map((model) => (
                      <SelectItem key={model} value={model}>{model}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs leading-5 text-muted-foreground">网页生图与省略 model 的图片 API 请求默认使用此模型。</p>
              </div>
              <div className="space-y-1 text-xs leading-5 text-muted-foreground md:text-right">
                <p>来源：{config?.image_models_source === "upstream" ? "官方上游" : "历史回退列表"}</p>
                <p>{config?.image_models_updated_at ? `更新时间：${new Date(config.image_models_updated_at).toLocaleString("zh-CN")}` : "尚未成功拉取"}</p>
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              {availableImageModels.map((model) => (
                <span key={model} className="rounded-full bg-surface-sunken px-3 py-1 text-xs font-medium text-foreground">
                  {model}
                </span>
              ))}
            </div>
          </div>
          <div className="space-y-2">
            <label className="flex items-center gap-3 border-t border-border pt-3 text-sm text-foreground">
              <Checkbox
                checked={Boolean(config?.auto_remove_invalid_accounts)}
                onCheckedChange={(checked) => setAutoRemoveInvalidAccounts(Boolean(checked))}
              />
              自动移除异常账号
            </label>
            <p className="text-xs text-muted-foreground">刷新时检测并移除</p>
          </div>
          <div className="space-y-2">
            <div className="flex items-center gap-3 border-t border-border pt-3">
              <Checkbox
                checked={Boolean(config?.image_settle_enabled !== false)}
                onCheckedChange={(checked) => setImageSettleEnabled(Boolean(checked))}
              />
              <span className="text-sm text-foreground">图片二次确认机制</span>
            </div>
            <p className="text-xs text-muted-foreground">打开后能稍微提升获取图片的成功率。</p>
          </div>
          <div className="space-y-2">
            <div className="flex items-center gap-3 border-t border-border pt-3">
              <Checkbox
                checked={Boolean(config?.image_remove_conversation_after_result)}
                onCheckedChange={(checked) => setImageRemoveConversationAfterResult(Boolean(checked))}
              />
              <span className="text-sm text-foreground">出图后移除本地对话</span>
            </div>
            <p className="text-xs text-muted-foreground">成功拿到图片后，异步隐藏 ChatGPT 侧对应的本地对话记录。</p>
          </div>
          <div className="space-y-2">
            <div className="flex items-center gap-3 border-t border-border pt-3">
              <Checkbox
                checked={Boolean(config?.image_remove_conversation_always)}
                onCheckedChange={(checked) => setImageRemoveConversationAlways(Boolean(checked))}
              />
              <span className="text-sm text-foreground">没出图也移除本地对话</span>
            </div>
            <p className="text-xs text-muted-foreground">失败、超时或只返回文本时也一并隐藏对话记录（打开后包含出图成功的情况）。</p>
          </div>
          <div className="space-y-2">
            <label className="text-sm text-foreground">图片二次确认等待时间</label>
            <Input
              value={String(config?.image_settle_secs || "2.0")}
              onChange={(event) => setImageSettleSecs(event.target.value)}
              placeholder="2.0"
              disabled={!config?.image_settle_enabled}
            />
            <p className="text-xs text-muted-foreground">单位秒，找到图片后等待多久再次确认。需配合图片二次确认机制使用。</p>
          </div>
          <div className="flex gap-4 lg:col-span-2">
            <div className="flex-1 space-y-2">
              <label className="flex items-center gap-3 border-t border-border pt-3 text-sm text-foreground">
                <Checkbox
                  checked={Boolean(config?.auto_relogin_after_refresh)}
                  onCheckedChange={(checked) => setAutoReloginAfterRefresh(Boolean(checked))}
                />
                刷新后自动尝试移除异常状态
              </label>
              <p className="text-xs text-muted-foreground">开启后刷新时自动尝试密码登录恢复账号。</p>
            </div>
            <div className="flex-1" aria-hidden="true" />
          </div>
          <label className="flex items-center gap-3 border-t border-border pt-3 text-sm text-foreground">
            <Checkbox
              checked={Boolean(config?.auto_remove_rate_limited_accounts)}
              onCheckedChange={(checked) => setAutoRemoveRateLimitedAccounts(Boolean(checked))}
            />
            自动移除限流账号
          </label>
          <div className="space-y-3 border-t border-border pt-6">
            <div>
              <label className="text-sm text-foreground">控制台日志级别</label>
              <p className="mt-1 text-xs text-muted-foreground">不选择时使用默认 info / warning / error。</p>
            </div>
            <div className="grid grid-cols-2 gap-2">
              {logLevelOptions.map((level) => (
                <label key={level} className="flex items-center gap-2 text-sm capitalize text-foreground">
                  <Checkbox
                    checked={Boolean(config?.log_levels?.includes(level))}
                    onCheckedChange={(checked) => setLogLevel(level, Boolean(checked))}
                  />
                  {level}
                </label>
              ))}
            </div>
          </div>
          <div className="space-y-2 lg:col-span-2">
            <label className="text-sm text-foreground">全局附加指令</label>
            <Textarea
              value={String(config?.global_system_prompt || "")}
              onChange={(event) => setGlobalSystemPrompt(event.target.value)}
              placeholder="例如：先判断用户提示词是否合规；遇到违法、色情、暴力、仇恨等请求时拒绝回答。"
              className="min-h-28 font-mono"
            />
            <p className="text-xs text-muted-foreground">每次请求都会作为 system 消息注入，可用于审核用户提示词、避免违规内容、统一约束模型行为或固定角色设定。</p>
          </div>
          <div className="space-y-2 lg:col-span-2">
            <label className="text-sm text-foreground">敏感词</label>
            <Textarea
              value={(config?.sensitive_words || []).join("\n")}
              onChange={(event) => setSensitiveWordsText(event.target.value)}
              placeholder="一行一个，命中即拒绝"
              className="min-h-28 font-mono"
            />
            <p className="text-xs text-muted-foreground">只要用户请求包含任意敏感词，就直接返回拒绝。</p>
          </div>
          <div className="space-y-4 border-t border-border pt-6 lg:col-span-2">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <label className="flex items-center gap-3 text-sm text-foreground">
                <Checkbox
                  checked={Boolean(config?.image_storage?.enabled)}
                  onCheckedChange={(checked) => setImageStorageField("enabled", Boolean(checked))}
                />
                启用 WebDAV 图片存储
              </label>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void testImageStorage()}
                  disabled={isTestingImageStorage || !config?.image_storage?.enabled}
                >
                  {isTestingImageStorage ? <LoaderCircle className="size-4 animate-spin" /> : <Cloud className="size-4" />}
                  测试 WebDAV
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void syncImagesToWebDAV()}
                  disabled={isSyncingImageStorage || !config?.image_storage?.enabled || config?.image_storage?.mode === "local"}
                >
                  {isSyncingImageStorage ? <LoaderCircle className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
                  全量同步
                </Button>
              </div>
            </div>
            <p className="text-xs leading-6 text-muted-foreground">
              生成时只处理本次新图片；全量同步用于把已有本地图片补传到 WebDAV。
            </p>
            <div className="rounded-2xl bg-surface-sunken/60 px-3 py-2 text-xs text-muted-foreground">
              当前待保存模式：
              <span className="ml-1 font-medium text-foreground">
                {config?.image_storage?.enabled
                  ? config.image_storage.mode === "both"
                    ? "本机 + WebDAV"
                    : config.image_storage.mode === "webdav"
                      ? "仅 WebDAV"
                      : "仅本机"
                  : "仅本机"}
              </span>
              <span className="ml-2 text-subtle-foreground">修改后需要点保存，或通过测试/同步按钮自动保存。</span>
            </div>
            <div className="grid gap-5 lg:grid-cols-3">
              <div className="space-y-2">
                <label className="text-sm text-foreground">保存模式</label>
                <Select
                  value={String(config?.image_storage?.mode || "local")}
                  onValueChange={(value) => setImageStorageField("mode", value as ImageStorageMode)}
                  disabled={!config?.image_storage?.enabled}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="local">仅本机</SelectItem>
                    <SelectItem value="webdav">仅 WebDAV</SelectItem>
                    <SelectItem value="both">本机 + WebDAV</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2 lg:col-span-2">
                <label className="text-sm text-foreground">WebDAV URL</label>
                <Input
                  value={String(config?.image_storage?.webdav_url || "")}
                  onChange={(event) => setImageStorageField("webdav_url", event.target.value)}
                  placeholder="https://example.com/dav"
                  className="font-mono"
                  disabled={!config?.image_storage?.enabled}
                />
              </div>
              <div className="space-y-2">
                <label className="text-sm text-foreground">用户名</label>
                <Input
                  value={String(config?.image_storage?.webdav_username || "")}
                  onChange={(event) => setImageStorageField("webdav_username", event.target.value)}
                  disabled={!config?.image_storage?.enabled}
                />
              </div>
              <div className="space-y-2">
                <label className="text-sm text-foreground">密码</label>
                <Input
                  type="password"
                  value={String(config?.image_storage?.webdav_password || "")}
                  onChange={(event) => setImageStorageField("webdav_password", event.target.value)}
                  className="font-mono"
                  disabled={!config?.image_storage?.enabled}
                />
              </div>
              <div className="space-y-2">
                <label className="text-sm text-foreground">远端目录</label>
                <Input
                  value={String(config?.image_storage?.webdav_root_path || "")}
                  onChange={(event) => setImageStorageField("webdav_root_path", event.target.value)}
                  placeholder="chatgpt2api/images"
                  disabled={!config?.image_storage?.enabled}
                />
              </div>
              <div className="space-y-2 lg:col-span-3">
                <label className="text-sm text-foreground">公开访问前缀</label>
                <Input
                  value={String(config?.image_storage?.public_base_url || "")}
                  onChange={(event) => setImageStorageField("public_base_url", event.target.value)}
                  placeholder="https://cdn.example.com/chatgpt2api/images"
                  className="font-mono"
                  disabled={!config?.image_storage?.enabled}
                />
                <p className="text-xs text-muted-foreground">留空时返回本应用 /images/... 代理地址；填入后直接返回公开图片地址。</p>
              </div>
            </div>
          </div>
          <div className="space-y-4 border-t border-border pt-6 lg:col-span-2">
            <label className="flex items-center gap-3 text-sm text-foreground">
              <Checkbox
                checked={Boolean(config?.ai_review?.enabled)}
                onCheckedChange={(checked) => setAIReviewField("enabled", Boolean(checked))}
              />
              启用 AI 审核
            </label>
            <p className="text-xs leading-6 text-muted-foreground">
              开启后会在请求进入生图账号前先调用审核模型，审核不通过会直接拒绝，减少违规提示词触达账号造成风控或封号的风险。
            </p>
            <div className="grid gap-5 lg:grid-cols-3">
              <div className="space-y-2">
                <label className="text-sm text-foreground">Base URL</label>
                <Input value={String(config?.ai_review?.base_url || "")} onChange={(event) => setAIReviewField("base_url", event.target.value)} placeholder="https://api.openai.com" className="font-mono" />
              </div>
              <div className="space-y-2">
                <label className="text-sm text-foreground">API Key</label>
                <Input value={String(config?.ai_review?.api_key || "")} onChange={(event) => setAIReviewField("api_key", event.target.value)} placeholder="sk-..." className="font-mono" />
              </div>
              <div className="space-y-2">
                <label className="text-sm text-foreground">Model</label>
                <Input value={String(config?.ai_review?.model || "")} onChange={(event) => setAIReviewField("model", event.target.value)} placeholder="gpt-5.4-mini" className="font-mono" />
              </div>
            </div>
            <div className="space-y-2">
              <label className="text-sm text-foreground">审核提示词</label>
              <Textarea value={String(config?.ai_review?.prompt || "")} onChange={(event) => setAIReviewField("prompt", event.target.value)} placeholder="判断用户请求是否允许。只回答 ALLOW 或 REJECT。" className="min-h-24" />
            </div>
          </div>
        </div>

        <div className="flex justify-end">
          <Button
            className="h-10 px-5"
            onClick={() => void saveConfig()}
            disabled={isSavingConfig}
          >
            {isSavingConfig ? <LoaderCircle className="size-4 animate-spin" /> : <Save className="size-4" />}
            保存
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
