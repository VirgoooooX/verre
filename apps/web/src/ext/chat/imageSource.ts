import type { ImagePreviewFailure } from "~/api/protocol";

export class ImageReadError extends Error {
  constructor(readonly reason: ImagePreviewFailure) { super(reason); }
}

const EXT = /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i;
const MIME = /^(?:image\/(?:png|jpeg|webp|gif|bmp|avif))$/;
export const IMAGE_BYTES = 4 * 1024 * 1024;
const INVALID = /[\u0000-\u001f\u007f]/;
const MAX_URL = 8192;
const DATA_HEADER = /^data:(image\/(?:png|jpeg|jpg|webp|gif|bmp|avif));base64,/i;

export function decoded(value: string) {
  try { return decodeURIComponent(value); } catch { return value; }
}

export function isImageAddress(raw: string) {
  if (/^data:/i.test(raw)) return /^data:image\//i.test(raw);
  if (raw.length > MAX_URL) return false;
  if (/^https?:\/\//i.test(raw)) {
    try { return EXT.test(decoded(new URL(raw).pathname)); } catch { return false; }
  }
  return EXT.test(decoded(/^file:/i.test(raw) ? raw.split(/[?#]/, 1)[0]! : raw.replace(/#L\d.*$/, "")));
}

export function publicImageUrl(raw: string): string | null {
  if (!/^https:\/\//i.test(raw) || raw.length > MAX_URL || INVALID.test(raw) || /\\/.test(raw)) return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443") ||
    host.includes(":") || /^[\d.]+$/.test(host) || !host.includes(".") ||
    /(?:^|\.)(?:localhost|local|internal|intranet|lan|home|test|invalid|alt|onion)$/.test(host) || host.endsWith(".home.arpa") ||
    (typeof location !== "undefined" && u.origin === location.origin)) return null;
  return u.href;
}

export type ImagePathContext = { cwd?: string | null; home?: string; windows?: boolean };

/** Identity only: never use the normalized spelling for an I/O request or an access decision.
 * Keep ambiguous and traversal spellings distinct; the host verifies the original path. */
export function pathIdentity(path: string, {cwd, home, windows}: ImagePathContext = {}) {
  const win = windows ?? /^[a-z]:[\\/]/i.test(cwd ?? path);
  const separators = (p: string) => win ? p.replaceAll("\\", "/") : p;
  let value = separators(path);
  if (value.startsWith("//") || INVALID.test(value) || value.split("/").includes("..") ||
      (win && /^[a-z]:(?!\/)/i.test(value))) return path;
  if (value.startsWith("~/") && home) value = separators(home).replace(/\/+$/, "") + value.slice(1);
  else if (!value.startsWith("/") && !/^[a-z]:\//i.test(value) && cwd)
    value = separators(cwd).replace(/\/+$/, "") + "/" + value;
  value = value.replace(/(^|\/)\.(?=\/)/g, "$1").replace(/\/{2,}/g, "/");
  return win ? value.toLowerCase() : value;
}

export type ImageSource =
  | { kind: "host"; threadId: string; path: string; identity: string }
  | { kind: "network"; url: string }
  | { kind: "data"; value: string };

export function sourceFor(raw: string, localPath: string | null, threadId: string | null, context: ImagePathContext = {}): ImageSource | null {
  if (/^data:/i.test(raw)) return raw.length <= Math.ceil(IMAGE_BYTES / 3) * 4 + 48 && DATA_HEADER.test(raw) ? { kind: "data", value: raw } : null;
  if (/^https?:/i.test(raw)) {
    const url = publicImageUrl(raw);
    if (url && /\.svgz?$/i.test(decoded(new URL(url).pathname))) return null;
    return url ? { kind: "network", url } : null;
  }
  if (!localPath || !EXT.test(localPath) || !threadId) return null;
  // Even an unusual path belongs to the host resolver. It returns a structured denial
  // instead of the browser guessing whether a dot-directory or output is authorized.
  return { kind: "host", threadId, path: localPath, identity: pathIdentity(localPath, context) };
}

function mimeName(type: string) { return type.toLowerCase().replace(/^image\/jpg$/, "image/jpeg"); }
export function rasterType(bytes: Uint8Array): string | null {
  const ascii = (a: number, b: number) => String.fromCharCode(...bytes.subarray(a,b));
  if (bytes.length >= 8 && bytes[0] === 137 && ascii(1,8) === "PNG\r\n\x1a\n") return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (/^GIF8[79]a$/.test(ascii(0,6))) return "image/gif";
  if (ascii(0,4) === "RIFF" && ascii(8,12) === "WEBP") return "image/webp";
  if (bytes.length >= 26 && ascii(0,2) === "BM") return "image/bmp";
  if (ascii(4,8) === "ftyp") {
    const n = bytes[0]! * 2**24 + bytes[1]! * 65536 + bytes[2]! * 256 + bytes[3]!;
    if (n >= 16 && n <= bytes.length && n <= 256 && n % 4 === 0) {
      for (let i = 8; i+4 <= n; i += 4) if (i !== 12 && /^(avif|avis)$/.test(ascii(i,i+4))) return "image/avif";
    }
  }
  return null;
}
function checkedBlob(bytes: Uint8Array<ArrayBuffer>, type: string) {
  const mime = mimeName(type);
  if (bytes.length > IMAGE_BYTES) throw new ImageReadError("too_large");
  if (!MIME.test(mime) || !bytes.length || rasterType(bytes) !== mime) throw new ImageReadError("unsupported");
  return new Blob([bytes], { type: mime });
}
export function base64Image(value: string) {
  const header = DATA_HEADER.exec(value);
  if (!header) throw new ImageReadError("unsupported");
  if (value.length > header[0].length + Math.ceil(IMAGE_BYTES / 3) * 4) throw new ImageReadError("too_large");
  const data = value.slice(header[0].length);
  if (!data || data.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(data)) throw new ImageReadError("unsupported");
  const decoded = atob(data);
  if (decoded.length > IMAGE_BYTES) throw new ImageReadError("too_large");
  const bytes = Uint8Array.from(decoded, (s) => s.charCodeAt(0));
  return checkedBlob(bytes, header[1]!);
}

export async function networkImage(url: string, signal: AbortSignal): Promise<Blob> {
  if (!publicImageUrl(url)) throw new ImageReadError("unsafe");
  const response = await fetch(url, { mode: "cors", credentials: "omit", referrerPolicy: "no-referrer",
    redirect: "error", cache: "no-store", signal });
  const type = mimeName(response.headers.get("content-type")?.split(";")[0]?.trim() ?? "");
  const body = response.body;
  if (!response.ok || !body) { await body?.cancel(); throw new ImageReadError(response.status === 404 ? "missing" : "read_failed"); }
  if (Number(response.headers.get("content-length")) > IMAGE_BYTES) { await body.cancel(); throw new ImageReadError("too_large"); }
  if (!MIME.test(type)) { await body.cancel(); throw new ImageReadError("unsupported"); }
  const reader = body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > IMAGE_BYTES) { await reader.cancel(); throw new ImageReadError("too_large"); }
      chunks.push(new Uint8Array(value));
    }
  } finally { reader.releaseLock(); }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
  return checkedBlob(result, type);
}
