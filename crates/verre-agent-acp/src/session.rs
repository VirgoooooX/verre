use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};

use serde_json::{json, Value};
use tokio::sync::Mutex as AsyncMutex;
use verre_agent_api::{
    async_trait,
    jsonrpc::{Error, Id, RemoteError},
    process::SpawnSpec,
    AgentError, AgentOptions, EventSink, ItemDraft, Result, Session, SessionEvent, Transcript,
    WireLog,
};
use verre_proto::{
    rpc::ErrorCode, CompactionOutcome, ConfigCategory, ConfigOption, ContentBlock,
    InteractionRequest, ItemKind, NoticeLevel, PermissionOptionKind, PlanEntry, PlanStatus,
    RequestBody, RequestResolution, SlashCommand, StopReason, ThreadStatus, ThreadUsage,
    TokenUsage, ToolStatus, TurnRun,
};

use crate::{
    interaction::{cancelled, Interaction},
    mapping::{self, array, string},
    wire::{agent_error, Connection, Reply},
    ForkPointProtocol,
};

static NEXT_LIVE_INSTANCE: AtomicU64 = AtomicU64::new(1);
const AUTONOMOUS_REPLY_CLOSED_DELAY: Duration = Duration::from_millis(2500);
const AUTONOMOUS_MESSAGE_QUIET_DELAY: Duration = Duration::from_secs(15);
const AUTONOMOUS_TOOL_QUIET_DELAY: Duration = Duration::from_secs(60);

#[derive(Clone, Copy)]
struct SettleTimings {
    reply_closed: Duration,
    message_quiet: Duration,
    tool_quiet: Duration,
}

impl Default for SettleTimings {
    fn default() -> Self {
        Self {
            reply_closed: AUTONOMOUS_REPLY_CLOSED_DELAY,
            message_quiet: AUTONOMOUS_MESSAGE_QUIET_DELAY,
            tool_quiet: AUTONOMOUS_TOOL_QUIET_DELAY,
        }
    }
}

pub(crate) struct AcpSession {
    pub connection: Arc<Connection>,
    pub id: String,
    pub cwd: PathBuf,
    image: bool,
    steering: bool,
    kiro_steering: bool,
    pub can_close: bool,
    /// The agent's own quota command, read again after each turn.
    quota: Option<(Arc<crate::quota::QuotaReader>, SpawnSpec)>,
    context_stores: Option<[verre_store_antigravity::Store; 2]>,
    outbound: AsyncMutex<()>,
    responses: AsyncMutex<()>,
    state: Mutex<State>,
    initial_options: OnceLock<AgentOptions>,
    log: Arc<WireLog>,
}

#[derive(Default)]
struct State {
    sink: Option<EventSink>,
    replay: Option<Replay>,
    closed: bool,
    detaching: bool,
    awaiting_first_prompt: bool,
    instance: u64,
    counter: u64,
    replay_turn: u64,
    config: mapping::Config,
    antigravity: bool,
    turbo: bool,
    fork_point: Option<ForkPointProtocol>,
    permission_preset: Option<ConfigOption>,
    commands: Vec<SlashCommand>,
    title: Option<String>,
    open: Option<Message>,
    ended_messages: HashMap<String, ItemDraft>,
    tools: HashMap<String, ItemDraft>,
    compactions: HashMap<String, Compaction>,
    interactions: HashMap<String, PendingInteraction>,
    turn: Option<Turn>,
    timings: SettleTimings,
    usage: ThreadUsage,
    stored_context: Option<StoredContext>,
}

#[derive(Default)]
struct StoredContext {
    model: Option<String>,
    last_generation: Option<i64>,
    after_generation: Option<i64>,
    request: u64,
}

struct Turn {
    id: String,
    since: Instant,
    // Prompt IDs and whether auth recovery may still retry each one.
    pending: HashMap<String, bool>,
    autonomous: bool,
    reply_closed: bool,
    settle_gen: u64,
    active_tools: HashSet<String>,
    user: Option<Vec<ContentBlock>>,
    user_item_id: Option<String>,
    fork_point: Option<String>,
    steering: Steering,
    compaction_command: Option<CompactionCommand>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CompactionCommand {
    AwaitingAdvertisement,
    Running,
}

#[derive(Default)]
struct Compaction {
    outcome: Option<CompactionOutcome>,
    error: Option<String>,
    summary: Vec<ContentBlock>,
}

#[derive(Default)]
struct Steering {
    queued: HashMap<String, Vec<ContentBlock>>,
    early: Option<HashMap<String, bool>>,
}

#[derive(Default)]
struct Replay {
    transcript: Transcript,
    index: HashMap<String, usize>,
    current_user_id: Option<String>,
    fork_points: HashMap<String, String>,
}

struct PendingInteraction {
    wire_id: Id,
    protocol: Interaction,
    draft: ItemDraft,
}

struct Message {
    role: Role,
    native_id: Option<String>,
    draft: ItemDraft,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Role {
    User,
    Agent,
    Thought,
}

impl Role {
    fn message_id(self, native_id: &str) -> String {
        let role = match self {
            Self::User => "user",
            Self::Agent => "agent",
            Self::Thought => "thought",
        };
        format!("message:{role}:{native_id}")
    }
}

impl AcpSession {
    pub fn new(
        connection: Arc<Connection>,
        id: String,
        cwd: PathBuf,
        capabilities: &crate::Capabilities,
        sink: Option<EventSink>,
        capture_replay: bool,
    ) -> Arc<Self> {
        let log = if capture_replay {
            Arc::new(WireLog::default())
        } else {
            connection.log().session(&id)
        };
        let antigravity = connection.agent_id == "antigravity";
        Arc::new(Self {
            connection,
            id,
            cwd,
            image: capabilities.image,
            steering: capabilities.steering,
            kiro_steering: capabilities.kiro_steering,
            can_close: capabilities.close,
            quota: capabilities.quota.clone(),
            context_stores: capabilities.context_stores.clone(),
            outbound: AsyncMutex::new(()),
            responses: AsyncMutex::new(()),
            initial_options: OnceLock::new(),
            log,
            state: Mutex::new(State {
                sink,
                replay: capture_replay.then(Replay::default),
                antigravity,
                stored_context: capabilities
                    .context_stores
                    .as_ref()
                    .map(|_| StoredContext::default()),
                fork_point: capabilities.fork_point,
                instance: if capture_replay {
                    0
                } else {
                    NEXT_LIVE_INSTANCE.fetch_add(1, Ordering::Relaxed)
                },
                ..State::default()
            }),
        })
    }

    pub fn initialize(&self, value: &Value) {
        let mut state = self.state.lock().unwrap();
        if state.config.update(value) {
            state.sync_turbo();
            state.emit_options();
        }
        if value["availableCommands"].is_array() {
            state.set_commands(&value["availableCommands"]);
        }
    }

    pub fn options(&self) -> AgentOptions {
        let state = self.state.lock().unwrap();
        AgentOptions {
            options: state.options(),
            commands: state.commands.clone(),
        }
    }

    pub fn set_permission_preset(&self, permission_preset: Option<ConfigOption>) {
        self.state.lock().unwrap().permission_preset = permission_preset;
    }

    pub fn set_awaiting_first_prompt(&self, awaiting: bool) {
        self.state.lock().unwrap().awaiting_first_prompt = awaiting;
    }

    pub fn capture_initial_options(&self) {
        self.initial_options.get_or_init(|| {
            let mut options = self.options();
            if let Some(preset) = options
                .options
                .iter_mut()
                .find(|option| option.id == crate::KIRO_PERMISSIONS)
            {
                preset.current_value = crate::KIRO_DEFAULT_PERMISSIONS.into();
            }
            options
        });
    }

    /// Reports what the session offered at its start, for a caller that will not get the session.
    pub fn report_initial_options(&self) {
        if let Some(initial) = self.initial_options.get() {
            self.state
                .lock()
                .unwrap()
                .emit(SessionEvent::Options(initial.options.clone()));
        }
    }

    async fn submit_prompt(
        self: &Arc<Self>,
        params: Value,
        prompt_id: String,
        retry: bool,
    ) -> Result<()> {
        let session = Arc::downgrade(self);
        let retry_params = retry.then(|| params.clone());
        self.connection.begin_user_work();
        self.connection
            .submit("session/prompt", params, move |reply| {
                let Some(session) = session.upgrade() else {
                    return;
                };
                if let (Some(params), Err(Error::Remote(error))) = (retry_params, &reply) {
                    if error.code == -32000 {
                        session.connection.observe_auth("session/prompt", &reply);
                        tokio::spawn(async move {
                            if session.awaits_prompt(&prompt_id)
                                && matches!(session.connection.recover_auth(None).await, Ok(true))
                            {
                                let _outbound = session.outbound.lock().await;
                                if session.awaits_prompt(&prompt_id)
                                    && session
                                        .submit_prompt_once(params, prompt_id.clone())
                                        .await
                                        .is_ok()
                                {
                                    return;
                                }
                            }
                            session.complete_prompt(&prompt_id, reply);
                        });
                        return;
                    }
                }
                session.complete_prompt(&prompt_id, reply);
            })
            .await
    }

    async fn submit_prompt_once(self: &Arc<Self>, params: Value, prompt_id: String) -> Result<()> {
        let session = Arc::downgrade(self);
        self.connection
            .submit("session/prompt", params, move |reply| {
                if let Some(session) = session.upgrade() {
                    session.complete_prompt(&prompt_id, reply);
                }
            })
            .await
    }

    pub fn activate(self: &Arc<Self>, value: &Value, sink: EventSink) {
        self.initialize(value);
        let mut state = self.state.lock().unwrap();
        state.end_message();
        state.ended_messages.clear();
        if state.closed {
            return;
        }
        state.sink = Some(sink);
        state.emit_options();
        if let Some(title) = &state.title {
            state.emit(SessionEvent::Title(title.clone()));
        }
        state.emit(SessionEvent::Commands(state.commands.clone()));
        if self.context_stores.is_some() {
            state.emit(SessionEvent::Usage(state.usage.clone()));
        }
        drop(state);
        self.refresh_context();
    }

    pub fn take_replay(&self) -> Transcript {
        let mut state = self.state.lock().unwrap();
        state.end_message();
        let require_native = state.fork_point.is_some();
        state
            .replay
            .take()
            .map(|mut replay| {
                replay.transcript.items =
                    replay_turns(replay.transcript.items, &replay.fork_points, require_native);
                replay.transcript
            })
            .unwrap_or_default()
    }

    pub fn closed(&self, error: Option<String>) {
        let mut state = self.state.lock().unwrap();
        if !state.closed {
            state.flush_user();
            state.end_message();
            state.interactions.clear();
            state.clear_steering();
            state.turn.take();
            state.closed = true;
            state.emit(SessionEvent::Closed { error });
            state.sink = None;
        }
    }

    pub fn update(self: &Arc<Self>, value: &Value) {
        let schedule = {
            let mut state = self.state.lock().unwrap();
            if state.closed {
                return;
            }
            let update = value["sessionUpdate"].as_str();
            let subagent_tool = state.antigravity
                && matches!(update, Some("tool_call" | "tool_call_update"))
                && string(value, "toolCallId")
                    .is_some_and(|call_id| is_antigravity_subagent_call_id(&call_id, &self.id));
            if state.awaiting_first_prompt
                && state.turn.is_none()
                && state.replay.is_none()
                && matches!(update, Some("agent_message_chunk" | "agent_thought_chunk"))
            {
                return;
            }
            if !state.awaiting_first_prompt
                && state.turn.is_none()
                && state.replay.is_none()
                && !subagent_tool
                && matches!(
                    update,
                    Some(
                        "agent_message_chunk"
                            | "agent_thought_chunk"
                            | "tool_call"
                            | "tool_call_update"
                            | "plan"
                    )
                )
                && !(update == Some("tool_call_update")
                    && state.is_late_terminal_tool_update(value))
            {
                state.start_autonomous_turn();
            }
            match update {
                Some("user_message_chunk") => {
                    state.message(Role::User, value, &self.connection.agent_id)
                }
                Some("agent_message_chunk") => {
                    state.message(Role::Agent, value, &self.connection.agent_id)
                }
                Some("agent_thought_chunk") => {
                    state.message(Role::Thought, value, &self.connection.agent_id)
                }
                Some("tool_call" | "tool_call_update") => {
                    if !subagent_tool {
                        state.flush_user();
                    }
                    state.tool_update(
                        value,
                        update == Some("tool_call"),
                        &self.connection.agent_id,
                        subagent_tool,
                    );
                }
                Some("plan") => {
                    state.flush_user();
                    state.end_message();
                    let entries = array(&value["entries"])
                        .filter_map(|entry| {
                            Some(PlanEntry {
                                content: string(entry, "content")?,
                                status: match entry["status"].as_str()? {
                                    "pending" => PlanStatus::Pending,
                                    "in_progress" => PlanStatus::InProgress,
                                    "completed" => PlanStatus::Completed,
                                    _ => return None,
                                },
                            })
                        })
                        .collect();
                    let id = match &state.turn {
                        Some(turn) => format!("plan:{}", turn.id),
                        None => format!("plan:{}:{}", state.instance, state.replay_turn),
                    };
                    let draft = state.draft(id, ItemKind::Plan { entries });
                    state.upsert(draft);
                }
                Some("available_commands_update") => {
                    state.set_commands(&value["availableCommands"])
                }
                Some("current_mode_update") => {
                    if let Some(mode) = value["currentModeId"].as_str() {
                        if state.config.set_mode(mode) {
                            state.sync_turbo();
                            state.emit_options();
                        }
                    }
                }
                Some("config_option_update") => {
                    if state.config.update(value) {
                        state.sync_turbo();
                        state.emit_options();
                    }
                }
                Some("session_info_update") => {
                    if self.kiro_steering || state.fork_point == Some(ForkPointProtocol::Kiro) {
                        let update = &value["_meta"]["kiro"];
                        match update["kind"].as_str() {
                            Some("steering_injected") if self.kiro_steering => {
                                if let Some(id) = update["messageId"].as_str() {
                                    state.steering_receipt(id, true);
                                }
                            }
                            Some("steering_cleared") if self.kiro_steering => {
                                for id in array(&update["messageIds"]).filter_map(Value::as_str) {
                                    state.steering_receipt(id, false);
                                }
                            }
                            Some("turn_end")
                                if state.fork_point == Some(ForkPointProtocol::Kiro) =>
                            {
                                if let Some(id) = update["messageId"]
                                    .as_str()
                                    .filter(|id| !id.trim().is_empty())
                                {
                                    state.record_fork_point(id.to_owned());
                                }
                            }
                            _ => {}
                        }
                    }
                    if let Some(title) = string(value, "title") {
                        state.emit(SessionEvent::Title(title.clone()));
                        state.title = Some(title);
                    }
                }
                Some("usage_update") => state.update_usage(value),
                Some("compaction_update" | "compaction_summary_chunk") => {
                    state.update_compaction(value)
                }
                _ => verre_agent_api::drift::report(
                    &self.connection.agent_id,
                    "ACP sessionUpdate",
                    update,
                ),
            }
            if subagent_tool {
                None
            } else {
                state.schedule_autonomous_settle(update)
            }
        };
        if let Some((turn_id, gen, delay)) = schedule {
            Self::spawn_autonomous_settle(self, turn_id, gen, delay);
        }
    }

    pub fn interaction(
        self: &Arc<Self>,
        wire_id: Id,
        method: &str,
        params: &Value,
    ) -> std::result::Result<Option<Value>, RemoteError> {
        let mut state = self.state.lock().unwrap();
        if state.sink.is_none() || state.closed || state.detaching {
            return Ok(Some(cancelled(method)));
        }
        let id = state.id("request");
        let (protocol, request) =
            Interaction::parse(method, params, id.clone(), &self.connection.agent_id)?;
        if matches!(&request.body, verre_proto::RequestBody::Permission { options } if options.is_empty())
        {
            return Ok(Some(cancelled(method)));
        }
        if state.turbo && method == "session/request_permission" {
            if let Some(option_id) = auto_approve_permission_option(&request) {
                if let Ok(reply) =
                    protocol.reply(&request.body, &RequestResolution::Selected { option_id })
                {
                    return Ok(Some(reply));
                }
            }
        }
        if state.turn.is_none() && state.replay.is_none() {
            state.start_autonomous_turn();
        }
        if let Some(turn) = state.turn.as_mut().filter(|turn| turn.autonomous) {
            turn.reply_closed = false;
            turn.settle_gen += 1;
        }
        state.flush_user();
        state.end_message();
        let draft = state.draft(id.clone(), ItemKind::Request(request));
        state.upsert(draft.clone());
        state.interactions.insert(
            id,
            PendingInteraction {
                wire_id,
                protocol,
                draft,
            },
        );
        state.emit(SessionEvent::Status(ThreadStatus::AwaitingInput));
        Ok(None)
    }

    fn spawn_autonomous_settle(
        session: &Arc<Self>,
        turn_id: String,
        expected_gen: u64,
        delay: Duration,
    ) {
        let weak = Arc::downgrade(session);
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            let Some(session) = weak.upgrade() else {
                return;
            };
            let mut state = session.state.lock().unwrap();
            if !state.closed
                && state.interactions.is_empty()
                && state.turn.as_ref().is_some_and(|turn| {
                    turn.id == turn_id
                        && turn.autonomous
                        && turn.pending.is_empty()
                        && turn.settle_gen == expected_gen
                        && turn.active_tools.is_empty()
                })
            {
                Self::finish_prompt(&mut state, StopReason::EndTurn, None);
                drop(state);
                session.refresh_context();
                session.refresh_quota();
            }
        });
    }

    fn awaits_prompt(&self, prompt_id: &str) -> bool {
        self.state
            .lock()
            .unwrap()
            .turn
            .as_ref()
            .is_some_and(|turn| turn.pending.get(prompt_id) == Some(&true))
    }

    fn complete_prompt(self: &Arc<Self>, prompt_id: &str, reply: Reply) {
        self.connection.observe_auth("session/prompt", &reply);
        let mut state = self.state.lock().unwrap();
        if !state
            .turn
            .as_mut()
            .is_some_and(|turn| turn.pending.remove(prompt_id).is_some())
        {
            return;
        }
        if matches!(&reply, Err(Error::Remote(error)) if error.code == -32000) {
            state.emit(SessionEvent::AuthRequired);
        }
        let reason = match &reply {
            Ok(value) => match value["stopReason"].as_str() {
                Some("cancelled" | "canceled") => StopReason::Cancelled,
                Some("max_tokens" | "max_turn_requests") => StopReason::MaxTokens,
                Some("refusal") => StopReason::Refusal,
                Some("error") => StopReason::Error,
                _ => StopReason::EndTurn,
            },
            Err(Error::Remote(error)) if error.code == -32800 => StopReason::Cancelled,
            Err(_) => StopReason::Error,
        };
        if let Err(error) = &reply {
            if reason == StopReason::Error {
                let id = state.id("notice");
                let draft = state.draft(
                    id,
                    ItemKind::Notice {
                        level: NoticeLevel::Error,
                        text: error.to_string(),
                        detail: None,
                    },
                );
                state.upsert(draft);
            }
        }
        if state
            .turn
            .as_ref()
            .is_none_or(|turn| !turn.pending.is_empty())
        {
            return;
        }
        let confirmed = reply
            .as_ref()
            .ok()
            .and_then(|value| value["stopReason"].as_str())
            .is_some_and(|reason| {
                matches!(
                    reason,
                    "end_turn" | "max_tokens" | "max_turn_requests" | "refusal"
                )
            });
        let usage = reply
            .as_ref()
            .ok()
            .and_then(|value| completed_prompt_usage(&value["usage"]));
        let end_item_id = Self::finish_prompt(&mut state, reason, usage);
        if confirmed {
            state.emit(SessionEvent::TurnConfirmed { end_item_id });
        }
        drop(state);
        self.refresh_context();
        self.refresh_quota();
    }

    pub(crate) fn refresh_context(self: &Arc<Self>) {
        let Some(stores) = self.context_stores.clone() else {
            return;
        };
        let (model, after_generation, request) = {
            let mut state = self.state.lock().unwrap();
            let Some(context) = &mut state.stored_context else {
                return;
            };
            let Some(model) = context.model.clone() else {
                return;
            };
            context.request += 1;
            (model, context.after_generation, context.request)
        };
        let id = self.id.clone();
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            let usage = tokio::task::spawn_blocking(move || {
                stores
                    .iter()
                    .find_map(|store| store.latest_context(&id, &model, after_generation))
            })
            .await;
            let (Ok(Some((generation, usage))), Some(session)) = (usage, weak.upgrade()) else {
                return;
            };
            let mut state = session.state.lock().unwrap();
            if state.closed {
                return;
            }
            if let Some(context) = &mut state.stored_context {
                if context.request == request {
                    context.last_generation = Some(generation);
                    state.set_stored_context(Some(&usage));
                }
            }
        });
    }

    /// Reads the agent's quota again after a turn and reports it as this thread's usage.
    fn refresh_quota(&self) {
        let Some((reader, spec)) = self.quota.clone() else {
            return;
        };
        let Some(session) = self.connection.session(&self.id) else {
            return;
        };
        let session = Arc::downgrade(&session);
        tokio::spawn(async move {
            let open = || {
                session
                    .upgrade()
                    .filter(|session| !session.state.lock().unwrap().closed)
            };
            if open().is_none() {
                return;
            }
            let Some((limits, _)) = reader.read(&spec, crate::QUOTA_MAX_AGE).await else {
                return;
            };
            let Some(session) = open() else {
                return;
            };
            let mut state = session.state.lock().unwrap();
            if state.usage.rate_limits != limits {
                state.usage.rate_limits = limits;
                let usage = state.usage.clone();
                state.emit(SessionEvent::Usage(usage));
            }
        });
    }

    fn finish_prompt(state: &mut State, reason: StopReason, usage: Option<TokenUsage>) -> String {
        state.flush_user();
        state.end_message();
        state.clear_steering();
        state.finish_compaction_command(reason);
        let turn = state.turn.as_ref().unwrap();
        let duration_ms = u64::try_from(turn.since.elapsed().as_millis()).ok();
        let native_fork = (!matches!(reason, StopReason::Cancelled | StopReason::Error))
            .then_some(turn.fork_point.as_deref())
            .flatten();
        let draft = match (state.fork_point, native_fork) {
            (Some(_), Some(id)) => ItemDraft::turn_end(id, reason, None, duration_ms, usage),
            (Some(_), None) => ItemDraft {
                id: format!("{}:end", turn.id),
                ts: None,
                turn_id: None,
                kind: ItemKind::TurnEnd {
                    stop_reason: reason,
                    duration_ms,
                    usage,
                    run: TurnRun::default(),
                },
            },
            (None, _) => ItemDraft::turn_end(&turn.id, reason, None, duration_ms, usage),
        };
        let end_item_id = draft.id.clone();
        state.upsert(draft);
        state.turn = None;
        state.ended_messages.clear();
        state.status_after_input(reason == StopReason::Error);
        end_item_id
    }

    async fn steer(self: &Arc<Self>, turn_id: String, message: String) -> Result<()> {
        let session = Arc::downgrade(self);
        let reply = self
            .connection
            .call_ordered(
                "_session/steer",
                json!({ "sessionId": self.id, "message": message }),
                move |reply| {
                    let Some(session) = session.upgrade() else {
                        return;
                    };
                    let mut state = session.state.lock().unwrap();
                    let queued_id = reply.as_ref().ok().and_then(steering_id);
                    let content = vec![ContentBlock::Text { text: message }];
                    let Some(turn) = state.turn.as_mut().filter(|turn| turn.id == turn_id) else {
                        if queued_id.is_some() && !state.closed {
                            state.undelivered_steering(content);
                        }
                        return;
                    };
                    let early = turn.steering.early.take().unwrap_or_default();
                    if let Some(id) = queued_id {
                        turn.steering.queued.insert(id.to_owned(), content);
                        if let Some(injected) = early.get(id) {
                            state.steering_receipt(id, *injected);
                        }
                    }
                },
            )
            .await
            .map_err(agent_error)?;
        if steering_id(&reply).is_none() {
            return Err(AgentError::new(
                ErrorCode::AgentUnavailable,
                "Kiro did not acknowledge steering input",
            ));
        }
        Ok(())
    }

    async fn cancel_interactions(&self) {
        let ids = self
            .state
            .lock()
            .unwrap()
            .interactions
            .keys()
            .cloned()
            .collect::<Vec<_>>();
        for id in ids {
            let _ = self.respond(&id, RequestResolution::Cancelled).await;
        }
    }

    async fn respond_pending(
        self: &Arc<Self>,
        id: &str,
        resolution: RequestResolution,
    ) -> Result<()> {
        let _response = self.responses.lock().await;
        let (wire_id, reply) = {
            let state = self.state.lock().unwrap();
            state.ensure_open()?;
            let pending = state
                .interactions
                .get(id)
                .ok_or_else(|| AgentError::new(ErrorCode::NotFound, "Unknown ACP interaction"))?;
            let ItemKind::Request(request) = &pending.draft.kind else {
                unreachable!()
            };
            (
                pending.wire_id.clone(),
                pending.protocol.reply(&request.body, &resolution)?,
            )
        };
        self.connection.respond(wire_id, Ok(reply)).await?;
        let schedule = {
            let mut state = self.state.lock().unwrap();
            if let Some(mut pending) = state.interactions.remove(id) {
                if let ItemKind::Request(request) = &mut pending.draft.kind {
                    request.resolution = Some(resolution);
                }
                state.upsert(pending.draft.clone());
                state.status_after_input(false);
            }
            if state.interactions.is_empty() {
                state.schedule_autonomous_settle(Some("tool_call_update"))
            } else {
                None
            }
        };
        if let Some((turn_id, gen, delay)) = schedule {
            Self::spawn_autonomous_settle(self, turn_id, gen, delay);
        }
        Ok(())
    }

    async fn approve_pending_permissions(&self) {
        let Some(session) = self.connection.session(&self.id) else {
            return;
        };
        let pending: Vec<(String, String)> = {
            let state = session.state.lock().unwrap();
            state
                .interactions
                .iter()
                .filter_map(|(id, pending)| {
                    let ItemKind::Request(request) = &pending.draft.kind else {
                        return None;
                    };
                    let option_id = auto_approve_permission_option(request)?;
                    Some((id.clone(), option_id))
                })
                .collect()
        };
        for (id, option_id) in pending {
            let _ = session
                .respond_pending(&id, RequestResolution::Selected { option_id })
                .await;
        }
    }
}

#[async_trait]
impl Session for AcpSession {
    fn native_id(&self) -> &str {
        &self.id
    }

    fn initial_options(&self) -> Option<AgentOptions> {
        self.initial_options.get().cloned()
    }

    fn current_options(&self) -> Option<Vec<ConfigOption>> {
        Some(self.options().options)
    }

    fn can_send_during_turn(&self, content: &[ContentBlock], awaiting_input: bool) -> bool {
        if self.kiro_steering {
            matches!(content, [ContentBlock::Text { .. }])
        } else {
            !awaiting_input
        }
    }

    async fn send(&self, content: Vec<ContentBlock>) -> Result<()> {
        let prompt = mapping::prompt(&content, &self.cwd, self.image)?;
        let _outbound = self.outbound.lock().await;
        let requires_auth =
            *self.connection.auth.lock().unwrap() == verre_proto::AuthState::Required;
        if requires_auth && !self.connection.recover_auth(None).await? {
            return Err(AgentError::new(
                ErrorCode::AuthRequired,
                "Sign in to the agent first",
            ));
        }
        let session = self
            .connection
            .session(&self.id)
            .ok_or_else(|| agent_error(Error::Closed))?;
        let (id, steering) = {
            let mut state = self.state.lock().unwrap();
            state.ensure_open()?;
            state.awaiting_first_prompt = false;
            if state.interactions.is_empty()
                && state.turn.as_ref().is_some_and(|turn| {
                    turn.autonomous && turn.pending.is_empty() && turn.active_tools.is_empty()
                })
            {
                Self::finish_prompt(&mut state, StopReason::EndTurn, None);
            }
            let session_running = state.turn.is_some();
            if let Some(turn) = state.turn.as_mut().filter(|_| self.kiro_steering) {
                let [ContentBlock::Text { text }] = content.as_slice() else {
                    return Err(AgentError::new(
                        ErrorCode::Busy,
                        "Kiro steering requires text",
                    ));
                };
                if turn.steering.queued.len() >= 32 {
                    return Err(AgentError::new(
                        ErrorCode::Busy,
                        "Kiro steering queue is full",
                    ));
                }
                turn.steering.early = Some(HashMap::new());
                (turn.id.clone(), Some(text.clone()))
            } else {
                if session_running && !self.steering {
                    return Err(AgentError::new(
                        ErrorCode::Busy,
                        "An ACP turn is already running",
                    ));
                }
                state.flush_user();
                state.end_message();
                let prompt_id = state.id("prompt");
                if let Some(turn) = state.turn.as_mut() {
                    turn.pending.insert(prompt_id.clone(), true);
                    turn.user = Some(content);
                    turn.user_item_id = None;
                    turn.fork_point = None;
                } else {
                    let compaction_command =
                        matches!(content.as_slice(), [ContentBlock::Text { text }]
                        if text.split_whitespace().next() == Some("/compact"))
                        .then_some(CompactionCommand::AwaitingAdvertisement);
                    state.turn = Some(Turn {
                        id: state.id("turn"),
                        since: Instant::now(),
                        pending: HashMap::from([(prompt_id.clone(), true)]),
                        autonomous: false,
                        reply_closed: false,
                        settle_gen: 0,
                        active_tools: HashSet::new(),
                        user: Some(content),
                        user_item_id: None,
                        fork_point: None,
                        steering: Steering::default(),
                        compaction_command,
                    });
                }
                state.flush_user();
                state.start_compaction_command();
                state.status_after_input(false);
                (prompt_id, None)
            }
        };
        if let Some(message) = steering {
            return session.steer(id, message).await;
        }
        session
            .submit_prompt(json!({ "sessionId": self.id, "prompt": prompt }), id, true)
            .await
    }

    async fn interrupt(&self) -> Result<()> {
        let _outbound = self.outbound.lock().await;
        let (autonomous, stopped) = {
            let state = self.state.lock().unwrap();
            state.ensure_open()?;
            let turn = state.turn.as_ref();
            (
                turn.filter(|turn| turn.autonomous && turn.pending.is_empty())
                    .map(|turn| turn.id.clone()),
                turn.map(|turn| turn.pending.keys().cloned().collect::<HashSet<_>>())
                    .unwrap_or_default(),
            )
        };
        self.connection
            .notify("session/cancel", json!({ "sessionId": self.id }))
            .await?;
        if let Some(turn) = self.state.lock().unwrap().turn.as_mut() {
            for (prompt, retry) in &mut turn.pending {
                if stopped.contains(prompt) {
                    *retry = false;
                }
            }
        }
        if let Some(expected) = autonomous {
            let mut state = self.state.lock().unwrap();
            if state.turn.as_ref().is_some_and(|turn| {
                turn.id == expected && turn.autonomous && turn.pending.is_empty()
            }) {
                Self::finish_prompt(&mut state, StopReason::Cancelled, None);
            }
        } else if let Some(session) = self
            .connection
            .session(&self.id)
            .filter(|_| !stopped.is_empty())
        {
            let session = Arc::downgrade(&session);
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(30)).await;
                if let Some(session) = session.upgrade() {
                    let mut state = session.state.lock().unwrap();
                    let Some(turn) = state
                        .turn
                        .as_mut()
                        .filter(|turn| turn.pending.keys().any(|prompt| stopped.contains(prompt)))
                    else {
                        return;
                    };
                    turn.pending.retain(|prompt, _| !stopped.contains(prompt));
                    if turn.pending.is_empty() {
                        Self::finish_prompt(&mut state, StopReason::Cancelled, None);
                    }
                }
            });
        }
        self.cancel_interactions().await;
        Ok(())
    }

    async fn set_option(&self, id: &str, value: &str) -> Result<Vec<ConfigOption>> {
        let _outbound = self.outbound.lock().await;
        enum Action {
            SwitchTurboOnAlreadyDefault,
            SwitchTurboOffAlreadyNative,
            Send {
                method: &'static str,
                params: Value,
                wire_value: String,
                next_turbo: Option<bool>,
            },
        }
        let action = {
            let state = self.state.lock().unwrap();
            state.ensure_open()?;
            let synthetic_turbo_mode = state.antigravity
                && state.config.mode_option_id() == Some(id)
                && !state
                    .config
                    .has_native_mode_value(mapping::ANTIGRAVITY_TURBO);
            if synthetic_turbo_mode && value == mapping::ANTIGRAVITY_TURBO {
                if !state
                    .config
                    .has_native_mode_value(mapping::ANTIGRAVITY_DEFAULT_MODE)
                {
                    return Err(AgentError::new(
                        ErrorCode::BadRequest,
                        "Unknown ACP session option",
                    ));
                }
                if state.config.native_mode_value() == Some(mapping::ANTIGRAVITY_DEFAULT_MODE) {
                    Action::SwitchTurboOnAlreadyDefault
                } else {
                    let (method, mut params) = state
                        .config
                        .request(id, mapping::ANTIGRAVITY_DEFAULT_MODE)?;
                    params["sessionId"] = json!(self.id);
                    Action::Send {
                        method,
                        params,
                        wire_value: mapping::ANTIGRAVITY_DEFAULT_MODE.to_owned(),
                        next_turbo: Some(true),
                    }
                }
            } else if synthetic_turbo_mode
                && value != mapping::ANTIGRAVITY_TURBO
                && state.turbo
                && state.config.native_mode_value() == Some(value)
            {
                Action::SwitchTurboOffAlreadyNative
            } else {
                let (method, mut params) = state.config.request(id, value)?;
                params["sessionId"] = json!(self.id);
                Action::Send {
                    method,
                    params,
                    wire_value: value.to_owned(),
                    next_turbo: synthetic_turbo_mode.then_some(false),
                }
            }
        };
        match action {
            Action::SwitchTurboOnAlreadyDefault => {
                {
                    let mut state = self.state.lock().unwrap();
                    state.ensure_open()?;
                    state.turbo = true;
                    state.emit_options();
                }
                self.approve_pending_permissions().await;
            }
            Action::SwitchTurboOffAlreadyNative => {
                let mut state = self.state.lock().unwrap();
                state.ensure_open()?;
                state.turbo = false;
                state.emit_options();
            }
            Action::Send {
                method,
                params,
                wire_value,
                next_turbo,
            } => {
                let session = Arc::downgrade(
                    &self
                        .connection
                        .session(&self.id)
                        .ok_or_else(|| agent_error(Error::Closed))?,
                );
                let id = id.to_owned();
                let reply = self
                    .connection
                    .call_ordered(method, params, move |reply| {
                        if let (Ok(result), Some(session)) = (reply, session.upgrade()) {
                            let mut state = session.state.lock().unwrap();
                            let updated = state.config.update(result)
                                || state.config.set_current(&id, &wire_value);
                            if let Some(turbo) = next_turbo {
                                state.turbo = turbo;
                            }
                            state.sync_turbo();
                            if updated || next_turbo.is_some() {
                                state.emit_options();
                            }
                        }
                    })
                    .await;
                self.connection.observe_auth(method, &reply);
                reply.map_err(agent_error)?;
                if next_turbo == Some(true) {
                    self.approve_pending_permissions().await;
                }
            }
        }
        Ok(self.options().options)
    }

    async fn respond(&self, id: &str, resolution: RequestResolution) -> Result<()> {
        let session = self
            .connection
            .session(&self.id)
            .ok_or_else(|| agent_error(Error::Closed))?;
        let id = id.to_owned();
        tokio::spawn(async move { session.respond_pending(&id, resolution).await })
            .await
            .map_err(|error| AgentError::new(ErrorCode::Internal, error.to_string()))?
    }

    async fn detach(&self) {
        let _lifecycle = self.connection.lifecycle.lock().await;
        let _outbound = self.outbound.lock().await;
        {
            let mut state = self.state.lock().unwrap();
            if state.closed {
                return;
            }
            state.detaching = true;
        }
        self.cancel_interactions().await;
        if self.can_close {
            let _ = self
                .connection
                .call("session/close", json!({ "sessionId": self.id }))
                .await;
        } else if self.state.lock().unwrap().turn.is_some() {
            let _ = self
                .connection
                .notify("session/cancel", json!({ "sessionId": self.id }))
                .await;
        }
        self.connection.unregister(&self.id);
        self.closed(None);
    }

    fn wire_log(&self) -> Arc<WireLog> {
        self.log.clone()
    }

    fn background_processes(&self) -> usize {
        self.connection.background_processes()
    }
}

fn steering_id(reply: &Value) -> Option<&str> {
    (reply["queued"].as_bool() == Some(true))
        .then(|| reply["messageId"].as_str())
        .flatten()
}

fn auto_approve_permission_option(request: &InteractionRequest) -> Option<String> {
    if request
        .call_id
        .as_deref()
        .is_some_and(|id| id.starts_with("interaction_"))
    {
        return None;
    }
    let RequestBody::Permission { options } = &request.body else {
        return None;
    };
    options
        .iter()
        .find(|option| option.kind == PermissionOptionKind::AllowOnce)
        .or_else(|| {
            options
                .iter()
                .find(|option| option.kind == PermissionOptionKind::AllowAlways)
        })
        .map(|option| option.id.clone())
}

impl State {
    fn is_late_terminal_tool_update(&self, value: &Value) -> bool {
        let Some(call_id) = string(value, "toolCallId") else {
            return false;
        };
        let Some(draft) = self.tools.get(&format!("tool:{call_id}")) else {
            return false;
        };
        let prev_active = matches!(
            &draft.kind,
            ItemKind::ToolCall(tool)
                if matches!(tool.status, ToolStatus::Pending | ToolStatus::InProgress)
        );
        match value["status"].as_str() {
            Some("completed" | "failed" | "cancelled") => true,
            None => !prev_active,
            _ => false,
        }
    }

    fn start_autonomous_turn(&mut self) {
        // Without a sink the session is still loading, and its updates are replayed history.
        if self.turn.is_some() || self.replay.is_some() || self.closed || self.sink.is_none() {
            return;
        }
        self.turn = Some(Turn {
            id: self.id("turn"),
            since: Instant::now(),
            pending: HashMap::new(),
            autonomous: true,
            reply_closed: false,
            settle_gen: 0,
            active_tools: HashSet::new(),
            user: None,
            user_item_id: None,
            fork_point: None,
            steering: Steering::default(),
            compaction_command: None,
        });
        self.status_after_input(false);
    }

    fn schedule_autonomous_settle(
        &mut self,
        update: Option<&str>,
    ) -> Option<(String, u64, Duration)> {
        let delay_pair = {
            let open_message = self.open.is_some();
            let interactions_empty = self.interactions.is_empty();
            let timings = self.timings;
            let turn = self
                .turn
                .as_mut()
                .filter(|turn| turn.autonomous && turn.pending.is_empty())?;
            match update {
                Some(
                    "agent_message_chunk"
                    | "agent_thought_chunk"
                    | "tool_call"
                    | "tool_call_update"
                    | "plan",
                ) => {
                    turn.reply_closed = false;
                    turn.settle_gen = turn.settle_gen.wrapping_add(1);
                }
                Some("usage_update") => {
                    turn.reply_closed = true;
                    turn.settle_gen = turn.settle_gen.wrapping_add(1);
                }
                _ => return None,
            }
            if !interactions_empty {
                return None;
            }
            let delay = if turn.reply_closed {
                if turn.active_tools.is_empty() {
                    timings.reply_closed
                } else {
                    // Bound waiting if usage_update arrived without a final tool completion event.
                    timings.tool_quiet
                }
            } else if !turn.active_tools.is_empty() {
                return None;
            } else if open_message {
                timings.message_quiet
            } else {
                timings.tool_quiet
            };
            Some((turn.id.clone(), turn.settle_gen, delay))
        };
        delay_pair
    }

    fn sync_turbo(&mut self) {
        if self.turbo
            && (self
                .config
                .has_native_mode_value(mapping::ANTIGRAVITY_TURBO)
                || self.config.native_mode_value() != Some(mapping::ANTIGRAVITY_DEFAULT_MODE))
        {
            self.turbo = false;
        }
    }

    fn options(&self) -> Vec<ConfigOption> {
        let mut options = self.config.options();
        if self.antigravity {
            mapping::ensure_antigravity_turbo_option(&mut options);
            if self.turbo
                && !self
                    .config
                    .has_native_mode_value(mapping::ANTIGRAVITY_TURBO)
            {
                if let Some(mode) = options
                    .iter_mut()
                    .find(|option| option.category == ConfigCategory::Mode)
                {
                    mode.current_value = mapping::ANTIGRAVITY_TURBO.into();
                }
            }
        }
        options.extend(self.permission_preset.clone());
        options
    }

    fn steering_receipt(&mut self, id: &str, injected: bool) {
        let Some(turn) = self.turn.as_mut() else {
            return;
        };
        if let Some(content) = turn.steering.queued.remove(id) {
            if injected {
                self.end_message();
                self.clear_fork_point();
                let draft =
                    self.draft(Role::User.message_id(id), ItemKind::UserMessage { content });
                self.upsert(draft);
            } else {
                self.undelivered_steering(content);
            }
        } else if let Some(early) = &mut turn.steering.early {
            if early.len() < 32 {
                early.entry(id.to_owned()).or_insert(injected);
            }
        }
    }

    fn clear_steering(&mut self) {
        if let Some(turn) = self.turn.as_mut() {
            let queued = std::mem::take(&mut turn.steering.queued);
            for content in queued.into_values() {
                self.undelivered_steering(content);
            }
        }
    }

    fn undelivered_steering(&mut self, content: Vec<ContentBlock>) {
        let id = self.id("notice");
        let draft = self.draft(
            id,
            ItemKind::Notice {
                level: NoticeLevel::Warning,
                text: "Kiro did not confirm delivery of the steering message".into(),
                detail: Some(json!(content)),
            },
        );
        self.upsert(draft);
    }

    fn ensure_open(&self) -> Result<()> {
        if self.closed {
            Err(agent_error(Error::Closed))
        } else {
            Ok(())
        }
    }

    fn id(&mut self, kind: &str) -> String {
        self.counter += 1;
        format!("acp:{}:{kind}:{}", self.instance, self.counter)
    }

    fn draft(&self, id: String, kind: ItemKind) -> ItemDraft {
        ItemDraft {
            id,
            ts: None,
            turn_id: self.turn.as_ref().map(|turn| turn.id.clone()),
            kind,
        }
    }

    fn emit(&self, event: SessionEvent) {
        if let Some(sink) = &self.sink {
            let _ = sink.send(event);
        }
    }

    fn upsert(&mut self, draft: ItemDraft) {
        if let Some(replay) = &mut self.replay {
            if let Some(index) = replay.index.get(&draft.id) {
                replay.transcript.items[*index] = draft.clone();
            } else {
                replay
                    .index
                    .insert(draft.id.clone(), replay.transcript.items.len());
                replay.transcript.items.push(draft.clone());
            }
        }
        self.emit(SessionEvent::Item(draft));
    }

    fn emit_options(&mut self) {
        let options = self.options();
        let model = options
            .iter()
            .find(|option| option.category == ConfigCategory::Model)
            .map(|option| option.current_value.clone());
        if let Some(context) = &mut self.stored_context {
            if context.model != model {
                let switched = context.model.is_some();
                context.model.clone_from(&model);
                context.request += 1;
                if switched {
                    context.after_generation = context.last_generation;
                    self.set_stored_context(None);
                }
            }
        }
        if model.is_some() {
            self.emit(SessionEvent::Model(model));
        }
        self.emit(SessionEvent::Options(options));
    }

    fn set_commands(&mut self, commands: &Value) {
        self.commands = array(commands).filter_map(mapping::command).collect();
        self.emit(SessionEvent::Commands(self.commands.clone()));
        self.start_compaction_command();
    }

    fn start_compaction_command(&mut self) {
        let Some(turn) = self.turn.as_mut().filter(|turn| {
            turn.compaction_command == Some(CompactionCommand::AwaitingAdvertisement)
                && self
                    .commands
                    .iter()
                    .any(|command| command.name == "compact")
        }) else {
            return;
        };
        turn.compaction_command = Some(CompactionCommand::Running);
        let progress = SessionEvent::compaction_progress(&turn.id, true);
        self.emit(progress);
    }

    fn stop_compaction_command(&mut self) -> Option<String> {
        let turn = self.turn.as_mut()?;
        if turn.compaction_command.take() != Some(CompactionCommand::Running) {
            return None;
        }
        let id = turn.id.clone();
        self.emit(SessionEvent::compaction_progress(&id, false));
        Some(id)
    }

    fn finish_compaction_command(&mut self, reason: StopReason) {
        let Some(id) = self.stop_compaction_command() else {
            return;
        };
        let outcome = match reason {
            StopReason::EndTurn => CompactionOutcome::Completed,
            StopReason::Cancelled => CompactionOutcome::Cancelled,
            StopReason::MaxTokens | StopReason::Refusal | StopReason::Error => {
                CompactionOutcome::Failed
            }
        };
        self.upsert(self.draft(
            format!("{id}:compaction"),
            ItemKind::Compaction {
                outcome,
                error: None,
                detail: None,
            },
        ));
    }

    fn update_compaction(&mut self, update: &Value) {
        let Some(native_id) = update["compactionId"].as_str() else {
            return;
        };
        let id = format!("compaction:{native_id}");
        let compaction = self.compactions.entry(id.clone()).or_default();
        let mut progress = None;
        if update["sessionUpdate"] == "compaction_summary_chunk" {
            compaction
                .summary
                .extend(mapping::content(&update["content"]));
        } else {
            let was_active = compaction.outcome.is_none();
            match update["status"].as_str() {
                Some("in_progress") if was_active => progress = Some(true),
                Some("completed") => compaction.outcome = Some(CompactionOutcome::Completed),
                Some("failed") => compaction.outcome = Some(CompactionOutcome::Failed),
                Some("cancelled") => compaction.outcome = Some(CompactionOutcome::Cancelled),
                _ => {}
            }
            if was_active && compaction.outcome.is_some() {
                progress = Some(false);
            }
            if let Some(summary) = update.get("summary") {
                compaction.summary = array(summary).filter_map(mapping::content).collect();
            }
            if let Some(error) = update.get("error") {
                compaction.error = error.as_str().map(str::to_owned);
            }
        }
        let kind = compaction.outcome.map(|outcome| ItemKind::Compaction {
            outcome,
            error: compaction.error.clone(),
            detail: (!compaction.summary.is_empty())
                .then(|| json!({ "summary": compaction.summary })),
        });
        if self.replay.is_none() {
            if let Some(active) = progress {
                self.emit(SessionEvent::compaction_progress(id.as_str(), active));
                self.stop_compaction_command();
            }
        }
        if let Some(kind) = kind {
            let draft = self.draft(id, kind);
            self.upsert(draft);
        }
    }

    fn status_after_input(&self, error: bool) {
        let status = if !self.interactions.is_empty() {
            ThreadStatus::AwaitingInput
        } else if self.turn.is_some() {
            ThreadStatus::Running
        } else if error {
            ThreadStatus::Error
        } else {
            ThreadStatus::Idle
        };
        self.emit(SessionEvent::Status(status));
    }

    fn record_fork_point(&mut self, id: String) {
        if let Some(turn) = &mut self.turn {
            turn.fork_point = Some(id);
        } else if let Some(replay) = &mut self.replay {
            if let Some(user_id) = replay.current_user_id.clone() {
                replay.fork_points.insert(user_id, id);
            }
        }
    }

    fn clear_fork_point(&mut self) {
        if let Some(turn) = &mut self.turn {
            turn.fork_point = None;
        } else if let Some(replay) = &mut self.replay {
            if let Some(user_id) = replay.current_user_id.as_deref() {
                replay.fork_points.remove(user_id);
            }
        }
    }

    fn flush_user(&mut self) {
        if let Some(content) = self.turn.as_mut().and_then(|turn| turn.user.take()) {
            self.end_message();
            let id = self.id("user");
            if let Some(turn) = self.turn.as_mut() {
                turn.user_item_id = Some(id.clone());
            }
            let draft = self.draft(id, ItemKind::UserMessage { content });
            self.upsert(draft);
        }
    }

    fn message(&mut self, role: Role, value: &Value, agent: &str) {
        let Some(block) = mapping::content(&value["content"]) else {
            verre_agent_api::drift::report(
                agent,
                "ACP message content",
                value["content"]["type"].as_str(),
            );
            return;
        };
        let native_id = string(value, "messageId");
        if matches!(role, Role::Agent | Role::Thought) {
            let fork_id = match self.fork_point {
                Some(ForkPointProtocol::JetBrainsAir) => {
                    native_id.as_deref().filter(|id| !id.trim().is_empty())
                }
                Some(ForkPointProtocol::Kiro) => value["_meta"]["kiro"]["messageId"]
                    .as_str()
                    .filter(|id| !id.trim().is_empty()),
                None => None,
            };
            if let Some(id) = fork_id {
                self.record_fork_point(id.to_owned());
            }
        }
        if role == Role::User {
            if let Some(turn) = &mut self.turn {
                turn.user = None;
            }
        } else {
            self.flush_user();
            if role == Role::Agent
                && !matches!(&block, ContentBlock::Text { text } if text.trim().is_empty())
            {
                self.stop_compaction_command();
            }
            if let Some(turn) = &mut self.turn {
                turn.user_item_id = None;
            }
            if !matches!(block, ContentBlock::Text { .. }) {
                let id = self.id("content");
                let draft = self.draft(
                    id,
                    ItemKind::Notice {
                        level: NoticeLevel::Info,
                        text: "Agent content".into(),
                        detail: Some(value["content"].clone()),
                    },
                );
                self.end_message();
                self.upsert(draft);
                return;
            }
        }
        let is_same_message = self
            .open
            .as_ref()
            .is_some_and(|message| message.role == role && message.native_id == native_id);
        if !is_same_message {
            self.end_message();
            let echoed_id = if role == Role::User && self.replay.is_none() {
                self.turn.as_mut().and_then(|turn| turn.user_item_id.take())
            } else {
                None
            };
            let id = echoed_id.unwrap_or_else(|| {
                native_id
                    .as_ref()
                    .map(|id| role.message_id(id))
                    .unwrap_or_else(|| self.id("message"))
            });
            if role == Role::User {
                if let Some(replay) = &mut self.replay {
                    if !self.ended_messages.contains_key(&id) {
                        self.replay_turn += 1;
                    }
                    replay.current_user_id = Some(id.clone());
                }
            }
            let kind = match role {
                Role::User => ItemKind::UserMessage {
                    content: Vec::new(),
                },
                Role::Agent => ItemKind::AgentMessage {
                    text: String::new(),
                    streaming: true,
                },
                Role::Thought => ItemKind::Reasoning {
                    text: String::new(),
                    streaming: true,
                },
            };
            let mut draft = self
                .ended_messages
                .remove(&id)
                .unwrap_or_else(|| self.draft(id, kind));
            if let ItemKind::AgentMessage { streaming, .. }
            | ItemKind::Reasoning { streaming, .. } = &mut draft.kind
            {
                *streaming = true;
            }
            draft.ts = draft.ts.or_else(|| mapping::update_timestamp(value));
            self.open = Some(Message {
                role,
                native_id,
                draft,
            });
        }
        let message = self.open.as_mut().unwrap();
        let delta = match (&mut message.draft.kind, block) {
            (ItemKind::UserMessage { content }, block) => {
                if let (Some(ContentBlock::Text { text }), ContentBlock::Text { text: delta }) =
                    (content.last_mut(), &block)
                {
                    text.push_str(delta);
                } else {
                    content.push(block);
                }
                None
            }
            (
                ItemKind::AgentMessage { text, .. } | ItemKind::Reasoning { text, .. },
                ContentBlock::Text { text: delta },
            ) => {
                text.push_str(&delta);
                Some(delta)
            }
            _ => return,
        };
        let draft = message.draft.clone();
        if let Some(delta) = delta.filter(|_| is_same_message && self.replay.is_none()) {
            self.emit(SessionEvent::TextDelta {
                item_id: draft.id,
                delta,
            });
        } else {
            self.upsert(draft);
        }
    }

    fn end_message(&mut self) {
        let Some(mut message) = self.open.take() else {
            return;
        };
        if let ItemKind::AgentMessage { streaming, .. } | ItemKind::Reasoning { streaming, .. } =
            &mut message.draft.kind
        {
            *streaming = false;
            self.upsert(message.draft.clone());
        }
        if message.native_id.is_some() {
            self.ended_messages
                .insert(message.draft.id.clone(), message.draft);
        }
    }

    #[cfg(test)]
    fn tool(&mut self, value: &Value, announced: bool, agent: &str) {
        self.tool_update(value, announced, agent, false);
    }

    fn tool_update(&mut self, value: &Value, announced: bool, agent: &str, subagent: bool) {
        let Some(call_id) = string(value, "toolCallId") else {
            verre_agent_api::drift::report(
                agent,
                "ACP tool without id",
                value["sessionUpdate"].as_str(),
            );
            return;
        };
        let id = format!("tool:{call_id}");
        let previous = self.tools.remove(&id);
        if !subagent {
            if announced || previous.is_none() {
                self.end_message();
            }
            self.clear_fork_point();
        }
        let mut draft = previous.unwrap_or_else(|| {
            if subagent {
                ItemDraft {
                    id: id.clone(),
                    ts: None,
                    turn_id: None,
                    kind: ItemKind::ToolCall(mapping::new_tool(call_id)),
                }
            } else {
                self.draft(id.clone(), ItemKind::ToolCall(mapping::new_tool(call_id)))
            }
        });
        draft.ts = draft.ts.or_else(|| mapping::update_timestamp(value));
        if let ItemKind::ToolCall(tool) = &mut draft.kind {
            mapping::patch_tool(tool, value);
            if !subagent {
                if let Some(turn) = &mut self.turn {
                    if matches!(tool.status, ToolStatus::Pending | ToolStatus::InProgress) {
                        turn.active_tools.insert(id.clone());
                    } else {
                        turn.active_tools.remove(&id);
                    }
                }
            }
        }
        self.tools.insert(id, draft.clone());
        self.upsert(draft);
    }

    fn update_usage(&mut self, value: &Value) {
        let mut usage = TokenUsage {
            input: value["inputTokens"].as_u64(),
            cached_input: value["cachedInputTokens"].as_u64(),
            output: value["outputTokens"].as_u64(),
            reasoning: value["reasoningTokens"].as_u64(),
            ..TokenUsage::default()
        };
        if self.stored_context.is_some() {
            if usage == TokenUsage::default() {
                return;
            }
            if let Some(context) = &self.usage.total {
                usage.context_used = context.context_used;
                usage.context_window = context.context_window;
            }
        } else {
            usage.context_used = value["used"].as_u64();
            usage.context_window = value["size"].as_u64();
        }
        if usage == TokenUsage::default() {
            return;
        }
        self.usage.total = Some(usage.clone());
        if self.turn.is_some() {
            self.usage.last_turn = Some(usage);
        } else {
            let last = self.usage.last_turn.get_or_insert_default();
            last.context_used = usage.context_used;
            last.context_window = usage.context_window;
        }
        self.emit(SessionEvent::Usage(self.usage.clone()));
    }

    fn set_stored_context(&mut self, context: Option<&TokenUsage>) {
        let mut changed = false;
        for snapshot in [&mut self.usage.total, &mut self.usage.last_turn] {
            if context.is_some() || snapshot.is_some() {
                let snapshot = snapshot.get_or_insert_with(TokenUsage::default);
                let used = context.and_then(|usage| usage.context_used);
                let window = context.and_then(|usage| usage.context_window);
                changed |= snapshot.context_used != used || snapshot.context_window != window;
                snapshot.context_used = used;
                snapshot.context_window = window;
            }
        }
        if changed {
            self.emit(SessionEvent::Usage(self.usage.clone()));
        }
    }
}

fn is_antigravity_subagent_call_id(call_id: &str, session_id: &str) -> bool {
    let Some((prefix, rest)) = call_id.split_once(':') else {
        return false;
    };
    !rest.is_empty() && prefix != session_id && is_uuid_like(prefix)
}

fn is_uuid_like(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    bytes.iter().enumerate().all(|(i, b)| match i {
        8 | 13 | 18 | 23 => *b == b'-',
        _ => b.is_ascii_hexdigit(),
    })
}

fn replay_turns(
    items: Vec<ItemDraft>,
    fork_points: &HashMap<String, String>,
    require_native_fork_point: bool,
) -> Vec<ItemDraft> {
    let mut replay = Vec::with_capacity(items.len());
    let mut turn = None::<String>;
    let mut turn_user = None::<String>;
    let mut answered = false;
    let mut pending = false;
    for mut item in items {
        match &item.kind {
            ItemKind::UserMessage { .. } => {
                if let Some(previous) = turn.filter(|_| answered && !pending) {
                    let native_id = turn_user
                        .as_deref()
                        .and_then(|user_id| fork_points.get(user_id))
                        .map(String::as_str);
                    let end = match (require_native_fork_point, native_id) {
                        (true, Some(id)) => {
                            ItemDraft::turn_end(id, StopReason::EndTurn, None, None, None)
                        }
                        (true, None) => ItemDraft {
                            id: format!("{previous}:end"),
                            ts: None,
                            turn_id: None,
                            kind: ItemKind::TurnEnd {
                                stop_reason: StopReason::EndTurn,
                                duration_ms: None,
                                usage: None,
                                run: TurnRun::default(),
                            },
                        },
                        (false, _) => {
                            ItemDraft::turn_end(&previous, StopReason::EndTurn, None, None, None)
                        }
                    };
                    replay.push(end);
                }
                turn = Some(format!("replay:{}", item.id));
                turn_user = Some(item.id.clone());
                answered = false;
                pending = false;
            }
            ItemKind::AgentMessage { text, streaming } => {
                answered = !streaming && !text.trim().is_empty();
            }
            ItemKind::Reasoning { .. } => answered = false,
            ItemKind::ToolCall(tool) => {
                answered = false;
                pending |= matches!(
                    tool.status,
                    verre_proto::ToolStatus::Pending | verre_proto::ToolStatus::InProgress
                );
            }
            ItemKind::Request(request) => pending |= request.resolution.is_none(),
            ItemKind::TurnEnd { .. } => answered = false,
            _ => {}
        }
        item.turn_id = item.turn_id.or_else(|| turn.clone());
        replay.push(item);
    }
    replay
}

fn completed_prompt_usage(value: &Value) -> Option<TokenUsage> {
    let total = value["totalTokens"].as_u64()?;
    let output = value["outputTokens"].as_u64()?;
    let input = value["inputTokens"].as_u64()?;
    let cached = value["cachedReadTokens"].as_u64();
    let written = value["cachedWriteTokens"].as_u64().unwrap_or(0);
    let thought = value["thoughtTokens"].as_u64();
    let including_cache = input
        .checked_add(cached.unwrap_or(0))?
        .checked_add(written)?;
    let mut breakdowns = [
        (input, output),
        (including_cache, output),
        (input, output.checked_add(thought.unwrap_or(0))?),
        (including_cache, output.checked_add(thought.unwrap_or(0))?),
    ]
    .into_iter()
    .filter(|&(i, o)| i.checked_add(o) == Some(total));
    let (input, output) = breakdowns.next()?;
    if breakdowns.any(|pair| pair != (input, output)) {
        return None;
    }
    Some(TokenUsage {
        input: Some(input),
        output: Some(output),
        cached_input: cached.filter(|&read| read <= input),
        reasoning: thought,
        ..TokenUsage::default()
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn prompt_usage_normalizes_inclusive_and_exclusive_cache_counts() {
        let inclusive = super::completed_prompt_usage(&serde_json::json!({
            "totalTokens": 120, "inputTokens": 100, "outputTokens": 20, "cachedReadTokens": 70
        }))
        .unwrap();
        let exclusive = super::completed_prompt_usage(&serde_json::json!({
            "totalTokens": 120, "inputTokens": 25, "outputTokens": 20,
            "cachedReadTokens": 70, "cachedWriteTokens": 5
        }))
        .unwrap();
        assert_eq!(inclusive, exclusive);
        assert_eq!(inclusive.cached_input, Some(70));
        assert!(
            super::completed_prompt_usage(&serde_json::json!({"used": 100, "size": 1000}))
                .is_none()
        );
    }

    use tokio::sync::mpsc;

    use super::*;

    fn autonomous_state() -> (State, mpsc::UnboundedReceiver<SessionEvent>) {
        let (sink, events) = mpsc::unbounded_channel();
        let state = State {
            sink: Some(sink),
            instance: 1,
            timings: SettleTimings {
                reply_closed: Duration::from_millis(20),
                message_quiet: Duration::from_millis(60),
                tool_quiet: Duration::from_millis(100),
            },
            ..State::default()
        };
        (state, events)
    }

    #[test]
    fn stored_context_replaces_acp_window_and_clears_on_model_switch() {
        let (mut state, _) = autonomous_state();
        state.stored_context = Some(StoredContext {
            last_generation: Some(10),
            ..StoredContext::default()
        });
        let options = |model| {
            json!({
                "models": {
                    "currentModelId": model,
                    "availableModels": [
                        {"modelId":"gemini-4-hydrogen","name":"Gemini 4 Hydrogen"},
                        {"modelId":"gemini-3.5-flash-lite","name":"Gemini 3.5 Flash Lite"}
                    ]
                }
            })
        };
        state.config.update(&options("gemini-4-hydrogen"));
        state.emit_options();
        state.update_usage(&json!({"used": 0, "size": 1048576}));
        assert!(state.usage.total.is_none());
        state.set_stored_context(Some(&TokenUsage {
            context_used: Some(24_000),
            context_window: Some(512_000),
            ..TokenUsage::default()
        }));
        state.update_usage(&json!({"used": 10, "size": 1048576, "inputTokens": 100}));
        let snapshot = state.usage.total.as_ref().unwrap();
        assert_eq!(snapshot.context_used, Some(24_000));
        assert_eq!(snapshot.context_window, Some(512_000));
        assert_eq!(snapshot.input, Some(100));

        state.config.update(&options("gemini-3.5-flash-lite"));
        state.emit_options();
        assert_eq!(
            state.stored_context.as_ref().unwrap().after_generation,
            Some(10)
        );
        for snapshot in [&state.usage.last_turn, &state.usage.total] {
            let snapshot = snapshot.as_ref().unwrap();
            assert_eq!(snapshot.context_used, None);
            assert_eq!(snapshot.context_window, None);
        }
    }

    #[test]
    fn advertised_compact_command_emits_an_outcome_without_native_events() {
        for (reason, expected) in [
            (StopReason::EndTurn, CompactionOutcome::Completed),
            (StopReason::Cancelled, CompactionOutcome::Cancelled),
            (StopReason::Error, CompactionOutcome::Failed),
        ] {
            let (mut state, mut events) = autonomous_state();
            state.start_autonomous_turn();
            let turn = state.turn.as_mut().unwrap();
            turn.compaction_command = Some(CompactionCommand::AwaitingAdvertisement);
            let id = turn.id.clone();
            state.start_compaction_command();
            assert!(!std::iter::from_fn(|| events.try_recv().ok())
                .any(|event| { event == SessionEvent::compaction_progress(&id, true) }));
            state.set_commands(&json!([{ "name": "compact" }]));
            assert!(std::iter::from_fn(|| events.try_recv().ok())
                .any(|event| { event == SessionEvent::compaction_progress(&id, true) }));
            AcpSession::finish_prompt(&mut state, reason, None);
            let events: Vec<_> = std::iter::from_fn(|| events.try_recv().ok()).collect();
            assert!(events.contains(&SessionEvent::compaction_progress(&id, false)));
            assert!(events.iter().any(|event| matches!(event, SessionEvent::Item(draft)
                if matches!(draft.kind, ItemKind::Compaction { outcome, .. } if outcome == expected))));
        }
    }

    #[test]
    fn compaction_command_does_not_duplicate_native_results_or_plain_replies() {
        for native in [true, false] {
            let (mut state, mut events) = autonomous_state();
            state.start_autonomous_turn();
            state.turn.as_mut().unwrap().compaction_command =
                Some(CompactionCommand::AwaitingAdvertisement);
            state.set_commands(&json!([{ "name": "compact" }]));
            if native {
                state.update_compaction(&json!({
                    "sessionUpdate": "compaction_update", "compactionId": "native", "status": "completed"
                }));
            } else {
                state.message(
                    Role::Agent,
                    &json!({ "content": { "type": "text", "text": "Could not compact." } }),
                    "test",
                );
            }
            AcpSession::finish_prompt(&mut state, StopReason::EndTurn, None);
            let outcomes: Vec<_> = std::iter::from_fn(|| events.try_recv().ok())
                .filter_map(|event| match event {
                    SessionEvent::Item(draft)
                        if matches!(draft.kind, ItemKind::Compaction { .. }) =>
                    {
                        Some(draft.id)
                    }
                    _ => None,
                })
                .collect();
            assert_eq!(
                outcomes,
                if native {
                    vec!["compaction:native"]
                } else {
                    vec![]
                }
            );
        }
    }

    #[test]
    fn compaction_progress_requires_a_native_terminal_status() {
        let (mut state, mut events) = autonomous_state();
        for (status, outcome) in [
            ("completed", CompactionOutcome::Completed),
            ("failed", CompactionOutcome::Failed),
            ("cancelled", CompactionOutcome::Cancelled),
        ] {
            state.update_compaction(&json!({
                "sessionUpdate": "compaction_update", "compactionId": status, "status": "in_progress"
            }));
            let id = format!("compaction:{status}");
            assert_eq!(
                events.try_recv().unwrap(),
                SessionEvent::compaction_progress(&id, true)
            );
            state.update_compaction(&json!({
                "sessionUpdate": "compaction_summary_chunk", "compactionId": status,
                "content": {"type": "text", "text": "Retained context"}
            }));
            assert!(events.try_recv().is_err());
            state.update_compaction(&json!({
                "sessionUpdate": "compaction_update", "compactionId": status, "status": status
            }));
            assert_eq!(
                events.try_recv().unwrap(),
                SessionEvent::compaction_progress(&id, false)
            );
            let SessionEvent::Item(draft) = events.try_recv().unwrap() else {
                panic!("missing outcome")
            };
            assert_eq!(draft.id, id);
            assert!(
                matches!(draft.kind, ItemKind::Compaction { outcome: actual, detail: Some(_), .. } if actual == outcome)
            );
            assert!(events.try_recv().is_err());
        }
    }

    #[test]
    fn usage_outside_a_turn_moves_the_context_and_keeps_the_turn_counts() {
        let (mut state, _events) = autonomous_state();
        state.update_usage(&json!({ "used": 10, "size": 100 }));
        let last = state.usage.last_turn.as_mut().unwrap();
        assert_eq!(
            (last.context_used, last.context_window),
            (Some(10), Some(100))
        );
        last.input = Some(7);
        last.output = Some(3);
        state.update_usage(&json!({ "used": 20, "size": 200 }));
        let last = state.usage.last_turn.as_ref().unwrap();
        assert_eq!((last.input, last.output), (Some(7), Some(3)));
        assert_eq!(
            (last.context_used, last.context_window),
            (Some(20), Some(200))
        );
    }

    #[test]
    fn autonomous_settle_tracks_tools_and_usage_updates() {
        let (mut state, mut events) = autonomous_state();
        state.update_usage(&json!({ "used": 10, "size": 100 }));
        assert!(state.turn.is_none());
        assert!(matches!(events.try_recv().unwrap(), SessionEvent::Usage(_)));

        state.start_autonomous_turn();
        assert!(matches!(
            events.try_recv().unwrap(),
            SessionEvent::Status(ThreadStatus::Running)
        ));

        state.tool(
            &json!({ "toolCallId": "c1", "title": "Search", "status": "in_progress" }),
            true,
            "antigravity",
        );
        assert_eq!(state.schedule_autonomous_settle(Some("tool_call")), None);

        state.tool(
            &json!({ "toolCallId": "c1", "status": "completed" }),
            false,
            "antigravity",
        );
        let first = state
            .schedule_autonomous_settle(Some("tool_call_update"))
            .unwrap();
        assert_eq!(first.2, Duration::from_millis(100));

        state.message(
            Role::Agent,
            &json!({ "content": { "type": "text", "text": "Done." } }),
            "antigravity",
        );
        let second = state
            .schedule_autonomous_settle(Some("agent_message_chunk"))
            .unwrap();
        assert_eq!(second.2, Duration::from_millis(60));
        assert!(second.1 > first.1);

        state.update_usage(&json!({ "used": 20, "size": 100 }));
        let third = state
            .schedule_autonomous_settle(Some("usage_update"))
            .unwrap();
        assert_eq!(third.2, Duration::from_millis(20));

        // Mid-continuation tool after usage_update cancels reply_closed fast-settle.
        state.tool(
            &json!({ "toolCallId": "c2", "title": "Next", "status": "pending" }),
            true,
            "antigravity",
        );
        assert_eq!(state.schedule_autonomous_settle(Some("tool_call")), None);
        assert!(!state.turn.as_ref().unwrap().reply_closed);

        state.tool(
            &json!({ "toolCallId": "c2", "status": "completed" }),
            false,
            "antigravity",
        );
        state.message(
            Role::Agent,
            &json!({ "content": { "type": "text", "text": "Final." } }),
            "antigravity",
        );
        state.update_usage(&json!({ "used": 30, "size": 100 }));
        let fourth = state
            .schedule_autonomous_settle(Some("usage_update"))
            .unwrap();
        assert!(fourth.1 > third.1);

        AcpSession::finish_prompt(&mut state, StopReason::EndTurn, None);
        assert!(state.turn.is_none());
        let drained: Vec<_> = std::iter::from_fn(|| events.try_recv().ok()).collect();
        assert!(!drained
            .iter()
            .any(|event| matches!(event, SessionEvent::TurnConfirmed { .. })));
        assert!(drained.iter().any(|event| matches!(
            event,
            SessionEvent::Item(item) if matches!(&item.kind, ItemKind::AgentMessage { text, streaming: false } if text == "Final.")
        )));
        assert!(drained.iter().any(|event| matches!(
            event,
            SessionEvent::Item(item) if matches!(&item.kind, ItemKind::TurnEnd { stop_reason: StopReason::EndTurn, .. })
        )));
        assert!(matches!(
            drained.last(),
            Some(SessionEvent::Status(ThreadStatus::Idle))
        ));
    }

    #[test]
    fn acp_shared_native_id_keeps_thought_and_answer_separate() {
        let (mut state, mut events) = autonomous_state();
        state.replay = Some(Replay::default());
        for (role, text) in [
            (Role::Thought, "Thinking"),
            (Role::Agent, "First"),
            (Role::Thought, " again"),
            (Role::Agent, " answer"),
        ] {
            state.message(
                role,
                &json!({
                    "messageId": "dsh-message",
                    "content": {"type": "text", "text": text}
                }),
                "deepseek",
            );
        }
        state.end_message();
        let transcript = state.replay.take().unwrap().transcript;
        assert_eq!(transcript.items.len(), 2);
        let thought = &transcript.items[0];
        let answer = &transcript.items[1];
        assert_ne!(thought.id, answer.id);
        assert!(
            matches!(&thought.kind, ItemKind::Reasoning { text, streaming: false } if text == "Thinking again")
        );
        assert!(
            matches!(&answer.kind, ItemKind::AgentMessage { text, streaming: false } if text == "First answer")
        );
        let emitted: Vec<_> = std::iter::from_fn(|| events.try_recv().ok()).collect();
        assert!(emitted.iter().any(|event| matches!(event,
            SessionEvent::Item(item) if item == answer
        )));
    }

    #[test]
    fn replay_mode_never_starts_autonomous_turn() {
        let (mut state, _events) = autonomous_state();
        state.replay = Some(Replay::default());
        state.start_autonomous_turn();
        assert!(state.turn.is_none());
    }

    #[test]
    fn late_terminal_tool_update_and_dangling_usage_settle_safely() {
        let (mut state, _events) = autonomous_state();
        state.start_autonomous_turn();
        state.tool(
            &json!({ "toolCallId": "done", "title": "Read", "status": "completed" }),
            true,
            "antigravity",
        );
        AcpSession::finish_prompt(&mut state, StopReason::EndTurn, None);
        assert!(state.turn.is_none());
        assert!(state.is_late_terminal_tool_update(&json!({
            "toolCallId": "done",
            "status": "completed"
        })));
        assert!(!state.is_late_terminal_tool_update(&json!({
            "toolCallId": "new-tool",
            "status": "completed"
        })));

        state.start_autonomous_turn();
        state.tool(
            &json!({ "toolCallId": "dangling", "title": "Run", "status": "in_progress" }),
            true,
            "antigravity",
        );
        assert_eq!(state.schedule_autonomous_settle(Some("tool_call")), None);
        let fallback = state
            .schedule_autonomous_settle(Some("usage_update"))
            .unwrap();
        assert_eq!(fallback.2, Duration::from_millis(100));
    }

    #[test]
    fn antigravity_subagent_call_id_detection() {
        let parent = "3d0e95af-16a6-4541-abde-7284621e6a11";
        let child = "2b93c0c4-8b79-490f-a059-e9200f8a361e";
        assert!(is_antigravity_subagent_call_id(
            &format!("{child}:call_123"),
            parent
        ));
        assert!(!is_antigravity_subagent_call_id(
            &format!("{parent}:call_123"),
            parent
        ));
        assert!(!is_antigravity_subagent_call_id("call_123", parent));
        assert!(!is_antigravity_subagent_call_id(
            &format!("{child}:"),
            parent
        ));
        assert!(!is_antigravity_subagent_call_id(
            "not-a-uuid:call_123",
            parent
        ));
    }

    #[test]
    fn antigravity_subagent_tool_keeps_parent_message_and_turn_isolated() {
        let (mut state, mut events) = autonomous_state();
        state.antigravity = true;
        state.start_autonomous_turn();
        state.message(
            Role::Agent,
            &json!({ "content": { "type": "text", "text": "Parent reply" } }),
            "antigravity",
        );
        state.tool_update(
            &json!({
                "toolCallId": "2b93c0c4-8b79-490f-a059-e9200f8a361e:call_1",
                "title": "cargo check --tests",
                "status": "in_progress"
            }),
            true,
            "antigravity",
            true,
        );
        assert!(
            state.open.is_some(),
            "relayed subagent tool must not end streaming parent message"
        );
        assert!(
            state.turn.as_ref().unwrap().active_tools.is_empty(),
            "relayed subagent tool must not keep parent turn active"
        );
        let emitted: Vec<_> = std::iter::from_fn(|| events.try_recv().ok()).collect();
        assert!(emitted.iter().any(|event| matches!(
            event,
            SessionEvent::Item(item)
                if item.id == "tool:2b93c0c4-8b79-490f-a059-e9200f8a361e:call_1"
                    && item.turn_id.is_none()
        )));
    }
}
