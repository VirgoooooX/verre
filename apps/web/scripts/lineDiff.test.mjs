import assert from "node:assert/strict";
import { test } from "node:test";
import { diffLines, diffStats, lineDiff } from "../src/ext/diff/lineDiff.ts";

test("large file small middle edit produces exact stats instead of whole-file rewrite", () => {
  const base = Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`);
  const edited = [...base];
  edited.splice(1500, 2, "changed A", "changed B", "added C");
  const lines = lineDiff(base.join("\n"), edited.join("\n"));
  const stats = diffStats([{ type: "diff", path: "big.rs", oldText: base.join("\n"), newText: edited.join("\n"), unified: null }]);
  assert.deepEqual(stats, { additions: 3, deletions: 2 });
  assert.ok(lines.some((line) => line.kind === "hunk" && line.text.startsWith("@@ -1498,")));
  assert.ok(lines.length < 20, `expected collapsed context, got ${lines.length} lines`);
});

test("large file two distant edits produce two hunks with exact counts", () => {
  const base = Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`);
  const edited = [...base];
  edited[10] = "top edit";
  edited[2980] = "bottom edit";
  const lines = lineDiff(base.join("\n"), edited.join("\n"));
  const hunks = lines.filter((line) => line.kind === "hunk");
  const stats = diffStats([{ type: "diff", path: "big.rs", oldText: base.join("\n"), newText: edited.join("\n"), unified: null }]);
  assert.equal(hunks.length, 2);
  assert.deepEqual(stats, { additions: 2, deletions: 2 });
});

test("small file edit keeps full context without extra hunk header", () => {
  const lines = lineDiff("a\nb\nc", "a\nB\nc");
  assert.deepEqual(lines, [
    { kind: "ctx", text: "a" },
    { kind: "del", text: "b" },
    { kind: "add", text: "B" },
    { kind: "ctx", text: "c" },
  ]);
});

test("collapsed tool file counts match rendered large diffs", () => {
  const oldText = "line\n".repeat(2500);
  const variants = [oldText, "line\n".repeat(1250) + "changed\n" + "line\n".repeat(1249), "other\n".repeat(2500)];
  const expected = [{ additions: 0, deletions: 0 }, { additions: 1, deletions: 1 }, { additions: 2500, deletions: 2500 }];
  variants.forEach((newText, index) => {
    const full = diffStats([{ type: "diff", path: "big.rs", oldText, newText, unified: null }]);
    assert.deepEqual(full, expected[index]);
    const collapsed = diffStats([{ type: "omitted", files: [{ path: "big.rs", ...expected[index] }], exitCode: null, subagent: false }]);
    assert.deepEqual(collapsed, full);
  });
});

test("unified hunk keeps SQL deletion and plus-prefixed addition content", () => {
  const unified = ["diff --git a/notes.sql b/notes.sql", "index 1..2", "--- a/notes.sql", "+++ b/notes.sql", "@@ -1 +1 @@", "--- old comment", "+++ new line"].join("\n");
  const block = { type: "diff", path: "notes.sql", oldText: null, newText: null, unified };
  assert.deepEqual(diffLines(block), [
    { kind: "hunk", text: "@@ -1 +1 @@" },
    { kind: "del", text: "-- old comment" },
    { kind: "add", text: "++ new line" },
  ]);
  assert.deepEqual(diffStats([block]), { additions: 1, deletions: 1 });
});
