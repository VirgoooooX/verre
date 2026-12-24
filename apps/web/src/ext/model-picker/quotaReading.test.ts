import { describe, expect, it } from "vitest";
import type { RateLimit } from "~/api/types";
import { quotaAwaitingRefresh, rateLimitSource } from "./quotaReading";

const now = 1_800_000_000_000;
const window = (label: string, usedPercent: number, resetsAt: number | null): RateLimit =>
  ({ label, usedPercent, resetsAt });
const ended = window("codex (5h)", 75, now);
const weekly = window("codex (7d)", 64, now + 2 * 86400_000);
const newWindow = window("codex (5h)", 2, now + 5 * 3600_000);
const agent = (id: string, rateLimits: RateLimit[], external = false) => ({
  id, rateLimits, rateLimitsUpdatedAt: now - 3600_000, rateLimitsExternal: external,
  rateLimitsSource: external ? "External" : undefined, auth: {state: "ok" as const, methods: [], account: null},
});
const thread = { rateLimits: [ended, weekly] };

describe("Codex native quota and reset boundary", () => {
  it("marks only the elapsed window unknown at the actual reset, without modifying the observation", () => {
    const source = rateLimitSource(null, agent("codex", [ended, weekly]));
    expect(quotaAwaitingRefresh(source, ended, now-1)).toBe(false);
    expect(quotaAwaitingRefresh(source, ended, now)).toBe(true);
    expect(quotaAwaitingRefresh(source, weekly, now)).toBe(false);
    expect(quotaAwaitingRefresh(source, window("unknown", 50, null), now)).toBe(false);
    expect(source.limits.map(l => l.usedPercent)).toEqual([75,64]);
  });

  it("prefers the fresh global native account snapshot over a stale thread; fallback only when absent", () => {
    const fresh = rateLimitSource(thread, agent("codex", [newWindow, weekly]));
    expect(fresh.limits).toEqual([newWindow,weekly]);
    expect(quotaAwaitingRefresh(fresh, newWindow, now)).toBe(false);
    expect(fresh.updatedAt).toBe(now - 3600_000);
    expect(rateLimitSource(thread, agent("codex", [])).limits).toEqual([ended,weekly]);
  });

  it("retains existing other-agent and external feed precedence", () => {
    const agy = rateLimitSource(thread, agent("antigravity", [newWindow]));
    expect(agy.limits).toEqual([ended,weekly]);
    expect(quotaAwaitingRefresh(agy, ended, now)).toBe(false);
    const external = rateLimitSource(thread, agent("codex", [newWindow], true));
    expect(external.limits).toEqual([newWindow]);
    expect(external.source).toBe("External");
  });
});
