import { client } from "~/api/client";
import { base64Image, IMAGE_BYTES, type ImageSource, networkImage } from "./imageSource";

export type Ready = { blob: Blob; url: string };
interface Entry {
  users: number; abort: AbortController; ready: Promise<Ready>;
  started: () => boolean; cleanup?: ReturnType<typeof setTimeout>;
}
export function imageKey(source: ImageSource | null): string | null {
  return !source ? null : source.kind === "local" ? JSON.stringify([source.cwd, source.path]) :
    source.kind === "artifact" ? JSON.stringify(["artifact", source.project, source.path]) :
    source.kind === "native" ? JSON.stringify(["native", source.threadId, source.path]) :
    source.kind === "data" ? source.value : source.url;
}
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
export function acquireImage(source: ImageSource) {
  const key = imageKey(source)!;
  let entry = active.get(key);
  if (!entry) {
    const abort = new AbortController();
    let started = false;
    const ready = bounded(abort.signal, async () => {
      started = true;
      let blob: Blob;
      if (source.kind === "local" || source.kind === "artifact" || source.kind === "native") {
        const {content, sizeBytes} = source.kind === "artifact"
          ? await client().request("artifactImages.read", { project: source.project, path: source.path })
          : source.kind === "native"
          ? await client().request("artifactImages.native", { threadId: source.threadId, path: source.path })
          : await client().request("workspace.readFile", { cwd: source.cwd, path: source.path, workspaceOnly: true });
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
    entry = { users: 0, ready, abort, started: () => started };
    active.set(key, entry);
  }
  const held = entry;
  if (held.cleanup !== undefined) { clearTimeout(held.cleanup); held.cleanup = undefined; }
  held.users++;
  return { ready: held.ready, release() {
    if (--held.users) return;
    const dispose = () => {
      if (held.users || active.get(key) !== held) return;
      active.delete(key);
      held.abort.abort();
      void held.ready.then(({url}) => URL.revokeObjectURL(url), () => {});
    };
    // A restored turn can be re-mounted once as host metadata arrives. Coalesce this short
    // handoff without keeping a disk cache. Queued, unstarted work is cancelled immediately.
    if (held.started()) held.cleanup = setTimeout(dispose, 350); else dispose();
  }};
}
