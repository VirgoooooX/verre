import { ArrowDownIcon, LayersIcon } from "lucide-react";
import { Fragment, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { ThreadTurn } from "~/api/bindings/ThreadTurn";
import type { ConfigOption, Item, ItemOf, RewindFilesResult } from "~/api/types";
import { type MessageKey, type Translate, useT } from "~/i18n";
import { formatDuration } from "~/lib/format";
import { actions, isCatalogStub, shownOutgoing, timelineThread, useStore, type OpenThread } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import { useNow } from "../hooks";
import { Button } from "../ui/button";
import { Dialog, DialogDescription, DialogPopup, DialogTitle } from "../ui/overlay";
import { OverlayScrollArea } from "~/ext/ui/OverlayScrollArea";
import { Spinner } from "../ui/primitives";
import { NativeImageThreadContext, ThreadCwdContext, UnobservedCallsContext } from "./threadContext";
import { AnswerFooter, AgentMessage, CompactionProgressRow, CompactionRow, NoticeRow, PlanCard, Reasoning, RequestItem, ToolCallRow, TurnEnd, UserMessage } from "./Items";
import { OutgoingMessage } from "./OutgoingMessage";
import { AutomationTimeline } from "~/ext/chat/AutomationCard";
import {
  partitionAntigravitySubagentSteps,
  RelayedChildStepsContext,
  type RelayedChildSteps,
} from "~/ext/chat/subagentSteps";
import { SelectionActions } from "./SelectionActions";
import { historyActionsBusy, historyAgentAvailable, planEditFromMessage, planForkFromItem } from "~/ext/handoff/branchDecision";
import { BranchHandoffDialog, executeImmediateBranchPlan, type BranchDialogPlan } from "~/ext/handoff/BranchHandoffDialog";
import { answerMarkdown } from "./math";
import { diffStats } from "./diffLines";
import {
  MAX_LATEST_PREFILL_PAGES,
  type FollowMode,
  type VisibleAnchor,
  captureVisibleAnchor,
  clearInteractedScroller,
  findRowByItemId,
  hasScrollableHistory,
  isTimelineScrollTarget,
  loadAheadPx,
  markInteractedScroller,
  shouldAutoLoadNewer,
  shouldAutoLoadOlder,
  shouldPrefillLatest,
  timelineScrollKeyDirection,
  visibleRowRange,
} from "./timelineScroll";
import { type FindOccurrence, FindRevealContext, ThreadFindBar, collectFindRanges, useFindHighlights, useFindReveal } from "./threadFind";
import {
  TURN_RAIL_GUTTER,
  TURN_TARGET_OFFSET,
  TurnRail,
  type TurnView,
  stepTarget,
  turnView,
  useThreadTurns,
  useTurnStepper,
} from "./TurnRail";
import { LiveWorkingRow } from "~/ext/answer-stats/AnswerStats";
import { WorkLogRow } from "./WorkLog";
import { subagentItems } from "./subagent";
import { type TurnMeta, turnMeta } from "./turnMeta";

/** The window counts rendered rows, not items: a long run of tool calls folds into one row. */
const INITIAL_ROWS = 60;
const PAGE_ROWS = 40;
const WINDOW_ROWS = INITIAL_ROWS + PAGE_ROWS;
const BOTTOM_SLACK = 48;
const USER_INTENT_MS = 320;
const TOUCH_DRAG_PX = 10;
const MAX_ANCHOR_BACKFILL_PAGES = 3;

interface ScrollMemory {
  following: boolean;
  top: number;
  anchorItemId: string | null;
  anchorOffset: number;
  anchorMatch?: FindOccurrence;
  start: RowStart | null;
}

type RowStart = Pick<Item, "id" | "ordinal">;

type TimelineOrigin = { nativeItemId: string; threadId: string; cwd: string | null; live: boolean };

export interface TimelineSource {
  thread: OpenThread | undefined;
  read: () => OpenThread | undefined;
  loadOlder: (wanted?: () => boolean, keepLatest?: boolean) => ReturnType<typeof actions.loadOlder>;
  loadThrough: (match: FindOccurrence, wanted: () => boolean) => Promise<void>;
  orderTime: (itemId: string) => number | undefined;
  anchorMatch: (itemId: string) => FindOccurrence | undefined;
  origin: (itemId: string) => TimelineOrigin | undefined;
  activeThreadId: string;
  rowHeader: (item: Item, previous?: Item) => ReactNode;
  rowActions: (item: Item) => {
    onFork?: () => void;
    onEdit?: () => void;
    onRewindFiles?: () => void;
    forkLabel?: string;
  };
}

type TimelineOrder = Pick<TimelineSource, "origin" | "activeThreadId">;

/** Where the reader left each thread, so coming back restores their reading position or stays pinned to the bottom. */
const scrollMemory = new Map<string, ScrollMemory>();
/** Preserves active-turn elapsed clock across WorkingRow hide/show within the same turn. */
const activeRunStarts = new Map<string, { turnKey: string; startedAt: number }>();

function resolveWorkingStart(threadId: string, turnKey: string, seedTs: number | null, remote: boolean) {
  const existing = activeRunStarts.get(threadId);
  if (existing && existing.turnKey === turnKey) return existing.startedAt;
  const now = Date.now();
  const startedAt = !remote && seedTs !== null && Math.abs(now - seedTs) < 3_600_000 ? Math.min(now, seedTs) : now;
  activeRunStarts.set(threadId, { turnKey, startedAt });
  return startedAt;
}

export function isPendingRequest(item: Item): item is ItemOf<"request"> {
  return item.type === "request" && item.resolution === null;
}

function isLogRow(item: Item) {
  return (
    item.type === "reasoning" ||
    item.type === "tool_call" ||
    item.type === "notice" ||
    item.type === "compaction" ||
    (item.type === "request" && item.resolution !== null)
  );
}

function isStartupConfigNotice(text: string) {
  return (
    text.includes("unrecognized configuration setting") ||
    text.includes("Under-development features enabled:") ||
    text.includes("suppress_unstable_features_warning")
  );
}

/** Intermediate work that folds into a group; visible agent replies and answered questions stay on the timeline. */
function isFoldable(item: Item) {
  switch (item.type) {
    case "reasoning":
      return true;
    case "tool_call":
      return item.childThreadIds.length === 0 && !subagentItems(item);
    case "notice":
      return item.level === "info" || (item.level === "warning" && isStartupConfigNotice(item.text));
    case "request":
      return item.resolution !== null && item.body.type !== "questions";
    default:
      return false;
  }
}

type Segment = { kind: "item"; item: Item } | { kind: "group"; id: string; items: Item[]; live: boolean };

function isLive(item: Item) {
  if (item.type === "reasoning") return item.streaming;
  if (item.type === "tool_call") return item.status === "in_progress" || item.status === "pending";
  return false;
}

function segment(items: Item[], running: boolean, source?: TimelineOrder): Segment[] {
  const segments: Segment[] = [];
  for (const item of items) {
    const last = segments.at(-1);
    if (!isFoldable(item)) segments.push({ kind: "item", item });
    else if (last?.kind === "group" && source?.origin(last.id)?.threadId === source?.origin(item.id)?.threadId) last.items.push(item);
    else segments.push({ kind: "group", id: item.id, items: [item], live: false });
  }
  if (!running) return segments;
  // The group holding the latest step keeps one shape between steps, so that step stays in view
  // until the next one replaces it. Only a steer in the same turn may follow a live group.
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const current = segments[index]!;
    if (source && source.origin(first(current).id)?.threadId !== source.activeThreadId) continue;
    if (current.kind === "group") {
      const turnId = current.items.at(-1)!.turnId;
      current.live = segments
        .slice(index + 1)
        .every((entry) => entry.kind === "item" && entry.item.type === "user_message" && !!turnId && entry.item.turnId === turnId);
      break;
    }
    if (current.item.type !== "user_message") break;
  }
  return segments;
}

function isUnsettled(item: Item) {
  return (
    ((item.type === "agent_message" || item.type === "reasoning") && item.streaming) ||
    (item.type === "tool_call" && (item.status === "in_progress" || item.status === "pending")) ||
    isPendingRequest(item)
  );
}

/**
 * Answer text per turn. A real `turn_end` owns its answer; a turn that the native history
 * closed without one gets a copy-only footer on its last settled answer.
 */
function answersByTurn(items: Item[], running: boolean) {
  const ends = new Map<string, string>();
  const fallbacks = new Map<string, string>();
  const seenTurnIds = new Set<string>();
  let texts: string[] = [];
  let lastAnswer: string | null = null;
  let unsettled = false;
  const close = (final: boolean) => {
    if (lastAnswer && texts.length && !unsettled && !(final && running)) fallbacks.set(lastAnswer, texts.join("\n\n"));
    texts = [];
    lastAnswer = null;
    unsettled = false;
  };
  for (const item of items) {
    if (item.type === "user_message") {
      const opensTurn = !item.turnId || !seenTurnIds.has(item.turnId);
      if (item.turnId) seenTurnIds.add(item.turnId);
      if (opensTurn) close(false);
    } else if (item.type === "turn_end") {
      ends.set(item.id, texts.join("\n\n"));
      texts = [];
      lastAnswer = null;
      unsettled = false;
    } else {
      if (isUnsettled(item)) unsettled = true;
      if (item.type === "agent_message" && !item.streaming && item.text.trim()) {
        texts.push(answerMarkdown(item.text));
        lastAnswer = item.id;
      }
    }
  }
  close(true);
  return { ends, fallbacks };
}

function first(segment: Segment) {
  return segment.kind === "item" ? segment.item : segment.items[0]!;
}

function last(segment: Segment) {
  return segment.kind === "item" ? segment.item : segment.items.at(-1)!;
}

function spacing(previous: Segment | undefined, current: Segment) {
  if (!previous) return "";
  const before = last(previous);
  const item = first(current);
  if (item.type === "turn_end") return "mt-1.5";
  if (before.type === "turn_end") return "mt-6";
  if (item.type === "user_message") return "mt-6";
  const prevLog = previous.kind === "group" || isLogRow(before);
  const currLog = current.kind === "group" || isLogRow(item);
  if (prevLog && currLog) return "";
  if (currLog || prevLog) return "mt-2";
  return "mt-4";
}

interface RowModel {
  segments: Segment[];
  answers: ReturnType<typeof answersByTurn>;
  lastTurnEndId: string | null;
  lastAnswerFooterId: string | null;
  unobservedByThread?: Map<string, number>;
  stepsByChild: RelayedChildSteps;
  ownerByStepId: Map<string, string>;
}

/** Folds every loaded item into rows once, so a row never depends on where the window starts. */
function buildRows(items: Item[], running: boolean, dockRequests: boolean, source?: TimelineOrder): RowModel {
  const visibleItems = items.filter(
    (item) =>
      (item.type !== "agent_message" || item.streaming || item.text.trim() !== "") &&
      (item.type !== "reasoning" || item.streaming || item.text.trim() !== "") &&
      !(dockRequests && isPendingRequest(item) && (!source || source.origin(item.id)?.threadId === source.activeThreadId)),
  );
  const { timelineItems, stepsByChild, ownerByStepId } = partitionAntigravitySubagentSteps(visibleItems);
  const answers: ReturnType<typeof answersByTurn> = source
    ? { ends: new Map(), fallbacks: new Map() }
    : answersByTurn(items, running);
  const unobservedByThread = source ? new Map<string, number>() : undefined;
  if (source) {
    const byThread = new Map<string, Item[]>();
    for (const item of items) {
      const threadId = source.origin(item.id)?.threadId;
      if (!threadId) continue;
      const threadItems = byThread.get(threadId);
      if (threadItems) threadItems.push(item);
      else byThread.set(threadId, [item]);
    }
    for (const [threadId, threadItems] of byThread) {
      const threadRunning = running && threadId === source.activeThreadId;
      const threadAnswers = answersByTurn(threadItems, threadRunning);
      for (const [id, answer] of threadAnswers.ends) answers.ends.set(id, answer);
      for (const [id, answer] of threadAnswers.fallbacks) answers.fallbacks.set(id, answer);
      if (threadId !== source.activeThreadId) {
        const live = source.origin(threadItems[0]!.id)?.live;
        unobservedByThread?.set(threadId, live ? -1 : threadItems.findLast((item) => item.type === "turn_end")?.ordinal ?? -1);
      }
    }
  }
  const segments = segment(timelineItems, running, source);
  let lastTurnEndId: string | null = null;
  let lastAnswerFooterId: string | null = null;
  let sawTrailingUser = false;
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const entry = segments[index]!;
    if (entry.kind !== "item") continue;
    if (!lastTurnEndId && entry.item.type === "turn_end") {
      lastTurnEndId = entry.item.id;
    }
    if (!lastAnswerFooterId && !sawTrailingUser) {
      if (entry.item.type === "user_message") {
        sawTrailingUser = true;
      } else if (
        entry.item.type === "turn_end" ||
        (entry.item.type === "agent_message" && answers.fallbacks.has(entry.item.id))
      ) {
        lastAnswerFooterId = entry.item.id;
      }
    }
    if (lastTurnEndId && (lastAnswerFooterId || sawTrailingUser)) break;
  }
  return { segments, answers, lastTurnEndId, lastAnswerFooterId, unobservedByThread, stepsByChild, ownerByStepId };
}

function rowContaining(segments: Segment[], itemId: string, ownerByStepId?: Map<string, string>) {
  const target = ownerByStepId?.get(itemId) ?? itemId;
  return segments.findIndex((entry) =>
    entry.kind === "item" ? entry.item.id === target : entry.items.some((item) => item.id === target),
  );
}

function startRowIndex(segments: Segment[], start: RowStart) {
  const match = rowContaining(segments, start.id);
  return match >= 0 ? match : segments.findIndex((entry) => last(entry).ordinal >= start.ordinal);
}

function rowStart(item: Item): RowStart {
  return { id: item.id, ordinal: item.ordinal };
}

function isRunningStatus(status: string | undefined) {
  return status === "running" || status === "awaiting_input";
}

function ItemView({
  item,
  threadId,
  answerText,
  nativeItemId,
  turn,
  options,
  isLastTurn,
  onFork,
  forkLabel,
  onEdit,
  onRewindFiles,
}: {
  item: Item;
  threadId: string;
  answerText?: string;
  nativeItemId?: string;
  turn?: TurnMeta;
  options?: ConfigOption[];
  isLastTurn?: boolean;
  onFork?: () => void;
  forkLabel?: string;
  onEdit?: () => void;
  onRewindFiles?: () => void;
}) {
  switch (item.type) {
    case "user_message":
      return <UserMessage item={item} onEdit={onEdit} onRewindFiles={onRewindFiles} />;
    case "agent_message":
      return <AgentMessage item={item} />;
    case "reasoning":
      return <Reasoning item={item} />;
    case "tool_call":
      return <ToolCallRow item={item} threadId={threadId} nativeItemId={nativeItemId} />;
    case "plan":
      return <PlanCard item={item} />;
    case "request":
      return <RequestItem item={item} threadId={threadId} nativeItemId={nativeItemId} />;
    case "notice":
      return <NoticeRow item={item} />;
    case "compaction":
      return <CompactionRow item={item} />;
    case "turn_end":
      return <TurnEnd item={item} threadId={threadId} turn={turn} options={options} answerText={answerText} isLast={isLastTurn} onFork={onFork} forkLabel={forkLabel} />;
  }
}

function plural(t: Translate, n: number, one: MessageKey, many: MessageKey) {
  return n === 1 ? t(one) : t(many, { n });
}

function normalizeToolPath(path: string) {
  return path.trim().replace(/\\/g, "/").replace(/^\/([a-zA-Z]:\/)/, "$1").toLowerCase();
}

function distinctFileCount(tools: ItemOf<"tool_call">[]) {
  const paths = new Set<string>();
  let unlocated = 0;
  for (const tool of tools) {
    let found = false;
    for (const part of tool.content) {
      if (part.type === "diff" && part.path.trim()) {
        paths.add(normalizeToolPath(part.path));
        found = true;
      }
    }
    for (const loc of tool.locations) {
      if (loc.path.trim()) {
        paths.add(normalizeToolPath(loc.path));
        found = true;
      }
    }
    if (!found) unlocated += 1;
  }
  return paths.size + unlocated;
}

function workSummary(items: Item[], t: Translate): ReactNode[] {
  const tools = items.filter((item): item is ItemOf<"tool_call"> => item.type === "tool_call");
  const count = (kinds: string[]) => tools.filter((tool) => kinds.includes(tool.kind)).length;
  const read = distinctFileCount(tools.filter((tool) => tool.kind === "read")) + count(["search"]);
  const edits = tools.filter((tool) => ["edit", "delete", "move"].includes(tool.kind));
  const editedFiles = distinctFileCount(edits);
  const commands = count(["execute"]);
  const web = count(["fetch", "mcp"]);
  let additions = 0;
  let deletions = 0;
  for (const tool of edits) {
    const stats = diffStats(tool.content);
    additions += stats.additions;
    deletions += stats.deletions;
  }
  const parts: ReactNode[] = [plural(t, items.length, "group.workedOne", "group.worked")];
  const failure = failureSummary(items, t);
  if (failure) parts.push(failure);
  if (read) parts.push(plural(t, read, "group.readOne", "group.read"));
  if (editedFiles)
    parts.push(
      <span key="edits">
        {plural(t, editedFiles, "group.editedOne", "group.edited")}
        {additions + deletions > 0 ? (
          <span className="ms-1 font-mono text-xs tabular-nums">
            (<span className="text-diff-addition-foreground">+{additions}</span>{" "}
            <span className="text-diff-deletion-foreground">−{deletions}</span>)
          </span>
        ) : null}
      </span>,
    );
  if (commands) parts.push(plural(t, commands, "group.ranOne", "group.ran"));
  if (web) parts.push(plural(t, web, "group.webOne", "group.web"));
  return parts;
}

function failedCount(items: Item[]) {
  return items.filter((item) => item.type === "tool_call" && item.status === "failed").length;
}

/** The icon keeps a failure visible even where a narrow row truncates the count. */
function failureSummary(items: Item[], t: Translate): ReactNode {
  const failed = failedCount(items);
  if (!failed) return null;
  return (
    <span key="failed" className="text-[#c80000]/40 dark:text-red-400/38">
      {plural(t, failed, "group.failedOne", "group.failed")}
    </span>
  );
}

function GroupItems({ items, threadId, origin }: { items: Item[]; threadId: string; origin?: TimelineSource["origin"] }) {
  return (
    <div className="ms-3 mt-0.5 mb-1 border-l border-border/70 ps-2">
      {items.map((item) => (
        <div
          key={item.id}
          data-item-id={item.id}
          className={item.type === "agent_message" ? "py-1 [&_.chat-markdown]:text-xs [&_.chat-markdown]:text-muted-foreground" : undefined}
        >
          <ItemView item={item} threadId={threadId} nativeItemId={origin?.(item.id)?.nativeItemId} />
        </div>
      ))}
    </div>
  );
}

function ActivitySpace({ rows, active = true, children, className, group, reply }: {
  rows: number;
  active?: boolean;
  children: ReactNode;
  className?: string;
  group?: "live" | "done";
  reply?: ItemOf<"agent_message">;
}) {
  const space = useRef<HTMLDivElement>(null);
  const [peak, setPeak] = useState(2);
  const reserve = active || (!!reply && peak > 2);
  const reserved = reserve ? Math.max(peak, rows) : 2;
  useLayoutEffect(() => {
    const element = space.current;
    if (element) {
      const next = reserve && reply ? element.closest("[data-row-id]")?.nextElementSibling : null;
      const replyHeight = next instanceof HTMLElement ? next.offsetHeight : 0;
      element.style.minHeight = reserve ? `max(0px, calc(${reserved * 1.75}rem - ${replyHeight}px))` : "";
    }
    if (reserved !== peak) setPeak(reserved);
  }, [reserve, reserved, peak, reply]);
  return (
    <div ref={space} data-work-group={group} className={className}>
      {children}
    </div>
  );
}

function WorkGroup({ items, live, threadId, origin, activeTail = false, waiting, reply }: {
  items: Item[];
  live: boolean;
  threadId: string;
  origin?: TimelineSource["origin"];
  activeTail?: boolean;
  waiting?: ReactNode;
  reply?: ItemOf<"agent_message">;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const runningItems = live ? items.filter(isLive) : [];
  const done = live ? items.filter((item) => !isLive(item)) : items;
  const standalone = items.length === 1 && items[0]!.type !== "agent_message" && failedCount(items) === 0;
  useFindReveal(
    (itemId) => !standalone && done.some((item) => item.id === itemId),
    () => setOpen(true),
  );

  const visibleRows = standalone ? 1 : runningItems.length + Number(done.length > 0);
  return (
    <ActivitySpace active={activeTail} rows={visibleRows + Number(!!waiting)} group={standalone ? undefined : live ? "live" : "done"} reply={reply}>
      {standalone ? (
        <div data-item-id={items[0]!.id}>
          <ItemView item={items[0]!} threadId={threadId} nativeItemId={origin?.(items[0]!.id)?.nativeItemId} />
        </div>
      ) : (
        <>
          {done.length > 0 ? (
            <WorkLogRow
              icon={<LayersIcon className="size-4" />}
              expanded={open}
              onToggle={() => setOpen(!open)}
              label={<WorkSummaryLabel parts={
                live
                  ? [plural(t, done.length, "group.completedOne", "group.completed"), failureSummary(done, t)]
                  : workSummary(done, t)
              } />}
            >
              {open ? <GroupItems items={done} threadId={threadId} origin={origin} /> : null}
            </WorkLogRow>
          ) : null}
          {runningItems.map((current) => (
            <div key={current.id} data-item-id={current.id}>
              <ItemView item={current} threadId={threadId} nativeItemId={origin?.(current.id)?.nativeItemId} />
            </div>
          ))}
        </>
      )}
      {waiting}
    </ActivitySpace>
  );
}

function WorkSummaryLabel({ parts }: { parts: ReactNode[] }) {
  return parts.filter((part) => part !== null).map((part, index) => (
    <Fragment key={index}>
      {index > 0 ? <span className="text-muted-foreground/60"> · </span> : null}
      {part}
    </Fragment>
  ));
}

function WorkingRow({ threadId, turnKey, seedTs }: { threadId: string; turnKey: string; seedTs: number | null }) {
  const remote = useStore((s) => !!s.app?.remoteClient);
  const now = useNow(1000);
  const [startedAt] = useState(() => resolveWorkingStart(threadId, turnKey, seedTs, remote));
  const elapsed = formatDuration(Math.max(0, now - startedAt));
  return <LiveWorkingRow threadId={threadId} duration={elapsed} />;
}

function workingTurn(items: Item[]) {
  const lastEndIdx = items.findLastIndex((item) => item.type === "turn_end");
  const lastEnd = items[lastEndIdx];
  const tail = items.slice(lastEndIdx + 1);
  const latestUser = tail.findLast((item) => item.type === "user_message");
  const opener = latestUser?.turnId
    ? tail.find((item) => item.type === "user_message" && item.turnId === latestUser.turnId)
    : latestUser;
  return {
    turnKey: opener?.id ?? lastEnd?.id ?? "init",
    seedTs: opener?.ts ?? null,
    startOrdinal: opener?.ordinal ?? (lastEnd?.ordinal ?? -1) + 1,
    turnHasActivity: !!latestUser || tail.some((item) => item.type === "agent_message" || item.type === "reasoning" || item.type === "tool_call"),
  };
}

function TimelineRows({ rows, model, items, threadId, source }: {
  rows: Segment[];
  model: RowModel;
  items: Item[];
  threadId: string;
  source?: TimelineSource;
}) {
  const t = useT();
  const workingThreadId = source?.activeThreadId ?? threadId;
  const cwd = useStore((s) => s.open[workingThreadId]?.summary.cwd ?? null);
  const threadStatus = useStore((s) => s.open[workingThreadId]?.summary.status);
  const compacting = useStore((s) => s.open[workingThreadId]?.compacting ?? false);
  const running = threadStatus === "running" || threadStatus === "awaiting_input";
  const working = threadStatus === "running";
  const summary = useStore((s) => s.threads[threadId] ?? s.open[threadId]?.summary);
  const agent = useStore((s) => s.agents.find((entry) => entry.id === summary?.agentId));
  const enabled = useStore((s) => summary ? s.settings?.agents[summary.agentId]?.enabled : undefined);
  const busy = useStore((s) => !summary || historyActionsBusy(summary, s.open[threadId]));
  const agentAvailable = historyAgentAvailable(agent, enabled);
  const nativeCapabilities = !busy && summary?.resumable && agentAvailable ? agent?.capabilities : undefined;
  const canRewind = !!nativeCapabilities?.historyEdit.rewindFiles;
  const canPreviewRewind = !!nativeCapabilities?.historyEdit.previewRewindFiles;
  const [historyEdit, setHistoryEdit] = useState<HistoryEditTarget | null>(null);
  const [confirmBranch, setConfirmBranch] = useState<BranchDialogPlan | null>(null);
  const loaded = useStore((s) => s.open[threadId]?.items) ?? items;
  const hasMore = useStore((s) => !!timelineThread(s.open[threadId])?.hasMore);
  const observed = useStore((s) => !!(s.threads[workingThreadId] ?? s.open[workingThreadId]?.summary)?.live) || running;
  const workingItems = useMemo(() => source
    ? items.filter((item) => source.origin(item.id)?.threadId === workingThreadId)
    : loaded, [source, items, loaded, workingThreadId]);
  const { answers, lastTurnEndId, lastAnswerFooterId } = model;
  const nativeOptions = useStore((s) => s.open);
  const turns = useMemo(() => {
    if (!source) return turnMeta(items);
    const byMember = new Map<string, Item[]>();
    for (const item of items) {
      const member = source.origin(item.id)?.threadId;
      if (!member) continue;
      const memberItems = byMember.get(member) ?? [];
      memberItems.push(item); byMember.set(member, memberItems);
    }
    return new Map([...byMember.values()].flatMap((memberItems) => [...turnMeta(memberItems)]));
  }, [items, source]);
  const segments = rows;

  const forkFromItem = (item: Item, isLastTurn: boolean): { onFork?: () => void; forkLabel?: string } => {
    if (busy || !summary) return {};
    if (item.type !== "turn_end" && !(item.type === "agent_message" && !item.streaming)) return {};
    const plan = planForkFromItem({
      thread: summary,
      agentKind: agent?.kind,
      nativeItems: items,
      capabilities: nativeCapabilities?.fork,
      item,
      isLastTurn,
    });
    return {
      onFork: () => {
        if (plan.kind === "confirm_handoff") {
          setConfirmBranch(plan);
          return;
        }
        void executeImmediateBranchPlan(plan, t("history.imagesNotRestored"));
      },
      forkLabel: plan.kind === "native_fork" && !plan.turnId ? t("thread.fork") : t("item.forkFromHere"),
    };
  };

  const editFromMessage = (item: ItemOf<"user_message">) => {
    if (busy || !summary) return;
    const plan = planEditFromMessage({
      thread: summary,
      nativeItems: items,
      hasMore,
      capabilities: nativeCapabilities?.fork,
      canStartFresh: agentAvailable,
      item,
    });
    setConfirmBranch(plan);
  };

  const unobservedBefore = useMemo(
    () => (observed ? -1 : (workingItems.findLast((item) => item.type === "turn_end")?.ordinal ?? -1)),
    [observed, workingItems],
  );

  const { turnKey, seedTs, startOrdinal, turnHasActivity } = useMemo(() => workingTurn(workingItems), [workingItems]);

  const historyMode = useStore((s) => !source && !!s.open[threadId]?.history);
  const atTail = !historyMode && rows.at(-1) === model.segments.at(-1);
  const waiting = atTail && working && turnHasActivity && !compacting
    ? <WorkingRow key={`${workingThreadId}:${turnKey}`} threadId={workingThreadId} turnKey={turnKey} seedTs={seedTs} />
    : null;
  const lastRow = segments.at(-1);
  const activityTail = atTail && running && !compacting && lastRow && last(lastRow).ordinal >= startOrdinal
    && (!source || source.origin(first(lastRow).id)?.threadId === workingThreadId)
    && (lastRow.kind === "group" || lastRow.item.type === "tool_call") ? lastRow : undefined;

  return (
    <ThreadCwdContext value={cwd}>
      <RelayedChildStepsContext value={model.stepsByChild}>
      <UnobservedCallsContext value={unobservedBefore}>
        {segments.map((current, index) => {
          const previous = segments[index - 1];
          const origin = source?.origin(first(current).id);
          const rowThreadId = origin?.threadId ?? threadId;
          const imageThread = source ? origin?.threadId ?? null : threadId;
          const header = source?.rowHeader(first(current), previous ? last(previous) : undefined);
          const before = model.unobservedByThread?.get(rowThreadId) ?? unobservedBefore;
          if (current.kind !== "item") {
            const next = segments[index + 1];
            const followedByFinalReply = index === segments.length - 2
              || (index === segments.length - 3 && last(segments.at(-1)!).type === "turn_end");
            const reply = followedByFinalReply && next?.kind === "item" && next.item.type === "agent_message"
              && (!source || source.origin(next.item.id)?.threadId === rowThreadId)
              ? next.item : undefined;
            return (
              <div
                key={`group:${current.id}`}
                data-row-id={`group:${current.id}`}
                data-group-items={current.items.map((entry) => entry.id).join("\n")}
                  className={spacing(previous, current)}
              >
                  {header}
                  <NativeImageThreadContext value={imageThread}><ThreadCwdContext value={source ? origin?.cwd ?? null : cwd}>
                    <UnobservedCallsContext value={before}>
                      <WorkGroup
                        items={current.items}
                        live={current.live}
                        threadId={rowThreadId}
                        origin={source?.origin}
                        activeTail={current === activityTail}
                        waiting={current === activityTail ? waiting : null}
                        reply={reply}
                      />
                    </UnobservedCallsContext>
                  </ThreadCwdContext></NativeImageThreadContext>
              </div>
            );
          }
          const isLastTurn = current.item.type === "turn_end" && current.item.id === lastTurnEndId;
          const isLastForkTarget = current.item.id === lastAnswerFooterId;
          const item = current.item;
          const isUser = item.type === "user_message";
          const rowActions = source ? source.rowActions(item) : {
            ...forkFromItem(item, isLastForkTarget),
            onEdit: isUser && !busy ? () => editFromMessage(item) : undefined,
            onRewindFiles: isUser && canRewind ? () => setHistoryEdit({ kind: "rewind", userMessageId: item.id }) : undefined,
          };
          const view = (
            <ItemView
              item={item}
              threadId={rowThreadId}
              nativeItemId={origin?.nativeItemId}
              turn={turns.get(item.id)}
              options={nativeOptions[rowThreadId]?.options}
              answerText={item.type === "turn_end" ? answers.ends.get(item.id) : undefined}
              isLastTurn={isLastTurn}
              onFork={item.type === "turn_end" ? rowActions.onFork : undefined}
              forkLabel={item.type === "turn_end" ? rowActions.forkLabel : undefined}
              onEdit={rowActions.onEdit}
              onRewindFiles={rowActions.onRewindFiles}
            />
          );
          return (
            <div key={item.id} data-item-id={item.id} data-row-id={item.id} className={spacing(previous, current)}>
              {header}
              <NativeImageThreadContext value={imageThread}><ThreadCwdContext value={source ? origin?.cwd ?? null : cwd}>
                <UnobservedCallsContext value={before}>
                  {current === activityTail ? <ActivitySpace rows={2}>{view}{waiting}</ActivitySpace> : view}
                </UnobservedCallsContext>
              </ThreadCwdContext></NativeImageThreadContext>
              {item.type === "agent_message" && answers.fallbacks.has(item.id) ? (
                <div className="mt-1.5">
                  <AnswerFooter answerText={answers.fallbacks.get(item.id)!} onFork={rowActions.onFork} forkLabel={rowActions.forkLabel} />
                </div>
              ) : null}
            </div>
          );
        })}
      </UnobservedCallsContext>
      </RelayedChildStepsContext>
      {waiting && !activityTail ? <ActivitySpace rows={1} className="mt-2">{waiting}</ActivitySpace> : null}
      {historyEdit?.kind === "rewind" ? (
        <RewindFilesDialog
          threadId={threadId}
          userMessageId={historyEdit.userMessageId}
          canPreview={canPreviewRewind}
          onClose={() => setHistoryEdit(null)}
        />
      ) : null}
      {confirmBranch ? (
        <BranchHandoffDialog plan={confirmBranch} onClose={() => setConfirmBranch(null)} />
      ) : null}
    </ThreadCwdContext>
  );
}

type HistoryEditTarget = { kind: "rewind"; userMessageId: string };

type RewindState =
  | { phase: "loading" }
  | { phase: "ready"; result: RewindFilesResult | null }
  | { phase: "error"; message: string }
  | { phase: "skipped"; count: number };

export function RewindFilesDialog({
  threadId,
  userMessageId,
  canPreview,
  cwd,
  onClose,
}: {
  threadId: string;
  userMessageId: string;
  canPreview: boolean;
  cwd?: string | null;
  onClose: () => void;
}) {
  const t = useT();
  const [state, setState] = useState<RewindState>(canPreview ? { phase: "loading" } : { phase: "ready", result: null });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!canPreview) return;
    let cancelled = false;
    actions
      .rewindFiles(threadId, userMessageId, true)
      .then((result) => !cancelled && setState({ phase: "ready", result }))
      .catch((error: unknown) => !cancelled && setState({ phase: "error", message: errorMessage(error) }));
    return () => {
      cancelled = true;
    };
  }, [threadId, userMessageId, canPreview]);

  const confirm = () => {
    setBusy(true);
    actions
      .rewindFiles(threadId, userMessageId, false)
      .then((result) => {
        if (!result.canRewind) setState({ phase: "ready", result });
        else if (result.skippedLinks > 0) setState({ phase: "skipped", count: result.skippedLinks });
        else {
          toast.success(t("history.rewound"));
          onClose();
        }
      })
      .catch((error: unknown) => setState({ phase: "error", message: errorMessage(error) }))
      .finally(() => setBusy(false));
  };

  const preview = state.phase === "ready" ? state.result : null;
  const failure =
    state.phase === "error" ? state.message : preview && !preview.canRewind ? (preview.error ?? t("history.rewindUnavailable")) : null;
  const ready = state.phase === "ready" && !failure;

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogPopup className="max-w-md" showClose={!busy}>
        <div className="flex min-h-0 flex-col gap-4 p-5">
          <div className="flex flex-col gap-1.5 pe-8">
            <DialogTitle>{t(state.phase === "skipped" ? "history.rewound" : "history.rewindTitle")}</DialogTitle>
            {ready ? <DialogDescription>{t("history.rewindBody")}</DialogDescription> : null}
            {cwd ? <p className="break-all font-mono text-xs text-muted-foreground">{cwd}</p> : null}
          </div>
          {state.phase === "skipped" ? (
            <p className="rounded-lg border border-warning/32 bg-warning-surface px-3 py-2 text-sm text-warning-foreground">
              {t("history.rewoundSkipped", { n: state.count })}
            </p>
          ) : state.phase === "loading" ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner className="size-3.5" />
              {t("history.checking")}
            </div>
          ) : failure ? (
            <p className="rounded-lg border border-destructive/24 bg-destructive/4 px-3 py-2 text-sm text-destructive-foreground">{failure}</p>
          ) : preview ? (
            <RewindPreview result={preview} />
          ) : null}
          <div className="flex justify-end gap-2">
            {ready ? (
              <>
                <Button variant="ghost" disabled={busy} onClick={onClose}>
                  {t("common.cancel")}
                </Button>
                <Button disabled={busy} onClick={confirm}>
                  {busy ? <Spinner className="size-3.5" /> : null}
                  {t("history.rewindConfirm")}
                </Button>
              </>
            ) : (
              <Button variant="ghost" onClick={onClose}>
                {t("common.close")}
              </Button>
            )}
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  );
}

function RewindPreview({ result }: { result: RewindFilesResult }) {
  const t = useT();
  const files = result.filesChanged;
  return (
    <div className="flex min-h-0 flex-col gap-2">
      {files.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("history.rewindNoFiles")}</p>
      ) : (
        <>
          <div className="flex items-baseline justify-between gap-2 text-xs text-muted-foreground">
            <span>{t("history.rewindFileList", { n: files.length })}</span>
            {result.insertions || result.deletions ? (
              <span className="font-mono tabular-nums">
                <span className="text-diff-addition-foreground">+{result.insertions ?? 0}</span>{" "}
                <span className="text-diff-deletion-foreground">−{result.deletions ?? 0}</span>
              </span>
            ) : null}
          </div>
          <ul className="max-h-48 overflow-y-auto rounded-lg border bg-muted/40 px-3 py-2 font-mono text-xs">
            {files.map((file) => (
              <li key={file} className="truncate py-0.5" title={file}>
                {file}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/** A thread's items. The timeline owns the scroller: it windows long threads, loads older
 * pages on demand and stays pinned to the bottom while streaming unless the user scrolled up. */
export function Timeline({
  threadId,
  footer,
  dockRequests = false,
  isPrimary = false,
  findScopeId = threadId,
  source,
}: {
  threadId: string;
  footer?: React.ReactNode;
  dockRequests?: boolean;
  isPrimary?: boolean;
  findScopeId?: string;
  source?: TimelineSource;
}) {
  return <ScrollingTimeline key={source ? `combined:${threadId}` : threadId} threadId={threadId} footer={footer} dockRequests={dockRequests} isPrimary={isPrimary} findScopeId={findScopeId} source={source} />;
}

function ScrollingTimeline({
  threadId,
  footer,
  dockRequests,
  isPrimary,
  findScopeId,
  source,
}: {
  threadId: string;
  footer?: React.ReactNode;
  dockRequests: boolean;
  isPrimary: boolean;
  findScopeId: string;
  source?: TimelineSource;
}) {
  const t = useT();
  const live = useStore((s) => s.open[threadId]);
  const nativeThread = useMemo(() => timelineThread(live), [live]);
  const thread = source ? source.thread : nativeThread;
  const readNative = useCallback(() => timelineThread(useStore.getState().open[threadId]), [threadId]);
  const loadOlderNative = useCallback((wanted?: () => boolean, keepLatest?: boolean) => actions.loadOlder(threadId, wanted, keepLatest), [threadId]);
  const loadThroughNative = useCallback((match: FindOccurrence, wanted: () => boolean) => actions.loadThrough(threadId, match.ordinal, wanted), [threadId]);
  const readThread = source?.read ?? readNative;
  const loadOlder = source?.loadOlder ?? loadOlderNative;
  const loadThrough = source?.loadThrough ?? loadThroughNative;
  const anchorMatch = source?.anchorMatch;
  const origin = source?.origin;
  const activeThreadId = source?.activeThreadId;
  const order = useMemo(() => origin && activeThreadId ? { origin, activeThreadId } : undefined, [origin, activeThreadId]);
  const memoryKey = source ? `combined:${threadId}` : threadId;
  const items = useMemo(() => thread?.items ?? [], [thread?.items]);
  const outgoing = useStore((s) => (isPrimary ? shownOutgoing(s, threadId) : null));
  const agentName = useStore((s) => {
    const agentId = (s.threads[threadId] ?? s.open[threadId]?.summary)?.agentId;
    return s.agents.find((agent) => agent.id === agentId)?.name ?? agentId ?? "";
  });
  const scrollerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [memory] = useState(() => scrollMemory.get(memoryKey));
  const initialFollowing = memory ? memory.following : true;
  const followRef = useRef<FollowMode>(initialFollowing ? "following" : "released");
  const atBottomRef = useRef(initialFollowing);
  const restoredRef = useRef(false);
  const windowAnchorRef = useRef<VisibleAnchor | null>(null);
  const loadingOlderRef = useRef(false);
  const stalledRef = useRef(false);
  const newerStalledRef = useRef(false);
  const backfillPagesRef = useRef(0);
  const latestPrefillPagesRef = useRef(0);
  const backfillingRef = useRef(false);
  const mountedRef = useRef(true);
  const pointerScrollRef = useRef(false);
  const draggedDownRef = useRef(false);
  const draggingInsideRef = useRef(false);
  const middleAutoscrollRef = useRef(false);
  const userUpUntilRef = useRef(0);
  const userDownUntilRef = useRef(0);
  const upwardAccumRef = useRef(0);
  const downwardAccumRef = useRef(0);
  const lastScrollRef = useRef({ top: 0, height: 0, maxTop: 0 });
  const lastAnchorRef = useRef<VisibleAnchor | null>(
    memory?.anchorItemId ? { itemId: memory.anchorItemId, offset: memory.anchorOffset } : null,
  );
  const [atBottom, setAtBottom] = useState(initialFollowing);
  const [startRow, setStartRow] = useState<RowStart | null>(initialFollowing ? null : (memory?.start ?? null));
  const [restoreTick, setRestoreTick] = useState(0);
  const startRowRef = useRef(startRow);
  startRowRef.current = startRow;

  const running = !thread?.history && isRunningStatus(thread?.summary.status);
  const model = useMemo(() => buildRows(items, running, dockRequests, order), [items, running, dockRequests, order]);
  const segments = model.segments;
  const segmentsRef = useRef(segments);
  segmentsRef.current = segments;
  const anchoredRow = startRow === null ? -1 : startRowIndex(segments, startRow);
  const tailStart = Math.max(0, segments.length - INITIAL_ROWS);
  const firstRow =
    anchoredRow < 0
      ? tailStart
      : followRef.current === "following" && anchoredRow + WINDOW_ROWS < segments.length
        ? Math.max(0, segments.length - WINDOW_ROWS)
        : anchoredRow;
  const firstRowRef = useRef(firstRow);
  firstRowRef.current = firstRow;
  const effectiveStart = segments[firstRow] ? first(segments[firstRow]).ordinal : (items[0]?.ordinal ?? 0);
  const effectiveStartRef = useRef<RowStart | null>(null);
  const startItem = segments[firstRow] ? first(segments[firstRow]) : items[0];
  effectiveStartRef.current = startItem ? rowStart(startItem) : null;
  const rows = useMemo(() => segments.slice(firstRow, firstRow + WINDOW_ROWS), [segments, firstRow]);
  const pageEnd = firstRow + rows.length >= segments.length;
  const hasNewer = !pageEnd || (!source && !!thread?.history);
  const hasNewerRef = useRef(hasNewer);
  hasNewerRef.current = hasNewer;
  const canLoadMore = firstRow > 0 || !!thread?.hasMore;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const syncAtBottom = useCallback((next: boolean) => {
    if (atBottomRef.current === next) return;
    atBottomRef.current = next;
    setAtBottom(next);
  }, []);

  /** Moves the window and puts `anchor` back where it was. Rendering at once matters: a reader who
   * keeps scrolling while a later render is pending would be pulled back to the older position. */
  const moveWindow = useCallback((start: RowStart, anchor: VisibleAnchor | null) => {
    windowAnchorRef.current = anchor;
    flushSync(() => setStartRow(start));
  }, []);

  const persistMemory = useCallback(
    (scroller: HTMLDivElement | null, following: boolean) => {
      if (!restoredRef.current) return;
      const top = scroller ? scroller.scrollTop : lastScrollRef.current.top;
      const anchor = following ? null : (scroller ? captureVisibleAnchor(scroller) : lastAnchorRef.current);
      if (anchor) lastAnchorRef.current = anchor;
      else if (following) lastAnchorRef.current = null;
      scrollMemory.set(memoryKey, {
        following,
        top,
        anchorItemId: anchor?.itemId ?? null,
        anchorOffset: anchor?.offset ?? 0,
        anchorMatch: anchor ? anchorMatch?.(anchor.itemId) : undefined,
        start: following ? null : startRowRef.current,
      });
    },
    [memoryKey, anchorMatch],
  );

  const writeScrollTop = useCallback((scroller: HTMLDivElement, target: number) => {
    const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const clamped = Math.max(0, Math.min(target, maxTop));
    if (Math.abs(scroller.scrollTop - clamped) > 0.5) {
      scroller.scrollTop = clamped;
    }
    upwardAccumRef.current = 0;
    downwardAccumRef.current = 0;
    lastScrollRef.current = { top: scroller.scrollTop, height: scroller.scrollHeight, maxTop };
  }, []);

  const commitRelease = useCallback(
    (scroller: HTMLDivElement) => {
      const wasFollowing = followRef.current === "following";
      latestPrefillPagesRef.current = MAX_LATEST_PREFILL_PAGES;
      followRef.current = "released";
      if (wasFollowing && startRowRef.current === null) {
        setStartRow(effectiveStartRef.current);
      }
      const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      syncAtBottom(maxTop - scroller.scrollTop < BOTTOM_SLACK);
      persistMemory(scroller, false);
    },
    [persistMemory, syncAtBottom],
  );

  const hasUpwardIntent = useCallback(() =>
    performance.now() <= userUpUntilRef.current || pointerScrollRef.current
    || middleAutoscrollRef.current || draggingInsideRef.current, []);

  const pinToBottom = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller || readThread()?.holdScrollForSend) return;
    const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const prev = lastScrollRef.current;
    if (restoredRef.current && hasUpwardIntent() && maxTop >= prev.maxTop && scroller.scrollTop < prev.top - 1) {
      commitRelease(scroller);
      return;
    }
    writeScrollTop(scroller, scroller.scrollHeight);
    if (startRowRef.current !== null) setStartRow(null);
    persistMemory(scroller, true);
  }, [commitRelease, hasUpwardIntent, persistMemory, readThread, writeScrollTop]);

  const loadNewerHistory = useCallback(async () => {
    const scroller = scrollerRef.current;
    if (source || !scroller) return;
    newerStalledRef.current = false;
    const fetched = await actions.loadNewer(threadId, () => {
      const target = scrollerRef.current;
      if (target && !windowAnchorRef.current) {
        windowAnchorRef.current = captureVisibleAnchor(target);
      }
    });
    newerStalledRef.current = fetched === "failed";
    if (fetched === "failed") newerStalledRef.current = true;
    if (fetched !== "loaded" || !mountedRef.current) return;
    const after = timelineThread(useStore.getState().open[threadId]);
    if (!after) return;
    const current = buildRows(after.items, !after.history && isRunningStatus(after.summary.status), dockRequests).segments;
    const curFirst = startRowRef.current === null
      ? Math.max(0, current.length - INITIAL_ROWS)
      : Math.max(0, startRowIndex(current, startRowRef.current));
    if (curFirst + WINDOW_ROWS < current.length) {
      const target = Math.min(curFirst + PAGE_ROWS, current.length - WINDOW_ROWS);
      const anchor = windowAnchorRef.current ?? (scrollerRef.current ? captureVisibleAnchor(scrollerRef.current) : null);
      const anchorRow = anchor ? rowContaining(current, anchor.itemId) : -1;
      let nextFirst = target;
      if (anchorRow >= 0 && anchorRow < nextFirst && anchorRow > curFirst) {
        nextFirst = anchorRow;
      }
      const next = current[nextFirst];
      if (next && nextFirst > curFirst) {
        moveWindow(rowStart(first(next)), anchor);
      }
    }
  }, [source, threadId, dockRequests, moveWindow]);

  const revealNewer = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !hasNewerRef.current || windowAnchorRef.current) return;
    const current = segmentsRef.current;
    const curFirst = firstRowRef.current;
    if (curFirst + WINDOW_ROWS >= current.length) {
      void loadNewerHistory();
      return;
    }
    const target = Math.min(curFirst + PAGE_ROWS, current.length - WINDOW_ROWS);
    const anchor = captureVisibleAnchor(scroller);
    const anchorRow = anchor ? rowContaining(current, anchor.itemId) : -1;
    let nextFirst = target;
    let chosenAnchor = anchor;
    if (anchorRow >= 0 && anchorRow < nextFirst) {
      if (anchorRow > curFirst) {
        nextFirst = anchorRow;
      } else {
        const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        if (maxTop - scroller.scrollTop > BOTTOM_SLACK) return;
        const fallback = captureVisibleAnchor(scroller, (itemId) => rowContaining(current, itemId) > curFirst);
        const fallbackRow = fallback ? rowContaining(current, fallback.itemId) : -1;
        if (fallbackRow <= curFirst) return;
        nextFirst = Math.min(target, fallbackRow);
        chosenAnchor = fallback;
      }
    }
    const next = current[nextFirst];
    if (!next || nextFirst <= curFirst) return;
    moveWindow(rowStart(first(next)), chosenAnchor);
  }, [loadNewerHistory, moveWindow]);

  const enterFollow = useCallback(
    (scrollNow: boolean) => {
      if (!scrollNow && hasNewerRef.current) {
        revealNewer();
        return;
      }
      windowAnchorRef.current = null;
      if (!source) actions.followLatest(threadId);
      followRef.current = "following";
      middleAutoscrollRef.current = false;
      syncAtBottom(true);
      const scroller = scrollerRef.current;
      const atExactBottom = !scroller || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 2;
      if ((scrollNow || atExactBottom) && startRowRef.current !== null) setStartRow(null);
      if (scrollNow) {
        if (scroller) writeScrollTop(scroller, scroller.scrollHeight);
        persistMemory(scroller, true);
      } else {
        persistMemory(scroller, true);
      }
    },
    [source, threadId, persistMemory, revealNewer, syncAtBottom, writeScrollTop],
  );

  const revealOlder = useCallback(async () => {
    const current = readThread();
    const scroller = scrollerRef.current;
    if (!current || !scroller || windowAnchorRef.current || loadingOlderRef.current) return;
    commitRelease(scroller);
    const shiftOlder = (targetScroller: HTMLDivElement, list: Segment[], prevFirst: number) => {
      const target = Math.max(0, prevFirst - PAGE_ROWS);
      const anchor = captureVisibleAnchor(targetScroller);
      const bottomItem = visibleRowRange(targetScroller)?.bottom ?? anchor?.itemId;
      const bottomRow = bottomItem ? rowContaining(list, bottomItem) : -1;
      let nextFirst = target;
      let chosenAnchor = anchor;
      if (bottomRow >= nextFirst + WINDOW_ROWS) {
        const minKeep = bottomRow - WINDOW_ROWS + 1;
        if (minKeep < prevFirst) {
          nextFirst = minKeep;
        } else {
          if (targetScroller.scrollTop > BOTTOM_SLACK) return;
          const fallback = captureVisibleAnchor(targetScroller, (itemId) => {
            const idx = rowContaining(list, itemId);
            return idx >= 0 && idx < prevFirst + WINDOW_ROWS - 1;
          });
          const fallbackRow = fallback ? rowContaining(list, fallback.itemId) : -1;
          if (fallbackRow < 0) return;
          nextFirst = Math.max(target, fallbackRow - WINDOW_ROWS + 1);
          chosenAnchor = fallback;
        }
      }
      const next = list[nextFirst];
      if (!next || nextFirst >= prevFirst) return;
      moveWindow(rowStart(first(next)), chosenAnchor);
    };
    const row = firstRowRef.current;
    if (row > 0) {
      shiftOlder(scroller, segmentsRef.current, row);
      return;
    }
    if (!current.hasMore || current.loadingOlder) return;
    const start = effectiveStartRef.current;
    const windowId = startRowRef.current?.id ?? start?.id;
    const beforeFirstId = current.items[0]?.id;
    loadingOlderRef.current = true;
    const fetched = await loadOlder(() => mountedRef.current && followRef.current === "released" && userDownUntilRef.current <= userUpUntilRef.current).finally(() => { loadingOlderRef.current = false; });
    const currentScroller = scrollerRef.current;
    const after = readThread();
    if (!mountedRef.current || !currentScroller || !after || fetched === "skipped") return;
    if (fetched === "failed" || (after.items.length <= current.items.length && after.items[0]?.id === beforeFirstId)) {
      stalledRef.current = true;
      return;
    }
    if (!start || followRef.current !== "released"
      || (startRowRef.current?.id ?? start.id) !== windowId) return;
    const rows = buildRows(after.items, !after.history && isRunningStatus(after.summary.status), dockRequests, order).segments;
    const index = startRowIndex(rows, start);
    if (index <= 0) return;
    shiftOlder(currentScroller, rows, index);
  }, [readThread, loadOlder, dockRequests, commitRelease, order, moveWindow]);

  const loadOlderNearTop = useCallback((scroller: HTMLDivElement) => {
    if (restoredRef.current && !stalledRef.current && shouldAutoLoadOlder(followRef.current, scroller, userUpUntilRef.current, userDownUntilRef.current, performance.now(), BOTTOM_SLACK)
      && (firstRowRef.current > 0 || readThread()?.hasMore)) {
      void revealOlder();
    }
  }, [readThread, revealOlder]);
  const prefillLatest = useCallback(async (scroller: HTMLDivElement) => {
    const current = readThread();
    if (!current || current.history || !current.hasMore || current.loadingOlder || current.loadingNewer ||
        firstRowRef.current > 0 || userUpUntilRef.current || userDownUntilRef.current ||
        !shouldPrefillLatest(scroller, latestPrefillPagesRef.current)) return;
    latestPrefillPagesRef.current += 1;
    loadingOlderRef.current = true;
    const result = await (source ? source.loadOlder(() => followRef.current === "following", true) :
      actions.loadOlder(threadId, () => followRef.current === "following", true)).finally(() => { loadingOlderRef.current = false; });
    if (result === "failed") latestPrefillPagesRef.current = MAX_LATEST_PREFILL_PAGES;
  }, [source, readThread, threadId]);

  /** Loads older history before the reader reaches the top, and again after each page while the
   * top is still within reach: a page of folded tool calls can be only a few pixels tall. Stops
   * after a failed or empty page, leaving the button to retry. */
  const continueUpward = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !restoredRef.current || windowAnchorRef.current || loadingOlderRef.current || stalledRef.current) return;
    if (followRef.current === "following") { void prefillLatest(scroller); return; }
    if (!shouldAutoLoadOlder(followRef.current, scroller, userUpUntilRef.current, userDownUntilRef.current, performance.now(), BOTTOM_SLACK)) return;
    const current = readThread();
    if (firstRowRef.current > 0 || current?.hasMore) void revealOlder();
  }, [readThread, revealOlder, prefillLatest]);
  const continueUpwardRef = useRef(continueUpward);
  continueUpwardRef.current = continueUpward;
  useEffect(() => {
    const frame = requestAnimationFrame(() => continueUpwardRef.current());
    return () => cancelAnimationFrame(frame);
  }, [startRow, thread?.items.length]);
  const continueDownward = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller || source || !restoredRef.current || !hasNewerRef.current || newerStalledRef.current) return;
    if (shouldAutoLoadNewer(followRef.current, scroller, userUpUntilRef.current, userDownUntilRef.current)) revealNewer();
  }, [source, revealNewer]);
  const noteUpwardIntent = useCallback((scroller: HTMLDivElement) => {
    userUpUntilRef.current = performance.now() + USER_INTENT_MS;
    if (scroller.scrollTop <= 1 && !stalledRef.current) {
      const current = readThread();
      if (followRef.current === "following" && (firstRowRef.current > 0 || current?.hasMore)) commitRelease(scroller);
      void revealOlder();
    }
  }, [readThread, commitRelease, revealOlder]);

  const loaded = !!thread;

  const findOpen = useStore((s) => isPrimary && s.find?.threadId === findScopeId);
  const findQuery = useStore((s) => (isPrimary && s.find?.threadId === findScopeId ? s.find.query : ""));
  const findQueryRef = useRef(findQuery);
  findQueryRef.current = findQuery;
  const [findTarget, setFindTarget] = useState<(FindOccurrence & { nonce: number }) | null>(null);
  const findActive = findOpen ? findTarget : null;
  const revealSeqRef = useRef(0);
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  const attachContent = useCallback((element: HTMLDivElement | null) => {
    contentRef.current = element;
    setContent(element);
  }, []);
  useFindHighlights(findOpen ? content : null, findQuery, findActive);
  const revealContext = useMemo(() => (findActive ? { itemId: findActive.itemId, nonce: findActive.nonce } : null), [findActive]);

  useEffect(() => {
    if (findOpen) return;
    revealSeqRef.current += 1;
    setFindTarget(null);
  }, [findOpen]);

  const readingOrdinal = useCallback(() => {
    const scroller = scrollerRef.current;
    const anchor = scroller ? captureVisibleAnchor(scroller) : null;
    if (!anchor) return Number.MAX_SAFE_INTEGER;
    const current = readThread()?.items ?? [];
    return (source ? source.orderTime(anchor.itemId) : current.find((item) => item.id === anchor.itemId)?.ordinal)
      ?? Number.MAX_SAFE_INTEGER;
  }, [source, readThread]);

  const revealItem = useCallback(
    async (target: (FindOccurrence | { itemId: string; ordinal: number }) | null, onReady: (nonce: number) => void) => {
      const seq = ++revealSeqRef.current;
      if (!target) return onReady(seq);
      const wanted = () => mountedRef.current && seq === revealSeqRef.current;
      try {
        if (source) {
          await loadThrough(target as FindOccurrence, wanted);
        } else {
          await actions.loadThrough(threadId, target.ordinal, wanted);
        }
      } catch (error) {
        toast.error(errorMessage(error));
        return;
      }
      const scroller = scrollerRef.current;
      const current = readThread();
      if (seq !== revealSeqRef.current || !mountedRef.current || !scroller || !current) return;
      const built = buildRows(current.items, !current.history && isRunningStatus(current.summary.status), dockRequests, order);
      const all = built.segments;
      const row = rowContaining(all, target.itemId, built.ownerByStepId);
      if (row < 0) return;
      if (followRef.current === "following") commitRelease(scroller);
      windowAnchorRef.current = null;
      const start = effectiveStartRef.current;
      const currentFirst = start ? startRowIndex(all, start) : -1;
      if (currentFirst < 0 || row < currentFirst || row >= currentFirst + WINDOW_ROWS) {
        setStartRow(rowStart(first(all[Math.max(0, row - PAGE_ROWS)]!)));
      }
      onReady(seq);
    },
    [source, threadId, readThread, loadThrough, dockRequests, commitRelease, order],
  );

  const revealFind = useCallback(
    (occurrence: FindOccurrence | null) => {
      void revealItem(occurrence, (nonce) => setFindTarget(occurrence ? { ...occurrence, nonce } : null));
    },
    [revealItem],
  );

  useLayoutEffect(() => {
    if (!findActive) return;
    const frame = requestAnimationFrame(() => {
      const scroller = scrollerRef.current;
      const element = contentRef.current?.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(findActive.itemId)}"]`);
      if (!scroller || !element) return;
      const ranges = collectFindRanges(element, findQueryRef.current).filter((entry) => entry.itemId === findActive.itemId);
      const match = ranges[Math.min(findActive.occurrence, ranges.length - 1)];
      const rect = (match?.range ?? element).getBoundingClientRect();
      const box = scroller.getBoundingClientRect();
      const offset = rect.top - box.top - (scroller.clientHeight - Math.min(rect.height, scroller.clientHeight)) / 2;
      /** A jump replaces restoring the old reading position, which may still be loading. */
      restoredRef.current = true;
      followRef.current = "released";
      writeScrollTop(scroller, scroller.scrollTop + offset);
      const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      syncAtBottom(maxTop - scroller.scrollTop < BOTTOM_SLACK);
      persistMemory(scroller, false);
    });
    return () => cancelAnimationFrame(frame);
  }, [findActive, persistMemory, syncAtBottom, writeScrollTop]);

  const turns = useThreadTurns(threadId, live?.items ?? items, isPrimary && !source);
  const turnsRef = useRef(turns);
  turnsRef.current = turns;
  const ordinals = useMemo(() => new Map(items.map((item) => [item.id, item.ordinal])), [items]);
  const ordinalsRef = useRef(ordinals);
  ordinalsRef.current = ordinals;
  const [turnsInView, setTurnsInView] = useState<TurnView | null>(null);
  const turnsInViewRef = useRef(turnsInView);
  turnsInViewRef.current = turnsInView;
  const [railRoom, setRailRoom] = useState(false);
  const [turnTarget, setTurnTarget] = useState<{ itemId: string; nonce: number } | null>(null);

  const measureTurns = useCallback(() => {
    const scroller = scrollerRef.current;
    const content = contentRef.current;
    if (!scroller || !content) return;
    const padding = Number.parseFloat(getComputedStyle(content).paddingLeft) || 0;
    setRailRoom(content.getBoundingClientRect().left + padding - scroller.getBoundingClientRect().left >= TURN_RAIL_GUTTER);
    const range = visibleRowRange(scroller);
    const top = range ? ordinalsRef.current.get(range.top) : undefined;
    const bottom = range ? ordinalsRef.current.get(range.bottom) : undefined;
    const next = top === undefined || bottom === undefined ? null : turnView(turnsRef.current, top, bottom);
    setTurnsInView((prev) =>
      prev && next && prev.current === next.current && prev.first === next.first && prev.last === next.last ? prev : next,
    );
  }, []);

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!isPrimary || !scroller || !content) return;
    let frame = 0;
    const schedule = () => {
      if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          measureTurns();
        });
      }
    };
    schedule();
    scroller.addEventListener("scroll", schedule, { passive: true });
    const observer = new ResizeObserver(schedule);
    observer.observe(scroller);
    observer.observe(content);
    return () => {
      cancelAnimationFrame(frame);
      scroller.removeEventListener("scroll", schedule);
      observer.disconnect();
    };
  }, [isPrimary, content, measureTurns]);

  useEffect(() => {
    if (isPrimary) measureTurns();
  }, [isPrimary, turns, rows, measureTurns]);

  /** Like a find match, but lands the prompt near the top and returns to following at the end. */
  const revealTurn = useCallback(
    (turn: ThreadTurn) => {
      void revealItem(turn, (nonce) => setTurnTarget({ itemId: turn.itemId, nonce }));
    },
    [revealItem],
  );

  useLayoutEffect(() => {
    if (!turnTarget) return;
    const frame = requestAnimationFrame(() => {
      const scroller = scrollerRef.current;
      const row = scroller ? findRowByItemId(scroller, turnTarget.itemId) : null;
      if (!scroller || !row) return;
      const offset = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - TURN_TARGET_OFFSET;
      restoredRef.current = true;
      followRef.current = "released";
      writeScrollTop(scroller, scroller.scrollTop + offset);
      const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      if (!hasNewerRef.current && maxTop - scroller.scrollTop < BOTTOM_SLACK) {
        enterFollow(false);
        return;
      }
      syncAtBottom(false);
      persistMemory(scroller, false);
    });
    return () => cancelAnimationFrame(frame);
  }, [turnTarget, enterFollow, persistMemory, syncAtBottom, writeScrollTop]);

  useTurnStepper(isPrimary, (delta) => {
    const target = stepTarget(turnsRef.current, turnsInViewRef.current, delta, atBottomRef.current && !hasNewerRef.current);
    if (target) revealTurn(target);
  });

  /** The rail sits outside the scroller, so wheeling over it scrolls the conversation by hand. */
  const forwardWheel = useCallback(
    (event: WheelEvent) => {
      const scroller = scrollerRef.current;
      if (!scroller || event.ctrlKey) return;
      event.preventDefault();
      markInteractedScroller(scroller);
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scroller.clientHeight : 1;
      const deltaY = event.deltaY * unit;
      if (deltaY < 0) {
        noteUpwardIntent(scroller);
      } else if (deltaY > 0) {
        userDownUntilRef.current = performance.now() + USER_INTENT_MS;
        if (followRef.current === "released" && Math.max(0, scroller.scrollHeight - scroller.clientHeight) - scroller.scrollTop <= 2) {
          enterFollow(false);
          return;
        }
      }
      scroller.scrollTop += deltaY;
    },
    [enterFollow, noteUpwardIntent],
  );

  const threadStatus = thread?.summary.status;
  useEffect(() => {
    if (threadStatus && threadStatus !== "running" && threadStatus !== "awaiting_input") {
      activeRunStarts.delete(threadId);
    }
  }, [threadId, threadStatus]);

  const scrollSignal = thread?.scrollSignal ?? 0;
  const prevScrollSignalRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;

    if (!loaded) {
      if (followRef.current === "following") writeScrollTop(scroller, scroller.scrollHeight);
      return;
    }

    if (prevScrollSignalRef.current === null) {
      prevScrollSignalRef.current = scrollSignal;
    } else if (scrollSignal !== prevScrollSignalRef.current) {
      prevScrollSignalRef.current = scrollSignal;
      restoredRef.current = true;
      latestPrefillPagesRef.current = MAX_LATEST_PREFILL_PAGES;
      enterFollow(true);
      return;
    }

    if (!restoredRef.current) {
      if (followRef.current === "following") {
        restoredRef.current = true;
        enterFollow(true);
        return;
      }

      const anchorId = memory?.anchorItemId ?? null;
      if (anchorId) {
        const row = findRowByItemId(scroller, anchorId);
        if (row) {
          restoredRef.current = true;
          const delta = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - (memory?.anchorOffset ?? 0);
          writeScrollTop(scroller, scroller.scrollTop + delta);
          const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
          syncAtBottom(maxTop - scroller.scrollTop < BOTTOM_SLACK);
          persistMemory(scroller, false);
          return;
        }
        const anchorRow = rowContaining(segments, anchorId);
        if (anchorRow >= 0 && (anchorRow < firstRow || anchorRow >= firstRow + WINDOW_ROWS)) {
          setStartRow(rowStart(first(segments[Math.max(0, anchorRow - PAGE_ROWS)]!)));
          return;
        }
        if (backfillingRef.current) return;
        if (thread.hasMore && backfillPagesRef.current < MAX_ANCHOR_BACKFILL_PAGES) {
          backfillingRef.current = true;
          backfillPagesRef.current += 1;
          const beforeCount = items.length;
          const beforeFirstId = items[0]?.id;
          const request = memory?.anchorMatch && backfillPagesRef.current === 1
            ? loadThrough(memory.anchorMatch, () => mountedRef.current && !restoredRef.current && followRef.current !== "following")
            : loadOlder();
          void request.catch(() => undefined).finally(() => {
            backfillingRef.current = false;
            if (!mountedRef.current || restoredRef.current || followRef.current === "following") return;
            const afterItems = readThread()?.items ?? [];
            if (afterItems.length <= beforeCount && afterItems[0]?.id === beforeFirstId) {
              backfillPagesRef.current = MAX_ANCHOR_BACKFILL_PAGES;
            } else {
              const earliest = afterItems[0];
              setStartRow(earliest ? rowStart(earliest) : null);
            }
            setRestoreTick((n) => n + 1);
          });
          return;
        }
      }

      restoredRef.current = true;
      const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      writeScrollTop(scroller, Math.min(memory?.top ?? 0, maxTop));
      syncAtBottom(maxTop - scroller.scrollTop < BOTTOM_SLACK);
      persistMemory(scroller, false);
      return;
    }

    const windowAnchor = windowAnchorRef.current;
    if (windowAnchor) {
      windowAnchorRef.current = null;
      const row = findRowByItemId(scroller, windowAnchor.itemId);
      if (row) {
        const delta = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - windowAnchor.offset;
        writeScrollTop(scroller, scroller.scrollTop + delta);
        if (followRef.current === "released") persistMemory(scroller, false);
      }
      return;
    }

    if (followRef.current === "released") {
      const previous = lastScrollRef.current;
      const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      if (hasUpwardIntent() && maxTop >= previous.maxTop && scroller.scrollTop < previous.top - 1) return;
      /** Rows above the reader can shrink, as when a finished turn folds its narration. */
      const anchor = lastAnchorRef.current;
      const row = anchor ? findRowByItemId(scroller, anchor.itemId) : null;
      if (anchor && row) {
        const delta = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.offset;
        if (Math.abs(delta) > 0.5) writeScrollTop(scroller, scroller.scrollTop + delta);
      }
      return;
    }

    if (!pointerScrollRef.current) {
      pinToBottom();
    }
  }, [
    loaded,
    firstRow,
    effectiveStart,
    items,
    segments,
    scrollSignal,
    restoreTick,
    memory,
    thread?.hasMore,
    thread?.holdScrollForSend,
    loadOlder,
    loadThrough,
    readThread,
    hasUpwardIntent,
    enterFollow,
    persistMemory,
    pinToBottom,
    syncAtBottom,
    writeScrollTop,
  ]);

  useEffect(() => {
    return () => {
      if (!restoredRef.current) return;
      const following = followRef.current === "following";
      const anchor = following ? null : lastAnchorRef.current;
      scrollMemory.set(memoryKey, {
        following,
        top: lastScrollRef.current.top,
        anchorItemId: anchor?.itemId ?? null,
        anchorOffset: anchor?.offset ?? 0,
        anchorMatch: anchor ? anchorMatch?.(anchor.itemId) : undefined,
        start: following ? null : startRowRef.current,
      });
    };
  }, [memoryKey, anchorMatch]);

  useEffect(() => {
    const content = contentRef.current;
    const scroller = scrollerRef.current;
    if (!content || !scroller) return;
    const observer = new ResizeObserver(() => {
      if (!scroller.isConnected || !content.isConnected || !restoredRef.current || windowAnchorRef.current) return;
      requestAnimationFrame(() => continueUpwardRef.current());
      if (followRef.current === "following") {
        if (!pointerScrollRef.current) pinToBottom();
        return;
      }
      const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const nearBottom = maxTop - scroller.scrollTop < BOTTOM_SLACK;
      lastScrollRef.current = { top: scroller.scrollTop, height: scroller.scrollHeight, maxTop };
      syncAtBottom(nearBottom);
      persistMemory(scroller, false);
    });
    observer.observe(content);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [persistMemory, pinToBottom, syncAtBottom]);

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    let touch: { x: number; y: number; target: EventTarget | null } | null = null;
    let olderFrame = 0;
    const noteLocalUpwardIntent = () => {
      if (scroller.scrollTop <= 1) {
        loadOlderNearTop(scroller);
      } else if (hasScrollableHistory(scroller)) {
        userUpUntilRef.current = performance.now() + USER_INTENT_MS;
        if (!olderFrame) {
          olderFrame = requestAnimationFrame(() => {
            olderFrame = 0;
            if (scroller.scrollTop <= 1) loadOlderNearTop(scroller);
          });
        }
      }
    };

    const finishPointerInteraction = () => {
      const wasPointerScroll = pointerScrollRef.current;
      const didDragDown = draggedDownRef.current;
      pointerScrollRef.current = false;
      draggedDownRef.current = false;
      draggingInsideRef.current = false;
      if (!wasPointerScroll || !scroller.isConnected) return;
      if (followRef.current === "following") {
        pinToBottom();
      } else if (didDragDown) {
        const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        if (maxTop - scroller.scrollTop < BOTTOM_SLACK) enterFollow(false);
      }
    };

    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return;
      markInteractedScroller(scroller);
      if (event.deltaY < 0) {
        if (isTimelineScrollTarget(event.target, scroller, event.deltaY, event)) noteLocalUpwardIntent();
      } else if (event.deltaY > 0 && followRef.current === "released") {
        if (isTimelineScrollTarget(event.target, scroller, event.deltaY, event)) {
          userDownUntilRef.current = performance.now() + USER_INTENT_MS;
          const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
          if (followRef.current === "released" && maxTop - scroller.scrollTop <= 2) enterFollow(false);
        }
      }
    };

    const onTouchStart = (event: TouchEvent) => {
      markInteractedScroller(scroller);
      if (event.touches.length !== 1) {
        touch = null;
        return;
      }
      const point = event.touches[0]!;
      touch = { x: point.clientX, y: point.clientY, target: event.target };
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!touch || event.touches.length !== 1) return;
      const point = event.touches[0]!;
      const dy = point.clientY - touch.y;
      const dx = point.clientX - touch.x;
      if (Math.abs(dy) < TOUCH_DRAG_PX) return;
      if (Math.abs(dy) <= Math.abs(dx) * 1.2) return;
      if (dy > 0) {
        if (isTimelineScrollTarget(touch.target, scroller, -1)) noteLocalUpwardIntent();
      } else if (followRef.current === "released" && isTimelineScrollTarget(touch.target, scroller, 1)) {
        userDownUntilRef.current = performance.now() + USER_INTENT_MS;
        const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        if (followRef.current === "released" && maxTop - scroller.scrollTop <= 2) enterFollow(false);
      }
      touch.x = point.clientX;
      touch.y = point.clientY;
    };

    const onTouchEnd = () => {
      touch = null;
    };

    const onPointerDown = (event: PointerEvent) => {
      markInteractedScroller(scroller);
      if (event.button === 1) {
        const interactive = event.target instanceof Element && event.target.closest("a, button");
        if (!interactive && hasScrollableHistory(scroller)) {
          middleAutoscrollRef.current = true;
        }
        return;
      }
      middleAutoscrollRef.current = false;
      if (event.button === 0) draggingInsideRef.current = true;
    };

    const onFocusIn = () => {
      markInteractedScroller(scroller);
    };

    const onWindowPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || !scroller.contains(event.target)) {
        middleAutoscrollRef.current = false;
      }
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") middleAutoscrollRef.current = false;
      if (event.key === "Tab" && event.target instanceof Node && scroller.contains(event.target)) {
        userUpUntilRef.current = performance.now() + USER_INTENT_MS;
        return;
      }
      const direction = timelineScrollKeyDirection(event, scroller, isPrimary);
      if (direction === "up") {
        noteLocalUpwardIntent();
      } else if (direction === "down" && followRef.current === "released") {
        userDownUntilRef.current = performance.now() + USER_INTENT_MS;
        const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        if (followRef.current === "released" && maxTop - scroller.scrollTop <= 2) enterFollow(false);
      }
    };

    scroller.addEventListener("wheel", onWheel, { passive: true });
    scroller.addEventListener("touchstart", onTouchStart, { passive: true });
    scroller.addEventListener("touchmove", onTouchMove, { passive: true });
    scroller.addEventListener("touchend", onTouchEnd, { passive: true });
    scroller.addEventListener("touchcancel", onTouchEnd, { passive: true });
    scroller.addEventListener("pointerdown", onPointerDown, { passive: true });
    scroller.addEventListener("focusin", onFocusIn, { passive: true });
    window.addEventListener("pointerdown", onWindowPointerDown, { passive: true });
    window.addEventListener("pointerup", finishPointerInteraction, { passive: true });
    window.addEventListener("pointercancel", finishPointerInteraction, { passive: true });
    window.addEventListener("blur", finishPointerInteraction);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      if (olderFrame) cancelAnimationFrame(olderFrame);
      pointerScrollRef.current = false;
      draggedDownRef.current = false;
      draggingInsideRef.current = false;
      middleAutoscrollRef.current = false;
      clearInteractedScroller(scroller);
      scroller.removeEventListener("wheel", onWheel);
      scroller.removeEventListener("touchstart", onTouchStart);
      scroller.removeEventListener("touchmove", onTouchMove);
      scroller.removeEventListener("touchend", onTouchEnd);
      scroller.removeEventListener("touchcancel", onTouchEnd);
      scroller.removeEventListener("pointerdown", onPointerDown);
      scroller.removeEventListener("focusin", onFocusIn);
      window.removeEventListener("pointerdown", onWindowPointerDown);
      window.removeEventListener("pointerup", finishPointerInteraction);
      window.removeEventListener("pointercancel", finishPointerInteraction);
      window.removeEventListener("blur", finishPointerInteraction);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [enterFollow, isPrimary, loadOlderNearTop, pinToBottom]);

  useEffect(() => {
    if (!hasNewer || thread?.loadingNewer) return;
    const frame = requestAnimationFrame(continueDownward);
    return () => cancelAnimationFrame(frame);
  }, [hasNewer, continueDownward, firstRow, segments.length, thread?.loadingNewer]);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {findOpen ? (
        <div className="pointer-events-none absolute inset-x-0 top-2 z-20 flex justify-end px-(--workspace-gutter)">
          <ThreadFindBar threadId={threadId} ready={loaded} readingOrdinal={readingOrdinal} onReveal={revealFind} combinedItems={source ? items : undefined} />
        </div>
      ) : null}
      <OverlayScrollArea
        ref={scrollerRef}
        data-chat-timeline={source ? undefined : ""}
        data-logical-timeline={source ? "" : undefined}
        onScrollbarPointerDown={(event) => {
          if (event.button !== 0) return;
          markInteractedScroller(scrollerRef.current);
          pointerScrollRef.current = true;
          draggedDownRef.current = false;
          userUpUntilRef.current = performance.now() + USER_INTENT_MS;
        }}
        onScroll={(event) => {
          const el = event.currentTarget;
          const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
          const distanceFromBottom = maxTop - el.scrollTop;
          const nearBottom = distanceFromBottom < BOTTOM_SLACK;
          const prev = lastScrollRef.current;
          const delta = el.scrollTop - prev.top;
          const movedUp = delta < 0 && maxTop >= prev.maxTop;
          lastScrollRef.current = { top: el.scrollTop, height: el.scrollHeight, maxTop };

          if (movedUp) {
            upwardAccumRef.current += -delta;
            downwardAccumRef.current = 0;
            if (pointerScrollRef.current) userUpUntilRef.current = performance.now() + USER_INTENT_MS;
          } else if (delta > 0 && maxTop >= prev.maxTop) {
            downwardAccumRef.current += delta;
            upwardAccumRef.current = 0;
            if (pointerScrollRef.current) {
              draggedDownRef.current = true;
              userDownUntilRef.current = performance.now() + USER_INTENT_MS;
            }
          } else {
            upwardAccumRef.current = 0;
            downwardAccumRef.current = 0;
          }

          if (!restoredRef.current) return;

          const now = performance.now();
          if (followRef.current === "following") {
            if (!windowAnchorRef.current && upwardAccumRef.current >= 1 && maxTop >= prev.maxTop) {
              upwardAccumRef.current = 0;
              if (hasUpwardIntent()) {
                commitRelease(el);
                loadOlderNearTop(el);
              } else {
                pinToBottom();
              }
            } else if (distanceFromBottom <= 2 && startRowRef.current !== null) {
              setStartRow(null);
            }
            return;
          }

          const scrolledDown = delta > 0 && maxTop >= prev.maxTop && el.scrollHeight >= prev.height;
          const movedDownNow = scrolledDown && downwardAccumRef.current >= 1;
          const explicitDownAtEnd = now <= userDownUntilRef.current && distanceFromBottom <= 2;
          if (hasNewer && delta > 0 && distanceFromBottom <= loadAheadPx(el)) {
            revealNewer();
          }
          if (nearBottom && !pointerScrollRef.current && (movedDownNow || explicitDownAtEnd)) {
            enterFollow(false);
            return;
          }
          syncAtBottom(nearBottom);
          persistMemory(el, false);
          if (movedUp) loadOlderNearTop(el);
        }}
        className="overscroll-contain outline-none [overflow-anchor:none]"
      >
        <div ref={attachContent} className="mx-auto w-full max-w-(--chat-content-max-width) px-(--workspace-gutter) pt-4 pb-8">
          {canLoadMore ? (
            <div className="mb-4 flex justify-center">
              <Button
                size="xs"
                variant="ghost-muted"
                onClick={() => {
                  stalledRef.current = false;
                  void revealOlder();
                }}
                disabled={thread?.loadingOlder}
              >
                {thread?.loadingOlder ? <Spinner className="size-3" /> : null}
                {thread?.loadingOlder ? t("thread.loadingOlder") : t("thread.loadOlder")}
              </Button>
            </div>
          ) : null}
          {outgoing && rows.length === 0 ? null : !thread ? (
            <div className="flex justify-center py-16">
              <Spinner className="text-muted-foreground" />
            </div>
          ) : rows.length === 0 ? (
            thread.compacting ? null : thread.summary.status === "running" ? (
              <ActivitySpace rows={1} className="mt-2">
                <WorkingRow key={`${threadId}:empty`} threadId={threadId} turnKey="empty" seedTs={null} />
              </ActivitySpace>
            ) : (
              <div className="mx-auto max-w-md py-16 text-center text-sm text-muted-foreground">
                {isCatalogStub(thread.summary) ? (
                  <>
                    <p>{thread.summary.origin === "Codex desktop catalog (remote)" ? t("thread.emptyCatalogRemote") : t("thread.emptyCatalogCloud")}</p>
                    {thread.summary.preview ? (
                      <p className="mt-2 break-all font-mono text-xs text-muted-foreground/80">{thread.summary.preview}</p>
                    ) : null}
                  </>
                ) : (
                  t("thread.empty")
                )}
              </div>
            )
          ) : (
            <AutomationTimeline value={{
              items,
              origin: source ? source.origin : (nativeItemId) => ({ threadId, nativeItemId }),
            }}>
              <FindRevealContext value={revealContext}>
                <TimelineRows rows={rows} model={model} items={items} threadId={threadId} source={source} />
              </FindRevealContext>
            </AutomationTimeline>
          )}
          {outgoing ? <OutgoingMessage key={outgoing.id} message={outgoing} agentName={agentName} /> : null}
          <CompactionProgressRow active={!hasNewer && (thread?.compacting ?? false)} />
          {pageEnd && !source && thread?.history ? (
            <div className="mt-4 flex justify-center">
              <Button
                size="xs"
                variant="ghost-muted"
                disabled={thread.loadingNewer}
                onClick={() => void loadNewerHistory()}
              >
                {thread.loadingNewer ? <Spinner className="size-3" /> : null}
                {t("thread.newer")}
              </Button>
            </div>
          ) : null}
          {!hasNewer ? footer : null}
        </div>
      </OverlayScrollArea>
      {isPrimary ? <SelectionActions threadId={threadId} scrollerRef={scrollerRef} /> : null}
      {isPrimary && !source && railRoom ? (
        <TurnRail turns={turns} view={turnsInView} atEnd={atBottom && !hasNewer} onSelect={revealTurn} onWheel={forwardWheel} />
      ) : null}
      {loaded && (!atBottom || hasNewer) ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
          <Button
            size="xs"
            variant="outline"
            className="pointer-events-auto rounded-full shadow-md"
            onClick={() => {
              revealSeqRef.current += 1;
              latestPrefillPagesRef.current = MAX_LATEST_PREFILL_PAGES;
              enterFollow(true);
            }}
          >
            <ArrowDownIcon />
            {t("thread.jumpLatest")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
