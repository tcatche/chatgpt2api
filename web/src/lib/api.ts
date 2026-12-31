import { httpRequest, request } from "@/lib/request";

export type AccountType = string;
export type AccountStatus = "正常" | "限流" | "异常" | "禁用";
export type ImageModel = string;
export type AuthRole = "admin" | "user";
export type ImageStorageMode = "local" | "webdav" | "both";

export type ImageStorageSettings = {
  enabled: boolean;
  mode: ImageStorageMode;
  webdav_url: string;
  webdav_username: string;
  webdav_password: string;
  webdav_root_path: string;
  public_base_url: string;
};

export type Account = {
  access_token: string;
  type: AccountType;
  source_type?: string | null;
  status: AccountStatus;
  quota: number;
  email?: string | null;
  password?: string | null;
  totp_secret?: string | null;
  user_id?: string | null;
  limits_progress?: Array<{
    feature_name?: string;
    remaining?: number;
    reset_after?: string;
  }>;
  default_model_slug?: string | null;
  restore_at?: string | null;
  success: number;
  fail: number;
  /** 当前图片在途数(正在生成、尚未结束的图片数)。号池空闲时持续 > 0 表示并发槽位泄漏。 */
  image_inflight?: number;
  last_used_at?: string | null;
  last_refresh_error?: string | null;
  last_refresh_error_at?: string | null;
  last_token_refresh_error?: string | null;
  last_token_refresh_error_at?: string | null;
  invalid_count?: number;
  abnormal_count?: number;
  last_invalid_at?: string | null;
  created_at?: string | null;
  proxy?: string | null;
};

export type AccountImportPayload = {
  access_token: string;
  accessToken?: string;
  type?: string;
  export_type?: string;
  source_type?: string;
  [key: string]: unknown;
};

export type Model = {
  id: string;
  object: string;
  created: number;
  owned_by: string;
  permission: unknown[];
  root: string;
  parent: string | null;
};

type AccountListResponse = {
  items: Account[];
};

type ModelListResponse = {
  object: string;
  data: Model[];
  default_image_model?: string;
};

type AccountMutationResponse = {
  items: Account[];
  added?: number;
  skipped?: number;
  removed?: number;
  refreshed?: number;
  relogined?: number;
  errors?: Array<{ access_token: string; error: string }>;
};

export type AccountRefreshResponse = {
  items: Account[];
  refreshed: number;
  relogined?: number;
  errors: Array<{ access_token: string; error: string }>;
};

export type RefreshProgressResponse = {
  total: number;
  processed: number;
  done: boolean;
  error: string | null;
  status_counts?: Record<string, number>;
  total_quota?: number;
  result?: AccountRefreshResponse | null;
  results?: Array<{ token: string; status: string; error?: string | null }>;
};

type AccountUpdateResponse = {
  item: Account;
  items: Account[];
};

export type ProxyRuntimeEgressMode = "direct" | "single_proxy";
export type ProxyRuntimeClearanceMode = "none" | "manual" | "flaresolverr";

export type ProxyRuntimeClearanceSettings = {
  enabled: boolean;
  mode: ProxyRuntimeClearanceMode;
  cf_cookies: string;
  cf_clearance: string;
  user_agent: string;
  browser: string;
  flaresolverr_url: string;
  timeout_sec: number | string;
  refresh_interval: number | string;
  warm_up_on_start: boolean;
  has_cf_cookies?: boolean;
  has_cf_clearance?: boolean;
};

export type ProxyRuntimeSettings = {
  enabled: boolean;
  egress_mode: ProxyRuntimeEgressMode;
  proxy_url: string;
  resource_proxy_url: string;
  skip_ssl_verify: boolean;
  reset_session_status_codes: number[];
  clearance: ProxyRuntimeClearanceSettings;
};

export type ProxyRuntimeStatus = {
  enabled: boolean;
  egress_mode: ProxyRuntimeEgressMode | string;
  proxy_source: string;
  has_proxy: boolean;
  clearance_enabled: boolean;
  clearance_mode: ProxyRuntimeClearanceMode | string;
  has_clearance_bundle: boolean;
  cached_clearance_hosts: string[];
};

export type ProxyRuntimeResponse = {
  runtime: ProxyRuntimeSettings;
  status: ProxyRuntimeStatus;
};

export type ThirdPartyAppsSettings = {
  infinite_canvas: {
    enabled: boolean;
    url: string;
  };
};

export type SettingsConfig = {
  proxy: string;
  base_url?: string;
  global_system_prompt?: string;
  default_upstream_model_name?: string;
  default_thinking_effort?: "auto" | "standard" | "extended" | "max";
  sensitive_words?: string[];
  ai_review?: {
    enabled?: boolean;
    base_url?: string;
    api_key?: string;
    model?: string;
    prompt?: string;
  };
  refresh_account_interval_minute?: number | string;
  image_retention_days?: number | string;
  image_poll_timeout_secs?: number | string;
  image_account_concurrency?: number | string;
  image_max_concurrency?: number | string;
  image_webp_output?: boolean;
  default_image_model?: string;
  custom_image_models?: string[];
  image_models?: string[];
  image_models_source?: "upstream" | "fallback" | string;
  image_models_updated_at?: string;
  image_parallel_generation?: boolean;
  image_settle_enabled?: boolean;
  image_check_before_hit_enabled?: boolean;
  image_remove_conversation_after_result?: boolean;
  image_remove_conversation_always?: boolean;
  image_settle_secs?: number | string;
  auto_remove_invalid_accounts?: boolean;
  auto_remove_rate_limited_accounts?: boolean;
  auto_relogin_after_refresh?: boolean;
  log_levels?: string[];
  image_storage?: ImageStorageSettings;
  proxy_runtime?: ProxyRuntimeSettings;
  third_party_apps?: ThirdPartyAppsSettings;
  backup?: BackupSettings;
  backup_state?: BackupState;
  [key: string]: unknown;
};

export type BackupInclude = {
  config: boolean;
  cpa: boolean;
  sub2api: boolean;
  logs: boolean;
  image_tasks: boolean;
  image_conversations: boolean;
  accounts_snapshot: boolean;
  auth_keys_snapshot: boolean;
  images: boolean;
};

export type BackupSettings = {
  enabled: boolean;
  provider: "cloudflare_r2" | "webdav";
  account_id: string;
  access_key_id: string;
  secret_access_key: string;
  bucket: string;
  webdav_url: string;
  webdav_username: string;
  webdav_password: string;
  webdav_root_path: string;
  prefix: string;
  interval_minutes: number | string;
  rotation_keep: number | string;
  encrypt: boolean;
  passphrase: string;
  include: BackupInclude;
};

export type BackupState = {
  running: boolean;
  last_started_at?: string | null;
  last_finished_at?: string | null;
  last_status?: string;
  last_error?: string | null;
  last_object_key?: string | null;
};

export type BackupItem = {
  key: string;
  name: string;
  size: number;
  updated_at?: string | null;
  encrypted: boolean;
};

export type BackupDetail = {
  key: string;
  name: string;
  encrypted: boolean;
  created_at?: string | null;
  trigger?: string | null;
  app_version?: string | null;
  storage_backend?: Record<string, unknown> | null;
  files: Array<{
    name: string;
    exists: boolean;
    content_type?: string;
    size: number;
    sha256?: string;
  }>;
  snapshots: Array<{
    name: string;
    count: number;
  }>;
};

export type ImageSourceReference = {
  name?: string;
  url: string;
  thumbnail_url?: string;
};

export type ImageSource = {
  conversation_id: string;
  title: string;
  turn_id: string;
  turn_number: number;
  kind: "result" | "reference";
  image_id: string;
  prompt?: string;
  reference_images?: ImageSourceReference[];
  model?: string;
  created_at?: string;
};

export function fetchImageSources(path: string) {
  return httpRequest<{ items: ImageSource[] }>(`/api/images/sources?path=${encodeURIComponent(path)}`);
}

export type ManagedImage = {
  is_reference?: boolean;
  rel: string;
  path?: string;
  name: string;
  date: string;
  size: number;
  url: string;
  thumbnail_url?: string;
  created_at: string;
  width?: number;
  height?: number;
  tags?: string[];
  conversation_id?: string;
  conversation_title?: string;
};

export type ManagedImageConversation = {
  id: string;
  title: string;
  image_count: number;
  image_total: number;
  updated_at: string;
};

export type SystemLog = {
  id: string;
  time: string;
  type: "call" | "account" | string;
  summary?: string;
  detail?: Record<string, unknown>;
  [key: string]: unknown;
};

export type ImageResponse = {
  created: number;
  data: Array<{ b64_json?: string; url?: string; revised_prompt?: string }>;
};

export type ImageTask = {
  id: string;
  status: "queued" | "running" | "success" | "error";
  mode: "generate" | "edit";
  model?: ImageModel;
  size?: string;
  quality?: string;
  created_at: string;
  updated_at: string;
  conversation_id?: string;
  data?: Array<{ b64_json?: string; url?: string; thumbnail_url?: string; revised_prompt?: string }>;
  error?: string;
  error_code?: string;
  progress?: string;
  prioritized?: boolean;
  elapsed_secs?: number;
  duration_ms?: number;
};

type ImageTaskListResponse = {
  items: ImageTask[];
  missing_ids: string[];
};

export type LoginResponse = {
  ok: boolean;
  version: string;
  role: AuthRole;
  subject_id: string;
  name: string;
};

export type UserKey = {
  id: string;
  name: string;
  role: "user";
  enabled: boolean;
  created_at: string | null;
  last_used_at: string | null;
};

export async function login(authKey: string) {
  const normalizedAuthKey = String(authKey || "").trim();
  return httpRequest<LoginResponse>("/auth/login", {
    method: "POST",
    body: {},
    headers: {
      Authorization: `Bearer ${normalizedAuthKey}`,
    },
    redirectOnUnauthorized: false,
  });
}

export type AccountSummaryResponse = {
  available_quota: number;
  active: number;
  total: number;
};

export type ImageTaskSummaryResponse = {
  queued: number;
  running: number;
  active: number;
};

export async function fetchAccounts() {
  return httpRequest<AccountListResponse>("/api/accounts");
}

export async function fetchAccountsSummary() {
  return httpRequest<AccountSummaryResponse>("/api/accounts/summary");
}

export async function fetchImageTaskSummary() {
  return httpRequest<ImageTaskSummaryResponse>("/api/image-tasks/summary");
}

export async function fetchModels() {
  return httpRequest<ModelListResponse>("/v1/models");
}

export async function createAccounts(tokens: string[], accounts: AccountImportPayload[] = []) {
  return httpRequest<AccountMutationResponse>("/api/accounts", {
    method: "POST",
    body: { tokens, accounts },
  });
}

export type OAuthLoginStartResponse = {
  session_id: string;
  authorize_url: string;
  expires_in: string;
  redirect_uri_prefix: string;
};

export async function startOAuthLogin(emailHint?: string) {
  return httpRequest<OAuthLoginStartResponse>("/api/accounts/oauth/start", {
    method: "POST",
    body: { email_hint: emailHint ?? "" },
  });
}

export async function finishOAuthLogin(sessionId: string, callback: string) {
  return httpRequest<AccountMutationResponse>("/api/accounts/oauth/finish", {
    method: "POST",
    body: { session_id: sessionId, callback },
  });
}

export async function deleteAccounts(tokens: string[]) {
  return httpRequest<AccountMutationResponse>("/api/accounts", {
    method: "DELETE",
    body: { tokens },
  });
}

export async function refreshAccounts(accessTokens: string[]) {
  return httpRequest<{ progress_id: string }>("/api/accounts/refresh", {
    method: "POST",
    body: { access_tokens: accessTokens },
  });
}

export async function fetchRefreshProgress(progressId: string) {
  return httpRequest<RefreshProgressResponse>(`/api/accounts/refresh/progress/${progressId}`);
}

export async function reLoginAccounts(accessTokens: string[]) {
  return httpRequest<{ progress_id: string }>("/api/accounts/re-login", {
    method: "POST",
    body: { access_tokens: accessTokens },
  });
}

export async function fetchReLoginProgress(progressId: string) {
  return httpRequest<RefreshProgressResponse>(`/api/accounts/re-login/progress/${progressId}`);
}

export async function updateAccount(
  accessToken: string,
  updates: {
    type?: AccountType;
    status?: AccountStatus;
    quota?: number;
    proxy?: string;
  },
) {
  return httpRequest<AccountUpdateResponse>("/api/accounts/update", {
    method: "POST",
    body: {
      access_token: accessToken,
      ...updates,
    },
  });
}

export async function generateImage(prompt: string, model?: ImageModel, size?: string, quality = "auto") {
  return httpRequest<ImageResponse>(
    "/v1/images/generations",
    {
      method: "POST",
      body: {
        prompt,
        ...(model ? { model } : {}),
        ...(size ? { size } : {}),
        quality,
        n: 1,
        response_format: "b64_json",
      },
    },
  );
}

export async function editImage(files: File | File[], prompt: string, model?: ImageModel, size?: string, quality = "auto") {
  const formData = new FormData();
  const uploadFiles = Array.isArray(files) ? files : [files];

  uploadFiles.forEach((file) => {
    formData.append("image", file);
  });
  formData.append("prompt", prompt);
  if (model) {
    formData.append("model", model);
  }
  if (size) {
    formData.append("size", size);
  }
  formData.append("quality", quality);
  formData.append("n", "1");

  return httpRequest<ImageResponse>(
    "/v1/images/edits",
    {
      method: "POST",
      body: formData,
    },
  );
}

export async function createImageGenerationTask(clientTaskId: string, prompt: string, model?: ImageModel, size?: string, quality = "auto") {
  return httpRequest<ImageTask>("/api/image-tasks/generations", {
    method: "POST",
    body: {
      client_task_id: clientTaskId,
      prompt,
      ...(model ? { model } : {}),
      ...(size ? { size } : {}),
      quality,
    },
  });
}

export type ImageBatchTaskItem = {
  client_task_id: string;
  mode: "generate" | "edit";
  prompt: string;
  model?: string;
  size?: string;
  quality?: string;
  reference_urls?: string[];
  mask_urls?: string[];
};

export async function submitImageTaskBatch(tasks: ImageBatchTaskItem[]) {
  return httpRequest<{ tasks: ImageTask[] }>("/api/image-tasks/batch", {
    method: "POST",
    body: { tasks },
  });
}

export type ImageInputUploadResponse = {
  rel?: string;
  url: string;
  name: string;
  type: string;
};

export async function uploadImageInput(file: File) {
  const formData = new FormData();
  formData.append("file", file);
  return httpRequest<ImageInputUploadResponse>("/api/image-inputs", {
    method: "POST",
    body: formData,
  });
}

export type PromptReferenceConversation = { id: string; title: string; updated_at: string };
export type PromptReferenceItem = {
  rel: string;
  name: string;
  url: string;
  thumbnail_url: string;
  conversations: PromptReferenceConversation[];
};

export type PromptTaskExecutionRecord = {
  conversation_id: string;
  first_turn_id: string;
  last_execution_id: string;
  last_executed_at: string;
  count: number;
  prompt_revision: number;
};

export type PromptTaskDetail = {
  id: string;
  owner_id?: string;
  name: string;
  prompts: string[];
  prompt_revision: number;
  executions: Record<string, PromptTaskExecutionRecord>;
  created_at: string;
  updated_at: string;
};

export type PromptTaskSummary = Omit<PromptTaskDetail, "owner_id" | "prompts"> & {
  prompt_count: number;
  prompt_preview: string;
  executed_ref_count: number;
};

export type PromptTaskExecuteTarget = {
  rel: string;
  name?: string;
  conversation_id?: string | null;
  new_conversation_title?: string;
};

export type PromptTaskExecutePayload = {
  execution_id: string;
  prompt_revision?: number;
  targets: PromptTaskExecuteTarget[];
  model: string;
  size: string;
  ratio: string;
  tier: string;
  quality: string;
  count: number;
};

export type PromptTaskExecuteReceipt = {
  execution_id: string;
  status: string;
  reference_count: number;
  turn_count: number;
  image_count: number;
  affected_conversation_ids: string[];
  targets: Array<{ rel: string; conversation_id: string; first_turn_id: string; created: boolean }>;
};

const promptTasksPath = "/api/image-prompt-tasks";
const promptTaskPath = (id: string) => `${promptTasksPath}/${encodeURIComponent(id)}`;

export function fetchPromptTaskReferences() {
  return httpRequest<{ items: PromptReferenceItem[] }>("/api/image-prompt-references");
}

export function fetchPromptTasks() {
  return httpRequest<{ items: PromptTaskSummary[] }>(promptTasksPath);
}

export function fetchPromptTask(id: string) {
  return httpRequest<PromptTaskDetail>(promptTaskPath(id));
}

export function createPromptTask(name: string, prompts: string[]) {
  return httpRequest<PromptTaskDetail>(promptTasksPath, { method: "POST", body: { name, prompts } });
}

export function updatePromptTask(id: string, body: { name?: string; prompts?: string[] }) {
  return httpRequest<PromptTaskDetail>(promptTaskPath(id), { method: "PATCH", body });
}

export function deletePromptTask(id: string) {
  return httpRequest<{ ok: boolean }>(promptTaskPath(id), { method: "DELETE" });
}

export function executePromptTask(id: string, payload: PromptTaskExecutePayload) {
  return httpRequest<PromptTaskExecuteReceipt>(`${promptTaskPath(id)}/execute`, { method: "POST", body: payload });
}

export async function createImageEditTask(
  clientTaskId: string,
  files: File | File[],
  prompt: string,
  model?: ImageModel,
  size?: string,
  quality = "auto",
  masks?: File | File[],
) {
  const formData = new FormData();
  const uploadFiles = Array.isArray(files) ? files : [files];

  uploadFiles.forEach((file) => {
    formData.append("image", file);
  });
  const maskFiles = masks ? (Array.isArray(masks) ? masks : [masks]) : [];
  maskFiles.forEach((file) => {
    formData.append("mask", file);
  });
  formData.append("client_task_id", clientTaskId);
  formData.append("prompt", prompt);
  if (model) {
    formData.append("model", model);
  }
  if (size) {
    formData.append("size", size);
  }
  formData.append("quality", quality);

  return httpRequest<ImageTask>("/api/image-tasks/edits", {
    method: "POST",
    body: formData,
  });
}

// 任务 id 会随「批量重生成 + 重试出错」变得越来越长（单条约 55~70 字符）。
// 拼在 query 里时 100 条就接近 7KB，加上认证头会顶到网关请求行上限，表现为 Cloudflare 520，
// 所以改成 POST 用请求体传，彻底不再受 URL 长度限制。
const IMAGE_TASK_QUERY_CHUNK_SIZE = 200;

function fetchImageTasksChunk(ids: string[]) {
  return httpRequest<ImageTaskListResponse>("/api/image-tasks/query", {
    method: "POST",
    body: { ids },
  });
}

export async function fetchImageTasks(ids: string[]) {
  if (ids.length <= IMAGE_TASK_QUERY_CHUNK_SIZE) {
    return fetchImageTasksChunk(ids);
  }
  const chunks: string[][] = [];
  for (let start = 0; start < ids.length; start += IMAGE_TASK_QUERY_CHUNK_SIZE) {
    chunks.push(ids.slice(start, start + IMAGE_TASK_QUERY_CHUNK_SIZE));
  }
  const settled = await Promise.allSettled(chunks.map((chunk) => fetchImageTasksChunk(chunk)));
  const fulfilled = settled.filter(
    (result): result is PromiseFulfilledResult<ImageTaskListResponse> => result.status === "fulfilled",
  );
  if (fulfilled.length === 0) {
    const rejected = settled.find((result) => result.status === "rejected") as PromiseRejectedResult | undefined;
    throw rejected?.reason ?? new Error("任务状态查询失败");
  }
  return {
    items: fulfilled.flatMap((result) => result.value.items),
    missing_ids: fulfilled.flatMap((result) => result.value.missing_ids),
  };
}

export async function cancelImageTasks(ids: string[]) {
  if (ids.length === 0) {
    return { cancelled: 0, skipped: 0, cancelled_ids: [], missing_ids: [] };
  }
  return httpRequest<{
    cancelled: number;
    skipped: number;
    cancelled_ids: string[];
    missing_ids: string[];
  }>("/api/image-tasks/cancel", {
    method: "POST",
    body: { ids },
  });
}

export async function prioritizeImageTasks(ids: string[]) {
  if (ids.length === 0) {
    return { prioritized: 0, skipped: 0, prioritized_ids: [] };
  }
  return httpRequest<{
    prioritized: number;
    skipped: number;
    prioritized_ids: string[];
  }>("/api/image-tasks/prioritize", {
    method: "POST",
    body: { ids },
  });
}

export async function fetchSettingsConfig() {
  return httpRequest<{ config: SettingsConfig }>("/api/settings");
}

export async function updateSettingsConfig(settings: SettingsConfig) {
  return httpRequest<{ config: SettingsConfig }>("/api/settings", {
    method: "POST",
    body: settings,
  });
}

export type ImageModelCatalog = {
  models: ImageModel[];
  default_image_model: ImageModel;
  source: "upstream" | "fallback" | string;
  updated_at: string;
  refreshed?: boolean;
  error?: string;
};

export async function fetchImageModelCatalog() {
  return httpRequest<ImageModelCatalog>("/api/image-models");
}

export async function refreshImageModelCatalog() {
  return httpRequest<ImageModelCatalog>("/api/image-models/refresh", {
    method: "POST",
    body: {},
  });
}

export async function fetchThirdPartyApps() {
  return httpRequest<{ third_party_apps: ThirdPartyAppsSettings }>("/api/third-party-apps");
}

export async function testBackupConnection() {
  return httpRequest<{ result: { ok: boolean; status: number } }>("/api/backup/test", {
    method: "POST",
    body: {},
  });
}

export async function testImageStorageConnection() {
  return httpRequest<{ result: { ok: boolean; status: number; error?: string } }>("/api/image-storage/test", {
    method: "POST",
    body: {},
  });
}

export async function syncImageStorage() {
  return httpRequest<{ result: { uploaded: number; skipped: number; failed: number } }>("/api/image-storage/sync", {
    method: "POST",
    body: {},
  });
}

export async function fetchBackups() {
  return httpRequest<{ items: BackupItem[]; state: BackupState; settings: BackupSettings }>("/api/backups");
}

export async function runBackupNow() {
  return httpRequest<{ result: { key: string; size: number; encrypted: boolean } }>("/api/backups/run", {
    method: "POST",
    body: {},
  });
}

export async function deleteBackup(key: string) {
  return httpRequest<{ ok: boolean }>("/api/backups/delete", {
    method: "POST",
    body: { key },
  });
}

export async function fetchBackupDetail(key: string) {
  const params = new URLSearchParams();
  params.set("key", key);
  return httpRequest<{ item: BackupDetail }>(`/api/backups/detail?${params.toString()}`);
}

export function getBackupDownloadUrl(key: string) {
  const params = new URLSearchParams();
  params.set("key", key);
  return `/api/backups/download?${params.toString()}`;
}

export async function fetchManagedImages(filters: {
  kind?: "reference" | "generated" | "";
  start_date?: string;
  end_date?: string;
  conversation_id?: string;
  tags?: string[];
  page?: number;
  page_size?: number;
}) {
  const params = new URLSearchParams();
  if (filters.start_date) params.set("start_date", filters.start_date);
  if (filters.end_date) params.set("end_date", filters.end_date);
  if (filters.conversation_id) params.set("conversation_id", filters.conversation_id);
  if (filters.kind) params.set("kind", filters.kind);
  if (filters.tags && filters.tags.length > 0) params.set("tags", filters.tags.join(","));
  if (filters.page != null) params.set("page", String(filters.page));
  if (filters.page_size != null) params.set("page_size", String(filters.page_size));
  return httpRequest<{
    items: ManagedImage[];
    total: number;
    unfiltered_total: number;
    page: number;
    page_size: number;
    page_count: number;
    conversations: ManagedImageConversation[];
    unlinked_count: number;
    unlinked_total: number;
  }>(
    `/api/images${params.toString() ? `?${params.toString()}` : ""}`,
  );
}

export async function deleteManagedImages(body: { paths?: string[]; start_date?: string; end_date?: string; all_matching?: boolean; conversation_id?: string }) {
  return httpRequest<{ removed: number; protected?: number }>("/api/images/delete", { method: "POST", body });
}

export async function downloadImages(paths: string[]) {
  const response = await request.post("/api/images/download", { paths }, { responseType: "blob" });
  const blob = response.data as Blob;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "images.zip";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export async function downloadSingleImage(path: string) {
  const response = await request.get(`/api/images/download/${path}`, { responseType: "blob" });
  const blob = response.data as Blob;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = path.split("/").pop() || "image.png";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export type ImageTagCount = {
  tag: string;
  count: number;
};

export type ImageTagRenameResponse = {
  ok: boolean;
  old_tag: string;
  new_tag: string;
  updated_images: number;
  updated_rules: number;
};

export async function fetchImageTags() {
  return httpRequest<{ tags: string[]; items?: ImageTagCount[] }>("/api/images/tags");
}

export async function setImageTags(path: string, tags: string[]) {
  return httpRequest<{ ok: boolean; tags: string[] }>("/api/images/tags", {
    method: "POST",
    body: { path, tags },
  });
}

export async function renameImageTag(oldTag: string, newTag: string) {
  return httpRequest<ImageTagRenameResponse>("/api/images/tags/rename", {
    method: "POST",
    body: { old_tag: oldTag, new_tag: newTag },
  });
}

export async function deleteImageTag(tag: string) {
  return httpRequest<{ ok: boolean; removed_from: number }>("/api/images/tags/delete", {
    method: "POST",
    body: { tag },
  });
}

export type ImageTagRule = {
  id: string;
  tag: string;
  pattern: string;
  enabled: boolean;
};

export type ImageTagRulePreviewSample = {
  conversation_id: string;
  conversation_title: string;
  prompt_preview: string;
  image_count: number;
};

export type ImageTagRulePreviewResponse = {
  matched_images: number;
  new_images: number;
  matched_turns: number;
  matched_conversations: number;
  samples: ImageTagRulePreviewSample[];
};

export type ImageTagRuleApplyResponse = {
  ok: boolean;
  tag: string;
  matched_images: number;
  tagged_images: number;
  matched_turns: number;
  matched_conversations: number;
};

export async function fetchImageTagRules() {
  return httpRequest<{ rules: ImageTagRule[] }>("/api/images/tag-rules");
}

export async function saveImageTagRules(rules: Array<Pick<ImageTagRule, "tag" | "pattern" | "enabled"> & { id?: string }>) {
  return httpRequest<{ ok: boolean; rules: ImageTagRule[] }>("/api/images/tag-rules", {
    method: "PUT",
    body: { rules },
  });
}

export async function previewImageTagRule(payload: { pattern: string; tag?: string; conversation_id?: string }) {
  return httpRequest<ImageTagRulePreviewResponse>("/api/images/tag-rules/preview", {
    method: "POST",
    body: payload,
  });
}

export async function applyImageTagRule(payload: { pattern: string; tag: string; conversation_id?: string }) {
  return httpRequest<ImageTagRuleApplyResponse>("/api/images/tag-rules/apply", {
    method: "POST",
    body: payload,
  });
}

export async function lookupImageTags(urls: string[]) {
  return httpRequest<{ items: Array<{ url: string; rel: string; tags: string[] }> }>("/api/images/tags/lookup", {
    method: "POST",
    body: { urls },
  });
}

export async function setImageFavorite(url: string, favorite: boolean) {
  return httpRequest<{ ok: boolean; rel: string; favorite: boolean; tags: string[] }>("/api/images/favorite", {
    method: "POST",
    body: { url, favorite },
  });
}

export type ImageStorageStats = {
  disk_total_mb: number; disk_used_mb: number; disk_free_mb: number;
  image_count: number; image_size_mb: number; image_size_bytes: number;
};

export async function fetchImageStorage() {
  return httpRequest<ImageStorageStats>("/api/images/storage");
}

export async function compressAllImages() {
  return httpRequest<{ compressed: number; saved_bytes: number; saved_mb: number }>("/api/images/storage/compress", { method: "POST" });
}

export async function deleteToTarget(targetFreeMb: number) {
  return httpRequest<{ removed: number; freed_mb: number; done: boolean }>(
    `/api/images/storage/cleanup-to-target?target_free_mb=${targetFreeMb}&dry_run=false`,
    { method: "POST" },
  );
}

export async function fetchSystemLogs(filters: { type?: string; start_date?: string; end_date?: string }) {
  const params = new URLSearchParams();
  if (filters.type) params.set("type", filters.type);
  if (filters.start_date) params.set("start_date", filters.start_date);
  if (filters.end_date) params.set("end_date", filters.end_date);
  return httpRequest<{ items: SystemLog[] }>(`/api/logs${params.toString() ? `?${params.toString()}` : ""}`);
}

export async function deleteSystemLogs(ids: string[]) {
  return httpRequest<{ removed: number }>("/api/logs/delete", {
    method: "POST",
    body: { ids },
  });
}

export async function fetchUserKeys() {
  return httpRequest<{ items: UserKey[] }>("/api/auth/users");
}

export async function createUserKey(name: string) {
  return httpRequest<{ item: UserKey; key: string; items: UserKey[] }>("/api/auth/users", {
    method: "POST",
    body: { name },
  });
}

export async function updateUserKey(keyId: string, updates: { enabled?: boolean; name?: string; key?: string }) {
  return httpRequest<{ item: UserKey; items: UserKey[] }>(`/api/auth/users/${keyId}`, {
    method: "POST",
    body: updates,
  });
}

export async function deleteUserKey(keyId: string) {
  return httpRequest<{ items: UserKey[] }>(`/api/auth/users/${keyId}`, {
    method: "DELETE",
  });
}

// ── CPA (CLIProxyAPI) ──────────────────────────────────────────────

export type CPAPool = {
  id: string;
  name: string;
  base_url: string;
  import_job?: CPAImportJob | null;
};

export type CPARemoteFile = {
  name: string;
  email: string;
};

export type CPAImportJob = {
  job_id: string;
  status: "pending" | "running" | "completed" | "failed";
  created_at: string;
  updated_at: string;
  total: number;
  completed: number;
  added: number;
  skipped: number;
  refreshed: number;
  failed: number;
  errors: Array<{ name: string; error: string }>;
};

export async function fetchCPAPools() {
  return httpRequest<{ pools: CPAPool[] }>("/api/cpa/pools");
}

export async function createCPAPool(pool: { name: string; base_url: string; secret_key: string }) {
  return httpRequest<{ pool: CPAPool; pools: CPAPool[] }>("/api/cpa/pools", {
    method: "POST",
    body: pool,
  });
}

export async function updateCPAPool(
  poolId: string,
  updates: { name?: string; base_url?: string; secret_key?: string },
) {
  return httpRequest<{ pool: CPAPool; pools: CPAPool[] }>(`/api/cpa/pools/${poolId}`, {
    method: "POST",
    body: updates,
  });
}

export async function deleteCPAPool(poolId: string) {
  return httpRequest<{ pools: CPAPool[] }>(`/api/cpa/pools/${poolId}`, {
    method: "DELETE",
  });
}

export async function fetchCPAPoolFiles(poolId: string) {
  return httpRequest<{ pool_id: string; files: CPARemoteFile[] }>(`/api/cpa/pools/${poolId}/files`);
}

export async function startCPAImport(poolId: string, names: string[]) {
  return httpRequest<{ import_job: CPAImportJob | null }>(`/api/cpa/pools/${poolId}/import`, {
    method: "POST",
    body: { names },
  });
}

export async function fetchCPAPoolImportJob(poolId: string) {
  return httpRequest<{ import_job: CPAImportJob | null }>(`/api/cpa/pools/${poolId}/import`);
}

// ── Sub2API ────────────────────────────────────────────────────────

export type Sub2APIServer = {
  id: string;
  name: string;
  base_url: string;
  email: string;
  has_api_key: boolean;
  group_id: string;
  import_job?: CPAImportJob | null;
};

export type Sub2APIRemoteAccount = {
  id: string;
  name: string;
  email: string;
  plan_type: string;
  status: string;
  expires_at: string;
  has_refresh_token: boolean;
};

export type Sub2APIRemoteGroup = {
  id: string;
  name: string;
  description: string;
  platform: string;
  status: string;
  account_count: number;
  active_account_count: number;
};

export async function fetchSub2APIServers() {
  return httpRequest<{ servers: Sub2APIServer[] }>("/api/sub2api/servers");
}

export async function createSub2APIServer(server: {
  name: string;
  base_url: string;
  email: string;
  password: string;
  api_key: string;
  group_id: string;
}) {
  return httpRequest<{ server: Sub2APIServer; servers: Sub2APIServer[] }>("/api/sub2api/servers", {
    method: "POST",
    body: server,
  });
}

export async function updateSub2APIServer(
  serverId: string,
  updates: {
    name?: string;
    base_url?: string;
    email?: string;
    password?: string;
    api_key?: string;
    group_id?: string;
  },
) {
  return httpRequest<{ server: Sub2APIServer; servers: Sub2APIServer[] }>(`/api/sub2api/servers/${serverId}`, {
    method: "POST",
    body: updates,
  });
}

export async function fetchSub2APIServerGroups(serverId: string) {
  return httpRequest<{ server_id: string; groups: Sub2APIRemoteGroup[] }>(
    `/api/sub2api/servers/${serverId}/groups`,
  );
}

export async function deleteSub2APIServer(serverId: string) {
  return httpRequest<{ servers: Sub2APIServer[] }>(`/api/sub2api/servers/${serverId}`, {
    method: "DELETE",
  });
}

export async function fetchSub2APIServerAccounts(serverId: string) {
  return httpRequest<{ server_id: string; accounts: Sub2APIRemoteAccount[] }>(
    `/api/sub2api/servers/${serverId}/accounts`,
  );
}

export async function startSub2APIImport(serverId: string, accountIds: string[]) {
  return httpRequest<{ import_job: CPAImportJob | null }>(`/api/sub2api/servers/${serverId}/import`, {
    method: "POST",
    body: { account_ids: accountIds },
  });
}

export async function fetchSub2APIImportJob(serverId: string) {
  return httpRequest<{ import_job: CPAImportJob | null }>(`/api/sub2api/servers/${serverId}/import`);
}

// ── Upstream proxy ────────────────────────────────────────────────

export type ProxySettings = {
  enabled: boolean;
  url: string;
};

export type ProxyTestResult = {
  ok: boolean;
  status: number;
  latency_ms: number;
  error: string | null;
  proxy_source?: string;
  has_proxy?: boolean;
};

export type ClearanceTestResult = {
  ok: boolean;
  status: string;
  latency_ms: number;
  has_cookies: boolean;
  user_agent: string;
  error: string | null;
  runtime: ProxyRuntimeStatus;
};

export async function fetchProxy() {
  return httpRequest<{ proxy: ProxySettings }>("/api/proxy");
}

export async function updateProxy(updates: { enabled?: boolean; url?: string }) {
  return httpRequest<{ proxy: ProxySettings }>("/api/proxy", {
    method: "POST",
    body: updates,
  });
}

export async function testProxy(url?: string) {
  return httpRequest<{ result: ProxyTestResult }>("/api/proxy/test", {
    method: "POST",
    body: { url: url ?? "" },
  });
}

export async function fetchProxyRuntime() {
  return httpRequest<ProxyRuntimeResponse>("/api/proxy/runtime");
}

export async function updateProxyRuntime(runtime: ProxyRuntimeSettings) {
  return httpRequest<ProxyRuntimeResponse>("/api/proxy/runtime", {
    method: "POST",
    body: runtime,
  });
}

export async function testProxyClearance(targetUrl?: string) {
  return httpRequest<{ result: ClearanceTestResult }>("/api/proxy/clearance/test", {
    method: "POST",
    body: { target_url: targetUrl ?? "https://chatgpt.com" },
  });
}
