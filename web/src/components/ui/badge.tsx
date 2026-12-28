import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "@/lib/utils";

const badgeVariants = cva(
  "inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors",
  {
    variants: {
      variant: {
        default: "border-transparent bg-focus-accent/10 text-focus-accent",
        secondary: "border-transparent bg-surface-sunken text-foreground",
        outline: "border-border-strong text-muted-foreground",
        success:
          "border-transparent bg-status-success-dot/10 text-status-success-fg",
        warning:
          "border-transparent bg-status-warning-dot/10 text-status-warning-fg",
        danger:
          "border-transparent bg-status-danger-fg/10 text-status-danger-fg",
        info: "border-focus-accent/15 bg-focus-accent/5 text-focus-accent",
        violet:
          "border-transparent bg-violet-500/10 text-violet-700 dark:text-violet-300",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

function Badge({
  className,
  variant,
  ...props
}: React.ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
  return (
    <span className={cn(badgeVariants({ variant }), className)} {...props} />
  );
}

export { Badge, badgeVariants };
