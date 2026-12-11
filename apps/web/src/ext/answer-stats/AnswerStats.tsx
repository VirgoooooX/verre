import { useNow } from "~/components/hooks";
import type { ItemOf } from "~/api/types";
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
  const speed = rate?.toLocaleString(locale, { maximumFractionDigits: 1 });
  const summary = [
    duration,
    speed != null ? t("answerStats.speedShort", { value: speed })
      : total != null ? t("answerStats.tokensShort", { value: formatTokens(total) }) : null,
  ].filter(Boolean).join(" · ") || t("answerStats.title");
  const details = [
    [t("answerStats.total"), total == null ? null : format(total)],
    [t("answerStats.input"), input == null ? null : format(input)],
    [t("answerStats.output"), output == null ? null : format(output)],
    [t("answerStats.cache"), cache?.toLocaleString(locale, { style: "percent", maximumFractionDigits: 1 })],
    [t("answerStats.duration"), duration],
    [t("answerStats.average"), speed == null ? null : `${speed} token/s`],
  ];
  return (
    <Popover>
      <PopoverTrigger openOnHover className="min-h-6 cursor-pointer whitespace-nowrap rounded-sm text-left hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:min-h-11">
        {summary}
      </PopoverTrigger>
      <PopoverPopup side="top" align="start" initialFocus={false} className="w-64 max-w-[calc(100vw-1.5rem)] p-3 text-xs">
        <div className="mb-2 font-medium">{t("answerStats.title")}</div>
        <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1.5">
          {details.map(([label, value]) => value != null && (
            <div key={label} className="contents">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="text-right tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
        {rate != null ? <p className="mt-2 text-muted-foreground">{t("answerStats.timingHint")}</p> : null}
      </PopoverPopup>
    </Popover>
  );
}
