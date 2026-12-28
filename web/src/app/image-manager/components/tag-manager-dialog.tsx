"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, LoaderCircle, Lock, Pencil, Search, Star, Tag, Trash2, X } from "lucide-react";
import { toast } from "sonner";

import { TagRulesPanel } from "@/app/image-manager/components/tag-rules-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  deleteImageTag,
  renameImageTag,
  type ImageTagCount,
  type ImageTagRule,
  type ManagedImageConversation,
} from "@/lib/api";

const FAVORITE_TAG = "收藏";
const RESERVED_SYSTEM_TAGS = new Set([FAVORITE_TAG, "参考图", "生成图"]);

export type TagManagerTab = "tags" | "rules";

type TagManagerDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialTab?: TagManagerTab;
  conversations: ManagedImageConversation[];
  tagCounts: ImageTagCount[];
  defaultConversationId: string;
  onTagRenamed: (oldTag: string, newTag: string) => void;
  onTagDeleted: (tag: string) => void;
  onRulesApplied: (tag?: string) => void;
  onFilterByTag: (tag: string) => void;
};

export function TagManagerDialog({
  open,
  onOpenChange,
  initialTab = "tags",
  conversations,
  tagCounts,
  defaultConversationId,
  onTagRenamed,
  onTagDeleted,
  onRulesApplied,
  onFilterByTag,
}: TagManagerDialogProps) {
  const [activeTab, setActiveTab] = useState<TagManagerTab>(initialTab);
  const [keyword, setKeyword] = useState("");
  const [editingTag, setEditingTag] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [deletingTag, setDeletingTag] = useState<string | null>(null);
  const [submittingTag, setSubmittingTag] = useState<string | null>(null);
  const [rulesBusy, setRulesBusy] = useState(false);
  const [rules, setRules] = useState<ImageTagRule[]>([]);
  const [rulesReloadToken, setRulesReloadToken] = useState(0);

  useEffect(() => {
    if (!open) {
      setKeyword("");
      setEditingTag(null);
      setDraftName("");
      setDeletingTag(null);
      setSubmittingTag(null);
      setRulesBusy(false);
      return;
    }
    setActiveTab(initialTab);
  }, [open, initialTab]);

  const busy = submittingTag !== null || rulesBusy;

  const allTagNames = useMemo(() => tagCounts.map((item) => item.tag), [tagCounts]);
  const customTags = useMemo(
    () => tagCounts.filter((item) => item.tag && item.tag !== FAVORITE_TAG),
    [tagCounts],
  );
  const favoriteItem = useMemo(
    () => tagCounts.find((item) => item.tag === FAVORITE_TAG) ?? null,
    [tagCounts],
  );

  const ruleCountByTag = useMemo(() => {
    const map = new Map<string, number>();
    for (const rule of rules) {
      const name = rule.tag.trim();
      if (!name) continue;
      map.set(name, (map.get(name) ?? 0) + 1);
    }
    return map;
  }, [rules]);

  const filteredCustomTags = useMemo(() => {
    const text = keyword.trim().toLowerCase();
    if (!text) return customTags;
    return customTags.filter((item) => item.tag.toLowerCase().includes(text));
  }, [customTags, keyword]);

  const showFavoriteRow = useMemo(() => {
    if (!favoriteItem) return false;
    const text = keyword.trim().toLowerCase();
    return !text || FAVORITE_TAG.includes(text);
  }, [favoriteItem, keyword]);

  const trimmedDraft = draftName.trim();
  const renameValidation = useMemo(() => {
    if (!editingTag) return { error: "", mergeHint: false, canSubmit: false };
    if (!trimmedDraft) return { error: "", mergeHint: false, canSubmit: false };
    if (trimmedDraft.includes("/") || trimmedDraft.includes(",")) {
      return { error: "标签名不能包含 / 或英文逗号", mergeHint: false, canSubmit: false };
    }
    if (RESERVED_SYSTEM_TAGS.has(trimmedDraft)) {
      return { error: `不能使用系统保留分类「${trimmedDraft}」`, mergeHint: false, canSubmit: false };
    }
    if (trimmedDraft === editingTag) {
      return { error: "", mergeHint: false, canSubmit: false };
    }
    const willMerge = customTags.some((item) => item.tag === trimmedDraft);
    return { error: "", mergeHint: willMerge, canSubmit: true };
  }, [editingTag, trimmedDraft, customTags]);

  const handleOpenChange = useCallback((next: boolean) => {
    if (busy) return;
    onOpenChange(next);
  }, [busy, onOpenChange]);

  const startRename = (tag: string) => {
    if (busy) return;
    setDeletingTag(null);
    setEditingTag(tag);
    setDraftName(tag);
  };

  const cancelRename = () => {
    if (busy) return;
    setEditingTag(null);
    setDraftName("");
  };

  const confirmRename = async () => {
    if (!editingTag || !renameValidation.canSubmit || busy) return;
    const oldTag = editingTag;
    const newTag = trimmedDraft;
    setSubmittingTag(oldTag);
    try {
      const result = await renameImageTag(oldTag, newTag);
      const parts = [`更新 ${result.updated_images} 张图片`];
      if (result.updated_rules > 0) {
        parts.push(`同步 ${result.updated_rules} 条自动规则`);
      }
      toast.success(
        renameValidation.mergeHint
          ? `已将「${oldTag}」合并至「${newTag}」（${parts.join("，")}）`
          : `已将「${oldTag}」重命名为「${newTag}」（${parts.join("，")}）`,
      );
      setEditingTag(null);
      setDraftName("");
      onTagRenamed(oldTag, newTag);
      if (result.updated_rules > 0) {
        setRulesReloadToken((n) => n + 1);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "重命名标签失败");
    } finally {
      setSubmittingTag(null);
    }
  };

  const confirmDelete = async (tag: string) => {
    if (busy || tag === FAVORITE_TAG) return;
    setSubmittingTag(tag);
    try {
      const result = await deleteImageTag(tag);
      toast.success(`已删除标签「${tag}」（从 ${result.removed_from} 张图片移除）`);
      setDeletingTag(null);
      if (editingTag === tag) {
        setEditingTag(null);
        setDraftName("");
      }
      onTagDeleted(tag);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "删除标签失败");
    } finally {
      setSubmittingTag(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="flex max-h-[88dvh] w-[min(94vw,680px)] flex-col overflow-hidden">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Tag className="size-5 text-focus-accent" />
            标签管理
          </DialogTitle>
          <DialogDescription>
            管理图库自定义标签（重命名、合并、删除），或配置提示词正则自动分组规则。
          </DialogDescription>
        </DialogHeader>

        <Tabs
          value={activeTab}
          onValueChange={(value) => {
            if (busy) return;
            setActiveTab(value as TagManagerTab);
          }}
          className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden"
        >
          <TabsList className="w-full sm:w-fit">
            <TabsTrigger value="tags" disabled={busy}>
              全部标签
              <span className="rounded-full bg-surface-sunken px-1.5 py-0 text-[11px] tabular-nums text-muted-foreground">
                {customTags.length}
              </span>
            </TabsTrigger>
            <TabsTrigger value="rules" disabled={busy}>
              自动规则
              {rules.length > 0 ? (
                <span className="rounded-full bg-surface-sunken px-1.5 py-0 text-[11px] tabular-nums text-muted-foreground">
                  {rules.length}
                </span>
              ) : null}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="tags" className="thin-scroll min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-subtle-foreground" />
              <Input
                value={keyword}
                disabled={busy}
                onChange={(event) => setKeyword(event.target.value)}
                placeholder="搜索标签名…"
                className="h-9 rounded-full bg-surface pl-8 text-base md:text-sm"
              />
            </div>

            {customTags.length === 0 && !favoriteItem ? (
              <div className="rounded-2xl border border-dashed border-border px-4 py-10 text-center text-xs text-muted-foreground">
                暂无标签。可在图片卡片上点击 + 添加，或在「自动规则」中按提示词正则批量打标。
              </div>
            ) : (
              <div className="space-y-2">
                {showFavoriteRow && favoriteItem ? (
                  <div className="flex items-center gap-3 rounded-2xl border border-border bg-surface-sunken/40 px-4 py-2.5">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        onFilterByTag(FAVORITE_TAG);
                        handleOpenChange(false);
                      }}
                      title="在图库中筛选「收藏」"
                      className="inline-flex min-w-0 items-center gap-1.5 rounded-full bg-surface px-2.5 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-foreground hover:text-canvas"
                    >
                      <Star className="size-3.5 shrink-0 fill-status-warning-dot text-status-warning-dot" />
                      <span>{FAVORITE_TAG}</span>
                    </button>
                    <Badge variant="secondary" className="shrink-0 rounded-full text-xs tabular-nums">
                      {favoriteItem.count} 张
                    </Badge>
                    <span className="ml-auto inline-flex items-center gap-1 text-xs text-subtle-foreground">
                      <Lock className="size-3" />
                      系统内置
                    </span>
                  </div>
                ) : null}

                {filteredCustomTags.map((item) => {
                  const isEditing = editingTag === item.tag;
                  const isConfirmingDelete = deletingTag === item.tag;
                  const isSubmitting = submittingTag === item.tag;
                  const linkedRuleCount = ruleCountByTag.get(item.tag) ?? 0;

                  if (isEditing) {
                    return (
                      <div
                        key={item.tag}
                        className="space-y-2 rounded-2xl border border-focus-accent/50 bg-surface p-3.5"
                      >
                        <div className="flex items-center gap-2">
                          <Input
                            value={draftName}
                            autoFocus
                            disabled={busy}
                            onChange={(event) => setDraftName(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                                event.preventDefault();
                                void confirmRename();
                              } else if (event.key === "Escape") {
                                event.preventDefault();
                                cancelRename();
                              }
                            }}
                            placeholder="输入新标签名"
                            className="h-9 min-w-0 flex-1 rounded-xl text-base md:text-sm"
                          />
                          <Button
                            type="button"
                            size="sm"
                            disabled={busy || !renameValidation.canSubmit}
                            onClick={() => void confirmRename()}
                          >
                            {isSubmitting ? <LoaderCircle className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
                            保存
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-8 shrink-0"
                            aria-label="取消重命名"
                            disabled={busy}
                            onClick={cancelRename}
                          >
                            <X className="size-4" />
                          </Button>
                        </div>
                        <div className="space-y-0.5 text-xs">
                          {renameValidation.error ? (
                            <p className="text-status-danger-fg">{renameValidation.error}</p>
                          ) : null}
                          {renameValidation.mergeHint ? (
                            <p className="text-status-warning-fg">
                              标签「{trimmedDraft}」已存在，保存后将合并两个标签并自动去重。
                            </p>
                          ) : null}
                          {linkedRuleCount > 0 && !renameValidation.error ? (
                            <p className="text-muted-foreground">
                              关联的 {linkedRuleCount} 条自动规则也会同步改为新标签名。
                            </p>
                          ) : null}
                        </div>
                      </div>
                    );
                  }

                  if (isConfirmingDelete) {
                    return (
                      <div
                        key={item.tag}
                        className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-status-danger-fg/40 bg-status-danger-fg/5 px-4 py-3"
                      >
                        <div className="min-w-0 flex-1 space-y-0.5 text-xs">
                          <p className="font-medium text-foreground break-all">
                            确认删除标签「{item.tag}」吗？
                          </p>
                          <p className="text-muted-foreground">
                            将从 {item.count} 张图片中移除该标签，不删除图片本身
                            {linkedRuleCount > 0 ? `；关联的 ${linkedRuleCount} 条自动规则需在「自动规则」中单独调整` : ""}。
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-7 px-2.5 text-xs"
                            disabled={busy}
                            onClick={() => setDeletingTag(null)}
                          >
                            取消
                          </Button>
                          <Button
                            type="button"
                            variant="destructive"
                            size="sm"
                            className="h-7 px-2.5 text-xs"
                            disabled={busy}
                            onClick={() => void confirmDelete(item.tag)}
                          >
                            {isSubmitting ? <LoaderCircle className="size-3.5 animate-spin" /> : null}
                            确认删除
                          </Button>
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={item.tag}
                      className="flex items-center gap-2.5 rounded-2xl border border-border bg-surface px-4 py-2.5"
                    >
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            onFilterByTag(item.tag);
                            handleOpenChange(false);
                          }}
                          title={`在图库中筛选「${item.tag}」`}
                          className="max-w-full break-all rounded-full bg-surface-sunken px-2.5 py-0.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-foreground hover:text-canvas"
                        >
                          {item.tag}
                        </button>
                        <Badge variant="secondary" className="shrink-0 rounded-full text-xs tabular-nums">
                          {item.count} 张
                        </Badge>
                        {linkedRuleCount > 0 ? (
                          <Badge variant="outline" className="shrink-0 rounded-full text-xs tabular-nums text-muted-foreground">
                            规则 ×{linkedRuleCount}
                          </Badge>
                        ) : null}
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="size-8"
                          aria-label={`重命名标签 ${item.tag}`}
                          title="重命名"
                          disabled={busy}
                          onClick={() => startRename(item.tag)}
                        >
                          <Pencil className="size-3.5" />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="size-8 text-muted-foreground hover:text-status-danger-fg"
                          aria-label={`删除标签 ${item.tag}`}
                          title="删除标签"
                          disabled={busy}
                          onClick={() => {
                            setEditingTag(null);
                            setDraftName("");
                            setDeletingTag(item.tag);
                          }}
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </div>
                    </div>
                  );
                })}

                {filteredCustomTags.length === 0 && !showFavoriteRow ? (
                  <p className="py-8 text-center text-xs text-muted-foreground">没有匹配的标签</p>
                ) : null}
              </div>
            )}

            {customTags.length > 0 ? (
              <p className="px-1 text-xs text-muted-foreground">
                点击标签名可直接在图库中筛选；重命名会自动同步关联的自动规则，同名时将合并标签。
              </p>
            ) : null}
          </TabsContent>

          <TabsContent value="rules" forceMount className="thin-scroll min-h-0 flex-1 overflow-y-auto pr-1 data-[state=inactive]:hidden">
            <TagRulesPanel
              open={open}
              reloadToken={rulesReloadToken}
              conversations={conversations}
              allTags={allTagNames}
              defaultConversationId={defaultConversationId}
              onApplied={onRulesApplied}
              onFilterByTag={onFilterByTag}
              onCloseDialog={() => handleOpenChange(false)}
              onBusyChange={setRulesBusy}
              onRulesChange={setRules}
            />
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
