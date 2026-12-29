import { useSyncExternalStore } from "react";
import { hostImage, type ImageVariant } from "./hostImage";
import type { ImagePreviewFailure } from "~/api/protocol";
import { base64Image, ImageReadError, type ImageSource, networkImage } from "./imageSource";

export type Ready = { blob: Blob; url: string; hostEpoch?: number; converted?: boolean; sourceSha256?: string };
export function imageFailure(error: unknown): ImagePreviewFailure {
  return error instanceof ImageReadError ? error.reason : "read_failed";
}
const reasons = {
  missing: "inlineImage.missing", not_shared: "inlineImage.notShared",
  unsafe: "inlineImage.unsafe", unsupported: "inlineImage.unsupported",
  too_large: "inlineImage.tooLarge", read_failed: "inlineImage.failed",
  source_unavailable: "inlineImage.sourceUnavailable",
} as const satisfies Record<ImagePreviewFailure, string>;
export function imageFailureKey(reason: ImagePreviewFailure) { return reasons[reason] ?? reasons.read_failed; }

interface Entry {
  users: number; abort: AbortController; ready: Promise<Ready>;
  settled: () => boolean; host: boolean; disposed?: boolean; cleanup?: ReturnType<typeof setTimeout>;
}
let hostEpoch = 0;
const subscribers = new Set<() => void>();
const subscribe = (listener: () => void) => { subscribers.add(listener); return () => { subscribers.delete(listener); }; };
export const currentHostImageEpoch = () => hostEpoch;
export const useHostImageEpoch = () => useSyncExternalStore(subscribe, currentHostImageEpoch, () => 0);

export function imageKey(source: ImageSource | null, epoch = hostEpoch, variant: ImageVariant = "thumbnail"): string | null {
  return !source ? null : source.kind === "host" ? JSON.stringify(["host", epoch, source.threadId, source.identity, variant]) :
    source.kind === "data" ? source.value : source.url;
}
const active = new Map<string, Entry>();
const pending = new Set<() => void>();
const priority = new Set<() => void>();
let running = 0;
function dispose(key: string, entry: Entry) {
  if (entry.disposed) return;
  entry.disposed = true;
  if (entry.cleanup !== undefined) clearTimeout(entry.cleanup);
  if (active.get(key) === entry) active.delete(key);
  entry.abort.abort();
  void entry.ready.then(({url}) => URL.revokeObjectURL(url), () => {});
}

/** Permission or connection changes invalidate even mounted host images. New reads always
 * pass back through the host resolver; stale requests cannot reopen a lightbox. */
export function invalidateHostImages() {
  ++hostEpoch;
  for (const [key, entry] of active) if (entry.host) dispose(key, entry);
  subscribers.forEach(listener => listener());
}

async function bounded<T>(signal: AbortSignal, work: () => Promise<T>, urgent = false) {
  if (signal.aborted) throw Error("Cancelled");
  if (running >= 2) await new Promise<void>((resolve, reject) => {
    const queue = urgent ? priority : pending;
    const start = () => { signal.removeEventListener("abort", cancel); running++; resolve(); };
    const cancel = () => { queue.delete(start); reject(Error("Cancelled")); };
    queue.add(start);
    signal.addEventListener("abort", cancel, {once: true});
  });
  else running++;
  try {
    if (signal.aborted) throw Error("Cancelled");
    return await work();
  } finally {
    running--;
    const queue = priority.size ? priority : pending;
    const next = queue.values().next().value;
    if (next) { queue.delete(next); next(); }
  }
}

export function acquireImage(source: ImageSource, retry = false, variant: ImageVariant = "thumbnail") {
  const key = imageKey(source, hostEpoch, variant)!;
  let entry = active.get(key);
  if (retry && entry) {
    // Keep other mounted callers' URLs alive until they release their handles.
    active.delete(key);
    if (!entry.users) dispose(key, entry);
    entry = undefined;
  }
  if (!entry) {
    const abort = new AbortController();
    let settled = false;
    const epoch = source.kind === "host" ? hostEpoch : undefined;
    const ready = bounded(abort.signal, async () => {
      let blob: Blob;
      let converted = false;
      let sourceSha256: string | undefined;
      if (source.kind === "host") {
        const timeout = setTimeout(() => abort.abort(), variant === "original" ? 60000 : 30000);
        try { ({blob, converted, sourceSha256} = await hostImage(source, variant, abort.signal)); }
        finally { clearTimeout(timeout); }
      } else if (source.kind === "data") {
        try { blob = base64Image(source.value); }
        catch (error) { throw new ImageReadError(error instanceof ImageReadError ? error.reason : "unsupported"); }
      } else {
        const timeout = setTimeout(() => abort.abort(), 20000);
        try { blob = await networkImage(source.url, abort.signal); }
        finally { clearTimeout(timeout); }
      }
      if (abort.signal.aborted || (epoch !== undefined && epoch !== hostEpoch)) throw Error("Cancelled");
      return { blob, url: URL.createObjectURL(blob), hostEpoch: epoch, converted, sourceSha256 };
    }, variant === "original").finally(() => { settled = true; });
    entry = { users: 0, ready, abort, settled: () => settled, host: source.kind === "host" };
    active.set(key, entry);
  }
  const held = entry;
  if (held.cleanup !== undefined) { clearTimeout(held.cleanup); held.cleanup = undefined; }
  held.users++;
  return { ready: held.ready, release() {
    if (--held.users || held.disposed) return;
    // A restored turn can be re-mounted once as host metadata arrives. Coalesce this short
    // handoff without keeping a disk cache. Queued, unstarted work is cancelled immediately.
    if (held.settled() && variant !== "original") held.cleanup = setTimeout(() => dispose(key, held), 350); else dispose(key, held);
  }};
}
