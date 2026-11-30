# Harness Handoff — prototype v1

This fork adds an opt-in, human-directed context transfer without replacing Verre's native agents or its thread IDs. It borrows the full/delta approach from T3 Code, not its orchestration runtime or prompt injection. It does not automatically send prompts.

## Try it

1. Open an idle conversation with a completed turn.
2. Select **Switch harness / 接力** above the composer.
3. Select an installed target agent. Pick a new session or an existing, resumable native session in the same workspace.
4. Select **Prepare handoff**. Review the context and edit it if necessary. If you delete substantive history, also remove the cursor marker; otherwise the next transfer may incorrectly consider it received.
5. Select **Open target draft**. Add your own next instruction and explicitly send from the target composer.
6. For the return trip, select the original native session in the target selector. The first transfer is full visible text; later transfers use the latest source cursor actually present in the target transcript. Existing drafts are not overwritten.

## What this version does not do

- No background dispatch, automatic delegation, shared logical timeline, automatic target-session binding or account rotation.
- It uses the thread inventory currently loaded by Verre; an existing target outside that inventory may need to be opened first.
- The input is limited to 32,000 characters approximately, not model tokens. It transfers user/assistant text, file references, tool names/status and notices, but not tool payloads, images, hidden reasoning or model state.
- If earlier entries are truncated, the draft warns and omits the delivery cursor.
- The cursor is a prototype marker carried in a normal, editable user message, not a trusted receipt or exactly-once server-side ledger. A changed/rolled-back history can require a full rebuild; editing the marker or its body can invalidate its meaning.
- Native live history freshness depends on Verre's existing adapter and refresh mechanism. Do not write concurrently to the same native session. Check the working tree and any background processes before continuing with another agent.
- Antigravity uses the same human-directed draft flow. Consumer sign-in must not be used for autonomous cross-agent dispatch. Use user-authored instructions and review any context before sending.
- Pi native RPC is not implemented in this prototype. No ACP shim or new runtime is installed.

## Verification

With Node 24:

```sh
pnpm --dir apps/web install --frozen-lockfile
pnpm --dir apps/web test:handoff
pnpm --dir apps/web typecheck
pnpm --dir apps/web build
```

Unit coverage: first transfer, return/delta, source rollback, round-trip echo avoidance, truncation, duplicate items, omission of reasoning. For native integration, test Codex → another installed agent → original Codex session, including an externally added codeword. Verify the original native session ID, target history and that nothing was dispatched before Send.

## Next native Pi adapter

Keep a separate `verre-agent-pi` adapter implementing Verre's existing Agent/Session traits and use the native Pi CLI with `--mode rpc`. Do not embed another Node runtime or install a separate Pi. Read Pi's native session JSONL read-only; respect the active branch instead of treating all entries as conversation history. Use `get_state` / `sessionFile` to resolve persistence, `--session` or `switch_session` with the actual session file path to resume, and `get_messages` to get active-branch context. Map prompt, message updates, tool events, cancellation and extension interactions to Verre's normal session events. Leave Pi's own authentication, settings, skills, MCP and extensions untouched.

Reference implementation (MIT):
- [T3 ContextHandoffService](https://github.com/pingdotgg/t3code/blob/18757dfdb244070f4037953cb08f0350fe5d31ec/apps/server/src/orchestration-v2/ContextHandoffService.ts)
- [T3 Pi adapter](https://github.com/pingdotgg/t3code/blob/18757dfdb244070f4037953cb08f0350fe5d31ec/packages/provider-pi/src/server/adapter.ts)
- [T3 ProviderSwitch integration tests](https://github.com/pingdotgg/t3code/blob/18757dfdb244070f4037953cb08f0350fe5d31ec/apps/server/src/orchestration-v2/testkit/ProviderSwitch.integration.test.ts)
- [Verre Agent API](../crates/verre-agent-api/src/lib.rs)

The handoff code is a new implementation in Verre's existing UI/RPC architecture, not a copied T3 source file.
