import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { HandoffGroup } from "~/api/protocol";
import type { Item, ItemOf } from "~/api/types";
import { useT } from "~/i18n";
import { actions, useStore } from "~/state/store";

import { AgentIcon } from "~/components/AgentIcon";
import { Button } from "~/components/ui/button";
import { OverlayScrollArea } from "~/ext/ui/OverlayScrollArea";
import { AgentMessage, AnswerFooter, CompactionProgressRow, NoticeRow, UserMessage } from "~/components/chat/Items";
import { planEditFromMessage, planForkFromItem } from "./branchDecision";
import { BranchHandoffDialog, executeImmediateBranchPlan, type ConfirmHandoffPlan } from "./BranchHandoffDialog";
import { foldedPreambleIds, Timeline, TimelineActivity } from "~/components/chat/Timeline";
import { ThreadCwdContext, UnobservedCallsContext } from "~/components/chat/threadContext";
import { foldHandoff, isTimelineActivity, logicalRows, type LogicalRow } from "./logicalRows";
import { captureVisibleAnchor, findRowByItemId, isTimelineScrollTarget, type VisibleAnchor } from "~/components/chat/timelineScroll";

const scrollMemory = new Map<string, { top: number; anchor: VisibleAnchor | null }>();

function rowId({ thread, item }: LogicalRow) {
  return JSON.stringify([thread.id, item.id]);
}

/** Keep native controls attached to the active session; the logical transcript is a view,
 * never a new synthetic history. All source items remain inspectable in native view. */
export function LogicalTimeline({ threadId, group, nativeView, isPrimary }: { threadId: string; group: HandoffGroup; nativeView: boolean; isPrimary?: boolean }) {
  const t = useT();
  const members = group.members;
  const agents = useStore((s) => s.agents);
  const open = useStore((s) => s.open);
  const summaries = useStore((s) => s.threads);
  const findThread = useStore((s) => {
    const target = s.find?.threadId;
    return isPrimary && target && members.includes(target) ? target : null;
  });
  const [confirmBranch, setConfirmBranch] = useState<ConfirmHandoffPlan | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const restored = useRef(false);
  const position = useRef({ top: 0, max: 0 });
  const sessions = useMemo(() => members.flatMap((id) => open[id] ? [open[id]!] : []), [members, open]);
  const rows = useMemo(() => logicalRows(sessions), [sessions]);
  const preambles = useMemo(() => new Map(sessions.map(({ summary, items }) => [
    summary.id, foldedPreambleIds(items, summary.status === "running" || summary.status === "awaiting_input"),
  ])), [sessions]);
  const blocks = useMemo(() => {
    const isActivity = ({ thread, item }: LogicalRow) =>
      isTimelineActivity(item) || preambles.get(thread.id)?.has(item.id);
    const result: LogicalRow[][] = [];
    for (const row of rows) {
      const previous = result.at(-1);
      const first = previous?.[0];
      if (previous && first?.thread.id === row.thread.id && isActivity(first) && isActivity(row)) {
        previous.push(row);
      } else {
        result.push([row]);
      }
    }
    return result;
  }, [rows, preambles]);
  const unobservedBefore = useMemo(() => new Map(sessions.map(({ summary, items }) => [
    summary.id,
    summary.live || summary.status === "running" || summary.status === "awaiting_input"
      ? -1 : items.findLast((item) => item.type === "turn_end")?.ordinal ?? -1,
  ])), [sessions]);
  const showCombined = !nativeView && members.length > 1 && !findThread;
  const holdScrollForSend = open[group.active]?.holdScrollForSend;
  const activeThread = useRef(group.active);
  activeThread.current = group.active;
  const pin = useCallback(() => {
    const el = scroller.current;
    if (!el || !following.current || useStore.getState().open[activeThread.current]?.holdScrollForSend) return;
    el.scrollTop = el.scrollHeight;
    position.current = { top: el.scrollTop, max: el.scrollHeight - el.clientHeight };
  }, []);
  useLayoutEffect(() => {
    const el = scroller.current;
    const inner = content.current;
    if (!showCombined || !el || !inner) return;
    const memory = scrollMemory.get(group.anchor);
    following.current = !memory;
    restored.current = !memory;
    pin();
    const observer = new ResizeObserver(pin);
    observer.observe(el);
    observer.observe(inner);
    return () => observer.disconnect();
  }, [showCombined, group.anchor, pin]);

  useLayoutEffect(() => {
    if (showCombined && !holdScrollForSend) pin();
  }, [showCombined, holdScrollForSend, pin]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || following.current) return;
    const memory = scrollMemory.get(group.anchor);
    if (!memory) return;
    const row = memory.anchor && findRowByItemId(el, memory.anchor.itemId);
    if (!row && (restored.current || sessions.length < members.length)) return;
    el.scrollTop = row && memory.anchor
      ? el.scrollTop + row.getBoundingClientRect().top - el.getBoundingClientRect().top - memory.anchor.offset
      : memory.top;
    position.current = { top: el.scrollTop, max: el.scrollHeight - el.clientHeight };
    restored.current = true;
  }, [showCombined, group.anchor, rows, sessions.length, members.length]);

  if (members.length < 2) {
    return (
      <Timeline threadId={threadId} dockRequests isPrimary={isPrimary} />
    );
  }
  const name = (id: string) => agents.find((agent) => id.startsWith(agent.id + ":"))?.name ?? id.split(":")[0];
  const groupBusy = sessions.some((session) =>
    session.compacting || session.summary.status === "running" || session.summary.status === "awaiting_input",
  );
  const normalizeItem = (entry: Item) =>
    entry.type === "user_message" ? foldHandoff(entry, members, group.markers).item : entry;
  const resolveTarget = (row: LogicalRow) => {
    const thread = summaries[row.thread.id] ?? open[row.thread.id]?.summary ?? row.thread;
    const nativeSession = open[row.thread.id];
    const nativeItems = nativeSession?.items ?? [];
    const capabilities = agents.find((agent) => agent.id === thread.agentId)?.capabilities.fork;
    return { thread, nativeItems, hasMore: !!nativeSession?.hasMore, capabilities };
  };
  const editLogicalMessage = (row: LogicalRow, content: ItemOf<"user_message">["content"]) => {
    if (groupBusy || row.item.type !== "user_message") return;
    const { thread, nativeItems, hasMore, capabilities } = resolveTarget(row);
    const plan = planEditFromMessage({
      thread,
      nativeItems,
      hasMore,
      capabilities,
      item: row.item,
      draftContent: content,
      normalizeItem,
    });
    if (plan.kind === "confirm_handoff") {
      setConfirmBranch(plan);
      return;
    }
    executeImmediateBranchPlan(plan, t("history.imagesNotRestored"));
  };
  const forkLogicalReply = (row: LogicalRow) => {
    if (groupBusy) return;
    const { thread, nativeItems, capabilities } = resolveTarget(row);
    const lastNativeReplyOrdinal = nativeItems.findLast(
      (entry) => entry.type === "agent_message" && !entry.streaming,
    )?.ordinal;
    const hasLaterNativeUser =
      lastNativeReplyOrdinal !== undefined &&
      nativeItems.some((entry) => entry.ordinal > lastNativeReplyOrdinal && entry.type === "user_message");
    const isLastTurn =
      !hasLaterNativeUser && lastNativeReplyOrdinal !== undefined && row.item.ordinal >= lastNativeReplyOrdinal;
    const plan = planForkFromItem({
      thread,
      nativeItems,
      capabilities,
      item: row.item,
      isLastTurn,
      normalizeItem,
    });
    if (plan.kind === "confirm_handoff") {
      setConfirmBranch(plan);
      return;
    }
    executeImmediateBranchPlan(plan, t("history.imagesNotRestored"));
  };
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {!showCombined ? <Timeline threadId={findThread ?? group.active} dockRequests isPrimary={isPrimary} /> : (
        <OverlayScrollArea ref={scroller} data-logical-timeline
          className="overscroll-contain px-(--workspace-gutter) outline-none"
          onWheel={(event) => {
            const el = event.currentTarget;
            if (event.deltaY < 0 && el.scrollTop > 0 && isTimelineScrollTarget(event.target, el, event.deltaY, event)) {
              following.current = false;
            }
          }}
          onScroll={(event) => {
            const el = event.currentTarget;
            const top = el.scrollTop;
            const max = el.scrollHeight - el.clientHeight;
            const previous = position.current;
            position.current = { top, max };
            if (!restored.current) return;
            if (top > previous.top && max - top <= 2) following.current = true;
            if (top < previous.top && max >= previous.max) following.current = false;
            if (following.current) scrollMemory.delete(group.anchor);
            else scrollMemory.set(group.anchor, { top, anchor: captureVisibleAnchor(el) });
          }}>
          <div ref={content} className="mx-auto flex w-full max-w-(--chat-content-max-width) flex-col gap-4 py-4">
            {members.some((id) => open[id]?.hasMore) ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button size="xs" variant="outline"
                  disabled={members.some((id) => open[id]?.loadingOlder)}
                  onClick={() => { following.current = false; void Promise.all(members.map((id) => actions.loadOlder(id))); }}>
                  Load older messages
                </Button>
              </div>
            ) : null}
            {members.filter((id) => !open[id]).map((id) => (
              <div key={id} className="text-xs text-muted-foreground">
                {name(id)} history not loaded. <Button size="xs" variant="ghost-muted"
                  onClick={() => void actions.openThread(id, true).catch(() => undefined)}>Retry</Button>
              </div>
            ))}
            {blocks.map((block, index) => {
              const first = block[0]!;
              const { thread, item } = first;
              const id = rowId(first);
              const prior = blocks[index - 1]?.[0];
              const changed = !prior || prior.thread.id !== thread.id;
              const projected = item.type === "user_message" ? foldHandoff(item, members, group.markers) : null;
              const running = thread.status === "running" || thread.status === "awaiting_input";
              const threadPreambles = preambles.get(thread.id)!;
              const next = blocks[index + 1]?.[0];
              const reply = index === blocks.length - 2 && next?.thread.id === thread.id && next.item.type === "agent_message"
                ? next.item : undefined;
              return (
                <ThreadCwdContext.Provider key={id} value={thread.cwd}>
                  <div data-row-id={id} data-group-items={block.length > 1 ? block.map(rowId).join("\n") : undefined} className="flex flex-col gap-4">
                    {changed ? (
                      <div className="flex items-center gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
                        <AgentIcon agentId={thread.agentId} className="size-4" />
                        <span>{name(thread.id)}</span>
                        <span className="min-w-0 flex-1 truncate">{summaries[thread.id]?.title ?? thread.title}</span>
                      </div>
                    ) : null}
                    {projected?.folded ? <div className="flex items-center gap-2 text-xs text-muted-foreground"><span className="h-px flex-1 bg-border" />Context handoff 路 {name(thread.id)}<span className="h-px flex-1 bg-border" /></div> : null}
                    {item.type === "user_message" && projected ? (
                      <UserMessage
                        item={projected.item}
                        onEdit={!groupBusy ? () => editLogicalMessage(first, projected.item.content) : undefined}
                      />
                    ) : item.type === "agent_message" && !threadPreambles.has(item.id) ? (
                      <>
                        <AgentMessage item={item} />
                        {!item.streaming && item.text.trim() ? (
                          <AnswerFooter
                            answerText={item.text}
                            onFork={!groupBusy ? () => forkLogicalReply(first) : undefined}
                            forkLabel={t("item.forkFromHere")}
                          />
                        ) : null}
                      </>
                    ) : item.type === "notice" ? <NoticeRow item={item} /> :
                      <UnobservedCallsContext value={unobservedBefore.get(thread.id) ?? -1}>
                        <TimelineActivity
                          items={block.map((row) => row.item)}
                          threadId={thread.id}
                          running={running}
                          preambles={threadPreambles}
                          activeTail={running && index === blocks.length - 1}
                          reply={reply}
                        />
                      </UnobservedCallsContext>}
                  </div>
                </ThreadCwdContext.Provider>
              );
            })}
            <CompactionProgressRow active={sessions.some((session) => session.compacting)} />
          </div>
        </OverlayScrollArea>
      )}
      {confirmBranch ? (
        <BranchHandoffDialog plan={confirmBranch} onClose={() => setConfirmBranch(null)} />
      ) : null}
    </div>
  );
}
