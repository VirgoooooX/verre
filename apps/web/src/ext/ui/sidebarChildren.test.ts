import { describe, expect, it } from "vitest";
import type { ThreadSummary } from "~/api/types";
import { isLiveChildThread, visibleChildrenByParent } from "./sidebarChildren";

function thread(overrides: Partial<ThreadSummary> & { id: string }): ThreadSummary {
  return {
    agentId: "antigravity",
    nativeId: overrides.id,
    title: overrides.id,
    preview: null,
    cwd: "L:/Web/verre",
    status: "idle",
    archived: false,
    pinned: false,
    unread: false,
    internal: false,
    resumable: true,
    createdAt: 1,
    updatedAt: 1,
    source: "cli",
    model: null,
    parent: null,
    childCount: 0,
    lastFailedAt: null,
    lastReadAt: null,
    ...overrides,
  } as ThreadSummary;
}

describe("visibleChildrenByParent", () => {
  const parentLink = { threadId: "parent-1", callId: "call-1", confidence: "exact" as const };
  const runningChild = thread({ id: "child-run", status: "running", updatedAt: 30, parent: parentLink });
  const waitingChild = thread({ id: "child-wait", status: "awaiting_input", updatedAt: 20, parent: parentLink });
  const doneChild = thread({ id: "child-done", status: "idle", updatedAt: 40, parent: parentLink });
  const threads = {
    "parent-1": thread({ id: "parent-1", childCount: 3 }),
    "child-run": runningChild,
    "child-wait": waitingChild,
    "child-done": doneChild,
  };

  it("shows only live children by default when the parent is collapsed", () => {
    expect(isLiveChildThread(runningChild)).toBe(true);
    expect(isLiveChildThread(waitingChild)).toBe(true);
    expect(isLiveChildThread(doneChild)).toBe(false);

    const visible = visibleChildrenByParent(threads, {});
    expect(visible.get("parent-1")?.map((item) => item.id)).toEqual(["child-run", "child-wait"]);
  });

  it("shows all children sorted by updatedAt when the parent is expanded", () => {
    const visible = visibleChildrenByParent(threads, { "parent-1": true });
    expect(visible.get("parent-1")?.map((item) => item.id)).toEqual(["child-done", "child-run", "child-wait"]);
  });

  it("returns no children for a collapsed parent with only finished children", () => {
    const visible = visibleChildrenByParent({ "parent-1": threads["parent-1"], "child-done": doneChild }, {});
    expect(visible.has("parent-1")).toBe(false);
  });
});
