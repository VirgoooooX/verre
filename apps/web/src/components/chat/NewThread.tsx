import { ChevronDownIcon, FolderGit2Icon, GitForkIcon, RefreshCwIcon, SlidersHorizontalIcon, XIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { client } from "~/api/client";
import type { AgentInfo, ConfigOption, SlashCommand, WorktreeInfo, WorktreesResult } from "~/api/types";
import { useT } from "~/i18n";
import { basename, samePath, tildePath } from "~/lib/format";
import { cn } from "~/lib/utils";
import { getPrefs, savePrefs, usePrefs } from "~/state/prefs";
import { actions, newDraftKey, useStore, shownOutgoing } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import { AgentIcon } from "../AgentIcon";
import { ProjectIcon } from "~/ext/project/ProjectIcon";
import { SignInMethods } from "../SignIn";
import { FolderBrowser } from "../FolderBrowser";
import { MobileSidebarButton } from "../Shell";
import { isQuickChatFolder, isScratchOrTempPath } from "../sidebar/Sidebar";
import { Menu, MenuGroupLabel, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/overlay";
import { useHeaderChromeClass, useWindowDragProps } from "../WindowChrome";
import { Composer } from "./Composer";
import { prependBranchContext } from "~/ext/handoff/handoff";
import { OutgoingMessage } from "./OutgoingMessage";
import { ProjectPicker, projectActivityAt } from "./ProjectPicker";
import { composerControlClass } from "./OptionPicker";


function usable(agent: AgentInfo) {
  return agent.installed && !agent.error;
}

export function NewThread({ projectPath, agentId: routeAgent, draftId }: {
  projectPath: string | null;
  agentId: string | null;
  draftId?: string;
}) {
  const t = useT();
  const agents = useStore((s) => s.agents);
  const agentsLoading = useStore((s) => s.agentsLoading);
  const settings = useStore((s) => s.settings);
  const projects = useStore((s) => s.projects);
  const home = useStore((s) => s.app?.homeDir);
  const app = useStore((s) => s.app);
  const [agentId, setAgentId] = useState<string | null>(routeAgent ?? getPrefs().lastAgent ?? null);
  const isEnabled = (id: string) => settings?.agents[id]?.enabled !== false;
  const enabledInstalled = agents.filter((a) => isEnabled(a.id) && a.installed);
  const pickerAgents = enabledInstalled.length > 0 ? enabledInstalled : agents.filter((a) => isEnabled(a.id));
  const [baseOptions, setBaseOptions] = useState<ConfigOption[]>([]);
  const [commands, setCommands] = useState<SlashCommand[]>([]);
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const [defaults, setDefaults] = useState<Record<string, string>>({});
  const [needsSession, setNeedsSession] = useState(false);
  const [optionsError, setOptionsError] = useState<string | null>(null);
  const [optionsAttempt, setOptionsAttempt] = useState(0);
  const [loadingOptions, setLoadingOptions] = useState(false);
  const [refreshingOptions, setRefreshingOptions] = useState(false);
  const [optionsReadyFor, setOptionsReadyFor] = useState<string | null>(null);
  const [configured, setConfigured] = useState<Record<string, string>>({});
  const [refused, setRefused] = useState<{ context: string; id: string; value: string } | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const activityDays = usePrefs((s) => s.sidebarActivityDays);
  const reqSeqRef = useRef(0);

  const selectCwd = (next: string | null) => {
    if (!draftId) actions.retargetNewDraft(projectPath, next);
    actions.navigate({ view: "new", projectPath: next, agentId: routeAgent, draftId }, true);
  };
  useEffect(() => {
    if (routeAgent) setAgentId(routeAgent);
  }, [routeAgent]);

  const agent =
    agents.find((a) => a.id === agentId && isEnabled(a.id) && usable(a)) ??
    agents.find((a) => isEnabled(a.id) && usable(a) && a.auth.state !== "required") ??
    agents.find((a) => isEnabled(a.id) && usable(a)) ??
    agents.find((a) => a.id === agentId && usable(a)) ??
    agents.find((a) => usable(a) && a.auth.state !== "required") ??
    agents.find(usable);
  const canPrepare = agent && (agent.kind !== "acp" || agent.capabilities.sessionManagement.delete);
  const optionsRevision = useStore((s) => (agent ? (s.optionsRevision[agent.id] ?? 0) : 0));
  const visibleProjects = useMemo(() => {
    return projects
      .filter((p) => p.exists && !p.hidden && !isScratchOrTempPath(p.path) && !isQuickChatFolder(p.path, projects, app))
      .sort((a, b) => {
        const pinnedDiff = Number(b.pinned) - Number(a.pinned);
        if (pinnedDiff !== 0) return pinnedDiff;
        const activityDiff = (projectActivityAt(b) ?? 0) - (projectActivityAt(a) ?? 0);
        if (activityDiff !== 0) return activityDiff;
        return a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.path.localeCompare(b.path);
      });
  }, [projects, app]);
  const selectedProject = useMemo(
    () => (projectPath ? projects.find((p) => samePath(p.path, projectPath)) : undefined),
    [projectPath, projects],
  );
  const effectiveCwd = selectedProject?.path ?? projectPath;
  const draftKey = newDraftKey(effectiveCwd, draftId);
  const pendingBranch = useStore((s) => s.drafts[draftKey]?.branch);
  const missingFolder = !!selectedProject && !selectedProject.exists;
  const selectedName = effectiveCwd ? (selectedProject?.name ?? (basename(effectiveCwd) || tildePath(effectiveCwd, home))) : null;
  const duplicateProjectName = useMemo(
    () => !!selectedName && visibleProjects.filter((p) => p.name.toLowerCase() === selectedName.toLowerCase()).length > 1,
    [selectedName, visibleProjects],
  );
  const optionContext = JSON.stringify([agent?.id, agent?.version, effectiveCwd]);
  const realProjectCwd = effectiveCwd && !isScratchOrTempPath(effectiveCwd) && !isQuickChatFolder(effectiveCwd, projects, app) ? effectiveCwd : null;
  const worktreeCwd = effectiveCwd && !missingFolder && !isQuickChatFolder(effectiveCwd, projects, app) ? effectiveCwd : null;
  const worktrees = useStore((s) => {
    if (!worktreeCwd) return undefined;
    const direct = s.worktrees[worktreeCwd];
    if (direct) return direct;
    return Object.values(s.worktrees).find((result) => result.worktrees.some((wt) => samePath(wt.path, worktreeCwd)));
  });

  useEffect(() => {
    if (worktreeCwd) void actions.refreshWorktrees(worktreeCwd);
  }, [worktreeCwd]);

  const loadOptions = async (prepare = false, choices: Record<string, string> = {}, refresh = false) => {
    setOptionsError(null);
    if (!agent || agent.auth.state === "required" || missingFolder) {
      setBaseOptions([]);
      setDefaults({});
      setCommands([]);
      setConfigured({});
      setNeedsSession(false);
      setLoadingOptions(false);
      setRefreshingOptions(false);
      return;
    }
    const seq = ++reqSeqRef.current;
    const context = { agentId: agent.id, ...(effectiveCwd ? { cwd: effectiveCwd } : {}) };
    if (refresh) setRefreshingOptions(true);
    else setLoadingOptions(true);
    try {
      const selected = !refresh && Object.keys(choices).length ? choices : undefined;
      let result = await client().request("agents.options", { ...context, prepare, selected });
      if (reqSeqRef.current !== seq) return;
      const defaults = Object.fromEntries(result.options.map((option) => [option.id, option.currentValue]));
      const model = result.options.find((option) => option.category === "model");
      const targetModel = model ? (refresh ? choices[model.id] : undefined) ?? result.defaults?.[model.id] : undefined;
      if (!selected && model && targetModel && targetModel !== model.currentValue && model.choices.some((choice) => choice.value === targetModel)) {
        result = await client().request("agents.options", {
          ...context, prepare, selected: { [model.id]: targetModel },
        });
        if (reqSeqRef.current !== seq) return;
      }
      const offered = result.options.find((option) => option.category === "model");
      const requested = offered && (selected?.[offered.id] ?? (refresh ? choices[offered.id] : undefined) ?? targetModel);
      if (offered && requested) {
        if (requested !== offered.currentValue && !result.needsSession) {
          setRefused({ context: optionContext, id: offered.id, value: requested });
          toast.error(t(offered.choices.some((choice) => choice.value === requested)
            ? "composer.modelUnavailable" : "composer.modelWithdrawn", { agent: agent.name }));
        } else {
          setRefused(null);
        }
      }
      const nextOverrides = refresh
        ? Object.fromEntries(Object.entries(choices).filter(([id, v]) => result.options.some((o) => o.id === id && o.choices.some((c) => c.value === v))))
        : choices;
      setBaseOptions(result.options);
      setDefaults({ ...defaults, ...result.defaults });
      setCommands(result.commands);
      setConfigured(result.defaults ?? {});
      setNeedsSession(!!result.needsSession);
      setOverrides(nextOverrides);
    } catch (error) {
      if (reqSeqRef.current === seq) {
        if (!refresh && !prepare) setOptionsError(errorMessage(error));
        if (prepare) toast.error(errorMessage(error));
      }
    } finally {
      if (reqSeqRef.current === seq) {
        setOptionsReadyFor(optionContext);
        if (refresh) setRefreshingOptions(false);
        else setLoadingOptions(false);
      }
    }
  };

  useEffect(() => {
    setBaseOptions([]);
    setDefaults({});
    setCommands([]);
    setConfigured({});
    setOverrides({});
    setOptionsReadyFor(null);
    setRefreshingOptions(false);
    void loadOptions();
    return () => { reqSeqRef.current++; };
  }, [optionContext, agent?.auth.state, missingFolder, settings?.agentDefaults, settings?.projectPermissions, optionsAttempt, optionsRevision]);

  const options = useMemo(() => baseOptions.map((option) => {
    const denied = refused?.context === optionContext && refused.id === option.id;
    const value = denied ? undefined : overrides[option.id] ?? configured[option.id];
    return value && option.choices.some((choice) => choice.value === value) ? { ...option, currentValue: value } : option;
  }), [baseOptions, configured, overrides, refused, optionContext]);
  const model = baseOptions.find((option) => option.category === "model" && option.choices.length > 0);
  const desiredModel = model && (overrides[model.id] ?? configured[model.id]);
  const blockedModel = model && (
    refused?.context === optionContext && refused.id === model.id ? refused.value :
    desiredModel && !model.choices.some((choice) => choice.value === desiredModel) ? desiredModel : null
  );
  const modelProblem = blockedModel && model ? t(model.choices.some((choice) => choice.value === blockedModel)
    ? "composer.modelUnavailable" : "composer.modelWithdrawn", { agent: agent?.name ?? "" }) : null;

  const changeOption = (id: string, value: string) => {
    const option = baseOptions.find((choice) => choice.id === id);
    if (!option) return;
    if (option.category !== "model") {
      setOverrides((current) => ({ ...current, [id]: value }));
      return;
    }
    const choices = { ...overrides, [id]: value };
    for (const option of baseOptions) {
      if (option.category === "thought_level") delete choices[option.id];
    }
    void loadOptions(Boolean(canPrepare), choices);
  };

  const chooseProject = async (path: string) => {
    try {
      const added = await actions.addProject(path);
      selectCwd(added.path);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  const needsSignIn = agent?.auth.state === "required";
  const remoteClient = useStore((s) => s.app?.remoteClient ?? false);
  const unknownFolder = remoteClient && !!effectiveCwd && !selectedProject;
  const sendBlocked = needsSignIn ? t("composer.needsSignIn")
    : unknownFolder ? t("remote.knownProject")
      : missingFolder ? t("sidebar.missing")
        : loadingOptions || optionsReadyFor !== optionContext ? t("common.loading")
          : modelProblem;
  const agentName = agent?.name ?? "";
  const outgoing = useStore((s) => shownOutgoing(s, draftKey));
  const drag = useWindowDragProps();
  const chromeClass = useHeaderChromeClass("main-full");

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header
        {...drag}
        className={cn("flex h-(--workspace-topbar-height) shrink-0 items-center gap-2 px-(--workspace-gutter)", chromeClass)}
      >
        <MobileSidebarButton />
        <div data-no-drag className="flex min-w-0 flex-1 items-center gap-1">
          <ProjectPicker
            projects={visibleProjects}
            allProjects={projects}
            value={effectiveCwd}
            home={home}
            activityDays={activityDays}
            onChange={selectCwd}
            onAddFolder={() => setBrowsing(true)}
          />
          {effectiveCwd && !missingFolder && worktrees?.isRepo && worktrees.worktrees.filter((wt) => wt.exists !== false).length > 1 ? (
            <WorktreePicker result={worktrees} cwd={effectiveCwd} home={home} onChange={selectCwd} />
          ) : null}
        </div>
      </header>
      <div className={cn("flex min-h-0 flex-1 flex-col justify-center overflow-y-auto px-(--workspace-gutter) pb-[calc(1rem+env(safe-area-inset-bottom))] max-sm:justify-end", outgoing && "justify-end")}>
        {outgoing ? (
          <div className="mx-auto min-h-0 w-full max-w-(--chat-content-max-width) flex-1 overflow-y-auto px-(--workspace-gutter) pt-4 pb-8">
            <OutgoingMessage key={outgoing.id} message={outgoing} agentName={agentName} />
          </div>
        ) : null}
        <div className={cn("mx-auto mb-6 w-full max-w-(--chat-content-max-width) text-center max-sm:mb-4 max-sm:text-left", outgoing && "hidden")}>
          {effectiveCwd && selectedName ? (
            <>
              <h1
                title={tildePath(effectiveCwd, home)}
                className="inline-flex max-w-full items-center justify-center gap-2.5 text-2xl font-semibold tracking-tight text-foreground max-sm:justify-start max-sm:text-xl"
              >
                <ProjectIcon path={effectiveCwd} name={selectedName} className="size-7 shrink-0 max-sm:size-6" />
                <span className="min-w-0 truncate">{selectedName}</span>
              </h1>
              {duplicateProjectName ? (
                <p className="mt-1 truncate font-mono text-xs text-muted-foreground/75">{tildePath(effectiveCwd, home)}</p>
              ) : null}
            </>
          ) : (
            <h1 className="text-2xl font-semibold tracking-tight text-foreground max-sm:text-xl">{t("new.title")}</h1>
          )}
        </div>
        {needsSignIn && agent ? <SignInCard key={agent.id} agent={agent} /> : null}
        {pendingBranch ? (
          <div className="mx-auto mb-3 flex w-full max-w-(--chat-content-max-width) items-center gap-2 rounded-xl border border-border bg-muted/40 px-3.5 py-2 text-xs text-muted-foreground">
            <GitForkIcon className="size-3.5 shrink-0 text-foreground/70" />
            <span className="min-w-0 flex-1 truncate">
              {t(
                pendingBranch.mode === "edit" ? "branch.pendingEdit" : "branch.pendingFork",
                { title: pendingBranch.sourceTitle },
              )}
              {pendingBranch.omittedCount > 0 ? ` · ${t("branch.omitted", { n: pendingBranch.omittedCount })}` : ""}
            </span>
            <button
              type="button"
              onClick={() => actions.clearPendingBranch(draftKey)}
              aria-label={t("branch.clear")}
              className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <XIcon className="size-3.5" />
            </button>
          </div>
        ) : null}
        <Composer
          key={draftKey}
          draftKey={draftKey}
          nativeOutgoing={!pendingBranch}
          agentName={agentName}
          pickerAgents={pickerAgents.length ? pickerAgents : agents}
          onAgentChange={setAgentId}
          pickerLoading={agentsLoading || loadingOptions || optionsReadyFor !== optionContext}
          pickerRefreshing={refreshingOptions}
          onRefreshOptions={() => { if (!loadingOptions && !refreshingOptions) void loadOptions(true, overrides, true); }}
          cwd={effectiveCwd}
          options={options}
          defaultOptions={defaults}
          commands={commands}
          onDiscoverCommands={() => { if (!loadingOptions) void loadOptions(true, overrides); }}
          onOptionChange={changeOption}
          onSubmit={async (content) => {
            if (!agent) return;
            const changed: Record<string, string> = {};
            for (const [id, value] of Object.entries(overrides)) {
              const option = options.find((o) => o.id === id);
              if (option?.currentValue === value) changed[id] = value;
            }
            savePrefs({ lastAgent: agent.id, ...(realProjectCwd ? { lastProject: realProjectCwd } : {}) });
            const payload = pendingBranch ? prependBranchContext(pendingBranch.context, content) : content;
            await actions.start(agent.id, effectiveCwd ?? "", payload, changed, draftKey);
          }}
          imageInput={agent?.capabilities.imageInput ?? false}
          agent={agent}
          readOnly={!agent}
          sendBlocked={sendBlocked}
          placeholder={t("composer.placeholderNew", { agent: agentName || t("composer.agent") })}
          autoFocus
          leading={
            <>
              {optionsError && !loadingOptions && agent ? (
                <button
                  type="button"
                  title={optionsError}
                  onClick={() => setOptionsAttempt((attempt) => attempt + 1)}
                  className={cn(composerControlClass, "text-destructive-foreground")}
                >
                  <RefreshCwIcon />
                  <span>{t("composer.optionsFailed")}</span>
                </button>
              ) : null}
              {model && modelProblem && !loadingOptions && !needsSignIn && model.choices.some((choice) => choice.value === model.currentValue) ? (
                <button type="button" title={modelProblem} className={composerControlClass}
                  onClick={() => changeOption(model.id, model.currentValue)}>
                  {t("composer.useDefaultModel")}
                </button>
              ) : null}
              {needsSession && !loadingOptions && agent && !canPrepare ? (
                <span className="text-xs text-muted-foreground">{t("composer.optionsAfterSend")}</span>
              ) : null}
              {needsSession && !loadingOptions && canPrepare ? (
                <button
                  type="button"
                  onClick={() => void loadOptions(true, overrides)}
                  className={composerControlClass}
                >
                  <SlidersHorizontalIcon />
                  <span>{t("composer.loadOptions")}</span>
                </button>
              ) : null}
            </>
          }
        />
      </div>
      <FolderBrowser open={browsing} onOpenChange={setBrowsing} onChoose={(path) => void chooseProject(path)} />
    </div>
  );
}

function WorktreePicker({
  result,
  cwd,
  home,
  onChange,
}: {
  result: WorktreesResult;
  cwd: string;
  home: string | undefined;
  onChange: (path: string) => void;
}) {
  const t = useT();
  const list = result.worktrees.filter((wt) => wt.exists !== false);
  const current = list.find((wt) => samePath(wt.path, cwd)) ?? list.find((wt) => wt.isCurrent);
  const label = (wt: WorktreeInfo) => wt.branch ?? (wt.detached && wt.head ? wt.head.slice(0, 7) : basename(wt.path));
  return (
    <Menu>
      <MenuTrigger className={cn(composerControlClass, "min-w-0 max-w-[12rem] shrink")} aria-label={t("worktree.switch")}>
        <FolderGit2Icon className="shrink-0" />
        <span className="min-w-0 truncate">{current ? label(current) : t("worktree.badge")}</span>
        {current && !current.isMain ? <span className="shrink-0 text-2xs text-muted-foreground">{t("worktree.badge")}</span> : null}
        <ChevronDownIcon className="-me-1 size-3 opacity-70" />
      </MenuTrigger>
      <MenuPopup side="bottom" align="start" className="w-80">
        <MenuGroupLabel>{t("worktree.switch")}</MenuGroupLabel>
        <MenuRadioGroup
          value={current?.path ?? ""}
          onValueChange={(value) => {
            const path = String(value);
            if (path && !samePath(path, cwd)) onChange(path);
          }}
        >
          {list.map((wt) => (
            <MenuRadioItem key={wt.path} value={wt.path} className="items-start py-1.5">
              <span className="flex min-w-0 flex-col">
                <span className="flex items-center gap-1.5">
                  <span className="truncate font-mono text-xs">{label(wt)}</span>
                  {wt.isMain ? <span className="shrink-0 text-2xs text-muted-foreground">{t("worktree.main")}</span> : null}
                  {wt.detached ? <span className="shrink-0 text-2xs text-muted-foreground">{t("worktree.detached")}</span> : null}
                </span>
                <span className="truncate font-mono text-[11px] text-muted-foreground" title={wt.path}>
                  {tildePath(wt.path, home)}
                </span>
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

export function SignInCard({ agent, onDone }: { agent: AgentInfo; onDone?: () => void }) {
  const t = useT();
  return (
    <div className="mx-auto mb-3 w-full max-w-(--chat-content-max-width) rounded-xl border border-warning/40 bg-warning-surface/60 px-4 py-3">
      <div className="flex items-start gap-3">
        <AgentIcon agentId={agent.id} className="mt-0.5 size-5" />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium">{t("composer.needsSignIn")}</div>
          <p className="mt-0.5 text-xs text-muted-foreground">{t("composer.signInHint", { agent: agent.name })}</p>
          <div className="mt-2.5">
            <SignInMethods agent={agent} onDone={onDone} />
          </div>
        </div>
      </div>
    </div>
  );
}
