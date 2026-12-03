import type { Item, ThreadSummary } from "~/api/types";
import type { HandoffGroup } from "~/api/protocol";
import type { OpenThread } from "~/state/store";

export type LogicalRow = {
  thread: ThreadSummary;
  item: Item;
  orderTime: number;
};

export function logicalItemId(threadId: string, itemId: string) {
  return JSON.stringify([threadId, itemId]);
}

/** Merge by recorded timestamps without reordering items inside any native session. */
export function logicalRows(sessions: ReadonlyArray<{ summary: ThreadSummary; items: readonly Item[] }>): LogicalRow[] {
  const rows: LogicalRow[] = [];
  for (const { summary, items } of sessions) {
    const ordered = [...items].sort((a, b) => a.ordinal - b.ordinal);
    let time = summary.createdAt ?? ordered.find((item) => item.ts !== null)?.ts ?? summary.updatedAt;
    for (const item of ordered) {
      if (item.ts !== null) time = Math.max(time, item.ts);
      if (item.type !== "reasoning" || item.streaming || item.text.trim()) {
        rows.push({ thread: summary, item, orderTime: time });
      }
    }
  }
  return rows.sort((a, b) => a.orderTime - b.orderTime ||
    (a.thread.id < b.thread.id ? -1 : a.thread.id > b.thread.id ? 1 : a.item.ordinal - b.item.ordinal));
}

export function projectHistory(group: HandoffGroup, sessions: OpenThread[]) {
  const origins = new Map<string, LogicalRow & { folded: boolean }>();
  const items = logicalRows(sessions).map((row, index): Item => {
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
