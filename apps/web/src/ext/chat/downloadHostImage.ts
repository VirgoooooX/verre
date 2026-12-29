import { getSession } from "~/api/session";
import { getDesktopChrome } from "~/lib/desktopChrome";
import { saveBrowserBlob, sanitizeFilename } from "~/lib/download";
import { ImageReadError, type ImageSource } from "./imageSource";

export const HOST_DOWNLOAD_BYTES = 64 * 1024 * 1024;
type HostSource = Extract<ImageSource, {kind:"host"}>;
type SaveHandle = {createWritable(): Promise<WritableStream<Uint8Array>>};
type Picker = (options: {suggestedName: string}) => Promise<SaveHandle>;

export async function downloadHostImage(source: HostSource, filename: string, expectedSha256: string, signal: AbortSignal) {
  if (!/^[a-f0-9]{64}$/.test(expectedSha256)) throw new ImageReadError("read_failed");
  filename = sanitizeFilename(filename);
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (invoke && getDesktopChrome().embeddedCore === true) {
    if (signal.aborted) throw Error("Cancelled");
    return await invoke("save_original_image", {threadId:source.threadId, path:source.path, filename, expectedSha256}) as boolean;
  }

  // The native file picker requires the user's transient click activation.
  const picker = (window as Window & {showSaveFilePicker?: Picker}).showSaveFilePicker;
  let handle: SaveHandle | undefined;
  if (picker) {
    try { handle = await picker.call(window, {suggestedName: filename}); }
    catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return false;
      if (!(error instanceof DOMException && error.name === "SecurityError")) throw error;
    }
  }
  if (signal.aborted) throw Error("Cancelled");
  const session = getSession();
  const query = new URLSearchParams({threadId:source.threadId,path:source.path,variant:"download",expectedSha256});
  const response = await fetch("/api/image-preview?" + query.toString(), {
    credentials:"same-origin", headers:session ? {authorization:"Bearer " + session} : {},
    signal, redirect:"error", cache:"no-store", referrerPolicy:"no-referrer",
  });
  const body = response.body;
  if (!response.ok || !body) {
    await body?.cancel();
    throw new ImageReadError("read_failed");
  }
  const expected = Number(response.headers.get("content-length"));
  if (expected > HOST_DOWNLOAD_BYTES || expected <= 0 || !Number.isSafeInteger(expected) ||
      response.headers.get("content-type")?.split(";")[0]?.trim() !== "application/octet-stream") {
    await body.cancel();
    throw new ImageReadError(expected > HOST_DOWNLOAD_BYTES ? "too_large" : "read_failed");
  }
  const reader = body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
  let size=0;
  try {
    if (handle) writer = (await handle.createWritable()).getWriter();
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      if (signal.aborted) throw Error("Cancelled");
      size += value.byteLength;
      if (size > expected || size > HOST_DOWNLOAD_BYTES) throw new ImageReadError("too_large");
      if (writer) await writer.write(value);
      else chunks.push(new Uint8Array(value));
    }
    if (size !== expected || signal.aborted) throw new ImageReadError("read_failed");
    if (writer) await writer.close();
    else saveBrowserBlob(filename,new Blob(chunks,{type:"application/octet-stream"}));
    return true;
  } catch (error) {
    await reader.cancel().catch(() => {});
    await writer?.abort().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
    writer?.releaseLock();
  }
}
