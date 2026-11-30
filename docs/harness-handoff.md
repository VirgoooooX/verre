# Harness Handoff — prototype v2

This fork adds an opt-in, human-directed context transfer without replacing Verre's native agents or its thread IDs. It borrows the full/delta approach from T3 Code, not its orchestration runtime or prompt injection. It does not automatically send prompts.

## Try it

1. Open an idle conversation with a completed turn.
2. Select **Switch harness / 接力** above the composer.
3. Select an installed target agent. Pick a new session or an existing, resumable native session in the same workspace.
4. Select **Prepare handoff**. Review the context and edit it if necessary. If you delete substantive history, also remove the cursor marker; otherwise the next transfer may incorrectly consider it received.
5. Select **Open target draft**. Add your own next instruction and explicitly send from the target composer.
6. For the return trip, the linked native session is selected automatically. Use the combined timeline or switch back to the native view for full tool details. The first transfer is full visible text; later transfers use the latest source cursor actually present in the target transcript. Existing drafts are not overwritten.

## What this version does not do

- No background dispatch, automatic delegation or account rotation. Logical groups persist in Verre state; one native session per harness per group. Native sidebar entries remain separate. A pending new-session association is not persisted before Send.
- It uses the thread inventory currently loaded by Verre; an existing target outside that inventory may need to be opened first.
- The input is limited to 32,000 characters approximately, not model tokens. It transfers user/assistant text, file references, tool names/status and notices, but not tool payloads, images, hidden reasoning or model state.
- If earlier entries are truncated, the draft warns and omits the delivery cursor.
- The cursor is a prototype marker carried in a normal, editable user message, not a trusted receipt or exactly-once server-side ledger. A changed/rolled-back history can require a full rebuild; editing the marker or its body can invalidate its meaning.
- Native live history freshness depends on Verre's existing adapter and refresh mechanism. Do not write concurrently to the same native session. Check the working tree and any background processes before continuing with another agent.
- Antigravity uses the same human-directed draft flow. Consumer sign-in must not be used for autonomous cross-agent dispatch. Use user-authored instructions and review any context before sending.
- Pi uses its installed native CLI in RPC mode, with read-only JSONL history, native resume, models, thinking level, stream events and basic extension dialogs. Advanced branch/compaction reconstruction, steering, rollback and all extension UI variants are not covered. No ACP shim or extra Pi runtime is installed.

## Verification

With Node 24:

```sh
pnpm --dir apps/web install --frozen-lockfile
pnpm --dir apps/web test:handoff
pnpm --dir apps/web typecheck
pnpm --dir apps/web build
```

Unit coverage: first transfer, return/delta, source rollback, round-trip echo avoidance, truncation, duplicate items, omission of reasoning. For native integration, test Codex → another installed agent → original Codex session, including an externally added codeword. Verify the original native session ID, target history and that nothing was dispatched before Send.

## Native Pi adapter

Implemented in `crates/verre-core/src/registry/pi.rs` and `registry/pi/history.rs`. It reuses Verre process supervision, launches the installed Pi with `--mode rpc`, and resumes using the original session file. Native settings, authentication, skills, extensions and MCP are inherited. Native history is read-only; session writes are performed by Pi itself.

## Logical conversation

The group association is persisted in Verre state. Combined view merges visible messages and warning/error notices by timestamp and folds marked transferred context. Switch to native view for tool calls, approvals and complete original messages. No native session file is rewritten by the association layer.

Reference implementation (MIT):
- [T3 ContextHandoffService](https://github.com/pingdotgg/t3code/blob/18757dfdb244070f4037953cb08f0350fe5d31ec/apps/server/src/orchestration-v2/ContextHandoffService.ts)
- [T3 Pi adapter](https://github.com/pingdotgg/t3code/blob/18757dfdb244070f4037953cb08f0350fe5d31ec/packages/provider-pi/src/server/adapter.ts)
- [T3 ProviderSwitch integration tests](https://github.com/pingdotgg/t3code/blob/18757dfdb244070f4037953cb08f0350fe5d31ec/apps/server/src/orchestration-v2/testkit/ProviderSwitch.integration.test.ts)
- [Verre Agent API](../crates/verre-agent-api/src/lib.rs)

The handoff code is a new implementation in Verre's existing UI/RPC architecture, not a copied T3 source file.
