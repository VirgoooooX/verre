# Verre X fork guide

Verre X extends [EveningStudy/verre](https://github.com/EveningStudy/verre) with cross-agent conversations and integrations for locally installed agents. The last merged upstream commit is [`b51b5ef`](https://github.com/EveningStudy/verre/commit/b51b5efa0478e0c46722997bc9f0c76cc573c192) (`v0.6.0`), recorded by merge `b461165`.

Adopt upstream implementations when they cover the fork's needs. LAN access, resuming remote access at launch, Antigravity quota via `agy usage --json`, and stale-search guards already use upstream implementations.

For the complete current-state inventory of active Verre X features, optimizations, and regression invariants by domain, consult [fork-features.md](fork-features.md). Keep [project-log.md](project-log.md) as a chronological debug and milestone archive only—do not rely on it as a current-state sync spec.

## Fork-owned code

Keep fork-specific behavior in the nearest `ext/` directory. Put code that both native and Handoff views use at their shared entry point, with adapters for details that only Handoff needs. Keep native protocol mapping and history decoding in the owning adapter or store crate.

| Area | Owner and behavior |
| --- | --- |
| Conversation handoff | [Core handoff](../crates/verre-core/src/ext/handoff.rs) owns the stable conversation anchor, native session reuse, bounded context and delivery receipts. The [web Handoff extension](../apps/web/src/ext/handoff/) projects linked sessions and provides branch and edit choices. See the [Handoff guide](harness-handoff.md). |
| Pi | The [native Pi adapter](../crates/verre-core/src/ext/pi.rs) uses `pi --mode rpc` and reads [native history](../crates/verre-core/src/ext/pi/history.rs). It supports native branching, cloning and compaction. |
| Models and settings | The [model picker](../apps/web/src/ext/model-picker/) combines harness, model, reasoning and permission choices with favorites and quota pools. [Core settings extensions](../crates/verre-core/src/ext/service_ext.rs) apply host defaults, per-model reasoning defaults and project permission overrides. |
| Agent updates | [Agent update management](../crates/verre-core/src/ext/agent_updates.rs) checks installed versions and detects installation channels, and refreshes cached ACP versions after updates ([verre-agent-acp](../crates/verre-agent-acp/src/lib.rs)). A local user can request an update through npm or the native updater for a supported install. Running threads and threads awaiting input block the update. Desktop-managed and unknown installs get guidance for updating outside Verre X. |
| Projects, icons, and previews | The fork adds a persistent sidebar project filter, project-scoped search, [project icons](../apps/web/src/ext/project/), bundled provider logos ([AgentIcon](../apps/web/src/components/AgentIcon.tsx), [THIRD_PARTY_NOTICES.md](../apps/web/THIRD_PARTY_NOTICES.md)), fork i18n overlays ([ext/i18n](../apps/web/src/ext/i18n/)), [overlay scrollbars](../apps/web/src/ext/ui/OverlayScrollArea.tsx), full-size sent-image preview, [large-file line diffs](../apps/web/src/ext/diff/lineDiff.ts), and [file-link handling](../apps/web/src/components/chat/Markdown.tsx) for Windows paths and remote preview inside the workspace. |
| Native capabilities and history | The [Codex adapter](../crates/verre-agent-codex/) exposes native skills, slash commands and usage limits. Native compaction progress (across [Claude](../crates/verre-agent-claude/src/events.rs), [ACP](../crates/verre-agent-acp/src/session.rs), Codex and Pi), live sub-agent status and history refresh cross adapter and core boundaries. The [Antigravity registry integration](../crates/verre-core/src/registry/antigravity.rs), [ACP mapping](../crates/verre-agent-acp/src/mapping.rs) and [native store](../crates/verre-store-antigravity/) cover context usage, empty preparation sessions, sub-agent tool promotion and historical images. |
| Desktop and Android | The [desktop extension](../apps/desktop/src-tauri/src/ext/) and [web UI extensions](../apps/web/src/ext/ui/) own the resizable [DesktopSidebar](../apps/web/src/ext/ui/DesktopSidebar.tsx), native drawer resizing, window-size persistence and Windows WebView2 selection search. The [Android wrapper](../apps/android/README.md) connects to the host web UI and owns Android pairing, edge-swipe drawer gestures and HyperOS file picking. |
| Fork identity and app updates | The app name and identifier live in [Tauri config](../apps/desktop/src-tauri/tauri.conf.json). Keep the [desktop updater](../apps/desktop/src-tauri/src/updater.rs) and [core release lookup](../crates/verre-core/src/updater.rs) pointed at the fork's release feed. The [Windows installer template](../apps/desktop/src-tauri/src/ext/windows/installer.nsi) preserves Handoff’s install and uninstall keys, verified by [smoke-windows-update.mjs](../.github/scripts/smoke-windows-update.mjs). Keep it aligned with the pinned Tauri CLI when updating the bundler. |

## Shared code to review during a merge

- **Voice input.** Verre X uses system dictation and input methods in the standard composer. The fork removes the upstream offline engine, custom transcription endpoint, and microphone controls and permissions. When merging upstream, check the composer and settings, the core and generated RPC bindings, and desktop packaging for reintroduced dictation code. Older configuration files remain readable.

- **Conversation timeline.** [Timeline](../apps/web/src/components/chat/Timeline.tsx) renders native and combined conversations. It owns scrolling, loading older messages near the top, preserving the visible message, find navigation and request layout. [LogicalTimeline](../apps/web/src/ext/handoff/LogicalTimeline.tsx) supplies combined history, the source session for each item and its branch actions. Keep scrolling and rendering fixes in the shared timeline. Check [the thread view](../apps/web/src/components/chat/ThreadView.tsx), [in-thread find](../apps/web/src/components/chat/threadFind.tsx) and [the store](../apps/web/src/state/store.ts) when upstream changes history or navigation.
- **Branching and search.** Preserve the distinction between a native fork and a new draft with bounded context through the selected point. Combined-history find and branch context use `handoff.find` and `handoff.branchContext` in [the extension RPC dispatcher](../crates/verre-core/src/ext/rpc.rs). The combined projection keeps each item's native session identity for navigation and actions.
- **Interactive question forms.** `Question` in [verre-proto](../crates/verre-proto/src/lib.rs) carries a `required` flag (defaulting to `true`) populated from JSON Schema `required` lists in the [ACP](../crates/verre-agent-acp/src/interaction.rs) and [Codex](../crates/verre-agent-codex/src/interaction.rs) form adapters, which also omit duplicate `header` when `description` is absent or matches `title`. [QuestionsForm](../apps/web/src/components/chat/Items.tsx) validates only required questions so optional fields (such as ACP `Other` free-text inputs) do not block submission, and uses a compact single-question stepper with jump pills and Previous/Next controls when a request contains multiple questions.

- **Composer mentions and fork i18n.** Directory browsing inside the `@` mention menu and cleanup on cancel span `FsFindParams` / `FsFindResult` in [verre-proto](../crates/verre-proto/src/rpc.rs), [files.rs](../crates/verre-core/src/files.rs) and [Composer](../apps/web/src/components/chat/Composer.tsx). Fork-only translation keys live in [ext/i18n](../apps/web/src/ext/i18n/), merged by [i18n/index.ts](../apps/web/src/i18n/index.ts) and verified by [check-i18n.mjs](../apps/web/scripts/check-i18n.mjs); keep base and extension keys split during upstream locale merges.

- **Desktop drawer and geometry.** [DesktopSidebar](../apps/web/src/ext/ui/DesktopSidebar.tsx) owns pointer-drag sidebar resizing and collapse preview. [The drawer hook](../apps/web/src/ext/ui/useDrawerExpansion.ts) coordinates layout changes with [native resizing](../apps/desktop/src-tauri/src/ext/preview_window.rs) for the desktop right drawer. [Window-size persistence](../apps/desktop/src-tauri/src/ext/window_size.rs) uses the normal window width when the drawer temporarily expands it. Review the hooks in `Shell.tsx`, `RightDrawer.tsx`, `desktopChrome.ts` and Tauri's `lib.rs` together. The shell also restores the tray badge when the window is shown.
- **RPC and settings.** Fork RPC handlers live in [the core extension dispatcher](../crates/verre-core/src/ext/rpc.rs), with web shapes in [protocol.ts](../apps/web/src/api/protocol.ts). Shared wire types live in [verre-proto](../crates/verre-proto/), with generated TypeScript bindings. Review [SettingsView](../apps/web/src/components/settings/SettingsView.tsx) and the store when merging changes to model defaults, project permissions or agent updates. Preserve the host-only gate on `agents.update`.

- **Android LAN pairing.** The wrapper provides an origin-scoped Android Keystore bridge and the [host web client](../apps/web/src/ext/android/pairingStorage.ts) calls it before authentication. Preserve both sides when adopting upstream browser storage changes. A valid remembered WebView session can move into the native store after the host accepts it. Pre-scope records that lack the LAN marker require a new pairing because the old state cannot distinguish LAN from HTTPS. Preserve the host's transport checks. Include the Android storage regression and the same-address host restart in sync verification.

The [native-runtime rule](../AGENTS.md#product-rules-never-break-these) forbids downloading agent binaries. Whether that rule permits user-requested upgrades of existing installs via npm or the agent's own updater remains open.

## Upstream sync checklist

1. Fetch the selected upstream tag or `main` commit and review `git log --oneline <last-upstream>..FETCH_HEAD`. Use `git diff <last-upstream> HEAD` to locate the current fork changes that intersect those commits.
2. Replace overlapping fork code with upstream's implementation where it covers the same behavior. Remove redundant hooks and tests, and keep regression coverage for behavior the fork still adds.
3. Merge the selected commit into a sync branch so Git records its ancestry. Review automatic merges as well as conflicts, especially in the shared code above. Check the fork's package identity and both Verre X release lookups.
4. Regenerate the protocol bindings and run the checks below. Review the generated diff alongside the Rust types and web protocol declarations.
   ```sh
   cargo test -p verre-proto
   pnpm --dir apps/web check:i18n
   pnpm --dir apps/web typecheck
   pnpm --dir apps/web test:handoff
   node --test apps/web/scripts/lineDiff.test.mjs
   node --experimental-transform-types --test apps/web/scripts/androidPairing.test.mjs
   pnpm --dir apps/web build
   cargo fmt --all -- --check
   cargo clippy --workspace --all-targets -- -D warnings
   cargo test --workspace
   ```
5. Smoke-test affected shared surfaces. For history changes, check both native and combined timelines for pagination, find, scroll anchoring and branch choices. For desktop changes, check opening and closing the drawer, preserving the normal window size across restarts and operation in a constrained window. For agent update changes, check the local and paired-client paths, active-session handling and manual-update guidance. Check pairing, reconnect and file selection with the Android wrapper if the merge touches those paths.
6. Record the merged upstream commit and the merge commit at the top of this guide, and update [fork-features.md](fork-features.md) whenever fork features or optimizations are added, changed, or dropped in favor of upstream.

## Automated upstream releases

The scheduled Dot watches stable GitHub Releases from `EveningStudy/verre` and delegates each new version to the Verre X Codex Cloud environment. The task starts with the current fork `main`, the latest public fork release, and the exact upstream tag and commit. If the fork has already published that version, end the task. If the upstream commit is already in `main` and the version is unpublished, continue with release verification. Otherwise, follow the sync checklist on a candidate branch even when Git reports no conflicts.

Use the upstream release number in Cargo, the Tauri config, and the web package. Push the candidate to the fork with its Git merge ancestry. Dispatch the [Release workflow](../.github/workflows/release.yml) from `main` with `tag`, the full candidate commit SHA as `revision`, `publish: true`, and user-visible `highlights`. Set `publish: false` to rehearse with the same inputs and keep the build artifacts for inspection. The workflow verifies the exact candidate, packages the supported platforms, and runs the signed Windows updater through an install, restart, and same-address LAN reconnect. It promotes the tested candidate and tags it only after the checks pass, then publishes the signed update feed with the release.

The Dot follows the workflow through public availability of the update feed. It reports the version, user-visible changes, and release link after success. If the candidate fails, follow up in the cloud coding task and rerun with the corrected SHA. Ask for a decision when an upstream change cannot preserve an existing fork behavior or an action is waiting for account approval. Keep the desktop update signing key in GitHub Actions secrets and reuse the existing Android release certificate.
