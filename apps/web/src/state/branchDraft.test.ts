import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadSummary } from "~/api/types";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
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
    archived: false, internal: false, pinned: false, unseenFailureId: null,
  };
}

beforeEach(() => {
  request.mockReset();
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
