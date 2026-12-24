import { useId } from "react";
import type { ItemOf } from "~/api/types";
import { UsageHairline } from "~/components/chat/RateLimits";
import { useNow } from "~/components/hooks";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/overlay";
import { htmlLangTag, useLang, useT } from "~/i18n";
import { formatDuration, formatTokens } from "~/lib/format";
import { usePrefs } from "~/state/prefs";
import { formatLiveSpeed, liveSpeed } from "./liveSpeed";
import { speedBarFill, speedTextColor } from "./speedStyle";

export function LiveWorkingRow({ threadId, duration }: { threadId: string; duration: string }) {
  const t = useT();
  const showStats = usePrefs((s) => s.showAnswerStats);
  return (
    <div
      role="status"
      aria-live="polite"
      className="mt-1 flex min-h-6 w-full min-w-0 select-none flex-wrap items-center gap-x-2 gap-y-1 px-0.5 py-0.5 text-xs tabular-nums"
    >
      <span className="live-working-chip">
        <LiveWorkingRing />
        <span>{t("status.running")}</span>
      </span>
      <span className="inline-flex flex-wrap items-baseline gap-x-1.5 text-muted-foreground">
        <span>{duration}</span>
        {showStats ? <LiveSpeedSuffix threadId={threadId} /> : null}
      </span>
    </div>
  );
}

function LiveWorkingRing() {
  const id = useId();
  const tailId = `${id}-tail`;
  const headId = `${id}-head`;
  return (
    <svg aria-hidden viewBox="0 0 12 12" fill="none" className="live-working-ring">
      <defs>
        <linearGradient id={tailId} x1="6" y1="1" x2="6" y2="11" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--primary)" stopOpacity="0" />
          <stop offset="100%" stopColor="var(--primary)" stopOpacity="0.38" />
        </linearGradient>
        <linearGradient id={headId} x1="6" y1="11" x2="4.71" y2="1.17" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--primary)" stopOpacity="0.38" />
          <stop offset="100%" stopColor="var(--primary)" stopOpacity="1" />
        </linearGradient>
      </defs>
      <path d="M 6 1 A 5 5 0 0 1 6 11" stroke={`url(#${tailId})`} strokeWidth="1.8" />
      <path d="M 6 11 A 5 5 0 0 1 4.71 1.17" stroke={`url(#${headId})`} strokeWidth="1.8" />
      <circle cx="4.71" cy="1.17" r="0.9" fill="var(--primary)" />
    </svg>
  );
}

function LiveSpeedSuffix({ threadId }: { threadId: string }) {
  const locale = htmlLangTag(useLang());
  const now = useNow(500);
  const rate = liveSpeed.rate(threadId, now);
  if (rate == null) return null;
  return (
    <span className="inline-flex items-baseline gap-x-1.5 text-muted-foreground">
      <span aria-hidden className="text-muted-foreground/60">·</span>
      <span className="transition-colors duration-500" style={{ color: speedTextColor(rate, "muted") }}>
        {formatLiveSpeed(rate, locale)}
      </span>
    </span>
  );
}

function SpeedHairline({ rate }: { rate: number }) {
  const { percent, color } = speedBarFill(rate);
  return (
    <span aria-hidden className="relative block h-[3px] w-full overflow-hidden rounded-full bg-muted-foreground/20 dark:bg-muted-foreground/15">
      <span
        className="absolute inset-y-0 left-0 rounded-full transition-[width,background-color] duration-300"
        style={{ width: `max(${percent}%, 3px)`, backgroundColor: color }}
      />
    </span>
  );
}

export function AnswerStats({ item, threadId, setup, showSetup, started, thinking }: { item: ItemOf<"turn_end">; threadId?: string; setup?: string; showSetup?: boolean; started?: string | null; thinking?: string | null }) {
  const t = useT();
  const locale = htmlLangTag(useLang());
  const input = item.usage?.input ?? null;
  const output = item.usage?.output ?? null;
  const cached = item.usage?.cachedInput ?? null;
  const duration = item.durationMs == null ? null : formatDuration(item.durationMs);
  const total = input != null && output != null ? input + output : null;
  const resolvedSpeed = liveSpeed.turnSpeed(threadId, item);
  const cache = input != null && input > 0 && cached != null && cached <= input ? cached / input : null;
  const format = (value: number) => value.toLocaleString(locale);
  const speedText = resolvedSpeed == null
    ? null
    : `${resolvedSpeed.estimated ? "~" : ""}${resolvedSpeed.rate.toLocaleString(locale, { maximumFractionDigits: 1 })} token/s`;
  const cacheText = cache == null ? null : cache.toLocaleString(locale, { style: "percent", maximumFractionDigits: 1 });
  const fallbackTokens = speedText == null && total != null ? t("answerStats.tokensShort", { value: formatTokens(total) }) : null;
  const tokenRows = [
    [t("answerStats.total"), total == null ? null : format(total)],
    [t("answerStats.input"), input == null ? null : format(input)],
    [t("answerStats.output"), output == null ? null : format(output)],
  ].filter((row): row is [string, string] => row[1] != null);
  const hasTokenSection = tokenRows.length > 0 || cacheText != null;
  const hasTimingSection = duration != null || (resolvedSpeed != null && speedText != null);
  return (
    <Popover>
      <PopoverTrigger openOnHover className="-mx-1 min-h-6 cursor-pointer whitespace-nowrap rounded-sm px-1 text-left text-xs/none text-muted-foreground hover:bg-accent/60 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring data-[popup-open]:bg-accent/60 pointer-coarse:min-h-11">
        {setup && (showSetup || (duration == null && speedText == null && fallbackTokens == null)) ? <span>{setup}{duration != null || speedText != null || fallbackTokens != null ? " · " : ""}</span> : null}
        {duration != null || speedText != null || fallbackTokens != null ? (
          <>
            {duration}
            {duration != null && (speedText != null || fallbackTokens != null) ? " · " : null}
            {resolvedSpeed != null && speedText != null ? (
              <span style={{ color: speedTextColor(resolvedSpeed.rate, "muted") }}>{speedText}</span>
            ) : (
              fallbackTokens
            )}
          </>
        ) : (
          setup ? null : t("answerStats.title")
        )}
      </PopoverTrigger>
      <PopoverPopup side="top" align="start" initialFocus={false} className="w-60 max-w-[calc(100vw-2rem)] overflow-hidden p-0">
        <div className="flex items-center justify-between border-b border-border/60 px-3 py-2">
          <span className="font-medium text-xs text-foreground">{t("answerStats.title")}</span>
        </div>
        <div className="divide-y divide-border/50">
          {setup || started || thinking ? (
            <div className="flex flex-col gap-1 px-3 py-2.5 text-xs">
              {setup ? <span className="font-medium text-foreground">{setup}</span> : null}
              {started ? <span className="text-muted-foreground">{started}</span> : null}
              {thinking ? <span className="text-muted-foreground">{thinking}</span> : null}
            </div>
          ) : null}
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
          {hasTimingSection ? (
            <div className="flex flex-col gap-1.5 px-3 py-2.5 text-xs tabular-nums">
              {duration != null ? (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-muted-foreground">{t("answerStats.duration")}</span>
                  <span className="font-medium text-foreground/80">{duration}</span>
                </div>
              ) : null}
              {resolvedSpeed != null && speedText != null ? (
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-3">
                    <span className="min-w-0 text-muted-foreground">{t("answerStats.average")}</span>
                    <span className="shrink-0 font-medium" style={{ color: speedTextColor(resolvedSpeed.rate, "popover") }}>
                      {speedText}
                    </span>
                  </div>
                  <SpeedHairline rate={resolvedSpeed.rate} />
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
