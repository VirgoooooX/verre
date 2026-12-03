import { type RefObject, useLayoutEffect } from "react";
import { setPreviewWindowWidth } from "~/lib/desktopChrome";
import { usePrefs } from "~/state/prefs";

const OPENING_SPACE = "--verre-drawer-opening-space";

export function useDrawerExpansion(shellRef: RefObject<HTMLDivElement | null>, open: boolean) {
  useLayoutEffect(() => {
    const shell = shellRef.current;
    if (!shell || !open || !window.matchMedia("(min-width: 48rem)").matches) return;
    const expansion = setPreviewWindowWidth(usePrefs.getState().drawerWidth);
    if (!expansion) return;

    // The native resize and the WebView's new viewport can arrive in either order.
    shell.style.setProperty(OPENING_SPACE, `max(0px, calc(100vw - ${window.innerWidth}px))`);
    let expandedWidth: number | undefined;
    let opening = true;
    const finish = () => {
      if (!opening) return;
      opening = false;
      window.clearTimeout(timeout);
      window.removeEventListener("resize", checkViewport);
      shell.style.removeProperty(OPENING_SPACE);
    };
    const checkViewport = () => {
      if (expandedWidth !== undefined && (window.innerWidth + 1) * window.devicePixelRatio >= expandedWidth) finish();
    };
    const timeout = window.setTimeout(finish, 500);
    window.addEventListener("resize", checkViewport);
    void expansion.then((width) => {
      expandedWidth = width;
      if (width === undefined) finish();
      else checkViewport();
    });

    return () => {
      finish();
      void setPreviewWindowWidth(0);
    };
  }, [open, shellRef]);
}
