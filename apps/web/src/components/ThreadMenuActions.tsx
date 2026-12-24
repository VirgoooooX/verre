import { CircleCheckIcon, CircleDotIcon, CopyIcon, PlugIcon, SquareTerminalIcon, Trash2Icon, UnplugIcon } from "lucide-react";
import type { ThreadSummary } from "~/api/types";
import { useT } from "~/i18n";
import { copyThreadAsMarkdown } from "~/lib/exportThread";
import { canonicalBadgeThreadId } from "~/lib/notifications";
import { managementOf, resumeCommand } from "~/lib/sessionManagement";
import { copyText } from "~/lib/utils";
import { actions, useCanManageHost, useIsLocalDesktop, useStore } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import { MenuItem, MenuItemHint, MenuSeparator } from "./ui/overlay";

export function copyThreadMarkdown(thread: ThreadSummary, t: ReturnType<typeof useT>) {
  void copyThreadAsMarkdown(thread)
    .then((result) => {
      if (result === "empty") toast.info(t("thread.empty"));
      else if (result) toast.success(t("common.copied"));
      else toast.error(`${t("thread.copyMarkdown")}: ${t("status.error")}`);
    })
    .catch((error) => toast.error(errorMessage(error)));
}

export function ThreadCopyMarkdownMenuItem({ thread }: { thread: ThreadSummary }) {
  const t = useT();
  return (
    <MenuItem onClick={() => copyThreadMarkdown(thread, t)}>
      <CopyIcon />
      {t("thread.copyMarkdown")}
    </MenuItem>
  );
}

/** Unread is the mark for a thread to come back to: it lists the thread under Active until opened. */
export function ThreadUnreadMenuItem({ thread }: { thread: ThreadSummary }) {
  const t = useT();
  const unread = useStore((s) => !!s.unreadCompleted[canonicalBadgeThreadId(thread.id, s.handoffGroups)]);
  if (thread.parent || thread.archived || thread.internal) return null;
  return (
    <MenuItem onClick={() => (unread ? actions.markSeen(thread.id) : actions.markUnread(thread.id))}>
      {unread ? <CircleCheckIcon /> : <CircleDotIcon />}
      {unread ? t("thread.markRead") : t("thread.markUnread")}
    </MenuItem>
  );
}

/** Hands the session to its agent's own command line: Verre lets go of it first, so only one of
 * them writes the session, then the terminal opens in its folder with the command copied. */
export async function continueInTerminal(thread: ThreadSummary, command: string, cwd: string, t: ReturnType<typeof useT>) {
  if (thread.live && !(await actions.detach(thread.id))) return;
  const copied = await copyText(command);
  await actions.openExternal(cwd, "terminal");
  toast.info(copied ? t("thread.resumeCopied") : command);
}

export function toggleThreadArchive(thread: ThreadSummary, t: ReturnType<typeof useT>) {
  const next = !thread.archived;
  const state = useStore.getState();
  const wasUnread = next && !!state.unreadCompleted[canonicalBadgeThreadId(thread.id, state.handoffGroups)];
  void actions.updateThread(thread.id, { archived: next }).then((ok) => {
    if (ok && next) {
      toast.info(t("thread.archivedToast"), {
        label: t("common.undo"),
        onClick: () =>
          void actions.updateThread(thread.id, { archived: false }).then((restored) => {
            if (restored && wasUnread) actions.restoreUnread(thread.id);
          }),
      });
    }
  });
}

export function ThreadResumeMenuItem({ thread, cwd }: { thread: ThreadSummary; cwd: string | null }) {
  const t = useT();
  const local = useIsLocalDesktop();
  const agents = useStore((s) => s.agents);
  const resume = thread.resumable ? resumeCommand(managementOf(agents, thread.agentId), thread.nativeId) : null;
  if (!resume) return null;
  if (local) {
    if (!cwd) return null;
    return (
      <MenuItem onClick={() => void continueInTerminal(thread, resume, cwd, t)}>
        <SquareTerminalIcon />
        {t("thread.continueInTerminal")}
      </MenuItem>
    );
  }
  return (
    <MenuItem onClick={() => void copyText(resume).then((ok) => (ok ? toast.success(t("common.copied")) : undefined))}>
      <SquareTerminalIcon />
      {t("thread.copyResume")}
    </MenuItem>
  );
}

export function canAttach(thread: ThreadSummary) {
  return !thread.live && thread.resumable && !thread.archived;
}

export function ThreadConnectionMenuItem({ thread: row }: { thread: ThreadSummary }) {
  const t = useT();
  const member = useStore((s) => s.handoffGroups[row.id]?.active ?? row.id);
  const thread = useStore((s) => s.open[member]?.summary ?? s.threads[member] ?? (member === row.id ? row : undefined));
  if (!thread) return null;
  if (thread.live) {
    return (
      <MenuItem onClick={() => void actions.detach(thread.id).then((done) => done && toast.info(t("thread.detached")))}>
        <UnplugIcon />
        {t("thread.detach")}
      </MenuItem>
    );
  }
  if (!canAttach(thread)) return null;
  return (
    <MenuItem onClick={() => void actions.attach(thread.id)}>
      <PlugIcon />
      {t("thread.attach")}
    </MenuItem>
  );
}

export function ThreadDeleteMenuItem({
  thread,
  onDelete,
}: {
  thread: ThreadSummary;
  onDelete: (thread: ThreadSummary) => void;
}) {
  const t = useT();
  const agents = useStore((s) => s.agents);
  const canManageHost = useCanManageHost();
  if (!canManageHost) return null;
  const management = managementOf(agents, thread.agentId);
  const agentName = agents.find((agent) => agent.id === thread.agentId)?.name ?? thread.agentId;
  return (
    <>
      <MenuSeparator />
      <MenuItem destructive disabled={!management.delete} onClick={() => onDelete(thread)}>
        <Trash2Icon />
        <span className="flex min-w-0 flex-col">
          <span className="truncate">{t("thread.delete")}</span>
          {!management.delete ? <MenuItemHint>{t("thread.deleteUnsupported", { agent: agentName })}</MenuItemHint> : null}
        </span>
      </MenuItem>
    </>
  );
}
