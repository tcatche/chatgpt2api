"use client";

import * as React from "react";
import { HoverCard as HoverCardPrimitive } from "radix-ui";

import { cn } from "@/lib/utils";

function HoverCard(props: React.ComponentProps<typeof HoverCardPrimitive.Root>) {
  return <HoverCardPrimitive.Root data-slot="hover-card" {...props} />;
}

function HoverCardTrigger(props: React.ComponentProps<typeof HoverCardPrimitive.Trigger>) {
  return <HoverCardPrimitive.Trigger data-slot="hover-card-trigger" {...props} />;
}

function HoverCardContent({
  className,
  align = "center",
  sideOffset = 6,
  ref,
  ...props
}: React.ComponentProps<typeof HoverCardPrimitive.Content>) {
  const cleanupRef = React.useRef<(() => void) | null>(null);

  // 模态 Dialog 会通过 document 级监听拦截滚轮；在弹层节点提前截断冒泡以支持长文本滚动
  const setRefs = React.useCallback(
    (node: HTMLDivElement | null) => {
      cleanupRef.current?.();
      cleanupRef.current = null;
      if (node) {
        const stopPropagation = (event: Event) => {
          event.stopPropagation();
        };
        node.addEventListener("wheel", stopPropagation, { passive: true });
        node.addEventListener("touchmove", stopPropagation, { passive: true });
        cleanupRef.current = () => {
          node.removeEventListener("wheel", stopPropagation);
          node.removeEventListener("touchmove", stopPropagation);
        };
      }
      if (typeof ref === "function") {
        ref(node);
      } else if (ref) {
        ref.current = node;
      }
    },
    [ref],
  );

  return (
    <HoverCardPrimitive.Portal>
      <HoverCardPrimitive.Content
        ref={setRefs}
        data-slot="hover-card-content"
        align={align}
        sideOffset={sideOffset}
        className={cn(
          "pointer-events-auto z-[60] rounded-2xl border border-border bg-surface-elevated p-3 text-foreground shadow-float outline-none duration-150 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95",
          className,
        )}
        {...props}
      />
    </HoverCardPrimitive.Portal>
  );
}

export { HoverCard, HoverCardContent, HoverCardTrigger };
