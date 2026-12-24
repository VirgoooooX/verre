//! Direct Pi stdio JSONL transport; no ACP bridge, injected extension, or alternate runtime.
mod history;
mod question;

use crate::sessions::NATIVE_QUEUE_ID_PREFIX;
use history::{
    item, message_id, message_items, refresh_tool_display, stop_reason, str_at, tool, tool_id,
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, Weak,
    },
    time::{Duration, Instant},
};
use tokio::sync::oneshot;
use verre_agent_api::{
    async_trait,
    process::{Process, SpawnSpec},
    Agent, AgentError, AgentOptions, EventSink, ItemDraft, Result, Session, SessionEvent,
    SessionPage, StartRequest, Transcript, WireLog,
};
use verre_proto::{
    rpc::{AuthenticateResult, ErrorCode},
    AgentAuth, AgentCapabilities, AgentInfo, AgentKind, AuthState, CompactionOutcome,
    ConfigCategory, ConfigChoice, ConfigOption, ContentBlock, InteractionRequest, ItemKind,
    NoticeLevel, PermissionOption, PermissionOptionKind, Question, QuestionChoice, QueuedMessage,
    RequestBody, RequestResolution, SlashCommand, StopReason, ThreadStatus, TokenUsage, ToolCall,
    ToolStatus,
};

const DEADLINE: Duration = Duration::from_secs(45);
const COMPACTION_DEADLINE: Duration = Duration::from_secs(300);
static NEXT_COMPACTION: AtomicU64 = AtomicU64::new(1);

fn compaction_id() -> String {
    format!(
        "pi-compaction:{}",
        NEXT_COMPACTION.fetch_add(1, Ordering::Relaxed)
    )
}

fn protocol_error(error: impl std::fmt::Display) -> AgentError {
    AgentError::new(ErrorCode::Internal, error.to_string())
}
fn unavailable(error: impl std::fmt::Display) -> AgentError {
    AgentError::new(ErrorCode::AgentUnavailable, error.to_string())
}
fn bad(message: impl Into<String>) -> AgentError {
    AgentError::new(ErrorCode::BadRequest, message)
}
/// Pi's native queue tracks plain text per bucket; expose it as Verre queue entries.
fn native_queue(record: &Value) -> Vec<QueuedMessage> {
    let mut messages = Vec::new();
    for (bucket, key) in [("s", "steering"), ("f", "followUp")] {
        let Some(items) = record[key].as_array() else {
            continue;
        };
        for (index, item) in items.iter().enumerate() {
            let Some(text) = item.as_str() else {
                continue;
            };
            messages.push(QueuedMessage {
                id: format!("{NATIVE_QUEUE_ID_PREFIX}{bucket}:{index}"),
                content: vec![ContentBlock::Text { text: text.into() }],
            });
        }
    }
    messages
}
fn safe_log(line: &str) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(line) else {
        return true;
    };
    !(value["type"] == "response"
        && matches!(
            value["command"].as_str(),
            Some("get_available_models" | "get_state" | "get_commands" | "get_session_stats")
        ))
}

fn add_message_usage(total: &mut Option<TokenUsage>, usage: &Value) {
    let read = usage["cacheRead"].as_u64();
    let write = usage["cacheWrite"].as_u64();
    let output = usage["output"].as_u64();
    let input = usage["input"]
        .as_u64()
        .zip(read)
        .zip(write)
        .and_then(|((input, read), write)| input.checked_add(read)?.checked_add(write));
    let mut next = TokenUsage {
        input,
        output,
        cached_input: read,
        reasoning: usage["reasoning"].as_u64(),
        ..TokenUsage::default()
    };
    if let Some(previous) = total.as_ref() {
        let add = |left: Option<u64>, right: Option<u64>| left?.checked_add(right?);
        next.input = add(previous.input, next.input);
        next.output = add(previous.output, next.output);
        next.cached_input = add(previous.cached_input, next.cached_input);
        next.reasoning = add(previous.reasoning, next.reasoning);
    }
    *total = Some(next);
}

/// Pi reports the live context estimate only through `get_session_stats`;
/// per-message usage never carries the window size.
fn context_usage(stats: &Value) -> Option<(u64, u64)> {
    let context = &stats["contextUsage"];
    Some((
        context["tokens"].as_u64()?,
        context["contextWindow"]
            .as_u64()
            .filter(|&window| window > 0)?,
    ))
}

struct PendingDialog {
    request: InteractionRequest,
    method: String,
    route: Option<question::Route>,
}

struct CustomAnswer {
    request_id: String,
    resolution: RequestResolution,
    title: String,
    text: String,
    result: oneshot::Sender<Result<()>>,
}
#[derive(Default)]
struct Live {
    turn: Option<String>,
    message: Option<String>,
    started: Option<Instant>,
    reason: Option<StopReason>,
    context_request: Option<String>,
    turn_usage: Option<TokenUsage>,
    text_started: bool,
    thinking_started: bool,
    tools: HashMap<String, ToolCall>,
    dialogs: HashMap<String, PendingDialog>,
    custom_answer: Option<CustomAnswer>,
    auto_compaction: Option<String>,
    manual_compaction: Option<String>,
}
type Reply = oneshot::Sender<Result<Value>>;
struct Rpc {
    process: Process,
    log: Arc<WireLog>,
    next: AtomicU64,
    pending: Mutex<HashMap<String, Reply>>,
    live: Mutex<Live>,
    responses: tokio::sync::Mutex<()>,
    sink: Option<EventSink>,
}
impl Rpc {
    fn launch(
        mut spec: SpawnSpec,
        cwd: &Path,
        file: Option<&Path>,
        ephemeral: bool,
        sink: Option<EventSink>,
    ) -> Result<Arc<Self>> {
        spec.cwd = Some(cwd.to_owned());
        spec.args.extend(["--mode".into(), "rpc".into()]);
        if let Some(file) = file {
            spec.args
                .extend(["--session".into(), file.as_os_str().to_owned()]);
        }
        if ephemeral {
            spec.args.push("--no-session".into());
        }
        let log = Arc::new(WireLog::default().with_filter(safe_log));
        let (process, mut stdout) = Process::spawn(spec, log.clone()).map_err(unavailable)?;
        let rpc = Arc::new(Self {
            process,
            log,
            next: AtomicU64::new(1),
            pending: Mutex::new(HashMap::new()),
            live: Mutex::new(Live::default()),
            responses: tokio::sync::Mutex::new(()),
            sink,
        });
        let weak = Arc::downgrade(&rpc);
        tokio::spawn(async move {
            while let Some(line) = stdout.recv().await {
                let Some(rpc) = weak.upgrade() else { break };
                let Ok(line) = line else { break };
                let Ok(record) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                rpc.on_record(record).await;
            }
            if let Some(rpc) = weak.upgrade() {
                rpc.pending.lock().unwrap().clear();
                rpc.emit(SessionEvent::Closed {
                    error: if rpc.process.has_exited() {
                        Some("Pi RPC process exited".into())
                    } else {
                        None
                    },
                });
            }
        });
        Ok(rpc)
    }
    fn emit(&self, event: SessionEvent) {
        if let Some(sink) = &self.sink {
            let _ = sink.send(event);
        }
    }
    fn id(&self) -> String {
        format!("verre-{}", self.next.fetch_add(1, Ordering::Relaxed))
    }
    async fn write(&self, value: &Value) -> Result<()> {
        self.process
            .send_line(value.to_string())
            .await
            .map_err(protocol_error)
    }
    async fn request(&self, value: Value) -> Result<Value> {
        self.request_with_deadline(value, DEADLINE).await
    }

    async fn request_with_deadline(&self, mut value: Value, deadline: Duration) -> Result<Value> {
        let id = self.id();
        value["id"] = json!(id);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id.clone(), tx);
        if let Err(error) = self.write(&value).await {
            self.pending.lock().unwrap().remove(&id);
            return Err(error);
        }
        let result = tokio::time::timeout(deadline, rx).await;
        self.pending.lock().unwrap().remove(&id);
        match result {
            Ok(Ok(reply)) => reply,
            Ok(Err(_)) => Err(unavailable("Pi RPC disconnected")),
            Err(_) => Err(protocol_error("Pi RPC response timed out")),
        }
    }
    async fn on_record(&self, record: Value) {
        match record["type"].as_str() {
            Some("response") => {
                let response = if record["success"] == true {
                    Ok(record.get("data").cloned().unwrap_or(Value::Null))
                } else {
                    Err(protocol_error(
                        str_at(&record, "error").unwrap_or("Pi command rejected"),
                    ))
                };
                if record["command"] == "get_session_stats" {
                    self.merge_context_usage(str_at(&record, "id"), response.as_ref().ok());
                }
                let pending =
                    str_at(&record, "id").and_then(|id| self.pending.lock().unwrap().remove(id));
                if let Some(tx) = pending {
                    let _ = tx.send(response);
                    return;
                }
                if record["command"] == "prompt" {
                    match response {
                        Err(error) => {
                            self.notice("prompt-error", NoticeLevel::Error, error.message);
                            self.settle(false, Some(StopReason::Error));
                            self.emit(SessionEvent::Status(ThreadStatus::Error));
                        }
                        Ok(data)
                            if data["disposition"] == "handled"
                                && self.live.lock().unwrap().turn.is_none() =>
                        {
                            self.emit(SessionEvent::Status(ThreadStatus::Idle));
                        }
                        _ => {}
                    }
                }
            }
            Some("extension_ui_request") => self.dialog(record).await,
            Some("compaction_start" | "auto_compaction_start") if record["reason"] != "manual" => {
                let mut live = self.live.lock().unwrap();
                let id = live.auto_compaction.get_or_insert_with(compaction_id);
                self.emit(SessionEvent::compaction_progress(id.as_str(), true));
            }
            Some("compaction_end" | "auto_compaction_end") => {
                let mut live = self.live.lock().unwrap();
                let manual = record["reason"] == "manual";
                let error = str_at(&record, "errorMessage").map(str::to_owned);
                let outcome = if record["aborted"] == true {
                    Some(CompactionOutcome::Cancelled)
                } else if error.is_some() {
                    Some(CompactionOutcome::Failed)
                } else if record["result"].is_object() {
                    Some(CompactionOutcome::Completed)
                } else {
                    None
                };
                let id = if manual {
                    if outcome.is_none() {
                        return;
                    }
                    let Some(id) = live.manual_compaction.take() else {
                        return;
                    };
                    id
                } else {
                    live.auto_compaction.take().unwrap_or_else(compaction_id)
                };
                if outcome == Some(CompactionOutcome::Completed) {
                    self.invalidate_context(&mut live);
                }
                self.finish_compaction(id, live.turn.as_deref(), outcome, error);
            }
            Some("agent_start") => {
                let mut live = self.live.lock().unwrap();
                live.started.get_or_insert_with(Instant::now);
                self.emit(SessionEvent::Status(ThreadStatus::Running));
            }
            Some("message_start") => {
                let message = &record["message"];
                let mut live = self.live.lock().unwrap();
                match message["role"].as_str() {
                    Some("user") => {
                        live.turn = Some(message_id(message));
                        live.reason = None;
                        live.started.get_or_insert_with(Instant::now);
                    }
                    Some("assistant") => {
                        live.message = Some(message_id(message));
                        live.text_started = false;
                        live.thinking_started = false;
                    }
                    _ => {}
                }
            }
            Some("message_update") => {
                let update = &record["assistantMessageEvent"];
                let Some(delta) = str_at(update, "delta") else {
                    return;
                };
                let mut live = self.live.lock().unwrap();
                let Some(base) = live.message.clone() else {
                    return;
                };
                let turn = live.turn.clone();
                let (id, first, kind) = match update["type"].as_str() {
                    Some("text_delta") => {
                        let first = !live.text_started;
                        live.text_started = true;
                        (
                            format!("{base}:text"),
                            first,
                            ItemKind::AgentMessage {
                                text: String::new(),
                                streaming: true,
                            },
                        )
                    }
                    Some("thinking_delta") => {
                        let first = !live.thinking_started;
                        live.thinking_started = true;
                        (
                            format!("{base}:reasoning"),
                            first,
                            ItemKind::Reasoning {
                                text: String::new(),
                                streaming: true,
                            },
                        )
                    }
                    _ => return,
                };
                if first {
                    self.emit(SessionEvent::Item(item(
                        id.clone(),
                        turn.as_deref(),
                        Some(crate::now()),
                        kind,
                    )));
                }
                self.emit(SessionEvent::TextDelta {
                    item_id: id,
                    delta: delta.into(),
                });
            }
            Some("message_end") => {
                let message = &record["message"];
                let mut live = self.live.lock().unwrap();
                for draft in message_items(message, live.turn.as_deref()) {
                    self.emit(SessionEvent::Item(draft));
                }
                if message["role"] == "assistant" {
                    live.reason = Some(stop_reason(message));
                    let usage = &message["usage"];
                    add_message_usage(&mut live.turn_usage, usage);
                    live.message = None;
                }
            }
            Some("tool_execution_start" | "tool_execution_update" | "tool_execution_end") => {
                let Some(call_id) = str_at(&record, "toolCallId") else {
                    return;
                };
                let name = str_at(&record, "toolName").unwrap_or("tool");
                let mut live = self.live.lock().unwrap();
                let mut value = live.tools.get(call_id).cloned().unwrap_or_else(|| {
                    tool(
                        call_id,
                        name,
                        ToolStatus::InProgress,
                        record.get("args").cloned(),
                        None,
                    )
                });
                if let Some(args) = record.get("args") {
                    value.input = Some(args.clone());
                }
                if let Some(result) = record.get("partialResult") {
                    value.output = Some(result.clone());
                }
                if record["type"] == "tool_execution_end" {
                    value.status = if record["isError"] == true {
                        ToolStatus::Failed
                    } else {
                        ToolStatus::Completed
                    };
                    value.output = record.get("result").cloned();
                    refresh_tool_display(&mut value);
                    live.tools.remove(call_id);
                } else {
                    refresh_tool_display(&mut value);
                    live.tools.insert(call_id.into(), value.clone());
                }
                self.emit(SessionEvent::Item(item(
                    tool_id(call_id),
                    live.turn.as_deref(),
                    Some(crate::now()),
                    ItemKind::ToolCall(value),
                )));
            }
            Some("agent_settled") => {
                self.settle(record["aborted"] == true, None);
                self.refresh_context_usage().await;
            }
            Some("queue_update") => self.emit(SessionEvent::Queue(native_queue(&record))),
            _ => {}
        }
    }
    fn notice(&self, key: &str, level: NoticeLevel, text: String) {
        let turn = self.live.lock().unwrap().turn.clone();
        self.emit(SessionEvent::Item(item(
            format!("pi-{key}:{}", self.id()),
            turn.as_deref(),
            Some(crate::now()),
            ItemKind::Notice {
                level,
                text,
                detail: None,
            },
        )));
    }

    fn finish_compaction(
        &self,
        id: String,
        turn: Option<&str>,
        outcome: Option<CompactionOutcome>,
        error: Option<String>,
    ) {
        self.emit(SessionEvent::compaction_progress(id.as_str(), false));
        if let Some(outcome) = outcome {
            self.emit(SessionEvent::Item(item(
                id,
                turn,
                Some(crate::now()),
                ItemKind::Compaction {
                    outcome,
                    error,
                    detail: None,
                },
            )));
        }
    }
    fn settle(&self, aborted: bool, forced: Option<StopReason>) {
        let mut live = self.live.lock().unwrap();
        live.custom_answer = None;
        for (id, mut dialog) in live.dialogs.drain() {
            dialog.request.resolution = Some(RequestResolution::Cancelled);
            self.emit(SessionEvent::Item(item(
                format!("pi-request:{id}"),
                None,
                Some(crate::now()),
                ItemKind::Request(dialog.request),
            )));
        }
        if let Some(turn) = live.turn.take() {
            let reason = forced.unwrap_or_else(|| {
                if aborted {
                    StopReason::Cancelled
                } else {
                    live.reason.take().unwrap_or(StopReason::EndTurn)
                }
            });
            let duration = live.started.take().map(|t| t.elapsed().as_millis() as u64);
            let end = ItemDraft::turn_end(
                &turn,
                reason,
                Some(crate::now()),
                duration,
                live.turn_usage.take(),
            );
            let id = end.id.clone();
            self.emit(SessionEvent::Item(end));
            self.emit(SessionEvent::TurnConfirmed { end_item_id: id });
        }
        live.started = None;
        live.turn_usage = None;
        live.message = None;
        live.reason = None;
        live.tools.clear();
        self.emit(SessionEvent::Status(ThreadStatus::Idle));
    }
    async fn dialog(&self, record: Value) {
        let Some(id) = str_at(&record, "id") else {
            return;
        };
        let method = str_at(&record, "method").unwrap_or("");
        let title = str_at(&record, "title")
            .or_else(|| str_at(&record, "message"))
            .unwrap_or("Pi extension");
        if method == "notify" {
            self.notice(
                "notify",
                NoticeLevel::Info,
                str_at(&record, "message").unwrap_or(title).into(),
            );
            return;
        }
        if method == "setTitle" {
            self.emit(SessionEvent::Title(title.into()));
            return;
        }
        if !matches!(method, "select" | "confirm" | "input" | "editor") {
            return;
        }
        if self.sink.is_none() {
            let _ = self
                .write(&json!({"type":"extension_ui_response","id":id,"cancelled":true}))
                .await;
            return;
        }
        let custom_answer = {
            let mut live = self.live.lock().unwrap();
            if method == "input"
                && live
                    .custom_answer
                    .as_ref()
                    .is_some_and(|answer| title.starts_with(&answer.title))
            {
                live.custom_answer.take()
            } else {
                None
            }
        };
        if let Some(answer) = custom_answer {
            let result = self
                .write(&json!({"type":"extension_ui_response","id":id,"value":answer.text}))
                .await;
            if result.is_ok() {
                self.resolve_dialog(&answer.request_id, answer.resolution);
            }
            let _ = answer.result.send(result);
            return;
        }
        let mut live = self.live.lock().unwrap();
        let matched = live.tools.values().find_map(|tool| {
            if tool.name.as_deref() != Some("ask_user_question") {
                return None;
            }
            question::match_question(id, method, title, &record, tool.input.as_ref()?)
        });
        let mut route = None;
        let mut request_title = title.to_owned();
        let body = if let Some((question, mapping)) = matched {
            route = Some(mapping);
            request_title = question.text.clone();
            RequestBody::Questions {
                questions: vec![question],
            }
        } else if method == "confirm" {
            RequestBody::Permission {
                options: vec![
                    PermissionOption {
                        id: "yes".into(),
                        label: "Yes".into(),
                        kind: PermissionOptionKind::AllowOnce,
                    },
                    PermissionOption {
                        id: "no".into(),
                        label: "No".into(),
                        kind: PermissionOptionKind::RejectOnce,
                    },
                ],
            }
        } else {
            let choices = record["options"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|v| v.as_str())
                .map(|label| QuestionChoice {
                    label: label.into(),
                    description: None,
                    preview: None,
                })
                .collect();
            RequestBody::Questions {
                questions: vec![Question {
                    id: id.into(),
                    header: None,
                    text: title.into(),
                    choices,
                    multi_select: false,
                    allow_free_text: method != "select",
                    required: true,
                }],
            }
        };
        let request = InteractionRequest {
            request_id: id.into(),
            call_id: None,
            title: request_title,
            detail: str_at(&record, "message").map(str::to_owned),
            body,
            blocking: true,
            expires_at: None,
            resolution: None,
        };
        live.dialogs.insert(
            id.into(),
            PendingDialog {
                request: request.clone(),
                method: method.into(),
                route,
            },
        );
        self.emit(SessionEvent::Item(item(
            format!("pi-request:{id}"),
            live.turn.as_deref(),
            Some(crate::now()),
            ItemKind::Request(request),
        )));
        self.emit(SessionEvent::Status(ThreadStatus::AwaitingInput));
    }
    async fn respond(&self, id: &str, resolution: RequestResolution) -> Result<()> {
        let _response = self.responses.lock().await;
        let mut value = json!({"type":"extension_ui_response","id":id});
        let mut follow_up = None;
        {
            let mut live = self.live.lock().unwrap();
            let dialog = live
                .dialogs
                .get(id)
                .ok_or_else(|| bad("Pi extension request is no longer pending"))?;
            match (&resolution, &dialog.request.body) {
                (RequestResolution::Cancelled, _) => value["cancelled"] = json!(true),
                (RequestResolution::Selected { option_id }, RequestBody::Permission { .. })
                    if matches!(option_id.as_str(), "yes" | "no") =>
                {
                    value["confirmed"] = json!(option_id == "yes");
                }
                (RequestResolution::Answered { answers }, RequestBody::Questions { questions }) => {
                    let answers = answers.get(id).map(Vec::as_slice).unwrap_or_default();
                    let question = &questions[0];
                    match &dialog.route {
                        Some(question::Route::Multiple) => {
                            value["value"] = json!(question::multiple_answer(question, answers));
                        }
                        Some(question::Route::Select {
                            lines,
                            custom,
                            follow_up: title,
                        }) => {
                            let [answer] = answers else {
                                return Err(bad("Expected one Pi answer"));
                            };
                            if let Some(index) = question
                                .choices
                                .iter()
                                .position(|choice| &choice.label == answer)
                            {
                                value["value"] = json!(lines[index]);
                            } else if !answer.trim().is_empty() {
                                if live.custom_answer.is_some() {
                                    return Err(bad("Pi is still opening the answer field"));
                                }
                                let (result, reply) = oneshot::channel();
                                value["value"] = json!(custom);
                                let pending = CustomAnswer {
                                    request_id: id.into(),
                                    resolution: resolution.clone(),
                                    title: title.clone(),
                                    text: answer.clone(),
                                    result,
                                };
                                live.custom_answer = Some(pending);
                                follow_up = Some(reply);
                            } else {
                                return Err(bad("Missing extension answer"));
                            }
                        }
                        None => {
                            let [answer] = answers else {
                                return Err(bad("Expected one Pi answer"));
                            };
                            if dialog.method == "select"
                                && !question
                                    .choices
                                    .iter()
                                    .any(|choice| &choice.label == answer)
                            {
                                return Err(bad("Invalid Pi extension choice"));
                            }
                            value["value"] = json!(answer);
                        }
                    }
                }
                _ => return Err(bad("Invalid Pi extension answer")),
            }
        }
        if let Err(error) = self.write(&value).await {
            if follow_up.is_some() {
                self.live.lock().unwrap().custom_answer = None;
            }
            return Err(error);
        }
        if let Some(reply) = follow_up {
            return tokio::time::timeout(DEADLINE, reply)
                .await
                .map_err(|_| bad("Pi did not open the answer field"))?
                .map_err(|_| bad("Pi closed the answer field"))?;
        }
        self.resolve_dialog(id, resolution);
        Ok(())
    }

    fn resolve_dialog(&self, id: &str, resolution: RequestResolution) {
        let mut live = self.live.lock().unwrap();
        if let Some(mut dialog) = live.dialogs.remove(id) {
            dialog.request.resolution = Some(resolution);
            self.emit(SessionEvent::Item(item(
                format!("pi-request:{id}"),
                live.turn.as_deref(),
                Some(crate::now()),
                ItemKind::Request(dialog.request),
            )));
        }
        if live.dialogs.is_empty() {
            self.emit(SessionEvent::Status(if live.turn.is_some() {
                ThreadStatus::Running
            } else {
                ThreadStatus::Idle
            }));
        }
    }
    async fn state(&self) -> Result<Value> {
        self.request(json!({"type":"get_state"})).await
    }
    /// Only writes the request: this runs on the stdout reader task, which
    /// must stay free to deliver the reply that `on_record` merges.
    async fn refresh_context_usage(&self) {
        let id = self.id();
        self.live.lock().unwrap().context_request = Some(id.clone());
        if self
            .write(&json!({"id": id, "type": "get_session_stats"}))
            .await
            .is_err()
        {
            self.merge_context_usage(Some(&id), None);
        }
    }
    fn merge_context_usage(&self, id: Option<&str>, data: Option<&Value>) {
        let mut live = self.live.lock().unwrap();
        if id.is_some() && id == live.context_request.as_deref() {
            live.context_request = None;
            self.emit(SessionEvent::ContextUsage(data.and_then(context_usage)));
        }
    }

    fn invalidate_context(&self, live: &mut Live) {
        live.context_request = None;
        self.emit(SessionEvent::ContextUsage(None));
    }
    async fn option(&self, id: &str, value: &str) -> Result<()> {
        let command = match id {
            "model" => {
                let (provider, model) = value
                    .split_once('/')
                    .ok_or_else(|| bad("Expected provider/model"))?;
                json!({"type":"set_model","provider":provider,"modelId":model})
            }
            "thinking" => json!({"type":"set_thinking_level","level":value}),
            _ => return Err(bad("Unknown Pi option")),
        };
        self.request(command).await.map(|_| ())
    }
    async fn options(&self) -> Result<AgentOptions> {
        let state = self.state().await?;
        let models = self.request(json!({"type":"get_available_models"})).await?;
        let levels = self
            .request(json!({"type":"get_available_thinking_levels"}))
            .await?;
        let commands = self.request(json!({"type":"get_commands"})).await?;
        let choice = |value: String, name: String| ConfigChoice {
            value,
            name,
            description: None,
            group: None,
            danger: false,
        };
        let mut options = Vec::new();
        let model_key = |model: &Value| {
            Some(format!(
                "{}/{}",
                str_at(model, "provider")?,
                str_at(model, "id")?
            ))
        };
        if let Some(current) = model_key(&state["model"]) {
            let choices = models["models"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|model| {
                    let value = model_key(model)?;
                    let mut c = choice(
                        value.clone(),
                        str_at(model, "name").unwrap_or(&value).into(),
                    );
                    c.group = str_at(model, "provider").map(str::to_owned);
                    Some(c)
                })
                .collect();
            options.push(ConfigOption {
                id: "model".into(),
                name: "Model".into(),
                description: None,
                category: ConfigCategory::Model,
                current_value: current,
                choices,
            });
        }
        if let Some(current) = str_at(&state, "thinkingLevel") {
            let choices = levels["levels"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|v| v.as_str())
                .map(|v| choice(v.into(), v.into()))
                .collect();
            options.push(ConfigOption {
                id: "thinking".into(),
                name: "Thinking".into(),
                description: None,
                category: ConfigCategory::ThoughtLevel,
                current_value: current.into(),
                choices,
            });
        }
        let commands = commands["commands"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|command| {
                Some(SlashCommand {
                    native: None,
                    name: str_at(command, "name")?.into(),
                    description: str_at(command, "description").map(str::to_owned),
                    input_hint: None,
                })
            })
            .collect();
        Ok(AgentOptions { options, commands })
    }
    async fn prompt(&self, blocks: Vec<ContentBlock>, during_turn: bool) -> Result<()> {
        let mut command = pi_prompt(blocks)?;
        if during_turn {
            return self.request(command).await.map(|_| ());
        }
        self.process.begin_user_work();
        self.emit(SessionEvent::Status(ThreadStatus::Running));
        command["id"] = json!(self.id());
        // A prompt may be blocked by an extension dialog. Return after the write so the core
        // can attach the event sink before waiting on the native response.
        self.write(&command).await
    }
}

/// A native Pi prompt; uploaded images are resolved for the sending device before this boundary.
fn pi_prompt(blocks: Vec<ContentBlock>) -> Result<Value> {
    let mut text = Vec::new();
    let mut images = Vec::new();
    for block in blocks {
        match block {
            ContentBlock::Text { text: s } => text.push(s),
            ContentBlock::File { path, .. } => text.push(format!("@{path}")),
            ContentBlock::Image {
                mime_type,
                data: Some(data),
                ..
            } => images.push(json!({"type":"image","mimeType":mime_type,"data":data})),
            ContentBlock::Image { .. } => return Err(bad("Pi requires inline image data")),
        }
    }
    Ok(json!({
        "type":"prompt","message":text.join("\n"),"images":images,"streamingBehavior":"steer"
    }))
}

pub(crate) struct PiAgent {
    spec: Option<SpawnSpec>,
    root: PathBuf,
    sessions: Mutex<Vec<Weak<PiSession>>>,
}
impl PiAgent {
    pub(crate) fn new(spec: Option<SpawnSpec>, root: PathBuf) -> Self {
        Self {
            spec,
            root,
            sessions: Mutex::new(Vec::new()),
        }
    }
    fn spec(&self) -> Result<SpawnSpec> {
        self.spec
            .clone()
            .ok_or_else(|| unavailable("Install the native Pi CLI first"))
    }
    async fn open(
        &self,
        cwd: &Path,
        file: Option<&Path>,
        sink: EventSink,
        selected: &BTreeMap<String, String>,
    ) -> Result<Arc<PiSession>> {
        let rpc = Rpc::launch(self.spec()?, cwd, file, false, Some(sink))?;
        self.register(rpc, selected).await
    }
    async fn register(
        &self,
        rpc: Arc<Rpc>,
        selected: &BTreeMap<String, String>,
    ) -> Result<Arc<PiSession>> {
        let state = rpc.state().await?;
        let id = str_at(&state, "sessionId")
            .filter(|id| !id.is_empty())
            .ok_or_else(|| protocol_error("Pi did not return a native session ID"))?
            .to_owned();
        if let Some(value) = selected.get("model") {
            rpc.option("model", value).await?;
        }
        if let Some(value) = selected.get("thinking") {
            rpc.option("thinking", value).await?;
        }
        let options = rpc.options().await?;
        rpc.refresh_context_usage().await;
        let session = Arc::new(PiSession {
            id,
            rpc,
            options: Mutex::new(options),
        });
        let mut sessions = self.sessions.lock().unwrap();
        sessions.retain(|s| s.strong_count() > 0);
        sessions.push(Arc::downgrade(&session));
        Ok(session)
    }
    async fn version(&self) -> Option<String> {
        let mut spec = self.spec.clone()?;
        spec.args = vec!["--version".into()];
        let (process, mut stdout) = Process::spawn(spec, Arc::new(WireLog::new(1024))).ok()?;
        let result = tokio::time::timeout(Duration::from_secs(8), stdout.recv())
            .await
            .ok()
            .flatten()
            .and_then(|r| r.ok());
        let _ = process.stop().await;
        result
            .map(|v| v.trim().to_owned())
            .filter(|s| !s.is_empty())
    }
}
#[async_trait]
impl Agent for PiAgent {
    fn id(&self) -> &str {
        "pi"
    }
    fn snapshot(&self) -> Option<AgentInfo> {
        let installed = self.spec.is_some();
        Some(AgentInfo {
            id: "pi".into(),
            name: "Pi".into(),
            kind: AgentKind::Pi,
            installed,
            path: self
                .spec
                .as_ref()
                .map(|s| s.program.to_string_lossy().into_owned()),
            version: None,
            auth: AgentAuth {
                state: AuthState::Unknown,
                methods: vec![],
                account: None,
                provider: None,
                endpoint: None,
            },
            capabilities: AgentCapabilities {
                image_input: true,
                mid_turn_input: true,
                resume: true,
                list_sessions: true,
                fork: verre_proto::ForkCapabilities {
                    whole: true,
                    at_turn: true,
                },
                manual_compaction: true,
                ..Default::default()
            },
            error: if installed {
                None
            } else {
                Some("Native Pi CLI not found".into())
            },
            rate_limits: vec![],
            rate_limits_updated_at: None,
            rate_limits_source: None,
            rate_limits_external: false,
        })
    }
    async fn info(&self) -> AgentInfo {
        let mut info = self.snapshot().unwrap();
        if info.installed {
            info.version = self.version().await;
        }
        info
    }
    async fn authenticate(&self, _: &str) -> Result<AuthenticateResult> {
        Ok(AuthenticateResult {
            message: Some("Use the native Pi CLI to sign in or configure a model provider.".into()),
            url: None,
            code: None,
        })
    }
    fn options_need_session(&self) -> bool {
        true
    }
    async fn options(
        &self,
        cwd: Option<&Path>,
        selected: &BTreeMap<String, String>,
    ) -> Result<AgentOptions> {
        let directory = cwd
            .map(Path::to_owned)
            .or_else(std::env::home_dir)
            .ok_or_else(|| bad("No working directory"))?;
        let rpc = Rpc::launch(self.spec()?, &directory, None, true, None)?;
        if let Some(v) = selected.get("model") {
            rpc.option("model", v).await?;
        }
        if let Some(v) = selected.get("thinking") {
            rpc.option("thinking", v).await?;
        }
        let result = rpc.options().await;
        let _ = rpc.process.stop().await;
        result
    }
    async fn list(&self, _: Option<String>) -> Result<SessionPage> {
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || history::list(&root))
            .await
            .map_err(protocol_error)
    }
    async fn list_without_runtime(&self) -> Result<Option<SessionPage>> {
        self.list(None).await.map(Some)
    }
    async fn read(&self, id: &str, _: Option<&Path>) -> Result<Transcript> {
        let root = self.root.clone();
        let id = id.to_owned();
        tokio::task::spawn_blocking(move || history::read(&root, &id))
            .await
            .map_err(protocol_error)?
    }
    async fn read_without_runtime(&self, id: &str) -> Result<Option<Transcript>> {
        self.read(id, None).await.map(Some)
    }
    async fn start(&self, req: StartRequest, sink: EventSink) -> Result<Arc<dyn Session>> {
        let session = req
            .gate
            .unless_cancelled(self.open(&req.cwd, None, sink, &req.options))
            .await?;
        if let Err(error) = req.gate.commit() {
            session.detach().await;
            return Err(error);
        }
        session.send(req.content).await?;
        Ok(session)
    }
    async fn attach(
        &self,
        id: &str,
        cwd: Option<&Path>,
        sink: EventSink,
    ) -> Result<Arc<dyn Session>> {
        self.attach_with_options(id, cwd, BTreeMap::new(), sink)
            .await
    }
    async fn attach_with_options(
        &self,
        id: &str,
        cwd: Option<&Path>,
        options: BTreeMap<String, String>,
        sink: EventSink,
    ) -> Result<Arc<dyn Session>> {
        let root = self.root.clone();
        let locate_id = id.to_owned();
        let file = tokio::task::spawn_blocking(move || history::locate(&root, &locate_id))
            .await
            .map_err(protocol_error)??;
        let directory = cwd.ok_or_else(|| bad("Pi session workspace is missing"))?;
        let session = self.open(directory, Some(&file), sink, &options).await?;
        if session.id != id {
            session.detach().await;
            return Err(protocol_error("Pi resumed a different native session"));
        }
        Ok(session)
    }
    async fn fork(
        &self,
        id: &str,
        cwd: Option<&Path>,
        turn_id: Option<&str>,
        sink: EventSink,
    ) -> Result<Arc<dyn Session>> {
        let directory = cwd.ok_or_else(|| bad("Pi session workspace is missing"))?;
        let root = self.root.clone();
        let locate_id = id.to_owned();
        let checkpoint = turn_id.map(str::to_owned);
        let (file, next_user) = tokio::task::spawn_blocking(move || -> Result<_> {
            let file = history::locate(&root, &locate_id)?;
            let next_user = match checkpoint {
                Some(turn) => history::user_entry_after_turn(&file, &turn)?,
                None => None,
            };
            Ok((file, next_user))
        })
        .await
        .map_err(protocol_error)??;
        let rpc = Rpc::launch(self.spec()?, directory, Some(&file), false, Some(sink))?;
        let command = match next_user {
            Some(entry_id) => json!({"type":"fork", "entryId":entry_id}),
            None => json!({"type":"clone"}),
        };
        if rpc.request(command).await?["cancelled"] == true {
            return Err(bad("Pi cancelled the fork"));
        }
        Ok(self.register(rpc, &BTreeMap::new()).await?)
    }
    async fn shutdown(&self) {
        let sessions: Vec<_> = self
            .sessions
            .lock()
            .unwrap()
            .iter()
            .filter_map(Weak::upgrade)
            .collect();
        for session in sessions {
            session.detach().await;
        }
    }
}
struct PiSession {
    id: String,
    rpc: Arc<Rpc>,
    options: Mutex<AgentOptions>,
}
#[async_trait]
impl Session for PiSession {
    fn native_id(&self) -> &str {
        &self.id
    }
    fn initial_options(&self) -> Option<AgentOptions> {
        Some(self.options.lock().unwrap().clone())
    }
    fn current_options(&self) -> Option<Vec<ConfigOption>> {
        Some(self.options.lock().unwrap().options.clone())
    }
    async fn send(&self, content: Vec<ContentBlock>) -> Result<()> {
        self.rpc.prompt(content, false).await
    }
    async fn send_during_turn(&self, content: Vec<ContentBlock>) -> Result<()> {
        self.rpc.prompt(content, true).await
    }
    async fn interrupt(&self) -> Result<()> {
        self.rpc.request(json!({"type":"clear_queue"})).await?;
        self.rpc.request(json!({"type":"abort"})).await.map(|_| ())
    }
    async fn compact(&self, instructions: &str) -> Result<()> {
        let mut command = json!({"type":"compact"});
        if !instructions.is_empty() {
            command["customInstructions"] = json!(instructions);
        }
        let id = compaction_id();
        {
            let mut live = self.rpc.live.lock().unwrap();
            if live.manual_compaction.is_some()
                || live.auto_compaction.is_some()
                || live.started.is_some()
            {
                return Err(bad("Wait for the current turn to finish before compacting"));
            }
            live.manual_compaction = Some(id.clone());
            self.rpc
                .emit(SessionEvent::compaction_progress(id.as_str(), true));
        }
        let rpc = Arc::clone(&self.rpc);
        tokio::spawn(async move {
            let result = rpc
                .request_with_deadline(command, COMPACTION_DEADLINE)
                .await;
            let mut live = rpc.live.lock().unwrap();
            if live.manual_compaction.as_deref() == Some(&id) {
                live.manual_compaction = None;
                let (outcome, error) = match result {
                    Ok(_) => (CompactionOutcome::Completed, None),
                    Err(error) => (CompactionOutcome::Failed, Some(error.message)),
                };
                if outcome == CompactionOutcome::Completed {
                    rpc.invalidate_context(&mut live);
                }
                rpc.finish_compaction(id, None, Some(outcome), error);
            }
        });
        Ok(())
    }
    async fn set_option(&self, id: &str, value: &str) -> Result<Vec<ConfigOption>> {
        self.rpc.option(id, value).await?;
        if id == "model" {
            self.rpc
                .invalidate_context(&mut self.rpc.live.lock().unwrap());
        }
        let options = self.rpc.options().await?;
        let result = options.options.clone();
        *self.options.lock().unwrap() = options;
        self.rpc.emit(SessionEvent::Options(result.clone()));
        if id == "model" {
            self.rpc.refresh_context_usage().await;
        }
        Ok(result)
    }
    async fn respond(&self, id: &str, resolution: RequestResolution) -> Result<()> {
        self.rpc.respond(id, resolution).await
    }
    async fn detach(&self) {
        let _ = self.rpc.process.stop().await;
    }
    fn wire_log(&self) -> Arc<WireLog> {
        self.rpc.log.clone()
    }
    fn background_processes(&self) -> usize {
        self.rpc.process.background_processes()
    }
}

#[cfg(test)]
mod tests {
    use super::{native_queue, pi_prompt};
    use serde_json::json;
    use verre_proto::ContentBlock;

    #[test]
    fn native_image_prompt_requires_resolved_bytes_and_keeps_steering() {
        let image = |data: Option<&str>, uri: Option<&str>| ContentBlock::Image {
            mime_type: "image/gif".into(),
            data: data.map(str::to_owned),
            uri: uri.map(str::to_owned),
        };
        let blocks = vec![
            ContentBlock::Text {
                text: "Describe it".into(),
            },
            image(Some("R0lGODlh"), None),
        ];
        assert_eq!(
            pi_prompt(blocks).unwrap(),
            json!({
                "type":"prompt", "message":"Describe it", "streamingBehavior":"steer",
                "images":[{"type":"image", "mimeType":"image/gif", "data":"R0lGODlh"}]
            })
        );
        assert!(pi_prompt(vec![image(None, Some("verre-attachment:missing"))]).is_err());
    }

    #[test]
    fn native_queue_maps_steering_then_follow_ups() {
        let record = json!({
            "type": "queue_update",
            "steering": ["first", "second"],
            "followUp": ["later"],
        });
        let messages = native_queue(&record);
        let ids: Vec<_> = messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["nq:s:0", "nq:s:1", "nq:f:0"]);
        assert_eq!(
            messages[2].content,
            vec![ContentBlock::Text {
                text: "later".into()
            }]
        );
    }

    #[test]
    fn native_queue_tolerates_missing_buckets() {
        let messages = native_queue(&json!({"type": "queue_update", "steering": []}));
        assert!(messages.is_empty());
    }

    #[test]
    fn answer_usage_sums_model_calls_and_counts_cache_reads_once() {
        let mut total = None;
        super::add_message_usage(
            &mut total,
            &json!({
                "input": 10, "output": 5, "cacheRead": 30, "cacheWrite": 2
            }),
        );
        super::add_message_usage(
            &mut total,
            &json!({
                "input": 20, "output": 7, "cacheRead": 40, "cacheWrite": 4
            }),
        );
        let total = total.unwrap();
        assert_eq!(total.input, Some(106));
        assert_eq!(total.output, Some(12));
        assert_eq!(total.cached_input, Some(70));
    }

    #[test]
    fn context_usage_requires_both_tokens_and_window() {
        use super::context_usage;
        assert_eq!(
            context_usage(&json!({"contextUsage": {"tokens": 60000, "contextWindow": 200000}})),
            Some((60000, 200000))
        );
        assert_eq!(context_usage(&json!({"tokens": {"input": 5}})), None);
        assert_eq!(
            context_usage(&json!({"contextUsage": {"tokens": null, "contextWindow": 200000}})),
            None
        );
    }
}
