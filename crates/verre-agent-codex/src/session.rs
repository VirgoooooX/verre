use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    path::PathBuf,
    sync::{Arc, Mutex, RwLock},
};

use serde_json::{json, Value};
use tokio::sync::Mutex as AsyncMutex;
use verre_agent_api::{
    async_trait, jsonrpc::Id, AgentError, EventSink, ItemDraft, Result, Session, SessionEvent,
    WireLog,
};
use verre_proto::{
    rpc::ErrorCode, CompactionOutcome, ConfigOption, ContentBlock, ItemKind, RateLimit,
    RequestResolution, ThreadStatus, ThreadUsage, ToolContent,
};

const MANUAL_COMPACTION: &str = "manual-compaction";

use crate::{
    bad_request,
    catalog::{approval_value, Catalog},
    interaction::{self, Pending},
    mapping::{self, array, string},
    transport_error, unavailable, App,
};

pub(crate) struct Live {
    app: Arc<App>,
    id: String,
    cwd: Option<PathBuf>,
    sink: EventSink,
    catalog: RwLock<Catalog>,
    state: Mutex<State>,
    operations: AsyncMutex<()>,
    responses: AsyncMutex<()>,
    log: Arc<WireLog>,
}

#[derive(Default)]
struct State {
    closed: bool,
    active: Option<String>,
    latest_turn: Option<String>,
    last_completed: Option<String>,
    revision: u64,
    settings_revision: u64,
    counter: u64,
    usage: ThreadUsage,
    turn_usage_baseline: Option<verre_proto::TokenUsage>,
    turn_usage: Option<verre_proto::TokenUsage>,
    selected: BTreeMap<String, String>,
    items: HashMap<String, ItemDraft>,
    compactions: HashMap<String, Option<String>>,
    manual_compaction: bool,
    reasoning: HashMap<String, BTreeMap<(bool, u64), String>>,
    pending: HashMap<String, Pending>,
    pending_users: VecDeque<String>,
    user_aliases: HashMap<String, String>,
}

impl State {
    fn clear_context_usage(&mut self) {
        if let Some(last) = &mut self.usage.last_turn {
            last.context_used = None;
            last.context_window = None;
        }
    }
}

impl Live {
    pub(crate) fn register(
        app: Arc<App>,
        id: String,
        cwd: Option<PathBuf>,
        sink: EventSink,
        catalog: Catalog,
    ) -> Result<Arc<Self>> {
        let live = Arc::new(Self {
            app: Arc::clone(&app),
            id: id.clone(),
            cwd,
            sink,
            catalog: RwLock::new(catalog),
            state: Mutex::default(),
            operations: AsyncMutex::default(),
            responses: AsyncMutex::default(),
            log: app.peer.wire_log().session(&id),
        });
        {
            let mut state = app.state.lock().unwrap();
            if state.closed {
                return Err(unavailable("Codex app-server is closed"));
            }
            if state
                .threads
                .get(&id)
                .and_then(std::sync::Weak::upgrade)
                .is_some()
            {
                return Err(AgentError::new(
                    ErrorCode::Busy,
                    "Codex thread is already attached",
                ));
            }
            state.threads.insert(id, Arc::downgrade(&live));
            if !state.limits.is_empty() {
                live.limits(&mapping::rate_limits(&state.limits));
            }
        }
        let app = Arc::downgrade(&app);
        tokio::spawn(async move {
            if let Some(app) = app.upgrade() {
                let _ = app.refresh_limits().await;
            }
        });
        Ok(live)
    }

    pub(crate) fn hydrate(
        &self,
        response: &Value,
        revision: u64,
        options: &BTreeMap<String, String>,
    ) {
        let mut state = self.state.lock().unwrap();
        if state.closed {
            return;
        }
        let thread = &response["thread"];
        state.selected.clone_from(options);
        for (id, value) in [
            ("model", &response["model"]),
            ("effort", &response["reasoningEffort"]),
            ("serviceTier", &response["serviceTier"]),
            ("mode", &response["collaborationMode"]["mode"]),
        ] {
            if let Some(value) = value.as_str().filter(|_| !options.contains_key(id)) {
                state.selected.insert(id.into(), value.into());
            }
        }
        update_access(&mut state.selected, response, "sandbox");
        if state.revision == revision {
            let page = response["initialTurnsPage"]["data"].as_array();
            let turns = page.map_or_else(|| array(&thread["turns"]), Vec::as_slice);
            state.active = turns
                .iter()
                .rev()
                .find(|turn| turn["status"] == "inProgress")
                .and_then(|turn| string(turn, "id"));
            let latest = page
                .and_then(|turns| turns.first())
                .or_else(|| array(&thread["turns"]).last())
                .and_then(|turn| string(turn, "id"));
            if let Some(id) = latest {
                state.latest_turn = Some(id);
            }
            self.emit(SessionEvent::Status(status(&state, &thread["status"])));
        }
        if let Some(title) = string(thread, "name").filter(|title| !title.is_empty()) {
            self.emit(SessionEvent::Title(title));
        }
        self.emit(SessionEvent::Model(state.selected.get("model").cloned()));
        let catalog = self.catalog.read().unwrap();
        self.emit(SessionEvent::Options(catalog.options(&state.selected)));
        self.emit(SessionEvent::Commands(catalog.commands()));
    }

    pub(crate) fn title_context(&self) -> (Option<String>, Option<String>, Vec<String>) {
        let selected = self.state.lock().unwrap().selected.clone();
        let catalog = self.catalog.read().unwrap();
        let (model, effort) = catalog.title_target(&selected);
        (model, effort, catalog.mcp_servers().to_vec())
    }

    async fn read_goal(&self) -> Result<Value> {
        Ok(self
            .app
            .call("thread/goal/get", json!({"threadId":self.id}))
            .await?["goal"]
            .clone())
    }

    async fn pause_goal(&self) -> Result<()> {
        let goal = self.read_goal().await?;
        if goal["status"] == "active" {
            self.app
                .call(
                    "thread/goal/set",
                    json!({"threadId":self.id,"status":"paused","origin":"user"}),
                )
                .await?;
        }
        Ok(())
    }

    pub(crate) async fn activate_goal(
        &self,
        objective: &str,
        resume: bool,
        extra: Value,
        mode: Option<&str>,
    ) -> Result<Value> {
        {
            let state = self.state.lock().unwrap();
            check_open(&state)?;
            if state.active.is_some() || !state.pending.is_empty() {
                return Err(bad_request(
                    "Finish the current turn before starting a goal",
                ));
            }
        }
        let current = self.read_goal().await?;
        if resume {
            if current.is_null() || current["status"] == "complete" {
                return Err(bad_request("No resumable goal is set"));
            }
            if current["status"] == "active" {
                return Err(bad_request("Goal is already active"));
            }
        } else {
            if objective.trim().is_empty() {
                return Err(bad_request("Enter a goal objective"));
            }
            if !current.is_null() {
                return Err(bad_request(
                    "A goal already exists. Use /goal clear before replacing it.",
                ));
            }
        }
        let mut params = json!({"threadId":self.id,"status":"paused","origin":"user"});
        if !resume {
            params["objective"] = json!(objective);
        }
        self.app.call("thread/goal/set", params).await?;
        let objective = if resume {
            current["objective"].as_str().unwrap_or("")
        } else {
            objective
        };
        let text=format!("This thread's native goal is already set. Do not create another goal. Work on the existing goal: {objective}");
        let blocks = vec![ContentBlock::Text { text }];
        let input = crate::mapping::input(blocks.clone())?;
        // Leave the goal paused if turn/start fails; do not retry automatically.
        self.start_turn(blocks, input, extra, mode).await?;
        let state = self.read_goal().await?;
        if state["status"] == "complete" || state["status"] == "blocked" {
            return Ok(state);
        }
        Ok(self
            .app
            .call(
                "thread/goal/set",
                json!({"threadId":self.id,"status":"active","origin":"user"}),
            )
            .await?["goal"]
            .clone())
    }

    pub(crate) async fn start_turn(
        &self,
        content: Vec<ContentBlock>,
        input: Value,
        extra: Value,
        mode: Option<&str>,
    ) -> Result<()> {
        let (collaboration, mut local_user) = {
            let mut state = self.state.lock().unwrap();
            check_open(&state)?;
            let collaboration = mode
                .map(|mode| {
                    self.catalog
                        .read()
                        .unwrap()
                        .collaboration(mode, &state.selected)
                })
                .transpose()?;
            let user = self.emit_local_user(&mut state, content, None)?;
            (collaboration, user)
        };
        let mut params = extra;
        params["threadId"] = json!(self.id);
        params["input"] = input;
        if let Some(collaboration) = collaboration {
            params["collaborationMode"] = collaboration;
        }
        let live = self.app.live(&self.id).map(|live| Arc::downgrade(&live));
        let local_user_id = local_user.id.clone();
        self.app.peer.begin_user_work();
        let response = self
            .app
            .call_ordered("turn/start", params, move |reply| {
                if let (Ok(reply), Some(live)) = (reply, live.and_then(|live| live.upgrade())) {
                    let turn = &reply["turn"];
                    let mut state = live.state.lock().unwrap();
                    if let Some(id) = string(turn, "id") {
                        if !state.closed && state.pending_users.contains(&local_user.id) {
                            local_user.turn_id = Some(id.clone());
                            live.emit(SessionEvent::Item(local_user));
                        }
                        if !state.closed
                            && state.active.is_none()
                            && state.last_completed.as_deref() != Some(&id)
                        {
                            state.latest_turn = Some(id.clone());
                            if turn["status"] == "inProgress" {
                                state.active = Some(id);
                                live.emit(SessionEvent::Status(status(&state, &Value::Null)));
                            }
                        }
                    }
                }
            })
            .await;
        let response = match response {
            Ok(response) => response,
            Err(error) => {
                self.state
                    .lock()
                    .unwrap()
                    .pending_users
                    .retain(|id| *id != local_user_id);
                return Err(error);
            }
        };
        string(&response["turn"], "id")
            .ok_or_else(|| unavailable("Codex returned a turn without an id"))?;
        Ok(())
    }

    /// Runs one of Codex's own slash commands on the thread through its app-server method.
    pub(crate) async fn run_command(&self, command: crate::commands::Command) -> Result<()> {
        self.app.peer.begin_user_work();
        let (method, params) = command.request(&self.id);
        let live = self.app.live(&self.id).map(|live| Arc::downgrade(&live));
        self.app
            .call_ordered(method, params, move |reply| {
                if let (Ok(reply), Some(live)) = (reply, live.and_then(|live| live.upgrade())) {
                    live.started(&reply["turn"]);
                }
            })
            .await
            .map(|_| ())
    }

    /// A turn Codex returned for a request Verre made, before its notifications arrive.
    fn started(&self, turn: &Value) {
        let mut state = self.state.lock().unwrap();
        if let Some(id) = string(turn, "id") {
            if !state.closed
                && state.active.is_none()
                && state.last_completed.as_deref() != Some(&id)
            {
                state.latest_turn = Some(id.clone());
                if !matches!(
                    turn["status"].as_str(),
                    Some("completed" | "failed" | "interrupted")
                ) {
                    state.turn_usage_baseline = state.usage.total.clone();
                    state.turn_usage = None;
                    state.active = Some(id);
                    self.emit(SessionEvent::Status(status(&state, &Value::Null)));
                }
            }
        }
    }

    fn emit_local_user(
        &self,
        state: &mut State,
        content: Vec<ContentBlock>,
        turn: Option<&str>,
    ) -> Result<ItemDraft> {
        let mut nonce = [0; 16];
        getrandom::fill(&mut nonce)
            .map_err(|error| AgentError::new(ErrorCode::Internal, error.to_string()))?;
        let id = format!("local-user:{:032x}", u128::from_le_bytes(nonce));
        let user = draft(&id, turn, ItemKind::UserMessage { content });
        state.pending_users.push_back(id);
        self.emit(SessionEvent::Item(user.clone()));
        Ok(user)
    }

    fn emit(&self, event: SessionEvent) {
        let _ = self.sink.send(event);
    }

    pub(crate) fn limits(&self, limits: &[RateLimit]) {
        let mut state = self.state.lock().unwrap();
        if !state.closed && state.usage.rate_limits != limits {
            state.usage.rate_limits = limits.to_vec();
            self.emit(SessionEvent::Usage(state.usage.clone()));
        }
    }

    pub(crate) fn reset_history(&self) {
        let mut state = self.state.lock().unwrap();
        state.last_completed = None;
        state.usage.last_turn = None;
        state.usage.total = None;
        state.turn_usage_baseline = None;
        state.turn_usage = None;
        state.items.clear();
        state.reasoning.clear();
        state.pending_users.clear();
        state.user_aliases.clear();
    }

    pub(crate) fn close(&self, error: Option<String>) {
        let mut state = self.state.lock().unwrap();
        if !state.closed {
            state.closed = true;
            state.active = None;
            for (_, pending) in state.pending.drain() {
                self.emit(SessionEvent::Item(
                    pending.resolved(RequestResolution::Cancelled),
                ));
            }
            state.items.clear();
            state.reasoning.clear();
            self.emit(SessionEvent::Closed { error });
        }
    }

    pub(crate) fn request(&self, id: Id, method: &str, params: &Value, from_child: bool) -> bool {
        let Some(mut pending) = Pending::new(id, method, params) else {
            return false;
        };
        if from_child {
            if let ItemKind::Request(request) = &mut pending.item.kind {
                request.title = format!("Sub-agent · {}", request.title);
            }
        }
        let mut state = self.state.lock().unwrap();
        if state.closed || self.sink.is_closed() {
            return false;
        }
        if method == "item/commandExecution/requestApproval" && params["command"].is_null() {
            if let ItemKind::Request(request) = &mut pending.item.kind {
                let item = request
                    .call_id
                    .as_deref()
                    .and_then(|id| state.items.get(id));
                if let Some(ItemDraft {
                    kind: ItemKind::ToolCall(tool),
                    ..
                }) = item
                {
                    if let Some(ToolContent::Terminal {
                        command: Some(command),
                        ..
                    }) = tool.content.first()
                    {
                        request.detail = Some(match request.detail.take() {
                            Some(reason) => format!("{reason}\n\n{command}"),
                            None => command.clone(),
                        });
                    }
                }
            }
        }
        self.emit(SessionEvent::Item(pending.item.clone()));
        state.pending.insert(interaction::key(&pending.id), pending);
        self.emit(SessionEvent::Status(ThreadStatus::AwaitingInput));
        true
    }

    pub(crate) fn notification(&self, method: &str, params: &Value) {
        let mut state = self.state.lock().unwrap();
        if state.closed {
            return;
        }
        let turn = params["turnId"].as_str();
        match method {
            "turn/started" => {
                state.revision += 1;
                // A review reports its reviewer's turn on the thread too; the turn that ends
                // is the one Codex returned when the review started.
                if state.active.is_none() {
                    let active = string(&params["turn"], "id");
                    if let Some(id) = &active {
                        state.latest_turn = Some(id.clone());
                        state.turn_usage_baseline = state.usage.total.clone();
                        state.turn_usage = None;
                    }
                    state.active = active;
                }
                self.emit(SessionEvent::Status(status(&state, &Value::Null)));
            }
            "turn/completed" => {
                let turn = &params["turn"];
                let id = turn["id"].as_str();
                if id.is_none() || id == state.last_completed.as_deref() {
                    return;
                }
                let confirmed = state.active.as_deref() == id;
                state.last_completed = id.map(str::to_owned);
                if state.active.is_none() || confirmed {
                    state.latest_turn = id.map(str::to_owned);
                }
                state.compactions.retain(|item_id, owner| {
                    if owner.as_deref() != id {
                        return true;
                    }
                    self.emit(SessionEvent::compaction_progress(item_id.as_str(), false));
                    let outcome = match turn["status"].as_str() {
                        Some("failed") => CompactionOutcome::Failed,
                        Some("interrupted") => CompactionOutcome::Cancelled,
                        _ => return false,
                    };
                    self.emit(SessionEvent::Item(draft(
                        item_id,
                        id,
                        ItemKind::Compaction {
                            outcome,
                            error: string(&turn["error"], "message"),
                            detail: None,
                        },
                    )));
                    false
                });
                if confirmed && state.manual_compaction {
                    state.manual_compaction = false;
                    self.emit(SessionEvent::compaction_progress(MANUAL_COMPACTION, false));
                }
                let usage = if confirmed {
                    state.turn_usage_baseline = None;
                    state.turn_usage.take()
                } else {
                    None
                };
                if let Some(end) = mapping::turn_end(turn, usage) {
                    let end_item_id = end.id.clone();
                    self.emit(SessionEvent::Item(end));
                    if confirmed {
                        self.emit(SessionEvent::TurnConfirmed { end_item_id });
                    }
                }
                state.revision += 1;
                if state.active.as_deref() == id {
                    state.active = None;
                }
                state.items.retain(|_, item| item.turn_id.as_deref() != id);
                let State {
                    items, reasoning, ..
                } = &mut *state;
                reasoning.retain(|id, _| items.contains_key(id));
                if !state.pending.is_empty() || state.active.is_some() {
                    self.emit(SessionEvent::Status(status(&state, &Value::Null)));
                } else {
                    self.emit(SessionEvent::Status(if turn["status"] == "failed" {
                        ThreadStatus::Error
                    } else {
                        ThreadStatus::Idle
                    }));
                }
            }
            "thread/status/changed" => {
                self.emit(SessionEvent::Status(status(&state, &params["status"])))
            }
            "thread/settings/updated" => {
                let settings = &params["threadSettings"];
                state.settings_revision += 1;
                let previous = state.selected.get("model").cloned();
                for (id, value) in [
                    ("model", &settings["model"]),
                    ("effort", &settings["effort"]),
                    ("serviceTier", &settings["serviceTier"]),
                    ("mode", &settings["collaborationMode"]["mode"]),
                ] {
                    if let Some(value) = value.as_str() {
                        state.selected.insert(id.into(), value.into());
                    } else if id != "model" && id != "mode" && settings.get(id).is_some() {
                        state.selected.remove(id);
                    }
                }
                update_access(&mut state.selected, settings, "sandboxPolicy");
                let model = state.selected.get("model").cloned();
                if previous != model {
                    state.clear_context_usage();
                }
                self.emit(SessionEvent::Model(model));
                self.emit(SessionEvent::Options(
                    self.catalog.read().unwrap().options(&state.selected),
                ));
            }
            "thread/name/updated" => {
                if let Some(name) = string(params, "threadName") {
                    self.emit(SessionEvent::Title(name));
                }
            }
            "thread/tokenUsage/updated" => {
                let usage = &params["tokenUsage"];
                let window = usage["modelContextWindow"].as_u64();
                state.usage.last_turn = mapping::tokens(&usage["last"], window).map(|mut last| {
                    last.context_used = usage["last"]["totalTokens"].as_u64();
                    last
                });
                state.usage.total = mapping::tokens(&usage["total"], window);
                if turn.is_some() && state.active.as_deref() == turn {
                    if let (Some(total), Some(last)) =
                        (state.usage.total.clone(), state.usage.last_turn.clone())
                    {
                        let baseline = state
                            .turn_usage_baseline
                            .get_or_insert_with(|| mapping::usage_since(&total, &last));
                        state.turn_usage = Some(mapping::usage_since(&total, baseline));
                    }
                }
                self.emit(SessionEvent::Usage(state.usage.clone()));
            }
            "item/started" | "item/completed" => {
                self.item_update(&mut state, &params["item"], turn, method == "item/started")
            }
            "item/agentMessage/delta" => self.message_delta(&mut state, params, turn),
            "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
                self.reasoning_delta(
                    &mut state,
                    params,
                    turn,
                    method == "item/reasoning/textDelta",
                );
            }
            "item/commandExecution/outputDelta"
            | "item/fileChange/outputDelta"
            | "item/mcpToolCall/progress" => self.tool_delta(&mut state, params),
            "item/fileChange/patchUpdated" => {
                if let Some(item) = state
                    .items
                    .get_mut(params["itemId"].as_str().unwrap_or_default())
                {
                    if let ItemKind::ToolCall(tool) = &mut item.kind {
                        tool.locations = mapping::locations(&params["changes"]);
                        tool.content = mapping::diffs(&params["changes"]);
                        self.emit(SessionEvent::Item(item.clone()));
                    }
                }
            }
            "item/plan/delta" => {
                let Some(id) = params["itemId"].as_str() else {
                    return;
                };
                let Some(delta) = params["delta"].as_str() else {
                    return;
                };
                let item = state.items.entry(id.into()).or_insert_with(|| {
                    draft(
                        id,
                        turn,
                        ItemKind::Plan {
                            entries: Vec::new(),
                        },
                    )
                });
                if let ItemKind::Plan { entries } = &mut item.kind {
                    if let Some(entry) = entries.first_mut() {
                        entry.content.push_str(delta);
                    } else {
                        *entries = mapping::plan_text(delta);
                    }
                    self.emit(SessionEvent::Item(item.clone()));
                }
            }
            "turn/plan/updated" => {
                if let Some(turn) = turn {
                    self.emit(SessionEvent::Item(draft(
                        &format!("{turn}:plan"),
                        Some(turn),
                        ItemKind::Plan {
                            entries: mapping::plan_steps(&params["plan"]),
                        },
                    )));
                }
            }
            "serverRequest/resolved" => {
                if let Ok(id) = serde_json::from_value::<Id>(params["requestId"].clone()) {
                    let id = interaction::key(&id);
                    if state
                        .pending
                        .get(&id)
                        .is_some_and(|pending| !pending.responding)
                    {
                        let pending = state.pending.remove(&id).unwrap();
                        self.emit(SessionEvent::Item(
                            pending.resolved(RequestResolution::Cancelled),
                        ));
                        self.emit(SessionEvent::Status(status(&state, &Value::Null)));
                    }
                }
            }
            _ => {
                if let Some(kind) = mapping::notification_notice(method, params) {
                    state.counter += 1;
                    self.emit(SessionEvent::Item(draft(
                        &format!("notice:{}", state.counter),
                        turn,
                        kind,
                    )));
                }
            }
        }
    }

    fn item_update(&self, state: &mut State, raw: &Value, turn: Option<&str>, started: bool) {
        if !started {
            if let Some(pending) = Pending::from_async_item(raw, turn) {
                let key = interaction::key(&pending.id);
                if let std::collections::hash_map::Entry::Vacant(entry) = state.pending.entry(key) {
                    state.items.remove(&pending.item.id);
                    self.emit(SessionEvent::Item(pending.item.clone()));
                    entry.insert(pending);
                    self.emit(SessionEvent::Status(ThreadStatus::AwaitingInput));
                }
                return;
            }
        }
        if raw["type"] == "contextCompaction" {
            let Some(id) = raw["id"].as_str() else { return };
            if turn.is_some() && turn == state.last_completed.as_deref() && started {
                return;
            }
            if started {
                state.compactions.insert(id.into(), turn.map(str::to_owned));
                self.emit(SessionEvent::compaction_progress(id, true));
                return;
            }
            state.compactions.remove(id);
            self.emit(SessionEvent::compaction_progress(id, false));
            if state.manual_compaction {
                state.manual_compaction = false;
                self.emit(SessionEvent::compaction_progress(MANUAL_COMPACTION, false));
            }
        }
        let Some(mut item) = mapping::item(raw, turn, started) else {
            if !started && raw["type"] == "agentMessage" {
                if let Some(mut item) = raw["id"].as_str().and_then(|id| state.items.remove(id)) {
                    if let ItemKind::AgentMessage { streaming, .. } = &mut item.kind {
                        *streaming = false;
                        self.emit(SessionEvent::Item(item));
                    }
                }
            }
            return;
        };
        if matches!(item.kind, ItemKind::UserMessage { .. }) {
            let alias = if let Some(existing) = state.user_aliases.get(&item.id).cloned() {
                Some(existing)
            } else if let Some(local) = state.pending_users.pop_front() {
                state.user_aliases.insert(item.id.clone(), local.clone());
                self.emit(SessionEvent::UserMessageAlias {
                    item_id: local.clone(),
                    native_id: item.id.clone(),
                });
                Some(local)
            } else {
                None
            };
            if let Some(alias) = alias {
                item.id = alias;
            }
        }
        if started {
            if state.items.contains_key(&item.id) {
                return;
            }
            if matches!(item.kind, ItemKind::Reasoning { .. }) {
                let mut parts = BTreeMap::new();
                for (key, full_text) in [("summary", false), ("content", true)] {
                    for (index, part) in array(&raw[key]).iter().enumerate() {
                        if let Some(text) = part.as_str() {
                            parts.insert((full_text, index as u64), text.into());
                        }
                    }
                }
                state.reasoning.insert(item.id.clone(), parts);
            }
            state.items.insert(item.id.clone(), item.clone());
        } else {
            if let Some(previous) = state.items.remove(&item.id) {
                reconcile(&mut item, previous);
            }
            state.reasoning.remove(&item.id);
        }
        self.emit(SessionEvent::Item(item));
    }

    fn message_delta(&self, state: &mut State, params: &Value, turn: Option<&str>) {
        let Some(id) = params["itemId"].as_str() else {
            return;
        };
        let Some(delta) = params["delta"].as_str().filter(|delta| !delta.is_empty()) else {
            return;
        };
        if let Some(item) = state.items.get_mut(id) {
            if let ItemKind::AgentMessage { text, .. } = &mut item.kind {
                text.push_str(delta);
                self.emit(SessionEvent::TextDelta {
                    item_id: id.into(),
                    delta: delta.into(),
                });
            }
        } else {
            let item = draft(
                id,
                turn,
                ItemKind::AgentMessage {
                    text: delta.into(),
                    streaming: true,
                },
            );
            state.items.insert(id.into(), item.clone());
            self.emit(SessionEvent::Item(item));
        }
    }

    fn reasoning_delta(
        &self,
        state: &mut State,
        params: &Value,
        turn: Option<&str>,
        full_text: bool,
    ) {
        let Some(id) = params["itemId"].as_str() else {
            return;
        };
        let Some(delta) = params["delta"].as_str() else {
            return;
        };
        let index = params[if full_text {
            "contentIndex"
        } else {
            "summaryIndex"
        }]
        .as_u64()
        .unwrap_or_default();
        let parts = state.reasoning.entry(id.into()).or_default();
        parts.entry((full_text, index)).or_default().push_str(delta);
        let reasoning = parts
            .values()
            .filter(|part| !part.is_empty())
            .map(String::as_str)
            .collect::<Vec<_>>()
            .join("\n\n");
        let item = self.text_item(state, id, turn, true);
        if let ItemKind::Reasoning { text, .. } = &mut item.kind {
            let suffix = reasoning.strip_prefix(text.as_str()).map(str::to_owned);
            *text = reasoning;
            if let Some(delta) = suffix {
                self.emit(SessionEvent::TextDelta {
                    item_id: id.into(),
                    delta,
                });
            } else {
                self.emit(SessionEvent::Item(item.clone()));
            }
        }
    }

    fn text_item<'a>(
        &self,
        state: &'a mut State,
        id: &str,
        turn: Option<&str>,
        reasoning: bool,
    ) -> &'a mut ItemDraft {
        state.items.entry(id.into()).or_insert_with(|| {
            let kind = if reasoning {
                ItemKind::Reasoning {
                    text: String::new(),
                    streaming: true,
                }
            } else {
                ItemKind::AgentMessage {
                    text: String::new(),
                    streaming: true,
                }
            };
            let item = draft(id, turn, kind);
            self.emit(SessionEvent::Item(item.clone()));
            item
        })
    }

    fn tool_delta(&self, state: &mut State, params: &Value) {
        let id = params["itemId"].as_str().unwrap_or_default();
        let Some(delta) = params["delta"]
            .as_str()
            .or_else(|| params["message"].as_str())
        else {
            return;
        };
        let Some(item) = state.items.get_mut(id) else {
            return;
        };
        if let ItemKind::ToolCall(tool) = &mut item.kind {
            if let Some(ToolContent::Terminal { output, .. }) = tool.content.first_mut() {
                output.push_str(delta);
            } else if let Some(ToolContent::Text { text }) = tool.content.last_mut() {
                text.push_str(delta);
            } else {
                tool.content.push(ToolContent::Text { text: delta.into() });
            }
            self.emit(SessionEvent::Item(item.clone()));
        }
    }
}

#[async_trait]
impl Session for Live {
    fn native_id(&self) -> &str {
        &self.id
    }

    fn initial_options(&self) -> Option<verre_agent_api::AgentOptions> {
        let catalog = self.catalog.read().unwrap();
        Some(verre_agent_api::AgentOptions {
            options: catalog.options(&self.state.lock().unwrap().selected),
            commands: catalog.commands(),
        })
    }

    fn current_options(&self) -> Option<Vec<ConfigOption>> {
        Some(
            self.catalog
                .read()
                .unwrap()
                .options(&self.state.lock().unwrap().selected),
        )
    }

    async fn ensure_switchable(&self) -> Result<()> {
        // An active native goal can wake another turn even while the thread looks idle.
        match self.read_goal().await {
            Ok(goal) if goal["status"] == "active" => Err(bad_request(
                "Pause the Codex goal with /goal pause before switching harnesses",
            )),
            _ => Ok(()),
        }
    }

    async fn compact(&self, instructions: &str) -> Result<()> {
        let _operation = self.operations.lock().await;
        if !instructions.is_empty() {
            return Err(bad_request("Codex /compact does not accept instructions"));
        }
        {
            let mut state = self.state.lock().unwrap();
            check_open(&state)?;
            if state.active.is_some()
                || !state.pending.is_empty()
                || state.manual_compaction
                || !state.compactions.is_empty()
            {
                return Err(bad_request(
                    "Wait for the current turn to finish before compacting",
                ));
            }
            state.manual_compaction = true;
            self.emit(SessionEvent::compaction_progress(MANUAL_COMPACTION, true));
        }
        let result = self
            .app
            .call("thread/compact/start", json!({"threadId":self.id}))
            .await
            .map(|_| ());
        if result.is_err() {
            self.state.lock().unwrap().manual_compaction = false;
            self.emit(SessionEvent::compaction_progress(MANUAL_COMPACTION, false));
        }
        result
    }

    async fn codex_command(&self, command: &str, argument: &str) -> Result<Value> {
        let _operation = self.operations.lock().await;
        check_open(&self.state.lock().unwrap())?;
        match command {
            "goal" => {
                let goal = match argument.trim() {
                    "" | "show" | "status" => self.read_goal().await?,
                    "pause" => {
                        self.pause_goal().await?;
                        self.read_goal().await?
                    }
                    "clear" => {
                        self.pause_goal().await?;
                        self.app
                            .call(
                                "thread/goal/clear",
                                json!({"threadId":self.id,"origin":"user"}),
                            )
                            .await?;
                        Value::Null
                    }
                    "resume" => self.activate_goal("", true, json!({}), None).await?,
                    objective => {
                        self.activate_goal(
                            objective.strip_prefix("set ").unwrap_or(objective),
                            false,
                            json!({}),
                            None,
                        )
                        .await?
                    }
                };
                Ok(json!({"goal":goal}))
            }
            "feedback" => {
                let result=self.app.call("feedback/upload",json!({"classification":"bug","threadId":self.id,"includeLogs":true,"reason":argument})).await?;
                Ok(json!({"feedbackId":result["threadId"]}))
            }
            _ => Err(bad_request("Unknown Codex native command")),
        }
    }

    async fn send(&self, content: Vec<ContentBlock>) -> Result<()> {
        let content = mapping::without_file_hints(content);
        let input = self.catalog.read().unwrap().input(content.clone())?;
        let _operation = self.operations.lock().await;
        let active = {
            let state = self.state.lock().unwrap();
            check_open(&state)?;
            state.active.clone()
        };
        if let Some(command) = crate::commands::parse(&content) {
            if active.is_some() {
                return Err(AgentError::new(
                    ErrorCode::Busy,
                    format!(
                        "Wait for the current turn to finish before /{}",
                        command.name()
                    ),
                ));
            }
            return self.run_command(command).await;
        }
        if let Some(turn) = active {
            let local_user_id = {
                let mut state = self.state.lock().unwrap();
                check_open(&state)?;
                self.emit_local_user(&mut state, content, Some(&turn))?.id
            };
            if let Err(error) = self
                .app
                .call(
                    "turn/steer",
                    json!({
                        "threadId": self.id, "expectedTurnId": turn, "input": input,
                    }),
                )
                .await
            {
                self.state
                    .lock()
                    .unwrap()
                    .pending_users
                    .retain(|id| *id != local_user_id);
                return Err(error);
            }
            Ok(())
        } else {
            self.start_turn(content, input, json!({}), None).await
        }
    }

    async fn interrupt(&self) -> Result<()> {
        let _operation = self.operations.lock().await;
        let active = {
            let state = self.state.lock().unwrap();
            check_open(&state)?;
            state.active.clone()
        };
        // Stop should also stop native goal wake-ups. Older Codex versions may not implement goals.
        let _ = self.pause_goal().await;
        if let Some(turn) = active {
            self.app
                .call(
                    "turn/interrupt",
                    json!({"threadId": self.id, "turnId": turn}),
                )
                .await?;
        }
        Ok(())
    }

    async fn set_option(&self, option_id: &str, value: &str) -> Result<Vec<ConfigOption>> {
        let _operation = self.operations.lock().await;
        let (mut selected, revision) = {
            let state = self.state.lock().unwrap();
            check_open(&state)?;
            (state.selected.clone(), state.settings_revision)
        };
        if self
            .catalog
            .read()
            .unwrap()
            .validate(option_id, value, &selected)
            .is_err()
        {
            if let Ok(fresh) = Catalog::load(&self.app, self.cwd.as_deref()).await {
                *self.catalog.write().unwrap() = fresh;
            }
            self.catalog
                .read()
                .unwrap()
                .validate(option_id, value, &selected)?;
        }
        let mut params = json!({"threadId": self.id});
        match option_id {
            "mode" => {
                params["collaborationMode"] = self
                    .catalog
                    .read()
                    .unwrap()
                    .collaboration(value, &selected)?
            }
            "approvalPolicy" => params[option_id] = approval_value(value),
            "sandbox" => {
                selected.remove("permissions");
                params["sandboxPolicy"] = match value {
                    "read-only" => json!({"type": "readOnly", "networkAccess": false}),
                    "workspace-write" => json!({
                        "type": "workspaceWrite", "networkAccess": false, "writableRoots": [],
                        "excludeTmpdirEnvVar": false, "excludeSlashTmp": false,
                    }),
                    "danger-full-access" => json!({"type": "dangerFullAccess"}),
                    _ => return Err(bad_request("Unsupported Codex sandbox")),
                };
            }
            "permissions" => {
                selected.remove("sandbox");
                params[option_id] = json!(value);
            }
            _ => params[option_id] = json!(value),
        }
        self.app.call("thread/settings/update", params).await?;
        selected.insert(option_id.into(), value.into());
        if option_id == "model" {
            let options = self.catalog.read().unwrap().options(&selected);
            for dependent in ["effort", "serviceTier"] {
                let supported = options.iter().any(|option| {
                    option.id == dependent
                        && option
                            .choices
                            .iter()
                            .any(|choice| choice.value == option.current_value)
                });
                if !supported {
                    selected.remove(dependent);
                }
            }
        }
        let mut state = self.state.lock().unwrap();
        check_open(&state)?;
        if state.settings_revision != revision {
            return Ok(self.catalog.read().unwrap().options(&state.selected));
        }
        let options = self.catalog.read().unwrap().options(&selected);
        if option_id == "model" && state.selected.get("model") != selected.get("model") {
            state.clear_context_usage();
            self.emit(SessionEvent::Model(Some(value.into())));
        }
        state.selected = selected;
        self.emit(SessionEvent::Options(options.clone()));
        Ok(options)
    }

    async fn respond(&self, request_id: &str, resolution: RequestResolution) -> Result<()> {
        let _response = self.responses.lock().await;
        let async_answer = {
            let state = self.state.lock().unwrap();
            check_open(&state)?;
            let pending = state.pending.get(request_id).ok_or_else(|| {
                AgentError::new(ErrorCode::NotFound, "Codex request is no longer pending")
            })?;
            pending.async_answer(&resolution).transpose()?
        };
        if let Some(answer) = async_answer {
            if let Some(text) = answer {
                self.send(vec![ContentBlock::Text { text }]).await?;
            }
            let mut state = self.state.lock().unwrap();
            if let Some(pending) = state.pending.remove(request_id) {
                self.emit(SessionEvent::Item(pending.resolved(resolution)));
                self.emit(SessionEvent::Status(status(&state, &Value::Null)));
            }
            return Ok(());
        }
        let (id, payload) = {
            let mut state = self.state.lock().unwrap();
            check_open(&state)?;
            let pending = state.pending.get_mut(request_id).ok_or_else(|| {
                AgentError::new(ErrorCode::NotFound, "Codex request is no longer pending")
            })?;
            let payload = pending.payload(&resolution)?;
            pending.responding = true;
            (pending.id.clone(), payload)
        };
        let reply = self.app.peer.respond(id, Ok(payload)).await;
        let mut state = self.state.lock().unwrap();
        if let Err(error) = reply {
            if let Some(pending) = state.pending.get_mut(request_id) {
                pending.responding = false;
            }
            return Err(transport_error(error));
        }
        if let Some(pending) = state.pending.remove(request_id) {
            self.emit(SessionEvent::Item(pending.resolved(resolution)));
            self.emit(SessionEvent::Status(status(&state, &Value::Null)));
        }
        Ok(())
    }

    async fn side_question(&self, question: &str) -> Result<String> {
        let (mut expected_turn_id, mut in_progress) = {
            let state = self.state.lock().unwrap();
            check_open(&state)?;
            match &state.active {
                Some(id) => (Some(id.clone()), true),
                None => (state.latest_turn.clone(), false),
            }
        };
        if expected_turn_id.is_none() {
            let response = self
                .app
                .call(
                    "thread/turns/list",
                    json!({
                        "threadId": self.id,
                        "itemsView": "notLoaded",
                        "sortDirection": "desc",
                        "limit": 1,
                    }),
                )
                .await?;
            let found = array(&response["data"])
                .first()
                .and_then(|turn| string(turn, "id"));
            let mut state = self.state.lock().unwrap();
            check_open(&state)?;
            if state.latest_turn.is_none() {
                state.latest_turn.clone_from(&found);
            }
            match &state.active {
                Some(id) => {
                    expected_turn_id = Some(id.clone());
                    in_progress = true;
                }
                None => {
                    expected_turn_id = state.latest_turn.clone().or(found);
                    in_progress = false;
                }
            }
        }
        let expected_turn_id = expected_turn_id
            .ok_or_else(|| bad_request("Start the conversation before asking a side question"))?;
        let mut params = json!({
            "threadId": self.id,
            "expectedTurnId": expected_turn_id,
            "prompt": question,
        });
        if in_progress {
            params["allowInProgressTurn"] = json!(true);
        }
        let reply = self
            .app
            .call_with_timeout("thread/sample", params, crate::SIDE_QUESTION_TIMEOUT)
            .await
            .map_err(|error| {
                if error.code == ErrorCode::NotResumable {
                    bad_request(
                        "This Codex version does not support side questions; update Codex and try again",
                    )
                } else {
                    error
                }
            })?;
        string(&reply, "text")
            .filter(|text| !text.trim().is_empty())
            .ok_or_else(|| {
                AgentError::new(
                    ErrorCode::Internal,
                    "Codex gave no text answer to the side question",
                )
            })
    }

    async fn detach(&self) {
        let _response = self.responses.lock().await;
        let _operation = self.operations.lock().await;
        if self.state.lock().unwrap().closed {
            return;
        }
        let _ = self.pause_goal().await;
        let _ = self
            .app
            .call("thread/unsubscribe", json!({"threadId": self.id}))
            .await;
        let mut app = self.app.state.lock().unwrap();
        app.threads.remove(&self.id);
        app.child_parents.retain(|_, parent| parent != &self.id);
        self.close(None);
    }

    fn wire_log(&self) -> Arc<WireLog> {
        self.log.clone()
    }

    fn background_processes(&self) -> usize {
        self.app.peer.background_processes()
    }
}

fn update_access(selected: &mut BTreeMap<String, String>, response: &Value, sandbox_key: &str) {
    if let Some(policy) = crate::catalog::choice_id(&response["approvalPolicy"]) {
        selected.insert("approvalPolicy".into(), policy);
    }
    if let Some(profile) = response.get("activePermissionProfile") {
        if let Some(id) = profile["id"].as_str() {
            selected.insert("permissions".into(), id.into());
        } else if profile.is_null() {
            selected.remove("permissions");
        }
    }
    if selected.contains_key("permissions") {
        selected.remove("sandbox");
    } else if let Some(sandbox) = response.get(sandbox_key) {
        let mode = match sandbox["type"].as_str() {
            Some("readOnly") => "read-only",
            Some("workspaceWrite") => "workspace-write",
            Some("dangerFullAccess") => "danger-full-access",
            _ => {
                selected.remove("sandbox");
                return;
            }
        };
        selected.insert("sandbox".into(), mode.into());
    }
}

fn status(state: &State, native: &Value) -> ThreadStatus {
    if !state.pending.is_empty() || !array(&native["activeFlags"]).is_empty() {
        ThreadStatus::AwaitingInput
    } else if native["type"] == "systemError" {
        ThreadStatus::Error
    } else if state.active.is_some() || native["type"] == "active" {
        ThreadStatus::Running
    } else {
        ThreadStatus::Idle
    }
}

fn check_open(state: &State) -> Result<()> {
    if state.closed {
        Err(unavailable("Codex session is closed"))
    } else {
        Ok(())
    }
}

fn draft(id: &str, turn: Option<&str>, kind: ItemKind) -> ItemDraft {
    ItemDraft {
        id: id.into(),
        ts: None,
        turn_id: turn.map(str::to_owned),
        kind,
    }
}

fn reconcile(item: &mut ItemDraft, previous: ItemDraft) {
    item.ts = item.ts.or(previous.ts);
    item.turn_id = item.turn_id.take().or(previous.turn_id);
    match (&mut item.kind, previous.kind) {
        (ItemKind::AgentMessage { text, .. }, ItemKind::AgentMessage { text: previous, .. })
        | (ItemKind::Reasoning { text, .. }, ItemKind::Reasoning { text: previous, .. })
            if text.is_empty() =>
        {
            *text = previous;
        }
        (ItemKind::Plan { entries }, ItemKind::Plan { entries: previous })
            if entries.is_empty() =>
        {
            *entries = previous;
        }
        (ItemKind::ToolCall(tool), ItemKind::ToolCall(previous)) => {
            if let (
                Some(ToolContent::Terminal { output, .. }),
                Some(ToolContent::Terminal {
                    output: previous, ..
                }),
            ) = (tool.content.first_mut(), previous.content.first())
            {
                if output.is_empty() {
                    output.clone_from(previous);
                }
            } else {
                if tool.content.is_empty() {
                    tool.content = previous.content;
                }
                if tool.locations.is_empty() {
                    tool.locations = previous.locations;
                }
            }
        }
        _ => {}
    }
}

pub(crate) fn parse_new_goal(content: &[ContentBlock]) -> Result<Option<String>> {
    let Some(ContentBlock::Text { text }) = content.first() else {
        return Ok(None);
    };
    let Some(rest) = text.trim().strip_prefix("/goal") else {
        return Ok(None);
    };
    if !rest.is_empty() && !rest.starts_with(char::is_whitespace) {
        return Ok(None);
    }
    let objective = rest.trim();
    if content.len() != 1
        || objective.is_empty()
        || matches!(objective, "show" | "status" | "pause" | "clear" | "resume")
    {
        return Err(bad_request(
            "For a new conversation use /goal <objective> without attachments",
        ));
    }
    Ok(Some(
        objective
            .strip_prefix("set ")
            .unwrap_or(objective)
            .to_owned(),
    ))
}
