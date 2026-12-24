import { useSyncExternalStore } from "react";
import { client } from "~/api/client";
import type { ImagePreviewFailure } from "~/api/protocol";
import { base64Image, IMAGE_BYTES, ImageReadError, type ImageSource, networkImage } from "./imageSource";

export type Ready = { blob: Blob; url: string; hostEpoch?: number };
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
  started: () => boolean; host: boolean; disposed?: boolean; cleanup?: ReturnType<typeof setTimeout>;
}
let hostEpoch = 0;
const subscribers = new Set<() => void>();
const subscribe = (listener: () => void) => { subscribers.add(listener); return () => { subscribers.delete(listener); }; };
export const currentHostImageEpoch = () => hostEpoch;
export const useHostImageEpoch = () => useSyncExternalStore(subscribe, currentHostImageEpoch, () => 0);

export function imageKey(source: ImageSource | null, epoch = hostEpoch): string | null {
  return !source ? null : source.kind === "host" ? JSON.stringify(["host", epoch, source.threadId, source.identity]) :
    source.kind === "data" ? source.value : source.url;
}
const active = new Map<string, Entry>();
const pending = new Set<() => void>();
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

async function bounded<T>(signal: AbortSignal, work: () => Promise<T>) {
  if (signal.aborted) throw Error("Cancelled");
  if (running >= 3) await new Promise<void>((resolve, reject) => {
    const start = () => { signal.removeEventListener("abort", cancel); running++; resolve(); };
    const cancel = () => { pending.delete(start); reject(Error("Cancelled")); };
    pending.add(start);
    signal.addEventListener("abort", cancel, {once: true});
  });
  else running++;
  try {
    if (signal.aborted) throw Error("Cancelled");
    return await work();
  } finally {
    running--;
    const next = pending.values().next().value;
    if (next) { pending.delete(next); next(); }
  }
}

export function acquireImage(source: ImageSource, retry = false) {
  const key = imageKey(source)!;
  let entry = active.get(key);
  if (retry && entry) {
    // Keep other mounted callers' URLs alive until they release their handles.
    active.delete(key);
    if (!entry.users) dispose(key, entry);
    entry = undefined;
  }
  if (!entry) {
    const abort = new AbortController();
    let started = false;
    const epoch = source.kind === "host" ? hostEpoch : undefined;
    const ready = bounded(abort.signal, async () => {
      started = true;
      let blob: Blob;
      if (source.kind === "host") {
        const result = await client().request("imagePreview.read", { threadId: source.threadId, path: source.path });
        if (result.status === "unavailable") throw new ImageReadError(result.reason);
        const {content, sizeBytes} = result.file;
        if (sizeBytes > IMAGE_BYTES) throw new ImageReadError("too_large");
        if (content.kind !== "image") throw new ImageReadError("unsupported");
        if (abort.signal.aborted) throw Error("Cancelled");
        try { blob = base64Image("data:" + content.mimeType + ";base64," + content.base64); }
        catch (error) { throw new ImageReadError(error instanceof ImageReadError ? error.reason : "unsupported"); }
        if (sizeBytes !== blob.size) throw new ImageReadError("read_failed");
      } else if (source.kind === "data") {
        try { blob = base64Image(source.value); }
        catch (error) { throw new ImageReadError(error instanceof ImageReadError ? error.reason : "unsupported"); }
      } else {
        const timeout = setTimeout(() => abort.abort(), 20000);
        try { blob = await networkImage(source.url, abort.signal); }
        finally { clearTimeout(timeout); }
      }
      if (abort.signal.aborted || (epoch !== undefined && epoch !== hostEpoch)) throw Error("Cancelled");
      return { blob, url: URL.createObjectURL(blob), hostEpoch: epoch };
    });
    entry = { users: 0, ready, abort, started: () => started, host: source.kind === "host" };
    active.set(key, entry);
  }
  const held = entry;
  if (held.cleanup !== undefined) { clearTimeout(held.cleanup); held.cleanup = undefined; }
  held.users++;
  return { ready: held.ready, release() {
    if (--held.users || held.disposed) return;
    // A restored turn can be re-mounted once as host metadata arrives. Coalesce this short
    // handoff without keeping a disk cache. Queued, unstarted work is cancelled immediately.
    if (held.started()) held.cleanup = setTimeout(() => dispose(key, held), 350); else dispose(key, held);
  }};
}
