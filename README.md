<p align="center">
  <img src="apps/desktop/icon.svg" width="80" height="80" alt="Verre icon">
</p>

<h1 align="center">Verre Handoff</h1>

<p align="center">
  Continue one conversation across the coding agents installed on your machine.
</p>

<p align="center">
  <a href="#what-verre-handoff-adds"><strong>Changes from upstream</strong></a> ·
  <a href="#install">Install</a> ·
  <a href="docs/remote.md">Remote access</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
  <strong>English</strong> ·
  <a href="docs/readme/README.zh-CN.md">简体中文</a> ·
  <a href="docs/readme/README.zh-Hant.md">繁體中文</a> ·
  <a href="docs/readme/README.ja.md">日本語</a> ·
  <a href="docs/readme/README.ko.md">한국어</a> ·
  <a href="docs/readme/README.es.md">Español</a> ·
  <a href="docs/readme/README.de.md">Deutsch</a> ·
  <a href="docs/readme/README.fr.md">Français</a>
</p>

<p align="center">
  <img src="docs/images/en/hero.webp" width="100%" alt="Verre with T3 Chat dark theme showing a Codex thread">
</p>

**Verre Handoff** is a fork of [EveningStudy/verre](https://github.com/EveningStudy/verre). It keeps Verre's lightweight native UI for **22 built-in coding agents**, including Claude Code, Codex, Pi, and 19 ACP presets, plus custom [Agent Client Protocol](https://agentclientprotocol.com) agents. Its main addition is switching native agents within the same conversation.

## Why Verre

- **Native agent behavior.** Ordinary prompts go directly to the selected agent. The agent uses its own instructions, settings, hooks, skills, tools, MCP servers, and sign-in. The raw wire log is available for inspection. An explicit cross-agent handoff can carry selected conversation context as described below.
- **Light native stack.** One Rust core (~14 MB binary) and OS WebView (~40 MB idle RAM, zero Electron or Node), with read-only Git diffs, 10 built-in & custom themes, optional offline voice input, and 8 UI languages.
- **Zero footprint, clean exit.** Verre writes only inside `~/.verre` (`VERRE_HOME` overrides), reads other tools' stores read-only, leaves projects untouched, and terminates its managed child tree on exit. Remove the app and `~/.verre` to uninstall completely.
- **One sidebar across tools.** Browse local sessions from Verre, vendor desktop apps, and CLIs, search full transcripts across English and CJK, and jump straight into linked child sessions (such as Claude Code calling `codex exec`).
- **Private remote access.** Pair a phone or browser over Tailscale Serve or your own HTTPS reverse proxy (loopback by default), or opt-in private LAN HTTP, handle approvals on the move, and steer running turns.

## What Verre Handoff adds

This inventory starts at the merged [upstream Verre v0.5.1](https://github.com/EveningStudy/verre/tree/223dd7d47eeedfbf2df0ffa397ccededce1f8177) and describes cumulative changes in the fork's current source. It also checks the later [upstream main](https://github.com/EveningStudy/verre/tree/7f240bc1f996bfe38eeebe3a069ff6bf87af2942) for overlapping features. [Full code comparison](https://github.com/VirgoooooX/verre/compare/223dd7d47eeedfbf2df0ffa397ccededce1f8177...main)

| Area | Changes covered |
| --- | --- |
| [Cross-agent handoff](#cross-agent-handoff) | In-place switching, native session reuse, context budgets, delivery recovery |
| [Native agents and commands](#native-agents-and-commands) | Pi RPC, Codex slash commands, native skill discovery |
| [Models and quotas](#models-and-quotas) | Unified picker, cross-agent favorites, model icons, quota pools |
| [Defaults and permissions](#defaults-and-permissions) | Agent defaults, per-model reasoning, project permissions, resume |
| [Projects and desktop navigation](#projects-and-desktop-navigation) | Project filters, scoped search, sidebar, icons, Windows selection search |
| [Timeline and inspection](#timeline-and-inspection) | Folded activity, timers, scroll position, full-size images, file links, diffs |
| [Native history and child sessions](#native-history-and-child-sessions) | History refresh, child activity, approvals, Codex rollback |
| [LAN access and Android](#lan-access-and-android) | Direct pairing, encrypted persistence, navigation, single and multiple attachments |
| [Build and regression coverage](#build-and-regression-coverage) | App identity, versions, tests, releases, upstream overlap |

### Cross-agent handoff

#### Switching sessions

1. Choose the target agent and model in an existing conversation, then send the next message. Selecting an agent can load its native options and commands while preserving the conversation URL, draft, and sidebar entry.
2. The core creates or resumes the target's native session in the existing project directory. Switching back reuses a resumable session for that agent in the group.
3. Imported read-only history can start a linked, writable continuation. The combined timeline includes the member sessions' replies, reasoning, and tool activity. The native view retains the original transcript.

- **Switch eligibility.** The target agent must be enabled and the conversation must have a valid project directory. A running turn, pending request, queued message, or active Codex goal can block the switch.
- **Native slash commands.** On ACP and Pi, first complete the context-bearing handoff with a regular message. Subsequent slash commands can then run with their original parsing and arguments.

#### Context and delivery

- **Budgeted selection.** The core prioritizes recent requests, replies, and tool outcomes while preserving relevant earlier user requests. It uses reported context usage when available and a conservative estimate otherwise, reserving room for the new message and its attachments.
- **Bounded context.** Visible messages and brief activity summaries can include changed paths, command outcomes, and interruptions. Historical attachments, raw tool payloads, and hidden reasoning stay with their native sessions. Credential filtering is heuristic.
- **Incremental transfer.** Native item IDs, content digests, and transfer markers track what a target has received. A return switch skips previously delivered items when the marker remains in the target history. A missing marker allows a fresh transfer. Items omitted for budget can still be selected later.
- **Recoverable delivery.** Conversation groups, the active member, and delivery receipts persist locally. Clients can recover a confirmed result by request ID after disconnecting. An uncertain send is reported for review to avoid a duplicate.
- **Inspectable transfers.** The combined timeline folds transfer text, preserves the message the user entered, and shows a handoff separator. The native transcript remains available to inspect what the target received. [Handoff behavior and implementation](docs/harness-handoff.md)

### Native agents and commands

#### Direct Pi RPC

- The installed `pi --mode rpc` runtime replaces the baseline's `pi-acp` preset and keeps Pi's models, sign-in, settings, and extensions.
- Verre reads Pi's local session files and their active branches, lists and resumes native sessions, and displays reasoning, shell commands, file tools, and sub-agent calls in the activity view. The wire log remains inspectable.
- Pi supports whole-session clones, forks from completed turns, and manual compaction with optional summary instructions. The fork picker can load older turns.

#### Skills and slash commands

- **Codex skills.** Verre loads the native skill catalog and sends recognized skills through Codex's structured skill input, using the name and path from that catalog.
- **ACP and Pi commands.** The composer uses each runtime's advertised commands. ACP option preparation briefly waits for asynchronous command discovery. The composer can request a fresh catalog.
- **Capability checks.** These commands depend on the runtime and current session. Forking, compaction, and Plan mode changes also check the applicable session state.

| Command | Behavior |
| --- | --- |
| Codex `/model` | Opens the model picker with an optional search query |
| Codex `/usage-limits` | Reads native account usage and reset times on demand |
| Codex `/goal` | Reads and manages native goals. Stopping a turn also handles goal wake-ups |
| Codex `/feedback` | Opens a confirmation step before uploading the conversation and logs through Codex |
| Codex `/plan`, `/diff` | Switches native Plan mode or opens the read-only workspace diff |
| Codex `/fork`, `/compact` | Forks the native conversation or requests native context compaction |
| Pi `/fork`, `/clone`, `/compact` | Forks at a turn, clones the session, or compacts context |
| `/status` | Shows the agent, model, native session, workspace, thread state, and available usage. It also works in opened read-only conversations |

### Models and quotas

- **One responsive picker.** New and existing conversations share an agent and model picker with search, reasoning, modes, and permissions. The composer stays in place while target options load.
- **Cross-agent favorites.** Favorites retain the agent and native model ID. A saved model can take you to its agent and model when available.
- **Model family logos.** Recognizes GPT, Claude, Gemini/Gemma, DeepSeek, Qwen, Kimi, Grok, GLM, MiniMax, Llama, Mistral, Doubao, ERNIE, and Hunyuan, including common aliases and provider prefixes. Unrecognized families use the runtime's icon, as with Antigravity's Orchestrator models.
- **Compact mobile label.** The centered model name truncates when necessary. Reasoning and permission settings are inside the picker, and relaxed permissions retain their warning icon.
- **Account quota and session context.** Quota follows the selected agent and model. Context usage belongs to the active native session. The display can use remaining or used percentages. The popover shows capacity, quota pools, snapshot age, and reset times when reported.
- **Five-hour and weekly windows.** The compact indicator prioritizes these windows and stacks them at very narrow widths. If neither window is available, it shows the highest-usage window of the selected pool.
- **Antigravity refresh.** The fork queries native `/usage`, combines duplicate refreshes, applies a cooldown, and keeps the latest successful snapshot. Details distinguish the Gemini and Claude/GPT pools. The inline display matches recognized model families to the relevant pool.
- **Codex account lookup.** The native account endpoint can refresh the percentages and reset times Codex reports.

### Defaults and permissions

- **Agent defaults.** Set a preferred model and other options exposed by each agent. Values without an override follow the native configuration.
- **Reasoning by model.** The selected model determines available reasoning choices and its saved default.
- **Project permission overrides.** A project can override the agent's permission settings while inheriting its model and reasoning preferences.
- **Precedence and resume.** Explicit new-conversation choices take precedence over project permissions and agent defaults. Verre stores these settings locally and preserves the resulting choices across session release and resume.
- **Option compatibility.** Codex clears conflicting values when switching between sandbox and permission controls. Opened historical sessions can show cached options and commands. Paired clients can inspect defaults, and changes are made on the host.

### Projects and desktop navigation

- **Remembered project filter.** The sidebar can focus on a selected project. The command palette applies it to recent threads and full-text results, with a temporary switch to all projects. Starting a conversation from the palette uses the selected project.
- **Predictable search results.** Search responses from an earlier query or scope cannot replace the current results.
- **Project ordering.** The filter lists projects by recent activity and breaks ties by name. The sidebar reuses the project picker's activity-time logic and retains the active conversation's project when applicable.
- **Viewport-aware thread list.** A single-project view uses available sidebar height for more conversation rows while reserving space for other visible groups and the “more” row. The active conversation stays in the list.
- **Resizable desktop sidebar.** Drag or use the keyboard to resize, double-click to reset, and keep the preferred width across restarts. The viewport constrains the effective width.
- **Project icons.** Discover favicons and logos, search project images, or choose a local image. The sidebar, project selectors, and conversation header share the icon. Project image reads stay within the workspace and its file-size limits.
- **Windows selection search.** On supported WebView2 versions, the native context menu adds a localized “Search with Google” entry for selected text. Choosing it opens the system browser with that selection as the query.

### Timeline and inspection

- **Shared activity presentation.** The native and combined timelines share activity folding. Tool calls, reasoning, and eligible narration are grouped under expandable rows. Running items stay visible and final replies have their own rows.
- **More informative summaries.** Count file reads and edits by distinct path and summarize commands, searches, network calls, and failed steps. Failed steps remain inspectable in their group. The failure label uses red at 40% opacity in light themes and 38% in dark themes.
- **Current-turn elapsed time.** The timer uses the opening message for the current turn. Follow-up messages in the same turn keep that start, and older histories with missing end markers use the current message boundary where possible.
- **Scroll position.** The combined timeline can follow output and restore a visible item anchor. Loading older messages preserves reading position, and deliberately returning to the bottom resumes follow mode.
- **Overlay scrollbars.** The native and combined timelines and the sidebar use overlay scrollbars that do not take width away from content.
- **Sent-image preview.** Click a sent thumbnail to open a full-size image view with a close action and keyboard focus handling.
- **Windows file links.** Markdown file links preserve drive letters, paths, and line references, including links that previously acquired an extra leading slash.
- **Readable large edits.** Tool diffs use a supplied unified patch when available. For old and new text, the renderer strips the common prefix and suffix, runs a bounded line diff, and folds distant unchanged context. Small edits retain their actual addition and deletion counts. The changes drawer title stays on one line at narrow widths.

### Native history and child sessions

- **Refresh on open.** Opening an imported desktop conversation or a linked child reads the latest available native transcript while preserving read-only history access.
- **Incremental Antigravity reads.** Per-file CLI log scans resume from their previous position. Database and WAL changes help detect fresher transcript data. If multiple stores contain the same session, the adapter prefers the more complete transcript.
- **Filter preparation sessions.** Empty Antigravity sessions created for option discovery are excluded from the Verre index. A session with real conversation content can appear in history.
- **Recover Codex history detail.** Codex projections and local logs restore supported historical images and collaboration events. Child actions such as spawn, wait, resume, input, and close use clearer labels.
- **Stronger child links.** Prefer native IDs and explicit launch evidence. Prompt, workspace, and timing evidence helps when an ID is unavailable. This improves parallel Antigravity and targeted Pi CLI sub-agent links, including Windows command wrappers.
- **Asynchronous child status.** Linked background work can show fresh running, failed, and settled states. Old unfinished records expire as live evidence.
- **Group-aware badges.** Handoff members share unread and pending-approval badge accounting. Opening the group can clear its unread state, and restoring a desktop window from the tray reapplies the current badge.
- **Approval and rollback handling.** Approval replies go through the adapter without waiting behind a send or option change that needs the reply. Native Codex rollback refreshes the transcript and options so later actions use the updated session state.

### LAN access and Android

#### Host and pairing

- **Opt-in private IPv4 listener.** The core starts on loopback by default. The desktop can enable an additional HTTP listener on a private address. The setting survives restart while the address remains available. Disabling it closes the listener and disconnects sessions on that endpoint.
- **Pairing checks.** LAN clients use a one-time pairing code and the normal host and origin checks. Host-only controls stay on the host. A regular HTTP browser keeps its pairing in the current tab.
- **Transport choice.** LAN HTTP is unencrypted and intended for trusted networks. Tailscale Serve and user-managed HTTPS reverse proxies remain available. [Remote setup](docs/remote.md)

#### Android companion

- **System WebView.** Connect to an existing Verre host by pasting a pairing link or entering the address. The paired phone can browse conversations, send messages, and answer approval requests.
- **Encrypted remembered pairing.** Android Keystore protects remembered LAN pairing credentials scoped to the host origin. The web client restores the credential on startup and clears it when rejected by the host.
- **Phone navigation.** A left-edge gesture opens the conversation drawer. Back dismisses the keyboard or overlay, then follows page history. The root page provides reload, host selection, and exit actions.
- **Single and multiple attachments.** The Android system picker returns a single file or a multiple-selection list. The wrapper validates each content URI and its read grant before returning the selection, and clears cancelled or invalid results. [Android setup and build](apps/android/README.md)

### Build and regression coverage

- **Fork identity.** The desktop uses the Verre Handoff product name and a separate app ID. Update checks point to the fork's Releases. Android derives its version from the Rust workspace.
- **Behavior tests.** Added handoff tests for first transfer, switching back, deduplication, truncation, and recovery, plus large-file line diff tests. Native protocol and WebSocket fixtures exercise quota, approvals, session operations, child links, and LAN pairing.
- **Browser and localization coverage.** Desktop and phone scenarios cover composer position, model and permission controls, combined activity, project scopes and icons, and sidebar sizing. Interface translations, supporting docs, and README screenshots were updated.
- **CI difference.** The fork omits the upstream scheduled ACP registry drift workflow and its script. The repository's build and other checks remain configured.

#### Overlap with newer upstream code

| Area | This fork | Later upstream checked above |
| --- | --- | --- |
| Cross-agent conversations | In-place handoff with locally persisted session groups and delivery receipts | Independent native conversations |
| Pi | Direct native RPC and branch-aware history | `pi-acp` preset |
| Antigravity quota | Native `/usage` with model-pool summary in the composer | Also displays quota, using `agy usage --json` and offering an optional external feed |
| Model settings | Agent defaults, per-model reasoning, and project permission overrides | Also improves native option memory and restores options for idle sessions |
| Interface and remote access | Combined timeline, focused project sidebar, direct LAN pairing, and Android wrapper | Adds in-thread find, prefix search, start at sign-in, and first-time Tailscale guidance |

## Screenshots

**10 built-in & custom themes**

![Appearance settings showing all 10 built-in themes](docs/images/en/themes.webp)

<details>
<summary>More screenshots — raw wire log, approvals, linked child sessions, and mobile</summary>

#### Raw wire log & command line

![Raw wire log drawer next to a Codex thread](docs/images/en/raw-log.webp)

#### Approval card & Warm Paper theme

![Devin permission prompt in Warm Paper light theme](docs/images/en/permission.webp)

#### Linked child session

![Claude Code thread inspecting a child Codex session](docs/images/en/linked-child.webp)

#### Mobile & remote approval

<p align="center">
  <img src="docs/images/en/phone.webp" width="300" alt="Mobile layout showing interactive question choices">
</p>

</details>

## Supported agents

Verre launches each agent's official CLI interface directly with your existing configuration and sign-in:

| Agent | Protocol | What keeps working |
|---|---|---|
| **Claude Code** | `claude -p` (`stream-json`) | `CLAUDE.md`, hooks, skills, plugins, MCP, sign-in |
| **Codex** | `codex app-server` | `~/.codex/config.toml`, ChatGPT / API login, custom providers, MCP |
| **Pi** | `pi --mode rpc` | Pi settings, models, sign-in, extensions, and native sessions |
| **19 built-in ACP agents**<br>Cursor, Antigravity, Gemini CLI, GitHub Copilot, DeepSeek Harness, Grok, OpenCode, Cline, CodeBuddy / WorkBuddy, Qwen Code, Kimi Code, Kiro, Devin, Goose, Factory Droid, Amp, Auggie, Mistral Vibe, Kilo | Official ACP (`acp` / `--acp` / `--profile acp`) | Each agent's native tools, settings, and auth |
| **Custom ACP** | Any stdio ACP command | Added in **Settings → Agents** |

## Install

Build Verre Handoff using the [source instructions below](#build-from-source). Published assets, when available, are listed under [Verre Handoff releases](https://github.com/VirgoooooX/verre/releases). For the original app, see [upstream releases](https://github.com/EveningStudy/verre/releases).

The desktop build supports:

- **Windows:** NSIS installer (`*-setup.exe`) and portable `verre` CLI.
- **macOS:** Apple Silicon & Intel `.dmg` / `.app`, plus `verre` CLI.
- **Linux:** `.deb` and `.AppImage` (x86_64), plus `verre` CLI.

Local builds can trigger OS warnings when they lack a platform code signature:

- **Windows SmartScreen:** click **More info** → **Run anyway**.
- **macOS Gatekeeper:** if blocked as unverified, run `xattr -cr "/Applications/Verre Handoff.app"`.

### Headless server

Run the same core without a window and open the UI in any browser:

```sh
verre serve --open
```

CLI utilities: `verre agents`, `verre threads`, `verre show <thread-id>`, and `verre probe`. Make sure at least one supported agent is installed and signed in on your machine.

## Build from source

Requires stable Rust ([rust-toolchain.toml](rust-toolchain.toml)), Node.js 24, and pnpm 10 (see [docs/desktop.md](docs/desktop.md) for Linux packages).

```sh
# 1. Web UI (embedded into Rust core at build time)
pnpm --dir apps/web install --frozen-lockfile
pnpm --dir apps/web build

# 2. Desktop installers (or headless CLI below)
cd apps/desktop
pnpm dlx @tauri-apps/cli build

# Headless CLI only
cargo build --release -p verre-cli --features claude,codex,acp,antigravity-store
./target/release/verre serve --open
```

Checks before opening a PR:

```sh
pnpm --dir apps/web check:i18n
pnpm --dir apps/web typecheck
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

## Documentation

- [Harness handoff](docs/harness-handoff.md) — Native session reuse, context selection, delivery receipts, and limits
- [Android companion](apps/android/README.md) — Phone pairing, navigation, and APK build
- [Remote access](docs/remote.md) — Tailscale Serve, custom HTTPS reverse proxy, device pairing boundaries
- [Architecture](docs/ARCHITECTURE.md) — Core design, storage layout, verifiable cleanliness tests
- [WebSocket / RPC API](docs/API.md) — UI wire contract
- [Desktop shell](docs/desktop.md) — Tauri 2 build, platform packaging, icons
- [Security policy](SECURITY.md) — Data boundaries, redaction rules, reporting vulnerabilities
- [Antigravity notes](docs/agents/antigravity.md) & [Acceptance checklist](docs/ACCEPTANCE.md)

## Acknowledgements

- [T3 Code](https://github.com/pingdotgg/t3code) — UI/UX baseline and MIT-licensed presentational components listed in [apps/web/THIRD_PARTY_NOTICES.md](apps/web/THIRD_PARTY_NOTICES.md).
- [Agent Client Protocol](https://agentclientprotocol.com) — unified stdio client protocol across coding agents.
- [LINUX DO](https://linux.do/)

## License

[MIT](LICENSE)
