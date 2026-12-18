import type { Item, ThreadSummary } from "~/api/types";
import type { HandoffGroup, HandoffMarkerOrder } from "~/api/protocol";
import type { OpenThread } from "~/state/store";

export type LogicalRow = {
  thread: ThreadSummary;
  item: Item;
  orderTime: number;
};

export function logicalItemId(threadId: string, itemId: string) {
  return JSON.stringify([threadId, itemId]);
}

export function itemMarkers(item: Item, markerOrder: Record<string, HandoffMarkerOrder>): string[] {
  if (item.type !== "user_message") return [];
  const found: string[] = [];
  for (const block of item.content) {
    if (block.type !== "text") continue;
    let rest = block.text;
    while (rest.startsWith("[[verre-context-v2:")) {
      const headerEnd = rest.indexOf("]]\n", 19);
      if (headerEnd < 0) break;
      const marker = rest.slice(19, headerEnd);
      if (!(marker in markerOrder)) break;
      const end = `[[/verre-context-v2:${marker}]]\n`;
      const closePos = rest.indexOf(end, headerEnd + 3);
      if (closePos < 0) break;
      found.push(marker);
      rest = rest.slice(closePos + end.length);
    }
  }
  return found;
}

/** Merge by recorded timestamps and handoff delivery order without reordering items inside any native session. */
export function logicalRows(
  sessions: ReadonlyArray<{ summary: ThreadSummary; items: readonly Item[] }>,
  markerOrder?: Record<string, HandoffMarkerOrder>,
): LogicalRow[] {
  const order = markerOrder ?? {};
  const entries = sessions.map(({ summary, items }) => {
    const ordered = [...items].sort((a, b) => a.ordinal - b.ordinal);
    let time = summary.createdAt ?? ordered.find((item) => item.ts !== null)?.ts ?? summary.updatedAt;
    const times = ordered.map((item) => {
      if (item.ts !== null) time = Math.max(time, item.ts);
      for (const marker of itemMarkers(item, order)) {
        const deliveredAt = order[marker]?.deliveredAt;
        if (deliveredAt != null) time = Math.max(time, deliveredAt);
      }
      return time;
    });
    return { summary, ordered, times };
  });

  const orderValues = Object.values(order);
  if (orderValues.some((entry) => entry.after && entry.after.length > 0)) {
    const byKey = new Map<string, number>();
    for (const { summary, ordered, times } of entries) {
      for (let i = 0; i < ordered.length; i++) {
        byKey.set(logicalItemId(summary.id, ordered[i]!.id), times[i]!);
      }
    }
    const maxPasses = Math.min(32, Math.max(2, entries.length + orderValues.length));
    for (let pass = 0; pass < maxPasses; pass++) {
      let changed = false;
      for (const { summary, ordered, times } of entries) {
        if (ordered.length === 0) continue;
        let floor = times[0]!;
        for (let i = 0; i < ordered.length; i++) {
          const item = ordered[i]!;
          let time = Math.max(times[i]!, floor);
          for (const marker of itemMarkers(item, order)) {
            for (const [sourceThreadId, sourceItemId] of order[marker]?.after ?? []) {
              const depTime = byKey.get(logicalItemId(sourceThreadId, sourceItemId));
              if (depTime !== undefined) time = Math.max(time, depTime + 1);
            }
          }
          if (time > times[i]!) {
            times[i] = time;
            byKey.set(logicalItemId(summary.id, item.id), time);
            changed = true;
          }
          floor = times[i]!;
        }
      }
      if (!changed) break;
    }
  }

  const rows: LogicalRow[] = [];
  for (const { summary, ordered, times } of entries) {
    for (let i = 0; i < ordered.length; i++) {
      const item = ordered[i]!;
      if (item.type !== "reasoning" || item.streaming || item.text.trim()) {
        rows.push({ thread: summary, item, orderTime: times[i]! });
      }
    }
  }
  return rows.sort((a, b) => a.orderTime - b.orderTime ||
    (a.thread.id < b.thread.id ? -1 : a.thread.id > b.thread.id ? 1 : a.item.ordinal - b.item.ordinal));
}

export function projectHistory(group: HandoffGroup, sessions: OpenThread[]) {
  const origins = new Map<string, LogicalRow & { folded: boolean }>();
  const items = logicalRows(sessions, group.markerOrder).map((row, index): Item => {
    const { thread, item } = row;
    const id = logicalItemId(thread.id, item.id);
    const folded = item.type === "user_message" ? foldHandoff(item, group.members, group.markers) : null;
    origins.set(id, { ...row, folded: !!folded?.folded });
    return {
      ...(folded?.item ?? item),
      id,
      ordinal: index + 1,
      turnId: item.turnId ? logicalItemId(thread.id, item.turnId) : null,
    };
  });
  const active = sessions.find((session) => session.summary.id === group.active);
  const fallback = active ?? sessions[0];
  const thread: OpenThread | undefined = fallback && {
    ...fallback,
    items,
    hasMore: sessions.some((session) => session.hasMore),
    loadingOlder: sessions.some((session) => session.loadingOlder),
    compacting: sessions.some((session) => session.compacting),
    holdScrollForSend: active?.holdScrollForSend,
    scrollSignal: 0,
  };
  return { origins, thread };
}

/** A handoff is available verbatim in its native thread, but should not duplicate
 * the earlier turns in the logical transcript. Only our explicit marker is folded. */
export function foldHandoff(item: Extract<Item, { type: "user_message" }>, memberIds: readonly string[], markers: readonly string[] = []) {
  let folded = 0;
  const content = item.content.map((block) => {
    if (block.type !== "text") return block;
    let value = block.text;
    for (const marker of markers) {
      const start = "[[verre-context-v2:" + marker + "]]\n";
      const end = "[[/verre-context-v2:" + marker + "]]\n";
      if (value.startsWith(start)) { const pos = value.indexOf(end, start.length); if (pos >= 0) { value = value.slice(pos + end.length); folded++; } }
    }
    const text = value.replace(/\[verre-handoff:v1\](\{[^\n]*\})\n([\s\S]*?)\[\/verre-handoff:v1\]/g,
      (whole, raw: string) => {
        try {
          const value = JSON.parse(raw);
          if (typeof value.source !== "string" || !memberIds.includes(value.source)) return whole;
          folded++;
          return "[Context transferred from linked native session]";
        } catch { return whole; }
      });
    return { ...block, text };
  });
  return { item: { ...item, content }, folded };
}
