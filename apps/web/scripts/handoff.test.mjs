import assert from "node:assert/strict";
import { test } from "node:test";
import { buildBranchContext, buildHandoffDraft, prependBranchContext } from "../src/components/chat/handoff.ts";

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

import { logicalRows, foldHandoff } from "../src/components/chat/logicalRows.ts";

test("logical timeline merges native sessions in chronological order", () => {
  const rows = logicalRows([
    { summary: {...source, createdAt: 100, updatedAt: 300}, items: [{...first[1], ts: 300}, {...first[0], ts: 100}] },
    { summary: {...target, createdAt: 200, updatedAt: 400}, items: [{...user("b1", 1, "Continue"), ts: 200}] },
  ]);
  assert.deepEqual(rows.map(row => row.item.id), ["a1", "b1", "a2"]);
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
