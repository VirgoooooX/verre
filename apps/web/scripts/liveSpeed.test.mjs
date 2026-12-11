import assert from "node:assert/strict";
import { test } from "node:test";
import { LiveSpeedTracker, estimateTokens, formatLiveSpeed } from "../src/ext/answer-stats/liveSpeed.ts";

test("estimateTokens distinguishes ASCII and CJK text", () => {
  assert.equal(estimateTokens("12345678"), 2);
  assert.ok(estimateTokens("这是一段中文测试文本") > 5);
});

test("rolling window computes steady token/s without single-chunk spikes", () => {
  const tracker = new LiveSpeedTracker();
  // First burst alone should not emit a bogus infinity/spike rate.
  tracker.recordDelta("t1", "m1", "x".repeat(80), 1000);
  assert.equal(tracker.rate("t1", 1000), null);

  // 20 tokens every 500ms => 40 token/s.
  tracker.recordDelta("t1", "m1", "x".repeat(80), 1500);
  tracker.recordDelta("t1", "m1", "x".repeat(80), 2000);
  tracker.recordDelta("t1", "m1", "x".repeat(80), 2500);
  const steady = tracker.rate("t1", 2700);
  assert.ok(steady !== null);
  assert.ok(Math.abs(steady - 40) < 0.01, `expected ~40 token/s, got ${steady}`);
});

test("live speed hides after stream pauses and resets on turn_end", () => {
  const tracker = new LiveSpeedTracker();
  tracker.recordDelta("t1", "m1", "x".repeat(80), 1000);
  tracker.recordDelta("t1", "m1", "x".repeat(80), 1500);
  assert.ok(tracker.rate("t1", 2000) !== null);
  // Stale pause during tool execution hides speed cleanly.
  assert.equal(tracker.rate("t1", 4100), null);

  // Resuming streaming after a tool pause starts a fresh window instead of averaging across idle time.
  tracker.recordDelta("t1", "m2", "x".repeat(80), 8000);
  tracker.recordDelta("t1", "m2", "x".repeat(80), 8500);
  const resumed = tracker.rate("t1", 8600);
  assert.ok(resumed !== null && Math.abs(resumed - 40) < 0.01);

  tracker.recordItem("t1", { id: "end", ordinal: 3, ts: 9000, turnId: "t", type: "turn_end", stopReason: "end_turn", durationMs: 8000, usage: null }, 0, 9000);
  assert.equal(tracker.rate("t1", 9000), null);
});

test("streaming item_updated does not double-count deltas or non-streaming history", () => {
  const tracker = new LiveSpeedTracker();
  tracker.recordItem("t1", { id: "m1", ordinal: 1, ts: 1000, turnId: "t", type: "agent_message", text: "x".repeat(80), streaming: true }, 0, 1000);
  tracker.recordDelta("t1", "m1", "x".repeat(80), 1500);
  // Final settled item_updated with full accumulated text must not add another 40 tokens.
  tracker.recordItem("t1", { id: "m1", ordinal: 1, ts: 1500, turnId: "t", type: "agent_message", text: "x".repeat(160), streaming: false }, 160, 1500);
  const rate = tracker.rate("t1", 1600);
  assert.ok(rate !== null && Math.abs(rate - 40) < 0.01, `expected 40, got ${rate}`);
  assert.match(formatLiveSpeed(rate, "en"), /^~40 token\/s$/);
});

test("a tool pause clears the rate and keeps the length of existing text", () => {
  const tracker = new LiveSpeedTracker();
  const item = { id: "m1", type: "agent_message", streaming: true, text: "x".repeat(80) };
  tracker.recordItem("t1", item, 0, 1000);
  tracker.recordDelta("t1", item.id, "x".repeat(80), 1500);
  assert.equal(tracker.rate("t1", 1500), 40);
  tracker.pause("t1");
  assert.equal(tracker.rate("t1", 1501), null);

  tracker.recordDelta("t1", item.id, "x".repeat(80), 1600);
  tracker.recordItem("t1", { ...item, text: "x".repeat(240) }, 0, 2100);
  assert.equal(tracker.rate("t1", 2100), null);
  tracker.recordDelta("t1", item.id, "x".repeat(80), 2200);
  assert.ok(Math.abs(tracker.rate("t1", 2200) - 100 / 3) < 0.01);
});
