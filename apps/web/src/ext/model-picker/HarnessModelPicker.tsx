import { ArrowRightLeftIcon, CheckIcon, ChevronDownIcon, RefreshCwIcon, SearchIcon, ShieldOffIcon, StarIcon, XIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { AgentInfo, ConfigOption } from "~/api/types";
import { cn } from "~/lib/utils";
import { useT } from "~/i18n";
import { getPrefs, savePrefs, usePrefs } from "~/state/prefs";
import { toast } from "~/state/toast";
import { AgentIcon } from "~/components/AgentIcon";
import { Menu, MenuGroupLabel, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger, Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/overlay";
import { Spinner } from "~/components/ui/primitives";
import { composerControlClass } from "~/components/chat/OptionPicker";
import { isDangerChoice, optionText, prepare } from "~/components/chat/optionChoices";

export type FavoriteModel = { agentId: string; value: string; label: string };
type Props = {
  agents: AgentInfo[]; agent?: AgentInfo|null; agentName: string;
  options: ConfigOption[]; defaults?: Record<string,string>;
  open: boolean; onOpenChange: (v:boolean)=>void;
  query: string; onQuery: (v:string)=>void;
  onAgentChange?: (id:string)=>void; onOptionChange:(id:string,value:string)=>void;
  loading?:boolean; refreshing?:boolean; disabled?:boolean; switching?:boolean; hint?:string; error?:string;
  onDiscover?:()=>void; onRefresh?:()=>void; extra?:ReactNode;
};
const same = (a:FavoriteModel,b:FavoriteModel)=>a.agentId===b.agentId&&a.value===b.value;

const modelFamilyIcons: Record<string, string> = {
  anthropic: "claude",
  claude: "claude",
  opus: "claude",
  sonnet: "claude",
  haiku: "claude",
  google: "gemini",
  gemini: "gemini",
  gemma: "gemini",
  openai: "codex",
  gpt: "codex",
  chatgpt: "codex",
  codex: "codex",
  o1: "codex",
  o3: "codex",
  o4: "codex",
  xai: "grok",
  grok: "grok",
  deepseek: "deepseek",
  "深度求索": "deepseek",
  kimi: "kimi",
  moonshot: "kimi",
  moonshotai: "kimi",
  "月之暗面": "kimi",
  qwen: "qwen-code",
  qwq: "qwen-code",
  qvq: "qwen-code",
  alibaba: "qwen-code",
  tongyi: "qwen-code",
  "通义千问": "qwen-code",
  "千问": "qwen-code",
  meta: "meta",
  llama: "meta",
  mistral: "mistral",
  mistralai: "mistral",
  mixtral: "mistral",
  codestral: "mistral",
  devstral: "mistral",
  ministral: "mistral",
  pixtral: "mistral",
  glm: "zhipu",
  zhipu: "zhipu",
  zai: "zhipu",
  "智谱": "zhipu",
  minimax: "minimax",
  m1: "minimax",
  m2: "minimax",
  doubao: "doubao",
  seed: "doubao",
  bytedance: "doubao",
  "豆包": "doubao",
  ernie: "wenxin",
  wenxin: "wenxin",
  "文心": "wenxin",
  hunyuan: "hunyuan",
  "混元": "hunyuan",
};

function modelIconId(agentId: string, name: string, value: string) {
  for (const model of [name, value]) {
    for (const segment of model.normalize("NFKC").toLowerCase().split(/[/:]/).reverse()) {
      const family = segment.trim().replace(/^z[.-]ai\b/, "zai").match(/^(?:[mo][1-4](?!\d)|[a-z]+|\p{Script=Han}+)/u)?.[0];
      if (family && Object.hasOwn(modelFamilyIcons, family)) return modelFamilyIcons[family]!;
    }
  }
  return agentId;
}

/** Normalize presentation only; native choice IDs and supported values stay unchanged. */
function reasoningLabel(value:string,label:string){
  if (/^(xhigh|extra[-_ ]?high)$/i.test(value)||/^xhigh$/i.test(label)) return "Extra High";
  return label;
}
function optionLabel(option:ConfigOption){
  if(option.category==="thought_level")return "Reasoning";
  if(/collaboration/i.test(option.id+" "+option.name))return "Mode";
  if(/sandbox/i.test(option.name)||option.id==="permissions")return "Sandbox";
  if(/approval/i.test(option.id+" "+option.name))return "Approval";
  return option.name;
}
function OptionGroup({option,defaultValue,disabled,onChange,modelLabel}:{
  option:ConfigOption;defaultValue?:string;disabled?:boolean;onChange:(v:string)=>void;modelLabel?:string;
}){
  const t=useT();
  const choices=prepare(option,t);
  const reasoning=option.category==="thought_level";
  const name=optionText(t,optionLabel(option));
  return <section data-picker-option={option.id} className="min-w-0">
    <div className="flex min-h-9 items-center justify-between gap-2 border-b border-border/70 px-2 text-xs text-muted-foreground" title={option.description??option.name}>
      <span className="shrink-0">{name}</span>
      {reasoning&&modelLabel?<span className="min-w-0 truncate text-[11px]" title={modelLabel}>{modelLabel}</span>:null}
    </div>
    <div role="group" aria-label={name} className="flex flex-col gap-0.5 py-1">
      {choices.map(c=><button key={c.value} type="button" disabled={disabled} aria-pressed={c.value===option.currentValue}
        data-picker-value={c.value} title={c.description??c.label} onClick={()=>{if(c.value!==option.currentValue)onChange(c.value)}}
        className={cn("flex min-h-8 w-full min-w-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent disabled:opacity-50 max-sm:min-h-10",
          c.value===option.currentValue&&"bg-accent/70 text-foreground",c.danger&&"text-warning-foreground")}>
        {c.danger?<ShieldOffIcon className="size-3.5 shrink-0"/>:null}
        <span className="min-w-0 flex-1 break-words">{reasoning?reasoningLabel(c.value,c.label):c.label}</span>
        {c.value===option.currentValue?<CheckIcon className="size-3.5 shrink-0"/>:defaultValue===c.value?<span className="shrink-0 text-[10px] text-muted-foreground">Default</span>:null}
      </button>)}
    </div>
  </section>
}

/** One compact control per native policy, with all choices in a small menu. */
function PolicyPicker({option,disabled,onChange,mobile=false}:{
  option:ConfigOption;disabled?:boolean;onChange:(v:string)=>void;mobile?:boolean;
}){
  const t=useT();
  const choices=prepare(option,t);
  const current=choices.find(c=>c.value===option.currentValue);
  const name=optionText(t,optionLabel(option));
  return <Menu modal={false}>
    <MenuTrigger data-picker-policy={option.id} data-policy-current={option.currentValue}
      disabled={disabled} aria-label={option.name+": "+(current?.label??"")}
      title={option.name+": "+(current?.label??"")+" — "+(current?.description??option.description??"")}
      className={cn("flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent data-popup-open:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
        mobile?"min-h-11 w-full border border-border/60":"h-10 flex-1")}>
      <span className={cn("min-w-0 flex-1",mobile?"flex items-center justify-between gap-2":"flex flex-col gap-0.5")}>
        <span className="truncate text-[11px] leading-none text-muted-foreground">{name}</span>
        <span className={cn("flex min-w-0 items-center gap-1 text-xs font-medium",current?.danger&&"text-warning-foreground")}>
          {current?.danger?<ShieldOffIcon className="size-3 shrink-0"/>:null}<span className="truncate">{current?.label??"—"}</span>
        </span>
      </span>
      <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground"/>
    </MenuTrigger>
    <MenuPopup side="top" align="start" className="w-56 max-w-[calc(100vw-2rem)]">
      <MenuGroupLabel>{name}</MenuGroupLabel>
      <MenuRadioGroup value={option.currentValue} onValueChange={value=>{if(value!==option.currentValue)onChange(String(value))}}>
        {choices.map(c=><MenuRadioItem key={c.value} value={c.value} data-policy-option={option.id} data-picker-value={c.value}
          className={cn("min-h-9 max-sm:min-h-11",c.danger&&"text-warning-foreground")} title={c.description??c.label}>
          {c.danger?<ShieldOffIcon className="size-3.5 shrink-0"/>:null}<span className="min-w-0 flex-1 wrap-anywhere line-clamp-2">{c.label}</span>
        </MenuRadioItem>)}
      </MenuRadioGroup>
    </MenuPopup>
  </Menu>
}

export function HarnessModelPicker(p:Props){
  const t=useT();
  const favorites=usePrefs(s=>s.favoriteModels);
  const [favoriteView,setFavoriteView]=useState(false);
  const [mobileSettings,setMobileSettings]=useState(false);
  const pending=useRef<FavoriteModel|null>(null);
  const modelList=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    if(!p.open)return;
    const frame=requestAnimationFrame(()=>{
      const list=modelList.current;
      const current=list?.querySelector('[data-picker-model][aria-pressed="true"]');
      if(!list||!current)return;
      const box=list.getBoundingClientRect(), row=current.getBoundingClientRect();
      list.scrollTop+=row.top+row.height/2-(box.top+box.height/2);
    });
    return ()=>cancelAnimationFrame(frame);
  },[p.open,p.agent?.id,favoriteView,p.loading]);
  const attemptedDiscovery=useRef(false);
  const model=p.options.find(o=>o.category==="model");
  const reasoning=p.options.filter(o=>o.category==="thought_level");
  const modes=p.options.filter(o=>o.category==="mode"||/permission|sandbox|approval|service.?tier|speed|fast|mode/i.test(o.id)&&o.category!=="model"&&o.category!=="thought_level");
  const right=p.options.filter(o=>o.category!=="model"&&!modes.includes(o));
  const current=model?.choices.find(c=>c.value===model.currentValue);
  const level=reasoning.map(o=>{const c=o.choices.find(c=>c.value===o.currentValue);return c?reasoningLabel(c.value,c.name):""}).filter(Boolean).join(" ");
  const dangerous=p.options.some(o=>o.choices.some(c=>c.value===o.currentValue&&isDangerChoice(o,c)));
  const loadingOrSwitching = p.loading || p.switching;
  const triggerIconSlot = cn(
    "flex w-3.5 shrink-0 items-center justify-center sm:contents",
    !loadingOrSwitching && !dangerous && !p.agent && "max-sm:hidden",
    !loadingOrSwitching && !dangerous && current && "max-[380px]:hidden",
  );
  const label=[current?.name??p.agentName??"Model",level].filter(Boolean).join(" ");
  const catalog=(model?.choices??[]).map(c=>({agentId:p.agent?.id??"",value:c.value,label:c.name}));
  const availableAgents=new Set(p.agents.filter(a=>a.installed&&!a.error).map(a=>a.id));
  const rows=(favoriteView?favorites.filter(f=>availableAgents.has(f.agentId)):catalog).filter(f=>(f.label+" "+f.value).toLowerCase().includes(p.query.toLowerCase()));
  const changeFavorite=(f:FavoriteModel)=>{
    const prev=getPrefs().favoriteModels??[];
    const next=prev.some(v=>same(v,f))?prev.filter(v=>!same(v,f)):[...prev,f].slice(-100);
    savePrefs({favoriteModels:next},true);usePrefs.setState({favoriteModels:next});
  };
  useEffect(()=>{
    if(!p.open){pending.current=null;setMobileSettings(false);}
  },[p.open]);
  useEffect(()=>{
    const f=pending.current;
    if(!f||!p.open||p.loading||p.agent?.id!==f.agentId)return;
    if(!model?.choices.length && !attemptedDiscovery.current && p.onDiscover){attemptedDiscovery.current=true;p.onDiscover();return;}
    pending.current=null;
    if(model?.choices.some(c=>c.value===f.value)){if(model.currentValue!==f.value)p.onOptionChange(model.id,f.value);}
    else toast.error("Saved model is not available. Reload native options or select another model.");
  },[p.open,p.agent?.id,p.loading,model,p.onOptionChange]);
  const select=(f:FavoriteModel)=>{
    if(f.agentId!==p.agent?.id){attemptedDiscovery.current=false;pending.current=f;p.onAgentChange?.(f.agentId);return;}
    if(model?.choices.some(c=>c.value===f.value)){if(model.currentValue!==f.value)p.onOptionChange(model.id,f.value);}
    else toast.error("Saved model is not available.");
  };
  const groups=(options:ConfigOption[])=>options.map(o=><OptionGroup key={o.id} option={o} defaultValue={p.defaults?.[o.id]} disabled={p.loading||p.disabled} onChange={value=>p.onOptionChange(o.id,value)} modelLabel={current?.name}/>);
  const policies=(mobile=false)=>modes.map(o=><PolicyPicker key={o.id} option={o} disabled={p.loading||p.disabled} onChange={value=>p.onOptionChange(o.id,value)} mobile={mobile}/>);
  return <Popover open={p.open} onOpenChange={v=>{p.onOpenChange(v);if(!v)p.onQuery("");}}>
    <PopoverTrigger aria-label="Harness and model" data-harness-model-picker data-handoff-pending={p.switching||undefined}
      title={[label,p.hint,p.error,dangerous?"Permissions relaxed":null].filter(Boolean).join(" · ")} disabled={p.disabled}
      className={cn(composerControlClass,"min-w-0 shrink max-w-[min(24rem,100%)] rounded-full bg-accent/70 px-2.5 max-sm:gap-0.75 max-sm:px-0.75 max-sm:text-xs max-sm:[&_svg]:mx-0",
        p.switching&&"bg-success/10 text-success-foreground ring-1 ring-inset ring-success/25")}>
      <span className={triggerIconSlot}>
        {p.loading?<Spinner className="size-3.5 shrink-0"/>:p.switching?<ArrowRightLeftIcon className="size-3.5 shrink-0"/>:null}
        {p.agent?<AgentIcon agentId={current ? modelIconId(p.agent.id, current.name, current.value) : p.agent.id} className={cn("size-3.5 shrink-0",loadingOrSwitching&&"max-sm:hidden")}/>:null}
      </span>
      <span className="min-w-0 truncate max-sm:text-center max-sm:leading-none">{current?.name??p.agentName??"Model"}</span>
      {level?<span className="ms-0.5 shrink-0 text-muted-foreground max-sm:hidden">{level}</span>:null}
      <span className={triggerIconSlot}>
        {dangerous?<ShieldOffIcon className="size-3.5 shrink-0 text-warning-foreground"/>:null}
      </span>
    </PopoverTrigger>
    <PopoverPopup side="top" align="end" className="w-[min(39rem,calc(100vw-1rem))] max-w-[calc(100vw-1rem)] overflow-hidden p-0">
      <div data-harness-panel className="flex min-h-0 flex-col">
        <div className="flex h-[min(22rem,52dvh,calc(var(--available-height,75dvh)-3.5rem))] min-h-0">
          <div className="flex w-11 shrink-0 flex-col gap-1 overflow-y-auto border-r bg-muted/30 p-1">
            <button type="button" aria-label="Favorite models" aria-pressed={favoriteView} title="Favorite models" onClick={()=>{pending.current=null;setFavoriteView(true);p.onQuery("");setMobileSettings(false)}} className={cn("flex h-9 items-center justify-center rounded-md hover:bg-accent",favoriteView&&"bg-accent")}><StarIcon className="size-4" fill={favoriteView?"currentColor":"none"}/></button>
            <div className="border-t"/>
            {p.agents.map(a=><button type="button" key={a.id} title={a.name} aria-label={a.name} aria-pressed={!favoriteView&&a.id===p.agent?.id} disabled={!a.installed||!!a.error} onClick={()=>{pending.current=null;setFavoriteView(false);setMobileSettings(false);p.onQuery("");p.onAgentChange?.(a.id)}} className={cn("flex h-10 shrink-0 items-center justify-center rounded-md hover:bg-accent disabled:opacity-40",!favoriteView&&a.id===p.agent?.id&&"bg-accent ring-1 ring-inset ring-border")}><AgentIcon agentId={a.id} className="size-5"/></button>)}
          </div>
          <div className={cn("flex min-w-0 flex-1 flex-col",mobileSettings&&"max-sm:hidden")}>
            <div className="flex items-center gap-2 border-b px-3 py-2">
              <SearchIcon className="size-4 shrink-0 text-muted-foreground"/>
              <input aria-label="Search models" value={p.query} onChange={e=>p.onQuery(e.target.value)} placeholder="Search models..." className="min-w-0 flex-1 bg-transparent text-sm outline-none"/>
              {!favoriteView&&p.onRefresh&&p.agent?<button type="button" data-picker-refresh aria-label={t("composer.refreshModels")} title={t("composer.refreshModels")} disabled={p.loading||p.refreshing||p.disabled} onClick={p.onRefresh} className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-50"><RefreshCwIcon className={cn("size-3.5",p.refreshing&&"animate-spin")}/></button>:null}
            </div>
            <div ref={modelList} className="min-h-0 flex-1 overflow-y-auto p-1">
              {p.error?<div role="alert" className="mx-1 mb-1 rounded-md bg-warning/10 px-2 py-1.5 text-xs text-warning-foreground">{p.error}</div>:null}
              {p.loading?<div className="flex items-center gap-2 px-2 py-3 text-xs text-muted-foreground"><Spinner className="size-4"/>{t("common.loading")}</div>:null}
              {(!p.loading||favoriteView)&&rows.map(f=>{
                const selected=f.agentId===p.agent?.id&&f.value===model?.currentValue;
                const starred=favorites.some(v=>same(v,f));
                return <div key={JSON.stringify([f.agentId,f.value])} className={cn("group flex min-w-0 items-center rounded-md hover:bg-accent",selected&&"bg-accent")}>
                  <button type="button" data-picker-model={f.value} aria-pressed={selected} disabled={p.loading} onClick={()=>select(f)} className="flex min-w-0 flex-1 items-center gap-2 px-2 py-2 text-left text-sm max-sm:min-h-11">
                    <AgentIcon agentId={modelIconId(f.agentId, f.label, f.value)} className="size-4 shrink-0"/><span className="min-w-0 flex-1 line-clamp-2 wrap-anywhere" title={f.label}>{f.label}</span>{selected?<CheckIcon className="size-3.5 shrink-0"/>:null}
                  </button>
                  <button type="button" data-picker-star={f.value} aria-label={(starred?"Remove favorite: ":"Favorite: ")+f.label} aria-pressed={starred} onClick={()=>changeFavorite(f)} className={cn("shrink-0 rounded-md p-1.5 text-muted-foreground hover:bg-background/70",starred?"text-amber-500":"opacity-60 sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100")}><StarIcon className="size-3.5" fill={starred?"currentColor":"none"}/></button>
                </div>
              })}
              {!p.loading&&!rows.length?<div className="px-2 py-3 text-xs text-muted-foreground">{favoriteView?"Star a model to add it here.":model?.choices.length?t("palette.empty"):"No model options reported."}</div>:null}
              {!p.loading&&!favoriteView&&(!model?.choices.length||p.error)?<button type="button" className="px-2 py-2 text-xs underline" onClick={p.onDiscover}>{t("composer.loadOptions")}</button>:null}
            </div>
          </div>
          <div data-picker-settings className={cn("min-h-0 overflow-y-auto border-l bg-muted/15 p-1.5 sm:w-48 sm:shrink-0",mobileSettings?"min-w-0 flex-1 sm:flex-none":"max-sm:hidden")}>
            {groups([...reasoning,...right.filter(o=>!reasoning.includes(o))])}
            {!right.length?<div className="px-2 py-2 text-xs text-muted-foreground">No model settings available.</div>:null}
            {modes.length?<div className="mt-2 flex flex-col gap-1 border-t border-border/70 pt-2 sm:hidden">{policies(true)}</div>:null}
          </div>
        </div>
        <div data-picker-footer className="flex min-h-12 shrink-0 items-center gap-1 border-t border-border bg-muted/20 px-2 py-1">
          <div className="hidden min-w-0 flex-1 items-center gap-1 sm:flex">
            {policies()}
          </div>
          <div className="flex min-w-0 flex-1 items-center justify-between gap-2 sm:flex-none">
            <button type="button" data-mobile-picker-settings className="min-h-10 rounded-md px-2 py-1 text-xs hover:bg-accent sm:hidden" onClick={()=>setMobileSettings(v=>!v)}>{mobileSettings?"Models":"Reasoning & permissions"}</button>
            {p.extra?<div className="flex min-w-0 items-center gap-1">{p.extra}</div>:<span className="flex-1 sm:hidden"/>}
            <button type="button" aria-label="Close model settings" className="flex min-h-9 shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs hover:bg-accent" onClick={()=>p.onOpenChange(false)}><XIcon className="size-3.5"/>{t("common.close")}</button>
          </div>
        </div>
      </div>
    </PopoverPopup>
  </Popover>
}
