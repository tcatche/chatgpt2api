"use client";

import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Check, Monitor, Moon, Sun } from "lucide-react";
import { useEffect, useState } from "react";

const themes = [
  { value: "light", label: "浅色", icon: Sun },
  { value: "dark", label: "深色", icon: Moon },
  { value: "system", label: "跟随系统", icon: Monitor },
];

export function ThemeToggle() {
  const [theme, setTheme] = useState("system");
  useEffect(() => {
    const sync = () => setTheme(document.documentElement.dataset.theme || "system");
    sync();
    window.addEventListener("studio-theme", sync);
    return () => window.removeEventListener("studio-theme", sync);
  }, []);

  const [open, setOpen] = useState(false);
  const current = themes.find((item) => item.value === theme) ?? themes[2];
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant="ghost" size="icon" aria-label="切换主题" title={current.label}>
          <current.icon className="size-[18px]" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={8} className="w-40 p-1.5">
        {themes.map(({ value, label, icon: Icon }) => (
          <button type="button" key={value} aria-pressed={theme === value} className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-sm transition-colors hover:bg-surface-sunken/70 aria-pressed:font-medium aria-pressed:text-focus-accent" onClick={() => {
            window.dispatchEvent(new CustomEvent("studio-theme", { detail: value }));
            setOpen(false);
          }}>
            <Icon className="size-4" />{label}{theme === value && <Check className="ml-auto size-4" />}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  );
}
