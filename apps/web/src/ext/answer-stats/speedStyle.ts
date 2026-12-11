const MIN_SPEED = 10;
const MAX_SPEED = 140;
const LOG_MIN = Math.log(MIN_SPEED);
const LOG_SPAN = Math.log(MAX_SPEED) - LOG_MIN;
const MID_PIVOT = 0.45;

/** Maps token/s onto [0, 1] using a perceptual log curve (10 -> 140+ token/s). */
export function speedRatio(rate: number): number {
  if (!Number.isFinite(rate) || rate <= MIN_SPEED) return 0;
  if (rate >= MAX_SPEED) return 1;
  return (Math.log(rate) - LOG_MIN) / LOG_SPAN;
}

/** Continuous theme-aware hue from slow red through amber and yellow-green to fast emerald. */
export function speedAccentColor(rate: number): string {
  const ratio = speedRatio(rate);
  if (ratio <= MID_PIVOT) {
    const p = Math.round((ratio / MID_PIVOT) * 100);
    if (p <= 0) return "var(--error-foreground)";
    if (p >= 100) return "var(--warning-foreground)";
    return `color-mix(in oklch, var(--error-foreground) ${100 - p}%, var(--warning-foreground) ${p}%)`;
  }
  const q = Math.round(((ratio - MID_PIVOT) / (1 - MID_PIVOT)) * 100);
  if (q <= 0) return "var(--warning-foreground)";
  if (q >= 100) return "var(--success-foreground)";
  return `color-mix(in oklch, var(--warning-foreground) ${100 - q}%, var(--success-foreground) ${q}%)`;
}

/**
 * Restrained speed tint blended into the theme's muted or popover foreground so legibility
 * stays aligned with neighboring metadata in both light and dark themes.
 */
export function speedTextColor(rate: number, surface: "muted" | "popover" = "muted"): string {
  const ratio = speedRatio(rate);
  const accent = speedAccentColor(rate);
  // Emerald has lower chroma than red in light mode, so gently lift tint weight toward fast speeds.
  const tint = Math.round((surface === "popover" ? 44 : 40) + ratio * 10);
  const base = surface === "popover" ? "var(--foreground)" : "var(--muted-foreground)";
  return `color-mix(in oklch, ${base} ${100 - tint}%, ${accent} ${tint}%)`;
}

/** Ultra-pale hairline fill color and fill percentage for the popover speed gauge. */
export function speedBarFill(rate: number): { percent: number; color: string } {
  const ratio = speedRatio(rate);
  const accent = speedAccentColor(rate);
  const alpha = Math.round(38 + ratio * 10);
  return {
    percent: Math.round(12 + ratio * 88),
    color: `color-mix(in oklch, ${accent} ${alpha}%, transparent)`,
  };
}
