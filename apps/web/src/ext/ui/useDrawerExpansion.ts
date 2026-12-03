import { useLayoutEffect, useSyncExternalStore } from "react";
import { getDesktopChrome, setPreviewWindowWidth } from "~/lib/desktopChrome";
import { usePrefs } from "~/state/prefs";
import { type RightDrawer, useStore } from "~/state/store";

export const DRAWER_SPACE_VAR = "--verre-drawer-space";
export const SHELL_CLOSING_SPACE_VAR = "--verre-shell-closing-space";

type Phase = "idle" | "opening" | "open" | "closing";

interface DrawerWindowSnapshot {
  phase: Phase;
  basePhysical: number | null;
  expandedPhysical: number | null;
  closingDrawer: RightDrawer | null;
  closingThreadId: string | null;
  closingWidth: number | null;
}

const IDLE: DrawerWindowSnapshot = {
  phase: "idle",
  basePhysical: null,
  expandedPhysical: null,
  closingDrawer: null,
  closingThreadId: null,
  closingWidth: null,
};

let snapshot: DrawerWindowSnapshot = IDLE;
const listeners = new Set<() => void>();
let generation = 0;
let activeTimeout: number | null = null;
let activeResizeListener: (() => void) | null = null;
let initialized = false;
let prevOpen = false;
let prevDrawer: RightDrawer | null = null;
let prevRouteThreadId: string | null = null;

function emit() {
  for (const listener of listeners) listener();
}

function setSnapshot(next: DrawerWindowSnapshot) {
  if (
    snapshot.phase === next.phase &&
    snapshot.basePhysical === next.basePhysical &&
    snapshot.expandedPhysical === next.expandedPhysical &&
    snapshot.closingDrawer === next.closingDrawer &&
    snapshot.closingThreadId === next.closingThreadId &&
    snapshot.closingWidth === next.closingWidth
  ) {
    return;
  }
  snapshot = next;
  emit();
}

function viewportWidth(): number {
  const rect = document.documentElement.getBoundingClientRect().width;
  return rect > 0 ? rect : window.innerWidth;
}

function canAttemptDesktopResize(): boolean {
  const chrome = getDesktopChrome();
  return (
    chrome.chrome !== "web" &&
    !chrome.maximized &&
    Boolean(window.__TAURI_INTERNALS__?.invoke) &&
    window.matchMedia("(min-width: 48rem)").matches
  );
}

function clearTimersAndListeners() {
  if (activeTimeout !== null) {
    window.clearTimeout(activeTimeout);
    activeTimeout = null;
  }
  if (activeResizeListener !== null) {
    window.removeEventListener("resize", activeResizeListener);
    activeResizeListener = null;
  }
}

function clearCssVars() {
  const root = document.documentElement;
  root.style.removeProperty(DRAWER_SPACE_VAR);
  root.style.removeProperty(SHELL_CLOSING_SPACE_VAR);
  delete root.dataset.drawerTransition;
}

function resetToIdle() {
  clearTimersAndListeners();
  clearCssVars();
  setSnapshot(IDLE);
}

function beginOpen() {
  const gen = ++generation;
  clearTimersAndListeners();
  if (!canAttemptDesktopResize()) {
    resetToIdle();
    return;
  }
  const dpr = window.devicePixelRatio || 1;
  const drawerWidth = usePrefs.getState().drawerWidth;
  const preservedBasePhysical =
    snapshot.phase === "closing" && snapshot.basePhysical !== null ? snapshot.basePhysical : null;
  const baseCss = preservedBasePhysical !== null ? preservedBasePhysical / dpr : viewportWidth();
  const basePhysical = preservedBasePhysical ?? Math.round(baseCss * dpr);
  const extraPhysical = Math.ceil(drawerWidth * dpr);

  const expansion = setPreviewWindowWidth(drawerWidth);
  if (!expansion) {
    resetToIdle();
    return;
  }

  // Keep the conversation column fixed at its pre-open width until the native window finishes widening.
  const root = document.documentElement;
  root.style.removeProperty(SHELL_CLOSING_SPACE_VAR);
  root.style.setProperty(DRAWER_SPACE_VAR, `max(0px, calc(100vw - ${baseCss}px))`);
  root.dataset.drawerTransition = "opening";

  setSnapshot({
    phase: "opening",
    basePhysical,
    expandedPhysical: null,
    closingDrawer: null,
    closingThreadId: null,
    closingWidth: null,
  });

  let targetPhysical: number | undefined;
  let resolvedBasePhysical = basePhysical;
  let sawBounceDip = false;
  let settleTimer: number | null = null;
  const clearSettle = () => {
    if (settleTimer !== null) {
      window.clearTimeout(settleTimer);
      settleTimer = null;
    }
  };
  const finish = (expandedPhysical: number | null) => {
    if (generation !== gen) return;
    clearSettle();
    clearTimersAndListeners();
    clearCssVars();
    setSnapshot({
      phase: "open",
      basePhysical: expandedPhysical !== null ? resolvedBasePhysical : null,
      expandedPhysical,
      closingDrawer: null,
      closingThreadId: null,
      closingWidth: null,
    });
  };
  const checkViewport = () => {
    if (generation !== gen || targetPhysical === undefined) return;
    const currentDpr = window.devicePixelRatio || 1;
    const currentPhysical = viewportWidth() * currentDpr;
    const atTarget = currentPhysical >= targetPhysical - Math.max(2, currentDpr);
    if (!atTarget) {
      sawBounceDip = true;
      clearSettle();
      return;
    }
    // When reopening while a prior async shrink is still in flight, keep the CSS space lock briefly
    // so an intermediate shrink frame cannot squeeze the conversation before the re-expand lands.
    if (preservedBasePhysical !== null && !sawBounceDip) {
      if (settleTimer === null) {
        settleTimer = window.setTimeout(() => finish(targetPhysical ?? null), 120);
      }
      return;
    }
    finish(targetPhysical);
  };
  activeResizeListener = checkViewport;
  window.addEventListener("resize", checkViewport);
  activeTimeout = window.setTimeout(() => {
    finish(targetPhysical ?? null);
  }, 500);

  void expansion.then((width) => {
    if (generation !== gen) return;
    if (width === undefined) {
      finish(null);
      return;
    }
    targetPhysical = width;
    if (preservedBasePhysical === null) {
      resolvedBasePhysical = Math.max(0, width - extraPhysical);
      if (snapshot.phase === "opening") {
        snapshot = { ...snapshot, basePhysical: resolvedBasePhysical, expandedPhysical: width };
      }
    }
    checkViewport();
  });
}

function beginClose(
  closingDrawer: RightDrawer | null,
  closingThreadId: string | null,
  nextRouteThreadId: string | null,
) {
  const gen = ++generation;
  clearTimersAndListeners();

  const dpr = window.devicePixelRatio || 1;
  const currentCss = viewportWidth();
  const currentPhysical = Math.round(currentCss * dpr);
  const prevPhase = snapshot.phase;
  const prevBasePhysical = snapshot.basePhysical;
  const prevExpandedPhysical = snapshot.expandedPhysical;

  const desktopEligible =
    getDesktopChrome().chrome !== "web" &&
    !getDesktopChrome().maximized &&
    window.matchMedia("(min-width: 48rem)").matches;

  const isStillExpanded =
    desktopEligible &&
    prevBasePhysical !== null &&
    ((prevPhase === "open" &&
      prevExpandedPhysical !== null &&
      Math.abs(currentPhysical - prevExpandedPhysical) <= Math.ceil(dpr * 2)) ||
      (prevPhase === "opening" && currentPhysical > prevBasePhysical + Math.ceil(dpr)));

  const wasOpening = desktopEligible && prevBasePhysical !== null && prevPhase === "opening";
  const shrink = setPreviewWindowWidth(0);

  if ((!isStillExpanded && !wasOpening) || !shrink || prevBasePhysical === null) {
    resetToIdle();
    return;
  }

  const baseCss = prevBasePhysical / dpr;
  const holdDrawer =
    isStillExpanded &&
    closingDrawer !== null &&
    closingThreadId !== null &&
    closingThreadId === nextRouteThreadId;

  const root = document.documentElement;
  const spaceExpr = `max(0px, calc(100vw - ${baseCss}px))`;
  if (holdDrawer) {
    root.style.removeProperty(SHELL_CLOSING_SPACE_VAR);
    root.style.setProperty(DRAWER_SPACE_VAR, spaceExpr);
  } else {
    root.style.removeProperty(DRAWER_SPACE_VAR);
    root.style.setProperty(SHELL_CLOSING_SPACE_VAR, spaceExpr);
  }
  root.dataset.drawerTransition = "closing";

  setSnapshot({
    phase: "closing",
    basePhysical: prevBasePhysical,
    expandedPhysical: prevExpandedPhysical,
    closingDrawer: holdDrawer ? closingDrawer : null,
    closingThreadId: holdDrawer ? closingThreadId : null,
    closingWidth: holdDrawer ? usePrefs.getState().drawerWidth : null,
  });

  let targetPhysical: number | undefined;
  const finish = () => {
    if (generation !== gen) return;
    resetToIdle();
  };
  const checkViewport = () => {
    if (generation !== gen || targetPhysical === undefined) return;
    const currentDpr = window.devicePixelRatio || 1;
    if (viewportWidth() * currentDpr <= targetPhysical + Math.max(2, currentDpr)) {
      finish();
    }
  };
  activeResizeListener = checkViewport;
  window.addEventListener("resize", checkViewport);
  activeTimeout = window.setTimeout(finish, 350);

  void shrink.then((width) => {
    if (generation !== gen) return;
    if (width === undefined) {
      finish();
      return;
    }
    targetPhysical = width;
    const currentDpr = window.devicePixelRatio || 1;
    const exactExpr = `max(0px, calc(100vw - ${width / currentDpr}px))`;
    if (snapshot.closingDrawer !== null) {
      root.style.setProperty(DRAWER_SPACE_VAR, exactExpr);
    } else {
      root.style.setProperty(SHELL_CLOSING_SPACE_VAR, exactExpr);
    }
    checkViewport();
  });
}

function syncWithStore(storeState: ReturnType<typeof useStore.getState>) {
  const nextRouteThreadId = storeState.route.view === "thread" ? storeState.route.threadId : null;
  const nextDrawer = nextRouteThreadId !== null ? storeState.rightDrawer : null;
  const nextOpen = nextDrawer !== null;

  const wasOpen = prevOpen;
  const lastDrawer = prevDrawer;
  const lastRouteThreadId = prevRouteThreadId;
  prevOpen = nextOpen;
  prevDrawer = nextDrawer;
  prevRouteThreadId = nextRouteThreadId;

  if (!wasOpen && nextOpen) {
    beginOpen();
  } else if (wasOpen && !nextOpen) {
    beginClose(lastDrawer, lastRouteThreadId, nextRouteThreadId);
  } else if (!nextOpen && snapshot.phase === "closing" && snapshot.closingDrawer !== null && snapshot.closingThreadId !== nextRouteThreadId) {
    const dpr = window.devicePixelRatio || 1;
    const baseCss = (snapshot.basePhysical ?? Math.round(viewportWidth() * dpr)) / dpr;
    const root = document.documentElement;
    root.style.removeProperty(DRAWER_SPACE_VAR);
    root.style.setProperty(SHELL_CLOSING_SPACE_VAR, `max(0px, calc(100vw - ${baseCss}px))`);
    setSnapshot({
      ...snapshot,
      closingDrawer: null,
      closingThreadId: null,
      closingWidth: null,
    });
  }
}

function ensureSubscribed() {
  if (initialized || typeof window === "undefined") return;
  initialized = true;
  useStore.subscribe(syncWithStore);
}

// Subscribe at module load so CSS variables and native IPC run synchronously before React commits.
ensureSubscribed();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot() {
  return snapshot;
}

export function useDrawerExpansion() {
  useLayoutEffect(() => {
    ensureSubscribed();
    syncWithStore(useStore.getState());
    return () => {
      if (snapshot.phase !== "idle") {
        generation += 1;
        resetToIdle();
        prevOpen = false;
        prevDrawer = null;
        prevRouteThreadId = null;
        void setPreviewWindowWidth(0);
      }
    };
  }, []);
}

export function useClosingDrawer(routeThreadId: string | null): { drawer: RightDrawer; width: number } | null {
  const current = useSyncExternalStore(subscribe, getSnapshot);
  if (
    current.phase === "closing" &&
    current.closingDrawer !== null &&
    current.closingThreadId !== null &&
    current.closingThreadId === routeThreadId
  ) {
    return { drawer: current.closingDrawer, width: current.closingWidth ?? usePrefs.getState().drawerWidth };
  }
  return null;
}

export function useDrawerOccupyingSpace(routeThreadId: string | null): boolean {
  const current = useSyncExternalStore(subscribe, getSnapshot);
  return (
    current.phase === "closing" &&
    current.closingDrawer !== null &&
    current.closingThreadId !== null &&
    current.closingThreadId === routeThreadId
  );
}
