import { GaugeIcon } from "lucide-react";
import type { AgentInfo, RateLimit, ThreadUsage } from "~/api/types";
import { useT } from "~/i18n";
import { formatTokens } from "~/lib/format";
import { usePrefs } from "~/state/prefs";
import { useNow } from "~/components/hooks";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/overlay";
import { composerControlClass } from "~/components/chat/OptionPicker";
import { rateLimitSource, quotaAwaitingRefresh, limitLevel, resetLabel, shortLimitLabel, shownPercent, snapshotAge, remainingPercent, usedPercent, UsageHairline, usageValueClass } from "~/components/chat/RateLimits";

function splitLimitLabel(label: string): { group: string | null; window: string } {
  const match = /^(.+?)\s*\(([^)]+)\)$/.exec(label.trim());
  if (match) return { group: match[1]!.trim(), window: match[2]!.trim() };
  return { group: null, window: label.trim() };
}

function limitWindowLabel(label: string) {
  return shortLimitLabel(splitLimitLabel(label).window);
}

function selectModelPoolLimits(limits: RateLimit[], modelId?: string | null) {
  const groups = new Set(limits.map((item) => splitLimitLabel(item.label).group).filter(Boolean));
  if (groups.size <= 1) return limits;
  const lower = (modelId ?? "").toLowerCase();
  const matchGroup = (group: string | null) => {
    if (!group) return false;
    const g = group.toLowerCase();
    if (/(claude|sonnet|opus|haiku|gpt|openai|o1|o3|o4)/.test(lower)) {
      return g.includes("claude") || g.includes("gpt") || g.includes("3p");
    }
    if (/(gemini|orchestrator)/.test(lower)) {
      return g.includes("gemini");
    }
    return false;
  };
  const matched = limits.filter((limit) => matchGroup(splitLimitLabel(limit.label).group));
  if (matched.length > 0) return matched;
  const firstGroup = splitLimitLabel(limits[0]!.label).group;
  return firstGroup ? limits.filter((limit) => splitLimitLabel(limit.label).group === firstGroup) : limits;
}

/** Account quota follows the selected harness; context belongs to a real active session. */
export function ComposerUsage({ agent, usage, modelId }: { agent?: AgentInfo | null; usage?: ThreadUsage | null; modelId?: string | null }) {
  const t=useT();
  const showContext=usePrefs(s=>s.composerShowContext);
  const showLimits=usePrefs(s=>s.composerShowLimits);
  const display=usePrefs(s=>s.usageDisplay);
  const now=useNow(30_000);
  const used=usage?.lastTurn?.contextUsed ?? null;
  const window=usage?.lastTurn?.contextWindow ?? null;
  const ratio=showContext && used!==null && window!==null && window>0 ? Math.max(0,Math.min(1,used/window)) : null;
  const source=rateLimitSource(usage,agent);
  const limits=showLimits?source.limits:[];
  const pending = (limit: RateLimit) => quotaAwaitingRefresh(source, limit, now);
  const quotaTone = (limit: RateLimit) => pending(limit) ? null : limitLevel(limit, now);
  const labels=limits.map((limit) => limit.label);
  const inlineLimits=selectModelPoolLimits(limits, modelId);
  const shortWindow = inlineLimits.find((limit) => limitWindowLabel(limit.label) === "5h");
  const weeklyWindow = inlineLimits.find((limit) => ["7d", "1w"].includes(limitWindowLabel(limit.label)));
  const shown = shortWindow || weeklyWindow
    ? [shortWindow, weeklyWindow].filter((limit) => limit !== undefined)
    : [...inlineLimits].sort((a, b) => b.usedPercent - a.usedPercent).slice(0, 1);
  const age=snapshotAge(source.updatedAt,now,t);
  if(ratio===null&&!shown.length)return null;
  const percent=Math.round((ratio??0)*100);
  const tone=percent>=90?"error":percent>=80?"warning":null;
  const primaryKey=display==="used"?"usage.used":"usage.remaining";
  const secondaryKey=display==="used"?"usage.remaining":"usage.used";
  return <Popover>
    <PopoverTrigger data-composer-usage aria-label={[
      agent?.name,
      ratio !== null ? t("composer.contextUsed", { n: percent }) : null,
      ...shown.map((limit) => `${limitWindowLabel(limit.label)} ${pending(limit) ? t("usage.refreshPending") : t(primaryKey, { n: shownPercent(limit, display) })}`),
    ].filter(Boolean).join(" · ")}
      className={`${composerControlClass} px-1.5 font-normal tabular-nums max-sm:px-1 max-sm:text-xs`}>
      {ratio!==null?<span className={`inline-flex items-center gap-1 ${shown.length ? "max-sm:hidden" : ""}`}>
        <svg viewBox="0 0 16 16" className="size-3.5 shrink-0 -rotate-90" aria-hidden>
          <circle cx="8" cy="8" r="6" fill="none" strokeWidth="2.25" className="stroke-muted-foreground/25"/>
          <circle cx="8" cy="8" r="6" fill="none" strokeWidth="2.25" strokeLinecap="round" strokeDasharray={2*Math.PI*6} strokeDashoffset={2*Math.PI*6*(1-ratio)} className={tone==="error"?"stroke-error":tone==="warning"?"stroke-warning":"stroke-muted-foreground"}/>
        </svg>
        <span className={usageValueClass(tone)+" max-sm:hidden"}>{percent}%</span>
      </span>:null}
      {shown.length ? <span className="inline-flex items-center gap-1.5 max-[380px]:grid max-[380px]:gap-0 max-[380px]:leading-[13px]">
        <GaugeIcon className="size-3.5 shrink-0 max-sm:hidden" aria-hidden/>
        {shown.map((limit) => <span key={limit.label} className={`inline-flex items-baseline justify-between gap-1 ${usageValueClass(quotaTone(limit))}`}>
          <span className="max-sm:max-w-[4ch] max-sm:truncate">{limitWindowLabel(limit.label)}</span>
          <span>{pending(limit) ? "—" : `${shownPercent(limit, display)}%`}</span>
        </span>)}
      </span> : null}
    </PopoverTrigger>
    <PopoverPopup side="top" align="end" className="w-[min(22rem,calc(100vw-1rem))] p-3">
      <div className="mb-2 text-sm font-medium">{agent?.name??t("usage.limits")}</div>
      {ratio!==null?<div className="mb-3 flex flex-col gap-1 text-xs">
        <div className="flex justify-between gap-2"><span>{t("composer.contextUsed",{n:percent})}</span><span className="text-muted-foreground tabular-nums">{t("composer.contextTokens",{used:formatTokens(used!),window:formatTokens(window!)})}</span></div>
        <UsageHairline fill={percent} tone={tone} className="w-full"/>
      </div>:null}
      {limits.length?<div className="flex flex-col gap-2 text-xs">
        <span className="font-medium">{t("usage.limits")}</span>
        {limits.map(limit=><div key={limit.label} className="flex flex-col gap-1">
          <div className="flex items-center justify-between gap-2"><span title={limit.label}>{shortLimitLabel(limit.label, labels)}</span><span className={usageValueClass(quotaTone(limit))}>{pending(limit) ? "—" : t(primaryKey,{n:shownPercent(limit,display)})}</span></div>
          <UsageHairline fill={pending(limit) ? 0 : shownPercent(limit,display)} tone={quotaTone(limit)} className="w-full"/>
          <div className="flex justify-between gap-2 text-muted-foreground"><span>{pending(limit) ? "—" : t(secondaryKey,{n:display==="used"?remainingPercent(limit):usedPercent(limit)})}</span><span>{resetLabel(limit,now,t,pending(limit))}</span></div>
        </div>)}
        {age?<span className="text-muted-foreground">{age}</span>:null}
        {source.provider?<span className="text-muted-foreground">{t("usage.routed",{provider:source.provider})}</span>:null}
      </div>:null}
    </PopoverPopup>
  </Popover>;
}
