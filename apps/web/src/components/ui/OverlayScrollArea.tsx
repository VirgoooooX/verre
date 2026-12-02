import { ScrollArea } from "@base-ui/react/scroll-area";
import type { ComponentPropsWithRef, PointerEventHandler } from "react";
import { cn } from "~/lib/utils";

export function OverlayScrollArea({
  children,
  className,
  onScrollbarPointerDown,
  ...viewport
}: ComponentPropsWithRef<typeof ScrollArea.Viewport> & {
  onScrollbarPointerDown?: PointerEventHandler<HTMLDivElement>;
}) {
  return (
    <ScrollArea.Root className="relative min-h-0 min-w-0 flex-1">
      <ScrollArea.Viewport {...viewport} className={cn("size-full overflow-y-auto", className)}>
        {children}
      </ScrollArea.Viewport>
      <ScrollArea.Scrollbar
        className="z-10 w-(--app-scrollbar-width) opacity-0 data-hovering:opacity-100 data-scrolling:opacity-100"
        onPointerDownCapture={onScrollbarPointerDown}
      >
        <ScrollArea.Thumb className="w-full rounded-full bg-(--app-scrollbar-thumb) hover:bg-(--app-scrollbar-thumb-hover)" />
      </ScrollArea.Scrollbar>
    </ScrollArea.Root>
  );
}
