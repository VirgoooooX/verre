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

This summary compares the fork with the merged upstream [Verre v0.5.1](https://github.com/EveningStudy/verre/tree/223dd7d47eeedfbf2df0ffa397ccededce1f8177). It covers the fork's current behavior across releases. [View the full code comparison](https://github.com/VirgoooooX/verre/compare/223dd7d47eeedfbf2df0ffa397ccededce1f8177...main).

### Cross-agent conversations

- **Switch agents in place.** Choose a different agent and model in the composer, then send your next message. The conversation URL, draft, and sidebar entry stay in place. The core creates or resumes the target's native session and reuses an earlier writable session when you switch back. Imported read-only history can be the starting point for a linked writable continuation.
- **Carry context incrementally.** The core prioritizes recent and still-relevant messages, decisions, and tool outcomes within the target's context budget. It reserves room for the new request, filters likely secrets, and keeps historical attachments, raw tool payloads, and hidden reasoning out of the transfer. It skips previously delivered entries when their receipt is still visible in the target's history.
- **Keep a trace of the transfer.** Persistent session groups and delivery receipts let Verre recover a confirmed request without repeating it. The combined timeline shows transfer markers and expandable activity across agents. Native views retain the original transcript. An active turn, pending approval, queued work, or an active Codex goal can block a switch.
- **Use handoffs deliberately.** The portable context is sent with the user's next message on a switch. ACP and Pi require that first handoff message to be an ordinary message before running native slash commands. See [Handoff behavior and limits](docs/harness-handoff.md).

### Native agents, commands, and quotas

- **Direct Pi integration.** The fork uses the installed `pi --mode rpc` runtime in place of upstream's `pi-acp` preset. It reads native session logs and their active branches, resumes sessions, displays tool activity and reasoning, and uses Pi's own models and settings. It supports native forks from a completed turn, whole-session cloning, and context compaction.
- **Native command discovery.** Codex skills are discovered from its catalog and sent as native skill input. ACP and Pi expose the commands advertised by their runtimes. Codex adds composer access to `/model`, `/usage-limits`, `/goal`, `/feedback`, `/plan`, `/diff`, `/fork`, and `/compact`. Feedback upload requires confirmation. `/status` shows the conversation state and available usage data.
- **Account quota refresh.** Antigravity's native `/usage` data is refreshed with a cooldown and cached across conversation changes. Its Gemini and Claude/GPT quota pools are shown separately in the details, and the inline indicator follows the selected model's pool. Codex can query its native account limits on demand. Availability depends on what the runtime reports.

### Composer, defaults, and mobile layout

- **One responsive model picker.** New and existing conversations share a searchable agent/model picker with cross-agent favorites, reasoning settings, and permission controls. Selecting an agent keeps the composer in place while options load. Model logos follow the model family, including Gemini, Claude, GPT, DeepSeek, Qwen, Kimi, GLM, MiniMax, Llama, and Mistral. Unrecognized families use the runtime's icon.
- **Explicit defaults.** Set model, reasoning by model, and other supported options per agent. Project permissions can override agent defaults, and explicit choices for a conversation take precedence. Values without an override follow the native runtime. Verre keeps the selected options when that session resumes.
- **Readable usage on small screens.** The composer shows short-window and weekly quota percentages when available, stacking them on very narrow screens. Details include context usage and reset times. The mobile model label stays centered, with reasoning and permissions available inside the picker.

### Projects and navigation

- **Persistent project focus.** The sidebar can filter to one project, and the command palette searches that project by default with an option to search all projects. Starting a conversation from the palette uses the selected project. The desktop sidebar saves its dragged width and supports keyboard resizing and double-click reset.
- **Project icons.** Verre can discover favicons and logos in the project, search its image files, or use a local image chosen by the user. The icon appears in project selectors, the sidebar, and conversation headers. Project-file scanning and previews stay within the workspace.
- **Group-aware attention counts.** Linked handoff sessions share an unread or approval badge count. Reopening the desktop window from the tray restores the current badge.

### Activity, history, and reliability

- **Consistent activity summaries.** Native and combined timelines group intermediate reasoning and tool calls, count distinct edited files and failed steps, and keep running items visible. Failure labels use red at 40% opacity in light themes and 38% in dark themes. Elapsed time follows the current turn, and loading earlier history preserves the reader's scroll position.
- **More useful sub-agent activity.** Codex collaboration events use clearer action and role names. Native child IDs, launch receipts, and matching prompts improve linking, including parallel Antigravity children and Pi CLI children. Fresh asynchronous child work can appear as running, then settle on completion. Antigravity preparation sessions stay out of the conversation list when they contain no real conversation.
- **Fresher native history.** Opening an imported desktop conversation or child session refreshes its transcript from the native store. Antigravity log scanning reuses previously scanned data and observes fresh committed steps. Codex history restores supported image attachments and collaboration activity from its native records.
- **Inspection and responsiveness.** Sent image thumbnails open a full-size preview. Windows Markdown file links open with the correct drive path. Large tool-provided edits render focused line diffs and accurate change counts. Approval handling avoids waiting behind an in-flight send, and native Codex rollback and option changes keep session state in sync.

### LAN access and Android

- **Opt-in direct LAN pairing.** The host can open a listener on its private IPv4 address and remember the setting across restarts. One-time pairing and host/origin checks still apply. LAN HTTP is unencrypted and intended for trusted local networks. [Remote setup](docs/remote.md).
- **Android companion.** The system WebView opens the paired host's existing interface. It supports pairing links, a left-edge conversation drawer gesture, Android Back handling, and attachment selection. For direct LAN pairing, the app can remember the host's session with Android Keystore encryption scoped to that origin. [Android setup and build](apps/android/README.md).

### Packaging and regression coverage

- The desktop app uses the **Verre Handoff** product name and a separate application ID. Update checks point to the fork's releases, and the Android build derives its version from the Rust workspace.
- The fork adds handoff and large-diff tests, native protocol fixture coverage, and desktop and mobile browser scenarios for the picker, timeline, projects, and sidebar. It also updates interface translations and README screenshots. The upstream scheduled ACP registry drift workflow and its script are omitted from this branch.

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
