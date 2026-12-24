import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Question } from "~/api/types";

const question = (text: string): Question => ({ id: "0", header: null, text, choices: [], multiSelect: false, allowFreeText: true, required: true });
const typed = { answers: { "0": { selected: [], freeText: "main" } }, index: 0 };

describe("question progress", () => {
  let stored: Map<string, string>;
  const load = async () => {
    vi.resetModules();
    return import("./questionProgress");
  };

  beforeEach(() => {
    stored = new Map();
    vi.stubGlobal("location", { search: "", pathname: "/" });
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    });
  });

  it("survives a reload until the question is settled", async () => {
    const asked = [question("Which branch?")];
    (await load()).keepQuestionProgress("codex:a", "1", asked, typed);
    const reloaded = await load();
    expect(reloaded.questionProgress("codex:a", "1", asked)).toMatchObject(typed);
    expect(reloaded.questionProgress("codex:b", "1", asked)).toBeNull();
    reloaded.forgetQuestionProgress("codex:a", "1");
    expect(reloaded.questionProgress("codex:a", "1", asked)).toBeNull();
    expect(stored.size).toBe(0);
  });

  it("does not fill a different question that reuses the id", async () => {
    const progress = await load();
    progress.keepQuestionProgress("codex:a", "1", [question("Which branch?")], typed);
    expect(progress.questionProgress("codex:a", "1", [question("Delete it?")])).toBeNull();
  });

  it("does not restore an earlier attachment's answers for a new item with the same question", async () => {
    const progress = await load();
    const asked = [question("Which branch?")];
    progress.keepQuestionProgress("codex:a", "request:n:0:attachment-1", asked, typed);
    expect(progress.questionProgress("codex:a", "request:n:0:attachment-2", asked)).toBeNull();
    expect(progress.questionProgress("codex:a", "request:n:0:attachment-1", asked)).toMatchObject(typed);
  });

  it("never reuses a draft after choices or pairing change", async () => {
    const progress = await load();
    const asked = [question("Which branch?")];
    const pair = (id: string) => stored.set("verre:session", id.repeat(32) + "." + "f".repeat(64));
    vi.stubGlobal("window", { sessionStorage });
    pair("a");
    progress.keepQuestionProgress("codex:a", "1", asked, typed);
    expect(progress.questionProgress("codex:a", "1", [{ ...asked[0]!, allowFreeText: false }])).toBeNull();
    pair("b");
    expect(progress.questionProgress("codex:a", "1", asked)).toBeNull();
    pair("a");
    expect(progress.questionProgress("codex:a", "1", asked)).toMatchObject(typed);
    expect([...stored.keys()].join(" ")).not.toContain("f".repeat(64));
  });

  it("keeps only the latest cards", async () => {
    const progress = await load();
    const asked = [question("Which branch?")];
    for (let n = 0; n < 25; n++) progress.keepQuestionProgress("codex:a", String(n), asked, typed);
    expect(progress.questionProgress("codex:a", "4", asked)).toBeNull();
    expect(progress.questionProgress("codex:a", "5", asked)).not.toBeNull();
  });
});
