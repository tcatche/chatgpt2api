import * as React from "react";

import { cn } from "@/lib/utils";

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "border-border text-foreground placeholder:text-subtle-foreground block min-h-32 w-full rounded-xl border bg-surface-sunken/55 px-4 py-3 text-base md:text-sm focus-visible:border-focus-accent focus-visible:ring-2 focus-visible:ring-focus-accent/25 transition-[border-color,box-shadow] outline-none disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

export { Textarea };
