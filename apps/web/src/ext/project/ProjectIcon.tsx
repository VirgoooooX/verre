import { FolderIcon, FolderXIcon, ImageIcon, SearchIcon, CheckIcon } from "lucide-react";
import { useEffect,useRef,useState } from "react";
import type { Project } from "~/api/types";
import { client } from "~/api/client";
import { basename, samePath } from "~/lib/format";
import { cn } from "~/lib/utils";
import { useStore } from "~/state/store";
import { useT } from "~/i18n";
import { errorMessage,toast } from "~/state/toast";
import { ProjectMonogram } from "~/components/ProjectMonogram";
import { Dialog,DialogPopup,DialogTitle,DialogDescription } from "~/components/ui/overlay";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/primitives";

const cache=new Map<string,{data:string|null,until:number}>();
const pending=new Map<string,Promise<string|null>>();
function load(path:string,setting:string,file?:string) {
  const key=JSON.stringify([path,setting,file??null]);
  const old=cache.get(key);
  if(old&&old.until>Date.now())return Promise.resolve(old.data);
  const active=pending.get(key);
  if(active)return active;
  const p=client().request("projects.icon",{path,...(file?{file}:{})}).then(data=>{
    if(cache.size>=512)cache.delete(cache.keys().next().value!);
    cache.set(key,{data,until:Date.now()+(data?600_000:60_000)});
    return data;
  }).finally(()=>pending.delete(key));
  pending.set(key,p);
  return p;
}
function useIcon(path:string,setting:string,enabled:boolean,file?:string){
  const [data,setData]=useState<string|null>(null);
  useEffect(()=>{
    let current=true;
    setData(null);
    if(enabled)void load(path,setting,file).then(v=>{if(current)setData(v);}).catch(()=>{});
    return ()=>{current=false};
  },[path,setting,enabled,file]);
  return data;
}
function Thumbnail({data,name,className,missing=false}:{data:string|null;name?:string;className?:string;missing?:boolean}){
  const [failed,setFailed]=useState(false);
  useEffect(()=>setFailed(false),[data]);
  const style=cn("size-4 shrink-0",className);
  if(data&&!failed)return <img src={data} alt="" draggable={false} className={cn(style,"rounded-[3px] object-contain")} onError={()=>setFailed(true)}/>;
  if(missing)return <FolderXIcon className={cn(style,"text-muted-foreground/70")}/>;
  if(name)return <ProjectMonogram name={name} className={className}/>;
  return <FolderIcon className={cn(style,"text-muted-foreground")}/>;
}
export function ProjectIcon({path,name,className}:{path:string|null;name?:string;className?:string}){
  const p=useStore(s=>path?s.projects.find(item=>samePath(item.path,path)):undefined);
  const data=useIcon(path??"",p?.icon??"",!!p?.exists);
  const displayName=name??p?.name??(path?basename(path):undefined);
  return <Thumbnail data={data} name={displayName} className={className} missing={p?.exists===false}/>;
}
function ImagePreview({path,file}:{path:string;file:string}){
  const data=useIcon(path,"",true,file);
  return <Thumbnail data={data} className="size-8"/>;
}
async function smallPng(file:File){
  if(file.size>8*1024*1024)throw new Error("Image exceeds 8 MB");
  const url=URL.createObjectURL(file);
  try{
    const image=new Image();
    image.src=url;await image.decode();
    const canvas=document.createElement("canvas");canvas.width=96;canvas.height=96;
    const ctx=canvas.getContext("2d");if(!ctx)throw new Error("Canvas unavailable");
    const scale=96/Math.max(image.naturalWidth,image.naturalHeight);
    const w=image.naturalWidth*scale,h=image.naturalHeight*scale;
    ctx.drawImage(image,(96-w)/2,(96-h)/2,w,h);
    return canvas.toDataURL("image/png");
  }finally{URL.revokeObjectURL(url);}
}
export function ProjectIconDialog({project,open,onOpenChange}:{project:Pick<Project,"path"|"name"|"exists">;open:boolean;onOpenChange:(v:boolean)=>void}){
  const t=useT();
  const setting=useStore(s=>s.projects.find(p=>p.path===project.path)?.icon??"");
  const [query,setQuery]=useState("");
  const [paths,setPaths]=useState<string[]>([]);
  const [limit,setLimit]=useState(24);
  const [loading,setLoading]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const input=useRef<HTMLInputElement>(null);
  useEffect(()=>{
    if(!open){setQuery("");setError("");return;}
    let valid=true;
    setLoading(true);setLimit(24);
    const timer=setTimeout(()=>{
      client().request("projects.images",{path:project.path,query}).then(v=>{if(valid){setPaths(v);setError("");}}).catch(e=>{if(valid)setError(errorMessage(e));}).finally(()=>{if(valid)setLoading(false);});
    },120);
    return ()=>{valid=false;clearTimeout(timer);};
  },[open,query,project.path]);
  async function choose(value:string){
    setBusy(true);setError("");
    try{
      const p=await client().request("projects.update",{path:project.path,icon:value});
      for(const key of cache.keys())if(key.startsWith(JSON.stringify([project.path]).slice(0,-1)+","))cache.delete(key);
      useStore.setState(s=>({projects:s.projects.map(old=>old.path===p.path?p:old)}));
      onOpenChange(false);
    }catch(e){setError(errorMessage(e));}finally{setBusy(false);}
  }
  return <Dialog open={open} onOpenChange={v=>{if(!busy)onOpenChange(v);}}>
    <DialogPopup className="max-w-xl" position="top">
      <div className="flex items-center gap-3 px-4 pt-4 pe-12">
        <ProjectIcon path={project.path} className="size-9"/>
        <div className="min-w-0"><DialogTitle>{t("project.icon")}</DialogTitle><DialogDescription className="truncate">{project.name}</DialogDescription></div>
      </div>
      <div data-project-icon-dialog className="flex items-center gap-2 px-4 pt-3 pb-2">
        <Button variant="outline" size="sm" disabled={busy} onClick={()=>void choose("")}>{!setting?<CheckIcon/>:null}{t("project.iconAuto")}</Button>
        <Button variant="outline" size="sm" disabled={busy} onClick={()=>input.current?.click()}><ImageIcon/>{t("project.iconLocal")}</Button>
        <input type="file" ref={input} accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml,image/x-icon,.ico" hidden onChange={async e=>{
          const file=e.target.files?.[0];e.target.value="";if(!file)return;
          try{await choose(await smallPng(file));}catch(err){toast.error(errorMessage(err));}
        }}/>
      </div>
      <div className="mx-4 flex items-center gap-2 border-b pb-2"><SearchIcon className="size-4 text-muted-foreground"/>
        <input autoFocus aria-label={t("project.imageSearch")} placeholder={t("project.imageSearch")} value={query} onChange={e=>setQuery(e.target.value)} className="h-8 min-w-0 flex-1 bg-transparent text-sm outline-none"/>
        {loading?<Spinner className="size-4"/>:null}
      </div>
      {error?<div role="alert" className="px-4 py-2 text-xs text-destructive">{error}</div>:null}
      <div className="min-h-0 max-h-[45vh] overflow-y-auto p-2">
        {paths.slice(0,limit).map(file=><button type="button" key={file} disabled={busy} onClick={()=>void choose(file)} className="flex w-full items-center gap-3 rounded-md px-2 py-1.5 text-left hover:bg-accent" data-project-image={file}>
          <ImagePreview path={project.path} file={file}/>
          <span className="min-w-0 flex-1"><span className="block truncate text-sm">{file.split("/").at(-1)}</span><span className="block truncate text-xs text-muted-foreground">{file}</span></span>
          {setting===file?<CheckIcon className="size-4"/>:null}
        </button>)}
        {!loading&&!paths.length?<div className="px-3 py-5 text-center text-sm text-muted-foreground">{t("project.noImages")}</div>:null}
        {paths.length>limit?<Button variant="ghost" className="w-full" onClick={()=>setLimit(n=>n+24)}>{t("project.moreImages")}</Button>:null}
      </div>
    </DialogPopup>
  </Dialog>;
}
