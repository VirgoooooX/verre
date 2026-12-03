import { type PointerEvent, useEffect, useRef, useState } from "react";
import { SidebarContent } from "~/components/sidebar/Sidebar";
import { useT } from "~/i18n";
import { cn } from "~/lib/utils";
import { clampSidebarWidth, SIDEBAR_DEFAULT, SIDEBAR_MAX, SIDEBAR_MIN, setSidebarCollapsed, setSidebarWidth, usePrefs } from "~/state/prefs";

function sidebarMaxWidth(viewport: number) {
  return Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, Math.floor(viewport * 0.5), viewport - 480));
}

export function DesktopSidebar({ collapsed }: { collapsed: boolean }) {
  const t = useT();
  const saved = usePrefs(s => s.sidebarWidth);
  const [viewport, setViewport] = useState(window.innerWidth);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [previewCollapse, setPreviewCollapse] = useState(false);
  const drag = useRef<{ pointerId: number; x: number; width: number } | null>(null);
  const max = sidebarMaxWidth(viewport);
  const width = Math.min(dragWidth ?? saved, max);
  const bound = (value: number) => Math.min(max, clampSidebarWidth(value));
  const effectiveCollapsed = collapsed || previewCollapse;

  useEffect(() => {
    const resize = () => {
      setViewport(window.innerWidth);
      if (window.innerWidth < 768) {
        drag.current = null;
        setDragWidth(null);
        setPreviewCollapse(false);
      }
    };
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  useEffect(() => {
    if (collapsed) {
      drag.current = null;
      setDragWidth(null);
      setPreviewCollapse(false);
    }
  }, [collapsed]);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || drag.current) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointerId: event.pointerId, x: event.clientX, width };
    setDragWidth(width);
    setPreviewCollapse(false);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start || start.pointerId !== event.pointerId) return;
    const raw = start.width + event.clientX - start.x;
    setPreviewCollapse(raw < SIDEBAR_MIN - 48);
    setDragWidth(bound(raw));
  };
  const finish = (event: PointerEvent<HTMLDivElement>, commit: boolean) => {
    const start = drag.current;
    if (!start || start.pointerId !== event.pointerId) return;
    drag.current = null;
    const width = start.width + event.clientX - start.x;
    setPreviewCollapse(false);
    setDragWidth(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    if (!commit) return;
    if (width < SIDEBAR_MIN - 48) setSidebarCollapsed(true);
    else setSidebarWidth(bound(width));
  };

  return (
    <aside data-app-sidebar data-collapsed={effectiveCollapsed || undefined} inert={collapsed}
      style={{ width: effectiveCollapsed ? 0 : width }}
      className={cn("relative hidden h-full shrink-0 overflow-hidden border-sidebar-border bg-sidebar text-sidebar-foreground md:block",
        effectiveCollapsed ? "border-r-0" : "border-r",
        dragWidth === null ? "transition-[width,border-color] duration-200 ease-out" : "select-none")}>
      <div className="h-full" inert={effectiveCollapsed} style={{ width }}>
        <SidebarContent />
      </div>
      {!collapsed ? <div
        role="separator" aria-orientation="vertical" aria-label={t("sidebar.resize")}
        aria-valuemin={SIDEBAR_MIN} aria-valuemax={max} aria-valuenow={width}
        title={t("sidebar.resize")} tabIndex={0} data-no-drag data-sidebar-resizer
        onPointerDown={onPointerDown} onPointerMove={onPointerMove}
        onPointerUp={event => finish(event, true)} onPointerCancel={event => finish(event, false)}
        onLostPointerCapture={event => finish(event, false)}
        onDoubleClick={() => setSidebarWidth(SIDEBAR_DEFAULT)}
        onKeyDown={event => {
          const next = event.key === "ArrowLeft" ? width - 16 : event.key === "ArrowRight" ? width + 16 :
            event.key === "Home" ? SIDEBAR_MIN : event.key === "End" ? max : null;
          if (next === null) return;
          event.preventDefault();
          setSidebarWidth(bound(next));
        }}
        className={cn("absolute inset-y-0 right-0 z-10 w-1.5 touch-none cursor-col-resize outline-none after:absolute after:inset-y-0 after:right-0 after:w-0.5 after:bg-transparent hover:after:bg-ring/60 focus-visible:after:bg-ring",
          dragWidth !== null && "after:bg-ring/70")}
      /> : null}
    </aside>
  );
}
