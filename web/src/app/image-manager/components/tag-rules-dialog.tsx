"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Eye, LoaderCircle, Pencil, Play, Plus, RefreshCw, Tag, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { ConversationFilter, UNLINKED_CONVERSATION_ID } from "@/app/image-manager/components/conversation-filter";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  applyImageTagRule,
  fetchImageTagRules,
  previewImageTagRule,
  saveImageTagRules,
  type ImageTagRule,
  type ImageTagRulePreviewResponse,
  type ManagedImageConversation,
} from "@/lib/api";

const FAVORITE_TAG = "收藏";

type TagRulesDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  conversations: ManagedImageConversation[];
  allTags: string[];
  defaultConversationId: string;
  onApplied: (tag?: string) => void;
  onFilterByTag: (tag: string) => void;
};

export function TagRulesDialog({
  open,
  onOpenChange,
  conversations,
  allTags,
  defaultConversationId,
  onApplied,
  onFilterByTag,
}: TagRulesDialogProps) {
  const [rules, setRules] = useState<ImageTagRule[]>([]);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState("");
  const loadSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const [saving, setSaving] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [applyingId, setApplyingId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [tag, setTag] = useState("");
  const [pattern, setPattern] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [scopeConversationId, setScopeConversationId] = useState("");
  const [preview, setPreview] = useState<ImageTagRulePreviewResponse | null>(null);

  const customTags = useMemo(
    () => allTags.filter((item) => item && item !== FAVORITE_TAG),
    [allTags],
  );

  const invalidatePreview = useCallback(() => {
    previewSeqRef.current += 1;
    setPreview(null);
    setPreviewing(false);
  }, []);

  const resetForm = useCallback(() => {
    setEditingId(null);
    setTag("");
    setPattern("");
    setEnabled(true);
    invalidatePreview();
  }, [invalidatePreview]);

  const loadRules = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoaded(false);
    setLoadError("");
    setLoading(true);
    try {
      const data = await fetchImageTagRules();
      if (seq !== loadSeqRef.current) return;
      if (!Array.isArray(data.rules)) throw new Error("服务器未返回有效的规则列表");
      setRules(data.rules);
      setLoaded(true);
    } catch (error) {
      if (seq !== loadSeqRef.current) return;
      setLoadError(error instanceof Error && error.message ? error.message : "请检查网络连接");
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) {
      setLoaded(false);
      return;
    }
    void loadRules();
    return () => {
      loadSeqRef.current += 1;
      previewSeqRef.current += 1;
    };
  }, [open, loadRules]);

  useEffect(() => {
    if (!open) return;
    setScopeConversationId(defaultConversationId === UNLINKED_CONVERSATION_ID ? "" : defaultConversationId);
    invalidatePreview();
  }, [open, defaultConversationId, invalidatePreview]);

  useEffect(() => {
    if (loaded && editingId && !rules.some((rule) => rule.id === editingId)) resetForm();
  }, [loaded, editingId, rules, resetForm]);

  const busy = saving || applyingId !== null;
  const writeDisabled = loading || !loaded || busy;
  const trimmedTag = tag.trim();
  const trimmedPattern = pattern.trim();
  const invalidTag = trimmedTag.includes("/") || trimmedTag.includes(",");

  const handlePreview = async () => {
    if (invalidTag) {
      toast.error("标签名不能包含 / 或英文逗号");
      return;
    }
    if (!trimmedPattern) {
      toast.error("请先输入提示词正则表达式");
      return;
    }
    const seq = ++previewSeqRef.current;
    setPreviewing(true);
    try {
      const data = await previewImageTagRule({
        pattern: trimmedPattern,
        tag: trimmedTag,
        conversation_id: scopeConversationId,
      });
      if (seq === previewSeqRef.current) setPreview(data);
    } catch (error) {
      if (seq !== previewSeqRef.current) return;
      setPreview(null);
      toast.error(error instanceof Error ? error.message : "预览规则失败");
    } finally {
      if (seq === previewSeqRef.current) setPreviewing(false);
    }
  };

  const buildNextRules = () => {
    if (editingId) {
      return rules.map((item) =>
        item.id === editingId
          ? { ...item, tag: trimmedTag, pattern: trimmedPattern, enabled }
          : item,
      );
    }
    return [
      ...rules,
      { tag: trimmedTag, pattern: trimmedPattern, enabled },
    ];
  };

  const handleSave = async (applyHistory: boolean) => {
    if (writeDisabled) return;
    if (invalidTag) {
      toast.error("标签名不能包含 / 或英文逗号");
      return;
    }
    if (!trimmedTag) {
      toast.error("请输入标签名");
      return;
    }
    if (!trimmedPattern) {
      toast.error("请输入正则表达式");
      return;
    }
    invalidatePreview();
    setSaving(true);
    let ruleSaved = false;
    try {
      const saved = await saveImageTagRules(buildNextRules());
      setRules(saved.rules);
      ruleSaved = true;
      if (!editingId) {
        const created = saved.rules.find((item) => item.tag === trimmedTag && item.pattern === trimmedPattern);
        if (created) setEditingId(created.id);
      }
      if (applyHistory) {
        const result = await applyImageTagRule({
          pattern: trimmedPattern,
          tag: trimmedTag,
          conversation_id: scopeConversationId,
        });
        toast.success(
          result.matched_images > 0
            ? `规则已保存，命中 ${result.matched_images} 张生成图（新增打标 ${result.tagged_images} 张）`
            : "规则已保存，当前范围内暂无历史生成图命中",
        );
        onApplied(result.tag);
      } else {
        toast.success(editingId ? "分组规则已更新" : "分组规则已保存");
      }
      resetForm();
    } catch (error) {
      if (ruleSaved) {
        toast.error("规则已保存，补打历史图失败", {
          description: error instanceof Error ? error.message : "请重试补打",
        });
      } else {
        toast.error(error instanceof Error ? error.message : "保存规则失败");
      }
    } finally {
      setSaving(false);
    }
  };

  const handleToggleRule = async (rule: ImageTagRule, nextEnabled: boolean) => {
    if (writeDisabled) return;
    const nextRules = rules.map((item) =>
      item.id === rule.id ? { ...item, enabled: nextEnabled } : item,
    );
    setSaving(true);
    try {
      const saved = await saveImageTagRules(nextRules);
      setRules(saved.rules);
      if (rule.id === editingId) {
        setEnabled(nextEnabled);
        invalidatePreview();
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "更新规则开关失败");
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteRule = async (rule: ImageTagRule) => {
    if (writeDisabled) return;
    const nextRules = rules.filter((item) => item.id !== rule.id);
    setSaving(true);
    try {
      const saved = await saveImageTagRules(nextRules);
      setRules(saved.rules);
      if (editingId === rule.id) resetForm();
      toast.success(`已删除规则「${rule.tag}」（已打在图片上的标签保持不变）`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "删除规则失败");
    } finally {
      setSaving(false);
    }
  };

  const handleApplyRule = async (rule: ImageTagRule) => {
    if (writeDisabled) return;
    invalidatePreview();
    setApplyingId(rule.id);
    try {
      const result = await applyImageTagRule({
        pattern: rule.pattern,
        tag: rule.tag,
        conversation_id: scopeConversationId,
      });
      toast.success(
        result.matched_images > 0
          ? `「${rule.tag}」命中 ${result.matched_images} 张生成图（新增打标 ${result.tagged_images} 张）`
          : `「${rule.tag}」在当前范围内没有命中的历史生成图`,
      );
      onApplied(rule.tag);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "补打历史图失败");
    } finally {
      setApplyingId(null);
    }
  };

  const handleApplyAllEnabled = async () => {
    if (writeDisabled) return;
    const activeRules = rules.filter((item) => item.enabled);
    if (!activeRules.length) {
      toast.message("没有已启用的规则");
      return;
    }
    invalidatePreview();
    setApplyingId("__all__");
    let totalTagged = 0;
    try {
      let totalMatched = 0;
      for (const rule of activeRules) {
        const result = await applyImageTagRule({
          pattern: rule.pattern,
          tag: rule.tag,
          conversation_id: scopeConversationId,
        });
        totalMatched += result.matched_images;
        totalTagged += result.tagged_images;
      }
      toast.success(`已执行 ${activeRules.length} 条启用规则，累计命中 ${totalMatched} 张（新增打标 ${totalTagged} 张）`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "批量补打历史图失败");
    } finally {
      setApplyingId(null);
      if (totalTagged > 0) onApplied();
    }
  };

  const startEdit = (rule: ImageTagRule) => {
    setEditingId(rule.id);
    setTag(rule.tag);
    setPattern(rule.pattern);
    setEnabled(rule.enabled);
    invalidatePreview();
  };

  const handleOpenChange = (next: boolean) => {
    if (busy) return;
    if (!next) {
      loadSeqRef.current += 1;
      setLoaded(false);
      invalidatePreview();
    }
    onOpenChange(next);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="flex max-h-[88dvh] w-[min(94vw,680px)] flex-col overflow-hidden">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Tag className="size-5 text-focus-accent" />
            规则分组（自动打标签）
          </DialogTitle>
          <DialogDescription>
            用正则表达式匹配提示词（严格区分大小写），新生成的图片会自动打上对应标签，也可一键回溯补打历史生成图（不含参考图）。
          </DialogDescription>
        </DialogHeader>

        <div className="thin-scroll min-h-0 flex-1 space-y-5 overflow-y-auto pr-1">
          {loadError ? (
            <div role="alert" className="flex items-center gap-3 rounded-xl border border-status-danger-fg p-3 text-sm text-status-danger-fg">
              <span className="min-w-0 flex-1 break-all">读取分组规则失败，暂时无法保存。{loadError}</span>
              <Button type="button" variant="outline" size="sm" disabled={loading || busy} onClick={() => void loadRules()}>
                <RefreshCw />重试
              </Button>
            </div>
          ) : null}
          {/* 新建 / 编辑表单 */}
          <div className="space-y-3.5 rounded-2xl border border-border bg-surface-sunken/50 p-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-foreground">
                {editingId ? "编辑分组规则" : "新增分组规则"}
              </h3>
              {editingId ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={resetForm}
                  className="text-xs text-muted-foreground hover:text-foreground"
                >
                  取消编辑
                </button>
              ) : null}
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="tag-rule-name" className="text-xs font-medium text-muted-foreground">
                  分组标签名
                </label>
                <Input
                  id="tag-rule-name"
                  value={tag}
                  disabled={busy}
                  onChange={(e) => { setTag(e.target.value); invalidatePreview(); }}
                  placeholder="例如 65A-65Z"
                  className="h-9 rounded-xl bg-surface text-base md:text-sm"
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="tag-rule-pattern" className="text-xs font-medium text-muted-foreground">
                  提示词正则（区分大小写）
                </label>
                <Input
                  id="tag-rule-pattern"
                  value={pattern}
                  disabled={busy}
                  onChange={(e) => { setPattern(e.target.value); invalidatePreview(); }}
                  placeholder="例如 65[A-Z] 或 变体65[A-Z]"
                  className="h-9 rounded-xl bg-surface font-mono text-base md:text-sm"
                />
              </div>
            </div>

            {customTags.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-muted-foreground">已有标签：</span>
                {customTags.slice(0, 12).map((item) => (
                  <button
                    key={item}
                    type="button"
                    disabled={busy}
                    onClick={() => { setTag(item); invalidatePreview(); }}
                    className="max-w-full break-all rounded-full bg-surface px-2.5 py-0.5 text-xs text-foreground transition-colors hover:bg-surface-sunken"
                  >
                    {item}
                  </button>
                ))}
              </div>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-0.5">
              <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                <Checkbox
                  checked={enabled}
                  disabled={busy}
                  onCheckedChange={(checked) => { setEnabled(Boolean(checked)); invalidatePreview(); }}
                />
                新生成的图片自动应用此规则
              </label>
              <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                <span className="shrink-0">历史补打范围</span>
                <div className="w-44 min-w-0">
                  <ConversationFilter
                    conversations={conversations}
                    unlinkedCount={0}
                    includeUnlinked={false}
                    value={scopeConversationId}
                    onChange={(next) => {
                      setScopeConversationId(next === UNLINKED_CONVERSATION_ID ? "" : next);
                      invalidatePreview();
                    }}
                    placeholder="全部会话"
                    disabled={busy}
                  />
                </div>
              </div>
            </div>

            {preview ? (
              <div className="space-y-2 rounded-xl border border-border bg-surface p-3 text-xs">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-medium text-foreground tabular-nums">
                  <span>命中 {preview.matched_conversations} 个会话</span>
                  <span>{preview.matched_turns} 轮提示词</span>
                  <span>共 {preview.matched_images} 张生成图</span>
                  {trimmedTag ? (
                    <span className="max-w-full break-all text-focus-accent">其中 {preview.new_images} 张尚未打「{trimmedTag}」</span>
                  ) : null}
                </div>
                {preview.samples.length > 0 ? (
                  <ul className="space-y-1.5 border-t border-border pt-2 text-muted-foreground">
                    {preview.samples.map((sample, idx) => (
                      <li key={`${sample.conversation_id}-${idx}`} className="flex items-start gap-2">
                        <Badge variant="secondary" className="shrink-0">{sample.image_count} 张</Badge>
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium text-foreground/85">{sample.conversation_title}</div>
                          <div className="line-clamp-2 break-all">{sample.prompt_preview}</div>
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-muted-foreground">当前范围内没有命中的历史生成图。</p>
                )}
              </div>
            ) : null}

            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy || previewing || !trimmedPattern}
                onClick={() => void handlePreview()}
              >
                {previewing ? <LoaderCircle className="animate-spin" /> : <Eye />}
                预览历史命中
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={writeDisabled || !trimmedTag || !trimmedPattern}
                onClick={() => void handleSave(false)}
              >
                {saving ? <LoaderCircle className="animate-spin" /> : <Plus />}
                {editingId ? "仅更新规则" : "仅保存规则"}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={writeDisabled || !trimmedTag || !trimmedPattern}
                onClick={() => void handleSave(true)}
              >
                {saving ? <LoaderCircle className="animate-spin" /> : <Play />}
                {editingId ? "更新并补打历史" : "保存并应用到历史"}
              </Button>
            </div>
          </div>

          {/* 已保存规则列表 */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-semibold text-foreground">已保存规则</h3>
                <span className="text-xs text-muted-foreground tabular-nums">{rules.length} 条</span>
              </div>
              <div className="flex items-center gap-1.5">
                {rules.some((item) => item.enabled) ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={writeDisabled}
                    onClick={() => void handleApplyAllEnabled()}
                  >
                    {applyingId === "__all__" ? <LoaderCircle className="animate-spin" /> : <Play />}
                    全部补打历史
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-8"
                  aria-label="刷新规则列表"
                  disabled={loading || busy}
                  onClick={() => void loadRules()}
                >
                  <RefreshCw className={loading ? "animate-spin" : ""} />
                </Button>
              </div>
            </div>

            {loading && rules.length === 0 ? (
              <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
                <LoaderCircle className="size-4 animate-spin" />
                正在读取规则…
              </div>
            ) : loadError ? null : rules.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-border px-4 py-8 text-center text-xs text-muted-foreground">
                暂无分组规则。在上方填入标签名和正则（如 <code className="rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-foreground">65[A-Z]</code>）即可自动归组。
              </div>
            ) : (
              <div className="space-y-2">
                {rules.map((rule) => (
                  <div
                    key={rule.id}
                    className="flex flex-wrap items-center gap-3 rounded-2xl border border-border bg-surface px-4 py-3"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={writeDisabled}
                          onClick={() => {
                            if (writeDisabled) return;
                            onFilterByTag(rule.tag);
                            handleOpenChange(false);
                          }}
                          title={`在图库中筛选「${rule.tag}」`}
                          className="inline-flex max-w-full items-center break-all rounded-full bg-surface-sunken px-2.5 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-foreground hover:text-canvas"
                        >
                          {rule.tag}
                        </button>
                        <code className="max-w-full truncate rounded-lg bg-surface-sunken/70 px-2 py-0.5 font-mono text-xs text-muted-foreground" title={rule.pattern}>
                          {rule.pattern}
                        </code>
                      </div>
                    </div>

                    <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                      <Checkbox
                        checked={rule.enabled}
                        disabled={writeDisabled}
                        onCheckedChange={(checked) => void handleToggleRule(rule, Boolean(checked))}
                      />
                      自动
                    </label>

                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        className="h-7 px-2.5 text-xs"
                        disabled={writeDisabled}
                        onClick={() => void handleApplyRule(rule)}
                        title="按当前选定的历史范围补打标签"
                      >
                        {applyingId === rule.id ? <LoaderCircle className="size-3.5 animate-spin" /> : <Play className="size-3" />}
                        补打
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-7"
                        aria-label={`编辑规则 ${rule.tag}`}
                        disabled={writeDisabled}
                        onClick={() => startEdit(rule)}
                      >
                        <Pencil className="size-3.5" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-7 text-muted-foreground hover:text-status-danger-fg"
                        aria-label={`删除规则 ${rule.tag}`}
                        title="仅删除规则，保留已打在图片上的标签"
                        disabled={writeDisabled}
                        onClick={() => void handleDeleteRule(rule)}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                ))}
                <p className="px-1 text-xs text-muted-foreground">
                  点击标签名可直接切到图库筛选视图；删除规则仅停止后续自动打标，不会移除已打在图片上的标签。
                </p>
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
