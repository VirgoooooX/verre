import { useEffect, useState } from "react";
import { fetchWorkspaceHtml } from "~/api/client";
import { base64Image } from "./imageSource";
import { useT } from "~/i18n";
import { saveBlob } from "~/lib/download";
import { InteractiveHtmlPreview } from "./InteractiveHtmlPreview";
import { errorMessage, toast } from "~/state/toast";

const TAGS = new Set(("address article aside b blockquote br caption code col colgroup dd details div dl dt em fieldset figure figcaption footer h1 h2 h3 h4 h5 h6 header hr i img input label li main mark nav ol p pre section small span strong style sub summary sup table tbody td th thead tr ul").split(" "));
const ATTR = new Set("class id style title lang dir scope colspan rowspan open checked name for".split(" "));
const POLICY = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none';";
const LIMIT = 16 * 1024 * 1024;

/** The source is parsed inside an inert template, never in the app document or by the iframe.
 * Rebuild a small passive HTML subset. Keep details and CSS-only controls, not JS/navigation.
 * CSP and a completely sandboxed, opaque-origin iframe form independent safety boundaries. */
export function staticHtml(text: string) {
  if (text.length > LIMIT) throw Error("HTML too large");
  const input = document.createElement("template");
  input.innerHTML = text;
  const output = document.createElement("template");
  const doc = output.content.ownerDocument;
  let nodes = 0;
  const copy = (from: Node, into: Node, depth: number) => {
    if (++nodes > 40000 || depth > 100) throw Error("HTML too complex");
    if (from.nodeType === Node.TEXT_NODE) { into.appendChild(doc.createTextNode(from.textContent ?? "")); return; }
    if (from.nodeType !== Node.ELEMENT_NODE) return;
    const el = from as Element;
    if (el.namespaceURI !== "http://www.w3.org/1999/xhtml") return;
    const tag = el.localName;
    if (!TAGS.has(tag)) {
      if (["a","button","form","html","body","head","picture"].includes(tag))
        for (const ch of el.childNodes) copy(ch, into, depth + 1);
      return;
    }
    const out = doc.createElement(tag);
    if (tag === "img") {
      const src = el.getAttribute("src") ?? "";
      try { base64Image(src); } catch { return; }
      out.setAttribute("src",src);
      out.setAttribute("alt",el.getAttribute("alt") ?? "");
      out.setAttribute("loading","lazy");
    }
    if (tag === "input") {
      const type = el.getAttribute("type")?.toLowerCase();
      if (type !== "radio" && type !== "checkbox") return;
      out.setAttribute("type", type);
    }
    for (const attr of el.attributes) if (ATTR.has(attr.name)) out.setAttribute(attr.name, attr.value);
    into.appendChild(out);
    if (tag === "style") { out.textContent = (el.textContent ?? "").replace(/<\/style/gi, "<\\/style"); return; }
    for (const ch of el.childNodes) copy(ch, out, depth + 1);
  };
  for (const ch of input.content.childNodes) copy(ch, output.content,0);
  const visible = output.content.cloneNode(true) as DocumentFragment;
  for (const style of visible.querySelectorAll("style")) style.remove();
  if (!visible.textContent?.trim() && !visible.querySelector("img, details, input")) return null;
  return '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + POLICY +
    '"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<style>img,table{max-width:100%}img{height:auto}body{overflow-wrap:anywhere}</style></head><body>' + output.innerHTML + "</body></html>";
}

export function StaticHtmlPreview({ cwd, path, text, size, truncated, name }: {
  cwd: string; path: string; text: string; size: number; truncated: boolean; name: string;
}) {
  const t = useT();
  const [result, setResult] = useState<{doc: string | null; raw: string} | null>(null);
  const [failed, setFailed] = useState(false);
  const [running,setRunning]=useState(false);
  useEffect(() => {
    let active = true;
    const abort = new AbortController();
    setResult(null); setFailed(false); setRunning(false);
    void (async () => {
      if (size > LIMIT) throw Error("HTML too large");
      const full = truncated ? await fetchWorkspaceHtml(cwd, path, abort.signal) : text;
      if (active) setResult({doc: staticHtml(full), raw: full});
    })().catch(() => { if (active) setFailed(true); });
    return () => { active = false; abort.abort(); };
  }, [cwd, path, text, size, truncated]);
  return <div className="flex h-full min-h-52 flex-col">
    <p className="px-3 py-2 text-xs text-muted-foreground">{running ? null : failed ? t("preview.loadFailed") : result && !result.doc ? t("preview.htmlNeedsScript") : t("preview.staticHtml")}
      {result && <button type="button" className="ms-2 cursor-pointer underline" onClick={() => void saveBlob(name, new Blob([result.raw], {type:"application/octet-stream"}))
        .catch(error => toast.error(errorMessage(error)))}>{t("image.download")}</button>}
    </p>
    {result && <InteractiveHtmlPreview key={cwd+"\0"+path} cwd={cwd} path={path} raw={result.raw} name={name} onRunning={setRunning} />}
    {!running && (result?.doc ? <iframe sandbox="" referrerPolicy="no-referrer" title={name} srcDoc={result.doc} className="w-full min-w-0 flex-1 border-0 bg-white" /> :
      !failed && !result && <span className="px-3 text-xs text-muted-foreground">{t("common.loading")}</span>)}
  </div>;
}
