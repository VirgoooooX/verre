import type { ToolContent } from "~/api/types";

export type DiffLine = { kind: "add" | "del" | "ctx" | "hunk"; text: string };

const CONTEXT_LINES = 3;
const MYERS_MAX_D = 2000;

function parseUnified(unified: string): DiffLine[] {
  const lines = unified.split("\n");
  if (!lines.some((line) => line.startsWith("@@"))) return lines.map((text) => ({ kind: "add", text }));
  const out: DiffLine[] = [];
  // Inside a hunk "--- " is a deleted line that begins with "-- ", such as a SQL comment.
  let inHunk = false;
  for (const line of lines) {
    if (line.startsWith("diff --git")) inHunk = false;
    else if (line.startsWith("@@")) {
      inHunk = true;
      out.push({ kind: "hunk", text: line });
    } else if (!inHunk && /^(--- |\+\+\+ |index )/.test(line)) continue;
    else if (line.startsWith("+")) out.push({ kind: "add", text: line.slice(1) });
    else if (line.startsWith("-")) out.push({ kind: "del", text: line.slice(1) });
    else out.push({ kind: "ctx", text: line.startsWith(" ") ? line.slice(1) : line });
  }
  return out;
}

function myersDiff(a: string[], b: string[]): DiffLine[] | null {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, MYERS_MAX_D);
  const offset = max;
  const v = new Int32Array(2 * max + 1);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[k - 1 + offset]! < v[k + 1 + offset]!)
          ? v[k + 1 + offset]!
          : v[k - 1 + offset]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[k + offset] = x;
      if (x === n && y === m) {
        const out: DiffLine[] = [];
        let cx = n;
        let cy = m;
        for (let step = d; step > 0; step--) {
          const prev = trace[step]!;
          const ck = cx - cy;
          const prevK =
            ck === -step || (ck !== step && prev[ck - 1 + offset]! < prev[ck + 1 + offset]!)
              ? ck + 1
              : ck - 1;
          const prevX = prev[prevK + offset]!;
          const prevY = prevX - prevK;
          while (cx > prevX && cy > prevY) {
            out.push({ kind: "ctx", text: a[cx - 1]! });
            cx--;
            cy--;
          }
          if (cx === prevX) out.push({ kind: "add", text: b[prevY]! });
          else out.push({ kind: "del", text: a[prevX]! });
          cx = prevX;
          cy = prevY;
        }
        while (cx > 0 && cy > 0) {
          out.push({ kind: "ctx", text: a[cx - 1]! });
          cx--;
          cy--;
        }
        return out.reverse();
      }
    }
  }
  return null;
}

function collapseContext(lines: DiffLine[]): DiffLine[] {
  const changed: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.kind !== "ctx") changed.push(i);
  }
  if (changed.length === 0) return lines.slice(0, CONTEXT_LINES);
  const ranges: [number, number][] = [];
  for (const idx of changed) {
    const start = Math.max(0, idx - CONTEXT_LINES);
    const end = Math.min(lines.length, idx + CONTEXT_LINES + 1);
    const prev = ranges.at(-1);
    if (prev && start <= prev[1]) prev[1] = Math.max(prev[1], end);
    else ranges.push([start, end]);
  }
  if (ranges.length === 1 && ranges[0]![0] === 0 && ranges[0]![1] === lines.length) return lines;

  const oldLineAt = new Int32Array(lines.length + 1);
  const newLineAt = new Int32Array(lines.length + 1);
  for (let i = 0; i < lines.length; i++) {
    const kind = lines[i]!.kind;
    oldLineAt[i + 1] = oldLineAt[i]! + (kind !== "add" ? 1 : 0);
    newLineAt[i + 1] = newLineAt[i]! + (kind !== "del" ? 1 : 0);
  }
  const out: DiffLine[] = [];
  for (const [start, end] of ranges) {
    const oldStart = oldLineAt[start]! + 1;
    const oldCount = oldLineAt[end]! - oldLineAt[start]!;
    const newStart = newLineAt[start]! + 1;
    const newCount = newLineAt[end]! - newLineAt[start]!;
    out.push({ kind: "hunk", text: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@` });
    for (let i = start; i < end; i++) out.push(lines[i]!);
  }
  return out;
}

export function lineDiff(oldText: string, newText: string): DiffLine[] {
  const a = oldText.split("\n");
  const b = newText.split("\n");
  let prefix = 0;
  const maxPrefix = Math.min(a.length, b.length);
  while (prefix < maxPrefix && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  const maxSuffix = Math.min(a.length - prefix, b.length - prefix);
  while (suffix < maxSuffix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  let middle: DiffLine[];
  if (aMid.length === 0 && bMid.length === 0) {
    middle = [];
  } else {
    middle =
      myersDiff(aMid, bMid) ?? [
        ...aMid.map((text) => ({ kind: "del" as const, text })),
        ...bMid.map((text) => ({ kind: "add" as const, text })),
      ];
  }
  const full: DiffLine[] = [];
  for (let i = 0; i < prefix; i++) full.push({ kind: "ctx", text: a[i]! });
  full.push(...middle);
  for (let i = a.length - suffix; i < a.length; i++) full.push({ kind: "ctx", text: a[i]! });
  return collapseContext(full);
}

export function diffLines(block: Extract<ToolContent, { type: "diff" }>): DiffLine[] {
  if (block.unified) return parseUnified(block.unified);
  if (block.oldText === null) return (block.newText ?? "").split("\n").map((text) => ({ kind: "add", text }));
  return lineDiff(block.oldText, block.newText ?? "");
}

export function diffStats(content: ToolContent[]) {
  let additions = 0;
  let deletions = 0;
  for (const block of content) {
    if (block.type === "omitted") {
      for (const file of block.files) {
        additions += file.additions;
        deletions += file.deletions;
      }
    }
    if (block.type !== "diff") continue;
    for (const line of diffLines(block)) {
      if (line.kind === "add") additions++;
      if (line.kind === "del") deletions++;
    }
  }
  return { additions, deletions };
}
