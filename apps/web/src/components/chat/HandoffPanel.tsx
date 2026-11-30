import { useEffect, useState } from "react";
import { client } from "~/api/client";
import type { Item, ThreadSummary } from "~/api/types";
import { actions, useStore } from "~/state/store";
import { errorMessage } from "~/state/toast";
import { Button } from "../ui/button";
import { buildHandoffDraft, type HandoffDraft } from "./handoff";

function canRead(summary: ThreadSummary) {
  return summary.status === "idle" || summary.status === "error";
}

async function readHistory(threadId: string): Promise<{ summary: ThreadSummary; items: Item[] }> {
  actions.retain(threadId);
  try {
    await actions.openThread(threadId, true);
    const current = useStore.getState().open[threadId];
    if (!current || !canRead(current.summary) || current.queue.length) {
      throw new Error("Finish or stop the active turn and clear queued messages before handoff.");
    }
    let items = [...current.items];
    let hasMore = current.hasMore;
    while (hasMore) {
      if (items.length >= 10_000 || !items.length) {
        throw new Error("History is too large or incomplete; prepare a manual handoff instead.");
      }
      const before = Math.min(...items.map((item) => item.ordinal));
      const page = await client().request("threads.items", { threadId, before, limit: 200 });
      if (!page.items.length || page.items.some((item) => item.ordinal >= before)) {
        throw new Error("History pagination did not advance. Please reopen the thread.");
      }
      items = [...page.items, ...items];
      hasMore = page.hasMore;
    }
    const latest = useStore.getState().open[threadId];
    if (!latest || latest.seq !== current.seq || !canRead(latest.summary) || latest.queue.length) {
      throw new Error("The conversation changed during preparation. Please try again.");
    }
    return { summary: current.summary, items };
  } finally {
    actions.release(threadId);
  }
}

type Prepared = HandoffDraft & {
  targetId: string;
  agentId: string;
  sourceUpdatedAt: number;
  targetUpdatedAt: number | null;
};

/** Explicit human-directed transfer. Only fills a draft; never dispatches a prompt. */
export function HandoffPanel({ source }: { source: ThreadSummary }) {
  const agents = useStore((s) => s.agents);
  const settings = useStore((s) => s.settings);
  const threads = useStore((s) => s.threads);
  const queued = useStore((s) => s.open[source.id]?.queue.length ?? 0);
  const [expanded, setExpanded] = useState(false);
  const [members, setMembers] = useState<string[]>([source.id]);
  const [groupReady, setGroupReady] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setGroupReady(false);
    client().request("handoff.group", { threadId: source.id })
      .then((result) => { if (!cancelled) { setMembers(result.members); setGroupReady(true); } })
      .catch((err: unknown) => { if (!cancelled) setError(errorMessage(err)); });
    return () => { cancelled = true; };
  }, [source.id, expanded]);
  const [agentId, setAgentId] = useState("");
  const [targetId, setTargetId] = useState("");
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const candidates = agents.filter((agent) => agent.id !== source.agentId && agent.installed &&
    !agent.error && settings?.agents[agent.id]?.enabled !== false);
  const targetAgent = candidates.find((agent) => agent.id === agentId);
  const linkedTarget = members.find((id) => id.startsWith(agentId + ":"));
  useEffect(() => {
    if (linkedTarget) setTargetId(linkedTarget);
  }, [linkedTarget]);
  const targets = Object.values(threads).filter((thread) => thread.agentId === agentId &&
    thread.cwd === source.cwd && thread.resumable && canRead(thread) && !thread.archived && !thread.internal)
    .sort((a, b) => b.updatedAt - a.updatedAt);

  function resetPreview() {
    setPrepared(null);
    setDraft("");
    setError("");
  }

  async function prepareDraft() {
    if (busy || !groupReady || !targetAgent || !canRead(source) || queued) return;
    setBusy(true);
    resetPreview();
    try {
      const from = await readHistory(source.id);
      const to = targetId ? await readHistory(targetId) : null;
      if (to && (!to.summary.resumable || to.summary.cwd !== from.summary.cwd ||
          to.summary.agentId !== agentId || to.summary.archived || to.summary.internal)) {
        throw new Error("The selected native session is unavailable or belongs to another workspace.");
      }
      const result = buildHandoffDraft(from.summary, from.items, to?.summary ?? null, to?.items ?? []);
      setPrepared({ ...result, targetId, agentId, sourceUpdatedAt: from.summary.updatedAt,
        targetUpdatedAt: to?.summary.updatedAt ?? null });
      setDraft(result.text);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function openTarget() {
    if (!prepared || !draft.trim() || busy) return;
    const current = useStore.getState();
    const latest = current.threads[source.id] ?? current.open[source.id]?.summary;
    const target = prepared.targetId ? current.threads[prepared.targetId] : null;
    if (!latest || !canRead(latest) || latest.updatedAt !== prepared.sourceUpdatedAt ||
      (current.open[source.id]?.queue.length ?? 0) ||
      (prepared.targetId && (!target || !canRead(target) || !target.resumable ||
        target.updatedAt !== prepared.targetUpdatedAt || target.cwd !== source.cwd))) {
      setError("The source or target changed. Prepare a fresh handoff.");
      return;
    }
    if (!current.agents.some((agent) => agent.id === prepared.agentId && agent.installed && !agent.error) ||
        current.settings?.agents[prepared.agentId]?.enabled === false) {
      setError("Target agent is no longer available.");
      return;
    }
    const key = prepared.targetId || "new";
    const existing = current.drafts[key];
    if (current.unconfirmedDrafts[key] || (existing && (existing.text.trim() || existing.attachments.length || existing.mentioned.length))) {
      setError("The target has an existing or unconfirmed draft. Save or clear it first; it has not been overwritten.");
      return;
    }
    setBusy(true);
    try {
      if (prepared.targetId) {
        const result = await client().request("handoff.link", { sourceId: source.id, targetId: prepared.targetId });
        setMembers(result.members);
      }
      const after = useStore.getState();
      const existingAfter = after.drafts[key];
      if (after.unconfirmedDrafts[key] || (existingAfter && (existingAfter.text.trim() ||
          existingAfter.attachments.length || existingAfter.mentioned.length))) {
        throw new Error("A target draft appeared during the handoff. It was not overwritten.");
      }
      actions.updateDraft(key, (previous) => ({ ...previous, text: draft }));
      setExpanded(false);
      resetPreview();
      if (prepared.targetId) {
        actions.navigate({ view: "thread", threadId: prepared.targetId });
      } else {
        actions.setPendingHandoff(source.id, prepared.agentId, source.cwd);
        actions.navigate({ view: "new", projectPath: source.cwd, agentId: prepared.agentId });
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (!candidates.length) return null;
  return (
    <div className="mx-auto mb-2 w-full max-w-(--chat-content-max-width) text-xs">
      <Button size="xs" variant="ghost-muted" disabled={busy || !canRead(source) || !!queued}
        aria-expanded={expanded} onClick={() => { setExpanded(!expanded); resetPreview(); }}>
        Switch harness / 接力
      </Button>
      {members.length > 1 ? (
        <span className="ml-2 text-muted-foreground">Linked: {members.map((id) =>
          agents.find((agent) => id.startsWith(agent.id + ":"))?.name ?? id.split(":")[0]).join(" · ")}</span>
      ) : null}
      {expanded ? (
        <div className="mt-1 flex flex-col gap-2 rounded-lg border border-border bg-background p-3">
          <p className="text-muted-foreground">Prepare context for another native session. Nothing is sent until you review the target draft and press Send.</p>
          <label className="flex flex-col gap-1">
            Target harness
            <select className="rounded border border-border bg-background p-2" value={agentId} disabled={busy}
              onChange={(event) => { const id = event.target.value; setAgentId(id); setTargetId(members.find((member) => member.startsWith(id + ":")) ?? ""); resetPreview(); }}>
              <option value="">Select an agent</option>
              {candidates.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            Native session (same workspace)
            <select className="rounded border border-border bg-background p-2" value={targetId} disabled={busy || !targetAgent}
              onChange={(event) => { setTargetId(event.target.value); resetPreview(); }}>
              {!linkedTarget ? <option value="">New session</option> : null}
              {linkedTarget && !targets.some((thread) => thread.id === linkedTarget) ? (
                <option value={linkedTarget}>Linked native session · {linkedTarget.slice(0, 30)}</option>
              ) : null}
              {targets.filter((thread) => !linkedTarget || thread.id === linkedTarget).map((thread) =>
                <option key={thread.id} value={thread.id}>{thread.id === linkedTarget ? "Linked · " : ""}{thread.title} · {thread.nativeId.slice(0, 12)}</option>)}
            </select>
          </label>
          <Button size="sm" variant="outline" disabled={busy || !groupReady || !targetAgent || !canRead(source) || !!queued}
            onClick={() => void prepareDraft()}>{busy ? "Reading history…" : "Prepare handoff"}</Button>
          {prepared ? (
            <>
              <p className="text-muted-foreground">{prepared.mode === "delta" ? "Incremental" : "Full"} context · {prepared.itemCount} entries
                {prepared.omittedCount ? " · " + prepared.omittedCount + " omitted (size limit)" : ""}</p>
              <textarea className="min-h-36 w-full resize-y rounded border border-border bg-background p-2 font-mono text-xs"
                aria-label="Review handoff context" value={draft} onChange={(event) => setDraft(event.target.value)} />
              <Button size="sm" disabled={busy || !draft.trim()} onClick={() => void openTarget()}>Open target draft</Button>
            </>
          ) : null}
          {error ? <p role="alert" className="text-destructive">{error}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
