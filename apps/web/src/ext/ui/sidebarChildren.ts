import type { ThreadSummary } from "~/api/types";

export function isLiveChildThread(thread: ThreadSummary): boolean {
  return thread.status === "running" || thread.status === "awaiting_input";
}

/**
 * Returns visible child threads per parent for the sidebar:
 * - When a parent is manually expanded (`childrenOpen[parentId]`), all its children are shown.
 * - Otherwise, only live children (`running` / `awaiting_input`) are surfaced by default.
 */
export function visibleChildrenByParent(
  threads: Record<string, ThreadSummary>,
  childrenOpen: Record<string, boolean>,
): Map<string, ThreadSummary[]> {
  const map = new Map<string, ThreadSummary[]>();
  for (const thread of Object.values(threads)) {
    const parent = thread.parent?.threadId;
    if (!parent) continue;
    if (!childrenOpen[parent] && !isLiveChildThread(thread)) continue;
    const list = map.get(parent);
    if (list) list.push(thread);
    else map.set(parent, [thread]);
  }
  for (const list of map.values()) list.sort((a, b) => b.updatedAt - a.updatedAt);
  return map;
}
