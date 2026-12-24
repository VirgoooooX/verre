import { useMemo, useState } from "react";
import { client } from "~/api/client";
import type { HandoffGroup } from "~/api/protocol";
import type { ItemOf } from "~/api/types";
import { AgentIcon } from "~/components/AgentIcon";
import { Button } from "~/components/ui/button";
import { RewindFilesDialog, Timeline, type TimelineSource } from "~/components/chat/Timeline";
import { useT } from "~/i18n";
import { actions, useStore, type OpenThread } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import { BranchHandoffDialog, executeImmediateBranchPlan, type BranchDialogPlan, type NativeBranchPlan } from "./BranchHandoffDialog";
import { historyActionsBusy, historyAgentAvailable, planEditFromMessage, planForkFromItem, type BranchPlan } from "./branchDecision";
import { itemMarkers, projectHistory } from "./logicalRows";

export function LogicalTimeline({ threadId, group, nativeView, isPrimary }: {
  threadId: string;
  group: HandoffGroup;
  nativeView: boolean;
  isPrimary?: boolean;
}) {
  const combinedMatch = useStore((s) => isPrimary && s.find?.threadId === threadId && s.find.target?.startsWith("["));
  if (group.members.length < 2 || (nativeView && !combinedMatch)) {
    return <Timeline threadId={group.active} dockRequests isPrimary={isPrimary} findScopeId={threadId} />;
  }
  return <HandoffHistory group={group} isPrimary={isPrimary} />;
}

function historySource(group: HandoffGroup) {
  let previous: (OpenThread | undefined)[] = [];
  let projected = projectHistory(group, []);
  const read = () => {
    const { open } = useStore.getState();
    if (group.members.length !== previous.length || group.members.some((id, index) => open[id] !== previous[index])) {
      previous = group.members.map((id) => open[id]);
      projected = projectHistory(group, previous.filter((session): session is OpenThread => !!session));
    }
    return projected;
  };
  const loadOlder: TimelineSource["loadOlder"] = async (wanted, keepLatest) => {
    const results = await Promise.all(group.members.map((id) => actions.loadOlder(id, wanted, keepLatest)));
    if (results.includes("loaded")) return "loaded";
    return results.includes("failed") ? "failed" : "skipped";
  };
  const loadThrough: TimelineSource["loadThrough"] = async (match, wanted) => {
    if (!match.threadId || !group.members.includes(match.threadId)) return;
    if (!useStore.getState().open[match.threadId]) await actions.openThread(match.threadId);
    if (!wanted()) return;
    await actions.loadThrough(match.threadId, match.ordinal, wanted);
  };
  return {
    project: read,
    read: () => read().thread,
    loadOlder,
    loadThrough,
    origin: (itemId: string) => {
      const row = read().origins.get(itemId);
      return row && { nativeItemId: row.item.id, threadId: row.thread.id, cwd: row.thread.cwd, live: row.thread.live };
    },
    orderTime: (itemId: string) => read().origins.get(itemId)?.orderTime,
    anchorMatch: (itemId: string) => {
      const row = read().origins.get(itemId);
      return row && { itemId, ordinal: row.item.ordinal, occurrence: 0, threadId: row.thread.id };
    },
  };
}

function HandoffHistory({ group, isPrimary }: { group: HandoffGroup; isPrimary?: boolean }) {
  const t = useT();
  const agents = useStore((s) => s.agents);
  const settings = useStore((s) => s.settings);
  const open = useStore((s) => s.open);
  const history = useMemo(() => historySource(group), [group]);
  const { thread, origins } = history.project();
  const [confirm, setConfirm] = useState<{ plan: BranchDialogPlan; sourceThreadId: string; itemId: string; nativePlan?: NativeBranchPlan } | null>(null);
  const [rewind, setRewind] = useState<{ threadId: string; itemId: string; preview: boolean; cwd: string | null } | null>(null);
  const busy = useStore((s) => group.members.some((id) => historyActionsBusy(s.threads[id] ?? s.open[id]?.summary, s.open[id])));
  const name = (id: string) => agents.find((agent) => id.startsWith(agent.id + ":"))?.name ?? id.split(":")[0];
  const rowActions: TimelineSource["rowActions"] = (displayItem) => {
    const row = origins.get(displayItem.id);
    if (busy || !row) return {};
    const { thread, item } = row;
    const native = open[thread.id];
    const agent = agents.find(({ id }) => id === thread.agentId);
    const agentAvailable = historyAgentAvailable(agent, settings?.agents[thread.agentId]?.enabled);
    const nativeCapabilities = thread.resumable && agentAvailable ? agent?.capabilities : undefined;
    const target = {
      thread, agentKind: agent?.kind,
      nativeItems: native?.items ?? [],
      hasMore: !!native?.hasMore,
      capabilities: nativeCapabilities?.fork,
      canStartFresh: agentAvailable,
    };
    const hasOtherHistory = () =>
      [...origins.values()].some((other) => other.thread.id !== thread.id
        && (other.orderTime < row.orderTime || (other.orderTime === row.orderTime && other.thread.id < thread.id))
        && (other.item.type === "user_message" || other.item.type === "agent_message"))
      || group.members.some((id) => id !== thread.id && open[id]?.hasMore
        && (open[id]?.summary.createdAt ?? -Infinity) <= row.orderTime);
    const apply = (plan: BranchPlan, draftContent?: ItemOf<"user_message">["content"]) => {
      if (plan.kind === "confirm_handoff") {
        setConfirm({ plan, sourceThreadId: thread.id, itemId: item.id });
      } else if ((plan.kind === "native_fork" || plan.kind === "native_fork_edit") && hasOtherHistory()) {
        setConfirm({
          plan: { kind: "confirm_handoff", mode: plan.kind === "native_fork_edit" ? "edit" : "fork",
            thread, slice: [], draftContent, canForkWhole: false },
          sourceThreadId: thread.id,
          itemId: item.id,
          nativePlan: plan,
        });
      } else if (plan.kind === "native_fork") {
        void executeImmediateBranchPlan(plan, t("history.imagesNotRestored"));
      } else {
        setConfirm({ plan, sourceThreadId: thread.id, itemId: item.id });
      }
    };
    if (item.type === "user_message" && displayItem.type === "user_message") {
      const caps = nativeCapabilities?.historyEdit;
      return {
        onEdit: () => apply(planEditFromMessage({
          ...target, item, draftContent: displayItem.content, combinedPrior: hasOtherHistory(),
        }), displayItem.content),
        onRewindFiles: caps?.rewindFiles
          ? () => setRewind({ threadId: thread.id, itemId: item.id, cwd: thread.cwd, preview: !!caps.previewRewindFiles })
          : undefined,
      };
    }
    if (item.type !== "turn_end" && (item.type !== "agent_message" || item.streaming)) return {};
    return {
      onFork: () => {
        const last = target.nativeItems.findLast((entry) => entry.type === "user_message" || entry.type === "turn_end"
          || (entry.type === "agent_message" && !entry.streaming && entry.text.trim()));
        apply(planForkFromItem({ ...target, item, isLastTurn: last?.id === item.id }));
      },
    };
  };

  const rowHeader: TimelineSource["rowHeader"] = (item, previous) => {
    const row = origins.get(item.id);
    if (!row) return null;
    const previousRow = previous && origins.get(previous.id);
    const { thread, folded } = row;
    const order = group.markerOrder;
    const marker = folded && order && itemMarkers(row.item, order)[0];
    const stats = marker ? order?.[marker]?.stats : undefined;
    const label = folded && t("handoff.transfer", { agent: name(thread.id) ?? thread.agentId });
    return (
      <>
        {previousRow?.thread.id !== thread.id ? (
          <div className="mb-3 flex items-center gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
            <AgentIcon agentId={thread.agentId} className="size-4" />
            <span>{name(thread.id)}</span>
            <span className="min-w-0 flex-1 truncate">{thread.title}</span>
          </div>
        ) : null}
        {folded ? (
          <div className="mb-3 flex items-center gap-2 text-xs text-muted-foreground">
            <span className="h-px flex-1 bg-border" />
            {stats ? (
              <details className="min-w-0 max-w-full text-center break-words">
                <summary className="cursor-pointer">{label} · ~{stats.tokens} tokens</summary>
                <p className="mt-1">{t("handoff.details", stats)}</p>
              </details>
            ) : label}
            <span className="h-px flex-1 bg-border" />
          </div>
        ) : null}
      </>
    );
  };

  return (
    <>
      <Timeline
        threadId={group.anchor}
        dockRequests
        isPrimary={isPrimary}
        source={{ ...history, thread, activeThreadId: group.active, rowHeader, rowActions }}
        footer={group.members.filter((id) => !open[id]).map((id) => (
          <div key={id} className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>{name(id)} · {t("thread.notFound")}</span>
            <Button size="xs" variant="ghost-muted" onClick={() => void actions.openThread(id, true).catch((error: unknown) => toast.error(errorMessage(error)))}>
              {t("common.retry")}
            </Button>
          </div>
        ))}
      />
      {rewind ? <RewindFilesDialog threadId={rewind.threadId} userMessageId={rewind.itemId} canPreview={rewind.preview} cwd={rewind.cwd} onClose={() => setRewind(null)} /> : null}
      {confirm ? (
        <BranchHandoffDialog
          plan={confirm.plan}
          nativePlan={confirm.nativePlan}
          loadContext={confirm.plan.kind === "confirm_handoff" ? () => client().request("handoff.branchContext", {
            threadId: group.anchor,
            sourceThreadId: confirm.sourceThreadId,
            itemId: confirm.itemId,
            includeItem: confirm.plan.kind === "confirm_handoff" && confirm.plan.mode === "fork",
          }) : undefined}
          onClose={() => setConfirm(null)}
        />
      ) : null}
    </>
  );
}
