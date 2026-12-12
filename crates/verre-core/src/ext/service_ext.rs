use std::{collections::BTreeMap, path::Path, sync::Arc, time::Instant};

use verre_agent_api::Result;
use verre_proto::{
    rpc::{AgentOptionsParams, AgentOptionsResult, ServerEvent},
    AuthState, ConfigCategory, ConfigOption, ItemKind, NoticeLevel, StopReason, ThreadStatus,
    ThreadSummary, ToolStatus,
};

use crate::{files, now, workspace, Core};

const CHILD_RUNNING_LIVE_PARENT_WINDOW_MS: i64 = 5 * 60 * 1000;
const CHILD_RUNNING_DETACHED_WINDOW_MS: i64 = 60 * 1000;

#[derive(Debug, Clone)]
pub(crate) struct ObservedChildStatus {
    pub(crate) status: ThreadStatus,
    pub(crate) updated_at: i64,
    pub(crate) observed_at: Instant,
    pub(crate) parent_id: Option<String>,
}

impl Core {
    pub(crate) async fn agent_options_with_defaults(
        &self,
        params: AgentOptionsParams,
    ) -> Result<AgentOptionsResult> {
        let mut result = self.agent_options(params.clone()).await?;
        let cwd = params.cwd.as_deref().filter(|path| !path.trim().is_empty());
        let defaults = self
            .thread_defaults(
                &params.agent_id,
                cwd.map(Path::new),
                &params.selected.unwrap_or_default(),
                Some(&result.options),
            )
            .await?;
        result.defaults = Some(defaults);
        Ok(result)
    }

    pub(crate) async fn refresh_passive_options_on_start(self: Arc<Self>) {
        let has_passive = self.registry().all().into_iter().any(|agent| {
            self.check_agent_enabled(agent.id()).is_ok() && agent.options_are_passive()
        });
        if !has_passive {
            return;
        }
        let mut events = self.events.subscribe();
        let agents = loop {
            if let Some(agents) = self.detected_agents() {
                break agents;
            }
            match events.recv().await {
                Ok(event) => {
                    if let ServerEvent::AgentsUpdated { agents } = &*event {
                        if self.detected_agents().is_some() {
                            break agents.clone();
                        }
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
            }
        };
        for info in agents {
            if !info.installed || info.error.is_some() || info.auth.state == AuthState::Required {
                continue;
            }
            if self.check_agent_enabled(&info.id).is_err() {
                continue;
            }
            let passive = self
                .registry()
                .get(&info.id)
                .is_ok_and(|agent| agent.options_are_passive());
            if !passive {
                continue;
            }
            if let Err(error) = self
                .agent_options(AgentOptionsParams {
                    agent_id: info.id.clone(),
                    cwd: None,
                    selected: None,
                    prepare: None,
                })
                .await
            {
                self.home.log(&format!(
                    "Background option refresh for {} failed: {error}",
                    info.id
                ));
            }
        }
    }

    pub(crate) fn refresh_open_thread_models(&self, agent_id: &str, fresh: &[ConfigOption]) {
        for thread in self.sessions.snapshot() {
            if thread.agent_id() == agent_id {
                thread.merge_refreshed_models(self, fresh);
            }
        }
    }

    pub(crate) async fn thread_defaults(
        &self,
        agent_id: &str,
        cwd: Option<&Path>,
        selected: &BTreeMap<String, String>,
        reported: Option<&[ConfigOption]>,
    ) -> Result<BTreeMap<String, String>> {
        let settings = self.home.settings();
        let mut defaults = BTreeMap::new();
        if let Some(agent) = settings.agent_defaults.get(agent_id) {
            defaults.clone_from(&agent.options);
            if let Some(id) = agent
                .model_option_id
                .as_ref()
                .filter(|_| !agent.thinking_by_model.is_empty())
            {
                let native;
                let model = if let Some(model) = selected.get(id).or_else(|| defaults.get(id)) {
                    Some(model.as_str())
                } else {
                    let options = match reported {
                        Some(options) => options,
                        None => {
                            native = self
                                .agent_options(AgentOptionsParams {
                                    agent_id: agent_id.to_owned(),
                                    cwd: cwd.map(|path| path.to_string_lossy().into_owned()),
                                    selected: None,
                                    prepare: Some(true),
                                })
                                .await?;
                            &native.options
                        }
                    };
                    options
                        .iter()
                        .find(|option| option.id == *id)
                        .map(|option| option.current_value.as_str())
                };
                if let Some(thinking) = model.and_then(|model| agent.thinking_by_model.get(model)) {
                    defaults.extend(thinking.clone());
                }
            }
        }
        let project_options = |path: &Path| {
            settings
                .project_permissions
                .get(path.to_string_lossy().as_ref())
                .and_then(|agents| agents.get(agent_id))
                .filter(|options| !options.is_empty())
        };
        if let Some(cwd) = cwd.filter(|_| {
            settings.project_permissions.values().any(|agents| {
                agents
                    .get(agent_id)
                    .is_some_and(|options| !options.is_empty())
            })
        }) {
            let cwd = files::normalize(cwd);
            if cwd.starts_with(files::normalize(self.home.root())) {
                return Ok(defaults);
            }
            let direct = project_options(&cwd);
            let worktrees = if direct.is_none() {
                match workspace::Repository::discover(&cwd).await {
                    Ok(Some(repo)) => repo.worktrees().await.ok(),
                    _ => None,
                }
            } else {
                None
            };
            let inherited = worktrees
                .as_ref()
                .and_then(|tree| tree.main_root.as_deref())
                .and_then(|path| project_options(Path::new(path)));
            if let Some(project) = direct.or(inherited) {
                crate::sessions::merge_thread_options(agent_id, &mut defaults, project.clone());
            }
        }
        Ok(defaults)
    }

    fn observed_status_is_fresh(&self, entry: &ObservedChildStatus, now_ms: i64) -> bool {
        if !matches!(
            entry.status,
            ThreadStatus::Running | ThreadStatus::AwaitingInput
        ) {
            return true;
        }
        let parent_live = entry
            .parent_id
            .as_deref()
            .is_some_and(|parent| self.sessions.get(parent).is_some_and(|t| t.is_live()));
        let window_ms = if parent_live {
            CHILD_RUNNING_LIVE_PARENT_WINDOW_MS
        } else {
            CHILD_RUNNING_DETACHED_WINDOW_MS
        };
        let activity_age_ms = now_ms.saturating_sub(entry.updated_at);
        let observed_age_ms =
            i64::try_from(entry.observed_at.elapsed().as_millis()).unwrap_or(i64::MAX);
        activity_age_ms <= window_ms && observed_age_ms <= window_ms
    }

    pub(crate) fn update_observed_child_status(
        &self,
        summary: &ThreadSummary,
        items: &[verre_agent_api::ItemDraft],
    ) -> bool {
        if summary.live || summary.parent.is_none() {
            let removed = self
                .observed_child_status
                .lock()
                .unwrap()
                .remove(&summary.id);
            return removed.is_some();
        }
        let now_ms = now();
        let inferred = infer_child_status(items);
        let activity_ms = summary.updated_at.max(summary.created_at.unwrap_or(0));
        let candidate = ObservedChildStatus {
            status: inferred,
            updated_at: activity_ms,
            observed_at: Instant::now(),
            parent_id: summary.parent.as_ref().map(|p| p.thread_id.clone()),
        };
        let effective = if self.observed_status_is_fresh(&candidate, now_ms) {
            candidate.status
        } else {
            ThreadStatus::Idle
        };
        let previous = self
            .observed_child_status
            .lock()
            .unwrap()
            .get(&summary.id)
            .cloned();
        let previous_status = previous
            .as_ref()
            .filter(|entry| self.observed_status_is_fresh(entry, now_ms))
            .map_or(ThreadStatus::Idle, |entry| entry.status);
        let mut map = self.observed_child_status.lock().unwrap();
        if effective == ThreadStatus::Idle {
            map.remove(&summary.id);
        } else {
            map.insert(
                summary.id.clone(),
                ObservedChildStatus {
                    status: effective,
                    ..candidate
                },
            );
        }
        previous_status != effective
    }

    pub(crate) fn overlay_observed_child_status(&self, mut thread: ThreadSummary) -> ThreadSummary {
        if thread.live || thread.parent.is_none() || thread.unseen_failure_id.is_some() {
            return thread;
        }
        let entry = self
            .observed_child_status
            .lock()
            .unwrap()
            .get(&thread.id)
            .cloned();
        thread.status = entry
            .filter(|entry| self.observed_status_is_fresh(entry, now()))
            .map_or(ThreadStatus::Idle, |entry| entry.status);
        thread
    }

    pub(crate) fn expire_stale_observed_child_statuses(&self) {
        let now_ms = now();
        let active: Vec<(String, ObservedChildStatus)> = self
            .observed_child_status
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, entry)| {
                matches!(
                    entry.status,
                    ThreadStatus::Running | ThreadStatus::AwaitingInput
                )
            })
            .map(|(id, entry)| (id.clone(), entry.clone()))
            .collect();
        if active.is_empty() {
            return;
        }
        let stale: Vec<(String, Instant)> = active
            .into_iter()
            .filter(|(_, entry)| !self.observed_status_is_fresh(entry, now_ms))
            .map(|(id, entry)| (id, entry.observed_at))
            .collect();
        if stale.is_empty() {
            return;
        }
        let mut removed = Vec::new();
        {
            let mut map = self.observed_child_status.lock().unwrap();
            for (id, observed_at) in stale {
                if map
                    .get(&id)
                    .is_some_and(|current| current.observed_at == observed_at)
                {
                    map.remove(&id);
                    removed.push(id);
                }
            }
        }
        if removed.is_empty() {
            return;
        }
        let mut upserted = Vec::new();
        for id in removed {
            if let Some(actor) = self.sessions.get(&id) {
                actor.sync_observed_status(ThreadStatus::Idle);
            }
            if let Ok(Some(summary)) = self.store.get(&id) {
                upserted.push(self.overlay_with_live(summary));
            }
        }
        if !upserted.is_empty() {
            self.publish(ServerEvent::ThreadsUpserted { threads: upserted });
        }
    }
}

pub(crate) fn infer_child_status(items: &[verre_agent_api::ItemDraft]) -> ThreadStatus {
    if items.is_empty() {
        return ThreadStatus::Running;
    }
    let last_user_idx = items
        .iter()
        .rposition(|item| matches!(item.kind, ItemKind::UserMessage { .. }));
    let latest_turn = &items[last_user_idx.unwrap_or(0)..];
    let mut has_pending_request = false;
    let mut has_unsettled_work = false;
    for item in latest_turn {
        match &item.kind {
            ItemKind::Request(request) if request.resolution.is_none() => {
                has_pending_request = true;
            }
            ItemKind::ToolCall(call)
                if matches!(call.status, ToolStatus::Pending | ToolStatus::InProgress) =>
            {
                has_unsettled_work = true;
            }
            ItemKind::AgentMessage {
                streaming: true, ..
            }
            | ItemKind::Reasoning {
                streaming: true, ..
            } => {
                has_unsettled_work = true;
            }
            _ => {}
        }
    }
    if has_pending_request {
        return ThreadStatus::AwaitingInput;
    }
    if has_unsettled_work {
        return ThreadStatus::Running;
    }
    let last_turn_end = latest_turn
        .iter()
        .rposition(|item| matches!(item.kind, ItemKind::TurnEnd { .. }));
    if let Some(end_idx) = last_turn_end {
        let after_end = &latest_turn[end_idx + 1..];
        if after_end.iter().any(|item| {
            matches!(
                item.kind,
                ItemKind::UserMessage { .. }
                    | ItemKind::ToolCall(_)
                    | ItemKind::AgentMessage { .. }
                    | ItemKind::Reasoning { .. }
            )
        }) {
            return ThreadStatus::Running;
        }
        if after_end.iter().any(|item| {
            matches!(
                item.kind,
                ItemKind::Notice {
                    level: NoticeLevel::Error,
                    ..
                }
            )
        }) {
            return ThreadStatus::Error;
        }
        if let ItemKind::TurnEnd { stop_reason, .. } = &latest_turn[end_idx].kind {
            return if *stop_reason == StopReason::Error {
                ThreadStatus::Error
            } else {
                ThreadStatus::Idle
            };
        }
    }
    if matches!(
        latest_turn.last().map(|item| &item.kind),
        Some(ItemKind::Notice {
            level: NoticeLevel::Error,
            ..
        })
    ) {
        return ThreadStatus::Error;
    }
    ThreadStatus::Running
}

pub(crate) fn merge_model_choices(target: &mut [ConfigOption], fresh: &[ConfigOption]) -> bool {
    let Some(fresh_model) = fresh
        .iter()
        .find(|option| option.category == ConfigCategory::Model && !option.choices.is_empty())
    else {
        return false;
    };
    let Some(target_model) = target
        .iter_mut()
        .find(|option| option.id == fresh_model.id && option.category == ConfigCategory::Model)
    else {
        return false;
    };
    let mut merged = fresh_model.choices.clone();
    if !target_model.current_value.is_empty()
        && !merged
            .iter()
            .any(|choice| choice.value == target_model.current_value)
    {
        if let Some(current) = target_model
            .choices
            .iter()
            .find(|choice| choice.value == target_model.current_value)
        {
            merged.push(current.clone());
        }
    }
    if target_model.choices == merged {
        return false;
    }
    target_model.choices = merged;
    true
}

pub(crate) fn sync_refreshed_agent_cache(
    state: &mut crate::home::State,
    agent_id: &str,
    version: Option<&str>,
    key: &str,
    result: &AgentOptionsResult,
) {
    let fresh_model = result
        .options
        .iter()
        .find(|option| option.category == ConfigCategory::Model && !option.choices.is_empty());
    state.options.retain(|stored_key, value| {
        let Ok((stored_agent, stored_version, _, stored_selected)) = serde_json::from_str::<(
            String,
            Option<String>,
            Option<String>,
            BTreeMap<String, String>,
        )>(stored_key) else {
            return true;
        };
        if stored_agent != agent_id {
            return true;
        }
        if stored_version.as_deref() != version || stored_selected.is_empty() {
            return false;
        }
        if let Some(model) = fresh_model {
            if let Some(selected_model) = stored_selected.get(&model.id) {
                if !model
                    .choices
                    .iter()
                    .any(|choice| &choice.value == selected_model)
                {
                    return false;
                }
            }
            merge_model_choices(&mut value.options, &result.options);
        }
        true
    });
    state.options.insert(key.to_owned(), result.clone());
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use verre_proto::{
        rpc::SettingsUpdateParams, ContentBlock, LinkConfidence, ThreadParent, ThreadSource,
        ToolCall, ToolKind,
    };

    use crate::{home::Home, registry::Registry};

    #[tokio::test]
    async fn thread_defaults_keep_project_permissions_independent_of_model() {
        let root = tempfile::tempdir().unwrap();
        let project = files::normalize(root.path());
        let home = Home::open(project.join("verre"), project.clone()).unwrap();
        let core = Core::new(home, Registry::default());
        core.update_settings(SettingsUpdateParams {
            patch: json!({
                "agentDefaults": { "codex": {
                    "options": { "model": "first", "permissions": ":read-only", "approvalPolicy": "on-request" },
                    "modelOptionId": "model",
                    "thinkingByModel": { "first": { "effort": "high" }, "second": { "effort": "low" } }
                } },
                "projectPermissions": { (project.to_string_lossy().into_owned()): {
                    "codex": { "sandbox": "workspace-write" }
                } }
            }),
        })
        .await
        .unwrap();

        let explicit = BTreeMap::from([("model".into(), "second".into())]);
        let mut result = core
            .thread_defaults("codex", Some(&project), &explicit, None)
            .await
            .unwrap();
        crate::sessions::merge_thread_options("codex", &mut result, explicit);
        assert_eq!(
            result,
            BTreeMap::from([
                ("model".into(), "second".into()),
                ("effort".into(), "low".into()),
                ("approvalPolicy".into(), "on-request".into()),
                ("sandbox".into(), "workspace-write".into()),
            ])
        );

        let quick_chat = core
            .thread_defaults("codex", None, &BTreeMap::new(), None)
            .await
            .unwrap();
        assert_eq!(quick_chat["permissions"], ":read-only");
        assert_eq!(quick_chat["effort"], "high");
    }

    #[test]
    fn infer_child_status_tracks_running_error_and_idle_turns() {
        let user = |id: &str| verre_agent_api::ItemDraft {
            id: id.into(),
            ts: Some(1),
            turn_id: Some("t1".into()),
            kind: ItemKind::UserMessage {
                content: vec![ContentBlock::Text { text: "go".into() }],
            },
        };
        let tool = |id: &str, status: ToolStatus| verre_agent_api::ItemDraft {
            id: id.into(),
            ts: Some(2),
            turn_id: Some("t1".into()),
            kind: ItemKind::ToolCall(ToolCall {
                call_id: id.into(),
                kind: ToolKind::Read,
                name: Some("read_file".into()),
                title: "read_file".into(),
                status,
                input: None,
                output: None,
                content: Vec::new(),
                locations: Vec::new(),
                child_thread_ids: Vec::new(),
            }),
        };
        let answer = |id: &str| verre_agent_api::ItemDraft {
            id: id.into(),
            ts: Some(3),
            turn_id: Some("t1".into()),
            kind: ItemKind::AgentMessage {
                text: "done".into(),
                streaming: false,
            },
        };
        let err_notice = |id: &str| verre_agent_api::ItemDraft {
            id: id.into(),
            ts: Some(4),
            turn_id: Some("t1".into()),
            kind: ItemKind::Notice {
                level: NoticeLevel::Error,
                text: "boom".into(),
                detail: None,
            },
        };

        assert_eq!(infer_child_status(&[]), ThreadStatus::Running);
        assert_eq!(infer_child_status(&[user("u1")]), ThreadStatus::Running);
        assert_eq!(
            infer_child_status(&[user("u1"), tool("c1", ToolStatus::InProgress)]),
            ThreadStatus::Running
        );
        assert_eq!(
            infer_child_status(&[user("u1"), tool("c1", ToolStatus::Completed)]),
            ThreadStatus::Running
        );
        assert_eq!(
            infer_child_status(&[
                user("u1"),
                answer("a1"),
                verre_agent_api::ItemDraft::turn_end(
                    "t1",
                    StopReason::EndTurn,
                    Some(5),
                    None,
                    None
                ),
            ]),
            ThreadStatus::Idle
        );
        assert_eq!(
            infer_child_status(&[
                user("u1"),
                verre_agent_api::ItemDraft::turn_end("t1", StopReason::Error, Some(5), None, None),
            ]),
            ThreadStatus::Error
        );
        assert_eq!(
            infer_child_status(&[user("u1"), err_notice("e1")]),
            ThreadStatus::Error
        );
        // Follow-up turn started after a previous TurnEnd should flip back to Running.
        assert_eq!(
            infer_child_status(&[
                user("u1"),
                answer("a1"),
                verre_agent_api::ItemDraft::turn_end(
                    "t1",
                    StopReason::EndTurn,
                    Some(5),
                    None,
                    None
                ),
                user("u2"),
            ]),
            ThreadStatus::Running
        );
    }

    #[test]
    fn observed_child_status_tracks_lifecycle_and_ignores_stale_history() {
        let root = tempfile::tempdir().unwrap();
        let home = Home::open(root.path().join(".verre"), root.path().into()).unwrap();
        let core = Core::new(home, Registry::default());
        let now_ms = now();
        let make_child = |updated_at: i64| ThreadSummary {
            id: "antigravity:child-1".into(),
            agent_id: "antigravity".into(),
            native_id: "child-1".into(),
            title: "Child".into(),
            preview: None,
            cwd: None,
            created_at: Some(updated_at),
            updated_at,
            source: ThreadSource::Cli,
            origin: None,
            status: ThreadStatus::Idle,
            unseen_failure_id: None,
            live: false,
            resumable: false,
            parent: Some(ThreadParent {
                thread_id: "antigravity:parent-1".into(),
                call_id: Some("call_1".into()),
                confidence: LinkConfidence::Exact,
            }),
            child_count: 0,
            model: None,
            archived: false,
            pinned: false,
            internal: false,
        };
        let running_items = vec![verre_agent_api::ItemDraft {
            id: "step-0".into(),
            ts: Some(now_ms),
            turn_id: Some("turn-0".into()),
            kind: ItemKind::UserMessage {
                content: vec![ContentBlock::Text {
                    text: "check diff".into(),
                }],
            },
        }];
        let finished_items = vec![
            running_items[0].clone(),
            verre_agent_api::ItemDraft {
                id: "step-1-text".into(),
                ts: Some(now_ms + 500),
                turn_id: Some("turn-0".into()),
                kind: ItemKind::AgentMessage {
                    text: "verified".into(),
                    streaming: false,
                },
            },
            verre_agent_api::ItemDraft::turn_end(
                "turn-0",
                StopReason::EndTurn,
                Some(now_ms + 500),
                Some(500),
                None,
            ),
        ];

        // Fresh unsettled child becomes Running.
        let fresh = make_child(now_ms);
        assert!(core.update_observed_child_status(&fresh, &running_items));
        assert_eq!(
            core.overlay_with_live(fresh.clone()).status,
            ThreadStatus::Running
        );
        // Updating again while still Running reports no status change.
        assert!(!core.update_observed_child_status(&fresh, &running_items));
        // Completion transitions Running -> Idle and reports changed so ThreadsUpserted fires.
        assert!(core.update_observed_child_status(&fresh, &finished_items));
        assert_eq!(core.overlay_with_live(fresh).status, ThreadStatus::Idle);

        // Stale unsettled child (older than detached window) must never show Running.
        let stale = make_child(now_ms - 10 * 60 * 1000);
        assert!(!core.update_observed_child_status(&stale, &running_items));
        assert_eq!(core.overlay_with_live(stale).status, ThreadStatus::Idle);
    }

    #[test]
    fn merge_model_choices_preserves_current_and_retired_choice() {
        let mut target: Vec<ConfigOption> = serde_json::from_value(serde_json::json!([
            {
                "id": "model", "name": "Model", "category": "model", "currentValue": "legacy",
                "choices": [{"name": "Legacy", "value": "legacy"}, {"name": "Old", "value": "old"}]
            },
            {
                "id": "thinking", "name": "Thinking", "category": "thought_level", "currentValue": "high",
                "choices": [{"name": "High", "value": "high"}]
            }
        ]))
        .unwrap();
        let fresh: Vec<ConfigOption> = serde_json::from_value(serde_json::json!([
            {
                "id": "model", "name": "Model", "category": "model", "currentValue": "new-1",
                "choices": [{"name": "New 1", "value": "new-1"}, {"name": "New 2", "value": "new-2"}]
            },
            {
                "id": "thinking", "name": "Thinking", "category": "thought_level", "currentValue": "low",
                "choices": [{"name": "Low", "value": "low"}]
            }
        ]))
        .unwrap();
        assert!(merge_model_choices(&mut target, &fresh));
        assert_eq!(target[0].current_value, "legacy");
        let values: Vec<_> = target[0].choices.iter().map(|c| c.value.as_str()).collect();
        assert_eq!(values, ["new-1", "new-2", "legacy"]);
        // Non-model options stay untouched.
        assert_eq!(target[1].current_value, "high");
        assert_eq!(target[1].choices.len(), 1);
        assert!(!merge_model_choices(&mut target, &fresh));
    }

    #[test]
    fn sync_refreshed_agent_cache_prunes_stale_entries_and_updates_selected() {
        let mut state = crate::home::State::default();
        let make = |current: &str, models: &[&str]| -> AgentOptionsResult {
            serde_json::from_value(serde_json::json!({
                "options": [{
                    "id": "model", "name": "Model", "category": "model", "currentValue": current,
                    "choices": models.iter().map(|m| serde_json::json!({"name": m, "value": m})).collect::<Vec<_>>()
                }],
                "commands": [],
                "needsSession": false
            }))
            .unwrap()
        };
        let v = Some("1.0 verre/0.6.6");
        state.options.insert(
            serde_json::json!(["pi", v, "/proj-a", {}]).to_string(),
            make("m1", &["m1", "m2"]),
        );
        state.options.insert(
            serde_json::json!(["pi", v, "/proj-b", {}]).to_string(),
            make("m1", &["m1", "m2"]),
        );
        state.options.insert(
            serde_json::json!(["pi", v, "/proj-a", {"model": "m2"}]).to_string(),
            make("m2", &["m1", "m2"]),
        );
        state.options.insert(
            serde_json::json!(["pi", v, "/proj-a", {"model": "removed"}]).to_string(),
            make("removed", &["m1", "removed"]),
        );
        state.options.insert(
            serde_json::json!(["codex", v, "/proj-a", {}]).to_string(),
            make("gpt", &["gpt"]),
        );
        let fresh_key = serde_json::json!(["pi", v, "/proj-a", {}]).to_string();
        let fresh = make("m1", &["m1", "m2", "m3"]);
        sync_refreshed_agent_cache(&mut state, "pi", v, &fresh_key, &fresh);

        assert!(state.options.contains_key(&fresh_key));
        assert!(!state
            .options
            .contains_key(&serde_json::json!(["pi", v, "/proj-b", {}]).to_string()));
        assert!(!state.options.contains_key(
            &serde_json::json!(["pi", v, "/proj-a", {"model": "removed"}]).to_string()
        ));
        let selected_m2 =
            &state.options[&serde_json::json!(["pi", v, "/proj-a", {"model": "m2"}]).to_string()];
        let values: Vec<_> = selected_m2.options[0]
            .choices
            .iter()
            .map(|c| c.value.as_str())
            .collect();
        assert_eq!(values, ["m1", "m2", "m3"]);
        assert_eq!(selected_m2.options[0].current_value, "m2");
        assert!(state
            .options
            .contains_key(&serde_json::json!(["codex", v, "/proj-a", {}]).to_string()));
    }
}
