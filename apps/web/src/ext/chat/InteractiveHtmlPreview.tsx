import { useEffect, useMemo, useRef, useState } from "react";
import { client } from "~/api/client";
import { useT } from "~/i18n";
import { useStore } from "~/state/store";
import { useHostImageEpoch } from "./inlineImageResource";
import { buildInteractiveHtml, explicitRefs, interactiveScope, loadInteractiveAssets, resolveAsset } from "./interactiveHtml";

/** Explicit trust, scoped to the current file and approved resource list. Never grants a folder. */
export function InteractiveHtmlPreview({cwd,path,raw,name,onRunning}:{cwd:string;path:string;raw:string;name:string;onRunning:(value:boolean)=>void}) {
  const t=useT();
  const projects=useStore(s=>s.projects);
  const connection=useStore(s=>s.connection);
  const epoch=useHostImageEpoch();
  const scope=useMemo(()=>interactiveScope(cwd,path,(projects??[]).map(p=>p.path)),[cwd,path,projects]);
  const [setup,setSetup]=useState(false);
  const [refs,setRefs]=useState("");
  const [document,setDocument]=useState<string|null>(null);
  const [error,setError]=useState("");
  const [loading,setLoading]=useState(false);
  const active=useRef<AbortController|null>(null);
  function stop(){
    active.current?.abort();active.current=null;setDocument(null);setLoading(false);setSetup(false);setError("");onRunning(false);
  }
  useEffect(()=>{stop();return()=>{active.current?.abort();};},[cwd,path,raw,epoch,connection,scope?.cwd]);
  const run=async()=>{
    if(!scope||loading||connection!=="open")return;
    const list=[...new Set(refs.split(/\r?\n/).map(p=>p.trim()).filter(Boolean))];
    if(list.length>16||list.some(ref=>!resolveAsset(scope.path,ref))){setError(t("preview.interactiveInvalidPaths"));return;}
    const controller=new AbortController();active.current=controller;setLoading(true);setError("");
    try{
      // Re-read the selected source under exactly the approved root; a changed file must be approved again.
      const source=await client().request("workspace.readFile",{cwd:scope.cwd,path:scope.path,workspaceOnly:true});
      if(controller.signal.aborted)return;
      if(source.content.kind!=="text"||source.content.truncated||source.content.text!==raw)throw Error(t("preview.interactiveChanged"));
      const assets=await loadInteractiveAssets(scope,list,(root,file)=>client().request("workspace.readFile",{cwd:root,path:file,workspaceOnly:true}),controller.signal);
      if(controller.signal.aborted)return;
      setDocument(buildInteractiveHtml(raw,scope,assets,t("preview.interactiveMissing")));onRunning(true);
    }catch(e){if(!controller.signal.aborted)setError(e instanceof Error?e.message:t("preview.loadFailed"));}
    finally{if(!controller.signal.aborted)setLoading(false);}
  };
  if(!scope)return null;
  if(document)return <div className="flex min-h-52 flex-1 flex-col">
    <div className="px-3 py-2 text-xs text-muted-foreground">{t("preview.interactiveRunning")} <button className="ms-2 underline cursor-pointer" onClick={stop}>{t("preview.interactiveStop")}</button></div>
    <iframe data-interactive-preview sandbox="allow-scripts" referrerPolicy="no-referrer" allow="camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'; payment 'none'; usb 'none'; serial 'none'; bluetooth 'none'; clipboard-read 'none'; clipboard-write 'none'" srcDoc={document} title={name} className="w-full min-w-0 flex-1 border-0 bg-white"/>
  </div>;
  return <div className="px-3 pb-2 text-xs">
    {!setup?<button type="button" className="text-primary underline cursor-pointer" onClick={()=>{setRefs(explicitRefs(raw).join("\n"));setSetup(true);}}>{t("preview.interactiveRun")}</button>:
    <div className="space-y-2 rounded-md border p-2">
      <p className="text-muted-foreground">{t("preview.interactiveWarning")}</p>
      <label className="block">{t("preview.interactiveResources")}<textarea className="block min-h-20 mt-1 w-full rounded-md border bg-background p-1 font-mono text-xs" value={refs} onChange={e=>setRefs(e.target.value)} disabled={loading}/></label>
      {error&&<p role="alert" className="text-destructive">{error}</p>}
      <button type="button" className="rounded border px-2 py-1 cursor-pointer" disabled={loading} onClick={()=>void run()}>{loading?t("common.loading"):t("preview.interactiveTrust")}</button>
      <button type="button" className="ms-2 underline cursor-pointer" onClick={stop}>{t("preview.interactiveStop")}</button>
    </div>}
  </div>;
}
