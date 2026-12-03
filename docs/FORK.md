# Verre Handoff — Fork Changes & Upstream Sync

**Verre Handoff** is a fork of [EveningStudy/verre](https://github.com/EveningStudy/verre), currently aligned with upstream `main` at [`fac296f`](https://github.com/EveningStudy/verre/commit/fac296f691906ed01707b9c315255852d57c4512).

The fork follows a strict **"upstream-first, thin-seam"** policy: whenever upstream implements an overlapping feature (such as LAN access, resume remote access at launch, native Antigravity `agy usage --json` quota, desktop resizable sidebar, or stale-search guards), the fork drops its duplicate implementation and adopts upstream's version.

## Active Fork Customizations

| Area | Summary | Primary Locations |
| --- | --- | --- |
| **Cross-agent handoff** | Switch native agents in one conversation with stable route, native session reuse, context budget, delta dedup, durable receipts, and branch/edit from turn | `crates/verre-core/src/ext/handoff.rs`, `ext/rpc.rs`, `apps/web/src/ext/handoff/`, `docs/harness-handoff.md` |
| **Pi native RPC** | Direct `pi --mode rpc` adapter with local session/branch history, fork, clone, and manual compaction | `crates/verre-core/src/ext/pi.rs`, `ext/pi/history.rs` |
| **Unified model picker & favorites** | Combined harness/model/reasoning/policy picker, cross-agent favorite models, model family icons, and model-pool quota summary in the composer | `apps/web/src/ext/model-picker/`, `apps/web/src/assets/model-icons/` |
| **Host defaults & project permissions** | Per-agent default model/options, per-model reasoning defaults, and per-project permission overrides stored in `config.json` | `crates/verre-proto/src/rpc.rs`, `crates/verre-core/src/ext/service_ext.rs`, `SettingsView.tsx` |
| **Projects & desktop UX** | Persistent sidebar project filter, project-scoped CommandPalette search, project icons, overlay scrollbars, full-size sent image preview, large-file line diff, Windows file-link normalization | `crates/verre-core/src/ext/project_icons.rs`, `apps/web/src/ext/{project,ui,diff,i18n}/` |
| **Native agent & history enhancements** | Codex native skill catalog & slash commands (`/goal`, `/feedback`, `/plan`, `/usage-limits`, `/compact`), native compaction progress, Antigravity native store context usage & empty-preparation filtering, live async sub-agent status, on-open history refresh | `crates/verre-agent-codex/`, `crates/verre-agent-acp/`, `crates/verre-store-antigravity/`, `crates/verre-core/src/history.rs`, `links.rs` |
| **Desktop & Android shells** | Preview window auto-expansion, Windows WebView2 selection Google search, tray badge restore, standalone Android WebView wrapper | `apps/desktop/src-tauri/src/ext/`, `apps/android/` |
| **Fork identity** | App name `Verre Handoff`, desktop identifier, release updater repo | `Cargo.toml`, `apps/desktop/src-tauri/tauri.conf.json`, `updater.rs` |

## Upstream Sync Checklist

1. Fetch latest upstream tag or `main` commit and inspect `git log --oneline <last-upstream>..FETCH_HEAD`.
2. **Audit overlaps first**: if upstream now ships a feature listed above, remove the fork's duplicate implementation and adopt upstream's version.
3. Merge the upstream commit into a sync branch so Git records its ancestry. Review auto-merged files as well as conflicts, especially tests and extension hooks.
4. Regenerate bindings and run full verification, then update the recorded baseline:
   ```sh
   cargo test -p verre-proto
   pnpm --dir apps/web check:i18n
   pnpm --dir apps/web typecheck
   pnpm --dir apps/web test:handoff
   node --test apps/web/scripts/lineDiff.test.mjs
   pnpm --dir apps/web build
   cargo fmt --all -- --check
   cargo clippy --workspace --all-targets -- -D warnings
   cargo test --workspace
   ```
