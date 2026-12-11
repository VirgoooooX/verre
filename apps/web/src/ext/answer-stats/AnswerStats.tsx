import type { ItemOf } from "~/api/types";
import { UsageHairline } from "~/components/chat/RateLimits";
import { useNow } from "~/components/hooks";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/overlay";
import { htmlLangTag, useLang, useT } from "~/i18n";
import { formatDuration, formatTokens } from "~/lib/format";
import { usePrefs } from "~/state/prefs";
import { formatLiveSpeed, liveSpeed } from "./liveSpeed";

export function LiveWorkingLabel({ threadId, duration }: { threadId: string; duration: string }) {
  const t = useT();
  const showStats = usePrefs((s) => s.showAnswerStats);
  return (
    <span className="inline-flex flex-wrap items-baseline gap-x-1.5 tabular-nums">
      <span className="live-tool-shine">{t("item.working", { duration })}</span>
      {showStats ? <LiveSpeedSuffix threadId={threadId} /> : null}
    </span>
  );
}

function LiveSpeedSuffix({ threadId }: { threadId: string }) {
  const locale = htmlLangTag(useLang());
  const now = useNow(500);
  const rate = liveSpeed.rate(threadId, now);
  return rate == null ? null : <span className="text-xs text-muted-foreground">· {formatLiveSpeed(rate, locale)}</span>;
}

export function AnswerStats({ item }: { item: ItemOf<"turn_end"> }) {
  const t = useT();
  const locale = htmlLangTag(useLang());
  const input = item.usage?.input ?? null;
  const output = item.usage?.output ?? null;
  const cached = item.usage?.cachedInput ?? null;
  const duration = item.durationMs == null ? null : formatDuration(item.durationMs);
  const total = input != null && output != null ? input + output : null;
  const rate = output != null && output > 0 && item.durationMs != null && item.durationMs > 0
    ? output * 1000 / item.durationMs : null;
  const cache = input != null && input > 0 && cached != null && cached <= input ? cached / input : null;
  const format = (value: number) => value.toLocaleString(locale);
  const speed = rate == null ? null : `${rate.toLocaleString(locale, { maximumFractionDigits: 1 })} token/s`;
  const cacheText = cache == null ? null : cache.toLocaleString(locale, { style: "percent", maximumFractionDigits: 1 });
  const summary = [
    duration,
    speed != null ? speed
      : total != null ? t("answerStats.tokensShort", { value: formatTokens(total) }) : null,
  ].filter(Boolean).join(" · ") || t("answerStats.title");
  const tokenRows = [
    [t("answerStats.total"), total == null ? null : format(total)],
    [t("answerStats.input"), input == null ? null : format(input)],
    [t("answerStats.output"), output == null ? null : format(output)],
  ].filter((row): row is [string, string] => row[1] != null);
  const timingRows = [
    [t("answerStats.duration"), duration],
    [t("answerStats.average"), speed],
  ].filter((row): row is [string, string] => row[1] != null);
  const hasTokenSection = tokenRows.length > 0 || cacheText != null;
  return (
    <Popover>
      <PopoverTrigger openOnHover className="-mx-1 min-h-6 cursor-pointer whitespace-nowrap rounded-sm px-1 text-left text-xs/none text-muted-foreground hover:bg-accent/60 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring data-[popup-open]:bg-accent/60 pointer-coarse:min-h-11">
        {summary}
      </PopoverTrigger>
      <PopoverPopup side="top" align="start" initialFocus={false} className="w-60 max-w-[calc(100vw-2rem)] overflow-hidden p-0">
        <div className="flex items-center justify-between border-b border-border/60 px-3 py-2">
          <span className="font-medium text-xs text-foreground">{t("answerStats.title")}</span>
        </div>
        <div className="divide-y divide-border/50">
          {hasTokenSection ? (
            <div className="flex flex-col gap-1.5 px-3 py-2.5 text-xs tabular-nums">
              {tokenRows.map(([label, value]) => (
                <div key={label} className="flex items-center justify-between gap-3">
                  <span className="text-muted-foreground">{label}</span>
                  <span className="font-medium text-foreground/80">{value}</span>
                </div>
              ))}
              {cacheText != null ? (
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 text-muted-foreground">{t("answerStats.cache")}</span>
                  <UsageHairline fill={Math.round((cache ?? 0) * 100)} tone={null} className="w-12" />
                  <span className="shrink-0 text-right font-medium text-foreground/80">{cacheText}</span>
                </div>
              ) : null}
            </div>
          ) : null}
          {timingRows.length > 0 ? (
            <div className="flex flex-col gap-1.5 px-3 py-2.5 text-xs tabular-nums">
              {timingRows.map(([label, value]) => (
                <div key={label} className="flex items-center justify-between gap-3">
                  <span className="text-muted-foreground">{label}</span>
                  <span className="font-medium text-foreground/80">{value}</span>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
