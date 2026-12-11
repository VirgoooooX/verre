import type { Item, ThreadEvent } from "~/api/types";

const WINDOW_MS = 4_000;
const STALE_MS = 2_500;
const DECAY_AFTER_MS = 1_000;
const MIN_SPAN_MS = 350;
const MIN_TOKENS = 4;

type Sample = { ts: number; tokens: number };
type ThreadStream = {
  samples: Sample[];
  itemLengths: Map<string, number>;
};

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

  private ensure(threadId: string): ThreadStream {
    let stream = this.threads.get(threadId);
    if (!stream) {
      stream = { samples: [], itemLengths: new Map() };
      this.threads.set(threadId, stream);
    }
    return stream;
  }

  private push(stream: ThreadStream, tokens: number, now: number) {
    if (tokens <= 0) return;
    const samples = stream.samples;
    const last = samples[samples.length - 1];
    if (last && now - last.ts > STALE_MS) {
      samples.length = 0;
    }
    if (last && samples.length > 0 && now <= last.ts) {
      last.tokens += tokens;
    } else {
      samples.push({ ts: now, tokens });
    }
    while (samples.length > 2 && now - samples[1]!.ts > WINDOW_MS) {
      samples.shift();
    }
  }

  recordDelta(threadId: string, itemId: string, delta: string, now = Date.now()) {
    if (!delta) return;
    const stream = this.ensure(threadId);
    stream.itemLengths.set(itemId, (stream.itemLengths.get(itemId) ?? 0) + delta.length);
    this.push(stream, estimateTokens(delta), now);
  }

  recordItem(threadId: string, item: Item, prevLength?: number, now = Date.now()) {
    if (item.type === "turn_end") {
      this.clear(threadId);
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
    if (stream) stream.samples.length = 0;
  }

  clear(threadId: string) {
    this.threads.delete(threadId);
  }

  rate(threadId: string, now = Date.now()): number | null {
    const stream = this.threads.get(threadId);
    if (!stream) return null;
    const samples = stream.samples;
    while (samples.length > 2 && now - samples[1]!.ts > WINDOW_MS) {
      samples.shift();
    }
    if (samples.length < 2) return null;
    const last = samples[samples.length - 1]!;
    if (now - last.ts > STALE_MS) return null;
    const anchor = samples[0]!;
    let tokens = 0;
    for (let i = 1; i < samples.length; i++) tokens += samples[i]!.tokens;
    const span = now - last.ts <= DECAY_AFTER_MS ? last.ts - anchor.ts : now - anchor.ts;
    if (tokens < MIN_TOKENS || span < MIN_SPAN_MS) return null;
    return (tokens * 1000) / span;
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
      if (event.type === "item_added" && event.item.type === "tool_call" && event.item.status === "in_progress") {
        liveSpeed.pause(threadId);
        break;
      }
      const prev = prevItems?.find((item) => item.id === event.item.id);
      const prevLength = prev && (prev.type === "agent_message" || prev.type === "reasoning") ? prev.text.length : 0;
      liveSpeed.recordItem(threadId, event.item, prevLength);
      break;
    }
    case "summary":
      if (event.thread.status !== "running") liveSpeed.clear(threadId);
      break;
  }
}

export function clearLiveSpeed(threadId: string) {
  liveSpeed.clear(threadId);
}

export function formatLiveSpeed(rate: number, locale: string): string {
  return `~${rate.toLocaleString(locale, { maximumFractionDigits: 1 })} token/s`;
}
