import type { AgentInfo, Item, ItemOf, ThreadSummary } from "../../api/types";

export type ForkCapabilities = Partial<AgentInfo["capabilities"]["fork"]> | null | undefined;
export type BranchSourceThread = Pick<ThreadSummary, "id" | "agentId" | "title" | "cwd" | "resumable">;

export type BranchPlan =
  | {
      kind: "native_fork";
      threadId: string;
      turnId?: string;
    }
  | {
      kind: "native_fork_edit";
      threadId: string;
      beforeTurnId: string;
      draftContent: ItemOf<"user_message">["content"];
    }
  | {
      kind: "fresh_draft";
      projectPath: string | null;
      agentId: string;
      draftContent: ItemOf<"user_message">["content"];
    }
  | {
      kind: "confirm_handoff";
      mode: "fork" | "edit";
      thread: BranchSourceThread;
      slice: Item[];
      draftContent?: ItemOf<"user_message">["content"];
      canForkWhole: boolean;
    };

export function planForkFromItem(opts: {
  thread: BranchSourceThread;
  nativeItems: readonly Item[];
  capabilities: ForkCapabilities;
  item: Item;
  isLastTurn: boolean;
  agentKind?: AgentInfo["kind"];
  normalizeItem?: (item: Item) => Item;
}): BranchPlan {
  const { thread, nativeItems, capabilities, item, isLastTurn, normalizeItem } = opts;
  const canAtTurn = !!thread.resumable && !!capabilities?.atTurn;
  const canWhole = !!thread.resumable && !!capabilities?.whole;

  if (canAtTurn) {
    const acpReply = item.type === "agent_message" && opts.agentKind === "acp";
    const boundary = item.type === "agent_message" && (acpReply || !item.turnId)
      ? nativeItems.find((entry) => entry.ordinal > item.ordinal && (entry.type === "turn_end" || entry.type === "user_message"))
      : undefined;
    // ACP may assign a local grouping ID to messages but a different native fork point to the completed turn.
    const checkpoint = boundary?.type === "turn_end" ? boundary.turnId : null;
    const turnId = acpReply ? checkpoint : item.turnId ?? checkpoint;
    if (turnId) {
      return { kind: "native_fork", threadId: thread.id, turnId };
    }
  }

  if (canWhole && isLastTurn) {
    return { kind: "native_fork", threadId: thread.id };
  }

  const rawSlice = nativeItems.filter((entry) => entry.ordinal <= item.ordinal);
  const slice = normalizeItem ? rawSlice.map(normalizeItem) : rawSlice;
  return {
    kind: "confirm_handoff",
    mode: "fork",
    thread,
    slice,
    canForkWhole: canWhole,
  };
}

export function planEditFromMessage(opts: {
  thread: BranchSourceThread;
  nativeItems: readonly Item[];
  hasMore: boolean;
  capabilities: ForkCapabilities;
  item: ItemOf<"user_message">;
  draftContent?: ItemOf<"user_message">["content"];
  normalizeItem?: (item: Item) => Item;
  combinedPrior?: boolean;
}): BranchPlan {
  const { thread, nativeItems, hasMore, capabilities, item, draftContent, normalizeItem } = opts;
  const content = draftContent ?? item.content;
  const prior = nativeItems.filter((entry) => entry.ordinal < item.ordinal);
  const hasPriorConversation = prior.some(
    (entry) => entry.type === "user_message" || entry.type === "agent_message",
  );

  if (!hasMore && !hasPriorConversation && !opts.combinedPrior) {
    return {
      kind: "fresh_draft",
      projectPath: thread.cwd,
      agentId: thread.agentId,
      draftContent: content,
    };
  }

  const canAtTurn = !!thread.resumable && !!capabilities?.atTurn;
  if (canAtTurn) {
    const prevTurnEnd = prior.findLast((entry) => entry.type === "turn_end" && !!entry.turnId);
    const hasUserAfterPrevTurn = prevTurnEnd
      ? prior.some((entry) => entry.ordinal > prevTurnEnd.ordinal && entry.type === "user_message")
      : true;
    if (prevTurnEnd?.turnId && !hasUserAfterPrevTurn) {
      return {
        kind: "native_fork_edit",
        threadId: thread.id,
        beforeTurnId: prevTurnEnd.turnId,
        draftContent: content,
      };
    }
  }

  const slice = normalizeItem ? prior.map(normalizeItem) : prior;
  return {
    kind: "confirm_handoff",
    mode: "edit",
    thread,
    slice,
    draftContent: content,
    canForkWhole: !!thread.resumable && !!capabilities?.whole,
  };
}
