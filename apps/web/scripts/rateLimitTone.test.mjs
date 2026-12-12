import assert from "node:assert/strict";
import { test } from "node:test";
import { pacedLimitLevel, parseLimitWindowMs } from "../src/ext/model-picker/rateLimitTone.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = 1_750_000_000_000;

test("parseLimitWindowMs parses short, worded, grouped, and named windows", () => {
  assert.equal(parseLimitWindowMs("5h"), 5 * HOUR);
  assert.equal(parseLimitWindowMs("7d"), 7 * DAY);
  assert.equal(parseLimitWindowMs("1w"), 7 * DAY);
  assert.equal(parseLimitWindowMs("Weekly"), 7 * DAY);
  assert.equal(parseLimitWindowMs("daily"), DAY);
  assert.equal(parseLimitWindowMs("Gemini Models (7d)"), 7 * DAY);
  assert.equal(parseLimitWindowMs("Claude and GPT models (5h)"), 5 * HOUR);
  assert.equal(parseLimitWindowMs("five_hour"), 5 * HOUR);
  assert.equal(parseLimitWindowMs("seven_day_opus"), 7 * DAY);
  assert.equal(parseLimitWindowMs("custom bucket"), null);
});

test("7d window flags early overspending and turns red on severe burn", () => {
  const limit = (usedPercent, remainingMs) => ({
    label: "Gemini Models (7d)",
    usedPercent,
    resetsAt: NOW + remainingMs,
  });

  // Startup noise: 1h in with 3% used should stay neutral.
  assert.equal(pacedLimitLevel(limit(3, 7 * DAY - HOUR), NOW), null);
  // Day 1 (6d left): 20% used is normal, 35% warns, 50% and 70% are critical red.
  assert.equal(pacedLimitLevel(limit(20, 6 * DAY), NOW), null);
  assert.equal(pacedLimitLevel(limit(35, 6 * DAY), NOW), "warning");
  assert.equal(pacedLimitLevel(limit(50, 6 * DAY), NOW), "error");
  assert.equal(pacedLimitLevel(limit(70, 6 * DAY), NOW), "error");
  // Day 3 (4d left): 55% normal, 65% warning, 80% error.
  assert.equal(pacedLimitLevel(limit(55, 4 * DAY), NOW), null);
  assert.equal(pacedLimitLevel(limit(65, 4 * DAY), NOW), "warning");
  assert.equal(pacedLimitLevel(limit(80, 4 * DAY), NOW), "error");
});

test("7d window stays calm near reset when remaining quota covers remaining time", () => {
  const limit = (usedPercent, remainingMs) => ({
    label: "Weekly",
    usedPercent,
    resetsAt: NOW + remainingMs,
  });

  // 2d left: 16% remaining is tight (warning), 10% remaining is critical (error).
  assert.equal(pacedLimitLevel(limit(84, 2 * DAY), NOW), "warning");
  assert.equal(pacedLimitLevel(limit(90, 2 * DAY), NOW), "error");
  // 1d left: 16% remaining is comfortable, 8% warns, 5% is critical.
  assert.equal(pacedLimitLevel(limit(84, DAY), NOW), null);
  assert.equal(pacedLimitLevel(limit(92, DAY), NOW), "warning");
  assert.equal(pacedLimitLevel(limit(95, DAY), NOW), "error");
  // Last 6h: 16% remaining (84% used) does not false-alarm; 4% triggers near-empty warning.
  assert.equal(pacedLimitLevel(limit(84, 6 * HOUR), NOW), null);
  assert.equal(pacedLimitLevel(limit(92, 6 * HOUR), NOW), null);
  assert.equal(pacedLimitLevel(limit(96, 6 * HOUR), NOW), "warning");
  // Last 1h: 4% remaining is fine right before reset.
  assert.equal(pacedLimitLevel(limit(96, HOUR), NOW), null);
});

test("5h window is more lenient for bursty sessions while catching extreme burn and avoiding late alarms", () => {
  const limit = (usedPercent, remainingMs) => ({
    label: "Gemini Models (5h)",
    usedPercent,
    resetsAt: NOW + remainingMs,
  });

  // 1h in (4h left): 45% burst stays calm, 60% warns, 75% is critical red.
  assert.equal(pacedLimitLevel(limit(45, 4 * HOUR), NOW), null);
  assert.equal(pacedLimitLevel(limit(60, 4 * HOUR), NOW), "warning");
  assert.equal(pacedLimitLevel(limit(75, 4 * HOUR), NOW), "error");
  // 4h in (1h left): 16% remaining stays calm, 8% remaining warns.
  assert.equal(pacedLimitLevel(limit(84, HOUR), NOW), null);
  assert.equal(pacedLimitLevel(limit(92, HOUR), NOW), "warning");
  // 30m left: 16% remaining stays calm, 4% remaining warns; 12m left with 4% stays calm.
  assert.equal(pacedLimitLevel(limit(84, 30 * MIN), NOW), null);
  assert.equal(pacedLimitLevel(limit(96, 30 * MIN), NOW), "warning");
  assert.equal(pacedLimitLevel(limit(96, 12 * MIN), NOW), null);
});

test("exhausted, reset, and missing-metadata fallbacks behave safely", () => {
  assert.equal(pacedLimitLevel({ label: "7d", usedPercent: 100, resetsAt: NOW + HOUR }, NOW), "error");
  assert.equal(pacedLimitLevel({ label: "7d", usedPercent: 100, resetsAt: null }, NOW), "error");
  // Already past reset with non-100% stale reading stays calm.
  assert.equal(pacedLimitLevel({ label: "7d", usedPercent: 85, resetsAt: NOW - MIN }, NOW), null);
  // Missing resetsAt or unknown window label falls back to fixed >= 80% warning.
  assert.equal(pacedLimitLevel({ label: "7d", usedPercent: 79, resetsAt: null }, NOW), null);
  assert.equal(pacedLimitLevel({ label: "7d", usedPercent: 80, resetsAt: null }, NOW), "warning");
  assert.equal(pacedLimitLevel({ label: "Custom", usedPercent: 85, resetsAt: NOW + HOUR }, NOW), "warning");
});
