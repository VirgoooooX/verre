import type { ArtifactImageGrant } from "~/api/protocol";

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
  return EXT.test(decoded(raw.replace(/#L\d.*$/, "")));
}

function slash(s: string) { return s.replaceAll("\\", "/"); }
function inside(path: string, root: string, windows: boolean) {
  const a = windows ? path.toLowerCase() : path;
  const b = windows ? root.toLowerCase() : root;
  return a === b || a.startsWith(b + "/");
}
function localAbsolute(s: string) {
  return !s.startsWith("//") && (/^[A-Za-z]:\//.test(s) || (s.startsWith("/") && !/^\/[A-Za-z]:/.test(s)));
}

/** A thread's recorded cwd is trusted, a model-supplied path is not. A parent is eligible only if
 * it is a registered project containing that same cwd; an unrelated project never becomes an
 * automatic read root. A genuine user click may name an independently registered project. */
export function workspaceTarget(path: string, cwd: string | null, projects: readonly {path: string}[], userClick = false) {
  let file = slash(path);
  const base = slash(cwd ?? "").replace(/\/+$/, "");
  if (!file || file.length > MAX_URL || INVALID.test(file) || file.startsWith("//") || file.startsWith("~")) return null;
  const abs = localAbsolute(file);
  const windows = /^[a-z]:/i.test(abs ? file : base);
  if (!abs && (!localAbsolute(base) || /^[a-z]+:/i.test(file))) return null;
  if (!userClick && (!base || !localAbsolute(base))) return null;
  // Reject any special/device/stream path component before it can be collapsed away.
  const parts = file.replace(/^[a-z]:\//i, "").split("/");
  if (parts.some((part) => /[:*?"<>|]/.test(part) || (part !== "." && part !== ".." && (/[. ]$/.test(part) || /^\.git$/i.test(part))))) return null;
  if (!abs) file = base + "/" + file;
  const prefix = /^[a-z]:\//i.test(file) ? file.slice(0, 3) : "/";
  const normalized: string[] = [];
  for (const part of file.slice(prefix.length).split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") { if (!normalized.length) return null; normalized.pop(); }
    else normalized.push(part);
  }
  const full = prefix + normalized.join("/");
  const roots = [base, ...projects.map((project) => slash(project.path).replace(/\/+$/, ""))]
    .filter((root) => root && localAbsolute(root) && (userClick || inside(base, root, windows)) && inside(full, root, windows))
    .sort((a, b) => b.length - a.length);
  const root = roots[0];
  if (!root || full.length <= root.length + 1) return null;
  const relative = full.slice(root.length + 1);
  if (!userClick && relative.split("/").some((part) => part.startsWith("."))) return null;
  return { cwd: root, path: relative };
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

export function imageArtifactCandidate(path: string, cwd: string | null, projects: readonly {path: string}[]) {
  const full = slash(path);
  const base = slash(cwd ?? "").replace(/\/+$/, "");
  const windows = /^[a-z]:/i.test(base);
  if (!localAbsolute(full) || !localAbsolute(base) || !EXT.test(full) || full.length > MAX_URL ||
      INVALID.test(full) || full.replace(/^[a-z]:\//i, "").split("/").some(p =>
        p.startsWith(".") || /[:*?"<>|]/.test(p) || /[. ]$/.test(p))) return null;
  const project = projects.filter(p => inside(base, slash(p.path).replace(/\/+$/, ""), windows))
    .sort((a, b) => b.path.length - a.path.length)[0]?.path;
  if (!project || workspaceTarget(path, cwd, projects)) return null;
  const parent = full.slice(0, full.lastIndexOf("/"));
  // A named folder immediately under Desktop/Downloads/Documents/Pictures is usually
  // the output collection, not a single iteration. Still show the exact scope for approval.
  const container = /\/(?:desktop|downloads|documents|pictures)\/[^/]+/i.exec(parent);
  const directory = container ? parent.slice(0, container.index + container[0].length) : parent;
  return { project, path: full, directory };
}

export function approvedImageArtifact(path: string, cwd: string | null, projects: readonly {path: string}[], grants: readonly ArtifactImageGrant[]) {
  const target = imageArtifactCandidate(path, cwd, projects);
  if (!target) return null;
  const windows = /^[a-z]:/i.test(target.path);
  return grants.some(g => g.project === target.project && inside(target.path, slash(g.directory).replace(/\/+$/, ""), windows))
    ? { kind: "artifact" as const, project: target.project, path: target.path } : null;
}

/** The host is the only authority for a native runtime directory. This candidate
 * passes a real timeline member and a syntactically local raster path, never a
 * provider inferred from the reply. Unknown providers/paths are rejected by the host. */
export function nativeImageCandidate(path: string, threadId: string | null) {
  const full = slash(path);
  if (!threadId || !localAbsolute(full) || full.length > MAX_URL || INVALID.test(full) || !EXT.test(full) ||
      full.replace(/^[a-z]:\//i, "").split("/").some(p => p === "." || p === ".." || /[:*?"<>|]/.test(p) || /[. ]$/.test(p))) return null;
  return {kind: "native" as const, threadId, path: full};
}

export type ImageSource =
  | { kind: "native"; threadId: string; path: string }
  | { kind: "artifact"; project: string; path: string }
  | { kind: "local"; cwd: string; path: string }
  | { kind: "network"; url: string }
  | { kind: "data"; value: string };
export function sourceFor(raw: string, localPath: string | null, cwd: string | null, projects: readonly {path: string}[], grants: readonly ArtifactImageGrant[] = [], threadId: string | null = null): ImageSource | null {
  if (/^data:/i.test(raw)) return raw.length <= Math.ceil(IMAGE_BYTES / 3) * 4 + 48 && DATA_HEADER.test(raw) ? { kind: "data", value: raw } : null;
  if (/^https?:/i.test(raw)) {
    const url = publicImageUrl(raw);
    if (url && /\.svgz?$/i.test(decoded(new URL(url).pathname))) return null;
    return url ? { kind: "network", url } : null;
  }
  if (!localPath || !EXT.test(localPath)) return null;
  const target = workspaceTarget(localPath, cwd, projects);
  return target ? { kind: "local", ...target } : approvedImageArtifact(localPath, cwd, projects, grants) ?? nativeImageCandidate(localPath, threadId);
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
  if (!MIME.test(mime) || !bytes.length || bytes.length > IMAGE_BYTES || rasterType(bytes) !== mime) throw Error("Invalid raster image");
  return new Blob([bytes], { type: mime });
}
export function base64Image(value: string) {
  const header = DATA_HEADER.exec(value);
  if (!header || value.length > header[0].length + Math.ceil(IMAGE_BYTES / 3) * 4) throw Error("Invalid image data");
  const data = value.slice(header[0].length);
  if (!data || data.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(data)) throw Error("Invalid image data");
  const decoded = atob(data);
  if (decoded.length > IMAGE_BYTES) throw Error("Image too large");
  const bytes = Uint8Array.from(decoded, (s) => s.charCodeAt(0));
  return checkedBlob(bytes, header[1]!);
}

export async function networkImage(url: string, signal: AbortSignal): Promise<Blob> {
  if (!publicImageUrl(url)) throw Error("Unsupported network image");
  const response = await fetch(url, { mode: "cors", credentials: "omit", referrerPolicy: "no-referrer",
    redirect: "error", cache: "no-store", signal });
  const type = mimeName(response.headers.get("content-type")?.split(";")[0]?.trim() ?? "");
  const body = response.body;
  if (!response.ok || !body || !MIME.test(type) || Number(response.headers.get("content-length")) > IMAGE_BYTES) {
    await body?.cancel(); throw Error("Unsupported image response");
  }
  const reader = body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > IMAGE_BYTES) { await reader.cancel(); throw Error("Image too large"); }
      chunks.push(new Uint8Array(value));
    }
  } finally { reader.releaseLock(); }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
  return checkedBlob(result, type);
}
