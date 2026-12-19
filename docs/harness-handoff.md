# Harness Handoff — V4

The application keeps a stable conversation route and draft key (the group's anchor), while the server chooses the active native session. The user chooses a harness/model in the composer and sends a normal request. No preview/paste/new-window handoff is needed.

## Usage

1. Open a conversation, including imported read-only native history with a valid workspace.
2. Choose an installed harness in the composer. The selected agent's model options and native slash-command catalog are loaded.
3. Enter a normal instruction and press Send. The server creates or resumes the target native session, constructs the necessary context, and records delivery metadata.
4. Switch back in the same window to reuse the earlier native session. For a read-only source, a new writable native continuation is linked while preserving the original historical member.
5. Type / at the start of the input to select a native skill or command. If the catalog is not loaded, the composer requests it. Codex skills use native typed skill input; Pi and ACP use the commands advertised by their native protocol.
6. The combined timeline folds server-created handoff wrappers, shows a transfer separator, and displays expandable tool activity and reasoning from the linked sessions. Use **View native session** in the conversation menu to inspect the active session's original messages, then **View combined conversation** to return. Both views share scrolling and older-message pagination. Find in conversation searches linked histories from the combined view. Linked sessions are grouped in the sidebar when their anchor is loaded.
7. Fork or edit from an earlier message. The available actions depend on the source agent's native capabilities. When both a native fork and a branch with combined context are available, the dialog lets you choose their scope. A branch with context opens a draft and transfers bounded context when you send it. Editing does not roll back the original conversation or workspace files. A first-message edit opens a new draft; a later edit can use the previous completed native checkpoint. Branch and edit drafts leave other project drafts intact.

## Implementation

- Regular sends forward the composed message as entered. Context transfer applies when the user sends a request after an explicit agent switch or from a branch or edit initiated at a prior turn. The branch composer shows the source conversation's title and lets the user remove its context before sending. Context is tied to that draft while the app is open; normal project drafts never inherit it, and only draft text and file mention hints are kept across restarts.
- `handoff.turn`: server-directed dispatch from an explicitly submitted user request.
- `handoff.group` / `handoff.groups`: persistent anchor, members, active native session and transfer markers.
- `handoff.find` searches linked native histories, including unloaded messages. `handoff.branchContext` builds context through the selected item, including it for a fork and excluding it for an edit.
- Durable pending and accepted delivery receipts in Verre's state; retries with the same request ID do not automatically send again. Ambiguous errors are reported, not retried automatically.
- Switches read all linked sources except the destination. Strip prior wrappers, filter verified destination receipts by native item ID and content digest, and render in merged timeline order. Excerpts remain eligible for full delivery. Expand the separator for entry and session counts, estimated tokens, activities, excerpts and omissions.
- Keep visible text and compact activity (changed paths, command status, exit codes, recognized Rust test counts and failing identifiers, interrupted turns). Collapse repeated activity in a turn. Exclude raw tool payloads, hidden reasoning and historical attachments. Credential-line filtering is heuristic.
- Use the target window minus usage and response reserve when reported for the selected model, otherwise start with 12,000 tokens. Subtract request and attachment reserves, cap at 32,000 and leave space for the wrapper. Estimate three ASCII characters or one non-ASCII character per token. If no history fits, report the problem before sending. Branch context uses its own cutoff and an 8,000-token estimate.
- Favor the latest and first unsent requests, explicit corrections and constraints (English/Chinese heuristics), recent exchanges and activity. Match query words and adjacent non-ASCII character pairs against earlier text and include neighboring rows when possible. Long excerpts preserve the start, end and a matching passage when available. No extra model requests or persistent search index.
- No automatic background agent delegation, system prompt rewriting, injected MCP server or edits to native databases.
- The [direct Pi RPC adapter](../crates/verre-core/src/ext/pi.rs) and its [history reader](../crates/verre-core/src/ext/pi/history.rs) live under `ext/`. Pi reads its own settings, models, authentication, extensions, MCP and session files.
- Antigravity slash catalog: ACP `available_commands_update`; the option preparation path gives the asynchronous update a bounded opportunity to arrive.
- Codex slash catalog: `skills/list`; a recognized skill is represented as native `SkillUserInput` with the catalog-provided name and path. This does not emulate Desktop-only controls or all plugin UI.

## Current limits

This is a first server-owned orchestration iteration, not a complete port of T3's independent AppThread/Run database. The anchor is a stable native-root identifier, and the displayed history remains a projection of native histories. The portable context fallback is still delivered in the next native user prompt, but is hidden from the default app timeline. Native structured history injection and cross-client history mirroring are deferred. Some adapters may not preserve delivery markers in reloaded history; in that case context can be transferred again rather than silently skipped. Native reload freshness still depends on the adapter. Imported read-only Antigravity sessions are not made writable.

For ACP/Pi, finish a context-bearing switch with a normal message before executing native slash commands. Prepending history to a native slash command could change its parsing or arguments; the server explicitly refuses that combined operation. Only advertised commands and enabled skills are listed. Desktop-only plugin tools not exposed by the runtime are not promised.

## Verification

```sh
pnpm --dir apps/web test:handoff
pnpm --dir apps/web typecheck
pnpm --dir apps/web build
cargo test -p verre-core --all-features --lib --locked
cargo test -p verre-agent-codex --lib --locked
pnpm --dir apps/web shots handoff-v3-slash
cargo build -p verre-desktop --locked
```

The Rust round-trip test uses two simulated native agents to verify same-anchor dispatch, delta transfer, original session reuse and duplicate-request recovery. The browser fixture checks switching selection and the selected agent's slash popup without navigating. Actual native catalog discovery and end-to-end real model handoff are separate checks.

Reference: [T3 ProviderSwitchService](https://github.com/pingdotgg/t3code/blob/ca38eab688115ef3f19728f387902bd1f70a734f/apps/server/src/orchestration-v2/ProviderSwitchService.ts), [ContextHandoffDelivery](https://github.com/pingdotgg/t3code/blob/ca38eab688115ef3f19728f387902bd1f70a734f/apps/server/src/orchestration-v2/ContextHandoffDelivery.ts), [handoffBudget](https://github.com/pingdotgg/t3code/blob/ca38eab688115ef3f19728f387902bd1f70a734f/packages/provider-core/src/server/handoffBudget.ts). This is a new Rust implementation informed by T3's design.
