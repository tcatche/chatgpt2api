"use client";

import { useSyncExternalStore } from "react";
import { format, parse } from "date-fns";
import { zhCN } from "date-fns/locale";
import { CalendarIcon } from "lucide-react";
import type { DateRange } from "react-day-picker";

import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

function subscribeWidth(update: () => void) {
  window.addEventListener("resize", update);
  return () => window.removeEventListener("resize", update);
}

type DateRangeFilterProps = {
  startDate: string;
  endDate: string;
  onChange: (startDate: string, endDate: string) => void;
};

export function DateRangeFilter({ startDate, endDate, onChange }: DateRangeFilterProps) {
  const wide = useSyncExternalStore(subscribeWidth, () => window.innerWidth >= 640, () => false);
  const selected: DateRange | undefined = startDate
    ? {
        from: parse(startDate, "yyyy-MM-dd", new Date()),
        to: endDate ? parse(endDate, "yyyy-MM-dd", new Date()) : undefined,
      }
    : undefined;

  const label = startDate ? `${startDate} 至 ${endDate || startDate}` : "选择日期范围";

  return (
    <div className="min-w-0">
      <Popover>
        <PopoverTrigger asChild>
          <Button variant="secondary" className={`h-9 w-full justify-start rounded-full px-3.5 text-xs ${selected
            ? "bg-foreground text-canvas hover:bg-foreground/90"
            : "bg-surface-sunken/70 hover:bg-surface-sunken"}`}>
            <CalendarIcon className="size-4 opacity-75" />
            <span className="truncate" title={label}>{label}</span>
          </Button>
        </PopoverTrigger>
        <PopoverContent className="max-h-[var(--radix-popover-content-available-height)] w-auto overflow-y-auto p-2" align="start">
          <Calendar
            mode="range"
            defaultMonth={selected?.from}
            selected={selected}
            onSelect={(value) => onChange(value?.from ? format(value.from, "yyyy-MM-dd") : "", value?.to ? format(value.to, "yyyy-MM-dd") : "")}
            locale={zhCN}
            numberOfMonths={wide ? 2 : 1}
          />
        </PopoverContent>
      </Popover>
    </div>
  );
}
