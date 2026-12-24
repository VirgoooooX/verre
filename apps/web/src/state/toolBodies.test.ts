import { beforeEach, expect, it, vi } from "vitest";
import type { Item, ToolContent } from "~/api/types";

const request = vi.fn();
vi.mock("~/api/client", () => ({ client: () => ({ request }), connection: () => ({ request }), isMock: false }));

vi.hoisted(() => {
  const storage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
  const listen = () => undefined;
  Object.assign(globalThis, {
    window: globalThis,
    addEventListener: listen,
    matchMedia: () => ({ matches: false, addEventListener: listen }),
    localStorage: storage,
    sessionStorage: storage,
    location: { search: "", pathname: "/", hash: "", protocol: "http:", hostname: "localhost" },
    history: { state: null, replaceState: listen },
    document: {
      addEventListener: listen,
      querySelector: () => null,
      documentElement: { dataset: {}, classList: { toggle: listen }, style: { setProperty: listen, removeProperty: listen } },
    },
  });
});

const { actions, useStore } = await import("./store");

const call = (id: string, content: ToolContent[]) =>
  ({ id, type: "tool_call", kind: "edit", status: "completed", input: null, output: null, content }) as unknown as Item;
const collapsed = (id: string) => call(id, [{ type: "omitted", files: [], exitCode: null, subagent: false }]);
const ids = Array.from({ length: 100 }, (_, index) => `call-${index}`);
const stillCollapsed = () => useStore.getState().open.thread!.items.filter((item) => item.type === "tool_call" && item.content[0]?.type === "omitted").map((item) => item.id);

beforeEach(() => {
  request.mockReset();
  useStore.setState({ open: { thread: { items: ids.map(collapsed) } } } as never);
});

it("reads a file's many edits without using up the connection's requests", async () => {
  const waiting: (() => void)[] = [];
  let most = 0;
  request.mockImplementation(
    (_method: string, { itemId }: { itemId: string }) =>
      new Promise((resolve) => {
        waiting.push(() => resolve({ item: call(itemId, [{ type: "text", text: "body" }]) }));
        most = Math.max(most, waiting.length);
      }),
  );

  let left = ids;
  while (left.length > 0) {
    void actions.loadToolBodies("thread", left);
    waiting.shift()!();
    await new Promise((resolve) => setTimeout(resolve));
    expect(stillCollapsed().length).toBe(left.length - 1);
    left = stillCollapsed();
  }

  expect(request.mock.calls.map(([, params]) => params.itemId)).toEqual(ids);
  expect(most).toBeLessThanOrEqual(4);
});

it("bounds all Handoff native members together and shares only the same native item", async () => {
  const members = ["codex:a", "pi:b", "agy:c"];
  const items = ["shared", "extra", "third"];
  useStore.setState({ open: Object.fromEntries(members.map((threadId) => [threadId, { items: items.map(collapsed) }])) } as never);
  const pending: (() => void)[] = [];
  request.mockImplementation((_method: string, { threadId, itemId }: { threadId: string; itemId: string }) =>
    new Promise((resolve) => pending.push(() => resolve({ item: call(itemId, [{ type: "text", text: threadId }]) }))));
  const all = members.flatMap((threadId) => items.map((itemId) => actions.loadToolBody(threadId, itemId)));
  const duplicate = actions.loadToolBody(members[0]!, items[0]!);
  expect(duplicate).toBe(all[0]);
  for (let i = 0; i < all.length; i++) {
    expect(pending.length).toBeGreaterThan(0);
    expect(pending.length).toBeLessThanOrEqual(4);
    pending.shift()!();
    await new Promise((resolve) => setTimeout(resolve));
  }
  await Promise.all(all);
  expect(request).toHaveBeenCalledTimes(9);
  for (const threadId of members) {
    for (const item of useStore.getState().open[threadId]!.items) {
      expect(item.type === "tool_call" && item.content[0]).toEqual({ type: "text", text: threadId });
    }
  }
});
