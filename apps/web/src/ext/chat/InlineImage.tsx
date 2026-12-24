import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";
import { useT } from "~/i18n";
import { actions } from "~/state/store";
import type { ImageSource } from "./imageSource";
import { acquireImage, imageKey, type Ready } from "./inlineImageResource";

export function InlineImage({ source, alt, name, streaming, caption, failureAction }: {
  source: ImageSource | null; alt: string; name: string; streaming: boolean; caption: ReactNode; failureAction?: ReactNode;
}) {
  const t = useT();
  const host = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(false);
  const [result, setResult] = useState<Ready | "error" | null>(null);
  const [height, setHeight] = useState(0);
  const key = imageKey(source);
  const acquireCurrent = useEffectEvent(() => source && acquireImage(source));
  // Timeline deliberately disables the browser's scroll anchoring. If a late thumbnail grows
  // wholly above the reader, compensate that change only; never drag a visible image or
  // interfere with Timeline's follow-bottom behavior.
  useEffect(() => {
    const node = host.current;
    const scroller = node?.closest<HTMLElement>(".overflow-y-auto");
    if (!node || !scroller || typeof ResizeObserver === "undefined") return;
    let previous = node.getBoundingClientRect().height;
    const observer = new ResizeObserver(() => {
      const r = node.getBoundingClientRect();
      const delta = r.height - previous;
      const oldBottom = r.top + previous;
      previous = r.height;
      if (Math.abs(delta) < 1 || oldBottom > scroller.getBoundingClientRect().top + 1 ||
          scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 12) return;
      scroller.scrollTop += delta;
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const node = host.current;
    if (!node || !key || streaming) { setNear(false); return; }
    if (typeof IntersectionObserver === "undefined") return; // No eager scan of restored history.
    const observer = new IntersectionObserver(([entry]) => setNear(!!entry?.isIntersecting),
      { root: node.closest(".overflow-y-auto"), rootMargin: near ? "900px" : "260px" });
    observer.observe(node);
    // Avoid repeatedly evicting/reloading a nearby image as its neighbors acquire dimensions.
    return () => observer.disconnect();
  }, [key, streaming, near]);
  useEffect(() => {
    setResult(null);
    if (!near || !key || streaming) return;
    let current = true;
    const handle = acquireCurrent();
    if (!handle) return;
    void handle.ready.then(value => { if (current) setResult(value); }, () => { if (current) setResult("error"); });
    return () => { current = false; handle.release(); };
  }, [near, key, streaming]);
  const image = source && result && result !== "error" ? result : null;
  return <span ref={host} className="my-2 block min-w-0 max-w-full" data-inline-image="">
    {image ? <button type="button" className="block max-w-full cursor-zoom-in rounded-lg text-start focus-visible:ring-2 focus-visible:ring-ring"
      aria-label={t("image.expand") + ": " + (alt || name)} onClick={() => actions.openLightbox({
        src: URL.createObjectURL(image.blob), alt: alt || name, filename: name, revokeOnClose: true,
      })}>
      <img src={image.url} alt={alt} decoding="async" onError={() => setResult("error")}
        onLoad={(event) => setHeight(Math.ceil(event.currentTarget.getBoundingClientRect().height))}
        className="block h-auto max-h-[min(400px,62vh)] w-auto max-w-full rounded-lg border object-contain" />
    </button> : <span className="block text-xs text-muted-foreground" style={height ? { height } : undefined}>
      {!source || result === "error" || typeof IntersectionObserver === "undefined" ? t("inlineImage.failed") : t("common.loading")}
      {!source || result === "error" ? failureAction : null}
    </span>}
    <span className="mt-1 block max-w-full text-xs break-words text-muted-foreground [overflow-wrap:anywhere]">{caption}</span>
  </span>;
}
