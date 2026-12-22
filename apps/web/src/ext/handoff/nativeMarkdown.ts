import { client } from "~/api/client";
import type { ThreadSummary } from "~/api/types";
import { useStore } from "~/state/store";

export async function nativeMarkdownTarget(row: ThreadSummary) {
  // Group metadata alone does not open (or load the history of) the sidebar anchor.
  const groups = await client().request("handoff.groups", {});
  const group = groups.find((entry) => entry.members.includes(row.id));
  const id = group?.active ?? row.id;
  const split = id.indexOf(":");
  if (split <= 0 || split === id.length - 1) throw new Error("Invalid native thread ID");
  const agentId = id.slice(0, split);
  const { threads, open, agents } = useStore.getState();
  // A projected sidebar row can have the anchor's id and the active member's agentId.
  const known = [threads[id], open[id]?.summary, row].find((s) => s?.id === id && s.agentId === agentId);
  const summary = known ?? { id, agentId, title: id.slice(split + 1), cwd: null };
  const agentName = agents.find((agent) => agent.id === agentId)?.name ?? agentId;
  return { summary, agentName, group };
}
