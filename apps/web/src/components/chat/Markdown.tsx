import { CheckIcon, CodeIcon, CopyIcon, ExternalLinkIcon, EyeIcon, FolderOpenIcon, WrapTextIcon } from "lucide-react";
import { type Token, type Tokens, walkTokens } from "marked";
import { AutomationCard } from "~/ext/chat/AutomationCard";
import type { AutomationToken } from "~/ext/chat/automation";
import { InlineImage } from "~/ext/chat/InlineImage";
import { acquireImage, currentHostImageEpoch, imageFailure, imageFailureKey } from "~/ext/chat/inlineImageResource";
import { decoded, IMAGE_BYTES, isImageAddress, pathIdentity, sourceFor, type ImagePathContext, type ImageSource } from "~/ext/chat/imageSource";
import { createContext, Fragment, memo, type MouseEvent, type ReactNode, use, useMemo, useRef, useState } from "react";
import { useT } from "~/i18n";
import { type TableCopyFormat, copyTable } from "~/lib/markdownClipboard";
import { cn, copyText } from "~/lib/utils";
import { usePrefs } from "~/state/prefs";
import { actions, useIsLocalDesktop, useStore } from "~/state/store";
import { toast } from "~/state/toast";
import { ContextMenu, Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger, Tip } from "../ui/overlay";
import { useHighlighter } from "./highlight";
import { type CitationToken, type FileRefToken, isClosedFence, isMathCodeLang, lexMarkdown, type MathRenderFn, type MathToken, tokensContainMath, useMathRenderer, type VisualizationToken } from "./math";
import { MermaidBlock } from "./MermaidBlock";
import { useNativeImageThread, useThreadCwd } from "./threadContext";
import { Visualization } from "./Visualization";

function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const globalWrap = usePrefs((s) => s.codeWrap);
  const [wrapOverride, setWrapOverride] = useState<boolean | null>(null);
  const wrapped = wrapOverride ?? globalWrap;
  const highlight = useHighlighter();
  const html = useMemo(() => highlight?.(code, lang) ?? null, [highlight, code, lang]);
  return (
    <div className="chat-markdown-codeblock group/code relative" data-wrap={wrapped ? "true" : "false"}>
      <div className="flex h-8 items-center justify-between border-b ps-3 pe-1 text-muted-foreground text-xs select-none">
        <span className="font-mono">{lang || "text"}</span>
        <div className="flex items-center gap-0.5">
          <Tip label={wrapped ? t("code.unwrap") : t("code.wrap")}>
            <button
              type="button"
              aria-label={wrapped ? t("code.unwrap") : t("code.wrap")}
              aria-pressed={wrapped}
              onClick={() => setWrapOverride(!wrapped)}
              className={cn(
                "inline-flex size-6 cursor-pointer items-center justify-center rounded-md hover:bg-accent hover:opacity-100",
                wrapOverride !== null ? "bg-accent/70 text-foreground opacity-100" : "opacity-70",
              )}
            >
              <WrapTextIcon className="size-3.5" />
            </button>
          </Tip>
          <Tip label={copied ? t("common.copied") : t("common.copy")}>
            <button
              type="button"
              aria-label={t("common.copy")}
              onClick={() => {
                void copyText(code).then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1200);
                });
              }}
              className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md opacity-70 hover:bg-accent hover:opacity-100"
            >
              {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
            </button>
          </Tip>
        </div>
      </div>
      <pre>{html ? <code dangerouslySetInnerHTML={{ __html: html }} /> : <code>{code}</code>}</pre>
    </div>
  );
}

function MarkdownTable({ table, renderMath }: { table: Tokens.Table; renderMath: MathRenderFn | null }) {
  const t = useT();
  const tableRef = useRef<HTMLTableElement>(null);
  const [copied, setCopied] = useState(false);

  const handleCopy = (format: TableCopyFormat) => {
    const el = tableRef.current;
    if (!el) return;
    void copyTable(el, format).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  };

  return (
    <div className="group/table">
      <div className="chat-markdown-table">
        <table ref={tableRef}>
          <thead>
            <tr>
              {table.header.map((cell, cellIndex) => (
                <th key={cellIndex} style={{ textAlign: cell.align ?? undefined }}>
                  {inline(cell.tokens, renderMath)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((row, rowIndex) => (
              <tr key={rowIndex}>
                {row.map((cell, cellIndex) => (
                  <td key={cellIndex} style={{ textAlign: cell.align ?? undefined }}>
                    {inline(cell.tokens, renderMath)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="mt-0.5 flex justify-end select-none">
        <Menu>
          <Tip label={copied ? t("common.copied") : t("table.copy")}>
            <MenuTrigger
              aria-label={t("table.copy")}
              className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-60 transition-opacity hover:bg-accent hover:text-foreground hover:opacity-100 focus-visible:opacity-100 group-hover/table:opacity-100"
            >
              {copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
            </MenuTrigger>
          </Tip>
          <MenuPopup align="end" className="w-44">
            <MenuItem onClick={() => handleCopy("markdown")}>{t("table.copyMarkdown")}</MenuItem>
            <MenuItem onClick={() => handleCopy("csv")}>{t("table.copyCsv")}</MenuItem>
            <MenuItem onClick={() => handleCopy("html")}>{t("table.copyRich")}</MenuItem>
          </MenuPopup>
        </Menu>
      </div>
    </div>
  );
}

function safeHref(href: string) {
  return /^(https?:|mailto:|#)/i.test(href) ? href : undefined;
}

interface FileTarget {
  path: string;
  line?: number;
}

const WINDOWS_ABSOLUTE = /^[A-Za-z]:[\\/]/;
const WINDOWS_LINK_ROOT = /^\/(?=[A-Za-z]:[\\/])/;
const UNC_PATH = /^\\\\[^\\/\s]+[\\/]/;
const HOME_PATH = /^~[\\/]./;
const LINE_SUFFIX = /(?:#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?|:(\d+)(?::\d+)?(?:-\d+)?)$/;
const UNIX_ROOTS = new Set(["Users", "home", "usr", "opt", "etc", "var", "tmp", "private", "Volumes", "mnt", "root", "srv", "Applications", "Library", "nix", "bin", "sbin"]);
const DOMAIN_LIKE = /^(?:www\.|[\w-]+\.(?:com|org|net|io|dev|ai|app|co|sh)$)/i;
const RELATIVE_SEGMENT = /^[\w@.+\-()[\]]+$/;
const NO_PREVIEW = /\.(?:exe|msi|dll|dmg|appimage|so|dylib|pkg|deb|rpm|iso|zip|7z|gz|tar|rar)$/i;

function splitLine(value: string): FileTarget {
  const match = LINE_SUFFIX.exec(value);
  if (!match || match.index === 0) return { path: value };
  const line = Number(match[1] ?? match[2]);
  const path = value.slice(0, match.index);
  return line > 0 ? { path, line } : { path };
}

function hasExtension(name: string) {
  const ext = /\.([A-Za-z0-9]{1,12})$/.exec(name);
  return !!ext && /[A-Za-z]/.test(ext[1]!);
}

/** Files that are conventionally named without an extension. */
const PLAIN_FILE = /^(?:makefile|gnumakefile|dockerfile|containerfile|justfile|rakefile|gemfile|procfile|vagrantfile|brewfile|license|licence|readme|changelog|authors|copying|notice)$/i;

function looksLikeFile(name: string) {
  return hasExtension(name) || PLAIN_FILE.test(name);
}

function isAbsolutePath(path: string) {
  return WINDOWS_ABSOLUTE.test(path) || UNC_PATH.test(path) || HOME_PATH.test(path) || path.startsWith("/");
}

function safeDecode(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** A workspace-relative path that is clearly a file: separators, plain segments, a real extension. */
function isRelativeFile(path: string) {
  if (!/[\\/]/.test(path) || /^[@\-~]/.test(path)) return false;
  const segments = path.replace(/^\.{1,2}[\\/]/, "").split(/[\\/]/);
  if (segments.some((segment) => !RELATIVE_SEGMENT.test(segment))) return false;
  return looksLikeFile(segments.at(-1)!) && !DOMAIN_LIKE.test(segments[0]!);
}

/** An inline code span that names a local file or folder, with an optional `:line[:col]`. */
function codePath(text: string, hasCwd: boolean): FileTarget | null {
  const raw = text.trim();
  if (!raw || raw.length > 400 || /[\n<>"|*?`$]/.test(raw.replace(/^\\\\\?\\/, "")) || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return null;
  const target = splitLine(raw);
  const path = target.path;
  if (WINDOWS_ABSOLUTE.test(path) || UNC_PATH.test(path)) return path.length > 3 && !/\s-/.test(path) ? target : null;
  if (/\s/.test(path)) return null;
  if (HOME_PATH.test(path)) return target;
  if (path.startsWith("/")) {
    const segments = path.split("/").filter(Boolean);
    if (segments.length < 2) return null;
    return looksLikeFile(segments.at(-1)!) || UNIX_ROOTS.has(segments[0]!) ? target : null;
  }
  return hasCwd && (isRelativeFile(path) || PLAIN_FILE.test(path)) ? target : null;
}

/** A Markdown link target that points at a local file: `file://` URLs or scheme-less paths. */
function linkPath(href: string, hasCwd: boolean): FileTarget | null {
  const raw = href.trim();
  if (!raw || raw.startsWith("#") || raw.startsWith("//")) return null;
  if (/^file:/i.test(raw)) {
    let rest = raw.slice(5);
    let fragment = "";
    const hash = rest.indexOf("#");
    if (hash >= 0) {
      fragment = rest.slice(hash);
      rest = rest.slice(0, hash);
    }
    rest = rest.replace(/\?.*$/, "");
    if (rest.startsWith("//")) {
      rest = rest.slice(2);
      const slash = rest.indexOf("/");
      const host = slash < 0 ? rest : rest.slice(0, slash);
      const tail = slash < 0 ? "" : rest.slice(slash);
      rest = !host || host.toLowerCase() === "localhost" ? tail : `//${host}${tail}`;
    }
    let path = safeDecode(rest);
    if (/^\/[A-Za-z]:(?:[\\/]|$)/.test(path)) path = path.slice(1).replace(/\//g, "\\");
    else if (path.startsWith("//")) path = path.replace(/\//g, "\\");
    if (!path || path === "/") return null;
    const target = splitLine(/^#L\d/.test(fragment) ? path + fragment : path);
    return target.path ? target : null;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !WINDOWS_ABSOLUTE.test(raw)) return null;
  const target = splitLine(safeDecode(raw).replace(WINDOWS_LINK_ROOT, ""));
  if (isAbsolutePath(target.path)) return target.path.length > 1 ? target : null;
  if (!hasCwd) return null;
  const segments = target.path.replace(/^\.{1,2}[\\/]/, "").split(/[\\/]/);
  const last = segments.at(-1) ?? "";
  return looksLikeFile(last) || (segments.length > 1 && segments.slice(0, last ? undefined : -1).every((s) => RELATIVE_SEGMENT.test(s)))
    ? target
    : null;
}

function resolveHome(path: string, home: string | undefined) {
  if (!home || !/^~(?=[\\/]|$)/.test(path)) return path;
  const separator = home.includes("\\") ? "\\" : "/";
  return home.replace(/[\\/]+$/, "") + path.slice(1).replace(/[\\/]/g, separator);
}

const REMOTE_ARTIFACT_ROOTS = [
  ".gemini/antigravity-cli/brain",
  ".gemini/antigravity/brain",
  ".codex/plans",
  ".claude/plans",
];

function normalizeForMatch(value: string) {
  return value.replace(/\\/g, "/").replace(/^\/\/\?\/UNC\//i, "//").replace(/^\/\/\?\//, "");
}

function relativeUnderRoot(full: string, root: string, windows: boolean): string | null {
  if (!root || full.endsWith("/")) return null;
  const prefix = `${root}/`;
  const matched = windows ? full.toLowerCase().startsWith(prefix.toLowerCase()) : full.startsWith(prefix);
  if (!matched) return null;
  const relative = full.slice(prefix.length);
  return relative && !relative.split("/").includes("..") ? relative : null;
}

/** Converts an in-workspace path to a workspace-relative path for remote file previews. */
function relativeToWorkspace(targetPath: string, cwd: string, home: string | undefined): string | null {
  if (!isAbsolutePath(targetPath)) return /[\\/]$/.test(targetPath) ? null : targetPath;
  const root = normalizeForMatch(cwd).replace(/\/+$/, "");
  const full = normalizeForMatch(resolveHome(targetPath, home));
  const windows = WINDOWS_ABSOLUTE.test(root) || UNC_PATH.test(cwd) || WINDOWS_ABSOLUTE.test(full) || UNC_PATH.test(targetPath);
  return relativeUnderRoot(full, root, windows);
}

/** Allows remote read-only preview of agent plan/artifact files under the host's allowlisted roots. */
function remoteArtifactPath(targetPath: string, home: string | undefined): string | null {
  if (!home || !isAbsolutePath(targetPath)) return null;
  const resolved = resolveHome(targetPath, home);
  const full = normalizeForMatch(resolved);
  const homeRoot = normalizeForMatch(home).replace(/\/+$/, "");
  const windows = WINDOWS_ABSOLUTE.test(homeRoot) || UNC_PATH.test(home) || WINDOWS_ABSOLUTE.test(full) || UNC_PATH.test(resolved);
  for (const sub of REMOTE_ARTIFACT_ROOTS) {
    if (relativeUnderRoot(full, `${homeRoot}/${sub}`, windows)) return resolved;
  }
  return null;
}

/** Off for text that does not come from the user's own threads, such as release notes. */
const FileRefsContext = createContext(true);
const AgentImages = createContext<{ streaming: boolean; explicit: Set<string> } | null>(null);
const noProjects: {path: string}[] = [];


function FileRef({ target, variant, children }: { target: FileTarget; variant: "code" | "link"; children: ReactNode }) {
  if (!use(FileRefsContext)) return <>{children}</>;
  return (
    <ActiveFileRef target={target} variant={variant}>
      {children}
    </ActiveFileRef>
  );
}

/** For deliberate non-image file links only. The existing workspace API makes the
 * final sharing/containment decision; automatic images never use this helper. */
function registeredFileTarget(path: string, cwd: string | null, projects: readonly {path: string}[], home: string | undefined) {
  const base = normalizeForMatch(cwd ?? "").replace(/\/+$/, "");
  const raw = normalizeForMatch(resolveHome(path, home));
  if (raw.startsWith("//")) return null;
  if (!isAbsolutePath(raw) && !base) return null;
  const full = isAbsolutePath(raw) ? raw : base + "/" + raw;
  const prefix = /^[a-z]:\//i.test(full) ? full.slice(0, 3) : "/";
  const parts: string[] = [];
  for (const part of full.slice(prefix.length).split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") { if (!parts.length) return null; parts.pop(); }
    else parts.push(part);
  }
  const normalized = prefix + parts.join("/");
  const roots = [base, ...projects.map(project => normalizeForMatch(project.path).replace(/\/+$/, ""))].sort((a,b) => b.length-a.length);
  for (const root of roots) {
    const relative = relativeUnderRoot(normalized, root, WINDOWS_ABSOLUTE.test(normalized));
    if (relative) return {cwd: root, path: relative};
  }
  return null;
}

function openResolvedImage(source: ImageSource, alt: string, filename: string, failed: (reason: ReturnType<typeof imageFailure>) => void) {
  if (source.kind === "host" && !/\.avif$/i.test(source.path)) {
    actions.openLightbox({src: "", alt, filename, hostImageEpoch: currentHostImageEpoch(), originalSource: source});
    return;
  }
  const handle = acquireImage(source);
  void handle.ready.then(value => {
    if (value.hostEpoch !== undefined && value.hostEpoch !== currentHostImageEpoch()) return;
    actions.openLightbox({src: URL.createObjectURL(value.blob), alt, filename,
      revokeOnClose: true, hostImageEpoch: value.hostEpoch});
  }, error => failed(imageFailure(error))).finally(handle.release);
}

function ActiveFileRef({ target, variant, children }: { target: FileTarget; variant: "code" | "link"; children: ReactNode }) {
  const t = useT();
  const local = useIsLocalDesktop();
  const cwd = useThreadCwd();
  const home = useStore((s) => s.app?.homeDir);
  const platform = useStore((s) => s.app?.platform);
  const projects = useStore((s) => s.projects) ?? noProjects;
  const imageThread = useNativeImageThread();
  const fromReply = !!use(AgentImages);
  const replyImage = fromReply && variant === "link" && isImageAddress(target.path);
  const label = target.line ? `${target.path}:${target.line}` : target.path;
  const className = cn("chat-file-ref", variant === "link" && "chat-file-ref-link");
  const copy = () => void copyText(target.path).then(() => toast.success(t("common.copied")));
  const previewable = !NO_PREVIEW.test(target.path);
  const originalImage = () => {
    const source = sourceFor(target.path, target.path, imageThread, {cwd, home, windows: platform ? platform === "windows" : undefined});
    const failed = (reason: ReturnType<typeof imageFailure>) => toast.info(t(imageFailureKey(reason)), {label: t("open.copyFilePath"), onClick: copy});
    if (!source) return failed("source_unavailable");
    openResolvedImage(source, label, target.path.split(/[\\/]/).pop() || label, failed);
  };
  if (!local) {
    const mediaLink = variant === "link" && (isImageAddress(target.path) || /\.html?$/i.test(target.path));
    const registered = !replyImage && mediaLink && previewable ? registeredFileTarget(target.path, cwd, projects, home) : null;
    const relativePath = !registered && cwd && previewable ? relativeToWorkspace(target.path, cwd, home) : null;
    const artifactPath = !registered && !relativePath && previewable ? remoteArtifactPath(target.path, home) : null;
    const openRemote = replyImage ? originalImage :
      registered ? () => actions.openPreviewDrawer(registered.cwd, registered.path, target.line)
        : relativePath && cwd ? () => actions.openPreviewDrawer(cwd, relativePath, target.line)
        : artifactPath ? () => actions.openPreviewDrawer("", artifactPath, target.line)
        : mediaLink ? () => toast.info(t("preview.outsideProjects"), { label: t("open.copyFilePath"), onClick: copy }) : copy;
    return <button type="button" title={label} className={className} onClick={openRemote}>{children}</button>;
  }
  const path = resolveHome(target.path, home);
  const openCwd = isAbsolutePath(target.path) ? "" : (cwd ?? "");
  const directory = /[\\/]$/.test(target.path);
  /** A network path is only touched from the menu, where its full address is shown. */
  const network = /^[\\/]{2}/.test(path);
  const preview = () => actions.openPreviewDrawer(openCwd, path, target.line);
  const reveal = () => void actions.openExternal(openCwd, "folder", path);
  const edit = () => void actions.openExternal(openCwd, "editor", path, target.line);
  const open = (event: MouseEvent) => {
    if (replyImage && !(event.ctrlKey || event.metaKey)) originalImage();
    else if (network) copy();
    else if (previewable && (event.ctrlKey || event.metaKey)) edit();
    else if (previewable && !directory) preview();
    else reveal();
  };
  return (
    <ContextMenu
      className="max-w-[min(24rem,calc(100vw-2rem))]"
      content={() => (
        <>
          <div title={label} dir="rtl" className="truncate px-2 pt-1 pb-1.5 text-left font-mono text-2xs text-muted-foreground">
            <bdi>{label}</bdi>
          </div>
          {previewable && !directory ? (
            <MenuItem onClick={preview}>
              <EyeIcon />
              {t("open.preview")}
            </MenuItem>
          ) : null}
          {previewable ? (
            <MenuItem onClick={edit}>
              <CodeIcon />
              {t("open.editor")}
            </MenuItem>
          ) : null}
          <MenuItem onClick={reveal}>
            <FolderOpenIcon />
            {t("open.reveal")}
          </MenuItem>
          <MenuSeparator />
          <MenuItem onClick={copy}>
            <CopyIcon />
            {t("open.copyFilePath")}
          </MenuItem>
        </>
      )}
    >
      <button type="button" title={label} className={className} onClick={open}>
        {children}
      </button>
    </ContextMenu>
  );
}

/** Opens in the system browser; right-click offers the same and copying the address. */
function WebLink({ href, children }: { href: string; children: ReactNode }) {
  const t = useT();
  const copy = () => void copyText(href).then((ok) => ok && toast.success(t("common.copied")));
  const reply = use(AgentImages);
  const source = reply && isImageAddress(href) ? sourceFor(href, null, null) : null;
  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!source || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const name = decoded(new URL(href).pathname).split("/").pop() || t("item.image");
    openResolvedImage(source, name, name, reason => toast.info(t(imageFailureKey(reason)), { label: t("open.browser"), onClick: () => window.open(href, "_blank", "noopener,noreferrer") }));
  };
  return (
    <ContextMenu
      className="max-w-[min(24rem,calc(100vw-2rem))]"
      content={() => (
        <>
          <div title={href} className="truncate px-2 pt-1 pb-1.5 font-mono text-2xs text-muted-foreground">
            {href}
          </div>
          <MenuItem onClick={() => window.open(href, "_blank", "noopener,noreferrer")}>
            <ExternalLinkIcon />
            {t("open.browser")}
          </MenuItem>
          <MenuItem onClick={copy}>
            <CopyIcon />
            {t("open.copyLink")}
          </MenuItem>
        </>
      )}
    >
      <a href={href} title={href} target="_blank" rel="noreferrer noopener" onClick={open}>
        {children}
      </a>
    </ContextMenu>
  );
}

function LinkedFigures({ images, original }: {images: Tokens.Image[]; original: ReactNode}) {
  if (!use(AgentImages)) return original;
  return <>{images.map((img, i) => <ImageRef key={i} href={decode(img.href)} alt={decode(img.text)} explicit />)}{original}</>;
}

function imageReferenceKey(href: string, context: ImagePathContext) {
  const target = linkPath(href, !!context.cwd);
  return target ? "file:" + pathIdentity(target.path, context) : href;
}

function ImageRef({ href, alt, original, explicit = false }: { href: string; alt: string; original?: ReactNode; explicit?: boolean }) {
  const policy = use(AgentImages);
  const cwd = useThreadCwd();
  const imageThread = useNativeImageThread();
  const home = useStore((s) => s.app?.homeDir);
  const platform = useStore((s) => s.app?.platform);
  const t = useT();
  const data = /^data:/i.test(href);
  const context = {cwd, home, windows: platform ? platform === "windows" : undefined};
  const target = useMemo(() => data ? null : linkPath(href, !!cwd || !!imageThread), [cwd, data, href, imageThread]);
  const source = policy ? sourceFor(href, target?.path ?? null, imageThread, context) : null;
  if (!policy || (!explicit && policy.explicit.has(imageReferenceKey(href, context)))) return original ?? <span className="text-muted-foreground">[{alt || (data ? t("item.image") : href)}]</span>;
  const url = !data && /^https?:\/\//i.test(href) ? (() => { try { return new URL(href); } catch { return null; } })() : null;
  const filename = (target?.path ?? (url ? decoded(url.pathname) : "")).split(/[\\/]/).pop() || t("item.image");
  const copy = () => void copyText(href).then(ok => ok && toast.success(t("common.copied")));
  const caption = original ?? <>
    {alt && alt !== filename ? alt + " · " : null}
    {target ? <FileRef target={target} variant="link">{filename}</FileRef> :
      url ? <WebLink href={url.href}>{filename}</WebLink> :
      <button type="button" className="cursor-pointer underline" onClick={copy}>{t("open.copyLink")}</button>}
  </>;
  const unavailable = !imageThread && !data && !/^https?:/i.test(href) ? "source_unavailable" : data && href.length > Math.ceil(IMAGE_BYTES / 3) * 4 + 48 ? "too_large" : !data && /^https?:/i.test(href) && !/\.svgz?(?:[?#]|$)/i.test(href) ? "unsafe" : "unsupported";
  return <InlineImage source={source} alt={alt} name={filename} streaming={policy.streaming} caption={caption} unavailable={unavailable} />;
}

function InlineCode({ text }: { text: string }) {
  const cwd = useThreadCwd();
  const target = useMemo(() => codePath(text, !!cwd), [text, cwd]);
  return target ? (
    <FileRef target={target} variant="code">
      <code>{text}</code>
    </FileRef>
  ) : (
    <code>{text}</code>
  );
}

function LocalLink({ href, text, children }: { href: string; text: string; children: ReactNode }) {
  const cwd = useThreadCwd();
  const thread = useNativeImageThread();
  const target = useMemo(() => linkPath(href, !!cwd || (!!thread && isImageAddress(href))), [href, cwd, thread]);
  return target ? (
    <FileRef target={target} variant="link">
      {children}
    </FileRef>
  ) : (
    <code>{text}</code>
  );
}

function TagFileRef({ path, line, endLine }: { path: string; line?: number; endLine?: number }) {
  const cwd = useThreadCwd();
  const target = useMemo<FileTarget | null>(() => {
    const trimmed = path.trim();
    if (!trimmed || trimmed.length > 400) return null;
    if (/^file:/i.test(trimmed)) {
      const fromUrl = linkPath(trimmed, !!cwd);
      return fromUrl ? (line ? { path: fromUrl.path, line } : fromUrl) : null;
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !WINDOWS_ABSOLUTE.test(trimmed)) return null;
    if (isAbsolutePath(trimmed)) return trimmed.length > 1 ? { path: trimmed, ...(line ? { line } : {}) } : null;
    if (!cwd || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)) return null;
    return { path: trimmed, ...(line ? { line } : {}) };
  }, [path, line, cwd]);
  const base = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
  const label = line ? (endLine ? `${base}:${line}-${endLine}` : `${base}:${line}`) : base;
  return target ? (
    <FileRef target={target} variant="code">
      <code>{label}</code>
    </FileRef>
  ) : (
    <code>{label}</code>
  );
}

function MathView({ tex, raw, display, renderMath }: { tex: string; raw: string; display: boolean; renderMath: MathRenderFn | null }) {
  const t = useT();
  const html = useMemo(() => (renderMath ? renderMath(tex, display) : null), [renderMath, tex, display]);
  if (!html) {
    return display ? <pre className="chat-math-fallback">{raw}</pre> : <span>{raw}</span>;
  }
  const copy = () => void copyText(tex.trim()).then((ok) => ok && toast.success(t("common.copied")));
  return (
    <ContextMenu
      content={() => (
        <MenuItem onClick={copy}>
          <CopyIcon />
          {t("common.copyLatex")}
        </MenuItem>
      )}
    >
      <span className={display ? "chat-math-block" : "chat-math-inline"}>
        <span className="chat-math-source">{raw}</span>
        <span className="chat-math-render" aria-hidden="true" dangerouslySetInnerHTML={{ __html: html }} />
      </span>
    </ContextMenu>
  );
}

function inline(tokens: Token[] | undefined, renderMath: MathRenderFn | null, keyPrefix = "", plain = false): ReactNode {
  if (!tokens) return null;
  return tokens.map((token, index) => {
    const key = `${keyPrefix}${index}`;
    switch (token.type) {
      case "text":
        return "tokens" in token && token.tokens ? <Fragment key={key}>{inline(token.tokens, renderMath, `${key}.`, plain)}</Fragment> : <Fragment key={key}>{decode(token.text)}</Fragment>;
      case "escape":
        return <Fragment key={key}>{decode(token.text)}</Fragment>;
      case "strong":
        return <strong key={key}>{inline((token as Tokens.Strong).tokens, renderMath, `${key}.`, plain)}</strong>;
      case "em":
        return <em key={key}>{inline((token as Tokens.Em).tokens, renderMath, `${key}.`, plain)}</em>;
      case "del":
        return <del key={key}>{inline((token as Tokens.Del).tokens, renderMath, `${key}.`, plain)}</del>;
      case "codespan":
        return plain ? <code key={key}>{decode(token.text)}</code> : <InlineCode key={key} text={decode(token.text)} />;
      case "fileRef": {
        const ref = token as FileRefToken;
        return plain ? <code key={key}>{ref.path}</code> : <TagFileRef key={key} path={ref.path} line={ref.line} endLine={ref.endLine} />;
      }
      case "citation": {
        const citation = token as CitationToken;
        const sources = citation.sources.join(", ");
        return <sup key={key} title={sources} aria-label={sources} className="cursor-help text-muted-foreground">[{citation.numbers.join(", ")}]</sup>;
      }
      case "math": {
        const math = token as MathToken;
        return <MathView key={key} tex={math.text} raw={math.raw} display={math.display} renderMath={renderMath} />;
      }
      case "br":
        return <br key={key} />;
      case "checkbox":
        return <input key={key} type="checkbox" checked={!!(token as Tokens.Checkbox).checked} readOnly />;
      case "link": {
        const link = token as Tokens.Link;
        const href = safeHref(decode(link.href));
        const source = decode(link.href);
        const children = inline(link.tokens, renderMath, `${key}.`, true);
        const embedded: Tokens.Image[] = [];
        if (!plain) walkTokens(link.tokens, child => { if (child.type === "image") embedded.push(child as Tokens.Image); });
        if (embedded.length || (!plain && isImageAddress(source))) {
          const original = href ? <WebLink href={href}>{children}</WebLink> : <LocalLink href={source} text={link.text}>{children}</LocalLink>;
          return embedded.length ? <LinkedFigures key={key} images={embedded} original={original} /> :
            <ImageRef key={key} href={source} alt={decode(link.text)} original={/^data:/i.test(source) ? undefined : original} />;
        }
        if (href?.startsWith("#")) {
          return (
            <a key={key} href={href}>
              {children}
            </a>
          );
        }
        if (href) {
          return (
            <WebLink key={key} href={href}>
              {children}
            </WebLink>
          );
        }
        if (plain) return <code key={key}>{link.text}</code>;
        return (
          <LocalLink key={key} href={link.href} text={link.text}>
            {children}
          </LocalLink>
        );
      }
      case "image": {
        const image = token as Tokens.Image;
        return plain ? <Fragment key={key}>{decode(image.text) || "Image"}</Fragment> : <ImageRef key={key} href={decode(image.href)} alt={decode(image.text)} explicit />;
      }
      case "html":
        return <Fragment key={key}>{token.raw}</Fragment>;
      default:
        return <Fragment key={key}>{token.raw}</Fragment>;
    }
  });
}

const entities: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };
function decode(text: string) {
  return text.replace(/&(amp|lt|gt|quot|#39);/g, (match) => entities[match] ?? match);
}

function blocks(tokens: Token[], renderMath: MathRenderFn | null, keyPrefix = "", streaming = false): ReactNode {
  return tokens.map((token, index) => {
    const key = `${keyPrefix}${index}`;
    switch (token.type) {
      case "space":
        return null;
      case "pendingAutomation":
        return null;
      case "automation":
        return <AutomationCard key={key} id={(token as AutomationToken).automationId} />;
      case "visualization": {
        const visual = token as VisualizationToken;
        return (
          <Visualization key={`${key}:${visual.path}`} visual={visual} streaming={streaming}>
            {(path) => <TagFileRef path={path} />}
          </Visualization>
        );
      }
      case "paragraph":
        return <p key={key}>{inline((token as Tokens.Paragraph).tokens, renderMath, `${key}.`)}</p>;
      case "heading": {
        const heading = token as Tokens.Heading;
        const Tag = `h${Math.min(6, heading.depth + 1)}` as "h2";
        return <Tag key={key}>{inline(heading.tokens, renderMath, `${key}.`)}</Tag>;
      }
      case "math": {
        const math = token as MathToken;
        return (
          <div key={key} className="my-2.5">
            <MathView tex={math.text} raw={math.raw.trim()} display renderMath={renderMath} />
          </div>
        );
      }
      case "code": {
        const code = token as Tokens.Code;
        const lang = code.lang?.trim().split(/\s/)[0];
        if (isMathCodeLang(code.lang) && isClosedFence(token.raw)) {
          return (
            <div key={key} className="my-2.5">
              <MathView tex={code.text.trim()} raw={token.raw.replace(/\r?\n$/, "")} display renderMath={renderMath} />
            </div>
          );
        }
        if (lang?.toLowerCase() === "mermaid") {
          return <MermaidBlock key={key} code={code.text} streaming={streaming || !isClosedFence(token.raw)} />;
        }
        return <CodeBlock key={key} code={code.text} lang={lang} />;
      }
      case "blockquote":
        return <blockquote key={key}>{blocks((token as Tokens.Blockquote).tokens, renderMath, `${key}.`, streaming)}</blockquote>;
      case "hr":
        return <hr key={key} />;
      case "checkbox":
        return <input key={key} type="checkbox" checked={!!(token as Tokens.Checkbox).checked} readOnly />;
      case "list": {
        const list = token as Tokens.List;
        const items = list.items.map((item, itemIndex) => (
          <li key={itemIndex} className={item.task ? "task-list-item" : undefined}>
            {item.loose
              ? blocks(item.tokens, renderMath, `${key}.${itemIndex}.`, streaming)
              : listItemInline(item.tokens, renderMath, `${key}.${itemIndex}.`, streaming)}
          </li>
        ));
        return list.ordered ? (
          <ol key={key} start={list.start === "" ? undefined : Number(list.start)}>
            {items}
          </ol>
        ) : (
          <ul key={key}>{items}</ul>
        );
      }
      case "table": {
        return <MarkdownTable key={key} table={token as Tokens.Table} renderMath={renderMath} />;
      }
      case "html":
        return <p key={key}>{token.raw}</p>;
      case "text": {
        const text = token as Tokens.Text;
        return <p key={key}>{text.tokens ? inline(text.tokens, renderMath, `${key}.`) : decode(text.text)}</p>;
      }
      default:
        return <p key={key}>{token.raw}</p>;
    }
  });
}

function listItemInline(tokens: Token[], renderMath: MathRenderFn | null, keyPrefix: string, streaming = false): ReactNode {
  return tokens.map((token, index) => {
    if (token.type === "text") {
      const text = token as Tokens.Text;
      return <Fragment key={index}>{text.tokens ? inline(text.tokens, renderMath, `${keyPrefix}${index}.`) : decode(text.text)}</Fragment>;
    }
    return <Fragment key={index}>{blocks([token], renderMath, `${keyPrefix}${index}.`, streaming)}</Fragment>;
  });
}

export const Markdown = memo(function Markdown({
  text,
  className,
  fileRefs = true,
  streaming = false,
  agentMessage = false,
}: {
  text: string;
  className?: string;
  fileRefs?: boolean;
  streaming?: boolean;
  agentMessage?: boolean;
}) {
  const tokens = useMemo(() => lexMarkdown(text, agentMessage, streaming), [text, agentMessage, streaming]);
  const cwd = useThreadCwd();
  const home = useStore((s) => s.app?.homeDir);
  const platform = useStore((s) => s.app?.platform);
  const imagePolicy = useMemo(() => {
    if (!agentMessage || !fileRefs) return null;
    const explicit = new Set<string>();
    walkTokens(tokens, (token) => { if (token.type === "image") explicit.add(imageReferenceKey(decode((token as Tokens.Image).href), {cwd, home, windows: platform ? platform === "windows" : undefined})); });
    return { streaming, explicit };
  }, [agentMessage, fileRefs, streaming, tokens, cwd, home, platform]);
  const hasMath = useMemo(() => tokensContainMath(tokens), [tokens]);
  const renderMath = useMathRenderer(hasMath);
  return (
    <FileRefsContext value={fileRefs}>
      <AgentImages value={imagePolicy}><div className={cn("chat-markdown", className)}>{blocks(tokens, renderMath, "", streaming)}</div></AgentImages>
    </FileRefsContext>
  );
});
