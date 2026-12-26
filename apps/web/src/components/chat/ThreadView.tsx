import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ChevronRightIcon,
  CodeIcon,
  CopyIcon,
  CornerDownRightIcon,
  CornerLeftUpIcon,
  DownloadIcon,
  FileDiffIcon,
  FolderGit2Icon,
  FolderOpenIcon,
  GitBranchIcon,
  GitForkIcon,
  LockIcon,
  MessagesSquareIcon,
  MessageCircleQuestionMarkIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  ScrollTextIcon,
  SquareArrowOutUpRightIcon,
  SquareTerminalIcon,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ContentBlock, ConfigOption, ItemOf, SlashCommand, ThreadSummary } from "~/api/types";
import { client } from "~/api/client";
import type { HandoffGroup } from "~/api/protocol";
import { useT } from "~/i18n";
import { basename, tildePath } from "~/lib/format";
import { exportThreadAsMarkdown } from "~/lib/exportThread";
import { formatShortcut, useBinding } from "~/lib/keyboard";
import { cn, copyText } from "~/lib/utils";
import { type OpenThread, actions, useIsLocalDesktop, useStore } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import { AgentIcon } from "../AgentIcon";
import { DeleteThreadDialog } from "../DeleteThreadDialog";
import { useEditedFiles } from "../drawer/ChangesPanel";
import { RightDrawer } from "../RightDrawer";
import { MobileSidebarButton } from "../Shell";
import { isQuickChatFolder } from "../sidebar/Sidebar";
import { ThreadConnectionMenuItem, ThreadCopyMarkdownMenuItem, ThreadDeleteMenuItem, ThreadResumeMenuItem, ThreadUnreadMenuItem, toggleThreadArchive } from "../ThreadMenuActions";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger, Tip } from "../ui/overlay";
import { Badge, Spinner } from "../ui/primitives";
import { useHeaderChromeClass, useIntegratedTitleBar, useWindowDragProps } from "../WindowChrome";
import { RpcFailure } from "~/api/protocol";
import { Composer, insertComposerBlock } from "./Composer";
import { AutomationDraft } from "~/ext/chat/AutomationCard";
import { ProjectIcon } from "~/ext/project/ProjectIcon";
import { RequestItem } from "./Items";
import { SignInCard } from "./NewThread";
import { prepare } from "./optionChoices";
import { sourceLabel } from "./sourceLabel";
import { isPendingRequest } from "./Timeline";
import { LogicalTimeline } from "~/ext/handoff/LogicalTimeline";
import { logicalItemId } from "~/ext/handoff/logicalRows";

let expandChildrenOnLoad = new URLSearchParams(location.search).get("expand") === "children";

const MAX_AUTO_RETRIES = 2;

export function ThreadView({ threadId }: { threadId: string }) {
  const t = useT();
  const thread = useStore((s) => s.open[threadId]);
  const summary = useStore((s) => s.threads[threadId] ?? s.open[threadId]?.summary);
  const [failure, setFailure] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  const [autoRetries, setAutoRetries] = useState(0);
  const [nativeView, setNativeView] = useState(false);
  const [group, setGroup] = useState<HandoffGroup | null>(null);
  const [groupError, setGroupError] = useState("");
  const [choice,setChoice]=useState<string|null>(null);
  const persistedGroup = useStore(s=>s.handoffGroups[threadId]);
  useEffect(()=>{if(persistedGroup)setGroup(persistedGroup);},[persistedGroup]);
  const activeId = group?.active ?? threadId;
  const activeThread = useStore((s) => s.open[activeId]);
  useEffect(() => {
    let cancelled = false;
    client().request("handoff.group", { threadId }).then((value) => {
      if (cancelled) return;
      if (value.anchor !== threadId) {
        const find = useStore.getState().find;
        actions.navigate({ view: "thread", threadId: value.anchor });
        if (find?.threadId === threadId) {
          actions.openFind(value.anchor, find.query, find.target ? logicalItemId(threadId, find.target) : null);
        }
        return;
      }
      setGroup(value); setGroupError("");
    }).catch((error: unknown) => { if (!cancelled) setGroupError(errorMessage(error)); });
    return () => { cancelled = true; };
  }, [threadId, attempt]);
  useEffect(() => {
    if (!group) return;
    const other = group.members.filter((id) => id !== threadId);
    for (const id of other) actions.retain(id);
    return () => { for (const id of other) actions.release(id); };
  }, [group, threadId]);
  const agent = useStore((s) => s.agents.find((a) => a.id === (summary?.agentId ?? threadId.split(":")[0])));

  useEffect(() => {
    setAutoRetries(0);
  }, [threadId]);

  useEffect(() => {
    let active = true;
    setFailure(null);
    actions.retain(threadId);
    actions.openThread(threadId).catch((error: unknown) => {
      if (active) setFailure(error ?? true);
    });
    return () => {
      active = false;
      actions.release(threadId);
    };
  }, [threadId, attempt]);

  const disconnected = failure instanceof RpcFailure && failure.code === "disconnected";
  const retryExhausted = disconnected && autoRetries >= MAX_AUTO_RETRIES;
  const connection = useStore((s) => s.connection);
  useEffect(() => {
    if (!disconnected || connection !== "open") return;
    if (autoRetries < MAX_AUTO_RETRIES) {
      setAutoRetries((n) => n + 1);
      setAttempt((n) => n + 1);
    }
  }, [disconnected, connection, autoRetries]);

  useEffect(() => {
    if (thread) setAutoRetries(0);
  }, [thread]);

  useEffect(() => {
    if (retryExhausted) actions.clearResumedThread(threadId);
  }, [retryExhausted, threadId]);

  const firstChild = useStore((s) => {
    if (!expandChildrenOnLoad) return undefined;
    for (const item of s.open[threadId]?.items ?? []) if (item.type === "tool_call" && item.childThreadIds[0]) return item.childThreadIds[0];
    return undefined;
  });
  const pending = useMemo(() => activeThread?.items.filter(isPendingRequest).sort((a, b) => Number(a.blocking === false) - Number(b.blocking === false)) ?? [], [activeThread?.items]);
  const answering = pending[0]?.body.type === "questions";
  useEffect(() => {
    if (!firstChild || !expandChildrenOnLoad) return;
    expandChildrenOnLoad = false;
    actions.openChildDrawer(firstChild);
  }, [firstChild]);

  const retry = () => {
    setAutoRetries(0);
    setAttempt((n) => n + 1);
  };

  const leaveThread = () => {
    actions.navigate({ view: "empty" }, true);
    if (!window.matchMedia?.("(min-width: 48rem)").matches) {
      useStore.setState({ mobileSidebarOpen: true });
    }
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {summary ? <ThreadHeader thread={activeThread ?? thread} threadId={threadId} activeId={activeId}
          timelineToggle={group && group.members.length > 1 ? {
            native: nativeView,
            toggle: () => {
              const findThread = useStore.getState().find?.threadId;
              if (findThread && group.members.includes(findThread)) actions.closeFind();
              setNativeView((native) => !native);
            },
          } : undefined} /> : <BareHeader loading={!failure} />}
        {failure && !thread ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 px-(--workspace-gutter) text-center text-sm text-muted-foreground">
            {needsAuth(failure) && agent ? (
              <SignInCard agent={agent} onDone={retry} />
            ) : disconnected && !retryExhausted ? (
              <span className="flex items-center gap-2">
                <Spinner className="size-3.5" />
                {t("thread.reconnecting")}
              </span>
            ) : retryExhausted ? (
              <>
                <span className="max-w-md">{t("thread.loadDisconnected")}</span>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button size="sm" variant="outline" onClick={retry}>
                    {t("common.retry")}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={leaveThread}>
                    {t("thread.backToList")}
                  </Button>
                </div>
              </>
            ) : (
              <>
                <span>{t("thread.notFound")}</span>
                {failure instanceof RpcFailure ? <span className="max-w-lg text-center text-xs">{failure.message}</span> : null}
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button size="sm" variant="outline" onClick={retry}>
                    {t("common.retry")}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={leaveThread}>
                    {t("thread.backToList")}
                  </Button>
                </div>
              </>
            )}
          </div>
        ) : (
          <>
            <AutomationDraft value={thread?.summary.resumable && !answering ? (text) => insertComposerBlock(threadId, text) : undefined}>
              <LogicalTimeline key={threadId} threadId={threadId} group={group ?? { anchor: threadId, active: threadId, members: [threadId], markers: [] }} nativeView={nativeView} isPrimary />
            </AutomationDraft>
            <div className="shrink-0 px-(--workspace-gutter) pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
              {thread ? (
                <>
                  {activeThread ? <DockedRequests pending={pending} threadId={activeThread.summary.id} /> : null}
                  {groupError ? <div className="mx-auto mb-2 flex max-w-(--chat-content-max-width) gap-2 text-xs text-destructive">{groupError}<Button size="xs" variant="outline" onClick={() => setAttempt((n) => n + 1)}>Retry</Button></div> : null}
                  <div hidden={answering}>
                    <ThreadComposer root={thread} activeThread={activeThread} group={group} onGroup={setGroup} choice={choice} setChoice={setChoice} />
                  </div>
                </>
              ) : null}
            </div>
          </>
        )}
      </div>
      <RightDrawer threadId={activeId} />
    </div>
  );
}

/** Questions and approvals the agent is waiting on sit above the composer, outside the scroller,
 * so reading back through the thread never hides them. */
function DockedRequests({ pending, threadId }: { pending: ItemOf<"request">[]; threadId: string }) {
  const first = pending[0];
  const question = first?.body.type === "questions";
  const visible = question ? [first] : pending.filter((item) => item.body.type === "permission");

  if (pending.length === 0) return null;
  return (
    <div className={cn("mx-auto flex w-full max-w-(--chat-content-max-width) flex-col gap-2", !question && "mb-2 max-h-[45vh] overflow-y-auto")}>
      {visible.map((item) => (
        <div key={item.id} data-item-id={item.id} data-docked-request>
          <RequestItem item={item} threadId={threadId} />
        </div>
      ))}
    </div>
  );
}

function BareHeader({ loading }: { loading: boolean }) {
  const drag = useWindowDragProps();
  const chromeClass = useHeaderChromeClass("main");
  return (
    <header {...drag} className={cn("flex h-(--workspace-topbar-height) shrink-0 items-center gap-2 px-(--workspace-gutter)", chromeClass)}>
      <MobileSidebarButton />
      {loading ? <Spinner className="size-3.5 text-muted-foreground" /> : null}
    </header>
  );
}

function InlineTitle({ threadId, title, editing, onEditingChange }: { threadId: string; title: string; editing: boolean; onEditingChange: (editing: boolean) => void }) {
  const t = useT();
  const settled = useRef(false);
  useEffect(() => {
    if (editing) settled.current = false;
  }, [editing]);
  const finish = (value: string | null) => {
    if (settled.current) return;
    settled.current = true;
    const next = value?.trim();
    if (next && next !== title) void actions.updateThread(threadId, { title: next });
    onEditingChange(false);
  };
  if (editing) {
    return (
      <input
        autoFocus
        defaultValue={title}
        aria-label={t("thread.renameTitle")}
        data-no-drag
        onFocus={(event) => event.currentTarget.select()}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            finish(event.currentTarget.value);
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            finish(null);
          }
        }}
        onBlur={(event) => finish(event.currentTarget.value)}
        className="-mx-1 h-6 min-w-0 flex-1 rounded-sm bg-transparent px-1 text-sm font-medium text-foreground outline-none ring-2 ring-ring/40"
      />
    );
  }
  return (
    <h1
      data-no-drag
      onDoubleClick={() => onEditingChange(true)}
      title={t("thread.renameDblClick")}
      className="min-w-0 cursor-default truncate text-sm font-medium text-foreground select-none"
    >
      {title}
    </h1>
  );
}

function useChildren(threadId: string) {
  const threads = useStore((s) => s.threads);
  return useMemo(() => Object.values(threads).filter((thread) => thread.parent?.threadId === threadId), [threads, threadId]);
}

function SubSessionsPill({ summary }: { summary: ThreadSummary }) {
  const t = useT();
  const children = useChildren(summary.id);
  const drawer = useStore((s) => s.rightDrawer);
  const count = Math.max(summary.childCount, children.length);
  useEffect(() => {
    if (summary.childCount > 0) {
      void actions.fetchChildren(summary.id).catch(() => undefined);
    }
  }, [summary.id, summary.childCount]);
  if (count === 0) return null;
  const active =
    (drawer?.kind === "children" && drawer.parentId === summary.id) ||
    (drawer?.kind === "child" && children.some((child) => child.id === drawer.threadId));
  const running = children.some((child) => child.status === "running" || child.status === "awaiting_input");
  return (
    <Tip label={t("thread.subSessions", { n: count })}>
      <Button
        size="xs"
        variant="ghost-muted"
        aria-pressed={active}
        className={cn("tabular-nums", active && "bg-accent text-foreground")}
        onClick={() => {
          if (active) actions.closeDrawer();
          else if (count === 1 && children.length === 1) actions.openChildDrawer(children[0]!.id, summary.id);
          else actions.openChildrenDrawer(summary.id);
        }}
      >
        {running ? <Spinner className="size-3 text-info-foreground" /> : <CornerDownRightIcon />}
        {count}
      </Button>
    </Tip>
  );
}

function SidePill({ threadId }: { threadId: string }) {
  const t = useT();
  const count = useStore((s) => (s.open[threadId]?.sideAnswers.length ?? 0) + (s.sideQuestions[threadId]?.length ?? 0));
  const pending = useStore((s) => !!s.sideQuestions[threadId]?.some((entry) => entry.error === null));
  const active = useStore((s) => s.rightDrawer?.kind === "side");
  if (count === 0) return null;
  return (
    <Tip label={t("side.pill", { n: count })}>
      <Button
        size="xs"
        variant="ghost-muted"
        aria-pressed={active}
        aria-label={t("side.pill", { n: count })}
        className={cn("tabular-nums", active && "bg-accent text-foreground")}
        onClick={() => (active ? actions.closeDrawer() : actions.openSideDrawer())}
      >
        {pending ? <Spinner className="size-3 text-info-foreground" /> : <MessageCircleQuestionMarkIcon />}
        {count}
      </Button>
    </Tip>
  );
}

function ChangesPill({ threadId, cwd }: { threadId: string; cwd: string | null }) {
  const t = useT();
  const changesShortcut = formatShortcut(useBinding("changes"));
  const status = useStore((s) => (cwd ? s.gitStatus[cwd] : undefined));
  const edited = useEditedFiles(threadId);
  const active = useStore((s) => s.rightDrawer?.kind === "changes");
  const git = status?.isRepo ? status.files : [];
  const fromGit = git.length > 0;
  const count = fromGit ? git.length : edited.length;
  if (count === 0) return null;
  const additions = fromGit ? git.reduce((sum, file) => sum + (file.additions ?? 0), 0) : edited.reduce((sum, file) => sum + file.additions, 0);
  const deletions = fromGit ? git.reduce((sum, file) => sum + (file.deletions ?? 0), 0) : edited.reduce((sum, file) => sum + file.deletions, 0);
  return (
    <Tip label={changesShortcut ? `${t("changes.pill", { n: count })} · ${changesShortcut}` : t("changes.pill", { n: count })}>
      <Button
        size="xs"
        variant="ghost-muted"
        aria-pressed={active}
        className={cn("tabular-nums", active && "bg-accent text-foreground")}
        onClick={actions.toggleChangesDrawer}
      >
        <FileDiffIcon />
        <span>{count}</span>
        {additions + deletions > 0 ? (
          <span className="font-mono text-[11px] max-sm:hidden">
            <span className="text-diff-addition-foreground">+{additions}</span> <span className="text-diff-deletion-foreground">−{deletions}</span>
          </span>
        ) : null}
      </Button>
    </Tip>
  );
}

function OpenMenu({ cwd }: { cwd: string }) {
  const t = useT();
  return (
    <Menu>
      <Tip label={t("open.menu")}>
        <MenuTrigger render={<Button size="icon-sm" variant="ghost" aria-label={t("open.menu")} />}>
          <SquareArrowOutUpRightIcon />
        </MenuTrigger>
      </Tip>
      <MenuPopup align="end" className="w-52">
        <MenuItem onClick={() => void actions.openExternal(cwd, "editor")}>
          <CodeIcon />
          {t("open.editor")}
        </MenuItem>
        <MenuItem onClick={() => void actions.openExternal(cwd, "terminal")}>
          <SquareTerminalIcon />
          {t("open.terminal")}
        </MenuItem>
        <MenuItem onClick={() => void actions.openExternal(cwd, "folder")}>
          <FolderOpenIcon />
          {t("open.folder")}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

function ThreadHeader({ thread, threadId, activeId, timelineToggle }: {
  thread: OpenThread | undefined;
  threadId: string;
  activeId: string;
  timelineToggle?: { native: boolean; toggle: () => void };
}) {
  const t = useT();
  const rawLogShortcut = formatShortcut(useBinding("rawLog"));
  const summary = useStore((s) => s.threads[threadId] ?? s.open[threadId]?.summary)!;
  const active=useStore(s=>s.threads[activeId]??s.open[activeId]?.summary)??summary;
  const agent = useStore((s) => s.agents.find((a) => a.id === active.agentId));
  const home = useStore((s) => s.app?.homeDir);
  const app = useStore((s) => s.app);
  const projects = useStore((s) => s.projects);
  const parent = useStore((s) => (summary.parent ? s.threads[summary.parent.threadId] : undefined));
  const projectName = useStore((s) => {
    const cwd = summary.cwd?.replace(/[\\/]+$/, "").toLowerCase();
    return cwd ? s.projects.find((project) => project.path.replace(/[\\/]+$/, "").toLowerCase() === cwd)?.name : undefined;
  });
  const local = useIsLocalDesktop();
  const attaching = useStore((s) => !!s.attaching[s.handoffGroups[threadId]?.active ?? threadId]);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const drag = useWindowDragProps();
  const integrated = useIntegratedTitleBar();
  const drawerOpen = useStore((s) => Boolean(s.rightDrawer));
  // Keeps part of the bar draggable beside a long title; an open drawer's header does that itself.
  const grip = integrated && !drawerOpen;
  const chromeClass = useHeaderChromeClass("main");
  const cwd = summary.cwd?.trim() ? summary.cwd : null;
  const quickChat = isQuickChatFolder(cwd, projects, app);
  const branch = useStore((s) => (cwd && !quickChat ? s.gitStatus[cwd]?.branch : null));
  const worktrees = useStore((s) => (cwd && !quickChat ? s.worktrees[cwd] : undefined));
  const currentWorktree = worktrees?.isRepo ? worktrees.worktrees.find((w) => w.isCurrent && !w.isMain) : undefined;
  const idle = active.status === "idle" || active.status === "error";
  const modelOption = thread?.options.find((option) => option.category === "model");
  const model = (modelOption && prepare(modelOption, t).find((choice) => choice.value === modelOption.currentValue)?.label) ?? active.model;
  const source = summary.source !== "verre" ? t("thread.from", { source: sourceLabel(summary, agent?.name, t) }) : null;
  const projectLabel = cwd ? (quickChat ? t("sidebar.quickChats") : (projectName ?? basename(cwd))) : null;

  useEffect(() => {
    if (cwd && !quickChat && idle) {
      void actions.refreshGitStatus(cwd);
      void actions.refreshWorktrees(cwd);
    }
  }, [cwd, quickChat, idle]);

  const where = (
    <span className="flex flex-col gap-0.5 text-xs">
      <span className="flex items-center gap-1.5 font-medium">
        <span>{agent?.name ?? summary.agentId}</span>
        {model ? <span className="text-muted-foreground">· {model}</span> : null}
      </span>
      {branch ? (
        <span className="flex items-center gap-1 text-muted-foreground">
          <GitBranchIcon className="size-3 shrink-0" />
          <span className="font-mono text-[11px]">{branch}</span>
          {currentWorktree ? <span>· {t("worktree.badge")}</span> : null}
        </span>
      ) : null}
      {currentWorktree && worktrees ? (
        <span className="flex items-center gap-1 text-muted-foreground">
          <FolderGit2Icon className="size-3 shrink-0" />
          <span>{t("worktree.mainRepo", { path: tildePath(worktrees.mainRoot, home) })}</span>
        </span>
      ) : null}
      {cwd ? <span className="font-mono text-[11px] break-all text-muted-foreground">{tildePath(cwd, home)}</span> : null}
      {source ? <span className="text-muted-foreground">{source}</span> : null}
    </span>
  );

  return (
    <header {...(editing ? undefined : drag)} className={cn("flex h-(--workspace-topbar-height) shrink-0 items-center gap-2 px-(--workspace-gutter)", chromeClass)}>
      <MobileSidebarButton />
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <Tip label={where}>
          <button
            type="button"
            aria-label={agent?.name ?? summary.agentId}
            className="inline-flex min-w-0 shrink cursor-default items-center gap-1.5 rounded-sm text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <AgentIcon agentId={active.agentId} className="size-3.5 shrink-0" />
            {attaching && !editing ? (
              <Spinner className="size-3 shrink-0" aria-label={t("thread.attaching")} />
            ) : active.live && !editing ? (
              <span className="size-1.5 shrink-0 rounded-full bg-success" aria-label={t("thread.live")} />
            ) : null}
            {projectLabel ? <>{!quickChat?<ProjectIcon path={cwd}/>:null}<span className="max-w-36 truncate">{projectLabel}</span></> : null}
          </button>
        </Tip>
        {projectLabel ? <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground/45" /> : null}
        {summary.parent ? (
          <>
            <button
              type="button"
              onClick={() => actions.navigate({ view: "thread", threadId: summary.parent!.threadId })}
              className="inline-flex min-w-0 max-w-44 shrink cursor-pointer items-center gap-1 rounded-sm text-sm text-muted-foreground hover:text-foreground"
              title={t("thread.openParent")}
            >
              {parent ? <AgentIcon agentId={parent.agentId} className="size-3.5 shrink-0" /> : <CornerLeftUpIcon className="size-3.5 shrink-0" />}
              <span className="truncate">{parent?.title ?? t("thread.parent")}</span>
            </button>
            <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground/45" />
          </>
        ) : null}
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <InlineTitle threadId={threadId} title={summary.title} editing={editing} onEditingChange={setEditing} />
          {summary.pinned && !editing ? <PinIcon className="size-3 shrink-0 text-muted-foreground/70" aria-label={t("thread.pinned")} /> : null}
        </div>
      </div>
      {grip ? <div aria-hidden className="w-16 min-w-0 shrink self-stretch" /> : null}
      <div className="flex shrink-0 items-center gap-1">
        {!active.resumable ? (
          <Tip label={t("thread.readOnlyHint", { agent: agent?.name ?? summary.agentId })}>
            <Badge variant="warning" data-no-drag>
              <LockIcon />
              <span className="max-sm:hidden">{t("thread.readOnly")}</span>
            </Badge>
          </Tip>
        ) : null}
        {summary.archived ? <Badge variant="secondary">{t("sidebar.archived")}</Badge> : null}
        <SidePill threadId={activeId} />
        <SubSessionsPill summary={active} />
        <ChangesPill threadId={threadId} cwd={cwd} />
        {local && cwd ? <OpenMenu cwd={cwd} /> : null}
        <Menu>
          <MenuTrigger render={<Button size="icon-sm" variant="ghost" aria-label={t("thread.more")} />}>
            <MoreHorizontalIcon />
          </MenuTrigger>
          <MenuPopup align="end" className="w-64">
            <MenuItem onClick={() => setEditing(true)}>
              <PencilIcon />
              {t("thread.rename")}
            </MenuItem>
            <MenuItem onClick={() => void actions.updateThread(threadId, { pinned: !summary.pinned })}>
              {summary.pinned ? <PinOffIcon /> : <PinIcon />}
              {summary.pinned ? t("thread.unpin") : t("thread.pin")}
            </MenuItem>
            <ThreadUnreadMenuItem thread={summary} />
            <MenuItem onClick={() => toggleThreadArchive(summary, t)}>
              {summary.archived ? <ArchiveRestoreIcon /> : <ArchiveIcon />}
              {summary.archived ? t("thread.unarchive") : t("thread.archive")}
            </MenuItem>
            <ThreadResumeMenuItem thread={active} cwd={cwd} />
            {agent?.capabilities.fork.whole && active.resumable ? (
              <MenuItem disabled={!idle} onClick={() => void actions.forkThread(activeId)}>
                <GitForkIcon />
                {t("thread.fork")}
              </MenuItem>
            ) : null}
            {timelineToggle ? (
              <MenuItem onClick={timelineToggle.toggle}>
                <MessagesSquareIcon />
                {t(timelineToggle.native ? "handoff.viewCombined" : "handoff.viewNative")}
              </MenuItem>
            ) : null}
            <MenuItem onClick={actions.openRawDrawer}>
              <ScrollTextIcon />
              {t("thread.rawLog")}
              {rawLogShortcut ? <kbd className="ms-auto font-sans text-xs text-muted-foreground">{rawLogShortcut}</kbd> : null}
            </MenuItem>
            {parent ? (
              <MenuItem onClick={() => actions.navigate({ view: "thread", threadId: parent.id })}>
                <CornerLeftUpIcon />
                <span className="min-w-0 truncate">{t("thread.openParent")}</span>
              </MenuItem>
            ) : null}
            <MenuSeparator />
            {thread && thread.items.length > 0 ? (
              <>
                <ThreadCopyMarkdownMenuItem thread={summary} />
                <MenuItem
                  onClick={() => {
                    void exportThreadAsMarkdown(active, agent?.name ?? active.agentId).catch((error) => toast.error(errorMessage(error)));
                  }}
                >
                  <DownloadIcon />
                  {t("thread.exportMarkdown")}
                </MenuItem>
                <MenuSeparator />
              </>
            ) : null}
            <MenuItem onClick={() => void copyText(active.nativeId).then(() => toast.success(t("common.copied")))}>
              <CopyIcon />
              {t("thread.copyId")}
            </MenuItem>
            {cwd ? (
              <MenuItem onClick={() => void copyText(cwd).then(() => toast.success(t("common.copied")))}>
                <CopyIcon />
                {t("open.copyPath")}
              </MenuItem>
            ) : null}
            <ThreadConnectionMenuItem thread={active} />
            <ThreadDeleteMenuItem thread={summary} onDelete={() => setDeleting(true)} />
            {cwd || source ? (
              <>
                <MenuSeparator />
                <div className="flex flex-col gap-0.5 px-2 py-1.5 text-xs text-muted-foreground">
                  {source ? <span>{source}</span> : null}
                  {cwd ? <span className="font-mono text-[11px] break-all text-muted-foreground/80">{tildePath(cwd, home)}</span> : null}
                </div>
              </>
            ) : null}
          </MenuPopup>
        </Menu>
      </div>
      {deleting ? <DeleteThreadDialog thread={summary} onOpenChange={setDeleting} /> : null}
    </header>
  );
}

function ThreadComposer({ root, activeThread, group, onGroup, choice, setChoice }: {
  root: OpenThread; activeThread: OpenThread | undefined; group: HandoffGroup | null;
  onGroup: (group: HandoffGroup) => void;
  choice:string|null; setChoice:(id:string|null)=>void;
}) {
  const t = useT();
  const summary = root.summary;
  const activeId = group?.active ?? summary.id;
  const active = activeThread?.summary ?? (activeId === summary.id ? summary : undefined);
  const agents = useStore((s) => s.agents);
  const settings = useStore((s) => s.settings);
  const open = useStore((s) => s.open);
  const summaries = useStore((s) => s.threads);
  const agentId = choice ?? active?.agentId ?? summary.agentId;
  const agent = agents.find((a) => a.id === agentId);
  const priorTargetId = [...(group?.members ?? [summary.id])].reverse().find(id=>id.startsWith(agentId+":"));
  const priorTarget = priorTargetId ? summaries[priorTargetId] ?? open[priorTargetId]?.summary : undefined;
  const replacingReadonly = priorTarget?.resumable === false;
  const targetId = replacingReadonly ? undefined : priorTargetId;
  const target = targetId ? open[targetId] : undefined;
  const switching = replacingReadonly || agentId !== (active?.agentId ?? summary.agentId);
  const [loaded, setLoaded] = useState<ConfigOption[]>([]);
  const [catalogFor,setCatalogFor]=useState<string|null>(null);
  const savedPending=useRef<Record<string,Record<string,string>>>({});
  const [loadedCommands, setLoadedCommands] = useState<SlashCommand[]>([]);
  const [overrides, setOverrides] = useState<Record<string,string>>({});
  const [configured, setConfigured] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [optionError, setOptionError] = useState("");
  const [optionAttempt, setOptionAttempt] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [signIn, setSignIn] = useState(false);
  const running = (group?.members ?? [summary.id]).some((id) => {
    const status = summaries[id]?.status ?? open[id]?.summary.status;
    return status === "running" || status === "awaiting_input" || open[id]?.compacting;
  });
  const activeRunning = active?.status === "running" || active?.status === "awaiting_input";
  const queued = (group?.members ?? [summary.id]).some((id) => !!open[id]?.queue.length);
  const eligible = agents.filter((a) => a.id === active?.agentId || (a.installed && !a.error && settings?.agents[a.id]?.enabled !== false));
  const requestSeq = useRef(0);
  const refreshSeq = useRef(0);
  const lastOptionAttempt=useRef(0);
  useEffect(() => {
    const seq = ++requestSeq.current;
    refreshSeq.current++;
    const explicit=optionAttempt!==lastOptionAttempt.current;
    lastOptionAttempt.current=optionAttempt;
    const pending = savedPending.current[agentId] ?? {};
    setOverrides(pending); setConfigured({}); setLoaded([]); setLoadedCommands([]); setOptionError(""); setLoading(false); setRefreshing(false); setSignIn(false);
    if (!agent || agent.auth.state === "required" || !summary.cwd) {setCatalogFor(agentId);return;}
    // Existing session commands arrive through native event updates. Discover missing catalogs.
    if (!switching && !explicit && activeThread?.commands.length && activeThread?.options.length) {setCatalogFor(agentId);return;}
    setLoading(true);
    const context = { agentId, cwd: summary.cwd, prepare: agentId === "antigravity" ? explicit : switching || explicit };
    client().request("agents.options", context)
      .then(async (result) => {
        if (requestSeq.current !== seq) return;
        const model = result.options.find((option) => option.category === "model");
        const value = model && (pending[model.id] ?? (!targetId ? result.defaults?.[model.id] : undefined));
        if (switching && model && value && value !== model.currentValue && model.choices.some((choice) => choice.value === value)) {
          result = await client().request("agents.options", { ...context, selected: { [model.id]: value } });
          if (requestSeq.current !== seq) return;
        }
        setLoaded(result.options); setLoadedCommands(result.commands);
        if (switching && !targetId) setConfigured(result.defaults ?? {});
        if (result.needsSession && switching) setOptionError("Load native model and command options before switching.");
      })
      .catch((error: unknown) => { if (requestSeq.current === seq) setOptionError(errorMessage(error)); })
      .finally(() => { if (requestSeq.current === seq) {setLoading(false);setCatalogFor(agentId);} });
    return () => { requestSeq.current++; };
  }, [agentId, switching, summary.cwd, targetId, optionAttempt]);
  const refreshOptions = () => {
    if (!agent || agent.auth.state === "required" || !summary.cwd || loading || refreshing) return;
    const seq = ++refreshSeq.current;
    setRefreshing(true);
    setOptionError("");
    const context = { agentId, cwd: summary.cwd, prepare: true };
    client().request("agents.options", context)
      .then(async (result) => {
        if (refreshSeq.current !== seq) return;
        const model = result.options.find((option) => option.category === "model");
        const value = model && (overrides[model.id] ?? (!targetId ? result.defaults?.[model.id] : undefined));
        if (switching && model && value && value !== model.currentValue && model.choices.some((choice) => choice.value === value)) {
          result = await client().request("agents.options", { ...context, selected: { [model.id]: value } });
          if (refreshSeq.current !== seq) return;
        }
        setLoaded(result.options);
        setLoadedCommands(result.commands);
        if (switching && !targetId) setConfigured(result.defaults ?? {});
      })
      .catch((error: unknown) => {
        if (refreshSeq.current === seq) toast.error(errorMessage(error));
      })
      .finally(() => {
        if (refreshSeq.current === seq) setRefreshing(false);
      });
  };
  const modelChanged = Object.keys(overrides).some(id=>(target?.options??loaded).find(o=>o.id===id)?.category==="model");
  const baseOptions = switching
    ? (target?.options.length && !modelChanged ? target.options : loaded.length ? loaded : target?.options ?? [])
    : (activeThread?.options.length ? (loaded.length ? mergeRefreshedModels(activeThread.options, loaded) : activeThread.options) : loaded);
  const options = baseOptions.map((option) => {
    const value = overrides[option.id] ?? configured[option.id];
    return value && option.choices.some((choice) => choice.value === value) ? { ...option, currentValue: value } : option;
  });
  const commands = [...new Map([...(switching ? target?.commands ?? [] : activeThread?.commands ?? []), ...loadedCommands].map(c=>[c.name,c])).values()];
  const sideQuestion = !switching && !!agent?.capabilities.sideQuestion && !!active?.resumable && !commands.some(c=>c.name==="btw");
  const needsSignIn = agent && (signIn || agent.auth.state === "required") && agent.auth.methods.length > 0;
  const readOnly = !agent || !summary.cwd || (!switching && !active?.resumable);
  const canSwitch = !!group && !!summary.cwd && !running && !queued && !submitting;
  const blocked = loading||catalogFor!==agentId ? "Loading native options" : !group ? "Loading conversation…" : switching && (!canSwitch || loading || !!optionError) ? "Wait until the selected harness is ready" : !switching && !activeThread ? "Loading native session…" : null;
  return <>
    {needsSignIn ? <SignInCard agent={agent} onDone={() => {setSignIn(false);setOptionAttempt(n=>n+1);}} /> : null}
    <Composer
      draftKey={summary.id}
      agentName={agent?.name ?? agentId}
      usage={!switching && active?.resumable ? activeThread?.usage : null}
      conversation={active}
      nativeThreadId={!switching && active?.resumable ? activeId : undefined}
      switchingHarness={switching}
      pickerAgents={eligible}
      pickerDisabled={!canSwitch}
      pickerLoading={loading||catalogFor!==agentId}
      pickerRefreshing={refreshing}
      onRefreshOptions={refreshOptions}
      onAgentChange={id=>{savedPending.current[agentId]=overrides;setChoice(id);}}
      cwd={summary.cwd}
      nativeOutgoing={!switching && group?.members.length === 1 && activeId === summary.id && Object.keys(overrides).length === 0}
      options={options}
      commands={sideQuestion ? [...commands,{name:"btw",description:t("side.command"),inputHint:null}] : commands}
      onDiscoverCommands={()=>{if(!loading)setOptionAttempt(n=>n+1);}}
      queue={activeThread?.queue ?? []}
      onCancelQueued={(id)=>void actions.cancelQueued(activeId,id)}
      onOptionChange={(id,value)=>{
        const option=options.find(o=>o.id===id);
        if(!option||!option.choices.some(c=>c.value===value))return;
        if (!switching && activeThread?.options.some(o=>o.id===id)) {
          setLoading(true);
          void actions.setOption(activeId,id,value).finally(()=>setLoading(false));return;
        }
        setOverrides(prev=>({...prev,[id]:value}));
        if (option.category === "model" && summary.cwd) {
          const seq=++requestSeq.current;setLoading(true);setOptionError("");
          client().request("agents.options",{agentId,cwd:summary.cwd,selected:{[id]:value},prepare:true})
            .then(result=>{if(requestSeq.current===seq){
              if(result.needsSession||result.options.find(o=>o.id===id)?.currentValue!==value)throw new Error("Selected model is unavailable");
              setLoaded(result.options);setLoadedCommands(result.commands);
              if (switching && !targetId) setConfigured(result.defaults ?? {});
              setOverrides(prev=>Object.fromEntries(Object.entries(prev).filter(([key,v])=>result.options.some(o=>o.id===key&&o.category!=="thought_level"&&o.choices.some(c=>c.value===v)))));
            }})
            .catch((err:unknown)=>{if(requestSeq.current===seq)setOptionError(errorMessage(err));})
            .finally(()=>{if(requestSeq.current===seq)setLoading(false);});
        }
      }}
      onSubmit={async content=>{
        if (!group) throw new Error("Conversation is loading");
        const question=sideQuestion?sideQuestionOf(content):null;
        if(question!==null){if(content.some(b=>b.type==="image"))throw new Error(t("side.textOnly"));actions.openSideDrawer();if(question)actions.askSide(activeId,question);return;}
        setSubmitting(true);
        try {
          if(switching || group.members.length>1){
            const validated=Object.fromEntries(Object.entries(overrides).filter(([id,v])=>options.some(o=>o.id===id&&o.choices.some(c=>c.value===v))));
            const result=await actions.handoffTurn(group.anchor,agentId,content,validated);
            delete savedPending.current[agentId];onGroup(result.group);setChoice(null);
            if(result.omitted)toast.info(t("handoff.omitted", { n: result.omitted }));
          } else {
            for(const [id,value] of Object.entries(overrides)) {
              if(!options.some(o=>o.id===id&&o.choices.some(c=>c.value===value)))continue;
              if(!await actions.setOption(activeId,id,value))throw new Error("Could not apply selected option");
            }
            await actions.send(activeId,content,summary.id);
          }
        }catch(error){if(needsAuth(error))setSignIn(true);throw error;}finally{setSubmitting(false);}
      }}
      onStop={()=>void actions.interrupt(activeId)}
      running={!!activeRunning}
      midTurnInput={!switching && agent?.capabilities.midTurnInput}
      imageInput={agent?.capabilities.imageInput ?? false}
      readOnly={readOnly}
      sendBlocked={blocked}
      placeholder={readOnly?t("composer.readOnly"):t("composer.placeholder",{agent:agent?.name??agentId})}
      agent={agent}
      leading={<>
        {!loading && (!commands.length || optionError)?<Button size="xs" variant="ghost-muted" title={optionError||"Discover native commands and skills"} onClick={()=>setOptionAttempt(n=>n+1)}>Load /</Button>:null}
      </>}
      switchHint={switching?(replacingReadonly?"Continue here with a new native session; original history is read-only.":(agents.find(a=>a.id===active?.agentId)?.name??active?.agentId??summary.agentId)+" → "+(agent?.name??agentId)+" · "+t("handoff.scope")):undefined}
      pickerError={optionError||undefined}
      autoFocus
    />
  </>;
}

function mergeRefreshedModels(current: ConfigOption[], fresh: ConfigOption[]): ConfigOption[] {
  const freshModel = fresh.find((option) => option.category === "model" && option.choices.length > 0);
  if (!freshModel) return current;
  return current.map((option) => {
    if (option.id !== freshModel.id || option.category !== "model") return option;
    const choices = [...freshModel.choices];
    if (option.currentValue && !choices.some((choice) => choice.value === option.currentValue)) {
      const existing = option.choices.find((choice) => choice.value === option.currentValue);
      if (existing) choices.push(existing);
    }
    return { ...option, choices };
  });
}

/** The question behind `/btw`, or null for any other message. */
function sideQuestionOf(content: ContentBlock[]) {
  const text = content.find((block) => block.type === "text")?.text ?? "";
  return /^\/btw(?=\s|$)\s*([\s\S]*)$/.exec(text.trim())?.[1] ?? null;
}

function needsAuth(error: unknown) {
  return error instanceof RpcFailure && (error.code === "auth_required" || /authenticat/i.test(error.message));
}
