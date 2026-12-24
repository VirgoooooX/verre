import assert from "node:assert/strict";
import { test } from "node:test";
import { buildBranchContext, buildHandoffDraft, prependBranchContext } from "../src/ext/handoff/handoff.ts";

const source = { id: "codex:one", agentId: "codex", title: "Task", cwd: "L:/work" };
const target = { id: "pi:two", agentId: "pi", title: "Task", cwd: "L:/work" };
const user = (id, ordinal, text) => ({
  id, ordinal, type: "user_message", content: [{ type: "text", text }],
});
const assistant = (id, ordinal, text) => ({
  id, ordinal, type: "agent_message", text, streaming: false,
});
const first = [user("a1", 1, "Remember 887766"), assistant("a2", 2, "Confirmed.")];

test("first transfer includes source history and a native cursor", () => {
  const draft = buildHandoffDraft(source, first, null);
  assert.equal(draft.mode, "full");
  assert.match(draft.text, /887766/);
  assert.match(draft.text, /"cursor":"a2"/);
  assert.equal(draft.omittedCount, 0);
});

test("returning to a target with the sent marker transfers only new items", () => {
  const initial = buildHandoffDraft(source, first, null);
  const received = [user("b1", 1, initial.text + "Continue."), assistant("b2", 2, "Done.")];
  const next = buildHandoffDraft(source, [...first, user("a3", 3, "New code 114477")], target, received);
  assert.equal(next.mode, "delta");
  assert.match(next.text, /114477/);
  assert.doesNotMatch(next.text, /887766/);
  assert.match(next.text, /"cursor":"a3"/);
});

test("a missing cursor (rollback) falls back to full", () => {
  const initial = buildHandoffDraft(source, first, null);
  const received = [user("b1", 1, initial.text)];
  assert.equal(buildHandoffDraft(source, [first[0]], target, received).mode, "full");
});

test("round trip keeps the new instruction but avoids echoing known history", () => {
  const initial = buildHandoffDraft(source, first, null);
  const received = [user("b1", 1, initial.text + "Implement C."), assistant("b2", 2, "C is complete.")];
  const back = buildHandoffDraft(target, received, source, first);
  assert.doesNotMatch(back.text, /887766/);
  assert.match(back.text, /Implement C/);
  assert.match(back.text, /C is complete/);
  assert.equal([...back.text.matchAll(/\[verre-handoff:v1\]/g)].length, 1);
});

test("truncated handoff is explicit and does not advance a cursor", () => {
  const draft = buildHandoffDraft(source, [user("huge", 1, "x".repeat(40_000)), assistant("tail", 2, "latest")], null);
  assert.equal(draft.omittedCount, 1);
  assert.match(draft.text, /WARNING/);
  assert.match(draft.text, /latest/);
  assert.doesNotMatch(draft.text, /\[verre-handoff:v1\]/);
  assert.ok(draft.text.length < 32_000);
});

test("duplicate rows are deduplicated and reasoning is not transmitted", () => {
  const draft = buildHandoffDraft(source, [
    first[1], first[0], first[0],
    { id: "reason", ordinal: 3, type: "reasoning", text: "hidden", streaming: false },
  ], null);
  assert.equal(draft.itemCount, 2);
  assert.doesNotMatch(draft.text, /hidden/);
  assert.equal([...draft.text.matchAll(/887766/g)].length, 1);
});

import { logicalRows, foldHandoff, projectHistory } from "../src/ext/handoff/logicalRows.ts";

test("logical timeline merges native sessions in chronological order", () => {
  const rows = logicalRows([
    { summary: {...source, createdAt: 100, updatedAt: 300}, items: [{...first[1], ts: 300}, {...first[0], ts: 100}] },
    { summary: {...target, createdAt: 200, updatedAt: 400}, items: [{...user("b1", 1, "Continue"), ts: 200}] },
  ]);
  assert.deepEqual(rows.map(row => row.item.id), ["a1", "b1", "a2"]);
});

test("the shared timeline keeps message and turn identities across paging and overlapping native IDs", () => {
  const group = { anchor: source.id, active: target.id, members: [source.id, target.id], markers: [] };
  const sameId = { ...assistant("reply", 2, "Done"), ts: 200, turnId: "turn" };
  const a = { summary: { ...source, createdAt: 100 }, items: [sameId], hasMore: true };
  const b = { summary: { ...target, createdAt: 200 }, items: [sameId] };
  const latest = projectHistory(group, [a, b]);
  const paged = projectHistory(group, [{ ...a, items: [{ ...user("earlier", 1, "Original"), ts: 100 }, sameId] }, b]);
  const before = latest.thread.items;
  const after = paged.thread.items.slice(1);
  assert.notEqual(before[0].id, before[1].id);
  assert.notEqual(before[0].turnId, before[1].turnId);
  assert.deepEqual(after.map((item) => item.id), before.map((item) => item.id));
  assert.deepEqual(after.map((item) => item.turnId), before.map((item) => item.turnId));
  assert.equal(paged.origins.get(before[1].id).item, sameId);
});

test("collapsed tool bodies are restored to their own native member with stable display identity", () => {
  const group = { anchor: source.id, active: target.id, members: [source.id, target.id], markers: [] };
  const tool = { id: "same-tool", ordinal: 2, turnId: "turn", ts: 200, type: "tool_call", status: "completed",
    content: [{ type: "omitted", files: [], exitCode: 0, subagent: false }] };
  const a = { summary: { ...source, createdAt: 100 }, items: [tool], hasMore: true };
  const b = { summary: { ...target, createdAt: 200 }, items: [tool] };
  const first = projectHistory(group, [a, b]);
  const originA = first.origins.get(first.thread.items[0].id);
  const originB = first.origins.get(first.thread.items[1].id);
  assert.deepEqual([originA.thread.id, originA.item.id], [source.id, "same-tool"]);
  assert.deepEqual([originB.thread.id, originB.item.id], [target.id, "same-tool"]);
  const restored = projectHistory(group, [{...a, items: [{...tool, content: [{type: "text", text: "only A"}]}]}, b]);
  assert.deepEqual(restored.thread.items.map(i => i.id), first.thread.items.map(i => i.id));
  assert.equal(restored.thread.items[0].content[0].text, "only A");
  assert.equal(restored.thread.items[1].content[0].type, "omitted");
});

test("logical timeline includes tool calls, streaming reasoning, and compaction from linked sessions", () => {
  const rows = logicalRows([
    { summary: { ...source, createdAt: 100 }, items: [
      { ...first[0], ts: 100 },
      { id: "source-tool", ordinal: 2, ts: 150, type: "tool_call", status: "completed" },
    ] },
    { summary: { ...target, createdAt: 200 }, items: [
      { ...user("b1", 1, "Continue"), ts: 200 },
      { id: "target-tool", ordinal: 2, ts: null, type: "tool_call", status: "in_progress" },
      { id: "thinking", ordinal: 3, ts: null, type: "reasoning", text: "", streaming: true },
      { id: "empty", ordinal: 4, ts: null, type: "reasoning", text: "", streaming: false },
      { id: "compaction", ordinal: 5, ts: null, type: "compaction", outcome: "completed" },
    ] },
  ]);
  assert.deepEqual(rows.map(({ item }) => item.id), ["a1", "source-tool", "b1", "target-tool", "thinking", "compaction"]);
});

test("logical timeline folds transferred context but retains the next instruction", () => {
  const draft = buildHandoffDraft(source, first, null);
  const item = user("b1", 1, draft.text + "Implement C.");
  const result = foldHandoff(item, [source.id, target.id]);
  assert.equal(result.folded, 1);
  assert.doesNotMatch(result.item.content[0].text, /887766/);
  assert.match(result.item.content[0].text, /Implement C/);
  assert.equal(foldHandoff(item, [target.id]).folded, 0);
});

test("server-owned transfer marker is folded without changing user input", () => {
  const wire = "[[verre-context-v2:server-id]]\nprior history\n[[/verre-context-v2:server-id]]\n/skill actual request";
  const item = user("x", 1, wire);
  const view = foldHandoff(item, [source.id,target.id], ["server-id"]);
  assert.equal(view.folded,1);
  assert.equal(view.item.content[0].text,"/skill actual request");
  assert.equal(foldHandoff(item,[source.id,target.id],[]).item.content[0].text,wire);
});

test("multi-hop handoff keeps returned agent turns after later turns even when item timestamps are null", () => {
  const m1 = "marker-1";
  const m2 = "marker-2";
  const wrap = (marker, body) => `[[verre-context-v2:${marker}]]\nprior\n[[/verre-context-v2:${marker}]]\n${body}`;
  const codex = {
    summary: { ...source, createdAt: 100, updatedAt: 400 },
    items: [
      { ...user("c1", 1, "first"), ts: 100 },
      { ...assistant("c2", 2, "codex-1"), ts: 110 },
      { ...user("c3", 3, "back to codex"), ts: 300 },
      { ...assistant("c4", 4, "codex-2"), ts: 310 },
    ],
  };
  const agy = {
    summary: { ...target, createdAt: 200, updatedAt: 500 },
    items: [
      { ...user("g1", 1, wrap(m1, "handoff-1")), ts: null },
      { ...assistant("g2", 2, "agy-1"), ts: null },
      { ...user("g3", 3, wrap(m2, "handoff-2")), ts: null },
      { ...assistant("g4", 4, "agy-2"), ts: null },
      { ...user("g5", 5, "followup-in-agy"), ts: null },
    ],
  };

  // Explicit deliveredAt keeps the returned turns after Codex's second round.
  const byDeliveredAt = logicalRows([codex, agy], {
    [m1]: { deliveredAt: 200, after: [[source.id, "c2"]] },
    [m2]: { deliveredAt: 400, after: [[source.id, "c4"]] },
  });
  assert.deepEqual(
    byDeliveredAt.map((row) => row.item.id),
    ["c1", "c2", "g1", "g2", "c3", "c4", "g3", "g4", "g5"],
  );

  // Legacy deliveries without deliveredAt still order causally via `after` covered items.
  const byCausalAfter = logicalRows([codex, agy], {
    [m1]: { after: [[source.id, "c2"]] },
    [m2]: { after: [[source.id, "c4"]] },
  });
  assert.deepEqual(
    byCausalAfter.map((row) => row.item.id),
    ["c1", "c2", "g1", "g2", "c3", "c4", "g3", "g4", "g5"],
  );
});

test("buildBranchContext builds sliced handoff context and returns empty for empty slice", () => {
  assert.equal(buildBranchContext(source, []).context, "");
  const branch = buildBranchContext(source, first);
  assert.equal(branch.itemCount, 2);
  assert.equal(branch.omittedCount, 0);
  assert.match(branch.context, /\[verre-handoff:v1\]/);
  assert.match(branch.context, /887766/);
  assert.match(branch.context, /Confirmed\./);
  const combined = prependBranchContext(branch.context, [{ type: "text", text: "New direction" }]);
  assert.equal(combined.length, 1);
  assert.match(combined[0].text, /887766[\s\S]*New direction$/);
  const imageOnly = prependBranchContext(branch.context, [{ type: "image", mimeType: "image/png", data: "abc" }]);
  assert.equal(imageOnly.length, 2);
  assert.equal(imageOnly[0].type, "text");
});

import { historyActionsBusy, historyAgentAvailable, planEditFromMessage, planForkFromItem } from "../src/ext/handoff/branchDecision.ts";

test("branch decision uses native fork for Codex even when session was handed off from another agent", () => {
  const codexThread = { ...source, resumable: true };
  const nativeItems = [
    user("c1", 1, "[[verre-context-v2:m1]]\nprior antigravity\n[[/verre-context-v2:m1]]\nFirst codex turn"),
    assistant("c2", 2, "First reply"),
    { id: "t1", ordinal: 3, type: "turn_end", turnId: "turn-1" },
    user("c3", 4, "Second codex turn"),
    assistant("c4", 5, "Second reply"),
    { id: "t2", ordinal: 6, type: "turn_end", turnId: "turn-2" },
  ];
  const forkPlan = planForkFromItem({
    thread: codexThread,
    nativeItems,
    capabilities: { whole: true, atTurn: true },
    item: nativeItems[1],
    isLastTurn: false,
  });
  assert.deepEqual(forkPlan, { kind: "native_fork", threadId: codexThread.id, turnId: "turn-1" });

  const editPlan = planEditFromMessage({
    thread: codexThread,
    nativeItems,
    hasMore: false,
    capabilities: { whole: true, atTurn: true },
    item: nativeItems[3],
  });
  assert.equal(editPlan.kind, "native_fork_edit");
  assert.equal(editPlan.beforeTurnId, "turn-1");
});

test("forking a reply without a checkpoint never selects the next turn", () => {
  const reply = assistant("a2", 2, "First reply");
  const plan = planForkFromItem({
    thread: { ...source, resumable: true },
    nativeItems: [user("a1", 1, "First request"), reply, user("a3", 3, "Later request"),
      { id: "a4", ordinal: 4, type: "turn_end", turnId: "later-turn" }],
    capabilities: { atTurn: true, whole: true },
    item: reply,
    isLastTurn: false,
  });
  assert.equal(plan.kind, "confirm_handoff");
  assert.deepEqual(plan.slice.map((item) => item.id), ["a1", "a2"]);
});

test("editing the first message in a linked session can retain earlier combined history", () => {
  const item = user("b1", 1, "Continue here");
  const plan = planEditFromMessage({
    thread: { ...target, resumable: true },
    nativeItems: [item],
    hasMore: false,
    capabilities: { atTurn: true, whole: true },
    item,
    combinedPrior: true,
  });
  assert.equal(plan.kind, "confirm_handoff");
});

test("whole-only agent (Antigravity 1.5.23) forks natively on last turn and asks confirmation mid-turn", () => {
  const agyThread = { id: "antigravity:s1", agentId: "antigravity", title: "Task", cwd: "L:/work", resumable: true };
  const nativeItems = [
    user("a1", 1, "First"),
    assistant("a2", 2, "Reply 1"),
    { id: "t1", ordinal: 3, type: "turn_end", turnId: null },
    user("a3", 4, "Second"),
    assistant("a4", 5, "Reply 2"),
    { id: "t2", ordinal: 6, type: "turn_end", turnId: null },
  ];
  const lastPlan = planForkFromItem({
    thread: agyThread,
    nativeItems,
    capabilities: { whole: true, atTurn: false },
    item: nativeItems[4],
    isLastTurn: true,
  });
  assert.deepEqual(lastPlan, { kind: "native_fork", threadId: agyThread.id });

  const midPlan = planForkFromItem({
    thread: agyThread,
    nativeItems,
    capabilities: { whole: true, atTurn: false },
    item: nativeItems[1],
    isLastTurn: false,
  });
  assert.equal(midPlan.kind, "confirm_handoff");
  assert.equal(midPlan.canForkWhole, true);
  assert.deepEqual(midPlan.slice.map((i) => i.id), ["a1", "a2"]);
});

test("agent without native fork (DSH ACP) requires confirmation and scopes slice to current native items", () => {
  const dshThread = { id: "deepseek:d1", agentId: "deepseek", title: "Task", cwd: "L:/work", resumable: true };
  const nativeItems = [
    user("d1", 1, "Hello"),
    assistant("d2", 2, "World"),
    user("d3", 3, "Follow up"),
  ];
  const forkPlan = planForkFromItem({
    thread: dshThread,
    nativeItems,
    capabilities: { whole: false, atTurn: false },
    item: nativeItems[1],
    isLastTurn: true,
  });
  assert.equal(forkPlan.kind, "confirm_handoff");
  assert.equal(forkPlan.canForkWhole, false);
  assert.deepEqual(forkPlan.slice.map((i) => i.id), ["d1", "d2"]);

  const editFirst = planEditFromMessage({
    thread: dshThread,
    nativeItems,
    hasMore: false,
    capabilities: { whole: false, atTurn: false },
    item: nativeItems[0],
  });
  assert.equal(editFirst.kind, "fresh_draft");

  const editSecond = planEditFromMessage({
    thread: dshThread,
    nativeItems,
    hasMore: false,
    capabilities: { whole: false, atTurn: false },
    item: nativeItems[2],
  });
  assert.equal(editSecond.kind, "confirm_handoff");
  assert.deepEqual(editSecond.slice.map((i) => i.id), ["d1", "d2"]);
});


test("ACP reply forks use the native end checkpoint, never a display grouping ID", () => {
  const item = { ...assistant("local:message", 2, "reply"), turnId: "local:group" };
  const input = { agentKind: "acp", thread: { ...source, agentId: "antigravity", resumable: true }, capabilities: { atTurn: true }, item, isLastTurn: false };
  const end = { id: "checkpoint:end", ordinal: 3, type: "turn_end", turnId: "native-checkpoint" };
  assert.equal(planForkFromItem({ ...input, nativeItems: [item, end] }).turnId, end.turnId);
  assert.equal(planForkFromItem({ ...input, nativeItems: [item, { ...end, turnId: null }] }).kind, "confirm_handoff");
  assert.equal(planForkFromItem({ ...input, nativeItems: [item] }).kind, "confirm_handoff");
  // Native non-ACP message IDs remain valid without a following checkpoint.
  assert.equal(planForkFromItem({ ...input, agentKind: "codex", nativeItems: [item, { ...end, turnId: null }] }).turnId, item.turnId);
});

test("only the immediately preceding successful native checkpoint can be used to edit", () => {
  const thread = { ...source, agentId: "antigravity", resumable: true };
  const first = { ...user("u1", 1, "Original"), turnId: "acp:display-1" };
  const reply = { ...assistant("r1", 2, "Before the edit"), turnId: first.turnId };
  const end = { id: "e1", ordinal: 3, type: "turn_end", turnId: "checkpoint-1", stopReason: "end_turn" };
  const last = { ...user("u2", 6, "Edit this"), turnId: "acp:display-2" };
  const opts = { thread, nativeItems: [first, reply, end, last], hasMore: false, capabilities: { atTurn: true }, item: last };
  assert.deepEqual(planEditFromMessage(opts), {
    kind: "native_fork_edit", threadId: thread.id, beforeTurnId: end.turnId, draftContent: last.content,
  });
  for (const invalid of [
    { ...end, turnId: "acp:placeholder" },
    { ...end, turnId: "replay:placeholder" },
    { ...end, turnId: " " },
    { ...end, turnId: null },
    { ...end, stopReason: "cancelled" },
    { ...end, stopReason: "error" },
  ]) {
    assert.equal(planEditFromMessage({ ...opts, nativeItems: [first, reply, invalid, last] }).kind, "confirm_handoff");
    assert.equal(planForkFromItem({
      ...opts, nativeItems: [first, reply, invalid, last], item: reply, isLastTurn: false, agentKind: "acp",
    }).kind, "confirm_handoff");
  }
  const resumedWork = assistant("resumed", 4, "Not done");
  assert.equal(planEditFromMessage({ ...opts, nativeItems: [first, reply, end, resumedWork, last] }).kind, "confirm_handoff");
  const missing = { ...end, ordinal: 5, id: "e2", turnId: null };
  assert.equal(planEditFromMessage({ ...opts, nativeItems: [first, reply, end, missing, last] }).kind, "confirm_handoff");
  assert.equal(planEditFromMessage({ ...opts, hasMore: true, nativeItems: [last] }).kind, "confirm_handoff");
  const midTurn = { ...user("steer", 7, "Follow-up"), turnId: last.turnId };
  assert.equal(planEditFromMessage({ ...opts, nativeItems: [...opts.nativeItems, midTurn], item: midTurn }).kind, "confirm_handoff");
});

test("native history actions respect agent availability and queued or compacting work", () => {
  const ready = { status: "idle" };
  assert.equal(historyActionsBusy(ready, { queue: [], compacting: false }), false);
  assert.equal(historyActionsBusy({ status: "running" }), true);
  assert.equal(historyActionsBusy({ status: "awaiting_input" }), true);
  assert.equal(historyActionsBusy(ready, { queue: ["pending"], compacting: false }), true);
  assert.equal(historyActionsBusy(ready, { queue: [], compacting: true }), true);
  assert.equal(historyAgentAvailable({ installed: true, error: null }), true);
  assert.equal(historyAgentAvailable({ installed: true, error: null }, false), false);
  assert.equal(historyAgentAvailable({ installed: true, error: "probe failed" }), false);
  assert.equal(historyAgentAvailable({ installed: false, error: null }), false);
  assert.equal(historyAgentAvailable(undefined), false);
});
