# Verre X active fork features and optimizations

This document is the current-state inventory of Verre X `0.6.6` features, optimizations, and regression invariants relative to upstream [EveningStudy/verre](https://github.com/EveningStudy/verre) `0.6.4` / `6e2fb5a`.

- **Sync decision policy:**
  - Preserve every active fork optimization and regression invariant below.
  - Retain Verre X custom UI surfaces and controls; adopt upstream UI changes only when they complement rather than replace fork UI.
  - Prefer upstream implementations for core backend and protocol functionality, or whenever upstream offers a better or more suitable solution.
- **How to maintain:** Keep this file organized by domain as a **current-state spec**, not a chronological changelog.
  - When adding a new fork feature or improvement, add or update the entry in its matching active section below.
  - When upstream partially covers a capability, trim the active entry down to only the remaining fork delta and regression invariants.
  - When upstream fully adopts a capability and we switch to upstream's implementation, remove it from the active sections and record a one-line row in [Adopted by upstream](#adopted-by-upstream) (including the upstream version/commit and any remaining fork-side boundary).
- **Audience:** Coding agents and maintainers performing upstream syncs or modifying shared surfaces. For ownership rules and the sync checklist, start with [FORK.md](FORK.md). Do not treat [project-log.md](project-log.md) as a current-state spec; it is a historical debug and milestone archive.

## 1. Cross-agent conversation handoff

- **Core handoff state & RPCs:** [handoff.rs](../crates/verre-core/src/ext/handoff.rs), [rpc.rs](../crates/verre-core/src/ext/rpc.rs), [home.rs](../crates/verre-core/src/home.rs). Maintains stable conversation anchors (`handoff_groups`, `handoff_active`, `handoff_deliveries`), native session reuse, bounded visible-conversation context transfer, and delivery receipts via `handoff.groups`, `handoff.group`, `handoff.find`, `handoff.branchContext`, `handoff.turn`, and `handoff.link`. See [harness-handoff.md](harness-handoff.md).
- **Combined timeline & branching UX:** [ext/handoff/](../apps/web/src/ext/handoff/) (`LogicalTimeline.tsx`, `BranchHandoffDialog.tsx`, `branchDecision.ts`, `handoff.ts`, `logicalRows.ts`). Preserves the distinction between a native fork and a new draft with bounded context, prompts for confirmation before cross-harness branching, and keeps the native-session view switch inside the thread menu.
- **Notification & badge deduplication:** [notifications.ts](../apps/web/src/lib/notifications.ts) resolves group members to their canonical anchor (`canonicalBadgeThreadId`) and excludes internal/parent threads so handoff members never double-count badges or unread alerts.

## 2. Native Pi adapter

- **Direct stdio RPC & history:** [pi.rs](../crates/verre-core/src/ext/pi.rs), [pi/history.rs](../crates/verre-core/src/ext/pi/history.rs), `AgentKind::Pi` in [verre-proto](../crates/verre-proto/src/lib.rs). Runs `pi --mode rpc`, reads native history read-only, and supports native branching, cloning, and compaction.
- **Mid-turn steering:** Pi receives prompts with `streamingBehavior: "steer"` and decides whether to start a run or enqueue the input. Verre waits for Pi's acceptance of mid-turn sends. Native `queue_update` entries appear in the composer as read-only text because Pi can clear both native queues but cannot cancel one item. The core holds its fallback queue separately and allows single-item cancellation for that queue.

## 3. Composer, model picker, and `@` mentions

- **Answer statistics:** The opt-in [answer footer](../apps/web/src/ext/answer-stats/AnswerStats.tsx) shows elapsed time and average output rate. Its details show the completed turn’s token breakdown and cache hit rate when available. Keep context-window occupancy and account quota separate from the turn statistics. The composer requires an agent-reported context count and window. Pi refreshes them on live attachment, turn completion, and model changes, and clears its reading after compaction. Detached Pi history uses the latest context already observed by this host session when available.
- **Unified harness & model picker:** [HarnessModelPicker.tsx](../apps/web/src/ext/model-picker/HarnessModelPicker.tsx), [ComposerUsage.tsx](../apps/web/src/ext/model-picker/ComposerUsage.tsx), [service_ext.rs](../crates/verre-core/src/ext/service_ext.rs). Combines harness, model, reasoning effort, permission policy, favorites, and quota pools; keeps the composer stable across harness switches with usage surfaced cleanly; applies host defaults, per-model reasoning defaults, and per-project permission overrides. Because `Composer.tsx` replaces upstream's multi-`OptionPicker` control row with `HarnessModelPicker`, Verre X intentionally omits upstream's `composerFit.ts` overflow-measurement code.
- **Directory browsing in `@` mention menu:** [files.rs](../crates/verre-core/src/files.rs), [Composer.tsx](../apps/web/src/components/chat/Composer.tsx), `FsFindParams` / `FsFindResult` in [rpc.rs](../crates/verre-proto/src/rpc.rs). Supports browsing workspace directories inside the composer `@` menu and removes the active `@` file mention when cancelling.
- **No built-in voice engine:** Removes upstream offline dictation, custom transcription endpoints, microphone controls, and `crates/verre-core/src/voice*` / `VoiceButton.tsx` / `audioRecorder.ts`. System dictation and IMEs work directly in the composer; older config files containing voice settings remain readable.

## 4. Interactive question forms

- **Schema `required` & header deduplication:** `Question.required` (serde default `true`) in [verre-proto](../crates/verre-proto/src/lib.rs), populated from JSON Schema `required` arrays in [verre-agent-acp/src/interaction.rs](../crates/verre-agent-acp/src/interaction.rs) and [verre-agent-codex/src/interaction.rs](../crates/verre-agent-codex/src/interaction.rs). Both adapters omit `header` when `description` is absent or identical to `title`.
- **Shared answer panel:** [QuestionPanel](../apps/web/src/ext/questions/QuestionPanel.tsx) takes over the composer slot while a question is pending and preserves the message draft. It shows one question at a time, retains answers when stepping back, and submits only after required answers are complete. For single-select questions, a typed answer replaces the selected option. Multi-select can carry custom text when the request permits it. Option previews are available before selecting.
- **Native answer delivery:** [Pi](../crates/verre-core/src/ext/pi/question.rs) reconstructs structured RPIV questions from matching native tool arguments and handles the follow-up input behind the same form. Other Pi dialogs use the native choices or text field. [Codex](../crates/verre-agent-codex/src/interaction.rs) answers blocking questions over RPC and async questions through the native message flow, including after the active turn finishes. [Claude](../crates/verre-agent-claude/src/session.rs) carries option previews through `AskUserQuestion`. [Antigravity](../crates/verre-agent-acp/src/interaction.rs) folds native `Other` fields into their question and routes native choice-only interactions by option ID.

## 5. Conversation timeline, diffs, and previews

- **Shared timeline behavior:** [Timeline.tsx](../apps/web/src/components/chat/Timeline.tsx), [ThreadView.tsx](../apps/web/src/components/chat/ThreadView.tsx), [threadFind.tsx](../apps/web/src/components/chat/threadFind.tsx). Shared by both native threads and `LogicalTimeline`: keeps scroll position steady during message sends and tool updates, auto-loads older messages when scrolling to the top edge, anchors in-thread find across native and combined histories, and supports full-size sent-image previews.
- **Diffs, scrollbars, and links:** Large-file line diff fallback in [lineDiff.ts](../apps/web/src/ext/diff/lineDiff.ts), non-layout-shifting overlay scrollbars in [OverlayScrollArea.tsx](../apps/web/src/ext/ui/OverlayScrollArea.tsx), and remote file-link preview for in-workspace Windows/Unix paths plus allowlisted agent plan/artifact roots (`~/.gemini/antigravity-cli/brain`, `~/.gemini/antigravity/brain`, `~/.codex/plans`, `~/.claude/plans`) in [Markdown.tsx](../apps/web/src/components/chat/Markdown.tsx) and [remote_preview.rs](../crates/verre-core/src/ext/remote_preview.rs).

## 6. Projects, search, icons, and fork i18n

- **Project filtering, compact sidebar, & icons:** Persistent sidebar project filter (`sidebarProject` in [prefs.ts](../apps/web/src/state/prefs.ts)), compact `30px` thread rows in [Sidebar.tsx](../apps/web/src/components/sidebar/Sidebar.tsx) matching upstream's `inProject` indentation, project-scoped [CommandPalette.tsx](../apps/web/src/components/CommandPalette.tsx) search with a global-search toggle, and discovered/selectable project icons via [project_icons.rs](../crates/verre-core/src/ext/project_icons.rs), `projects.icon` / `projects.images`, `Project.icon`, and [ProjectIcon.tsx](../apps/web/src/ext/project/ProjectIcon.tsx) (falling back to upstream's single-letter [ProjectMonogram.tsx](../apps/web/src/components/ProjectMonogram.tsx) when no image is found).
- **Provider logos:** Bundled provider marks ([gemini.png](../apps/web/src/assets/gemini.png), `apps/web/src/assets/model-icons/*.svg`, [THIRD_PARTY_NOTICES.md](../apps/web/THIRD_PARTY_NOTICES.md)) wired in [AgentIcon.tsx](../apps/web/src/components/AgentIcon.tsx).
- **Fork i18n overlays:** Fork-specific UI strings live in `apps/web/src/ext/i18n/*.ts`, merged into base locales by [i18n/index.ts](../apps/web/src/i18n/index.ts) and verified for key parity across all 8 locales by [check-i18n.mjs](../apps/web/scripts/check-i18n.mjs).

## 7. Agent adapters, compaction, and updates

- **Agent update management:** [agent_updates.rs](../crates/verre-core/src/ext/agent_updates.rs), `agents.checkUpdates`, and host-only `agents.update`. Detects installed versions and channels, blocks updates while threads are running or awaiting input, provides manual guidance for desktop-managed/unknown installs, and refreshes cached ACP agent versions after updates ([verre-agent-acp/src/lib.rs](../crates/verre-agent-acp/src/lib.rs)).
- **Native compaction tracking:** `AgentCapabilities.manual_compaction`, `CompactionOutcome`, `ItemKind::Compaction`, and `threads.compact` across [verre-proto](../crates/verre-proto/src/lib.rs), [verre-agent-claude/src/events.rs](../crates/verre-agent-claude/src/events.rs) (`compacting` / `compact_boundary`), [verre-agent-acp/src/session.rs](../crates/verre-agent-acp/src/session.rs), Codex, and Pi.
- **Codex extensions:** Native skills and slash commands (`threads.codexCommand`), usage limits (`agents.codexUsageLimits`), live async sub-agent status and linking ([verre-agent-codex](../crates/verre-agent-codex/), [links.rs](../crates/verre-core/src/links.rs), [sessions.rs](../crates/verre-core/src/sessions.rs)).
- **Antigravity & ACP extensions:** Native context usage, historical image decoding, and empty preparation-session suppression without draft flicker ([verre-store-antigravity](../crates/verre-store-antigravity/), [registry/antigravity.rs](../crates/verre-core/src/registry/antigravity.rs)); promotion of Antigravity sub-agent tools (`invoke_subagent`, etc.) with `Role`-derived titles ([verre-agent-acp/src/mapping.rs](../crates/verre-agent-acp/src/mapping.rs)); and autonomous turn settling ([verre-agent-acp/src/session.rs](../crates/verre-agent-acp/src/session.rs)).

## 8. Desktop shell, branding, and Windows updates

- **Resizable desktop sidebar:** [DesktopSidebar.tsx](../apps/web/src/ext/ui/DesktopSidebar.tsx) (mounted in [Shell.tsx](../apps/web/src/components/Shell.tsx)) handles pointer-drag resizing, persisted sidebar width, and drag-to-collapse preview.
- **Drawer expansion & window geometry:** [useDrawerExpansion.ts](../apps/web/src/ext/ui/useDrawerExpansion.ts) paired with [preview_window.rs](../apps/desktop/src-tauri/src/ext/preview_window.rs) temporarily expands the desktop window for every right drawer without flicker (including vertically maximized windows). [window_size.rs](../apps/desktop/src-tauri/src/ext/window_size.rs) persists normal (unexpanded) window dimensions across restarts.
- **Desktop niceties:** Tray badge restoration on window show ([apps/desktop/src-tauri/src/lib.rs](../apps/desktop/src-tauri/src/lib.rs)) and Windows WebView2 selection search ([selection_search.rs](../apps/desktop/src-tauri/src/ext/selection_search.rs)).
- **Fork branding, NSIS upgrade path & Windows+Android release pipeline:** Verre X identity and release feed in [tauri.conf.json](../apps/desktop/src-tauri/tauri.conf.json), [apps/desktop/src-tauri/src/updater.rs](../apps/desktop/src-tauri/src/updater.rs), and [crates/verre-core/src/updater.rs](../crates/verre-core/src/updater.rs); custom [installer.nsi](../apps/desktop/src-tauri/src/ext/windows/installer.nsi) preserving legacy Verre Handoff install/uninstall registry keys; automated Windows installer update + resumed LAN access verification in [smoke-windows-update.mjs](../.github/scripts/smoke-windows-update.mjs); and streamlined [ci.yml](../.github/workflows/ci.yml) + [release.yml](../.github/workflows/release.yml) targeting Windows x64 (desktop installer, `windows-x86_64` `latest.json`, CLI) and signed Android APK only (macOS and Linux jobs intentionally omitted).

## 9. Android wrapper

- **Native WebView client:** [apps/android/](../apps/android/README.md) with signed release builds in [release.yml](../.github/workflows/release.yml).
- **Origin-scoped LAN pairing:** [PairedSessionStore.java](../apps/android/app/src/main/java/io/github/virgooooox/verre/PairedSessionStore.java) + [pairingStorage.ts](../apps/web/src/ext/android/pairingStorage.ts) with unit tests in [androidPairing.test.mjs](../apps/web/scripts/androidPairing.test.mjs). Preserves host transport checks and forces re-pairing for pre-scope records lacking the LAN marker.
- **Mobile navigation & HyperOS file picker:** [MainActivity.java](../apps/android/app/src/main/java/io/github/virgooooox/verre/MainActivity.java) connects left-edge rightward swipe and Android predictive-back to the web drawer, and reads `ClipData` (falling back to single data URI) with read grants for multi-attachment picking on Xiaomi HyperOS.

## Adopted by upstream

Capabilities originally built in Verre X that now use upstream implementations. **Do not re-introduce duplicate fork code under `ext/`**; preserve only any remaining fork-side boundaries noted in the active sections above.

| Capability | Adopted in | Notes |
| --- | --- | --- |
| LAN access & resuming remote access at launch | `0.6.0` (`b51b5ef`) | Replaced fork LAN layer; fork retains Android Keystore pairing and Windows updater LAN-resume smoke |
| Antigravity quota (`agy usage --json`) | `0.6.0` (`b51b5ef`) / `0.6.2` (`0be5295`) | Replaced custom quota probe in `0.6.0`; dropped remaining `< 1.5.22` CLI fallback in `0.6.2` to align fully with upstream `quota.rs` (including Windows `AGY_CLI_DISABLE_AUTO_UPDATE=true`) |
| Stale-search guards | `0.6.0` (`b51b5ef`) | Replaced fork race guard in `CommandPalette` |
| Work-group failure summary | `0.6.3` (`c52f721`) | Replaced fork `failureLabel` and `ext/i18n` `group.failed` overrides with upstream `failureSummary`; fork retains softer red styling (`text-[#c80000]/40 dark:text-red-400/38`) |
| Antigravity session recovery and option caching | `0.6.4` (`8f3b8d5`) | The upstream listing refresh and cache safeguards also apply to fork sessions. The fork still filters empty preparation sessions, keeps per-model reasoning defaults, and requires confirmation of explicit option changes and saved permission or mode choices. |
