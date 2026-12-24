import type { AgentMentionsParams } from "./bindings/AgentMentionsParams";
import type { AgentMentionsResult } from "./bindings/AgentMentionsResult";
import type { AgentOptionsParams } from "./bindings/AgentOptionsParams";
import type { AgentOptionsResult } from "./bindings/AgentOptionsResult";
import type { AgentsResult } from "./bindings/AgentsResult";
import type { AppInfo } from "./bindings/AppInfo";
import type { AuthenticateParams } from "./bindings/AuthenticateParams";
import type { AuthenticateResult } from "./bindings/AuthenticateResult";
import type { BadgeParams } from "./bindings/BadgeParams";
import type { Empty } from "./bindings/Empty";
import type { FsFindParams } from "./bindings/FsFindParams";
import type { FsFindResult } from "./bindings/FsFindResult";
import type { FsListParams } from "./bindings/FsListParams";
import type { FsListResult } from "./bindings/FsListResult";
import type { GitDiffParams } from "./bindings/GitDiffParams";
import type { GitDiffResult } from "./bindings/GitDiffResult";
import type { GitStatusResult } from "./bindings/GitStatusResult";
import type { HelloParams } from "./bindings/HelloParams";
import type { NotifyParams } from "./bindings/NotifyParams";
import type { OpenExternalParams } from "./bindings/OpenExternalParams";
import type { OptionsResult } from "./bindings/OptionsResult";
import type { PairingParams } from "./bindings/PairingParams";
import type { Pairing } from "./bindings/Pairing";
import type { Prefs } from "./bindings/Prefs";
import type { PresenceParams } from "./bindings/PresenceParams";
import type { PushStatus } from "./bindings/PushStatus";
import type { PushSubscribeParams } from "./bindings/PushSubscribeParams";
import type { Project } from "./bindings/Project";
import type { ProjectAddParams } from "./bindings/ProjectAddParams";
import type { ProjectArchiveParams } from "./bindings/ProjectArchiveParams";
import type { ProjectArchiveResult } from "./bindings/ProjectArchiveResult";
import type { ProjectUpdateParams } from "./bindings/ProjectUpdateParams";
import type { ProjectsResult } from "./bindings/ProjectsResult";
import type { RemoteRevokeParams } from "./bindings/RemoteRevokeParams";
import type { RemoteSetParams } from "./bindings/RemoteSetParams";
import type { RemoteStatus } from "./bindings/RemoteStatus";
import type { RewindFilesResult } from "./bindings/RewindFilesResult";
import type { SearchParams } from "./bindings/SearchParams";
import type { SearchResult } from "./bindings/SearchResult";
import type { ServerEvent } from "./bindings/ServerEvent";
import type { Settings } from "./bindings/Settings";
import type { SettingsUpdateParams } from "./bindings/SettingsUpdateParams";
import type { StorageSetParams } from "./bindings/StorageSetParams";
import type { StorageStatus } from "./bindings/StorageStatus";
import type { ThreadAcknowledgeFailureParams } from "./bindings/ThreadAcknowledgeFailureParams";
import type { ThreadForkParams } from "./bindings/ThreadForkParams";
import type { ThreadDeleteParams } from "./bindings/ThreadDeleteParams";
import type { ThreadDetachParams } from "./bindings/ThreadDetachParams";
import type { ThreadIdParams } from "./bindings/ThreadIdParams";
import type { ThreadTurnsResult } from "./bindings/ThreadTurnsResult";
import type { ThreadFindParams } from "./bindings/ThreadFindParams";
import type { ThreadFindResult } from "./bindings/ThreadFindResult";
import type { ThreadItemParams } from "./bindings/ThreadItemParams";
import type { ThreadItemResult } from "./bindings/ThreadItemResult";
import type { ThreadItemsParams } from "./bindings/ThreadItemsParams";
import type { ThreadItemsResult } from "./bindings/ThreadItemsResult";
import type { ThreadOpenParams } from "./bindings/ThreadOpenParams";
import type { ThreadOpenResult } from "./bindings/ThreadOpenResult";
import type { ThreadCancelSendParams } from "./bindings/ThreadCancelSendParams";
import type { ThreadCancelSendResult } from "./bindings/ThreadCancelSendResult";
import type { ThreadQueueCancelParams } from "./bindings/ThreadQueueCancelParams";
import type { ThreadQueueCancelResult } from "./bindings/ThreadQueueCancelResult";
import type { ThreadRawParams } from "./bindings/ThreadRawParams";
import type { ThreadRawResult } from "./bindings/ThreadRawResult";
import type { ThreadRespondParams } from "./bindings/ThreadRespondParams";
import type { ThreadResult } from "./bindings/ThreadResult";
import type { ThreadRewindFilesParams } from "./bindings/ThreadRewindFilesParams";
import type { ThreadRollbackParams } from "./bindings/ThreadRollbackParams";
import type { ThreadSideQuestionParams } from "./bindings/ThreadSideQuestionParams";
import type { ThreadSideQuestionResult } from "./bindings/ThreadSideQuestionResult";
import type { ThreadSendParams } from "./bindings/ThreadSendParams";
import type { ThreadSetOptionParams } from "./bindings/ThreadSetOptionParams";
import type { ThreadStartParams } from "./bindings/ThreadStartParams";
import type { ThreadUpdateParams } from "./bindings/ThreadUpdateParams";
import type { ThreadsListParams } from "./bindings/ThreadsListParams";
import type { ThreadsListResult } from "./bindings/ThreadsListResult";
import type { UpdateCheckResult } from "./bindings/UpdateCheckResult";
import type { UpdateInstallParams } from "./bindings/UpdateInstallParams";
import type { UpdateInstallResult } from "./bindings/UpdateInstallResult";
import type { WorkspaceFileParams } from "./bindings/WorkspaceFileParams";
import type { WorkspaceFileResult } from "./bindings/WorkspaceFileResult";
import type { WorkspacePathParams } from "./bindings/WorkspacePathParams";
import type { WorktreesResult } from "./bindings/WorktreesResult";

export const PROTOCOL_VERSION = 1;
export type ArtifactImageGrant = { project: string; directory: string };
export type ImagePreviewFailure = "missing" | "not_shared" | "unsafe" | "unsupported" | "too_large" | "read_failed" | "source_unavailable";
export type ImagePreviewResult = { status: "ready"; file: WorkspaceFileResult } | { status: "unavailable"; reason: ImagePreviewFailure };
export type HandoffMarkerOrder = {
  stats?: { entries: number; sessions: number; activities: number; tokens: number; omitted: number; excerpts: number };
  deliveredAt?: number; after?: [string, string][] };
export type HandoffGroup = {
  anchor: string;
  members: string[];
  active: string;
  markers: string[];
  markerOrder?: Record<string, HandoffMarkerOrder>;
};
export type HandoffFindMatch = { threadId: string; itemId: string; ordinal: number; orderTime: number; count: number };
export type AgentInstallSource = "npm" | "self_managed" | "desktop_bundled" | "unknown";
export type AgentUpdateState = "up_to_date" | "update_available" | "desktop_managed" | "manual_only" | "check_failed" | "unsupported";
export type AgentUpdateInfo = {
  agentId: string;
  currentVersion: string | null;
  latestVersion: string | null;
  installSource: AgentInstallSource;
  desktopApp: string | null;
  state: AgentUpdateState;
  canAutoUpdate: boolean;
  updateCommandLabel: string | null;
  error: string | null;
  checkedAt: number;
};
export type AgentUpdateResult = {
  agentId: string;
  updated: boolean;
  previousVersion: string | null;
  newVersion: string | null;
  message: string;
  requiresManualUpdate: boolean;
  agents: AgentsResult["agents"];
  updateInfo: AgentUpdateInfo;
};

export interface Methods {
  "app.hello": [HelloParams, AppInfo];
  "handoff.group": [ThreadIdParams, HandoffGroup];
  "handoff.groups": [Empty, HandoffGroup[]];
  "handoff.find": [ThreadFindParams, { matches: HandoffFindMatch[] }];
  "handoff.branchContext": [{ threadId: string; sourceThreadId: string; itemId: string; includeItem: boolean }, { context: string; itemCount: number; omittedCount: number }];
  "handoff.turn": [{ threadId: string; agentId: string; content: ThreadStartParams["content"]; options: Record<string, string>; clientMessageId: string; recoverOnly?: boolean }, ThreadResult & { group: HandoffGroup; omitted: number }];
  "handoff.link": [{ sourceId: string; targetId: string }, { members: string[] }];
  "app.ping": [Empty, Empty];
  "agents.list": [Empty, AgentsResult];
  "agents.refresh": [Empty, AgentsResult];
  "agents.authenticate": [AuthenticateParams, AuthenticateResult];
  "agents.options": [AgentOptionsParams, AgentOptionsResult];
  "agents.codexUsageLimits": [Empty, import("./bindings/RateLimit").RateLimit[]];
  "agents.checkUpdates": [{ force?: boolean }, Record<string, AgentUpdateInfo>];
  "agents.update": [{ agentId: string }, AgentUpdateResult];
  "threads.compact": [{ threadId: string; instructions?: string }, Empty];
  "threads.codexCommand": [{threadId:string;command:"goal"|"feedback";argument:string;confirmed?:boolean}, {goal?:{objective:string;status:string;tokensUsed:number;tokenBudget?:number|null}|null;feedbackId?:string}];
  "agents.mentions": [AgentMentionsParams, AgentMentionsResult];
  "projects.list": [Empty, ProjectsResult];
  "projects.add": [ProjectAddParams, Project];
  "projects.remove": [ProjectAddParams, Empty];
  "projects.archiveThreads": [ProjectArchiveParams, ProjectArchiveResult];
  "projects.update": [ProjectUpdateParams, Project];
  "projects.icon": [{path:string;file?:string}, string|null];
  "projects.images": [{path:string;query:string}, string[]];
  "threads.list": [ThreadsListParams, ThreadsListResult];
  "threads.active": [Empty, ThreadsListResult];
  "threads.open": [ThreadOpenParams, ThreadOpenResult];
  "threads.close": [ThreadIdParams, Empty];
  "threads.items": [ThreadItemsParams, ThreadItemsResult];
  "threads.item": [ThreadItemParams, ThreadItemResult];
  "threads.find": [ThreadFindParams, ThreadFindResult];
  "threads.start": [ThreadStartParams, ThreadResult];
  "threads.send": [ThreadSendParams, Empty];
  "threads.cancelSend": [ThreadCancelSendParams, ThreadCancelSendResult];
  "threads.cancelQueued": [ThreadQueueCancelParams, ThreadQueueCancelResult];
  "threads.fork": [ThreadForkParams, ThreadResult];
  "threads.interrupt": [ThreadIdParams, Empty];
  "threads.setOption": [ThreadSetOptionParams, OptionsResult];
  "threads.respond": [ThreadRespondParams, Empty];
  "threads.update": [ThreadUpdateParams, ThreadResult];
  "threads.acknowledgeFailure": [ThreadAcknowledgeFailureParams, ThreadResult];
  "threads.attach": [ThreadIdParams, Empty];
  "threads.detach": [ThreadDetachParams, Empty];
  "threads.deletePreview": [ThreadIdParams, string[]];
  "threads.delete": [ThreadDeleteParams, Empty];
  "threads.raw": [ThreadRawParams, ThreadRawResult];
  "threads.rollback": [ThreadRollbackParams, ThreadOpenResult];
  "threads.rewindFiles": [ThreadRewindFilesParams, RewindFilesResult];
  "threads.sideQuestion": [ThreadSideQuestionParams, ThreadSideQuestionResult];
  "threads.clearSideAnswers": [ThreadIdParams, Empty];
  "search.threads": [SearchParams & {projectPath?:string}, SearchResult];
  "fs.list": [FsListParams, FsListResult];
  "fs.find": [FsFindParams, FsFindResult];
  "workspace.gitStatus": [WorkspacePathParams, GitStatusResult];
  "workspace.gitDiff": [GitDiffParams, GitDiffResult];
  "imagePreview.read": [{ threadId: string; path: string }, ImagePreviewResult];
  "artifactImages.list": [Empty, ArtifactImageGrant[]];
  "artifactImages.revoke": [ArtifactImageGrant, ArtifactImageGrant[]];
  "workspace.readFile": [WorkspaceFileParams, WorkspaceFileResult];
  "workspace.worktrees": [WorkspacePathParams, WorktreesResult];
  "workspace.openExternal": [OpenExternalParams, Empty];
  "app.notify": [NotifyParams, Empty];
  "app.setBadge": [BadgeParams, Empty];
  "app.presence": [PresenceParams, Empty];
  "push.status": [Empty, PushStatus];
  "push.subscribe": [PushSubscribeParams, PushStatus];
  "push.unsubscribe": [Empty, PushStatus];
  "threads.turns": [ThreadIdParams, ThreadTurnsResult];
  "app.checkUpdate": [Empty, UpdateCheckResult];
  "app.installUpdate": [UpdateInstallParams, UpdateInstallResult];
  "settings.get": [Empty, Settings];
  "settings.update": [SettingsUpdateParams, Settings];
  "prefs.get": [Empty, Prefs];
  "prefs.set": [Prefs, Empty];
  "remote.status": [Empty, RemoteStatus];
  "remote.set": [RemoteSetParams, RemoteStatus];
  "remote.createPairing": [PairingParams, Pairing];
  "remote.revokeDevice": [RemoteRevokeParams, RemoteStatus];
  "storage.status": [Empty, StorageStatus];
  "storage.set": [StorageSetParams, StorageStatus];
  "storage.clearDiagnostics": [Empty, StorageStatus];
}

export type Method = keyof Methods;
export type Params<M extends Method> = Methods[M][0];
export type Result<M extends Method> = Methods[M][1];

export type ConnectionStatus = "connecting" | "open" | "closed";

export type StatusListener = (
  status: ConnectionStatus,
  detail: { info: AppInfo | null; reconnected: boolean },
) => void;

export class RpcFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** One connection to a Verre core, real or mocked. */
export interface Transport {
  request<M extends Method>(method: M, params: Params<M>, options?: { signal?: AbortSignal }): Promise<Result<M>>;
  onEvent(listener: (event: ServerEvent) => void): () => void;
  onStatus(listener: StatusListener): () => void;
  status(): ConnectionStatus;
  start(): void;
}

export interface AuthApi {
  session(): Promise<{ authenticated: boolean; remoteClient: boolean } | null>;
  local(token: string): Promise<{ ok: boolean; remoteClient?: boolean }>;
  pair(code: string, deviceName: string, proposedSession: string, remember: boolean): Promise<{ ok: boolean; message?: string; status?: number }>;
}
