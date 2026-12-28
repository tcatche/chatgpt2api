"use client";

import { Check, ChevronsUpDown, Search, Settings2, Tag } from "lucide-react";
import { useMemo, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { ImageTagCount } from "@/lib/api";
import { cn } from "@/lib/utils";

const FAVORITE_TAG = "收藏";

type TagFilterProps = {
  tags: ImageTagCount[];
  selectedTags: string[];
  onToggleTag: (tag: string) => void;
  onClearCustomTags: () => void;
  onOpenManager: () => void;
  disabled?: boolean;
};

export function TagFilter({
  tags,
  selectedTags,
  onToggleTag,
  onClearCustomTags,
  onOpenManager,
  disabled = false,
}: TagFilterProps) {
  const [open, setOpen] = useState(false);
  const [keyword, setKeyword] = useState("");

  const customTags = useMemo(
    () => tags.filter((item) => item.tag && item.tag !== FAVORITE_TAG),
    [tags],
  );

  const selectedSet = useMemo(
    () => new Set(selectedTags.filter((tag) => tag && tag !== FAVORITE_TAG)),
    [selectedTags],
  );

  const options = useMemo(() => {
    const text = keyword.trim().toLowerCase();
    return customTags.filter((item) => !text || item.tag.toLowerCase().includes(text));
  }, [customTags, keyword]);

  const selectedCount = selectedSet.size;
  const triggerLabel = selectedCount > 0 ? `标签 (${selectedCount})` : "标签";

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setKeyword("");
      }}
    >
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="secondary"
          disabled={disabled}
          className={cn(
            "h-9 shrink-0 justify-between gap-1.5 rounded-full px-3.5 text-xs font-medium",
            selectedCount > 0
              ? "bg-foreground text-canvas hover:bg-foreground/90"
              : "bg-surface-sunken/70 hover:bg-surface-sunken",
          )}
        >
          <span className="flex items-center gap-1.5">
            <Tag className="size-3.5 shrink-0 opacity-75" />
            <span className="tabular-nums">{triggerLabel}</span>
          </span>
          <ChevronsUpDown className="size-3.5 shrink-0 opacity-75" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 max-w-[calc(100vw-2rem)] p-2">
        <div className="space-y-2">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle-foreground" />
            <Input
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
              placeholder="搜索标签"
              className="h-9 rounded-full pl-8 text-base md:text-sm"
            />
          </div>
          <div className="thin-scroll max-h-64 space-y-0.5 overflow-y-auto">
            {options.map((option) => {
              const active = selectedSet.has(option.tag);
              return (
                <button
                  key={option.tag}
                  type="button"
                  title={option.tag}
                  onClick={() => onToggleTag(option.tag)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left text-xs transition-colors",
                    active
                      ? "bg-surface-sunken font-medium text-foreground"
                      : "text-muted-foreground hover:bg-surface-sunken/70 hover:text-foreground",
                  )}
                >
                  <Check className={cn("size-3.5 shrink-0", active ? "text-foreground" : "text-transparent")} />
                  <span className="min-w-0 flex-1 truncate">{option.tag}</span>
                  <Badge variant="secondary" className="shrink-0 rounded-full px-1.5 py-0 text-xs tabular-nums">
                    {option.count}
                  </Badge>
                </button>
              );
            })}
            {customTags.length === 0 ? (
              <p className="px-2 py-4 text-center text-xs text-subtle-foreground">暂无自定义标签</p>
            ) : options.length === 0 ? (
              <p className="px-2 py-4 text-center text-xs text-subtle-foreground">没有匹配的标签</p>
            ) : null}
          </div>
          <div className="flex items-center justify-between gap-2 border-t border-border pt-2">
            {selectedCount > 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 rounded-full px-2.5 text-xs text-muted-foreground"
                onClick={onClearCustomTags}
              >
                清空已选
              </Button>
            ) : (
              <span className="px-2 text-xs text-subtle-foreground tabular-nums">
                共 {customTags.length} 个标签
              </span>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 rounded-full px-2.5 text-xs font-medium text-focus-accent hover:text-focus-accent"
              onClick={() => {
                setOpen(false);
                setKeyword("");
                onOpenManager();
              }}
            >
              <Settings2 className="size-3.5" />
              管理标签
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
