import type { RateLimit } from "~/api/types";

export type QuotaTone = "error" | "warning" | null;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

const WORD_NUMBERS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  twelve: 12,
};

/** Parse the rolling window duration in milliseconds from a rate-limit label (e.g. "5h", "Weekly", "Gemini Models (7d)"). */
export function parseLimitWindowMs(label: string): number | null {
  const trimmed = label.trim();
  const paren = /^.+?\s*\(([^)]+)\)$/.exec(trimmed);
  const inner = (paren?.[1] ?? trimmed).trim().toLowerCase();
  if (inner === "weekly") return WEEK_MS;
  if (inner === "daily") return DAY_MS;

  const match =
    /^(one|two|three|four|five|six|seven|eight|nine|ten|twelve|\d+)[\s_-]*(m|mins?|minutes?|h|hrs?|hours?|d|days?|w|wks?|weeks?)(?:[\s_-].+)?$/.exec(
      inner,
    );
  if (!match) return null;
  const count = WORD_NUMBERS[match[1]!] ?? Number(match[1]);
  if (!Number.isFinite(count) || count <= 0) return null;

  const unit = match[2]![0];
  if (unit === "m") return count * MINUTE_MS;
  if (unit === "h") return count * HOUR_MS;
  if (unit === "d") return count * DAY_MS;
  if (unit === "w") return count * WEEK_MS;
  return null;
}

/**
 * Evaluate quota urgency using remaining time and pace when reset time + window duration are known,
 * falling back to fixed thresholds otherwise.
 *
 * - Long windows (>= 24h, e.g. 7d): flag early/mid overspending (including red on severe burn)
 *   while avoiding false alarms near reset when remaining quota comfortably covers remaining time.
 * - Short windows (< 24h, e.g. 5h): more lenient for normal bursty usage, still catching severe
 *   early burn and silencing late-window false alarms.
 */
export function pacedLimitLevel(limit: RateLimit, now: number = Date.now()): QuotaTone {
  const used = limit.usedPercent;
  if (used >= 100) return "error";

  const windowMs = parseLimitWindowMs(limit.label);
  if (limit.resetsAt == null || windowMs == null || windowMs <= 0) {
    return used >= 80 ? "warning" : null;
  }

  const remainingMs = limit.resetsAt - now;
  if (remainingMs <= 0) return null;

  const remaining = Math.max(0, 100 - used);
  const remainingTimePct = Math.min(100, (remainingMs / windowMs) * 100);
  const elapsedPct = 100 - remainingTimePct;
  const ahead = used - elapsedPct;
  const budgetRatio = remainingTimePct > 0 ? remaining / remainingTimePct : Number.POSITIVE_INFINITY;

  const isLongWindow = windowMs >= DAY_MS;
  if (isLongWindow) {
    if ((used >= 50 && ahead >= 35) || (remaining <= 15 && remainingTimePct >= 10 && budgetRatio <= 0.4)) {
      return "error";
    }
    if (
      (used >= 25 && ahead >= 20) ||
      (remaining <= 20 && remainingTimePct >= 10 && budgetRatio <= 0.65) ||
      (remaining <= 5 && remainingTimePct >= 2)
    ) {
      return "warning";
    }
    return null;
  }

  // Short windows (< 24h, e.g. 5h): more lenient for bursty sessions.
  if ((used >= 75 && ahead >= 45) || (remaining <= 10 && remainingTimePct >= 25 && budgetRatio <= 0.35)) {
    return "error";
  }
  if (
    (used >= 55 && ahead >= 35) ||
    (remaining <= 15 && remainingTimePct >= 20 && budgetRatio <= 0.55) ||
    (remaining <= 5 && remainingTimePct >= 10)
  ) {
    return "warning";
  }
  return null;
}
