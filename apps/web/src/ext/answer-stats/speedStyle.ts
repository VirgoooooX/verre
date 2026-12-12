const MIN_SPEED = 10;
const MAX_SPEED = 140;
const LOG_MIN = Math.log(MIN_SPEED);
const LOG_SPAN = Math.log(MAX_SPEED) - LOG_MIN;
const PRIMARY_PIVOT = 0.65;
const PRIMARY_TEXT = "color-mix(in oklch, var(--primary) 82%, var(--foreground))";

/** Maps token/s onto [0, 1] using a perceptual log curve (10 -> 140+ token/s). */
export function speedRatio(rate: number): number {
  if (!Number.isFinite(rate) || rate <= MIN_SPEED) return 0;
  if (rate >= MAX_SPEED) return 1;
  return (Math.log(rate) - LOG_MIN) / LOG_SPAN;
}

/** Continuous theme-aware curve from calm muted gray through theme primary to crisp emerald. */
export function speedAccentColor(rate: number): string {
  const ratio = speedRatio(rate);
  if (ratio <= 0) return "var(--muted-foreground)";
  if (ratio <= PRIMARY_PIVOT) {
    const p = Math.round((ratio / PRIMARY_PIVOT) * 100);
    if (p <= 0) return "var(--muted-foreground)";
    if (p >= 100) return "var(--primary)";
    return `color-mix(in oklch, var(--muted-foreground) ${100 - p}%, var(--primary) ${p}%)`;
  }
  const q = Math.round(((ratio - PRIMARY_PIVOT) / (1 - PRIMARY_PIVOT)) * 100);
  if (q <= 0) return "var(--primary)";
  if (q >= 100) return "var(--success-foreground)";
  return `color-mix(in oklch, var(--primary) ${100 - q}%, var(--success-foreground) ${q}%)`;
}

/**
 * Theme-harmonious speed tint (C4): calm neutral at low speeds, rising through the active
 * theme's primary hue into crisp emerald at high speeds without muddy dark-red mid-tones.
 */
export function speedTextColor(rate: number, surface: "muted" | "popover" = "muted"): string {
  const ratio = speedRatio(rate);
  const base = surface === "popover" ? "var(--foreground)" : "var(--muted-foreground)";
  if (ratio <= 0) return base;
  if (ratio <= PRIMARY_PIVOT) {
    const p = Math.round((ratio / PRIMARY_PIVOT) * (surface === "popover" ? 86 : 78));
    if (p <= 0) return base;
    return `color-mix(in oklch, ${base} ${100 - p}%, ${PRIMARY_TEXT} ${p}%)`;
  }
  const q = Math.round(((ratio - PRIMARY_PIVOT) / (1 - PRIMARY_PIVOT)) * (surface === "popover" ? 86 : 80));
  if (q <= 0) return PRIMARY_TEXT;
  return `color-mix(in oklch, ${PRIMARY_TEXT} ${100 - q}%, var(--success-foreground) ${q}%)`;
}

/** Subtle hairline fill color and fill percentage for the popover speed gauge. */
export function speedBarFill(rate: number): { percent: number; color: string } {
  const ratio = speedRatio(rate);
  const accent = speedAccentColor(rate);
  const alpha = Math.round(42 + ratio * 16);
  return {
    percent: Math.round(12 + ratio * 88),
    color: `color-mix(in oklch, ${accent} ${alpha}%, transparent)`,
  };
}
