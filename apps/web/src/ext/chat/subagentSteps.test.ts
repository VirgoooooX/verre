import { describe, expect, it } from "vitest";
import type { Item, ItemOf } from "~/api/types";
import { antigravitySubagentChildId, partitionAntigravitySubagentSteps } from "./subagentSteps";

function toolCall(overrides: Partial<ItemOf<"tool_call">> = {}): ItemOf<"tool_call"> {
  return {
    type: "tool_call",
    id: "tool:1",
    ordinal: 1,
    ts: 1,
    turnId: null,
    callId: "call_1",
    kind: "other",
    name: "run_command",
    title: "Run command",
    status: "completed",
    input: null,
    output: null,
    content: [],
    locations: [],
    childThreadIds: [],
    ...overrides,
  };
}

describe("antigravitySubagentChildId", () => {
  it("extracts the child thread id from UUID-prefixed callIds", () => {
    const childUuid = "2b93c0c4-8b79-490f-a059-e9200f8a361e";
    expect(antigravitySubagentChildId(toolCall({ callId: `${childUuid}:call_42` }))).toBe(
      `antigravity:${childUuid}`,
    );
  });

  it("ignores normal parent calls and malformed prefixes", () => {
    expect(antigravitySubagentChildId(toolCall({ callId: "call_42" }))).toBeNull();
    expect(antigravitySubagentChildId(toolCall({ callId: "not-a-uuid:call_42" }))).toBeNull();
    expect(antigravitySubagentChildId(toolCall({ callId: "2b93c0c4-8b79-490f-a059-e9200f8a361e:" }))).toBeNull();
  });
});

describe("partitionAntigravitySubagentSteps", () => {
  const childA = "2b93c0c4-8b79-490f-a059-e9200f8a361e";
  const childB = "9d7c22ba-d44d-446d-aada-1dc4f361876b";

  it("groups relayed subagent calls under their matching delegation cards and keeps parent items intact", () => {
    const invokeA = toolCall({
      id: "tool:invoke_a",
      callId: "call_invoke_a",
      kind: "agent",
      name: "invoke_subagent",
      title: "Architecture Implementer",
      childThreadIds: [`antigravity:${childA}`],
    });
    const invokeB = toolCall({
      id: "tool:invoke_b",
      callId: "call_invoke_b",
      kind: "agent",
      name: "invoke_subagent",
      title: "Existing Scene Auditor",
      childThreadIds: [`antigravity:${childB}`],
    });
    const parentReply: Item = {
      type: "agent_message",
      id: "msg:1",
      ordinal: 3,
      ts: 3,
      turnId: "turn:1",
      text: "Dispatched both subagents.",
      streaming: false,
    };
    const stepA1 = toolCall({ id: `tool:${childA}:call_1`, callId: `${childA}:call_1`, title: "cargo check --tests" });
    const stepB1 = toolCall({ id: `tool:${childB}:call_2`, callId: `${childB}:call_2`, title: "python -c ..." });
    const stepA2 = toolCall({
      id: `tool:${childA}:call_3`,
      callId: `${childA}:call_3`,
      title: "Run batch_search",
      status: "in_progress",
    });

    const { timelineItems, stepsByChild, ownerByStepId } = partitionAntigravitySubagentSteps([
      invokeA,
      invokeB,
      parentReply,
      stepA1,
      stepB1,
      stepA2,
    ]);

    expect(timelineItems.map((item) => item.id)).toEqual(["tool:invoke_a", "tool:invoke_b", "msg:1"]);
    expect(stepsByChild.get(`antigravity:${childA}`)?.map((step) => step.id)).toEqual([stepA1.id, stepA2.id]);
    expect(stepsByChild.get(`antigravity:${childB}`)?.map((step) => step.id)).toEqual([stepB1.id]);
    expect(ownerByStepId.get(stepA1.id)).toBe(invokeA.id);
    expect(ownerByStepId.get(stepB1.id)).toBe(invokeB.id);
  });

  it("keeps relayed steps on the timeline when no delegation link has arrived yet", () => {
    const step = toolCall({ id: `tool:${childA}:call_1`, callId: `${childA}:call_1` });
    const { timelineItems, stepsByChild } = partitionAntigravitySubagentSteps([step]);
    expect(timelineItems).toEqual([step]);
    expect(stepsByChild.size).toBe(0);
  });
});
