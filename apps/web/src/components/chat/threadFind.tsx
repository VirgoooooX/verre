// Find-in-thread bar, match ranges and highlights; structure adapted from T3 Code's
// ThreadFindBar and threadFindHighlights (MIT).
import { ChevronDownIcon, ChevronUpIcon, XIcon } from "lucide-react";
import { createContext, use, useEffect, useLayoutEffect, useRef, useState } from "react";
import { client } from "~/api/client";
import type { ThreadFindMatch } from "~/api/types";
import { logicalItemId } from "~/ext/handoff/logicalRows";
import { useT } from "~/i18n";
import { isMac } from "~/lib/utils";
import { actions, useStore } from "~/state/store";
import { Button } from "../ui/button";
import { Tip } from "../ui/overlay";

export interface FindOccurrence {
  readonly itemId: string;
  readonly ordinal: number;
  /** Index among this message's matches. */
  readonly occurrence: number;
  readonly threadId?: string;
  readonly orderTime?: number;
}

/** The match find is moving to; folds that hide it open themselves. */
export const FindRevealContext = createContext<{ itemId: string; nonce: number } | null>(null);

/** Opens a fold when find lands on one of the items it hides. */
export function useFindReveal(contains: (itemId: string) => boolean, open: () => void) {
  const reveal = use(FindRevealContext);
  const target = reveal && contains(reveal.itemId) ? reveal.nonce : null;
  useLayoutEffect(() => {
    if (target !== null) open();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- reopens only when find lands here again
  }, [target]);
}

const HIGHLIGHT = "verre-find";
const ACTIVE_HIGHLIGHT = "verre-find-active";
const TEXT_SELECTOR = "[data-find-text]";
const BLOCK_TAGS = new Set([
  "address", "article", "aside", "blockquote", "br", "dd", "details", "div", "dl", "dt", "figcaption", "figure",
  "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main", "nav", "ol", "p", "pre", "section",
  "summary", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "ul",
]);

/** Lowercases without changing length, so offsets in the folded text address the original. A
 * character whose lowercase is longer (`İ` → `i̇`) folds to its first unit, as the server's
 * `to_lowercase` match would find it. */
function foldCase(text: string) {
  const lowered = text.toLowerCase();
  if (lowered.length === text.length) return lowered;
  let folded = "";
  for (const character of text) {
    const lower = character.toLowerCase();
    folded += lower.length === character.length ? lower : lower.slice(0, character.length);
  }
  return folded;
}

export interface FindRange {
  readonly itemId: string;
  readonly occurrence: number;
  readonly range: Range;
}

/** Ranges of every occurrence of `query` in rendered message text under `root`, in document order. */
export function collectFindRanges(root: ParentNode, query: string): FindRange[] {
  const needle = foldCase(query);
  if (!needle.trim()) return [];
  const found: FindRange[] = [];
  const counts = new Map<string, number>();
  for (const scope of root.querySelectorAll<HTMLElement>(TEXT_SELECTOR)) {
    const itemId = scope.closest<HTMLElement>("[data-item-id]")?.dataset.itemId;
    if (!itemId) continue;
    let text = "";
    let nodes: { node: Text; start: number; end: number }[] = [];
    const flush = () => {
      const folded = foldCase(text);
      let from = 0;
      let first = 0;
      for (let offset = folded.indexOf(needle); offset >= 0; offset = folded.indexOf(needle, from)) {
        from = offset + needle.length;
        while (first < nodes.length && nodes[first]!.end <= offset) first += 1;
        let last = first;
        while (last < nodes.length && nodes[last]!.end < from) last += 1;
        const start = nodes[first];
        const end = nodes[last];
        if (!start || !end) break;
        const range = document.createRange();
        range.setStart(start.node, offset - start.start);
        range.setEnd(end.node, from - end.start);
        const occurrence = counts.get(itemId) ?? 0;
        counts.set(itemId, occurrence + 1);
        found.push({ itemId, occurrence, range });
      }
      text = "";
      nodes = [];
    };
    const visit = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        const value = node.nodeValue ?? "";
        nodes.push({ node: node as Text, start: text.length, end: text.length + value.length });
        text += value;
        return;
      }
      if (!(node instanceof Element) || node.matches("svg, button:not(.chat-file-ref), .katex-mathml, [aria-hidden='true']")) return;
      const block = BLOCK_TAGS.has(node.tagName.toLowerCase());
      if (block) flush();
      for (const child of node.childNodes) visit(child);
      if (block) flush();
    };
    visit(scope);
    flush();
  }
  return found;
}

function highlightsSupported() {
  return typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";
}

/** Paints every rendered match and the active one, repainting as the timeline's text changes. */
export function useFindHighlights(root: HTMLElement | null, query: string, active: FindOccurrence | null) {
  useEffect(() => {
    if (!root || !query.trim() || !highlightsSupported()) return;
    let frame = 0;
    const paint = () => {
      frame = 0;
      const all = new Highlight();
      const current = new Highlight();
      for (const match of collectFindRanges(root, query)) {
        if (active && match.itemId === active.itemId && match.occurrence === active.occurrence) current.add(match.range);
        else all.add(match.range);
      }
      CSS.highlights.set(HIGHLIGHT, all);
      CSS.highlights.set(ACTIVE_HIGHLIGHT, current);
    };
    paint();
    const observer = new MutationObserver(() => {
      if (!frame) frame = requestAnimationFrame(paint);
    });
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
      CSS.highlights.delete(HIGHLIGHT);
      CSS.highlights.delete(ACTIVE_HIGHLIGHT);
    };
  }, [root, query, active]);
}

function occurrencesOf(matches: ThreadFindMatch[]): FindOccurrence[] {
  return matches.flatMap((match) =>
    Array.from({ length: match.count }, (_, occurrence) => ({ itemId: match.itemId, ordinal: match.ordinal, occurrence })),
  );
}

/** Where a new search starts: the first match at or below the reading position, else the last one. */
function startIndex(occurrences: FindOccurrence[], target: string | null, readingOrdinal: number) {
  if (target) {
    const index = occurrences.findIndex((entry) => entry.itemId === target);
    if (index >= 0) return index;
  }
  const below = occurrences.findIndex((entry) => (entry.orderTime ?? entry.ordinal) >= readingOrdinal);
  return below >= 0 ? below : occurrences.length - 1;
}

export function ThreadFindBar({
  threadId,
  ready,
  readingOrdinal,
  onReveal,
  combinedItems,
}: {
  threadId: string;
  /** The timeline has loaded and restored its position; matches can be revealed. */
  ready: boolean;
  readingOrdinal: () => number;
  onReveal: (occurrence: FindOccurrence | null) => void;
  combinedItems?: readonly unknown[];
}) {
  const t = useT();
  const find = useStore((s) => s.find);
  const items = useStore((s) => s.open[threadId]?.items);
  const sourceItems = combinedItems ?? items;
  const combined = combinedItems !== undefined;
  const query = find?.query ?? "";
  const target = find?.target ?? null;
  const inputRef = useRef<HTMLInputElement>(null);
  const [result, setResult] = useState<{ key: string; occurrences: FindOccurrence[]; error?: string } | null>(null);
  const resultKeyRef = useRef<string | null>(null);
  const [active, setActive] = useState(0);
  const requestRef = useRef(0);
  const revealRef = useRef(onReveal);
  revealRef.current = onReveal;
  const readingRef = useRef(readingOrdinal);
  readingRef.current = readingOrdinal;
  const activeRef = useRef<FindOccurrence | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [find?.focus]);

  const key = JSON.stringify([query, target]);
  const [refreshTick, setRefreshTick] = useState(0);
  const refreshTimerRef = useRef(0);

  useEffect(
    () => () => {
      requestRef.current += 1;
      clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = 0;
    },
    [],
  );

  // Streaming changes items many times a second: refresh at most once a second instead of
  // restarting the search on every change.
  useEffect(() => {
    if (resultKeyRef.current === null || refreshTimerRef.current) return;
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = 0;
      setRefreshTick((tick) => tick + 1);
    }, 1000);
  }, [sourceItems]);

  useEffect(() => {
    const request = ++requestRef.current;
    if (!query.trim()) {
      resultKeyRef.current = null;
      setResult(null);
      activeRef.current = null;
      revealRef.current(null);
      return;
    }
    if (!ready) return;
    const refresh = resultKeyRef.current === key;
    const handle = setTimeout(() => {
      const requestMatches = combined
        ? client().request("handoff.find", { threadId, query }).then(({ matches }) =>
            matches.flatMap((match) => occurrencesOf([match]).map((entry) => ({
              ...entry,
              itemId: logicalItemId(match.threadId, entry.itemId),
              threadId: match.threadId,
              orderTime: match.orderTime,
            })),
          ))
        : client().request("threads.find", { threadId, query }).then(({ matches }) => occurrencesOf(matches));
      requestMatches
        .then((occurrences) => {
          if (request !== requestRef.current) return;
          const kept = activeRef.current;
          const keptIndex = kept
            ? occurrences.findIndex((entry) => entry.itemId === kept.itemId && entry.occurrence === kept.occurrence)
            : -1;
          const index = refresh && keptIndex >= 0 ? keptIndex : Math.max(0, startIndex(occurrences, target, readingRef.current()));
          const next = occurrences[index] ?? null;
          resultKeyRef.current = key;
          setResult({ key, occurrences });
          setActive(index);
          if (!refresh || next?.itemId !== kept?.itemId || next?.occurrence !== kept?.occurrence) {
            activeRef.current = next;
            revealRef.current(next);
          }
        })
        .catch((error: unknown) => {
          if (request !== requestRef.current) return;
          resultKeyRef.current = key;
          setResult({ key, occurrences: [], error: error instanceof Error ? error.message : String(error) });
          activeRef.current = null;
          revealRef.current(null);
        });
    }, refresh ? 0 : 120);
    return () => clearTimeout(handle);
  }, [threadId, query, target, key, refreshTick, ready, combined]);

  const occurrences = result?.key === key ? result.occurrences : null;
  const total = occurrences?.length ?? 0;

  const step = (delta: number) => {
    if (!occurrences || total === 0) return;
    const index = (((active + delta) % total) + total) % total;
    setActive(index);
    activeRef.current = occurrences[index]!;
    onReveal(occurrences[index]!);
  };

  const close = () => {
    actions.closeFind();
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(`textarea[data-composer="${CSS.escape(find?.threadId ?? threadId)}"]`)?.focus());
  };

  const label = !query.trim() ? "" : occurrences === null ? "…" : total === 0 ? t("find.noResults") : `${active + 1}/${total}`;
  const enter = isMac ? "↩" : "Enter";
  return (
    <div
      role="search"
      className="pointer-events-auto flex w-[min(22rem,calc(100%-1.5rem))] items-center gap-1 rounded-xl border bg-popover/95 py-1 ps-3 pe-1 text-popover-foreground shadow-lg/10 backdrop-blur-[var(--glass-blur)]"
    >
      <input
        ref={inputRef}
        value={query}
        aria-label={t("find.placeholder")}
        placeholder={t("find.placeholder")}
        onChange={(event) => actions.setFindQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Enter") {
            event.preventDefault();
            step(event.shiftKey ? -1 : 1);
          } else if (event.key === "Escape") {
            event.preventDefault();
            close();
          }
        }}
        className="h-7 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-placeholder"
      />
      <span
        aria-live="polite"
        className={`shrink-0 px-1 text-xs tabular-nums ${total === 0 && occurrences ? "text-destructive-foreground" : "text-muted-foreground"}`}
      >
        {result?.key === key && result.error ? <span className="block max-w-24 truncate" title={result.error}>{result.error}</span> : label}
      </span>
      <Tip label={`${t("find.previous")} (Shift ${enter})`}>
        <Button size="icon-xs" variant="ghost-muted" aria-label={t("find.previous")} disabled={total === 0} onClick={() => step(-1)}>
          <ChevronUpIcon />
        </Button>
      </Tip>
      <Tip label={`${t("find.next")} (${enter})`}>
        <Button size="icon-xs" variant="ghost-muted" aria-label={t("find.next")} disabled={total === 0} onClick={() => step(1)}>
          <ChevronDownIcon />
        </Button>
      </Tip>
      <Tip label={`${t("find.close")} (Esc)`}>
        <Button size="icon-xs" variant="ghost-muted" aria-label={t("find.close")} onClick={close}>
          <XIcon />
        </Button>
      </Tip>
    </div>
  );
}
