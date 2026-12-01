import { GaugeIcon } from "lucide-react";
import type { AgentInfo, ThreadUsage } from "~/api/types";
import { useT } from "~/i18n";
import { formatTokens } from "~/lib/format";
import { usePrefs } from "~/state/prefs";
import { useNow } from "../hooks";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/overlay";
import { rateLimitSource, limitLevel, resetLabel, shownPercent, snapshotAge, remainingPercent, usedPercent, shortLimitLabel, UsageHairline, usageValueClass } from "./RateLimits";

/** Account quota follows the selected harness; context belongs to a real active session. */
export function HeaderUsage({ agent, usage }: { agent?: AgentInfo | null; usage?: ThreadUsage | null }) {
  const t=useT();
  const showContext=usePrefs(s=>s.composerShowContext);
  const showLimits=usePrefs(s=>s.composerShowLimits);
  const display=usePrefs(s=>s.usageDisplay);
  const now=useNow(30_000);
  const used=usage?.lastTurn?.contextUsed ?? usage?.lastTurn?.input ?? null;
  const window=usage?.lastTurn?.contextWindow ?? usage?.total?.contextWindow ?? null;
  const ratio=showContext && used!==null && window!==null && window>0 ? Math.max(0,Math.min(1,used/window)) : null;
  const source=rateLimitSource(usage,agent);
  const limits=showLimits?source.limits:[];
  const top=[...limits].sort((a,b)=>b.usedPercent-a.usedPercent)[0];
  const age=snapshotAge(source.updatedAt,now,t);
  if(ratio===null&&!top)return null;
  const percent=Math.round((ratio??0)*100);
  const tone=percent>=90?"error":percent>=80?"warning":null;
  const primaryKey=display==="used"?"usage.used":"usage.remaining";
  const secondaryKey=display==="used"?"usage.remaining":"usage.used";
  return <Popover>
    <PopoverTrigger data-header-usage data-no-drag aria-label={[agent?.name,ratio!==null?t("composer.contextUsed",{n:percent}):null,top?t("usage.limits")+": "+t(primaryKey,{n:shownPercent(top,display)}):null].filter(Boolean).join(" · ")}
      className="inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-1.5 text-xs text-muted-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring">
      {ratio!==null?<span className="inline-flex items-center gap-1">
        <svg width="15" height="15" viewBox="0 0 16 16" className="-rotate-90 shrink-0" aria-hidden>
          <circle cx="8" cy="8" r="6" fill="none" strokeWidth="2.25" className="stroke-muted-foreground/25"/>
          <circle cx="8" cy="8" r="6" fill="none" strokeWidth="2.25" strokeLinecap="round" strokeDasharray={2*Math.PI*6} strokeDashoffset={2*Math.PI*6*(1-ratio)} className={tone==="error"?"stroke-error":tone==="warning"?"stroke-warning":"stroke-muted-foreground"}/>
        </svg>
        <span className={usageValueClass(tone)+" max-sm:hidden"}>{percent}%</span>
      </span>:null}
      {top?<span className="inline-flex items-center gap-1">
        <GaugeIcon className="size-4 shrink-0"/>
        <span className={usageValueClass(limitLevel(top))+" max-sm:hidden"}>{shownPercent(top,display)}%</span>
      </span>:null}
    </PopoverTrigger>
    <PopoverPopup align="end" className="w-[min(22rem,calc(100vw-1rem))] p-3">
      <div className="mb-2 text-sm font-medium">{agent?.name??t("usage.limits")}</div>
      {ratio!==null?<div className="mb-3 flex flex-col gap-1 text-xs">
        <div className="flex justify-between gap-2"><span>{t("composer.contextUsed",{n:percent})}</span><span className="text-muted-foreground tabular-nums">{t("composer.contextTokens",{used:formatTokens(used!),window:formatTokens(window!)})}</span></div>
        <UsageHairline fill={percent} tone={tone} className="w-full"/>
      </div>:null}
      {limits.length?<div className="flex flex-col gap-2 text-xs">
        <span className="font-medium">{t("usage.limits")}</span>
        {limits.map(limit=><div key={limit.label} className="flex flex-col gap-1">
          <div className="flex items-center justify-between gap-2"><span title={limit.label}>{shortLimitLabel(limit.label)}</span><span className={usageValueClass(limitLevel(limit))}>{t(primaryKey,{n:shownPercent(limit,display)})}</span></div>
          <UsageHairline fill={shownPercent(limit,display)} tone={limitLevel(limit)} className="w-full"/>
          <div className="flex justify-between gap-2 text-muted-foreground"><span>{t(secondaryKey,{n:display==="used"?remainingPercent(limit):usedPercent(limit)})}</span><span>{resetLabel(limit,now,t)}</span></div>
        </div>)}
        {age?<span className="text-muted-foreground">{age}</span>:null}
        {source.provider?<span className="text-muted-foreground">{t("usage.routed",{provider:source.provider})}</span>:null}
      </div>:null}
    </PopoverPopup>
  </Popover>;
}
