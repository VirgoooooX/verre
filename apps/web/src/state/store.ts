import { addAttachment, attachmentBlock, AttachmentError, readAttachment, removeAttachment } from "~/api/attachments";
import { create } from "zustand";
import { clearArtifactGrants, refreshArtifactGrants } from "~/ext/chat/artifactAccess";
import { invalidateHostImages } from "~/ext/chat/inlineImageResource";
import { authApi, client } from "~/api/client";
import { type AgentUpdateInfo, type ConnectionStatus, type HandoffGroup, RpcFailure } from "~/api/protocol";
import { getSession, pairedDraftStorageKey } from "~/api/session";
import type {
  AgentInfo,
  AppInfo,
  ConfigOption,
  ContentBlock,
  GitStatusResult,
  Item,
  OpenTarget,
  Project,
  QueuedMessage,
  RemoteStatus,
  StorageStatus,
  RequestResolution,
  RewindFilesResult,
  ServerEvent,
  Settings,
  SideAnswer,
  SlashCommand,
  ThreadEvent,
  ThreadOpenResult,
  ThreadSummary,
  ThreadUsage,
  UpdateCheckResult,
  WorktreesResult,
} from "~/api/types";
import { clearLiveSpeed, observeLiveSpeed, pauseLiveSpeed } from "~/ext/answer-stats/liveSpeed";
import { translate } from "~/i18n";
import { getDesktopChrome, subscribeDesktopChrome } from "~/lib/desktopChrome";
import { basename, normalizePathKey } from "~/lib/format";
import { syncPush } from "~/lib/push";
import { insertBlock } from "~/lib/quote";
import { randomId } from "~/lib/utils";
import {
  type NotificationKind,
  canonicalBadgeThreadId,
  computeBadgeCount,
  hasPopup,
  hasSound,
  playNotificationChime,
  resolvedNotificationSettings,
  setBrowserBadge,
  unlockNotificationAudio,
} from "~/lib/notifications";
import { connectPrefs, type Filters, flushPrefs, getPrefs, getStoredUnreadCompleted, type PrefsData, resolvedLanguage, sanitizeFilters, savePrefs, saveUnreadCompleted, setSidebarCollapsed, usePrefs } from "./prefs";
import { type DraftAttachment, joinDrafts, keepRecentDrafts, MAX_LOCAL_DRAFT_BYTES, MAX_LOCAL_DRAFTS, MAX_LOCAL_DRAFTS_TOTAL_BYTES, readStoredDraft, storeDraft, type StoredDraft as DraftRecord, storedEntryBytes } from "./draftStorage";
import { omittedBody } from "~/components/chat/subagent";
import { forgetQuestionProgress } from "~/components/chat/questionProgress";
import { hasUnseenFailure, isBusy, needsThreadAttention, threadAttention } from "./threadState";
import { errorMessage, toast } from "./toast";

export { hasUnseenFailure, needsThreadAttention, threadAttention };

interface HistoryPage {
  items: Item[];
  hasMore: boolean;
}

export interface OpenThread {
  history?: HistoryPage;
  loadingNewer?: boolean;
  summary: ThreadSummary;
  items: Item[];
  hasMore: boolean;
  seq: number;
  options: ConfigOption[];
  commands: SlashCommand[];
  usage: ThreadUsage;
  queue: QueuedMessage[];
  compacting: boolean;
  sideAnswers: SideAnswer[];
  scrollSignal: number;
  holdScrollForSend?: boolean;
  loadingOlder: boolean;
}

interface Draft {
  text: string;
  attachments: DraftAttachment[];
  mentioned: string[];
  branch?: PendingBranch;
}

/** A message that left the composer and has not reached its agent yet. */
export interface Outgoing {
  id: string;
  draft: Draft;
  since: number;
  /** `delivered` messages stay until the agent reports them as part of the thread. */
  stage: "uploading" | "requested" | "delivered";
  /** The agent has to start first. */
  starting: boolean;
  /** The last user message before this one, or null when a running turn or the queue takes it. */
  after: number | null;
}

interface SendAttempt {
  id: string;
  target: string;
  restored?: boolean;
}

type StoredDraft = DraftRecord<SendAttempt>;

/** Why the composer warns about a draft: it will not survive a restart, or some images did not. */
export type DraftNotice = "notKept" | "imagesLost";

export const emptyDraft: Draft = { text: "", attachments: [], mentioned: [] };

export function newDraftKey(cwd: string | null, draftId?: string) {
  if (draftId) return `branch/${draftId}`;
  const path = normalizePathKey(cwd);
  return path ? `new/${path}` : "new";
}

const isFinalRejection = (error: unknown): error is AttachmentError =>
  error instanceof AttachmentError && (error.reason === "tooLarge" || error.reason === "notImage");

export function attachmentErrorMessage(error: unknown) {
  const keys = { tooLarge: "composer.imageTooLarge", notImage: "composer.imageType", network: "composer.imageUpload" } as const;
  if (!(error instanceof AttachmentError) || !(error.reason in keys)) return errorMessage(error);
  return translate(resolvedLanguage(usePrefs.getState().language), keys[error.reason as keyof typeof keys]);
}

let attachmentSeq = 0;
export const nextAttachmentId = () => ++attachmentSeq;

let sideQuestionSeq = 0;

export type Route =
  | { view: "empty" }
  | { view: "thread"; threadId: string }
  | { view: "new"; projectPath: string | null; agentId: string | null; draftId?: string }
  | { view: "settings"; section: SettingsSection };

export type SettingsSection = "general" | "threads" | "appearance" | "notifications" | "keyboard" | "agents" | "remote" | "storage" | "about";

export const SETTINGS_SECTIONS: readonly SettingsSection[] = ["general", "threads", "appearance", "notifications", "keyboard", "agents", "remote", "storage", "about"];

export type RightDrawer =
  | { kind: "raw" }
  | { kind: "changes" }
  | { kind: "children"; parentId: string }
  | { kind: "child"; threadId: string; fromParentId?: string }
  | { kind: "preview"; cwd: string; path: string; line?: number }
  | { kind: "side" };

/** Find within the primary thread view. Opened by Ctrl+F or a search result. */
export interface ThreadFind {
  threadId: string;
  query: string;
  /** Message to land on first, from a search result. */
  target: string | null;
  /** Bumped by each open so an already open bar refocuses and selects its query. */
  focus: number;
}

/** A side question without an answer. The core keeps the answered ones. */
export interface SideQuestion {
  id: number;
  question: string;
  /** Null while the agent is answering. */
  error: string | null;
}

export interface PendingBranch {
  sourceThreadId: string;
  sourceTitle: string;
  sourceAgentId: string;
  mode: "fork" | "edit";
  context: string;
  itemCount: number;
  omittedCount: number;
}

export interface LightboxImage {
  src: string;
  alt?: string;
  filename?: string;
  revokeOnClose?: boolean;
  /** Host preview URLs are scoped to the current image access epoch. */
  hostImageEpoch?: number;
  originalSource?: Extract<import("~/ext/chat/imageSource").ImageSource, {kind: "host"}>;
}

interface State {
  connection: ConnectionStatus;
  /** A release request the server refused because the thread still has background processes. */
  detachPrompt: { threadId: string; message: string } | null;
  app: AppInfo | null;
  agents: AgentInfo[];
  agentsLoading: boolean;
  agentUpdates: Record<string, AgentUpdateInfo>;
  checkingAgentUpdates: boolean;
  updatingAgents: Record<string, boolean>;
  /** Bumped when the core finds an agent now offers other options than it returned from cache. */
  optionsRevision: Record<string, number>;
  projects: Project[];
  settings: Settings | null;
  threads: Record<string, ThreadSummary>;
  threadsLoaded: boolean;
  handoffGroups: Record<string,HandoffGroup>;
  /** Threads whose session is being resumed on request. */
  attaching: Record<string, true>;
  open: Record<string, OpenThread>;
  remote: RemoteStatus | null;
  storage: StorageStatus | null;
  route: Route;
  filters: Filters;
  projectExpanded: Record<string, boolean>;
  rightDrawer: RightDrawer | null;
  lightbox: LightboxImage | null;
  paletteOpen: boolean;
  find: ThreadFind | null;
  mobileSidebarOpen: boolean;
  drafts: Record<string, Draft>;
  outgoing: Record<string, Outgoing>;
  unconfirmedDrafts: Record<string, boolean>;
  draftNotices: Record<string, DraftNotice>;
  sideQuestions: Record<string, SideQuestion[]>;
  /** Unsent text in each thread's side question box. */
  sideDrafts: Record<string, string>;
  authLost: boolean;
  /** Cursor of the newest-first list; null when everything is loaded. */
  threadsCursor: string | null;
  /** Per project: undefined = not paged yet, null = all of it loaded, string = more after this. */
  projectCursors: Record<string, string | null>;
  loadingMore: boolean;
  /** Threads that finished while the user was looking elsewhere; cleared when the thread is opened. */
  unreadCompleted: Record<string, boolean>;
  /** Read-only Git summary per working directory, fetched when a thread opens or a turn ends. */
  gitStatus: Record<string, GitStatusResult>;
  gitStatusErrors: Record<string, string>;
  /** Read-only list of Git worktrees per working directory. */
  worktrees: Record<string, WorktreesResult>;
  updateCheck: UpdateCheckResult | null;
  updateChecking: boolean;
  updateInstalling: boolean;
  updateConfirm: string | null;
  updateProgress: { stage: string; downloadedBytes: number; totalBytes: number | null; done: boolean; error: string | null } | null;
}

export function routeFromLocation(): Route {
  const path = location.pathname.replace(/\/+$/, "");
  const query = new URLSearchParams(location.search);
  const thread = /^\/t\/(.+)$/.exec(path);
  if (thread) return { view: "thread", threadId: decodeURIComponent(thread[1]!) };
  if (path === "/new") {
    const draftId = query.get("branch");
    return {
      view: "new", projectPath: query.get("project"), agentId: query.get("agent"),
      ...(draftId && /^[a-f0-9]{32}$/.test(draftId) ? { draftId } : {}),
    };
  }
  const settings = /^\/settings(?:\/(\w+))?$/.exec(path);
  if (settings) {
    const section = (settings[1] ?? "general") as SettingsSection;
    return { view: "settings", section: SETTINGS_SECTIONS.includes(section) ? section : "general" };
  }
  return { view: "empty" };
}

function routeToUrl(route: Route) {
  const keep = new URLSearchParams(location.search);
  for (const key of ["project", "agent", "branch"]) keep.delete(key);
  let path = "/";
  if (route.view === "thread") path = `/t/${encodeURIComponent(route.threadId)}`;
  if (route.view === "settings") path = `/settings/${route.section}`;
  if (route.view === "new") {
    path = "/new";
    if (route.projectPath) keep.set("project", route.projectPath);
    if (route.agentId) keep.set("agent", route.agentId);
    if (route.draftId) keep.set("branch", route.draftId);
  }
  const search = keep.toString();
  return `${path}${search ? `?${search}` : ""}`;
}

interface DesktopRecovery {
  threadId: string | null;
  drafts: Record<string, StoredDraft>;
}

let recovery: DesktopRecovery | undefined;
let saving = Promise.resolve();
let saveTimer: ReturnType<typeof setTimeout> | undefined;

function saveRecovery(immediate = false) {
  clearTimeout(saveTimer);
  const flush = () => {
    saveTimer = undefined;
    saving = saving.then(async () => {
      await window.__TAURI_INTERNALS__!.invoke!("desktop_recovery", { update: recovery });
    }).catch((error) => toast.error(errorMessage(error)));
  };
  if (immediate) flush();
  else saveTimer = setTimeout(flush, 350);
}

function normalizeDesktopRecovery(raw: unknown): DesktopRecovery | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const threadId = typeof record.threadId === "string" && record.threadId.trim() ? record.threadId : null;
  const drafts = record.drafts && typeof record.drafts === "object" && !Array.isArray(record.drafts)
    ? (record.drafts as Record<string, StoredDraft>)
    : {};
  return { threadId, drafts };
}

export async function loadDesktopRecovery() {
  if (!getDesktopChrome().embeddedCore || !window.__TAURI_INTERNALS__?.invoke) return;
  try {
    const raw = await window.__TAURI_INTERNALS__.invoke("desktop_recovery", { update: null });
    const saved = normalizeDesktopRecovery(raw);
    recovery = saved ?? { threadId: storedLastThread(), drafts: {} };
    if (!saved) {
      try {
        const drafts = JSON.parse(localStorage.getItem(LOCAL_DRAFTS_KEY) ?? "{}");
        if (drafts && typeof drafts === "object" && !Array.isArray(drafts)) recovery.drafts = drafts;
      } catch {
        recovery.drafts = {};
      }
    }
    const route = launchRoute();
    set({ route });
    const flush = () => { if (saveTimer) saveRecovery(true); };
    window.addEventListener("beforeunload", flush);
    window.addEventListener("pagehide", flush);
    window.addEventListener("blur", flush);
    if (!saved && (recovery.threadId || Object.keys(recovery.drafts).length)) {
      await window.__TAURI_INTERNALS__.invoke("desktop_recovery", { update: recovery });
      try {
        localStorage.removeItem(LOCAL_DRAFTS_KEY);
        localStorage.removeItem(LAST_THREAD_KEY);
      } catch {
        // The desktop copy is already durable.
      }
    }
  } catch (error) {
    toast.error(errorMessage(error));
    set({ route: launchRoute() });
  }
}

const LAST_THREAD_KEY = "verre:last-thread";
/** The thread reopened at launch until it has loaded once. */
let resumedThreadId: string | null = null;
/** Set when the app launched in a hidden window; the thread is reopened once someone looks, so a
 * login launch does not wake its agent. */
let deferredResume: string | null = null;

function storedLastThread() {
  try {
    return localStorage.getItem(LAST_THREAD_KEY);
  } catch {
    return null;
  }
}

/** A launch at the root reopens the thread this browser had open last. The fragment stays: the
 * sign-in token and pairing code are read from it after the store is created. */
function launchRoute(): Route {
  const route = routeFromLocation();
  const last = recovery ? recovery.threadId : storedLastThread();
  if (route.view !== "empty" || !last) return route;
  if (document.hidden) {
    deferredResume = last;
    document.addEventListener("visibilitychange", resumeDeferred);
    return route;
  }
  resumedThreadId = last;
  const resumed: Route = { view: "thread", threadId: last };
  history.replaceState(null, "", `${routeToUrl(resumed)}${location.hash}`);
  return resumed;
}

function resumeDeferred() {
  if (document.hidden) return;
  document.removeEventListener("visibilitychange", resumeDeferred);
  const threadId = deferredResume;
  deferredResume = null;
  if (!threadId || get().route.view !== "empty") return;
  resumedThreadId = threadId;
  actions.navigate({ view: "thread", threadId }, true);
}

function rememberRoute(route: Route) {
  deferredResume = null;
  if (route.view === "settings") return;
  const threadId = route.view === "thread" ? route.threadId : null;
  if (resumedThreadId !== threadId) resumedThreadId = null;
  if (recovery) {
    recovery.threadId = threadId;
    saveRecovery(true);
    return;
  }
  try {
    if (threadId) localStorage.setItem(LAST_THREAD_KEY, threadId);
    else localStorage.removeItem(LAST_THREAD_KEY);
  } catch {
    // Without persistent storage every launch starts at the start page.
  }
}

/** A thread reopened at launch that no longer exists gives way to the start page without an error. */
function abandonResume(threadId: string, error: unknown) {
  if (resumedThreadId !== threadId || !(error instanceof RpcFailure && error.code === "not_found")) return false;
  resumedThreadId = null;
  const route = get().route;
  if (route.view === "thread" && route.threadId === threadId) actions.navigate({ view: "empty" }, true);
  return true;
}

function initialDrawer(panel: string | null): RightDrawer | null {
  if (panel === "raw") return { kind: "raw" };
  if (panel === "changes") return { kind: "changes" };
  return null;
}

export const useStore = create<State>(() => ({
  connection: "connecting",
  detachPrompt: null,
  app: null,
  agents: [],
  agentsLoading: true,
  agentUpdates: {},
  checkingAgentUpdates: false,
  updatingAgents: {},
  optionsRevision: {},
  projects: [],
  settings: null,
  threads: {},
  threadsLoaded: false,
  handoffGroups: {},
  attaching: {},
  open: {},
  remote: null,
  storage: null,
  route: getDesktopChrome().embeddedCore ? routeFromLocation() : launchRoute(),
  filters: sanitizeFilters(getPrefs().filters),
  projectExpanded: getPrefs().projectExpanded ?? {},
  rightDrawer: initialDrawer(new URLSearchParams(location.search).get("panel")),
  lightbox: null,
  paletteOpen: new URLSearchParams(location.search).get("palette") === "1",
  find: null,
  mobileSidebarOpen: new URLSearchParams(location.search).get("sidebar") === "1",
  drafts: {},
  outgoing: {},
  unconfirmedDrafts: {},
  draftNotices: {},
  sideQuestions: {},
  sideDrafts: {},
  authLost: false,
  threadsCursor: null,
  projectCursors: {},
  loadingMore: false,
  unreadCompleted: getStoredUnreadCompleted(),
  gitStatus: {},
  gitStatusErrors: {},
  worktrees: {},
  updateCheck: null,
  updateChecking: false,
  updateInstalling: false,
  updateConfirm: null,
  updateProgress: null,
}));

const set = useStore.setState;
const get = useStore.getState;

export function timelineThread(thread: OpenThread | undefined) {
  return thread?.history ? { ...thread, ...thread.history } : thread;
}

function sortItems(items: Item[]) {
  return items.sort((a, b) => a.ordinal - b.ordinal);
}

function upsertItem(items: Item[], item: Item) {
  const index = items.findIndex((existing) => existing.id === item.id);
  if (index < 0) return sortItems([...items, item]);
  const next = items.slice();
  next[index] = item;
  return next;
}

/** Items per history request. Tool bodies stay behind (`collapsed`), so a page is small. */
const HISTORY_PAGE = 500;
/** Loaded items per thread. Past the limit older pages open a detached window over history. */
const MAX_LOADED = 4000;
const MAX_WINDOW = MAX_LOADED - HISTORY_PAGE;

/** Tool bodies read at once. The core refuses every request past its limit per connection, so a file
 * edited hundreds of times must not use it up. */
const TOOL_BODY_READS = 4;
let activeToolBodyReads = 0;
const waitingToolBodyReads: (() => void)[] = [];
function readToolBodyBounded<T>(read: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      activeToolBodyReads++;
      void read().then(resolve, reject).finally(() => {
        activeToolBodyReads--;
        waitingToolBodyReads.shift()?.();
      });
    };
    if (activeToolBodyReads < TOOL_BODY_READS) start();
    else waitingToolBodyReads.push(start);
  });
}
const toolBodies = new Map<string, Promise<void>>();

function patchOpen(threadId: string, patch: (thread: OpenThread) => Partial<OpenThread>) {
  const thread = get().open[threadId];
  if (!thread) return;
  set({ open: { ...get().open, [threadId]: { ...thread, ...patch(thread) } } });
}

const ACTIVE_ORDER = { input: 0, error: 1, running: 2 };

function activeOrder(thread: ThreadSummary) {
  const attention = threadAttention(thread);
  return attention ? ACTIVE_ORDER[attention] : 9;
}

/** Whether a thread takes side questions right now: a resumable thread whose agent has them. */
export function canAskSide(state: Pick<State, "threads" | "open" | "agents">, threadId: string) {
  const summary = state.threads[threadId] ?? state.open[threadId]?.summary;
  return !!summary?.resumable && !!state.agents.find((agent) => agent.id === summary.agentId)?.capabilities.sideQuestion;
}

function isThreadVisible(threadId: string) {
  const { route, handoffGroups } = get();
  if (route.view !== "thread" || document.hidden || !document.hasFocus()) return false;
  return canonicalBadgeThreadId(route.threadId, handoffGroups) === canonicalBadgeThreadId(threadId, handoffGroups);
}

function alertThread(thread: ThreadSummary, kind: NotificationKind, key: "notify.finished" | "notify.needsInput" | "notify.failed") {
  const { app, settings } = get();
  const notif = resolvedNotificationSettings(settings);
  if (hasSound(notif.mode)) void playNotificationChime(kind);
  if (!app || app.remoteClient || !hasPopup(notif.mode)) return;
  const lang = resolvedLanguage(usePrefs.getState().language);
  void client()
    .request("app.notify", { title: thread.title, body: translate(lang, key), threadId: thread.id })
    .catch(() => undefined);
}

function noticeCompletion(thread: ThreadSummary) {
  if (!get().threadsLoaded || thread.parent || thread.internal || isExcludedCodexThread(thread)) return;
  const current = get().threads[thread.id] ?? get().open[thread.id]?.summary;
  const unreadKey = canonicalBadgeThreadId(thread.id, get().handoffGroups);
  const anchor = get().threads[unreadKey] ?? get().open[unreadKey]?.summary;
  if (thread.archived || current?.archived || anchor?.archived) return;
  const notif = resolvedNotificationSettings(get().settings);
  const visible = isThreadVisible(thread.id);
  if (!visible && !get().unreadCompleted[unreadKey]) {
    badgeClearedOnFocus = false;
    const unreadCompleted = { ...get().unreadCompleted, [unreadKey]: true };
    set({ unreadCompleted });
    saveUnreadCompleted(unreadCompleted);
  }
  if (notif.onComplete && (!notif.backgroundOnly || !visible)) {
    alertThread(thread, "complete", "notify.finished");
  }
}

function noticeTransitions(threads: ThreadSummary[]) {
  if (!get().threadsLoaded) return;
  const notif = resolvedNotificationSettings(get().settings);
  for (const thread of threads) {
    const before = get().threads[thread.id] ?? get().open[thread.id]?.summary;
    if (!before || (before.status === thread.status && before.openQuestion === thread.openQuestion) || thread.parent || thread.archived || thread.internal) continue;
    const visible = isThreadVisible(thread.id);
    const shouldAlert = !notif.backgroundOnly || !visible;
    if (threadAttention(thread) === "input" && threadAttention(before) !== "input") {
      if (notif.onInput && shouldAlert) alertThread(thread, "input", "notify.needsInput");
    } else if (hasUnseenFailure(thread)) {
      if (notif.onError && shouldAlert) alertThread(thread, "error", "notify.failed");
    }
  }
}

/** The open thread the user marked unread. It stays marked until they leave it and come back. */
let keptUnread: string | null = null;

function setUnread(threadId: string) {
  badgeClearedOnFocus = false;
  const unreadCompleted = { ...get().unreadCompleted, [threadId]: true };
  set({ unreadCompleted });
  saveUnreadCompleted(unreadCompleted);
}

function clearUnread(threadId: string) {
  const { unreadCompleted, handoffGroups } = get();
  const key = canonicalBadgeThreadId(threadId, handoffGroups);
  if (keptUnread === key) return;
  const group = handoffGroups[key];
  const ids = group ? [key, threadId, ...group.members] : [key, threadId];
  let changed = false;
  for (const id of ids) {
    if (unreadCompleted[id]) {
      changed = true;
      break;
    }
  }
  if (!changed) return;
  const next = { ...unreadCompleted };
  for (const id of ids) delete next[id];
  set({ unreadCompleted: next });
  saveUnreadCompleted(next);
}

let summaryVersion = 0;
const summaryUpdatedAt = new Map<string, number>();
const summaryRemovedAt = new Map<string, number>();

function mergeSummaries(threads: ThreadSummary[]) {
  threads = threads.filter((thread) => !isExcludedCodexThread(thread));
  if (threads.length === 0) return;
  noticeTransitions(threads);
  const version = ++summaryVersion;
  const next = { ...get().threads };
  const unreadCompleted = { ...get().unreadCompleted };
  let unreadChanged = false;
  for (const thread of threads) {
    next[thread.id] = thread;
    if (thread.status === "awaiting_input") pauseLiveSpeed(thread.id);
    else if (thread.status !== "running") clearLiveSpeed(thread.id);
    summaryUpdatedAt.set(thread.id, version);
    summaryRemovedAt.delete(thread.id);
    if (thread.archived && unreadCompleted[thread.id]) {
      delete unreadCompleted[thread.id];
      unreadChanged = true;
    }
  }
  const open = { ...get().open };
  for (const thread of threads) if (open[thread.id]) open[thread.id] = { ...open[thread.id]!, summary: thread };
  set(unreadChanged ? { threads: next, open, unreadCompleted } : { threads: next, open });
  if (unreadChanged) saveUnreadCompleted(unreadCompleted);
}

function applyThreadEvent(threadId: string, event: ThreadEvent) {
  observeLiveSpeed(threadId, event, get().open[threadId]?.items);
  switch (event.type) {
    case "item_added":
    case "item_updated":
      patchOpen(threadId, (thread) => ({ items: upsertItem(thread.items, event.item) }));
      if (event.item.type === "request" && event.item.resolution) forgetQuestionProgress(threadId, event.item.id);
      if (event.item.type === "tool_call" && event.item.childThreadIds.length > 0) {
        syncMissingChildren(threadId, [event.item]);
      }
      break;
    case "text_delta":
      patchOpen(threadId, (thread) => ({
        items: thread.items.map((item) =>
          item.id === event.itemId && (item.type === "agent_message" || item.type === "reasoning")
            ? { ...item, text: item.text + event.delta }
            : item,
        ),
      }));
      break;
    case "summary": {
      const previousChildCount = get().open[threadId]?.summary.childCount ?? get().threads[threadId]?.childCount ?? 0;
      mergeSummaries([event.thread]);
      if (event.thread.childCount > previousChildCount) {
        syncMissingChildren(threadId, [], event.thread.childCount, previousChildCount);
      }
      break;
    }
    case "options":
      patchOpen(threadId, () => ({ options: event.options }));
      break;
    case "commands":
      patchOpen(threadId, () => ({ commands: event.commands }));
      break;
    case "usage":
      patchOpen(threadId, () => ({ usage: event.usage }));
      break;
    case "queue":
      patchOpen(threadId, () => ({ queue: event.messages }));
      break;
    case "compaction_progress":
      patchOpen(threadId, () => ({ compacting: event.compacting }));
      break;
    case "side_answers":
      patchOpen(threadId, () => ({ sideAnswers: event.answers }));
      break;
  }
}

let handoffRefreshTimer: ReturnType<typeof setTimeout> | undefined;
async function loadHandoffGroups() {
  try {
    const groups=await client().request("handoff.groups",{});
    const next=Object.fromEntries(groups.map(g=>[g.anchor,g]));
    if(JSON.stringify(next)!==JSON.stringify(get().handoffGroups))set({handoffGroups:next});
  }catch { /* A reconnect refresh will retry. */ }
}
function handleEvent(event: ServerEvent) {
  switch (event.event) {
    case "thread.event": {
      const { threadId, seq } = event.data;
      const thread = get().open[threadId];
      if (!thread || seq <= thread.seq) return;
      if (seq !== thread.seq + 1) {
        // The core replays what followed its snapshot, so an open under way already covers this
        // event. Another one would discard that answer, again for every event of a streaming reply.
        if (!opening.has(threadId)) void actions.openThread(threadId, true).catch(() => undefined);
        return;
      }
      patchOpen(threadId, () => ({ seq }));
      applyThreadEvent(threadId, event.data.event);
      break;
    }
    case "threads.upserted":
      mergeSummaries(event.data.threads);
      if (!handoffRefreshTimer) handoffRefreshTimer=setTimeout(()=>{handoffRefreshTimer=undefined;void loadHandoffGroups();},300);
      break;
    case "thread.completed":
      noticeCompletion(event.data.thread);
      break;
    case "threads.removed": {
      const version = ++summaryVersion;
      const threads = { ...get().threads };
      const unreadCompleted = { ...get().unreadCompleted };
      const sideDrafts = { ...get().sideDrafts };
      const sideQuestions = { ...get().sideQuestions };
      const drafts = { ...get().drafts };
      const outgoing = { ...get().outgoing };
      const draftNotices = { ...get().draftNotices };
      const unconfirmedDrafts = { ...get().unconfirmedDrafts };
      const open = { ...get().open };
      let unreadChanged = false;
      for (const id of event.data.threadIds) {
        delete threads[id];
        delete sideDrafts[id];
        clearLiveSpeed(id);
        delete sideQuestions[id];
        delete open[id];
        delete drafts[id];
        delete outgoing[id];
        delete draftNotices[id];
        delete unconfirmedDrafts[id];
        sendAttempts.delete(id);
        summaryUpdatedAt.delete(id);
        summaryRemovedAt.set(id, version);
        if (unreadCompleted[id]) {
          delete unreadCompleted[id];
          unreadChanged = true;
        }
      }
      set({ threads, sideDrafts, sideQuestions, drafts, outgoing, draftNotices, unconfirmedDrafts, open, ...(unreadChanged ? { unreadCompleted } : {}) });
      const removed = new Set(event.data.threadIds);
      const key = event.data.threadIds[0];
      if (key) persistDrafts(key, undefined, removed);
      const route = get().route;
      if (route.view === "thread" && removed.has(route.threadId)) actions.navigate({ view: "empty" }, true);
      if (unreadChanged) saveUnreadCompleted(unreadCompleted);
      break;
    }
    case "agents.updated":
      set({ agents: event.data.agents, agentsLoading: false });
      break;
    case "agents.optionsChanged": {
      const id = event.data.agentId;
      set({ optionsRevision: { ...get().optionsRevision, [id]: (get().optionsRevision[id] ?? 0) + 1 } });
      break;
    }
    case "agents.changed": {
      const updated = event.data.agent;
      const current = get().agents;
      const index = current.findIndex((agent) => agent.id === updated.id);
      const agents = index >= 0
        ? current.map((agent, i) => (i === index ? updated : agent))
        : [...current, updated];
      set({ agents });
      break;
    }
    case "projects.updated":
      set({ projects: event.data.projects });
      void refreshArtifactGrants();
      break;
    case "remote.updated":
      set({ remote: event.data.status });
      break;
    case "storage.updated":
      actions.setStorage(event.data.status);
      break;
    case "app.navigate":
      actions.navigate({ view: "thread", threadId: event.data.threadId });
      break;
    case "update.progress":
      set({
        updateProgress: event.data,
        updateInstalling: !event.data.done,
      });
      if (event.data.error) toast.error(event.data.error);
      break;
    case "index.progress":
      break;
    case "app.resync":
      invalidateHostImages();
      void refreshArtifactGrants();
      void loadLists().catch((error) => toast.error(errorMessage(error)));
      for (const id of Object.keys(get().open)) void actions.openThread(id, true).catch(() => undefined);
      break;
  }
}

let storageWrites = 0;
let storageRead: Promise<void> | null = null;
let storageReadAgain = false;

const FIRST_PAGE = 500;
const PROJECT_PAGE = 200;
let threadsLoadGen = 0;

async function loadThreads() {
  const generation = ++threadsLoadGen;
  const startedVersion = summaryVersion;
  const api = client();
  const listParams = rootListParams();
  const [page, active] = await Promise.all([
    api.request("threads.list", { ...listParams, limit: FIRST_PAGE }),
    api.request("threads.active", {}).catch((error: unknown) => {
      if (error instanceof RpcFailure && error.code === "not_found") return { threads: [] };
      throw error;
    }),
  ]);
  if (generation !== threadsLoadGen) return;

  const extraById = new Map<string, ThreadSummary>();
  let extraScanComplete = !listParams.sources && listParams.includeInternal && page.nextCursor === null;
  const knownIds = new Set<string>([
    ...page.threads.map((thread) => thread.id),
    ...active.threads.map((thread) => thread.id),
  ]);
  const missingUnread = new Set(
    Object.entries(get().unreadCompleted)
      .filter(([id, flag]) => flag && !knownIds.has(id) && (summaryUpdatedAt.get(id) ?? 0) <= startedVersion)
      .map(([id]) => id),
  );
  if (missingUnread.size > 0 && !extraScanComplete) {
    let cursor: string | undefined;
    for (let pages = 0; pages < 4 && missingUnread.size > 0; pages++) {
      const scan = await api
        .request("threads.list", {
          includeArchived: true,
          includeChildren: false,
          includeInternal: true,
          limit: FIRST_PAGE,
          ...(cursor ? { cursor } : {}),
        })
        .catch(() => null);
      if (generation !== threadsLoadGen) return;
      if (!scan) break;
      for (const thread of scan.threads) {
        if (missingUnread.delete(thread.id)) extraById.set(thread.id, thread);
      }
      if (!scan.nextCursor) {
        extraScanComplete = true;
        break;
      }
      cursor = scan.nextCursor;
    }
  }

  const latest = get().threads;
  const open = get().open;
  const removedDuringLoad = (id: string) => (summaryRemovedAt.get(id) ?? 0) > startedVersion;
  const keepNewer = (thread: ThreadSummary) =>
    (summaryUpdatedAt.get(thread.id) ?? 0) > startedVersion && latest[thread.id] ? latest[thread.id]! : thread;

  const map: Record<string, ThreadSummary> = {};
  for (const thread of Object.values(latest)) if (thread.parent && open[thread.parent.threadId]) map[thread.id] = thread;
  const inProgress = (thread: ThreadSummary) => !thread.parent && (needsThreadAttention(thread) || thread.live);
  for (const thread of Object.values(latest)) if (inProgress(thread)) map[thread.id] = thread;
  for (const { summary } of Object.values(open)) if (inProgress(summary) && !removedDuringLoad(summary.id)) map[summary.id] ??= keepNewer(summary);
  for (const thread of page.threads) if (!isExcludedCodexThread(thread) && !removedDuringLoad(thread.id)) map[thread.id] = keepNewer(thread);
  for (const thread of active.threads) if (!isExcludedCodexThread(thread) && !removedDuringLoad(thread.id)) map[thread.id] ??= keepNewer(thread);
  for (const [id, ver] of summaryUpdatedAt) {
    if (ver > startedVersion && latest[id] && !removedDuringLoad(id)) map[id] = latest[id]!;
  }

  const unreadCompleted = { ...get().unreadCompleted };
  let unreadChanged = false;
  for (const [id, flag] of Object.entries(unreadCompleted)) {
    if (!flag) continue;
    const verified = map[id] ?? (extraById.has(id) ? keepNewer(extraById.get(id)!) : undefined);
    if (verified) {
      if (verified.archived || verified.parent || isExcludedCodexThread(verified)) {
        delete unreadCompleted[id];
        unreadChanged = true;
      } else {
        map[id] ??= verified;
      }
    } else if (extraScanComplete || removedDuringLoad(id)) {
      delete unreadCompleted[id];
      unreadChanged = true;
    } else if (latest[id] && !latest[id]!.archived) {
      map[id] ??= latest[id]!;
    }
  }
  set({
    threads: map,
    threadsLoaded: true,
    threadsCursor: page.nextCursor,
    projectCursors: {},
    ...(unreadChanged ? { unreadCompleted } : {}),
  });
  if (unreadChanged) saveUnreadCompleted(unreadCompleted);
}

let agentsInflight: Promise<AgentInfo[]> | null = null;

function fetchAgents(refresh: boolean): Promise<AgentInfo[]> {
  if (!refresh && agentsInflight) return agentsInflight;
  set({ agentsLoading: true });
  const promise = client()
    .request(refresh ? "agents.refresh" : "agents.list", {})
    .then(({ agents }) => {
      set({ agents, agentsLoading: false });
      return agents;
    })
    .finally(() => {
      if (agentsInflight === promise) agentsInflight = null;
      set({ agentsLoading: false });
    });
  if (!refresh) agentsInflight = promise;
  return promise;
}

async function loadLists() {
  const api = client();
  void fetchAgents(false).catch((error) => toast.error(errorMessage(error)));
  const meta = Promise.all([
    api.request("projects.list", {}),
    api.request("settings.get", {}).catch(() => null),
  ]).then(([projects, settings]) => {
    set({ projects: projects.projects, ...(settings ? { settings } : {}) });
  });
  meta.catch(() => undefined);
  if (prefsLoaded) {
    flushPrefs();
  } else {
    prefsLoading ??= loadPrefs().finally(() => { prefsLoading = undefined; });
    await prefsLoading;
  }
  if (get().connection !== "open") return false;
  await Promise.all([meta, loadThreads()]);
  await loadHandoffGroups();
  return true;
}

export function isCatalogStub(thread: Pick<ThreadSummary, "origin">) {
  return !!thread.origin?.startsWith("Codex desktop catalog (");
}

export function isActiveRootThread(
  thread: ThreadSummary,
  filters: Pick<Filters, "showArchived" | "showInternal">,
  unreadCompleted: Record<string, boolean> = get().unreadCompleted,
) {
  return (
    !thread.parent &&
    (needsThreadAttention(thread) || !!unreadCompleted[thread.id]) &&
    !isCatalogStub(thread) &&
    (isBusy(thread) || filters.showArchived || !thread.archived) &&
    (thread.live || !thread.internal || filters.showInternal)
  );
}

export function compareActive(a: ThreadSummary, b: ThreadSummary) {
  return activeOrder(a) - activeOrder(b) || b.updatedAt - a.updatedAt;
}

export function isExcludedCodexThread(thread: Pick<ThreadSummary, "agentId" | "origin" | "source">) {
  return thread.agentId === "codex" && (
    thread.source === "cloud" ||
    thread.origin === "chatgpt" ||
    thread.origin === "Codex desktop catalog (cloud)" ||
    thread.origin === "Codex desktop catalog (remote)"
  );
}

/** Sidebar lists hold root threads only, so child sessions never eat into a page. */
function rootListParams() {
  const { showInternal, sources } = get().filters;
  return {
    includeArchived: true,
    includeChildren: false,
    includeInternal: showInternal,
    ...(sources.length > 0 ? { sources } : {}),
  };
}

const childrenInflight = new Map<string, Promise<ThreadSummary[]>>();
const childrenReload = new Set<string>();
const missingChildrenFetched = new Map<string, Set<string>>();

function loadChildren(threadId: string): Promise<ThreadSummary[]> {
  const existing = childrenInflight.get(threadId);
  if (existing) {
    childrenReload.add(threadId);
    return existing;
  }
  const run = async (): Promise<ThreadSummary[]> => {
    let latest: ThreadSummary[] = [];
    for (;;) {
      childrenReload.delete(threadId);
      const page = await client().request("threads.list", {
        parentId: threadId,
        includeChildren: true,
        includeInternal: true,
        includeArchived: true,
        limit: 100,
      });
      latest = page.threads.filter((thread) => !isExcludedCodexThread(thread));
      mergeSummaries(latest);
      if (!childrenReload.has(threadId)) return latest;
    }
  };
  const promise = run().finally(() => {
    childrenReload.delete(threadId);
    if (childrenInflight.get(threadId) === promise) childrenInflight.delete(threadId);
  });
  childrenInflight.set(threadId, promise);
  return promise;
}

function syncMissingChildren(
  parentId: string,
  items: readonly Item[],
  childCount?: number,
  previousChildCount?: number,
) {
  const threads = get().threads;
  const attempted = missingChildrenFetched.get(parentId);
  const missing: string[] = [];
  for (const item of items) {
    if (item.type !== "tool_call") continue;
    for (const childId of item.childThreadIds) {
      if (!threads[childId] && !attempted?.has(childId)) missing.push(childId);
    }
  }
  const countGrew =
    childCount !== undefined &&
    childCount > (previousChildCount ?? 0) &&
    Object.values(threads).filter((thread) => thread.parent?.threadId === parentId).length < childCount;
  if (missing.length === 0 && !countGrew) return;
  if (missing.length > 0) {
    const tracked = attempted ?? new Set<string>();
    for (const id of missing) tracked.add(id);
    missingChildrenFetched.set(parentId, tracked);
  }
  void loadChildren(parentId)
    .then(() => {
      const current = get().threads;
      const tracked = missingChildrenFetched.get(parentId);
      if (!tracked) return;
      for (const id of missing) if (current[id]) tracked.delete(id);
      if (tracked.size === 0) missingChildrenFetched.delete(parentId);
    })
    .catch(() => {
      const tracked = missingChildrenFetched.get(parentId);
      if (!tracked) return;
      for (const id of missing) tracked.delete(id);
      if (tracked.size === 0) missingChildrenFetched.delete(parentId);
    });
}

let prefsLoaded = false;
let prefsLoading: Promise<void> | undefined;

async function loadPrefs() {
  const api = client();
  const remote = await api
    .request("prefs.get", {})
    .then(({ prefs }) => (prefs && typeof prefs === "object" && !Array.isArray(prefs) ? (prefs as PrefsData) : null))
    .catch(() => undefined);
  if (remote === undefined) return;
  const prefs = connectPrefs(remote, (prefs) => api.request("prefs.set", { prefs: prefs as never }));
  set({
    projectExpanded: prefs.projectExpanded ?? get().projectExpanded,
    filters: sanitizeFilters(prefs.filters),
    unreadCompleted: { ...getStoredUnreadCompleted(), ...get().unreadCompleted },
  });
  prefsLoaded = true;
}

let initialListsDone = false;
let initialListsWaiters: (() => void)[] = [];

function markInitialListsSettled() {
  if (initialListsDone) return;
  initialListsDone = true;
  const waiters = initialListsWaiters;
  initialListsWaiters = [];
  for (const resolve of waiters) resolve();
}

function waitForInitialLists(): Promise<void> {
  if (initialListsDone || get().threadsLoaded) return Promise.resolve();
  return new Promise((resolve) => {
    initialListsWaiters.push(resolve);
  });
}

async function syncLists(): Promise<boolean> {
  if (get().connection !== "open") return false;
  return loadLists();
}

let started = false;
let updateCheckTimer: ReturnType<typeof setTimeout> | null = null;
let updateCheckDone = false;
let badgeClearedOnFocus = false;
let lastBadgeCount: number | null = null;
let indexErrorShown = false;

function syncBadge() {
  const { app, threads, unreadCompleted, settings, connection, handoffGroups } = get();
  if (!app) return;
  const notif = resolvedNotificationSettings(settings);
  const effectiveUnread = notif.badgeClear === "on_window_focus" && badgeClearedOnFocus ? {} : unreadCompleted;
  const count = computeBadgeCount(threads, effectiveUnread, notif, handoffGroups);
  if (lastBadgeCount === count) return;
  lastBadgeCount = count;
  if (!app.remoteClient && connection === "open") {
    void client().request("app.setBadge", { count }).catch(() => undefined);
  } else {
    setBrowserBadge(count);
  }
}

export function startSync() {
  if (started) return;
  started = true;
  useStore.subscribe(syncBadge);
  useStore.subscribe((state, previous) => {
    if (state.route !== previous.route) rememberRoute(state.route);
    if (state.projects !== previous.projects) {
      const scope = (projects: Project[]) => JSON.stringify(projects.map(p => [p.path, p.exists, p.added, p.hidden]).sort());
      if (scope(state.projects) !== scope(previous.projects)) invalidateHostImages();
    }
    if (state.settings?.agents !== previous.settings?.agents &&
        JSON.stringify(state.settings?.agents) !== JSON.stringify(previous.settings?.agents)) invalidateHostImages();
    if (state.drafts !== previous.drafts || state.outgoing !== previous.outgoing) releaseAttachments(previous, state);
  });
  if (get().route.view === "thread") rememberRoute(get().route);
  const unlock = () => unlockNotificationAudio();
  window.addEventListener("pointerdown", unlock, { once: true, passive: true });
  window.addEventListener("keydown", unlock, { once: true, passive: true });
  const api = client();
  api.onEvent(handleEvent);
  api.onStatus((status, { info, reconnected }) => {
    const drafts = info && !get().app ? restoreDrafts(info.remoteClient) : undefined;
    set({ connection: status, ...(info ? { app: info } : {}), ...(drafts ? { drafts } : {}) });
    if (status === "closed") {
      authApi()
        .session()
        .then((session) => {
          if (session !== null) return;
          if (get().app?.remoteClient) {
            draftStorageKey = null;
            draftStorageLocal = false;
            sendAttempts.clear();
            set({ authLost: true, drafts: {}, outgoing: {}, unconfirmedDrafts: {}, draftNotices: {}, sideDrafts: {} });
          } else {
            set({ authLost: true });
          }
        })
        .catch(() => undefined);
    }
    if (status !== "open") { clearArtifactGrants(); return; }
    void refreshArtifactGrants();
    reportPresence();
    if (info?.remoteClient) void syncPush(resolvedLanguage(usePrefs.getState().language)).catch(() => undefined);
    lastBadgeCount = null;
    syncBadge();
    void syncLists()
      .then((completed) => {
        if (completed) markInitialListsSettled();
      })
      .catch((error) => {
        if (!(error instanceof RpcFailure && error.code === "disconnected")) {
          markInitialListsSettled();
        }
        toast.error(errorMessage(error));
      });
    if (info?.indexError && !indexErrorShown) {
      indexErrorShown = true;
      toast.error(translate(resolvedLanguage(usePrefs.getState().language), "storage.indexUnavailable"));
    }
    if (info && !info.remoteClient && !updateCheckDone && !updateCheckTimer) {
      updateCheckTimer = setTimeout(() => {
        updateCheckTimer = null;
        if (get().connection !== "open" || get().app?.remoteClient) return;
        void actions.checkUpdate(true).then((result) => {
          if (!result) return;
          updateCheckDone = true;
          if (result.available && result.latestVersion) {
            const lang = resolvedLanguage(usePrefs.getState().language);
            toast.info(translate(lang, "update.availableToast", { version: `v${result.latestVersion}` }));
          }
        });
      }, 4500);
    }
    if (!reconnected) return;
    void actions.refreshStorage().catch(() => undefined);
    for (const id of Object.keys(get().open)) void actions.openThread(id, true).catch(() => undefined);
  });
  api.start();
  window.addEventListener("popstate", (event) => {
    const idx = typeof event.state?.verreNav === "number" ? event.state.verreNav : null;
    if (idx !== null && idx >= 0) {
      navIndex = idx;
      if (idx > navMax) setNavMax(idx);
    } else {
      navIndex = 0;
      setNavMax(0);
    }
    const route = routeFromLocation();
    set(routePatch(route));
    if (route.view === "thread") clearUnread(route.threadId);
  });
  const seen = () => {
    if (document.hidden || !document.hasFocus()) return;
    const notif = resolvedNotificationSettings(get().settings);
    if (notif.badgeClear === "on_window_focus") {
      if (!badgeClearedOnFocus) {
        badgeClearedOnFocus = true;
        syncBadge();
      }
    }
    const route = get().route;
    if (route.view === "thread" && route.threadId !== keptUnread) clearUnread(route.threadId);
  };
  document.addEventListener("visibilitychange", seen);
  document.addEventListener("visibilitychange", reportPresence);
  let hidden = getDesktopChrome().hidden;
  subscribeDesktopChrome(() => {
    if (getDesktopChrome().hidden === hidden) return;
    hidden = getDesktopChrome().hidden;
    reportPresence();
  });
  window.addEventListener("focus", seen);
  navigator.serviceWorker?.addEventListener("message", (event: MessageEvent) => {
    const data = event.data as { type?: unknown; threadId?: unknown } | null;
    if (data?.type === "verre:open-thread" && typeof data.threadId === "string") {
      actions.navigate({ view: "thread", threadId: data.threadId });
    }
  });
  let language = usePrefs.getState().language;
  usePrefs.subscribe((state) => {
    if (state.language === language) return;
    language = state.language;
    if (get().app?.remoteClient && get().connection === "open") {
      void syncPush(resolvedLanguage(language)).catch(() => undefined);
    }
  });
}

/** Tells the core whether this page is on screen; background refreshes wait for one that is. */
function reportPresence() {
  if (get().connection !== "open") return;
  void client()
    .request("app.presence", { visible: document.visibilityState === "visible" && !getDesktopChrome().hidden })
    .catch(() => undefined);
}

/** What else changes when the route does: child drawers and find belong to the thread they were opened on. */
function routePatch(route: Route): Partial<State> {
  const find = get().find;
  if (route.view !== "thread" || canonicalBadgeThreadId(route.threadId, get().handoffGroups) !== keptUnread) keptUnread = null;
  return {
    route,
    mobileSidebarOpen: false,
    ...(leavesChildDrawer(get().route, route) ? { rightDrawer: null } : {}),
    ...(find && (route.view !== "thread" || route.threadId !== find.threadId) ? { find: null } : {}),
  };
}

function leavesChildDrawer(from: Route, to: Route) {
  const kind = get().rightDrawer?.kind;
  if (kind !== "child" && kind !== "children" && kind !== "side") return false;
  return from.view !== to.view || (from.view === "thread" && to.view === "thread" && from.threadId !== to.threadId);
}

const gitInflight = new Map<string, Promise<GitStatusResult | null>>();
const worktreeInflight = new Map<string, Promise<WorktreesResult | null>>();

function applySnapshot(threadId: string, result: ThreadOpenResult) {
  generations.set(threadId, (generations.get(threadId) ?? 0) + 1);
  const previous = get().open[threadId];
  set({
    open: {
      ...get().open,
      [threadId]: {
        summary: result.thread,
        items: sortItems(result.items),
        hasMore: result.hasMore,
        seq: result.seq,
        options: result.options,
        commands: result.commands,
        usage: result.usage,
        queue: result.queue ?? [],
        compacting: result.compacting ?? false,
        sideAnswers: result.sideAnswers ?? previous?.sideAnswers ?? [],
        scrollSignal: (previous?.scrollSignal ?? 0) + 1,
        holdScrollForSend: previous?.holdScrollForSend,
        loadingOlder: false,
      },
    },
    threads: { ...get().threads, [threadId]: result.thread },
  });
  missingChildrenFetched.delete(threadId);
  if (result.thread.childCount > 0) {
    void loadChildren(threadId).catch(() => undefined);
  } else {
    syncMissingChildren(threadId, result.items);
  }
}

function waitForOutgoingRow(threadId: string, before: OpenThread | undefined): Promise<boolean> {
  const priorOrdinal = before?.items.at(-1)?.ordinal ?? -1;
  const priorQueue = new Set(before?.queue.map((item) => item.id));
  const isVisible = () => {
    const thread = get().open[threadId];
    return !!thread && (
      (thread.items.findLast((item) => item.type === "user_message")?.ordinal ?? -1) > priorOrdinal ||
      thread.queue.some((item) => !priorQueue.has(item.id))
    );
  };
  if (isVisible()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const finish = (visible: boolean) => {
      window.clearTimeout(timeout);
      unsubscribe();
      resolve(visible);
    };
    const unsubscribe = useStore.subscribe(() => {
      if (isVisible()) finish(true);
    });
    const timeout = window.setTimeout(() => finish(false), 500);
  });
}

function holdOutgoingScroll(threadId: string, thread: OpenThread | undefined): boolean {
  if (!thread || thread.summary.status === "running" || thread.summary.status === "awaiting_input") return false;
  patchOpen(threadId, () => ({ holdScrollForSend: true }));
  return true;
}

function threadCwd(threadId: string) {
  return get().open[threadId]?.summary.cwd ?? get().threads[threadId]?.cwd ?? null;
}

/** Root threads in sidebar order — the Active list (same rule as the sidebar) first, then newest
 * restricted to what the sidebar would list. Backs Alt+Arrow cycling and Alt+1..9 jumps. */
function sidebarOrder() {
  const { threads, filters, projects, settings } = get();
  const prefs = usePrefs.getState();
  const hidden = hiddenProjectKeys(projects);
  const disabled = (agentId: string) =>
    prefs.hideDisabledAgentHistory && settings?.agents[agentId]?.enabled === false && !filters.agentIds.includes(agentId);
  const listed = Object.values(threads)
    .filter(
      (thread) =>
        !thread.parent &&
        !needsThreadAttention(thread) &&
        !get().unreadCompleted[thread.id] &&
        (prefs.sidebarScope === "all" || thread.source === "verre") &&
        (filters.showArchived || !thread.archived) &&
        (filters.agentIds.length === 0 || filters.agentIds.includes(thread.agentId)) &&
        (filters.sources.length === 0 || filters.sources.includes(thread.source)) &&
        (!thread.internal || filters.showInternal || filters.sources.includes("exec")) &&
        (!isCatalogStub(thread) || filters.showInternal) &&
        (filters.showHidden || !hidden.has(normalizePathKey(thread.cwd))) &&
        !disabled(thread.agentId),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return [...activeThreads(), ...listed];
}

function activeThreads() {
  const { threads, filters } = get();
  return Object.values(threads)
    .filter((thread) => isActiveRootThread(thread, filters))
    .sort(compareActive);
}

const opening = new Map<string, Promise<void>>();
const refs = new Map<string, number>();
const sendAttempts = new Map<string, SendAttempt>();
/** Attempts the core confirmed it did not hand to the agent. */
const takenBack = new Set<string>();
/** How long a delivered message waits for the thread to show it. */
const DELIVERED_MS = 5_000;
let draftStorageKey: string | null = null;
let draftStorageLocal = false;

const LOCAL_DRAFTS_KEY = "verre:drafts";

function setDraftNotice(key: string, notice: DraftNotice | null) {
  const current = get().draftNotices;
  if ((current[key] ?? null) === notice) return;
  const draftNotices = { ...current };
  if (notice) draftNotices[key] = notice;
  else delete draftNotices[key];
  set({ draftNotices });
}

function pendingDraftKey(key: string, pending: StoredDraft["pending"]) {
  if (key !== "new" || !pending) return key;
  try {
    const target = JSON.parse(pending.target);
    return Array.isArray(target) && typeof target[1] === "string" ? newDraftKey(target[1]) : key;
  } catch {
    return key;
  }
}

function applyStoredDraft(drafts: Map<string, Draft>, key: string, stored: StoredDraft) {
  drafts.set(key, {
    text: stored.text,
    mentioned: stored.mentioned,
    attachments: (stored.attachments ?? []).map((attachment) => ({ ...attachment, id: nextAttachmentId(), url: "" })),
  });
  if (stored.images) setDraftNotice(key, "imagesLost");
  if (typeof stored.pending?.id === "string" && typeof stored.pending.target === "string") {
    sendAttempts.set(key, { ...stored.pending, restored: true });
  }
}

function restoreDrafts(remote: boolean) {
  draftStorageLocal = !remote;
  draftStorageKey = remote ? pairedDraftStorageKey(getSession()) : null;
  if (!remote) return restoreLocalDrafts();
  if (!draftStorageKey) return undefined;
  const drafts = new Map(Object.entries(get().drafts));
  try {
    const stored = JSON.parse(sessionStorage.getItem(draftStorageKey) ?? "{}") as Record<string, StoredDraft>;
    for (const [storedKey, entry] of Object.entries(stored)) {
      const draft = readStoredDraft(entry);
      const key = pendingDraftKey(storedKey, draft?.pending);
      if (draft && !drafts.has(key)) applyStoredDraft(drafts, key, draft);
    }
  } catch {
    return undefined;
  }
  return Object.fromEntries(drafts);
}

function restoreLocalDrafts() {
  const drafts = new Map(Object.entries(get().drafts));
  try {
    const stored = recovery?.drafts ?? JSON.parse(localStorage.getItem(LOCAL_DRAFTS_KEY) ?? "{}") as Record<string, StoredDraft>;
    let totalBytes = 2;
    let count = 0;
    for (const [storedKey, entry] of Object.entries(stored)) {
      if (count >= MAX_LOCAL_DRAFTS) break;
      const draft = readStoredDraft(entry);
      const key = pendingDraftKey(storedKey, draft?.pending);
      if (!draft || drafts.has(key)) continue;
      const entryBytes = storedEntryBytes(key, draft);
      if (entryBytes > MAX_LOCAL_DRAFT_BYTES || totalBytes + entryBytes > MAX_LOCAL_DRAFTS_TOTAL_BYTES) continue;
      totalBytes += entryBytes;
      count += 1;
      applyStoredDraft(drafts, key, draft);
    }
  } catch {
    return undefined;
  }
  return Object.fromEntries(drafts);
}

/** What a restart brings back: a message on its way counts as a draft until it is delivered. */
function storedDraft(key: string): StoredDraft | null {
  const typed = get().drafts[key];
  const sent = get().outgoing[key];
  if (!sent || sent.stage === "delivered") return storeDraft(typed, sendAttempts.get(key));
  return typed ? storeDraft(joinDrafts(sent.draft, typed), sendAttempts.get(key)) : storeDraft(sent.draft, sendAttempts.get(key));
}

export function isSending(state: State, key: string) {
  const outgoing = state.outgoing[key];
  return !!outgoing && outgoing.stage !== "delivered";
}

/** The message to show at the end of a thread until the thread itself has it. */
export function shownOutgoing(state: State, key: string) {
  const outgoing = state.outgoing[key];
  if (!outgoing || outgoing.after === null) return null;
  return lastUserOrdinal(state.open[key]) > outgoing.after ? null : outgoing;
}

function lastUserOrdinal(thread: OpenThread | undefined) {
  return thread?.items.findLast((item) => item.type === "user_message")?.ordinal ?? -1;
}

function patchOutgoing(key: string, id: string, patch: Partial<Outgoing> | null) {
  const { [key]: current, ...rest } = get().outgoing;
  if (current?.id !== id) return;
  set({ outgoing: patch ? { ...rest, [key]: { ...current, ...patch } } : rest });
}

/** Puts a message that did not go out back into the composer, above what was typed since. */
function returnOutgoing(key: string, id: string) {
  const { [key]: current, ...outgoing } = get().outgoing;
  if (current?.id !== id) return;
  const typed = get().drafts[key];
  const draft = typed ? { ...joinDrafts(current.draft, typed), branch: current.draft.branch ?? typed.branch } : current.draft;
  const drafts = { ...get().drafts };
  if (draft.text || draft.attachments.length || draft.mentioned.length || draft.branch) drafts[key] = draft;
  // Preserve the delivery receipt after an ambiguous result.
  set({ outgoing, drafts });
  persistDrafts(key);
}

const heldAttachments = (state: State) =>
  [...Object.values(state.drafts), ...Object.values(state.outgoing).map(({ draft }) => draft)].flatMap((draft) => draft.attachments);

/** Forgets the images no draft holds any more: sent, removed, or gone with their draft. */
function releaseAttachments(before: State, after: State) {
  const held = heldAttachments(after);
  const dropped = heldAttachments(before).filter((attachment) => !held.includes(attachment));
  for (const { id, ref, url } of dropped) {
    if (held.some((attachment) => attachment.id === id || (ref && attachment.ref === ref))) continue;
    if (url) URL.revokeObjectURL(url);
    if (ref) void removeAttachment(ref).catch(() => undefined);
  }
}

const holds = (draft: Draft, id: number) => draft.attachments.some((attachment) => attachment.id === id);

/** Changes the images of the draft or outgoing message that has this one. */
function editAttachments(id: number, edit: (attachments: DraftAttachment[]) => DraftAttachment[]) {
  const { drafts, outgoing } = get();
  const key = Object.keys(drafts).find((entry) => holds(drafts[entry]!, id));
  if (key) {
    const draft = drafts[key]!;
    set({ drafts: { ...drafts, [key]: { ...draft, attachments: edit(draft.attachments) } } });
    persistDrafts(key);
    return true;
  }
  const sentKey = Object.keys(outgoing).find((entry) => holds(outgoing[entry]!.draft, id));
  if (!sentKey) return false;
  const { id: outgoingId, draft } = outgoing[sentKey]!;
  patchOutgoing(sentKey, outgoingId, { draft: { ...draft, attachments: edit(draft.attachments) } });
  persistDrafts(sentKey);
  return true;
}

/** Fills in what the core reported about an image. The message it belongs to stays the same. */
function patchAttachment(id: number, patch: Partial<DraftAttachment>) {
  return editAttachments(id, (attachments) =>
    attachments.map((attachment) => (attachment.id === id ? { ...attachment, ...patch } : attachment)),
  );
}

function dropAttachment(id: number) {
  const without = (attachments: DraftAttachment[]) => attachments.filter((attachment) => attachment.id !== id);
  const key = Object.keys(get().drafts).find((entry) => holds(get().drafts[entry]!, id));
  if (key) actions.updateDraft(key, (draft) => ({ ...draft, attachments: without(draft.attachments) }));
  else editAttachments(id, without);
  return key;
}

/** Whether two drafts hold the same message, whatever its images' uploads have reached. */
function sameDraft(a = emptyDraft, b = emptyDraft) {
  const images = (draft: Draft) => draft.attachments.map(({ id }) => id).join();
  return a.text === b.text && a.mentioned === b.mentioned && a.branch === b.branch && images(a) === images(b);
}

const uploads = new Map<number, Promise<string>>();
const previews = new Set<number>();

function persistDrafts(changedKey: string, movedFrom?: string, removed?: ReadonlySet<string>) {
  if (draftStorageKey) {
    const stored = [...new Set([...Object.keys(get().drafts), ...Object.keys(get().outgoing)])].flatMap((key) => {
      const draft = storedDraft(key);
      return draft ? [[key, draft]] : [];
    });
    try {
      if (stored.length) sessionStorage.setItem(draftStorageKey, JSON.stringify(Object.fromEntries(stored)));
      else sessionStorage.removeItem(draftStorageKey);
      keptDraftNotice(changedKey, true);
    } catch {
      keptDraftNotice(changedKey, false);
      try {
        sessionStorage.removeItem(draftStorageKey);
      } catch {
        return;
      }
    }
    return;
  }
  if (!draftStorageLocal) return;
  const merged = new Map<string, StoredDraft>();
  try {
    const existing = recovery?.drafts ?? JSON.parse(localStorage.getItem(LOCAL_DRAFTS_KEY) ?? "{}") as Record<string, StoredDraft>;
    for (const [key, entry] of Object.entries(existing)) {
      const kept = removed?.has(key) ? null : readStoredDraft(entry);
      if (kept) merged.set(key, kept);
    }
  } catch {
    // Ignore malformed prior storage.
  }
  const draft = storedDraft(changedKey);
  if (movedFrom && merged.get(movedFrom)?.text === draft?.text) merged.delete(movedFrom);
  merged.delete(changedKey);
  if (draft) merged.set(changedKey, draft);
  const kept = keepRecentDrafts([...merged.entries()]);
  const fits = !draft || kept.some(([key]) => key === changedKey);
  if (recovery) {
    recovery.drafts = Object.fromEntries(kept);
    keptDraftNotice(changedKey, fits);
    saveRecovery(!draft || sendAttempts.has(changedKey));
    return;
  }
  try {
    if (kept.length) localStorage.setItem(LOCAL_DRAFTS_KEY, JSON.stringify(Object.fromEntries(kept)));
    else localStorage.removeItem(LOCAL_DRAFTS_KEY);
    keptDraftNotice(changedKey, fits);
  } catch {
    keptDraftNotice(changedKey, false);
  }
}

/** Warns when the draft being typed will not survive a restart, and clears the warning once it will. */
function keptDraftNotice(key: string, kept: boolean) {
  if (!storedDraft(key)) {
    setDraftNotice(key, null);
    return;
  }
  if (!kept) setDraftNotice(key, "notKept");
  else if (get().draftNotices[key] === "notKept") setDraftNotice(key, null);
}

async function submitDraft<T>(
  key: string,
  target: string,
  request: (receipt: { clientMessageId: string; recoverOnly?: boolean }) => Promise<T>,
): Promise<T> {
  const previous = sendAttempts.get(key);
  const recoverOnly = previous && (previous.restored || previous.target === target);
  const attempt = recoverOnly ? previous : { id: randomId(), target };
  sendAttempts.set(key, attempt);
  persistDrafts(key);
  let uncertain = false;
  let deliveryUnknown = false;
  let recovering = !!recoverOnly;
  // A lost connection leaves open whether the message arrived. Asking for its receipt waits in
  // the transport until the connection is back.
  const deliver = async (): Promise<T> => {
    try {
      return await request({ clientMessageId: attempt.id, ...(recovering ? { recoverOnly: true } : {}) });
    } catch (error) {
      if (takenBack.has(attempt.id)) throw new RpcFailure("cancelled", "The message was not sent");
      if (!(error instanceof RpcFailure && error.code === "disconnected")) throw error;
      if (target.startsWith('["handoff",')) throw error;
      recovering = true;
      return deliver();
    }
  };
  try {
    if (recovery) await saving;
    const result = await deliver();
    if (get().unconfirmedDrafts[key]) {
      const unconfirmedDrafts = { ...get().unconfirmedDrafts };
      delete unconfirmedDrafts[key];
      set({ unconfirmedDrafts });
    }
    return result;
  } catch (error) {
    if (error instanceof RpcFailure) {
      uncertain = error.code === "delivery_unknown" || error.code === "disconnected";
      if (error.code === "delivery_unknown") {
        deliveryUnknown = true;
        set({ unconfirmedDrafts: { ...get().unconfirmedDrafts, [key]: true } });
        const lang = resolvedLanguage(usePrefs.getState().language);
        throw new RpcFailure(error.code, translate(lang, "composer.deliveryUnknown"));
      }
    }
    throw error;
  } finally {
    if (!deliveryUnknown && get().unconfirmedDrafts[key] && !uncertain) {
      const unconfirmedDrafts = { ...get().unconfirmedDrafts };
      delete unconfirmedDrafts[key];
      set({ unconfirmedDrafts });
    }
    takenBack.delete(attempt.id);
    if (!uncertain && sendAttempts.get(key) === attempt) {
      sendAttempts.delete(key);
      persistDrafts(key);
    }
  }
}
/** Each threads.open gets a generation; a late answer to an older request is dropped. */
const generations = new Map<string, number>();
/** Views left while the thread was still loading; close its subscription once the open lands. */
const closeAfterOpen = new Set<string>();

/** Browser history is the single source of truth; these bounds keep Back/Forward inside Verre. */
const NAV_MAX_KEY = "verre:nav-max";
let navIndex = typeof history.state?.verreNav === "number" && history.state.verreNav >= 0 ? history.state.verreNav : 0;
let navMax = (() => {
  try {
    const saved = Number(sessionStorage.getItem(NAV_MAX_KEY));
    if (Number.isInteger(saved) && saved >= navIndex) return saved;
  } catch {
    // Ignore storage errors.
  }
  return navIndex;
})();
function setNavMax(next: number) {
  navMax = next;
  try {
    sessionStorage.setItem(NAV_MAX_KEY, String(next));
  } catch {
    // Ignore storage errors.
  }
}
if (typeof history.state?.verreNav !== "number") {
  history.replaceState({ ...(history.state ?? {}), verreNav: navIndex }, "", `${location.pathname}${location.search}${location.hash}`);
  setNavMax(navIndex);
}

const takingBack = new Map<string, Promise<ContentBlock[]>>();

/** Removes a queued message from the core and returns its content, or nothing once the agent has it. */
function takeQueued(threadId: string, queueId: string): Promise<ContentBlock[]> {
  const key = `${threadId}\n${queueId}`;
  const inflight = takingBack.get(key);
  if (inflight) return inflight.then(() => []);
  const taken = client()
    .request("threads.cancelQueued", { threadId, queueId })
    .then(({ cancelled }) => cancelled?.content ?? [])
    .finally(() => takingBack.delete(key));
  takingBack.set(key, taken);
  return taken;
}

function applyNavigatedRoute(route: Route) {
  set(routePatch(route));
  if (route.view === "thread") clearUnread(route.threadId);
}

export const actions = {
  navigate(route: Route, replace = false) {
    const url = routeToUrl(route);
    const currentUrl = `${location.pathname}${location.search}`;
    if (replace) {
      history.replaceState({ verreNav: navIndex }, "", url);
    } else if (url !== currentUrl) {
      navIndex += 1;
      setNavMax(navIndex);
      history.pushState({ verreNav: navIndex }, "", url);
    }
    applyNavigatedRoute(route);
  },

  canGoBack() {
    return navIndex > 0;
  },

  canGoForward() {
    return navIndex < navMax;
  },

  goBack() {
    if (navIndex <= 0) return false;
    history.back();
    return true;
  },

  goForward() {
    if (navIndex >= navMax) return false;
    history.forward();
    return true;
  },

  openLightbox(image: LightboxImage) {
    const previous = get().lightbox;
    if (previous?.revokeOnClose && previous.src !== image.src) URL.revokeObjectURL(previous.src);
    set({ lightbox: image });
  },

  closeLightbox() {
    const previous = get().lightbox;
    if (previous?.revokeOnClose) URL.revokeObjectURL(previous.src);
    set({ lightbox: null });
  },

  /** Alt+ArrowUp/Down: previous/next sidebar-listed thread (Active first, then recent). */
  cycleThread(delta: 1 | -1) {
    const order = sidebarOrder();
    if (order.length === 0) return;
    const route = get().route;
    const current = route.view === "thread" ? order.findIndex((thread) => thread.id === route.threadId) : -1;
    const next = order[(current + delta + order.length) % order.length]!;
    if (route.view !== "thread" || next.id !== route.threadId) actions.navigate({ view: "thread", threadId: next.id });
  },

  /** Alt+1..9: jump straight to the nth Active (awaiting_input/error/running) thread. */
  jumpToActive(index: number) {
    const thread = activeThreads()[index];
    if (thread) actions.navigate({ view: "thread", threadId: thread.id });
  },

  openRawDrawer() {
    set({ rightDrawer: { kind: "raw" } });
  },

  openChangesDrawer() {
    set({ rightDrawer: { kind: "changes" } });
  },

  toggleChangesDrawer() {
    set({ rightDrawer: get().rightDrawer?.kind === "changes" ? null : { kind: "changes" } });
  },

  openChildrenDrawer(parentId: string) {
    set({ rightDrawer: { kind: "children", parentId } });
    void loadChildren(parentId).catch(() => undefined);
  },

  openChildDrawer(threadId: string, fromParentId?: string) {
    set({ rightDrawer: fromParentId ? { kind: "child", threadId, fromParentId } : { kind: "child", threadId } });
  },

  /** Every session linked to a parent, including ones no tool call points at. */
  fetchChildren(parentId: string): Promise<ThreadSummary[]> {
    return loadChildren(parentId);
  },

  toggleSidebar() {
    setSidebarCollapsed(!usePrefs.getState().sidebarCollapsed);
  },

  markUnread(threadId: string) {
    const { route, threads, open, handoffGroups, unreadCompleted } = get();
    const thread = threads[threadId] ?? open[threadId]?.summary;
    const key = canonicalBadgeThreadId(threadId, handoffGroups);
    const anchor = threads[key] ?? open[key]?.summary;
    if (!thread || thread.parent || thread.internal || thread.archived || anchor?.archived || anchor?.internal) return;
    if (route.view === "thread" && canonicalBadgeThreadId(route.threadId, handoffGroups) === key) keptUnread = key;
    if (!unreadCompleted[key]) setUnread(key);
  },

  markSeen(threadId: string) {
    if (keptUnread === canonicalBadgeThreadId(threadId, get().handoffGroups)) keptUnread = null;
    clearUnread(threadId);
  },

  restoreUnread(threadId: string) {
    const thread = get().threads[threadId];
    const key = canonicalBadgeThreadId(threadId, get().handoffGroups);
    if (!thread || thread.archived || thread.parent || isThreadVisible(threadId) || get().unreadCompleted[key]) return;
    badgeClearedOnFocus = false;
    const unreadCompleted = { ...get().unreadCompleted, [key]: true };
    set({ unreadCompleted });
    saveUnreadCompleted(unreadCompleted);
  },

  closeDrawer() {
    set({ rightDrawer: null });
  },

  toggleRawDrawer() {
    set({ rightDrawer: get().rightDrawer?.kind === "raw" ? null : { kind: "raw" } });
  },

  clearResumedThread(threadId: string) {
    if (resumedThreadId === threadId) resumedThreadId = null;
    if (recovery) {
      if (recovery.threadId === threadId) {
        recovery.threadId = null;
        saveRecovery(true);
      }
      return;
    }
    try {
      if (localStorage.getItem(LAST_THREAD_KEY) === threadId) {
        localStorage.removeItem(LAST_THREAD_KEY);
      }
    } catch {
      // Ignore storage errors.
    }
  },

  openThread(threadId: string, force = false): Promise<void> {
    if (!force && get().open[threadId]) return Promise.resolve();
    const inflight = opening.get(threadId);
    if (inflight && !force) return inflight;
    const generation = (generations.get(threadId) ?? 0) + 1;
    generations.set(threadId, generation);
    const promise = (async () => {
      if (!force && !initialListsDone && !get().threadsLoaded) {
        await waitForInitialLists();
        if (generations.get(threadId) !== generation) return;
        if (closeAfterOpen.has(threadId)) {
          closeAfterOpen.delete(threadId);
          return;
        }
      }
      const result = await client().request("threads.open", { threadId, limit: 200, collapsed: true });
      if (generations.get(threadId) !== generation) return;
      if (resumedThreadId === threadId) resumedThreadId = null;
      if (closeAfterOpen.has(threadId)) {
        closeAfterOpen.delete(threadId);
        void client().request("threads.close", { threadId }).catch(() => undefined);
        return;
      }
      set({
        open: {
          ...get().open,
          [threadId]: {
            summary: result.thread,
            items: sortItems(result.items),
            hasMore: result.hasMore,
            seq: result.seq,
            options: result.options,
            commands: result.commands,
            usage: result.usage,
            queue: result.queue ?? [],
            compacting: result.compacting ?? false,
            holdScrollForSend: get().open[threadId]?.holdScrollForSend,
            sideAnswers: result.sideAnswers ?? get().open[threadId]?.sideAnswers ?? [],
            scrollSignal: get().open[threadId]?.scrollSignal ?? 0,
            loadingOlder: false,
          },
        },
        threads: { ...get().threads, [threadId]: result.thread },
      });
      const route = get().route;
      if (route.view === "thread" && route.threadId === threadId) rememberRoute(route);
      missingChildrenFetched.delete(threadId);
      if (result.thread.childCount > 0) {
        void loadChildren(threadId).catch(() => undefined);
      } else {
        syncMissingChildren(threadId, result.items);
      }
    })()
      .catch((error) => {
        const disconnected = error instanceof RpcFailure && error.code === "disconnected";
        if (!disconnected && (generations.get(threadId) !== generation || !abandonResume(threadId, error))) {
          toast.error(errorMessage(error));
        }
        throw error;
      })
      .finally(() => {
        if (opening.get(threadId) === promise) opening.delete(threadId);
      });
    opening.set(threadId, promise);
    return promise;
  },

  /** Keeps a thread open while at least one view shows it. */
  retain(threadId: string) {
    refs.set(threadId, (refs.get(threadId) ?? 0) + 1);
    closeAfterOpen.delete(threadId);
    void actions.openThread(threadId).catch(() => undefined);
  },

  release(threadId: string) {
    const count = (refs.get(threadId) ?? 1) - 1;
    if (count > 0) {
      refs.set(threadId, count);
      return;
    }
    refs.delete(threadId);
    setTimeout(() => {
      if (!refs.has(threadId)) actions.closeThread(threadId);
    }, 0);
  },

  closeThread(threadId: string) {
    if (opening.has(threadId)) {
      closeAfterOpen.add(threadId);
      return;
    }
    if (!get().open[threadId]) return;
    const open = { ...get().open };
    delete open[threadId];
    missingChildrenFetched.delete(threadId);
    set({ open });
    void client().request("threads.close", { threadId }).catch(() => undefined);
  },

  /** Fetches the previous page of items. Drops results if the thread reopened, or if the reader left
   * history and keeping the page would push the latest items out. */
  async loadOlder(threadId: string, wanted: () => boolean = () => true, keepLatest = false): Promise<"loaded" | "failed" | "skipped"> {
    const thread = timelineThread(get().open[threadId]);
    if (!thread || thread.loadingNewer || !thread.hasMore || thread.loadingOlder || (keepLatest && thread.history)) return "skipped";
    const before = thread.items[0]?.ordinal ?? Number.MAX_SAFE_INTEGER;
    const generation = generations.get(threadId);
    patchOpen(threadId, () => ({ loadingOlder: true }));
    try {
      const result = await client().request("threads.items", { threadId, before, limit: HISTORY_PAGE, collapsed: true });
      if (generations.get(threadId) !== generation) return "skipped";
      const latest = get().open[threadId];
      const evictsLatest = !!latest?.history || (latest?.items.length ?? 0) + result.items.length > MAX_LOADED;
      if (evictsLatest && !wanted()) {
        patchOpen(threadId, () => ({ loadingOlder: false }));
        return "skipped";
      }
      patchOpen(threadId, (current) => {
        if (!current.history !== !thread.history) return { loadingOlder: false };
        const base = current.history?.items ?? current.items;
        if (base[0]?.ordinal !== before) return { loadingOlder: false };
        const known = new Set(base.map((item) => item.id));
        const items = [...result.items.filter((item) => !known.has(item.id)), ...base];
        if (thread.history || items.length > MAX_LOADED) {
          if (keepLatest) return { loadingOlder: false };
          const older = items.slice(0, MAX_WINDOW);
          const lastOlder = older.at(-1);
          if (!lastOlder) return { loadingOlder: false };
          const tail = thread.history ? current.items : current.items.filter((item) => item.ordinal > lastOlder.ordinal);
          return { items: tail, hasMore: true, history: { items: older, hasMore: result.hasMore }, loadingOlder: false };
        }
        return {
          items,
          hasMore: result.hasMore,
          loadingOlder: false,
        };
      });
      syncMissingChildren(threadId, result.items);
      return "loaded";
    } catch (error) {
      if (generations.get(threadId) !== generation) return "skipped";
      patchOpen(threadId, () => ({ loadingOlder: false }));
      if (!wanted()) return "skipped";
      toast.error(errorMessage(error));
      return "failed";
    }
  },

  /** Reads one tool call in full and puts it in place of the collapsed one. */
  loadToolBody(threadId: string, itemId: string): Promise<void> {
    const generation = generations.get(threadId);
    const key = `${threadId}\n${itemId}\n${generation ?? 0}`;
    const pending = toolBodies.get(key);
    if (pending) return pending;
    const request = readToolBodyBounded(async () => {
      if (generations.get(threadId) !== generation) return;
      const { item } = await client().request("threads.item", { threadId, itemId });
        if (generations.get(threadId) !== generation || item.id !== itemId) return;
        const fill = (items: Item[]) =>
          items.some((current) => current.id === itemId && omittedBody(current))
            ? items.map((current) => (current.id === itemId ? item : current))
            : items;
        patchOpen(threadId, (thread) => ({
          items: fill(thread.items),
          ...(thread.history ? { history: { ...thread.history, items: fill(thread.history.items) } } : {}),
        }));
      })
      .finally(() => toolBodies.delete(key));
    toolBodies.set(key, request);
    return request;
  },

  loadToolBodies(threadId: string, itemIds: string[]): Promise<unknown> {
    return Promise.all(itemIds.slice(0, TOOL_BODY_READS).map((itemId) => actions.loadToolBody(threadId, itemId)));
  },

  followLatest(threadId: string) {
    if (get().open[threadId]?.history) patchOpen(threadId, () => ({ history: undefined, loadingNewer: false }));
  },

  async loadNewer(threadId: string, beforeCommit?: () => void): Promise<"loaded" | "failed" | "skipped"> {
    const thread = get().open[threadId];
    const history = thread?.history;
    if (!thread || !history || thread.loadingOlder || thread.loadingNewer) return "skipped";
    const lastHistory = history.items.at(-1);
    const firstTail = thread.items[0];
    if (!lastHistory || !firstTail) {
      actions.followLatest(threadId);
      return "skipped";
    }
    const after = lastHistory.ordinal;
    const before = firstTail.ordinal;
    const generation = generations.get(threadId);
    patchOpen(threadId, () => ({ loadingNewer: true }));
    try {
      const page = await client().request("threads.items", { threadId, before, after, limit: HISTORY_PAGE, collapsed: true });
      if (generations.get(threadId) !== generation) return "skipped";
      const latest = get().open[threadId];
      const window = latest?.history;
      if (!latest || window?.items.at(-1)?.ordinal !== after || latest.items[0]?.ordinal !== before) {
        patchOpen(threadId, () => ({ loadingNewer: false }));
        return "skipped";
      }
      beforeCommit?.();
      const knownHistory = new Set(window.items.map((item) => item.id));
      const appended = page.items.filter((item) => !knownHistory.has(item.id));
      const combined = [...window.items, ...appended];
      patchOpen(threadId, (current) => {
        if (!page.hasMore) {
          const knownTail = new Set(current.items.map((item) => item.id));
          const items = [...combined.filter((item) => !knownTail.has(item.id)), ...current.items];
          return { history: undefined, items, hasMore: window.hasMore, loadingNewer: false };
        }
        return {
          history: { items: combined.slice(-MAX_WINDOW), hasMore: window.hasMore || combined.length > MAX_WINDOW },
          loadingNewer: false,
        };
      });
      syncMissingChildren(threadId, appended);
      return "loaded";
    } catch (error) {
      patchOpen(threadId, () => ({ loadingNewer: false }));
      toast.error(errorMessage(error));
      return "failed";
    }
  },

  async loadThrough(threadId: string, ordinal: number, wanted: () => boolean) {
    const generation = generations.get(threadId);
    const thread = get().open[threadId];
    if (!thread || thread.history?.items.some((item) => item.ordinal === ordinal)) return;
    const tail = thread.items[0]?.ordinal;
    if (tail === undefined || tail <= ordinal || !thread.hasMore) {
      actions.followLatest(threadId);
      return;
    }
    let before = Math.min(tail, ordinal + HISTORY_PAGE / 2 + 1);
    let page = await client().request("threads.items", { threadId, before, limit: HISTORY_PAGE, collapsed: true });
    if (!wanted() || generations.get(threadId) !== generation) return;
    if (page.items.length > 0 && page.items[0]!.ordinal > ordinal && page.hasMore) {
      before = Math.min(tail, ordinal + 1);
      page = await client().request("threads.items", { threadId, before, limit: HISTORY_PAGE, collapsed: true });
      if (!wanted() || generations.get(threadId) !== generation) return;
    }
    if (!page.items.length) return;
    patchOpen(threadId, (current) => {
      if (current.items[0]?.ordinal !== tail) return {};
      if (before === tail && current.items.length < MAX_WINDOW) {
        const known = new Set(current.items.map((item) => item.id));
        return {
          history: undefined,
          hasMore: page.hasMore,
          items: [...page.items.filter((item) => !known.has(item.id)), ...current.items],
        };
      }
      return { history: page, items: current.items.slice(-200), hasMore: true };
    });
    syncMissingChildren(threadId, page.items);
  },

  openFind(threadId: string, query?: string, target: string | null = null) {
    const current = get().find;
    const kept = current?.threadId === threadId ? current.query : "";
    set({ find: { threadId, query: query ?? kept, target, focus: (current?.focus ?? 0) + 1 } });
  },

  setFindQuery(query: string) {
    const current = get().find;
    if (current) set({ find: { ...current, query, target: null } });
  },

  closeFind() {
    if (get().find) set({ find: null });
  },

  /** Takes the draft out of the composer at once and hands it to `deliver`. It comes back when it
   * could not be sent or the user takes it back. */
  async sendDraft(key: string, deliver: (content: ContentBlock[]) => Promise<void>) {
    const { [key]: draft, ...drafts } = get().drafts;
    if (!draft || isSending(get(), key)) return;
    const summary = get().threads[key] ?? get().open[key]?.summary;
    const running = summary?.status === "running" || summary?.status === "awaiting_input";
    const id = randomId();
    const outgoing: Outgoing = {
      id,
      draft,
      since: Date.now(),
      stage: "uploading",
      starting: !summary?.live,
      after: running ? null : lastUserOrdinal(get().open[key]),
    };
    set({ drafts, outgoing: { ...get().outgoing, [key]: outgoing } });
    patchOpen(key, (thread) => ({ history: undefined, loadingNewer: false, scrollSignal: thread.scrollSignal + 1 }));
    try {
      const images = await Promise.all(
        draft.attachments.map(async (image) => attachmentBlock(await actions.uploadAttachment(image), image.mimeType)),
      );
      if (get().outgoing[key]?.id !== id) return;
      patchOutgoing(key, id, { stage: "requested" });
      await deliver([
        ...(draft.text.trim() ? [{ type: "text" as const, text: draft.text }] : []),
        ...images,
        ...draft.mentioned
          .filter((path) => draft.text.includes(`@${path}`))
          .map((path) => ({ type: "file" as const, path, name: basename(path) })),
      ]);
      patchOutgoing(key, id, running ? null : { stage: "delivered" });
      setTimeout(() => patchOutgoing(key, id, null), DELIVERED_MS);
      persistDrafts(key);
    } catch (error) {
      if (get().outgoing[key]?.id !== id) return;
      returnOutgoing(key, id);
      if (!(error instanceof RpcFailure && error.code === "cancelled")) toast.error(attachmentErrorMessage(error));
    }
  },

  /** Takes a message back while its agent is still starting. Too late once the agent has it. */
  async cancelSend(key: string) {
    const outgoing = get().outgoing[key];
    if (outgoing?.stage === "uploading") {
      returnOutgoing(key, outgoing.id);
      return;
    }
    const attempt = sendAttempts.get(key);
    if (outgoing?.stage !== "requested" || !attempt) return;
    try {
      const { cancelled } = await client().request("threads.cancelSend", { clientMessageId: attempt.id });
      if (cancelled && sendAttempts.get(key) === attempt) takenBack.add(attempt.id);
    } catch (error) {
      takenBack.delete(attempt.id);
      toast.error(errorMessage(error));
    }
  },

  async send(threadId: string, content: ContentBlock[], draftKey = threadId) {
    const before = get().open[threadId];
    patchOpen(threadId, () => ({ history: undefined, loadingNewer: false }));
    const held = holdOutgoingScroll(threadId, before);
    let visible = false;
    try {
      await submitDraft(draftKey, threadId, (receipt) =>
        client().request("threads.send", { threadId, content, ...receipt }),
      );
      visible = await waitForOutgoingRow(threadId, before);
    } finally {
      if (held || visible) {
        patchOpen(threadId, (thread) => ({
          ...(held ? { holdScrollForSend: false } : {}),
          scrollSignal: thread.scrollSignal + Number(visible),
        }));
      }
    }
  },

  async handoffTurn(threadId: string, agentId: string, content: ContentBlock[], options: Record<string, string>) {
    const before = get().open;
    const target = JSON.stringify(["handoff", threadId, agentId, Object.entries(options).sort()]);
    const active = get().handoffGroups[threadId]?.active ?? threadId;
    patchOpen(active, () => ({ history: undefined, loadingNewer: false }));
    const held = holdOutgoingScroll(active, before[active]);
    try {
      const result = await submitDraft(threadId, target, (receipt) =>
        client().request("handoff.turn", { threadId, agentId, content, options, ...receipt }),
      );
      mergeSummaries([result.thread]);
      set({handoffGroups:{...get().handoffGroups,[result.group.anchor]:result.group}});
      // Delivery already happened. A failed subscription must not cause a resend.
      void actions.openThread(result.thread.id, true).catch((error) => toast.error(errorMessage(error)));
      await waitForOutgoingRow(result.thread.id, before[result.thread.id]);
      return result;
    } finally {
      if (held) patchOpen(active, () => ({ holdScrollForSend: false }));
    }
  },

  async forkThread(
    threadId: string,
    turnId?: string,
    draft?: ContentBlock[],
  ): Promise<{ thread: ThreadSummary; restoredImages: boolean } | null> {
    try {
      const result = await client().request("threads.fork", { threadId, ...(turnId ? { turnId } : {}) });
      set({ threads: { ...get().threads, [result.thread.id]: result.thread } });
      const restoredImages = draft ? actions.restoreDraft(result.thread.id, draft) : true;
      actions.navigate({ view: "thread", threadId: result.thread.id });
      return { thread: result.thread, restoredImages };
    } catch (error) {
      toast.error(errorMessage(error));
      return null;
    }
  },

  startBranchDraft(opts: {
    projectPath: string | null;
    agentId: string;
    branch: PendingBranch | null;
    draftContent?: ContentBlock[];
  }) {
    const draftId = randomId();
    const draftKey = newDraftKey(opts.projectPath, draftId);
    const restoredImages = opts.draftContent ? actions.restoreDraft(draftKey, opts.draftContent) : true;
    const branch = opts.branch;
    if (branch?.context) actions.updateDraft(draftKey, (draft) => ({ ...draft, branch }));
    actions.navigate({ view: "new", projectPath: opts.projectPath, agentId: opts.agentId, draftId });
    return { restoredImages, draftKey };
  },

  clearPendingBranch(draftKey: string) {
    if (get().drafts[draftKey]?.branch) actions.updateDraft(draftKey, (draft) => ({ ...draft, branch: undefined }));
  },

  async cancelQueued(threadId: string, queueId: string) {
    try {
      const content = await takeQueued(threadId, queueId);
      if (content.length === 0) return;
      if (!actions.restoreDraft(threadId, content)) setDraftNotice(threadId, "imagesLost");
      requestAnimationFrame(() => {
        const area = document.querySelector<HTMLTextAreaElement>(`textarea[data-composer="${CSS.escape(threadId)}"]`);
        if (area && !area.disabled) {
          area.focus();
          area.setSelectionRange(area.value.length, area.value.length);
        }
      });
    } catch (error) {
      toast.error(errorMessage(error));
    }
  },

  async start(agentId: string, cwd: string, content: ContentBlock[], options: Record<string, string>, key: string) {
    const target = JSON.stringify([agentId, cwd, Object.entries(options).sort()]);
    const { thread } = await submitDraft(key, target, (receipt) =>
      client().request("threads.start", { agentId, cwd, content, options, ...receipt }),
    );
    actions.clearPendingBranch(key);
    mergeSummaries([thread]);
    const sent = get().outgoing[key];
    if (sent) {
      set({ outgoing: { ...get().outgoing, [thread.id]: { ...sent, stage: "delivered", after: -1 } } });
      setTimeout(() => patchOutgoing(thread.id, sent.id, null), DELIVERED_MS);
    }
    const route = get().route;
    if (route.view === "new" && newDraftKey(route.projectPath, route.draftId) === key) {
      actions.navigate({ view: "thread", threadId: thread.id });
    } else if (!refs.has(thread.id) && !opening.has(thread.id) && !get().open[thread.id]) {
      void client().request("threads.close", { threadId: thread.id }).catch(() => undefined);
    }
    return thread;
  },

  /** Stop promptly and hold the host queue before taking confirmed unsubmitted drafts back. */
  async interrupt(threadId: string) {
    try {
      const queue = get().open[threadId]?.queue ?? [];
      await client().request("threads.interrupt", { threadId });
      // Only the host owns q: drafts. A native queue has its own delivery lifecycle.
      const returned: ContentBlock[][] = [];
      for (const { id } of queue) {
        if (!id.startsWith("q:")) continue;
        try {
          const content = await takeQueued(threadId, id);
          if (content.length) returned.push(content);
        } catch (error) {
          toast.error(errorMessage(error));
        }
      }
      for (const content of returned.reverse()) {
        if (!actions.restoreDraft(threadId, content)) setDraftNotice(threadId, "imagesLost");
      }
    } catch (error) {
      toast.error(errorMessage(error));
    }
  },

  async respond(threadId: string, requestId: string, resolution: RequestResolution) {
    try {
      await client().request("threads.respond", { threadId, requestId, resolution });
      return true;
    } catch (error) {
      toast.error(errorMessage(error));
      return false;
    }
  },

  async setOption(threadId: string, optionId: string, value: string) {
    patchOpen(threadId, (thread) => ({
      options: thread.options.map((option) => (option.id === optionId ? { ...option, currentValue: value } : option)),
    }));
    const submitted = get().open[threadId]?.options;
    try {
      const { options } = await client().request("threads.setOption", { threadId, optionId, value });
      patchOpen(threadId, (thread) => thread.options === submitted ? { options } : {});
      return options.some((option) => option.id === optionId && option.currentValue === value);
    } catch (error) {
      toast.error(errorMessage(error));
      if (get().open[threadId]?.options === submitted) void actions.openThread(threadId, true);
      return false;
    }
  },

  async updateThread(threadId: string, patch: { title?: string; archived?: boolean; pinned?: boolean }): Promise<boolean> {
    try {
      const { thread } = await client().request("threads.update", { threadId, ...patch });
      mergeSummaries([thread]);
      return true;
    } catch (error) {
      toast.error(errorMessage(error));
      return false;
    }
  },

  /** Permanently deletes the session through its agent's own interface. */
  async deleteThread(threadId: string, childIds: string[]): Promise<boolean> {
    try {
      await client().request("threads.delete", { threadId, childIds });
    } catch (error) {
      toast.error(errorMessage(error));
      return false;
    }
    const route = get().route;
    if (route.view === "thread" && route.threadId === threadId) actions.navigate({ view: "empty" }, true);
    return true;
  },

  async acknowledgeFailure(threadId: string, failureId: string) {
    try {
      const { thread } = await client().request("threads.acknowledgeFailure", { threadId, failureId });
      const current = get().threads[threadId] ?? get().open[threadId]?.summary;
      if (current?.unseenFailureId === failureId) mergeSummaries([thread]);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  },

  refreshGitStatus(cwd: string): Promise<GitStatusResult | null> {
    const inflight = gitInflight.get(cwd);
    if (inflight) return inflight;
    const promise = client()
      .request("workspace.gitStatus", { cwd })
      .then((status) => {
        const { [cwd]: _, ...gitStatusErrors } = get().gitStatusErrors;
        set({ gitStatus: { ...get().gitStatus, [cwd]: status }, gitStatusErrors });
        return status;
      })
      .catch((error) => {
        set({ gitStatusErrors: { ...get().gitStatusErrors, [cwd]: errorMessage(error) } });
        return null;
      })
      .finally(() => gitInflight.delete(cwd));
    gitInflight.set(cwd, promise);
    return promise;
  },

  refreshWorktrees(cwd: string): Promise<WorktreesResult | null> {
    const inflight = worktreeInflight.get(cwd);
    if (inflight) return inflight;
    const promise = client()
      .request("workspace.worktrees", { cwd })
      .then((result) => {
        set({ worktrees: { ...get().worktrees, [cwd]: result } });
        return result;
      })
      .catch(() => null)
      .finally(() => worktreeInflight.delete(cwd));
    worktreeInflight.set(cwd, promise);
    return promise;
  },

  async rollbackThread(threadId: string, beforeTurnId: string, lastSeenUserMessageId: string, content: ContentBlock[], allowBackgroundRelease: boolean) {
    const previous = get().drafts[threadId] ?? emptyDraft;
    const previousAttempt = sendAttempts.get(threadId);
    const wasUnconfirmed = get().unconfirmedDrafts[threadId];
    const restoredImages = actions.restoreDraft(threadId, content);
    const preserved = get().drafts[threadId];
    try {
      const result = await client().request("threads.rollback", {
        threadId, beforeTurnId, lastSeenUserMessageId,
        ...(allowBackgroundRelease ? { allowBackgroundRelease } : {}),
      });
      applySnapshot(threadId, result);
      const cwd = result.thread.cwd;
      if (cwd) void actions.refreshGitStatus(cwd);
      return { keepDraft: true, restoredImages };
    } catch (error) {
      const background = error instanceof RpcFailure && error.code === "background_work";
      if (!background) toast.error(errorMessage(error));
      const rejected = error instanceof RpcFailure && [
        "bad_request", "busy", "background_work", "not_found", "not_resumable", "auth_required", "unauthorized",
      ].includes(error.code);
      if (rejected && sameDraft(get().drafts[threadId], preserved)) {
        actions.updateDraft(threadId, () => previous);
        if (previousAttempt) {
          sendAttempts.set(threadId, previousAttempt);
          persistDrafts(threadId);
        }
        if (wasUnconfirmed) set({ unconfirmedDrafts: { ...get().unconfirmedDrafts, [threadId]: true } });
      }
      return { keepDraft: !rejected, restoredImages, background };
    }
  },

  openSideDrawer() {
    set({ rightDrawer: { kind: "side" } });
  },

  setSideDraft(threadId: string, text: string) {
    const { [threadId]: _, ...rest } = get().sideDrafts;
    set({ sideDrafts: text ? { ...rest, [threadId]: text } : rest });
  },

  /** Adds a quote to the end of the side question box and opens the side panel. */
  quoteAside(threadId: string, quote: string) {
    const current = get().sideDrafts[threadId] ?? "";
    const { text } = insertBlock(current, current.length, current.length, quote);
    set({ sideDrafts: { ...get().sideDrafts, [threadId]: text }, rightDrawer: { kind: "side" } });
  },

  clearSide(threadId: string) {
    const { [threadId]: _, ...sideQuestions } = get().sideQuestions;
    set({ sideQuestions });
    if (!get().open[threadId]?.sideAnswers.length) return;
    client()
      .request("threads.clearSideAnswers", { threadId })
      .then(() => patchOpen(threadId, () => ({ sideAnswers: [] })))
      .catch((error: unknown) => toast.error(errorMessage(error)));
  },

  askSide(threadId: string, question: string) {
    const earlier = get().sideQuestions[threadId] ?? [];
    const id = ++sideQuestionSeq;
    set({ sideQuestions: { ...get().sideQuestions, [threadId]: [...earlier, { id, question, error: null }] } });
    const settle = (error: string | null) => {
      const settled = (get().sideQuestions[threadId] ?? []).flatMap((entry) =>
        entry.id !== id ? [entry] : error === null ? [] : [{ ...entry, error }],
      );
      set({ sideQuestions: { ...get().sideQuestions, [threadId]: settled } });
    };
    client()
      .request("threads.sideQuestion", { threadId, question })
      .then(({ answer }) => {
        settle(null);
        // The core reports the answer it kept just before this. Older ones keep none.
        patchOpen(threadId, ({ sideAnswers }) =>
          sideAnswers.some((side) => side.question === question && side.answer === answer)
            ? {}
            : { sideAnswers: [...sideAnswers, { id: `local:${id}`, ts: Date.now(), question, answer }] },
        );
      })
      .catch((error: unknown) => settle(errorMessage(error)));
  },

  async rewindFiles(threadId: string, userMessageId: string, dryRun: boolean): Promise<RewindFilesResult> {
    const result = await client().request("threads.rewindFiles", { threadId, userMessageId, dryRun });
    if (!dryRun && result.canRewind) {
      const cwd = threadCwd(threadId);
      if (cwd) void actions.refreshGitStatus(cwd);
    }
    return result;
  },

  openPreviewDrawer(cwd: string, path: string, line?: number) {
    set({ rightDrawer: { kind: "preview", cwd, path, ...(line ? { line } : {}) } });
  },

  async openExternal(cwd: string, target: OpenTarget, path?: string, line?: number) {
    await client()
      .request("workspace.openExternal", { cwd, target, ...(path ? { path } : {}), ...(line ? { line } : {}) })
      .catch((error) => toast.error(errorMessage(error)));
  },

  async attach(threadId: string) {
    if (get().attaching[threadId]) return;
    set({ attaching: { ...get().attaching, [threadId]: true } });
    try {
      await client().request("threads.attach", { threadId });
      toast.info(translate(resolvedLanguage(usePrefs.getState().language), "thread.attached"));
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      const { [threadId]: _, ...attaching } = get().attaching;
      set({ attaching });
    }
  },
  async detach(threadId: string, force = false): Promise<boolean> {
    try {
      await client().request("threads.detach", force ? { threadId, force } : { threadId });
      return true;
    } catch (error) {
      if (!force && error instanceof RpcFailure && error.code === "background_work") {
        useStore.setState({ detachPrompt: { threadId, message: error.message } });
      } else {
        toast.error(errorMessage(error));
      }
      return false;
    }
  },

  dismissDetachPrompt() {
    useStore.setState({ detachPrompt: null });
  },

  async addProject(path: string) {
    const project = await client().request("projects.add", { path });
    if (!get().projects.some((p) => p.path === project.path)) set({ projects: [...get().projects, project] });
    return project;
  },

  /** Next page of the flat, newest-first list. */
  async loadMoreThreads() {
    const cursor = get().threadsCursor;
    if (!cursor || get().loadingMore) return;
    set({ loadingMore: true });
    try {
      const page = await client().request("threads.list", { ...rootListParams(), limit: FIRST_PAGE, cursor });
      mergeSummaries(page.threads);
      set({ threadsCursor: page.nextCursor });
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      set({ loadingMore: false });
    }
  },

  /** More threads of one project, independent of the flat list. */
  async loadProjectThreads(path: string) {
    const cursors = get().projectCursors;
    if (cursors[path] === null || get().loadingMore) return;
    set({ loadingMore: true });
    try {
      const cursor = cursors[path];
      const page = await client().request("threads.list", {
        projectPath: path,
        ...rootListParams(),
        limit: PROJECT_PAGE,
        ...(cursor ? { cursor } : {}),
      });
      mergeSummaries(page.threads);
      set({ projectCursors: { ...get().projectCursors, [path]: page.nextCursor } });
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      set({ loadingMore: false });
    }
  },

  async refreshAgents() {
    await fetchAgents(true);
    await actions.checkAgentUpdates(true);
  },

  async checkAgentUpdates(force = false) {
    set({ checkingAgentUpdates: true });
    try {
      const updates = await client().request("agents.checkUpdates", { force });
      set({ agentUpdates: updates });
      return updates;
    } catch {
      return get().agentUpdates;
    } finally {
      set({ checkingAgentUpdates: false });
    }
  },

  async updateAgent(agentId: string) {
    if (get().updatingAgents[agentId]) return null;
    set({ updatingAgents: { ...get().updatingAgents, [agentId]: true } });
    try {
      const result = await client().request("agents.update", { agentId });
      set({
        agents: result.agents,
        agentUpdates: { ...get().agentUpdates, [agentId]: result.updateInfo },
      });
      if (result.updated) {
        toast.info(result.message);
      } else {
        toast.error(result.message);
      }
      return result;
    } catch (error) {
      toast.error(errorMessage(error));
      return null;
    } finally {
      const next = { ...get().updatingAgents };
      delete next[agentId];
      set({ updatingAgents: next });
    }
  },

  async archiveProjectThreads(path: string, threadIds?: string[]) {
    return client().request("projects.archiveThreads", { path, threadIds });
  },

  async setThreadsArchived(threadIds: string[], archived: boolean) {
    const failed: string[] = [];
    let firstError: string | null = null;
    for (const threadId of threadIds) {
      try {
        const { thread } = await client().request("threads.update", { threadId, archived });
        mergeSummaries([thread]);
      } catch (error) {
        failed.push(threadId);
        firstError ??= errorMessage(error);
      }
    }
    return { failed, firstError };
  },
  /** Resolves to false when the folder stays listed because sessions still point at it. */
  async removeProject(path: string) {
    await client().request("projects.remove", { path });
    const { projects } = await client().request("projects.list", {});
    set({ projects });
    return !projects.some((project) => project.path === path);
  },

  async updateProject(path: string, patch: { name?: string; pinned?: boolean; hidden?: boolean }) {
    try {
      const project = await client().request("projects.update", { path, ...patch });
      set({ projects: get().projects.map((p) => (p.path === path ? project : p)) });
    } catch (error) {
      toast.error(errorMessage(error));
    }
  },

  /** Records an explicit choice so the default expand rule no longer applies to this project. */
  toggleProject(path: string, currentlyCollapsed: boolean) {
    const projectExpanded = { ...get().projectExpanded, [path]: currentlyCollapsed };
    savePrefs({ projectExpanded });
    set({ projectExpanded });
  },

  setSettings(settings: Settings) {
    set({ settings });
  },

  /** Where quick chats live decides which threads the sidebar lists as quick chats. */
  setStorage(storage: StorageStatus) {
    storageWrites += 1;
    const quickChatDirs = [storage.quickChats.path, ...storage.earlierQuickChats.map((folder) => folder.path)];
    set((state) => ({ storage, ...(state.app ? { app: { ...state.app, quickChatDirs } } : {}) }));
  },

  /** A status read that a change overtook is dropped, so the page never steps back. A refresh
   * asked for while one is under way reads once more after it. */
  refreshStorage(): Promise<void> {
    if (storageRead) {
      storageReadAgain = true;
      return storageRead;
    }
    const writes = storageWrites;
    storageRead = client()
      .request("storage.status", {})
      .then((storage) => {
        if (storageWrites === writes) actions.setStorage(storage);
      })
      .finally(() => {
        storageRead = null;
        if (storageReadAgain) {
          storageReadAgain = false;
          void actions.refreshStorage().catch(() => undefined);
        }
      });
    return storageRead;
  },

  setFilters(patch: Partial<Filters>) {
    const previous = get().filters;
    const filters = { ...previous, ...patch };
    savePrefs({ filters }, true);
    set({ filters });
    if ((prefsLoaded || get().threadsLoaded) && (filters.showInternal !== previous.showInternal || filters.sources.join(",") !== previous.sources.join(","))) {
      void loadThreads().catch((error) => toast.error(errorMessage(error)));
    }
  },

  retargetNewDraft(from: string | null, to: string | null) {
    const source = newDraftKey(from);
    const destination = newDraftKey(to);
    const current = get().drafts;
    const draft = current[source];
    if (!draft || source === destination || sendAttempts.has(source) || get().outgoing[source] || current[destination]) return;
    if (draftStorageLocal) {
      const saved = restoreLocalDrafts()?.[destination];
      if (saved) {
        set({ drafts: { ...current, [destination]: saved } });
        return;
      }
    }
    const drafts = { ...current, [destination]: draft };
    delete drafts[source];
    set({ drafts });
    persistDrafts(destination, source);
  },

  updateDraft(key: string, update: (draft: Draft) => Draft) {
    const drafts = { ...get().drafts };
    const previous = drafts[key] ?? emptyDraft;
    const draft = update(previous);
    const changed = draft.text !== previous.text || draft.attachments !== previous.attachments || draft.mentioned !== previous.mentioned;
    if (changed && !isSending(get(), key)) {
      sendAttempts.delete(key);
    }
    if (draft.text || draft.attachments.length || draft.mentioned.length || draft.branch) drafts[key] = draft;
    else delete drafts[key];
    if (draft.attachments.length && get().draftNotices[key] === "imagesLost") setDraftNotice(key, null);
    if (changed && get().unconfirmedDrafts[key]) {
      const unconfirmedDrafts = { ...get().unconfirmedDrafts };
      delete unconfirmedDrafts[key];
      set({ drafts, unconfirmedDrafts });
    } else {
      set({ drafts });
    }
    persistDrafts(key);
  },

  /** Puts a sent message back in the composer, above whatever is already there. Returns false when
   * part of it has no data left to restore. */
  restoreDraft(key: string, content: ContentBlock[]): boolean {
    const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
    const mentioned = content.flatMap((block) => (block.type === "file" ? [block.path] : []));
    const images = content.filter((block) => block.type === "image");
    const attachments = images.flatMap(({ mimeType, data }) => {
      if (!data) return [];
      const blob = new Blob([Uint8Array.from(atob(data), (char) => char.charCodeAt(0))], { type: mimeType });
      return [{ id: nextAttachmentId(), mimeType, size: blob.size, blob, url: URL.createObjectURL(blob) }];
    });
    actions.updateDraft(key, (current) => ({
      ...current,
      text: [text, current.text].filter((part) => part.trim()).join("\n\n"),
      attachments: [...attachments, ...current.attachments],
      mentioned: [...new Set([...mentioned, ...current.mentioned])],
    }));
    actions.uploadAttachments(attachments);
    return attachments.length === images.length;
  },

  /** Resolves to the core's id for an attached image, uploading it first when that has not happened. */
  uploadAttachment(attachment: DraftAttachment): Promise<string> {
    const running = uploads.get(attachment.id);
    if (running) return running;
    if (attachment.ref) return Promise.resolve(attachment.ref);
    const upload = addAttachment(attachment.blob!)
      .then(({ id, mimeType, sizeBytes }) => {
        if (!patchAttachment(attachment.id, { ref: id, mimeType, size: sizeBytes })) void removeAttachment(id).catch(() => undefined);
        return id;
      })
      .finally(() => uploads.delete(attachment.id));
    uploads.set(attachment.id, upload);
    return upload;
  },

  /** Uploads images as soon as they are attached. A lost connection is tried again on sending. */
  uploadAttachments(attachments: DraftAttachment[]) {
    for (const attachment of attachments) {
      if (attachment.ref) continue;
      void actions.uploadAttachment(attachment).catch((error) => {
        if (!isFinalRejection(error)) return;
        dropAttachment(attachment.id);
        toast.error(attachmentErrorMessage(error));
      });
    }
  },

  /** Reads a restored image back for its preview, or says so when the core no longer has it. */
  async loadAttachment({ id, ref, url }: DraftAttachment) {
    if (!ref || url || previews.has(id)) return;
    previews.add(id);
    try {
      const loaded = URL.createObjectURL(await readAttachment(ref));
      if (!patchAttachment(id, { url: loaded })) URL.revokeObjectURL(loaded);
    } catch (error) {
      if (!(error instanceof AttachmentError) || error.reason !== "gone") return;
      const key = Object.keys(get().drafts).find((entry) => holds(get().drafts[entry]!, id)) ??
        Object.keys(get().outgoing).find((entry) => holds(get().outgoing[entry]!.draft, id));
      if (key) {
        // A lost preview must not turn a receipt lookup into a fresh, partial send.
        if (!sendAttempts.has(key)) dropAttachment(id);
        setDraftNotice(key, "imagesLost");
      }
    } finally {
      previews.delete(id);
    }
  },

  dismissDraftNotice(key: string) {
    setDraftNotice(key, null);
  },

  dismissUnconfirmedDraft(key: string) {
    if (!get().unconfirmedDrafts[key]) return;
    const unconfirmedDrafts = { ...get().unconfirmedDrafts };
    delete unconfirmedDrafts[key];
    set({ unconfirmedDrafts });
  },

  confirmVerbatimResend(key: string) {
    sendAttempts.delete(key);
    persistDrafts(key);
    if (get().unconfirmedDrafts[key]) {
      const unconfirmedDrafts = { ...get().unconfirmedDrafts };
      delete unconfirmedDrafts[key];
      set({ unconfirmedDrafts });
    }
  },

  async checkUpdate(silent = false): Promise<UpdateCheckResult | null> {
    if (get().updateChecking) return get().updateCheck;
    set({ updateChecking: true });
    try {
      const updateCheck = await client().request("app.checkUpdate", {});
      set({ updateCheck, updateChecking: false });
      return updateCheck;
    } catch (error) {
      set({ updateChecking: false });
      if (!silent) toast.error(errorMessage(error));
      return null;
    }
  },

  dismissUpdateConfirm() {
    set({ updateConfirm: null });
  },

  async installUpdate(force = false) {
    if (get().updateInstalling) return;
    set({ updateInstalling: true, updateProgress: null, updateConfirm: null });
    try {
      const result = await client().request("app.installUpdate", force ? { force } : {});
      if (!result.restarting) {
        set({ updateInstalling: false });
      }
    } catch (error) {
      if (!force && error instanceof RpcFailure && error.code === "background_work") {
        set({ updateInstalling: false, updateConfirm: error.message });
      } else {
        set({ updateInstalling: false });
        toast.error(errorMessage(error));
      }
    }
  },
};

/** Keys of the projects the user hid. Hiding covers threads whose folder is the project itself,
 * not projects in its subfolders; the core's search applies the same rule. */
export function hiddenProjectKeys(projects: readonly Pick<Project, "path" | "hidden">[]) {
  return new Set(projects.filter((project) => project.hidden).map((project) => normalizePathKey(project.path)));
}

/** Threads that live in a project the user hid stay out of lists and search unless shown. */
export function useHiddenFilter() {
  const projects = useStore((s) => s.projects);
  const showHidden = useStore((s) => s.filters.showHidden);
  const hidden = hiddenProjectKeys(projects);
  return (thread: ThreadSummary) => showHidden || !hidden.has(normalizePathKey(thread.cwd));
}

export function useCanManageHost() {
  return useStore((s) => !!s.app && (!s.app.remoteClient || s.app.manageHost));
}

/** The desktop's own window, not a paired phone: only it may open folders, editors and terminals. */
export function useIsLocalDesktop() {
  return useStore((s) => s.app !== null && !s.app.remoteClient);
}
