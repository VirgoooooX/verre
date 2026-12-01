import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { HandoffGroup } from "~/api/protocol";
import { actions, useStore } from "~/state/store";

import { AgentIcon } from "../AgentIcon";
import { Button } from "../ui/button";
import { AgentMessage, NoticeRow, UserMessage } from "./Items";
import { Timeline } from "./Timeline";
import { ThreadCwdContext } from "./threadContext";
import { foldHandoff, logicalRows } from "./logicalRows";

/** Keep native controls attached to the active session; the logical transcript is a view,
 * never a new synthetic history. All source items remain inspectable in native view. */
export function LogicalTimeline({ threadId, group }: { threadId: string; group: HandoffGroup }) {
  const members = group.members;
  const [combined, setCombined] = useState(true);
  const agents = useStore((s) => s.agents);
  const open = useStore((s) => s.open);
  const summaries = useStore((s) => s.threads);
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const sessions = useMemo(() => members.flatMap((id) => open[id] ? [open[id]!] : []), [members, open]);
  const rows = useMemo(() => logicalRows(sessions), [sessions]);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [rows.length, rows.at(-1)?.item, combined]);

  if (members.length < 2) {
    return (
      <Timeline threadId={threadId} dockRequests />
    );
  }
  const name = (id: string) => agents.find((agent) => id.startsWith(agent.id + ":"))?.name ?? id.split(":")[0];
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="mx-auto flex w-full max-w-(--chat-content-max-width) flex-wrap items-center gap-1.5 px-3 py-1.5 text-xs">
        <Button size="xs" variant={combined ? "outline" : "ghost-muted"} onClick={() => setCombined(true)}>All harnesses</Button>
        <Button size="xs" variant={combined ? "ghost-muted" : "outline"} onClick={() => setCombined(false)}>Native session</Button>
        <span className="text-muted-foreground">{members.length} linked · active {name(group.active)}</span>
      </div>
      {!combined ? <Timeline threadId={group.active} dockRequests /> : (
        <div ref={scroller} data-logical-timeline className="min-h-0 flex-1 overflow-y-auto px-(--workspace-gutter)"
          onScroll={(event) => { const el = event.currentTarget; atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}>
          <div className="mx-auto flex w-full max-w-(--chat-content-max-width) flex-col gap-4 py-4">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span>Combined conversation · tools and approvals stay in native sessions.</span>
              {members.some((id) => open[id]?.hasMore) ? <Button size="xs" variant="outline"
                disabled={members.some((id) => open[id]?.loadingOlder)}
                onClick={() => { atBottom.current = false; void Promise.all(members.map((id) => actions.loadOlder(id))); }}>
                Load older messages
              </Button> : null}
            </div>
            {members.filter((id) => !open[id]).map((id) => (
              <div key={id} className="text-xs text-muted-foreground">
                {name(id)} history not loaded. <Button size="xs" variant="ghost-muted"
                  onClick={() => void actions.openThread(id, true).catch(() => undefined)}>Retry</Button>
              </div>
            ))}
            {rows.map(({ thread, item }, index) => {
              const prior = rows[index - 1];
              const changed = !prior || prior.thread.id !== thread.id;
              const projected = item.type === "user_message" ? foldHandoff(item, members, group.markers) : null;
              return (
                <ThreadCwdContext.Provider key={thread.id + ":" + item.id} value={thread.cwd}>
                  {changed ? (
                    <div className="flex items-center gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
                      <AgentIcon agentId={thread.agentId} className="size-4" />
                      <span>{name(thread.id)}</span>
                      <span className="min-w-0 flex-1 truncate">{summaries[thread.id]?.title ?? thread.title}</span>

                    </div>
                  ) : null}
                  {projected?.folded ? <div className="flex items-center gap-2 text-xs text-muted-foreground"><span className="h-px flex-1 bg-border" />Context handoff · {name(thread.id)}<span className="h-px flex-1 bg-border" /></div> : null}
                  {item.type === "user_message" && projected ? <UserMessage item={projected.item} /> :
                    item.type === "agent_message" ? <AgentMessage item={item} /> :
                    item.type === "notice" ? <NoticeRow item={item} /> : null}
                </ThreadCwdContext.Provider>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
