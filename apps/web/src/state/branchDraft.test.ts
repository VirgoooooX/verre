import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadSummary } from "~/api/types";

const { request, readAttachment } = vi.hoisted(() => ({ request: vi.fn(), readAttachment: vi.fn() }));
vi.mock("~/api/attachments", async (original) => ({
  ...await original<typeof import("~/api/attachments")>(), readAttachment,
}));
vi.mock("~/api/client", () => ({ client: () => ({ request }), authApi: () => ({}) }));

vi.stubGlobal("window", { addEventListener: vi.fn() });
vi.stubGlobal("document", { documentElement: { dataset: {} } });
vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn() }));
vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: vi.fn() });
vi.stubGlobal("location", new URL("http://localhost/"));
function navigate(_state: unknown, _title: string, url: string) {
  vi.stubGlobal("location", new URL(url, location.href));
}
vi.stubGlobal("history", { state: { verreNav: 0 }, pushState: navigate, replaceState: navigate });

const { actions, newDraftKey, routeFromLocation, useStore } = await import("./store");
const cwd = "D:\\Dev\\Projects\\verre";
const projectKey = newDraftKey(cwd);
const sourceId = "codex:before";
const context = {
  sourceThreadId: sourceId,
  sourceTitle: "Before",
  sourceAgentId: "codex",
  mode: "edit" as const,
  context: "Confirmed bounded history",
  itemCount: 1,
  omittedCount: 0,
};
const message = (text: string) => [{ type: "text" as const, text }];

function summary(nativeId: string): ThreadSummary {
  return {
    id: `codex:${nativeId}`, nativeId, title: "Verre", agentId: "codex", cwd, preview: null,
    createdAt: 1, updatedAt: 1, source: "verre", origin: null, status: "idle",
    live: true, resumable: true, parent: null, childCount: 0, model: null,
    archived: false, internal: false, pinned: false, openQuestion: false, unseenFailureId: null,
  };
}

beforeEach(() => {
  request.mockReset();
  readAttachment.mockReset();
  useStore.setState({ drafts: {}, threads: {}, open: {}, route: { view: "empty" } });
  actions.updateDraft(projectKey, (draft) => ({ ...draft, text: "Unsent project draft" }));
  actions.updateDraft(sourceId, (draft) => ({ ...draft, text: "Unsent source draft" }));
});
afterAll(() => vi.unstubAllGlobals());

describe("history edit draft isolation", () => {
  it("keeps the original project and thread drafts while scoping context to the selected branch route", () => {
    const branch = actions.startBranchDraft({ projectPath: cwd, agentId: "codex", branch: context, draftContent: message("Later edit") });
    const branchRoute = routeFromLocation();
    expect(branchRoute.view).toBe("new");
    expect(branchRoute.view === "new" && newDraftKey(branchRoute.projectPath, branchRoute.draftId)).toBe(branch.draftKey);

    const fresh = actions.startBranchDraft({ projectPath: cwd, agentId: "codex", branch: null, draftContent: message("First edit") });
    const drafts = useStore.getState().drafts;
    expect(fresh.draftKey).not.toBe(branch.draftKey);
    expect(drafts[projectKey]?.text).toBe("Unsent project draft");
    expect(drafts[sourceId]?.text).toBe("Unsent source draft");
    expect(drafts[branch.draftKey]).toMatchObject({ text: "Later edit", branch: context });
    expect(drafts[fresh.draftKey]?.text).toBe("First edit");
    expect(drafts[fresh.draftKey]?.branch).toBeUndefined();
    expect(request).not.toHaveBeenCalled();

    actions.navigate({ view: "new", projectPath: cwd, agentId: "codex" });
    expect(routeFromLocation()).toEqual({ view: "new", projectPath: cwd, agentId: "codex" });
    expect(useStore.getState().drafts[projectKey]?.branch).toBeUndefined();
    actions.clearPendingBranch(branch.draftKey);
    expect(useStore.getState().drafts[branch.draftKey]).toMatchObject({ text: "Later edit", branch: undefined });
  });

  it("uses one fork RPC for the previous checkpoint without sending the edit or altering the source", async () => {
    const fork = summary("fork");
    useStore.setState({ threads: { [sourceId]: summary("before") } });
    request.mockResolvedValue({ thread: fork });
    const result = await actions.forkThread(sourceId, "native-checkpoint", [
      ...message("Later edit"),
      { type: "file", path: "docs/API.md", name: "API.md" },
      { type: "image", mimeType: "image/png", data: "", uri: null },
    ]);
    expect(result).toEqual({ thread: fork, restoredImages: false });
    expect(request.mock.calls).toEqual([["threads.fork", { threadId: sourceId, turnId: "native-checkpoint" }]]);
    expect(useStore.getState().route).toEqual({ view: "thread", threadId: fork.id });
    expect(useStore.getState().drafts[fork.id]).toMatchObject({ text: "Later edit", mentioned: ["docs/API.md"] });
    expect(useStore.getState().drafts[sourceId]?.text).toBe("Unsent source draft");
    expect(useStore.getState().threads[sourceId]).toEqual(summary("before"));
  });
});

describe("Handoff image receipt recovery", () => {
  it("keeps the image and receipt when a pending upload preview has expired", async () => {
    const { RpcFailure } = await import("~/api/protocol");
    const { AttachmentError, attachmentBlock } = await import("~/api/attachments");
    const key = "codex:image-receipt";
    const image = { id: 103, mimeType: "image/png", ref: "private-ref", url: "", size: 42 };
    actions.updateDraft(key, (draft) => ({ ...draft, text: "Check", attachments: [image] }));
    const blocks = [...message("Check"), attachmentBlock(image.ref, image.mimeType)];
    request.mockRejectedValueOnce(new RpcFailure("disconnected", "Lost acknowledgement"))
      .mockRejectedValueOnce(new RpcFailure("delivery_unknown", "No receipt"));
    await expect(actions.handoffTurn(key, "pi", blocks, {})).rejects.toThrow();
    const id = request.mock.calls[0]![1].clientMessageId;
    expect(typeof id).toBe("string");
    readAttachment.mockRejectedValueOnce(new AttachmentError("gone", "Preview expired"));
    await actions.loadAttachment(image);
    expect(useStore.getState().drafts[key]?.attachments).toEqual([image]);
    expect(useStore.getState().draftNotices[key]).toBe("imagesLost");
    await expect(actions.handoffTurn(key, "pi", blocks, {})).rejects.toThrow();
    expect(request.mock.calls.filter(([method]) => method === "handoff.turn")).toHaveLength(2);
    expect(request.mock.calls[1]![1]).toMatchObject({ clientMessageId: id, recoverOnly: true, content: blocks });
    expect(useStore.getState().unconfirmedDrafts[key]).toBe(true);
  });
});

describe("Handoff manual unread", () => {
  it("marks only the logical anchor; focus within the group keeps it, reopening clears it", () => {
    const a = summary("anchor"), b = summary("member");
    useStore.setState({ route: { view: "thread", threadId: a.id }, threads: { [a.id]: a, [b.id]: b },
      handoffGroups: { [a.id]: { anchor: a.id, members: [a.id, b.id], active: b.id, markers: [] } }, unreadCompleted: {} });
    actions.markUnread(b.id);
    expect(useStore.getState().unreadCompleted).toEqual({ [a.id]: true });
    actions.navigate({ view: "thread", threadId: b.id });
    expect(useStore.getState().unreadCompleted).toEqual({ [a.id]: true });
    actions.navigate({ view: "empty" });
    actions.navigate({ view: "thread", threadId: a.id });
    expect(useStore.getState().unreadCompleted).toEqual({});
    actions.markUnread(a.id);
    actions.markSeen(b.id);
    expect(useStore.getState().unreadCompleted).toEqual({});
  });
});
