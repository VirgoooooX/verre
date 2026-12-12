import assert from "node:assert/strict";
import { test } from "node:test";
import { LiveSpeedTracker, estimateTokens, formatLiveSpeed, resolveTurnSpeed } from "../src/ext/answer-stats/liveSpeed.ts";
import { speedAccentColor, speedBarFill, speedRatio, speedTextColor } from "../src/ext/answer-stats/speedStyle.ts";

function memoryStorage() {
  const data = new Map();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

test("estimateTokens distinguishes ASCII and CJK text", () => {
  assert.equal(estimateTokens("12345678"), 2);
  assert.ok(estimateTokens("这是一段中文测试文本") > 5);
});

test("rolling window computes steady token/s without single-chunk spikes", () => {
  const tracker = new LiveSpeedTracker(null);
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

test("stream pauses freeze onto cumulative active average and reset on turn_end", () => {
  const tracker = new LiveSpeedTracker(null);
  // Segment 1: 20 tokens in 500ms => 40 token/s.
  tracker.recordDelta("t1", "m1", "x".repeat(80), 1000);
  tracker.recordDelta("t1", "m1", "x".repeat(80), 1500);
  assert.equal(tracker.rate("t1", 2000), 40);

  // Quiet gap holds the fixed average up to this point without decaying or hiding.
  assert.equal(tracker.rate("t1", 4100), 40);
  assert.equal(tracker.rate("t1", 9000), 40);

  // First chunk of resumed segment bridges with the frozen average instead of flickering to null.
  tracker.recordDelta("t1", "m2", "x".repeat(80), 10000);
  assert.equal(tracker.rate("t1", 10100), 40);

  // Segment 2 runs faster: 40 tokens in 500ms => 80 token/s live.
  tracker.recordDelta("t1", "m2", "x".repeat(160), 10500);
  const resumed = tracker.rate("t1", 10600);
  assert.ok(resumed !== null && Math.abs(resumed - 80) < 0.01, `expected ~80 token/s, got ${resumed}`);

  // Next pause freezes at combined cumulative average: (20 + 40) tokens / (0.5 + 0.5)s = 60 token/s.
  tracker.pause("t1");
  assert.ok(Math.abs((tracker.rate("t1", 15000) ?? 0) - 60) < 0.01);

  tracker.recordItem(
    "t1",
    { id: "end", ordinal: 3, ts: 16000, turnId: "t", type: "turn_end", stopReason: "end_turn", durationMs: 15000, usage: null },
    0,
    16000,
  );
  assert.equal(tracker.rate("t1", 16000), null);
});

test("streaming item_updated does not double-count deltas or non-streaming history", () => {
  const tracker = new LiveSpeedTracker(null);
  tracker.recordItem("t1", { id: "m1", ordinal: 1, ts: 1000, turnId: "t", type: "agent_message", text: "x".repeat(80), streaming: true }, 0, 1000);
  tracker.recordDelta("t1", "m1", "x".repeat(80), 1500);
  // Final settled item_updated with full accumulated text must not add another 40 tokens.
  tracker.recordItem("t1", { id: "m1", ordinal: 1, ts: 1500, turnId: "t", type: "agent_message", text: "x".repeat(160), streaming: false }, 160, 1500);
  const rate = tracker.rate("t1", 1600);
  assert.ok(rate !== null && Math.abs(rate - 40) < 0.01, `expected 40, got ${rate}`);
  assert.match(formatLiveSpeed(rate, "en"), /^~40 token\/s$/);
});

test("a tool pause freezes the average, keeps text length, and ignores repeated stdout updates", () => {
  const tracker = new LiveSpeedTracker(null);
  const item = { id: "m1", ordinal: 1, ts: 1000, turnId: "t", type: "agent_message", streaming: true, text: "x".repeat(80) };
  tracker.recordItem("t1", item, 0, 1000);
  tracker.recordDelta("t1", item.id, "x".repeat(80), 1500);
  assert.equal(tracker.rate("t1", 1500), 40);

  const tool = { id: "tool1", ordinal: 2, ts: 1500, turnId: "t", type: "tool_call", callId: "c1", kind: "execute", name: "bash", title: "run", status: "in_progress", input: null, output: null, content: [], locations: [], childThreadIds: [] };
  tracker.recordItem("t1", tool, 0, 1500);
  assert.equal(tracker.rate("t1", 1501), 40);

  // Resuming streaming bridges cleanly with the frozen average and does not double-count previous text.
  tracker.recordDelta("t1", item.id, "x".repeat(80), 1600);
  tracker.recordItem("t1", { ...item, text: "x".repeat(240) }, 0, 2100);
  assert.equal(tracker.rate("t1", 2100), 40);

  // Repeated in_progress updates for the already-seen tool must not wipe active streaming.
  tracker.recordItem("t1", { ...tool, output: "line 2" }, 0, 2150);
  tracker.recordDelta("t1", item.id, "x".repeat(80), 2200);
  assert.ok(Math.abs((tracker.rate("t1", 2200) ?? 0) - 100 / 3) < 0.01);
});

test("turn_end excludes overlapping tool and approval waits and persists across reloads", () => {
  const storage = memoryStorage();
  const tracker = new LiveSpeedTracker(storage);

  // Model starts streaming for 1s.
  tracker.recordDelta("t1", "m1", "x".repeat(80), 1000);
  tracker.recordDelta("t1", "m1", "x".repeat(160), 2000);

  // Overlapping tools (2000..6000 and 3000..8000 => 6000ms merged) plus approval wait (8000..10000 => +2000ms = 8000ms total).
  const baseTool = { ordinal: 2, ts: 2000, turnId: "t", type: "tool_call", kind: "execute", name: "bash", title: "run", input: null, output: null, content: [], locations: [], childThreadIds: [] };
  tracker.recordItem("t1", { ...baseTool, id: "toolA", callId: "a", status: "in_progress" }, 0, 2000);
  tracker.recordItem("t1", { ...baseTool, id: "toolB", callId: "b", status: "in_progress" }, 0, 3000);
  tracker.recordItem("t1", { ...baseTool, id: "toolA", callId: "a", status: "completed" }, 0, 6000);
  tracker.recordItem("t1", { ...baseTool, id: "toolB", callId: "b", status: "completed" }, 0, 8000);

  const req = { id: "req1", ordinal: 4, ts: 8000, turnId: "t", type: "request", requestId: "r1", callId: null, title: "Approve", detail: null, body: { type: "permission", options: [] }, resolution: null };
  tracker.recordItem("t1", req, 0, 8000);
  tracker.recordItem("t1", { ...req, resolution: { type: "approved" } }, 0, 10000);

  // Model finishes with 200 official output tokens over 12000ms wall time (8000ms blocked => 4000ms model time => 50 token/s).
  const turnEnd = {
    id: "turn:1",
    ordinal: 5,
    ts: 13000,
    turnId: "t",
    type: "turn_end",
    stopReason: "end_turn",
    durationMs: 12000,
    usage: { input: 500, cachedInput: 100, output: 200, reasoning: null },
  };
  tracker.recordItem("t1", turnEnd, 0, 13000);

  const resolved = tracker.turnSpeed("t1", turnEnd);
  assert.deepEqual(resolved, { rate: 50, estimated: false });

  // A fresh tracker instance reloads the cached timing from storage.
  const reloaded = new LiveSpeedTracker(storage);
  assert.deepEqual(reloaded.turnSpeed("t1", turnEnd), { rate: 50, estimated: false });
});

test("turn_end honors native speed first and falls back to live estimate when usage is missing", () => {
  const storage = memoryStorage();
  const tracker = new LiveSpeedTracker(storage);

  // Native speed overrides computed speed whenever an agent supplies it.
  const withNative = {
    id: "turn:native",
    ordinal: 1,
    ts: 2000,
    turnId: "t",
    type: "turn_end",
    stopReason: "end_turn",
    durationMs: 10000,
    usage: { input: 100, cachedInput: null, output: 100, reasoning: null },
    tokensPerSecond: 92.5,
  };
  assert.deepEqual(resolveTurnSpeed(withNative, { blockedMs: 5000, activeStreamMs: 1000, estimatedRate: 40 }), {
    rate: 92.5,
    estimated: false,
  });

  // Missing official usage (e.g. ACP without token accounting) falls back to live active estimate,
  // even if summary: idle cleared the active stream just before turn_end arrived.
  tracker.recordDelta("t2", "m1", "x".repeat(80), 1000);
  tracker.recordDelta("t2", "m1", "x".repeat(160), 1500); // 40 tokens / 0.5s = 80 token/s
  tracker.clear("t2", 1600);
  const noUsageEnd = {
    id: "turn:acp",
    ordinal: 2,
    ts: 1700,
    turnId: "t2",
    type: "turn_end",
    stopReason: "end_turn",
    durationMs: 5000,
    usage: null,
  };
  tracker.recordItem("t2", noUsageEnd, 0, 1700);
  const estimated = tracker.turnSpeed("t2", noUsageEnd);
  assert.ok(estimated !== null);
  assert.equal(estimated.estimated, true);
  assert.ok(Math.abs(estimated.rate - 80) < 0.01);

  // Guard against clock jitter where blockedMs exceeds reported durationMs.
  assert.deepEqual(
    resolveTurnSpeed(
      { ...noUsageEnd, durationMs: 2000, usage: { input: 10, cachedInput: null, output: 100, reasoning: null } },
      { blockedMs: 2500, activeStreamMs: 1000, estimatedRate: 80 },
    ),
    { rate: 100, estimated: false },
  );
});

test("speedStyle maps speed monotonically across muted, theme primary, and emerald tokens", () => {
  assert.equal(speedRatio(0), 0);
  assert.equal(speedRatio(10), 0);
  assert.equal(speedRatio(140), 1);
  assert.equal(speedRatio(260), 1);
  assert.ok(speedRatio(25) < speedRatio(50) && speedRatio(50) < speedRatio(95));

  assert.equal(speedAccentColor(8), "var(--muted-foreground)");
  assert.match(speedAccentColor(25), /color-mix\(in oklch, var\(--muted-foreground\) \d+%, var\(--primary\) \d+%\)/);
  assert.match(speedAccentColor(95), /color-mix\(in oklch, var\(--primary\) \d+%, var\(--success-foreground\) \d+%\)/);
  assert.equal(speedAccentColor(160), "var(--success-foreground)");

  assert.equal(speedTextColor(10, "muted"), "var(--muted-foreground)");
  assert.equal(speedTextColor(10, "popover"), "var(--foreground)");
  assert.match(speedTextColor(40.1, "muted"), /^color-mix\(in oklch, var\(--muted-foreground\) \d+%, color-mix\(in oklch, var\(--primary\) 82%, var\(--foreground\)\) \d+%\)$/);
  assert.match(speedTextColor(40.1, "popover"), /^color-mix\(in oklch, var\(--foreground\) \d+%, color-mix\(in oklch, var\(--primary\) 82%, var\(--foreground\)\) \d+%\)$/);
  assert.match(speedTextColor(120, "muted"), /var\(--success-foreground\)/);
  assert.match(speedTextColor(120, "popover"), /var\(--success-foreground\)/);

  const slowBar = speedBarFill(10);
  const fastBar = speedBarFill(150);
  assert.equal(slowBar.percent, 12);
  assert.equal(fastBar.percent, 100);
  assert.match(slowBar.color, /var\(--muted-foreground\).*transparent\)$/);
  assert.match(fastBar.color, /var\(--success-foreground\).*transparent\)$/);
});
