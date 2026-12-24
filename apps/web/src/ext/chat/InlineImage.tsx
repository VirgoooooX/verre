import { type ReactNode, useEffect, useRef, useState } from "react";
import { client } from "~/api/client";
import { useT } from "~/i18n";
import { actions } from "~/state/store";
import { base64Image, IMAGE_BYTES, type ImageSource, networkImage } from "./imageSource";

type Ready = { blob: Blob; url: string };
interface Entry { users: number; abort: AbortController; ready: Promise<Ready> }
const active = new Map<string, Entry>();
const pending = new Set<() => void>();
let running = 0;
async function bounded<T>(signal: AbortSignal, work: () => Promise<T>) {
  if (running >= 3) await new Promise<void>((resolve, reject) => {
    const start = () => { signal.removeEventListener("abort", cancel); resolve(); };
    const cancel = () => { pending.delete(start); reject(Error("Cancelled")); };
    pending.add(start);
    signal.addEventListener("abort", cancel, {once: true});
  });
  running++;
  try {
    if (signal.aborted) throw Error("Cancelled");
    return await work();
  } finally {
    running--;
    const next = pending.values().next().value;
    if (next) { pending.delete(next); next(); }
  }
}
function acquire(key: string, source: ImageSource) {
  let entry = active.get(key);
  if (!entry) {
    const abort = new AbortController();
    const ready = bounded(abort.signal, async () => {
      let blob: Blob;
      if (source.kind === "local") {
        const {content, sizeBytes} = await client().request("workspace.readFile", { cwd: source.cwd, path: source.path, workspaceOnly: true });
        if (content.kind !== "image" || sizeBytes > IMAGE_BYTES || abort.signal.aborted) throw Error("Unavailable");
        blob = base64Image("data:" + content.mimeType + ";base64," + content.base64);
        if (sizeBytes !== blob.size) throw Error("Incomplete image");
      } else if (source.kind === "data") {
        blob = base64Image(source.value);
      } else {
        const timeout = setTimeout(() => abort.abort(), 20000);
        try { blob = await networkImage(source.url, abort.signal); }
        finally { clearTimeout(timeout); }
      }
      if (abort.signal.aborted) throw Error("Cancelled");
      return { blob, url: URL.createObjectURL(blob) };
    });
    entry = { users: 0, ready, abort };
    active.set(key, entry);
  }
  const held = entry;
  held.users++;
  return { ready: held.ready, release() {
    if (--held.users) return;
    active.delete(key);
    held.abort.abort();
    void held.ready.then(({url}) => URL.revokeObjectURL(url), () => {});
  }};
}

export function InlineImage({ source, alt, name, streaming, caption }: {
  source: ImageSource | null; alt: string; name: string; streaming: boolean; caption: ReactNode;
}) {
  const t = useT();
  const host = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(false);
  const [result, setResult] = useState<Ready | "error" | null>(null);
  const [height, setHeight] = useState(0);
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
    if (!node || !source || streaming) { setNear(false); return; }
    if (typeof IntersectionObserver === "undefined") return; // No eager scan of restored history.
    const observer = new IntersectionObserver(([entry]) => setNear(!!entry?.isIntersecting),
      { root: node.closest(".overflow-y-auto"), rootMargin: near ? "900px" : "260px" });
    observer.observe(node);
    // Avoid repeatedly evicting/reloading a nearby image as its neighbors acquire dimensions.
    return () => observer.disconnect();
  }, [source, streaming, near]);
  useEffect(() => {
    setResult(null);
    if (!near || !source || streaming) return;
    let current = true;
    const key = source.kind === "local" ? JSON.stringify([source.cwd, source.path]) : source.kind === "data" ? source.value : source.url;
    const handle = acquire(key, source);
    void handle.ready.then(value => { if (current) setResult(value); }, () => { if (current) setResult("error"); });
    return () => { current = false; handle.release(); };
  }, [near, source, streaming]);
  const image = result && result !== "error" ? result : null;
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
    </span>}
    <span className="mt-1 block max-w-full text-xs break-words text-muted-foreground [overflow-wrap:anywhere]">{caption}</span>
  </span>;
}
