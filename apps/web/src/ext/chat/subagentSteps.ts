import { createContext, useContext } from "react";
import type { Item, ItemOf } from "~/api/types";

const UUID_PREFIX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:/i;

export type RelayedChildSteps = ReadonlyMap<string, ItemOf<"tool_call">[]>;

const EMPTY_STEPS: RelayedChildSteps = new Map();

export const RelayedChildStepsContext = createContext<RelayedChildSteps>(EMPTY_STEPS);

export function useRelayedChildSteps(childThreadId: string): ItemOf<"tool_call">[] | undefined {
  return useContext(RelayedChildStepsContext).get(childThreadId);
}

/**
 * Extracts the Antigravity child thread ID (`antigravity:<uuid>`) from a relayed
 * subagent tool call whose callId is `<child-uuid>:<native-call-id>`.
 */
export function antigravitySubagentChildId(item: Item): string | null {
  if (item.type !== "tool_call") return null;
  if (!UUID_PREFIX.test(item.callId)) return null;
  const colon = item.callId.indexOf(":");
  if (colon <= 0 || colon === item.callId.length - 1) return null;
  return `antigravity:${item.callId.slice(0, colon)}`;
}

/**
 * Partitions relayed Antigravity subagent tool calls out of the main timeline
 * whenever a matching delegation card (`childThreadIds`) exists on the timeline.
 * Unmatched calls remain on the timeline until their delegation link arrives.
 */
export function partitionAntigravitySubagentSteps(items: Item[]): {
  timelineItems: Item[];
  stepsByChild: Map<string, ItemOf<"tool_call">[]>;
  ownerByStepId: Map<string, string>;
} {
  const ownerByChild = new Map<string, string>();
  for (const item of items) {
    if (item.type !== "tool_call") continue;
    for (const childId of item.childThreadIds) {
      if (childId.startsWith("antigravity:") && !ownerByChild.has(childId)) {
        ownerByChild.set(childId, item.id);
      }
    }
  }
  if (ownerByChild.size === 0) {
    return { timelineItems: items, stepsByChild: new Map(), ownerByStepId: new Map() };
  }
  const timelineItems: Item[] = [];
  const stepsByChild = new Map<string, ItemOf<"tool_call">[]>();
  const ownerByStepId = new Map<string, string>();
  for (const item of items) {
    const childId = antigravitySubagentChildId(item);
    const ownerId = childId ? ownerByChild.get(childId) : undefined;
    if (childId && ownerId && item.type === "tool_call") {
      const list = stepsByChild.get(childId);
      if (list) list.push(item);
      else stepsByChild.set(childId, [item]);
      ownerByStepId.set(item.id, ownerId);
      continue;
    }
    timelineItems.push(item);
  }
  return { timelineItems, stepsByChild, ownerByStepId };
}
