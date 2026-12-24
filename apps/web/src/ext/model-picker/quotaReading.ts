import type { AgentInfo, RateLimit, ThreadUsage } from "~/api/types";

export interface RateLimitSource {
  limits: RateLimit[];
  updatedAt: number | null;
  provider: string | null;
  source: string | null;
  codex: boolean;
}

// Codex's native account readings are persisted and broadcast by the core even without a live
// thread. An older detached/attached thread must not override the refreshed account snapshot.
// Other adapters retain their existing live-thread precedence; the external feed always wins
// when selected by the core.
export function rateLimitSource(usage: Pick<ThreadUsage, "rateLimits"> | null | undefined, agent: Pick<AgentInfo, "id" | "rateLimits" | "rateLimitsExternal" | "rateLimitsUpdatedAt" | "rateLimitsSource" | "auth"> | null | undefined): RateLimitSource {
  const external = Boolean(agent?.rateLimitsExternal);
  const codex = agent?.id === "codex";
  const provider = external ? null : (agent?.auth.provider ?? null);
  const source = external ? (agent?.rateLimitsSource ?? null) : null;
  if (!external && !(codex && agent?.rateLimits?.length) && usage?.rateLimits?.length)
    return { limits: usage.rateLimits, updatedAt: null, provider, source, codex };
  return { limits: agent?.rateLimits ?? [], updatedAt: agent?.rateLimitsUpdatedAt ?? null, provider, source, codex };
}

// An elapsed reset timestamp describes the last reported window, not a new confirmed balance.
export function quotaAwaitingRefresh(source: RateLimitSource, limit: RateLimit, now: number) {
  return source.codex && limit.resetsAt != null && limit.resetsAt <= now;
}
