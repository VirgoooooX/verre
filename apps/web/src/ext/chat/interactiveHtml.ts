import { base64Image } from "./imageSource";
import type { WorkspaceFileResult } from "~/api/bindings/WorkspaceFileResult";

export const INTERACTIVE_LIMIT = 16 * 1024 * 1024;
const ASSET_LIMIT = 16;
const MATERIALIZED_LIMIT = 32 * 1024 * 1024;
const ALLOWED = /\.(?:png|jpe?g|gif|webp|bmp|avif|css|js)$/i;
const RASTER = /^(?:image\/(?:png|jpeg|gif|webp|bmp|avif))$/;
const POLICY = "default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; worker-src 'none'; media-src 'none'; manifest-src 'none';";
type Asset = { value: string; mime: string; text?: string };
export type InteractiveScope = {cwd: string; path: string};

function normalize(s: string) { return s.replaceAll("\\", "/").replace(/\/+$/, ""); }
function absolute(s:string) {return /^([a-z]:\/|\/)/i.test(s);}
function relativeTo(path:string, root:string):string|null {
  const a=normalize(path), b=normalize(root);
  const windows=/^[a-z]:\//i.test(b);
  if (!(windows?a.toLowerCase().startsWith(b.toLowerCase()+"/"):a.startsWith(b+"/")))return null;
  return a.slice(b.length+1);
}
function privateComponent(name:string):boolean {
  return /^(?:\.git|\.ssh|\.codex|\.claude|\.agents|\.verre|\.env(?:\..*)?|credentials?|secrets?|tokens?|passwords?)(?:\.(?:js|css|png|jpe?g|gif|webp|bmp|avif))?$/i.test(name);
}
function localRelative(path:string):string|null {
  if(!path || path.startsWith("/") || /[\\:\u0000-\u001f?#%]/.test(path)) return null;
  const parts=path.split("/");
  if(parts.some(p=>!p || p==="." || p===".." || privateComponent(p)))return null;
  return parts.join("/");
}
/** Never expand the selected preview into another root. Only registered projects qualify. */
export function interactiveScope(cwd:string,path:string,roots:readonly string[]):InteractiveScope|null {
  const filename=normalize(path).replace(/^(?:\.\/)+/, ""), base=normalize(cwd);
  const full=absolute(filename)?filename:base+"/"+filename;
  for(const root of [...roots].sort((a,b)=>b.length-a.length)){
    if(!absolute(normalize(root)) || normalize(root).startsWith("//"))continue;
    const rel=relativeTo(full,root);
    if(rel && localRelative(rel) && /\.html?$/i.test(rel))return {cwd:root,path:rel};
  }
  return null;
}
/** Resolve only explicitly named, relative raster/style/script paths within the same root. */
export function resolveAsset(page:string,ref:string):string|null {
  const name=ref.trim();
  if(!name || /^[\/\\]/.test(name) || /[\\:\u0000-\u001f?#%]/.test(name) || !ALLOWED.test(name))return null;
  const result=page.split("/").slice(0,-1);
  for(const part of name.split("/")){
    if(!part || part===".")continue;
    if(part===".."){if(!result.length)return null;result.pop();}
    else if(privateComponent(part))return null;
    else result.push(part);
  }
  return localRelative(result.join("/"));
}
export function explicitRefs(html:string):string[] {
  const tpl=document.createElement("template");tpl.innerHTML=html;
  const refs=new Set<string>();
  for(const tag of tpl.content.querySelectorAll("script[src],img[src],link[rel=stylesheet][href]")){
    const attr=tag.localName==="link"?"href":"src";const ref=tag.getAttribute(attr)??"";
    if(ALLOWED.test(ref) && !/^[\/\\]|[:?#%]/.test(ref))refs.add(ref);
  }
  // The producer can declare computed asset references without requesting permission.
  // This is only a visible suggestion; the user must confirm the displayed list.
  for(const manifest of tpl.content.querySelectorAll('script[type="application/json"][data-verre-assets]')){
    try{const values:unknown=JSON.parse(manifest.textContent??"");
      if(Array.isArray(values))for(const ref of values)if(typeof ref==="string"&&ALLOWED.test(ref)&&!/^[/\\]|[:?#%]/.test(ref))refs.add(ref);
    }catch{/* Invalid manifests grant nothing. */}
  }
  return [...refs];
}
function dataUrl(mime:string,text:string):string {
  const bytes=new TextEncoder().encode(text);
  let binary="";
  for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
  return "data:"+mime+";base64,"+btoa(binary);
}
export async function loadInteractiveAssets(scope:InteractiveScope, refs:readonly string[], read:(cwd:string,path:string)=>Promise<WorkspaceFileResult>, signal:AbortSignal):Promise<Record<string,Asset>>{
  if(refs.length>ASSET_LIMIT)throw Error("At most "+ASSET_LIMIT+" explicit resources");
  const assets:Record<string,Asset>=Object.create(null);
  let bytes=0;
  for(const ref of refs){
    if(signal.aborted)throw Error("Cancelled");
    const relative=resolveAsset(scope.path,ref);if(!relative)throw Error("Invalid or outside project: "+ref);
    if(assets[relative])continue;
    const result=await read(scope.cwd,relative);
    if(signal.aborted)throw Error("Cancelled");
    bytes+=result.sizeBytes;
    if(bytes>INTERACTIVE_LIMIT)throw Error("Interactive resources exceed 16 MiB");
    const content=result.content;
    if(content.kind==="image" && RASTER.test(content.mimeType)){
      const value="data:"+content.mimeType+";base64,"+content.base64;
      if(base64Image(value).size!==result.sizeBytes)throw Error("Invalid image bytes: "+ref);
      assets[relative]={mime:content.mimeType,value};
    }else if(content.kind==="text" && !content.truncated && /\.(css|js)$/i.test(relative)){
      const mime=/\.css$/i.test(relative)?"text/css":"application/javascript";
      assets[relative]={mime,text:content.text,value:dataUrl(mime,content.text)};
    }else throw Error("Unsupported or oversized resource: "+ref);
  }
  return assets;
}
function jsonScript(data:unknown){return JSON.stringify(data).replaceAll("<","\\u003c").replaceAll("\u2028","\\u2028").replaceAll("\u2029","\\u2029");}
export function buildInteractiveHtml(raw:string,scope:InteractiveScope,assets:Record<string,Asset>,missingLabel="Resource not approved: "):string {
  if(raw.length>INTERACTIVE_LIMIT)throw Error("HTML too large");
  const tpl=document.createElement("template");tpl.innerHTML=raw;
  const map=Object.fromEntries(Object.entries(assets).map(([k,a])=>[k,a.value]));
  let materialized=raw.length+Object.values(map).reduce((n,value)=>n+value.length,0);
  // Repeated static references must not amplify a bounded asset into an enormous HTML string.
  const reserve=(n:number)=>{materialized+=n;if(materialized>MATERIALIZED_LIMIT)throw Error("Interactive document exceeds 32 MiB");};
  reserve(0);
  const get=(ref:string,base=scope.path)=>{const p=resolveAsset(base,ref);return p?assets[p]:undefined;};
  const css=(text:string,base:string)=>text.replace(/url\(\s*(["']?)([^)"']+)\1\s*\)/gi,(all,_q,ref:string)=>{
    const mapped=get(ref,base);if(!mapped?.mime.startsWith("image/"))return all;reserve(mapped.value.length);return 'url("'+mapped.value+'")';
  });
  for(const item of tpl.content.querySelectorAll("base,meta[http-equiv],iframe,frame,object,embed,link:not([rel=stylesheet])"))item.remove();
  for(const img of tpl.content.querySelectorAll("img[src]")){
    const src=img.getAttribute("src")??"";const value=get(src);
    if(value?.mime.startsWith("image/")){reserve(value.value.length);img.setAttribute("src",value.value);}
    else if(!/^data:image\//i.test(src))img.removeAttribute("src");
    img.removeAttribute("srcset");
  }
  for(const script of tpl.content.querySelectorAll("script[src]")){
    const ref=script.getAttribute("src")??"",asset=get(ref);
    if(asset?.mime==="application/javascript" && script.getAttribute("type")!=="module"){reserve(asset.value.length);script.setAttribute("src",asset.value);}
    else script.remove();
  }
  for(const link of tpl.content.querySelectorAll("link[rel=stylesheet][href]")){
    const ref=link.getAttribute("href")??"",asset=get(ref),base=resolveAsset(scope.path,ref);
    if(asset?.mime==="text/css" && base && asset.text!==undefined){const value=dataUrl("text/css",css(asset.text,base));reserve(value.length);link.setAttribute("href",value);}
    else link.remove();
  }
  for(const style of tpl.content.querySelectorAll("style"))style.textContent=css(style.textContent??"",scope.path);
  // The script can only retrieve the exact bytes already approved in this preview.
  // No message receiver, host API, filesystem or credentials are exposed to the opaque frame.
  const bootstrap=String.raw`(()=>{
const map=Object.freeze(${jsonScript(map)});const page=${jsonScript(scope.path)};
const missing=new Set();
const warn=ref=>{
 if(missing.size>=16||missing.has(ref))return;missing.add(ref);
 const show=()=>{if(!document.body)return;let box=document.getElementById('__verre_missing_resources');
 if(!box){box=document.createElement('div');box.id='__verre_missing_resources';box.style='background:#fff4ce;color:#382d11;padding:8px;font:13px system-ui;overflow-wrap:anywhere';document.body.prepend(box)}
 const line=document.createElement('div');line.textContent=${jsonScript(missingLabel)}+ref;box.append(line)};
 if(document.body)show();else document.addEventListener('DOMContentLoaded',show,{once:true});
};
const get=(ref)=>{
 const name=String(ref);if(!name||/^[\/\\]|[\\:\u0000-\u001f?#%]/.test(name))return ref;
 const parts=page.split('/').slice(0,-1);
 for(const p of name.split('/')){if(!p||p==='.')continue;if(p==='..'){if(!parts.length)return ref;parts.pop()}else parts.push(p)}
 if(Object.hasOwn(map,parts.join('/')))return map[parts.join('/')];warn(name);return 'data:image/png;base64,';
};
const d=Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,'src');
if(d?.set&&d.get)Object.defineProperty(HTMLImageElement.prototype,'src',{...d,set(v){d.set.call(this,get(v))}});
const orig=Element.prototype.setAttribute;Element.prototype.setAttribute=function(k,v){return orig.call(this,k,this instanceof HTMLImageElement&&String(k).toLowerCase()==='src'?get(v):v)};
for(const name of ['RTCPeerConnection','webkitRTCPeerConnection','WebTransport'])try{Object.defineProperty(window,name,{value:undefined,configurable:false,writable:false})}catch{}
})();`;
  return '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="'+POLICY+'"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width, initial-scale=1"><script>'+bootstrap+"</"+"script></head><body>"+tpl.innerHTML+"</body></html>";
}
