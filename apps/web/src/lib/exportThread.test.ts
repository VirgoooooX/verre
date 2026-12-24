import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HandoffGroup } from "~/api/protocol";
import type { Item, ThreadSummary } from "~/api/types";

const { request, write, getState } = vi.hoisted(() => ({ request: vi.fn(), write: vi.fn(), getState: vi.fn() }));
vi.mock("~/api/client", () => ({ client: () => ({ request }) }));
vi.mock("~/state/store", () => ({ useStore: { getState } }));
vi.mock("./utils", () => ({ copyText: write }));
vi.mock("./download", () => ({ saveBlob: vi.fn() }));
import { copyThreadAsMarkdown } from "./exportThread";

const summary = (id: string, title = id): ThreadSummary => ({
  id, agentId: id.split(":")[0]!, nativeId: id.slice(id.indexOf(":") + 1), title, cwd: null, preview: null,
  createdAt: 1, updatedAt: 1, source: "verre", origin: null, status: "idle", live: false, resumable: true,
  parent: null, childCount: 0, model: null, archived: false, pinned: false, internal: false, openQuestion: false, unseenFailureId: null,
});
const anchor = summary("codex:first", "Anchor title");
const pi = summary("pi:second", "Pi native title");
const group: HandoffGroup = { anchor: anchor.id, active: pi.id, members: [anchor.id, pi.id], markers: ["receipt"] };
const user = (n: number, text: string): Item => ({
  id: String(n), ordinal: n, turnId: `t:${n}`, ts: n,
  type: "user_message", content: [{ type: "text", text }],
});
const answer = (n: number, text: string): Item => ({
  id: String(n), ordinal: n, turnId: `t:${n}`, ts: n, type: "agent_message", text, streaming: false,
});

function fixture(groups: HandoffGroup[], pages: Record<string, Item[]>,
  threads: Record<string, ThreadSummary> = { [anchor.id]: anchor, [pi.id]: pi },
  open: Record<string, { items: Item[]; hasMore: boolean; summary: ThreadSummary }> = {}) {
  getState.mockReturnValue({ threads, open, agents: [{ id: "codex", name: "Codex" }, { id: "pi", name: "Pi" }] });
  request.mockImplementation(async (method: string, params: {threadId: string; before: number; limit: number}) => {
    if (method === "handoff.groups") return groups;
    if (method !== "threads.items" || !(params.threadId in pages)) throw Error("Unexpected " + method + " " + params.threadId);
    const available = pages[params.threadId]!.filter((item) => item.ordinal < params.before);
    return { items: available.slice(-params.limit), hasMore: available.length > params.limit };
  });
}
const reads = () => request.mock.calls.filter(([method]) => method === "threads.items").map(([, params]) => params);
const markdown = () => String(write.mock.calls[0]?.[0]);

describe("copy one current native conversation", () => {
  beforeEach(() => { vi.resetAllMocks(); write.mockResolvedValue(true); });

  it("copies an unopened active member across pages, with its own title and attribution", async () => {
    const delivered = "[[verre-context-v2:receipt]]\nPrevious Codex text\n[[/verre-context-v2:receipt]]\nActual Pi question";
    const literal = "[[verre-context-v2:user-example]]\nkeep this text\n[[/verre-context-v2:user-example]]";
    const pages = [user(1, delivered), user(2, literal), ...Array.from({ length: 501 }, (_, i) => answer(i + 3, `reply-${i + 3}.`))];
    fixture([group], { [pi.id]: pages });
    expect(await copyThreadAsMarkdown({ ...anchor, agentId: "pi" })).toBe(true);
    expect(reads()).toEqual([{ threadId: pi.id, before: Number.MAX_SAFE_INTEGER, limit: 500, collapsed: true }, { threadId: pi.id, before: 4, limit: 500, collapsed: true }]);
    expect(request.mock.calls.map(([m]) => m)).toEqual(["handoff.groups", "threads.items", "threads.items"]);
    expect(markdown()).toContain("# Pi native title\n"); expect(markdown()).toContain("## Pi\n");
    expect(markdown()).toContain("Actual Pi question"); expect(markdown()).toContain(literal);
    expect(markdown()).not.toMatch(/Previous Codex text|:receipt|Anchor title/);
    expect([...markdown().matchAll(/reply-(\d+)\./g)].map((m) => Number(m[1]))).toEqual(pages.slice(2).map((item) => item.ordinal));
  });

  it("starts at the oldest cached ordinal of the active native thread, not the open anchor", async () => {
    const p = [user(1, "Pi first"), answer(2, "Pi second"), answer(3, "Pi third")];
    fixture([group], { [pi.id]: p }, undefined, {
      [anchor.id]: { summary: anchor, items: [answer(1, "Do not copy the anchor")], hasMore: false },
      [pi.id]: { summary: pi, items: p.slice(1), hasMore: true },
    });
    await copyThreadAsMarkdown(anchor);
    expect(reads()).toEqual([{ threadId: pi.id, before: 2, limit: 500, collapsed: true }]);
    expect(markdown()).toMatch(/Pi first[\s\S]+Pi second[\s\S]+Pi third/); expect(markdown()).not.toContain("Do not copy");
  });

  it("after switching back, takes the current Codex member even if the clicked row still says Pi", async () => {
    fixture([{ ...group, active: anchor.id }], { [anchor.id]: [answer(1, "Codex answer")] });
    await copyThreadAsMarkdown({ ...anchor, agentId: "pi" });
    expect(markdown()).toContain("## Codex\n"); expect(markdown()).not.toContain("## Pi\n");
    expect(reads().map((r) => r.threadId)).toEqual([anchor.id]);
  });

  it("does not borrow the anchor title/agent when the active member is outside the local index", async () => {
    fixture([group], { [pi.id]: [answer(1, "Pi only")] }, { [anchor.id]: anchor });
    await copyThreadAsMarkdown(anchor);
    expect(markdown()).toContain("> Pi\n"); expect(markdown()).toContain("## Pi\n"); expect(markdown()).not.toContain("Anchor title");
  });

  it("copies an ordinary already open thread without asking for history or opening/subscribing", async () => {
    fixture([], {}, undefined, { [pi.id]: { summary: pi, items: [answer(1, "Local response")], hasMore: false } });
    await copyThreadAsMarkdown(pi);
    expect(reads()).toEqual([]); expect(markdown()).toContain("Local response"); expect(write).toHaveBeenCalledOnce();
  });

  it("does not write an empty native history to the clipboard", async () => {
    fixture([], { [pi.id]: [] });
    expect(await copyThreadAsMarkdown(pi)).toBe("empty"); expect(write).not.toHaveBeenCalled();
  });

  it("distinguishes an unreplayable history from an empty history and does not copy a partial transcript", async () => {
    const notice: Item = { id: "history-unavailable", ordinal: 1, ts: null, turnId: null, type: "notice", level: "warning", text: "History unavailable", detail: null };
    fixture([], { [pi.id]: [notice, answer(2, "partial")] });
    await expect(copyThreadAsMarkdown(pi)).rejects.toThrow("History unavailable"); expect(write).not.toHaveBeenCalled();
  });

  it("fails closed when the group lookup fails rather than copying a possibly stale anchor", async () => {
    fixture([group], {}); request.mockRejectedValueOnce(Error("Disconnected"));
    await expect(copyThreadAsMarkdown(anchor)).rejects.toThrow("Disconnected");
    expect(reads()).toEqual([]); expect(write).not.toHaveBeenCalled();
  });

  it("rejects a non-advancing page without writing a truncated clipboard", async () => {
    fixture([group], {});
    const page = { items: [answer(1, "partial")], hasMore: true };
    request.mockResolvedValueOnce([group]).mockResolvedValueOnce(page).mockResolvedValueOnce(page);
    await expect(copyThreadAsMarkdown(anchor)).rejects.toThrow("Thread history changed during export"); expect(write).not.toHaveBeenCalled();
  });

  it("does not mistake a disappearing older page for a genuinely empty native thread", async () => {
    fixture([group], {});
    request.mockResolvedValueOnce([group]).mockResolvedValueOnce({ items: [answer(8, "latest")], hasMore: true })
      .mockResolvedValueOnce({ items: [], hasMore: false });
    await expect(copyThreadAsMarkdown(anchor)).rejects.toThrow("Thread history changed during export"); expect(write).not.toHaveBeenCalled();
  });

  it("returns the actual clipboard result", async () => {
    fixture([], { [pi.id]: [answer(1, "body")] }); write.mockResolvedValueOnce(false);
    expect(await copyThreadAsMarkdown(pi)).toBe(false);
  });
});
