import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";
import { useT } from "~/i18n";
import type { ImagePreviewFailure } from "~/api/protocol";
import { actions, useStore } from "~/state/store";
import type { ImageSource } from "./imageSource";
import { acquireImage, imageKey, imageFailure, imageFailureKey, currentHostImageEpoch, useHostImageEpoch, type Ready } from "./inlineImageResource";

export function InlineImage({ source, alt, name, streaming, caption, unavailable }: {
  source: ImageSource | null; alt: string; name: string; streaming: boolean; caption: ReactNode; unavailable?: ImagePreviewFailure;
}) {
  const t = useT();
  const host = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(false);
  const [result, setResult] = useState<{key: string; ready?: Ready; failure?: ImagePreviewFailure} | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [height, setHeight] = useState(0);
  const epoch = useHostImageEpoch();
  const connection = useStore(s => s.connection);
  const key = imageKey(source, epoch);
  const online = source?.kind !== "host" || connection === undefined || connection === "open";
  const retried = useRef(0);
  const acquireCurrent = useEffectEvent(() => {
    const retry = attempt !== retried.current;
    retried.current = attempt;
    return source && acquireImage(source, retry);
  });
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
    if (!near || !key || streaming || !online) return;
    let current = true;
    const handle = acquireCurrent();
    if (!handle) return;
    void handle.ready.then(value => { if (current) setResult({key, ready: value}); }, error => { if (current) setResult({key, failure: imageFailure(error)}); });
    return () => { current = false; handle.release(); };
  }, [near, key, streaming, attempt, online]);
  const currentResult = online && result?.key === key ? result : null;
  const image = currentResult?.ready;
  const failure = !source ? unavailable ?? "unsupported" : currentResult?.failure ??
    (!online || typeof IntersectionObserver === "undefined" ? "read_failed" : undefined);
  return <span ref={host} className="my-2 block min-w-0 max-w-full" data-inline-image="" data-image-alt={alt} data-image-reason={failure}>
    {image ? <button type="button" className="block max-w-full cursor-zoom-in rounded-lg text-start focus-visible:ring-2 focus-visible:ring-ring"
      aria-label={t("image.expand") + ": " + (alt || name)} onClick={() => {
        if (image.hostEpoch !== undefined && image.hostEpoch !== currentHostImageEpoch()) return;
        actions.openLightbox({src: URL.createObjectURL(image.blob), alt: alt || name, filename: name,
          revokeOnClose: true, hostImageEpoch: image.hostEpoch, originalSource: source?.kind === "host" && !/\.avif$/i.test(source.path) ? source : undefined});
      }}>
      <img src={image.url} alt={alt} decoding="async" onError={() => key && setResult({key, failure: "unsupported"})}
        onLoad={(event) => setHeight(Math.ceil(event.currentTarget.getBoundingClientRect().height))}
        className="block h-auto max-h-[min(400px,62vh)] w-auto max-w-full rounded-lg border object-contain" />
    </button> : <span className="block text-xs text-muted-foreground" style={height ? { height } : undefined}>
      {failure ? t(imageFailureKey(failure)) : t("common.loading")}
      {failure && source && <button type="button" className="ms-2 cursor-pointer text-foreground underline underline-offset-2"
        onClick={() => { setNear(true); setAttempt(n => n + 1); }}>{t("common.retry")}</button>}
    </span>}
    <span className="mt-1 block max-w-full text-xs break-words text-muted-foreground [overflow-wrap:anywhere]">{caption}</span>
  </span>;
}
