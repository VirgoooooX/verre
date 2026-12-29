import { client, isMock } from "~/api/client";
import { getSession } from "~/api/session";
import type { ImagePreviewFailure } from "~/api/protocol";
import { base64Image, ImageReadError, rasterType, type ImageSource } from "./imageSource";

export type HostImagePayload = {blob: Blob; converted: boolean; sourceSha256?: string};
export type ImageVariant = "thumbnail" | "original";
export const HOST_THUMBNAIL_BYTES = 1536 * 1024;
export const HOST_ORIGINAL_BYTES = 32 * 1024 * 1024;
const known = new Set<string>(["missing", "not_shared", "unsafe", "unsupported", "too_large", "read_failed", "source_unavailable"]);

export async function hostImage(source: Extract<ImageSource, {kind: "host"}>, variant: ImageVariant, signal: AbortSignal): Promise<HostImagePayload> {
  if (isMock || /\.avif$/i.test(source.path)) {
    const result = await client().request("imagePreview.read", {threadId: source.threadId, path: source.path});
    if (result.status === "unavailable") throw new ImageReadError(result.reason);
    const {content, sizeBytes} = result.file;
    if (content.kind !== "image") throw new ImageReadError("unsupported");
    const blob = base64Image("data:" + content.mimeType + ";base64," + content.base64);
    if (blob.size !== sizeBytes) throw new ImageReadError("read_failed");
    return {blob, converted: false};
  }
  const limit = variant === "thumbnail" ? HOST_THUMBNAIL_BYTES : HOST_ORIGINAL_BYTES;
  const query = new URLSearchParams({threadId: source.threadId, path: source.path, variant});
  const session = getSession();
  const response = await fetch("/api/image-preview?" + query.toString(), {
    credentials: "same-origin", headers: session ? {authorization: "Bearer " + session} : {},
    signal, redirect: "error", cache: "no-store", referrerPolicy: "no-referrer",
  });
  const body = response.body;
  if (!response.ok || !body) {
    await body?.cancel();
    const reason = response.headers.get("X-Verre-Image-Error");
    throw new ImageReadError(reason && known.has(reason) ? reason as ImagePreviewFailure : "read_failed");
  }
  if (Number(response.headers.get("content-length")) > limit) {
    await body.cancel();
    throw new ImageReadError("too_large");
  }
  const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
  const reader = body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw new ImageReadError("too_large"); }
      chunks.push(new Uint8Array(value));
    }
  } finally { reader.releaseLock(); }
  const blob = new Blob(chunks, {type});
  const signature = new Uint8Array(await blob.slice(0, 256).arrayBuffer());
  if (rasterType(signature) !== type) throw new ImageReadError("unsupported");
  if (signal.aborted) throw Error("Cancelled");
  const converted = variant === "original" && response.headers.get("x-verre-image-converted") === "true";
  const sourceSha256 = converted ? response.headers.get("x-verre-image-source-sha256") ?? undefined : undefined;
  if (converted && !/^[a-f0-9]{64}$/.test(sourceSha256 ?? "")) throw new ImageReadError("read_failed");
  return {blob, converted, sourceSha256};
}
