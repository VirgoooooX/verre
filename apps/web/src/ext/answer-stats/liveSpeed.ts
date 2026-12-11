import type { Item, ThreadEvent } from "~/api/types";

const WINDOW_MS = 4_000;
const STALE_MS = 2_500;
const FREEZE_AFTER_MS = 1_500;
const MIN_SPAN_MS = 350;
const MIN_TOKENS = 4;
const MIN_TURN_MODEL_MS = 200;
const RECENT_ENDED_TTL_MS = 10_000;
const TURN_CACHE_KEY = "verre:answer-speed:v1";
const MAX_CACHED_TURNS = 200;

type Sample = { ts: number; tokens: number };

type ActiveSegment = {
  startTs: number;
  lastTs: number;
  tokens: number;
};

type ThreadStream = {
  samples: Sample[];
  segment: ActiveSegment | null;
  completedTokens: number;
  completedMs: number;
  itemLengths: Map<string, number>;
  activeBlockers: Set<string>;
  startedBlockers: Set<string>;
  blockerStartedAt: number | null;
  blockedMs: number;
};

export type TurnTimingRecord = {
  blockedMs: number;
  activeStreamMs: number;
  estimatedRate: number | null;
};

export type ResolvedTurnSpeed = {
  rate: number;
  estimated: boolean;
};

export type TurnCacheStorage = Pick<Storage, "getItem" | "setItem">;

type TurnEndItem = Extract<Item, { type: "turn_end" }>;

function defaultStorage(): TurnCacheStorage | null {
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

function turnTimingKey(threadId: string | undefined, itemId: string): string {
  return threadId ? `${threadId}\0${itemId}` : itemId;
}

function readPositiveNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function nativeTurnSpeed(item: TurnEndItem): number | null {
  const record = item as Record<string, unknown>;
  const direct = readPositiveNumber(record.tokensPerSecond) ?? readPositiveNumber(record.outputTokensPerSecond);
  if (direct != null) return direct;
  const usage = item.usage as Record<string, unknown> | null | undefined;
  if (!usage) return null;
  return readPositiveNumber(usage.tokensPerSecond) ?? readPositiveNumber(usage.outputTokensPerSecond);
}

export function resolveTurnSpeed(item: TurnEndItem, timing?: TurnTimingRecord | null): ResolvedTurnSpeed | null {
  const native = nativeTurnSpeed(item);
  if (native != null) return { rate: native, estimated: false };

  const output = item.usage?.output ?? null;
  const durationMs = item.durationMs ?? null;
  if (output != null && output > 0 && durationMs != null && durationMs > 0) {
    if (timing && timing.blockedMs > 0) {
      const effectiveMs = Math.max(durationMs - timing.blockedMs, timing.activeStreamMs);
      if (effectiveMs >= MIN_TURN_MODEL_MS && effectiveMs < durationMs) {
        return { rate: (output * 1000) / effectiveMs, estimated: false };
      }
    }
    return { rate: (output * 1000) / durationMs, estimated: false };
  }

  if (timing?.estimatedRate != null && Number.isFinite(timing.estimatedRate) && timing.estimatedRate > 0) {
    return { rate: timing.estimatedRate, estimated: true };
  }

  return null;
}

export function estimateTokens(text: string): number {
  let tokens = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      tokens += 0.25;
    } else if (
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0x3400 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff)
    ) {
      tokens += 0.7;
    } else {
      tokens += 0.5;
    }
  }
  return tokens;
}

export class LiveSpeedTracker {
  private threads = new Map<string, ThreadStream>();
  private recentEnded = new Map<string, { timing: TurnTimingRecord; ts: number }>();
  private turnTimings: Map<string, TurnTimingRecord> | null = null;
  private storage: TurnCacheStorage | null;

  constructor(storage: TurnCacheStorage | null = defaultStorage()) {
    this.storage = storage;
  }

  private ensureCache(): Map<string, TurnTimingRecord> {
    if (this.turnTimings) return this.turnTimings;
    const map = new Map<string, TurnTimingRecord>();
    if (this.storage) {
      try {
        const raw = this.storage.getItem(TURN_CACHE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            for (const entry of parsed) {
              if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
              const blockedMs = typeof entry[1] === "number" && Number.isFinite(entry[1]) && entry[1] >= 0 ? entry[1] : 0;
              const activeStreamMs = typeof entry[2] === "number" && Number.isFinite(entry[2]) && entry[2] >= 0 ? entry[2] : 0;
              const estimatedRate = readPositiveNumber(entry[3]);
              map.set(entry[0], { blockedMs, activeStreamMs, estimatedRate });
            }
          }
        }
      } catch {
        // Ignore malformed or blocked storage entries.
      }
    }
    this.turnTimings = map;
    return map;
  }

  private persistCache(cache: Map<string, TurnTimingRecord>) {
    if (!this.storage) return;
    try {
      const rows = Array.from(cache.entries(), ([key, timing]) => [
        key,
        Math.round(timing.blockedMs),
        Math.round(timing.activeStreamMs),
        timing.estimatedRate == null ? null : Math.round(timing.estimatedRate * 100) / 100,
      ]);
      this.storage.setItem(TURN_CACHE_KEY, JSON.stringify(rows));
    } catch {
      // Storage quota or private browsing; keep in-memory cache working.
    }
  }

  private saveTurnTiming(threadId: string, itemId: string, timing: TurnTimingRecord) {
    const cache = this.ensureCache();
    const key = turnTimingKey(threadId, itemId);
    cache.delete(key);
    cache.set(key, timing);
    while (cache.size > MAX_CACHED_TURNS) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    this.persistCache(cache);
  }

  private ensure(threadId: string): ThreadStream {
    this.recentEnded.delete(threadId);
    let stream = this.threads.get(threadId);
    if (!stream) {
      stream = {
        samples: [],
        segment: null,
        completedTokens: 0,
        completedMs: 0,
        itemLengths: new Map(),
        activeBlockers: new Set(),
        startedBlockers: new Set(),
        blockerStartedAt: null,
        blockedMs: 0,
      };
      this.threads.set(threadId, stream);
    }
    return stream;
  }

  private commitSegment(stream: ThreadStream) {
    const seg = stream.segment;
    if (seg && seg.tokens > 0 && seg.lastTs > seg.startTs) {
      stream.completedTokens += seg.tokens;
      stream.completedMs += seg.lastTs - seg.startTs;
    }
    stream.segment = null;
  }

  private flushBlocker(stream: ThreadStream, now: number) {
    if (stream.blockerStartedAt !== null) {
      stream.blockedMs += Math.max(0, now - stream.blockerStartedAt);
      stream.blockerStartedAt = null;
    }
    stream.activeBlockers.clear();
  }

  private averageRate(stream: ThreadStream): number | null {
    const seg = stream.segment;
    const segSpan = seg && seg.lastTs > seg.startTs ? seg.lastTs - seg.startTs : 0;
    const totalTokens = stream.completedTokens + (seg ? seg.tokens : 0);
    const totalMs = stream.completedMs + segSpan;
    if (totalTokens < MIN_TOKENS || totalMs < MIN_SPAN_MS) return null;
    return (totalTokens * 1000) / totalMs;
  }

  private snapshotTiming(stream: ThreadStream, now: number): TurnTimingRecord {
    this.commitSegment(stream);
    this.flushBlocker(stream, now);
    return {
      blockedMs: stream.blockedMs,
      activeStreamMs: stream.completedMs,
      estimatedRate: this.averageRate(stream),
    };
  }

  private push(stream: ThreadStream, tokens: number, now: number) {
    if (tokens <= 0) return;
    if (stream.blockerStartedAt !== null) {
      this.flushBlocker(stream, now);
    }
    const samples = stream.samples;
    const last = samples[samples.length - 1];
    if (last && now - last.ts > STALE_MS) {
      this.commitSegment(stream);
      samples.length = 0;
    }
    const tail = samples[samples.length - 1];
    if (tail && now <= tail.ts) {
      tail.tokens += tokens;
    } else {
      samples.push({ ts: now, tokens });
    }
    while (samples.length > 2 && now - samples[1]!.ts > WINDOW_MS) {
      samples.shift();
    }
    if (!stream.segment) {
      stream.segment = { startTs: now, lastTs: now, tokens: 0 };
    } else if (now > stream.segment.startTs) {
      stream.segment.tokens += tokens;
      stream.segment.lastTs = Math.max(stream.segment.lastTs, now);
    }
  }

  startBlocker(threadId: string, blockerId: string, now = Date.now()) {
    const stream = this.ensure(threadId);
    if (stream.startedBlockers.has(blockerId)) return;
    stream.startedBlockers.add(blockerId);
    this.commitSegment(stream);
    stream.samples.length = 0;
    if (stream.activeBlockers.size === 0 && stream.blockerStartedAt === null) {
      stream.blockerStartedAt = now;
    }
    stream.activeBlockers.add(blockerId);
  }

  endBlocker(threadId: string, blockerId: string, now = Date.now()) {
    const stream = this.threads.get(threadId);
    if (!stream || !stream.activeBlockers.has(blockerId)) return;
    stream.activeBlockers.delete(blockerId);
    if (stream.activeBlockers.size === 0 && stream.blockerStartedAt !== null) {
      stream.blockedMs += Math.max(0, now - stream.blockerStartedAt);
      stream.blockerStartedAt = null;
    }
  }

  recordDelta(threadId: string, itemId: string, delta: string, now = Date.now()) {
    if (!delta) return;
    const stream = this.ensure(threadId);
    stream.itemLengths.set(itemId, (stream.itemLengths.get(itemId) ?? 0) + delta.length);
    this.push(stream, estimateTokens(delta), now);
  }

  private finalizeTurn(threadId: string, item: TurnEndItem, now: number) {
    let timing: TurnTimingRecord | null = null;
    const stream = this.threads.get(threadId);
    if (stream) {
      timing = this.snapshotTiming(stream, now);
      this.threads.delete(threadId);
      this.recentEnded.delete(threadId);
    } else {
      const recent = this.recentEnded.get(threadId);
      if (recent && now - recent.ts <= RECENT_ENDED_TTL_MS) {
        timing = recent.timing;
      }
      this.recentEnded.delete(threadId);
    }
    if (timing && (timing.blockedMs > 0 || timing.estimatedRate != null)) {
      this.saveTurnTiming(threadId, item.id, timing);
    }
  }

  recordItem(threadId: string, item: Item, prevLength?: number, now = Date.now()) {
    if (item.type === "turn_end") {
      this.finalizeTurn(threadId, item, now);
      return;
    }
    if (item.type === "user_message") {
      this.recentEnded.delete(threadId);
      return;
    }
    if (item.type === "tool_call") {
      if (item.status === "in_progress") {
        this.startBlocker(threadId, item.id, now);
      } else if (item.status !== "pending") {
        this.endBlocker(threadId, item.id, now);
      }
      return;
    }
    if (item.type === "request") {
      if (item.resolution === null) {
        this.startBlocker(threadId, item.id, now);
      } else {
        this.endBlocker(threadId, item.id, now);
      }
      return;
    }
    if (item.type !== "agent_message" && item.type !== "reasoning") return;
    const stream = this.ensure(threadId);
    const known = stream.itemLengths.get(item.id) ?? prevLength ?? 0;
    if (item.streaming && item.text.length > known) {
      this.push(stream, estimateTokens(item.text.slice(known)), now);
    }
    stream.itemLengths.set(item.id, item.text.length);
  }

  pause(threadId: string) {
    const stream = this.threads.get(threadId);
    if (!stream) return;
    this.commitSegment(stream);
    stream.samples.length = 0;
  }

  clear(threadId: string, now = Date.now()) {
    const stream = this.threads.get(threadId);
    if (stream) {
      const timing = this.snapshotTiming(stream, now);
      if (timing.blockedMs > 0 || timing.estimatedRate != null) {
        this.recentEnded.set(threadId, { timing, ts: now });
      }
      this.threads.delete(threadId);
    }
  }

  turnTiming(threadId: string | undefined, itemId: string): TurnTimingRecord | null {
    return this.ensureCache().get(turnTimingKey(threadId, itemId)) ?? null;
  }

  turnSpeed(threadId: string | undefined, item: TurnEndItem): ResolvedTurnSpeed | null {
    return resolveTurnSpeed(item, this.turnTiming(threadId, item.id));
  }

  rate(threadId: string, now = Date.now()): number | null {
    const stream = this.threads.get(threadId);
    if (!stream) return null;
    const samples = stream.samples;
    while (samples.length > 2 && now - samples[1]!.ts > WINDOW_MS) {
      samples.shift();
    }
    if (samples.length >= 2) {
      const last = samples[samples.length - 1]!;
      if (now - last.ts <= FREEZE_AFTER_MS) {
        const anchor = samples[0]!;
        let tokens = 0;
        for (let i = 1; i < samples.length; i++) tokens += samples[i]!.tokens;
        const span = last.ts - anchor.ts;
        if (tokens >= MIN_TOKENS && span >= MIN_SPAN_MS) {
          return (tokens * 1000) / span;
        }
      }
    }
    return this.averageRate(stream);
  }
}

export const liveSpeed = new LiveSpeedTracker();

export function observeLiveSpeed(threadId: string, event: ThreadEvent, prevItems?: readonly Item[]) {
  switch (event.type) {
    case "text_delta":
      liveSpeed.recordDelta(threadId, event.itemId, event.delta);
      break;
    case "item_added":
    case "item_updated": {
      const prev = prevItems?.find((item) => item.id === event.item.id);
      const prevLength = prev && (prev.type === "agent_message" || prev.type === "reasoning") ? prev.text.length : 0;
      liveSpeed.recordItem(threadId, event.item, prevLength);
      break;
    }
    case "summary":
      if (event.thread.status === "awaiting_input") liveSpeed.pause(threadId);
      else if (event.thread.status !== "running") liveSpeed.clear(threadId);
      break;
  }
}

export function pauseLiveSpeed(threadId: string) {
  liveSpeed.pause(threadId);
}

export function clearLiveSpeed(threadId: string) {
  liveSpeed.clear(threadId);
}

export function formatLiveSpeed(rate: number, locale: string): string {
  return `~${rate.toLocaleString(locale, { maximumFractionDigits: 1 })} token/s`;
}
