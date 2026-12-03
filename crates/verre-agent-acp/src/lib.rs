use std::{
    collections::{BTreeMap, HashMap},
    env,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant, UNIX_EPOCH},
};

use serde_json::{json, Value};
use tokio::sync::{Mutex as AsyncMutex, OnceCell};
use verre_agent_api::{
    async_trait, process::Process, Agent, AgentError, AgentOptions, EventSink, Result, Session,
    SessionPage, StartRequest, Transcript, WireLog,
};
use verre_proto::{
    rpc::{AuthenticateResult, ErrorCode},
    AgentAuth, AgentCapabilities, AgentInfo, AgentKind, AuthMethod, AuthState, ConfigCategory,
    ConfigChoice, ConfigOption, RateLimit,
};

pub use mapping::ensure_antigravity_turbo_option;
pub use quota::QuotaCommand;
pub use verre_agent_api::process::SpawnSpec;

mod devin_history;
mod interaction;
mod kiro_history;
mod mapping;
mod quota;
mod session;
mod wire;

use mapping::{array, string};
use session::AcpSession;
use wire::{agent_error, session_error, Connection};

pub struct AcpAgent {
    id: String,
    name: String,
    spec: SpawnSpec,
    steering: bool,
    version: OnceCell<Option<String>>,
    runtime: AsyncMutex<Option<Arc<Runtime>>>,
    directories: Mutex<HashMap<String, PathBuf>>,
    connection: Mutex<Weak<Connection>>,
    previous_method: Option<Arc<Mutex<Option<String>>>>,
    quota: Option<Arc<quota::QuotaReader>>,
    context_stores: Option<[verre_store_antigravity::Store; 2]>,
}

struct Runtime {
    connection: Arc<Connection>,
    capabilities: Capabilities,
    methods: Vec<AuthMethod>,
    prepared: Mutex<Option<(Instant, Arc<AcpSession>)>>,
    auth_probe: OnceCell<()>,
}

const PREPARED_TTL: Duration = Duration::from_secs(60);
/// Quota changes with each turn; reading it at most this often keeps the agent's command cheap.
pub(crate) const QUOTA_MAX_AGE: Duration = Duration::from_secs(30);
const KIRO_PERMISSIONS: &str = "permissionPreset";
const KIRO_DEFAULT_PERMISSIONS: &str = "native-default";
const KIRO_ALLOW_ALL: &str = "allow-all";
const KIRO_LIST_PRESETS: &str = "_kiro/permissions/presets/list";

#[derive(Default)]
pub(crate) struct Capabilities {
    image: bool,
    steering: bool,
    kiro_steering: bool,
    kiro_presets: bool,
    load: bool,
    resume: bool,
    list: bool,
    close: bool,
    delete: bool,
    fork: bool,
    quota: Option<(Arc<quota::QuotaReader>, SpawnSpec)>,
    context_stores: Option<[verre_store_antigravity::Store; 2]>,
}

impl AcpAgent {
    pub fn new(id: impl Into<String>, name: impl Into<String>, spec: SpawnSpec) -> Self {
        let id = id.into();
        Self {
            steering: id == "antigravity",
            previous_method: (id == "devin").then(|| Arc::new(Mutex::new(None))),
            id,
            name: name.into(),
            spec,
            version: OnceCell::new(),
            runtime: AsyncMutex::new(None),
            directories: Mutex::new(HashMap::new()),
            connection: Mutex::new(Weak::new()),
            quota: None,
            context_stores: None,
        }
    }

    pub fn antigravity() -> Self {
        Self::new("antigravity", "Antigravity", standard_spec("agy"))
            .with_quota(QuotaCommand::ANTIGRAVITY)
    }

    pub fn with_antigravity_context(mut self, roots: [PathBuf; 2]) -> Self {
        self.context_stores = Some(roots.map(verre_store_antigravity::Store::open));
        self
    }

    pub fn devin() -> Self {
        let mut spec = standard_spec("devin");
        spec.args
            .extend(["--process-model".into(), "in-process".into()]);
        Self::new("devin", "Devin", spec)
    }

    pub fn with_mid_turn_input(mut self, enabled: bool) -> Self {
        self.steering = enabled;
        self
    }

    /// The agent reports account quota through its own command; ACP has no quota message.
    pub fn with_quota(mut self, command: QuotaCommand) -> Self {
        self.quota = Some(quota::QuotaReader::new(command));
        self
    }

    async fn quota_spec(&self) -> Option<(Arc<quota::QuotaReader>, SpawnSpec)> {
        let reader = self.quota.as_ref()?;
        let spec = self.resolved_spec().ok()?;
        let version = self.version.get_or_init(|| version(spec.clone())).await;
        Some((
            Arc::clone(reader),
            reader.command_spec(spec, version.as_deref()),
        ))
    }

    pub async fn wire_log(&self) -> Option<Arc<WireLog>> {
        self.runtime
            .lock()
            .await
            .as_ref()
            .map(|runtime| runtime.connection.log())
    }

    async fn runtime(&self, cwd: Option<&Path>) -> Result<Arc<Runtime>> {
        let mut current = self.runtime.lock().await;
        if let Some(runtime) = current
            .as_ref()
            .filter(|runtime| runtime.connection.alive())
        {
            return Ok(Arc::clone(runtime));
        }
        *current = None;
        let mut spec = self.resolved_spec()?;
        if spec.cwd.is_none() {
            spec.cwd = cwd.map(Path::to_owned);
        }
        let connection = Connection::spawn(spec, self.previous_method.clone(), self.id.clone())?;
        let initial = connection
            .call(
                "initialize",
                json!({
                    "protocolVersion": 1,
                    "clientCapabilities": {
                        "fs": { "readTextFile": false, "writeTextFile": false },
                        "terminal": false,
                        "session": { "compaction": {} },
                        "elicitation": { "form": {} }
                    },
                    "clientInfo": { "name": "verre", "version": env!("CARGO_PKG_VERSION") }
                }),
            )
            .await;
        let initial = match initial {
            Ok(initial) => initial,
            Err(error) => return Err(connection.startup_error(error).await),
        };
        if initial["protocolVersion"].as_u64() != Some(1) {
            return Err(AgentError::new(
                ErrorCode::AgentUnavailable,
                "Agent did not negotiate ACP v1",
            ));
        }
        let agent = &initial["agentCapabilities"];
        let session = &agent["sessionCapabilities"];
        let supports = |key: &str| session[key].is_object() || session[key].as_bool() == Some(true);
        let kiro_steering = self.id == "kiro" && agent["_meta"]["kiro"].is_object();
        let kiro_presets = kiro_steering
            && array(&agent["_meta"]["kiro"]["extensionMethods"])
                .any(|method| method.as_str() == Some(KIRO_LIST_PRESETS));
        let runtime = Arc::new(Runtime {
            connection,
            prepared: Mutex::new(None),
            auth_probe: OnceCell::new(),
            capabilities: Capabilities {
                image: agent["promptCapabilities"]["image"]
                    .as_bool()
                    .unwrap_or_default(),
                steering: self.steering
                    || agent["promptCapabilities"]["midTurnInput"]
                        .as_bool()
                        .unwrap_or_default()
                    || agent["_meta"]["cognition.ai/midTurnPrompts"].as_bool() == Some(true),
                kiro_steering,
                kiro_presets,
                load: agent["loadSession"].as_bool().unwrap_or_default(),
                resume: supports("resume"),
                list: supports("list"),
                close: supports("close"),
                delete: supports("delete"),
                fork: supports("fork"),
                quota: self.quota_spec().await,
                context_stores: self.context_stores.clone(),
            },
            methods: array(&initial["authMethods"])
                .filter_map(|method| {
                    Some(AuthMethod {
                        id: string(method, "id")?,
                        name: string(method, "name")?,
                        description: string(method, "description"),
                    })
                })
                .collect(),
        });
        *current = Some(Arc::clone(&runtime));
        *self.connection.lock().unwrap() = Arc::downgrade(&runtime.connection);
        Ok(runtime)
    }

    fn resolved_spec(&self) -> Result<SpawnSpec> {
        let mut spec = self.spec.clone();
        spec.program = resolve(&self.spec.program).ok_or_else(|| {
            AgentError::new(
                ErrorCode::AgentUnavailable,
                format!("ACP binary not found: {}", self.spec.program.display()),
            )
        })?;
        Ok(spec)
    }

    fn cwd(&self, cwd: Option<&Path>) -> Result<PathBuf> {
        let cwd = cwd
            .or(self.spec.cwd.as_deref())
            .unwrap_or_else(|| Path::new("."));
        std::path::absolute(cwd)
            .map_err(|error| AgentError::new(ErrorCode::BadRequest, error.to_string()))
    }

    fn remember(&self, id: &str, cwd: &Path) {
        self.directories
            .lock()
            .unwrap()
            .insert(id.to_owned(), cwd.to_owned());
    }

    async fn stored_cwd(&self, runtime: &Runtime, id: &str, cwd: Option<&Path>) -> Result<PathBuf> {
        if cwd.is_some() {
            return self.cwd(cwd);
        }
        let known = self.directories.lock().unwrap().get(id).cloned();
        if let Some(known) = known {
            return self.cwd(Some(&known));
        }
        if runtime.capabilities.list {
            let mut cursor = None;
            let mut visited = std::collections::HashSet::new();
            loop {
                let page = self.list_on(runtime, cursor).await?;
                if let Some(record) = page
                    .sessions
                    .into_iter()
                    .find(|record| record.native_id == id)
                {
                    return self.cwd(record.cwd.as_deref());
                }
                cursor = page.next_cursor;
                if !cursor
                    .as_ref()
                    .is_some_and(|cursor| visited.insert(cursor.clone()))
                {
                    break;
                }
            }
        }
        self.cwd(None)
    }

    async fn list_on(&self, runtime: &Runtime, cursor: Option<String>) -> Result<SessionPage> {
        if !runtime.capabilities.list {
            return Ok(SessionPage {
                incomplete: true,
                ..Default::default()
            });
        }
        let params = cursor.map_or_else(|| json!({}), |cursor| json!({ "cursor": cursor }));
        let result = runtime.call("session/list", params).await?;
        let prepared = runtime
            .prepared
            .lock()
            .unwrap()
            .as_ref()
            .map(|(_, session)| session.id.clone());
        let mut sessions = array(&result["sessions"])
            .filter(|session| {
                session["sessionId"].as_str() != prepared.as_deref() || prepared.is_none()
            })
            .filter_map(|session| {
                mapping::record(
                    &self.id,
                    session,
                    runtime.capabilities.load || runtime.capabilities.resume,
                )
            })
            .collect::<Vec<_>>();
        if self.id == "kiro" {
            kiro_history::enrich_inventory(&self.spec, &mut sessions).await;
        }
        for record in &sessions {
            if let Some(cwd) = &record.cwd {
                self.remember(&record.native_id, cwd);
            }
        }
        Ok(SessionPage {
            sessions,
            next_cursor: string(&result, "nextCursor").filter(|cursor| !cursor.is_empty()),
            incomplete: result["sessions"].as_array().is_none_or(|sessions| {
                sessions
                    .iter()
                    .any(|session| session["sessionId"].as_str().is_none_or(str::is_empty))
            }),
        })
    }

    async fn read_replay(&self, native_id: &str, cwd: Option<&Path>) -> Result<Transcript> {
        let runtime = self.runtime(cwd).await?;
        if !runtime.capabilities.load {
            return Err(AgentError::new(
                ErrorCode::NotResumable,
                "ACP agent does not support history replay",
            ));
        }
        let cwd = self.stored_cwd(&runtime, native_id, cwd).await?;
        let _lifecycle = runtime.connection.lifecycle.lock().await;
        let session = AcpSession::new(
            Arc::clone(&runtime.connection),
            native_id.to_owned(),
            cwd.clone(),
            &runtime.capabilities,
            None,
            true,
        );
        runtime.connection.register(native_id, &session)?;
        let transcript = Arc::new(Mutex::new(None));
        let replay = Arc::clone(&transcript);
        let capture = Arc::downgrade(&session);
        let reply = runtime
            .connection
            .call_ordered(
                "session/load",
                session_params(native_id, &cwd),
                move |reply| {
                    if reply.is_ok() {
                        if let Some(session) = capture.upgrade() {
                            *replay.lock().unwrap() = Some(session.take_replay());
                        }
                    }
                },
            )
            .await;
        runtime.connection.observe_auth("session/load", &reply);
        if let Err(error) = reply {
            runtime.connection.unregister(native_id);
            return Err(session_error(error, &self.id, native_id));
        }
        runtime.close_session(native_id).await;
        let result = transcript.lock().unwrap().take().unwrap_or_default();
        Ok(result)
    }

    async fn new_session(
        &self,
        runtime: &Runtime,
        cwd: PathBuf,
        sink: Option<EventSink>,
        permissions: Option<&ConfigOption>,
    ) -> Result<Arc<AcpSession>> {
        let _capture = runtime.connection.capture_new();
        let result = runtime
            .call(
                "session/new",
                with_permissions(json!({ "cwd": cwd, "mcpServers": [] }), permissions),
            )
            .await?;
        let id = string(&result, "sessionId").ok_or_else(|| {
            AgentError::new(ErrorCode::Internal, "ACP session/new omitted sessionId")
        })?;
        let session = AcpSession::new(
            Arc::clone(&runtime.connection),
            id.clone(),
            cwd,
            &runtime.capabilities,
            sink,
            false,
        );
        session.set_awaiting_first_prompt(true);
        session.set_permission_preset(permissions.cloned());
        session.initialize(&result);
        runtime.connection.register(&id, &session)?;
        session.capture_initial_options();
        Ok(session)
    }
}

impl Runtime {
    async fn permission_preset(
        &self,
        cwd: &Path,
        selected: Option<&str>,
    ) -> Result<Option<ConfigOption>> {
        let selected = selected.unwrap_or(KIRO_DEFAULT_PERMISSIONS);
        let presets = if self.capabilities.kiro_presets {
            self.call(KIRO_LIST_PRESETS, json!({ "cwd": cwd }))
                .await
                .ok()
        } else {
            None
        };
        let Some(allow_all) = presets.as_ref().and_then(|presets| {
            array(&presets["presets"]).find(|preset| preset["id"].as_str() == Some(KIRO_ALLOW_ALL))
        }) else {
            return if selected == KIRO_DEFAULT_PERMISSIONS {
                Ok(None)
            } else {
                Err(AgentError::new(
                    ErrorCode::BadRequest,
                    "This Kiro runtime does not offer the selected permission preset",
                ))
            };
        };
        if !matches!(selected, KIRO_DEFAULT_PERMISSIONS | KIRO_ALLOW_ALL) {
            return Err(AgentError::new(
                ErrorCode::BadRequest,
                "Unknown Kiro permission preset",
            ));
        }
        Ok(Some(ConfigOption {
            id: KIRO_PERMISSIONS.into(),
            name: "Permissions".into(),
            description: Some("Tool approval policy for this Kiro session".into()),
            category: ConfigCategory::Mode,
            current_value: selected.to_owned(),
            choices: vec![
                ConfigChoice {
                    value: KIRO_DEFAULT_PERMISSIONS.into(),
                    name: "Kiro defaults".into(),
                    description: Some("Use Kiro's configured permission rules".into()),
                    group: None,
                    danger: false,
                },
                ConfigChoice {
                    value: KIRO_ALLOW_ALL.into(),
                    name: string(allow_all, "name").unwrap_or_else(|| "Allow all".into()),
                    description: string(allow_all, "description"),
                    group: None,
                    danger: true,
                },
            ],
        }))
    }

    async fn call(&self, method: &str, params: Value) -> Result<Value> {
        let result = self.connection.call(method, params).await;
        self.connection.observe_auth(method, &result);
        result.map_err(agent_error)
    }

    async fn close_session(&self, id: &str) {
        if self.capabilities.close {
            let _ = self.call("session/close", json!({ "sessionId": id })).await;
        }
        self.connection.unregister(id);
    }

    async fn discard_prepared(&self, session: Arc<AcpSession>) {
        self.close_session(&session.id).await;
        if self.capabilities.delete {
            let _ = self
                .call("session/delete", json!({ "sessionId": session.id }))
                .await;
        }
    }

    fn take_expired_prepared(&self) -> Option<Arc<AcpSession>> {
        let mut prepared = self.prepared.lock().unwrap();
        if prepared
            .as_ref()
            .is_some_and(|(created, _)| created.elapsed() >= PREPARED_TTL)
        {
            return prepared.take().map(|(_, session)| session);
        }
        None
    }
}

#[async_trait]
impl Agent for AcpAgent {
    fn id(&self) -> &str {
        &self.id
    }

    fn snapshot(&self) -> Option<AgentInfo> {
        let spec = self.resolved_spec();
        let installed = spec.is_ok();
        let path = spec
            .ok()
            .map(|spec| spec.program.to_string_lossy().into_owned());
        Some(AgentInfo {
            id: self.id.clone(),
            name: self.name.clone(),
            kind: AgentKind::Acp,
            installed,
            path,
            version: self.version.get().cloned().flatten(),
            auth: AgentAuth {
                state: AuthState::Unknown,
                methods: Vec::new(),
                account: None,
                provider: None,
                endpoint: None,
            },
            capabilities: AgentCapabilities {
                mid_turn_input: self.steering,
                history_edit: self.history_edit_capabilities(),
                ..AgentCapabilities::default()
            },
            error: (!installed)
                .then(|| format!("ACP binary not found: {}", self.spec.program.display())),
            rate_limits: Vec::new(),
            rate_limits_updated_at: None,
            rate_limits_source: None,
            rate_limits_external: false,
        })
    }

    async fn info(&self) -> AgentInfo {
        let spec = self.resolved_spec();
        let installed = spec.is_ok();
        let path = spec
            .as_ref()
            .ok()
            .map(|spec| spec.program.to_string_lossy().into_owned());
        let version = match &spec {
            Ok(spec) => self
                .version
                .get_or_init(|| version(spec.clone()))
                .await
                .clone(),
            Err(_) => None,
        };
        let (auth_state, account) = match &spec {
            Ok(spec) if self.id == "devin" => devin_auth_status(spec).await,
            _ => (AuthState::Unknown, None),
        };
        let quota = async {
            let (reader, spec) = self.quota_spec().await?;
            reader.read(&spec, QUOTA_MAX_AGE).await
        };
        let (runtime, quota) = tokio::join!(self.runtime(None), quota);
        let (rate_limits, rate_limits_updated_at) =
            quota.map_or((Vec::new(), None), |(limits, at)| (limits, Some(at)));
        let mut info = AgentInfo {
            id: self.id.clone(),
            name: self.name.clone(),
            kind: AgentKind::Acp,
            installed,
            path,
            version,
            auth: AgentAuth {
                state: auth_state,
                methods: Vec::new(),
                account,
                provider: None,
                endpoint: None,
            },
            capabilities: AgentCapabilities::default(),
            error: None,
            rate_limits,
            rate_limits_updated_at,
            rate_limits_source: None,
            rate_limits_external: false,
        };
        match runtime {
            Ok(runtime) => {
                let caps = &runtime.capabilities;
                info.capabilities = AgentCapabilities {
                    image_input: caps.image,
                    mid_turn_input: caps.steering || caps.kiro_steering,
                    resume: caps.load || caps.resume,
                    list_sessions: caps.list,
                    fork: verre_proto::ForkCapabilities {
                        whole: caps.fork,
                        at_turn: false,
                    },
                    history_edit: self.history_edit_capabilities(),
                    side_question: false,
                    manual_compaction: false,
                };
                info.auth.methods.clone_from(&runtime.methods);
                if self.id != "devin"
                    && caps.list
                    && *runtime.connection.auth.lock().unwrap() == AuthState::Unknown
                {
                    runtime
                        .auth_probe
                        .get_or_init(|| async {
                            let result = tokio::time::timeout(
                                Duration::from_secs(5),
                                runtime.connection.call("session/list", json!({})),
                            )
                            .await;
                            if let Ok(reply) = result {
                                runtime.connection.observe_auth("session/list", &reply);
                            }
                        })
                        .await;
                }
                let process_auth = *runtime.connection.auth.lock().unwrap();
                if process_auth != AuthState::Unknown {
                    info.auth.state = process_auth;
                }
            }
            Err(error) => info.error = Some(error.message),
        }
        info
    }

    async fn authenticate(&self, method_id: &str) -> Result<AuthenticateResult> {
        self.runtime(None)
            .await?
            .connection
            .authenticate(method_id)
            .await?;
        Ok(AuthenticateResult::default())
    }

    fn process_auth(&self) -> Option<AuthState> {
        self.previous_method.as_ref()?;
        self.connection
            .lock()
            .unwrap()
            .upgrade()
            .filter(|connection| connection.alive())
            .map(|connection| *connection.auth.lock().unwrap())
    }

    async fn recover_auth(&self) -> Result<bool> {
        let Some(previous_method) = &self.previous_method else {
            return Ok(false);
        };
        let Some(runtime) = self.runtime.lock().await.clone() else {
            return Ok(false);
        };
        let needs_method = previous_method.lock().unwrap().is_none()
            && *runtime.connection.auth.lock().unwrap() == AuthState::Required;
        let fallback = if needs_method
            && runtime
                .methods
                .iter()
                .any(|method| method.id == "devin-browser")
        {
            match self.resolved_spec() {
                Ok(spec) if devin_auth_status(&spec).await.0 == AuthState::Ok => {
                    Some("devin-browser")
                }
                _ => None,
            }
        } else {
            None
        };
        runtime.connection.recover_auth(fallback).await
    }

    fn options_need_session(&self) -> bool {
        true
    }

    async fn options(
        &self,
        cwd: Option<&Path>,
        _selected: &BTreeMap<String, String>,
    ) -> Result<AgentOptions> {
        self.options_without_session(cwd).await
    }

    async fn options_without_session(&self, cwd: Option<&Path>) -> Result<AgentOptions> {
        if self.id != "kiro" {
            return Ok(AgentOptions::default());
        }
        let cwd = self.cwd(cwd)?;
        let runtime = self.runtime(Some(&cwd)).await?;
        Ok(AgentOptions {
            options: runtime
                .permission_preset(&cwd, None)
                .await?
                .into_iter()
                .collect(),
            commands: Vec::new(),
        })
    }

    async fn prepare_options(
        &self,
        cwd: Option<&Path>,
        selected: &BTreeMap<String, String>,
    ) -> Result<AgentOptions> {
        let cwd = self.cwd(cwd)?;
        let runtime = self.runtime(Some(&cwd)).await?;
        let _lifecycle = runtime.connection.lifecycle.lock().await;
        let previous = runtime.prepared.lock().unwrap().take();
        let session = match previous {
            Some((created, session)) if session.cwd == cwd && created.elapsed() < PREPARED_TTL => {
                session
            }
            previous => {
                if let Some((_, session)) = previous {
                    runtime.discard_prepared(session).await;
                }
                let permissions = runtime.permission_preset(&cwd, None).await?;
                self.new_session(&runtime, cwd, None, permissions.as_ref())
                    .await?
            }
        };
        let mut selected = selected.clone();
        selected.remove(KIRO_PERMISSIONS);
        let applied = apply_options(&session, &selected, true).await;
        // Native ACP servers often publish their slash catalog after session/new returns.
        if self.id == "antigravity" && session.options().commands.is_empty() {
            for _ in 0..20 {
                tokio::time::sleep(Duration::from_millis(75)).await;
                if !session.options().commands.is_empty() {
                    break;
                }
            }
        }
        let options = session.options();
        *runtime.prepared.lock().unwrap() = Some((Instant::now(), session));
        applied?;
        Ok(options)
    }

    async fn list(&self, cursor: Option<String>) -> Result<SessionPage> {
        if cursor.is_none() {
            if let Ok(Some(page)) = self.list_without_runtime().await {
                for record in &page.sessions {
                    if let Some(cwd) = &record.cwd {
                        self.remember(&record.native_id, cwd);
                    }
                }
                return Ok(page);
            }
        }
        let runtime = self.runtime(None).await?;
        self.list_on(&runtime, cursor).await
    }

    async fn list_without_runtime(&self) -> Result<Option<SessionPage>> {
        if self.id == "devin" {
            return devin_history::list(&self.spec).await;
        }
        Ok(None)
    }

    async fn read_without_runtime(&self, native_id: &str) -> Result<Option<Transcript>> {
        if self.id == "devin" {
            return devin_history::read(&self.spec, native_id).await;
        }
        Ok(None)
    }

    async fn read(&self, native_id: &str, cwd: Option<&Path>) -> Result<Transcript> {
        let snapshot = self.read_without_runtime(native_id).await;
        if let Ok(Some(transcript)) = snapshot {
            return Ok(transcript);
        }
        let mut transcript = self.read_replay(native_id, cwd).await.map_err(|error| {
            if let Err(snapshot_error) = snapshot {
                return AgentError::new(
                    error.code,
                    format!("{}; local history: {snapshot_error}", error.message),
                );
            }
            error
        })?;
        if self.id == "kiro" {
            kiro_history::enrich_replay(&self.spec, native_id, &mut transcript).await;
        }
        Ok(transcript)
    }

    async fn start(&self, req: StartRequest, sink: EventSink) -> Result<Arc<dyn Session>> {
        let cwd = self.cwd(Some(&req.cwd))?;
        let runtime = self.runtime(Some(&cwd)).await?;
        mapping::prompt(&req.content, &cwd, runtime.capabilities.image)?;
        let mut choices = req.options;
        let permissions = runtime
            .permission_preset(&cwd, choices.remove(KIRO_PERMISSIONS).as_deref())
            .await?;
        let uses_default_permissions = permissions
            .as_ref()
            .is_none_or(|option| option.current_value == KIRO_DEFAULT_PERMISSIONS);
        let (session, reused) = {
            let _lifecycle = runtime.connection.lifecycle.lock().await;
            let previous = runtime.prepared.lock().unwrap().take();
            match previous {
                Some((created, session))
                    if session.cwd == cwd
                        && created.elapsed() < PREPARED_TTL
                        && uses_default_permissions =>
                {
                    session.activate(&Value::Null, sink);
                    (session, true)
                }
                previous => {
                    if let Some((_, session)) = previous {
                        runtime.discard_prepared(session).await;
                    }
                    (
                        self.new_session(&runtime, cwd.clone(), Some(sink), permissions.as_ref())
                            .await?,
                        false,
                    )
                }
            }
        };
        session.capture_initial_options();
        self.remember(&session.id, &cwd);
        let applied = apply_options(&session, &choices, reused)
            .await
            .and_then(|()| {
                let current = session.options().options;
                if let Some((id, value)) = choices.iter().find(|(id, value)| {
                    !current
                        .iter()
                        .any(|option| option.id == **id && option.current_value == **value)
                }) {
                    return Err(AgentError::new(
                        ErrorCode::BadRequest,
                        format!("The agent did not apply {id}={value}. Load the available options and try again"),
                    ));
                }
                Ok(())
            });
        match applied {
            Ok(()) => {}
            Err(error) => {
                // Prompt has not been sent yet; clean up the empty native session when supported.
                let _lifecycle = runtime.connection.lifecycle.lock().await;
                runtime.discard_prepared(session).await;
                return Err(error);
            }
        }
        if let Err(error) = session.send(req.content).await {
            session.detach().await;
            return Err(error);
        }
        Ok(session)
    }

    async fn attach(
        &self,
        native_id: &str,
        cwd: Option<&Path>,
        sink: EventSink,
    ) -> Result<Arc<dyn Session>> {
        self.attach_with_options(native_id, cwd, BTreeMap::new(), sink)
            .await
    }

    fn resume_option_at_launch(&self, id: &str) -> bool {
        self.id == "kiro" && id == KIRO_PERMISSIONS
    }

    fn resume_option_requires_detach(&self, id: &str) -> bool {
        self.resume_option_at_launch(id)
    }

    async fn attach_with_options(
        &self,
        native_id: &str,
        cwd: Option<&Path>,
        options: BTreeMap<String, String>,
        sink: EventSink,
    ) -> Result<Arc<dyn Session>> {
        let runtime = self.runtime(cwd).await?;
        let method = if runtime.capabilities.resume && !runtime.capabilities.kiro_presets {
            "session/resume"
        } else if runtime.capabilities.load {
            "session/load"
        } else {
            return Err(AgentError::new(
                ErrorCode::NotResumable,
                "ACP agent cannot attach sessions",
            ));
        };
        let cwd = self.stored_cwd(&runtime, native_id, cwd).await?;
        let permissions = runtime
            .permission_preset(&cwd, options.get(KIRO_PERMISSIONS).map(String::as_str))
            .await?;
        let _lifecycle = runtime.connection.lifecycle.lock().await;
        let session = AcpSession::new(
            Arc::clone(&runtime.connection),
            native_id.to_owned(),
            cwd.clone(),
            &runtime.capabilities,
            None,
            false,
        );
        session.set_permission_preset(permissions.clone());
        runtime.connection.register(native_id, &session)?;
        let live = Arc::downgrade(&session);
        let reply = runtime
            .connection
            .call_ordered(
                method,
                with_permissions(session_params(native_id, &cwd), permissions.as_ref()),
                move |reply| {
                    if let (Ok(value), Some(session)) = (reply, live.upgrade()) {
                        session.activate(value, sink);
                    }
                },
            )
            .await;
        runtime.connection.observe_auth(method, &reply);
        if let Err(error) = reply {
            runtime.connection.unregister(native_id);
            return Err(session_error(error, &self.id, native_id));
        }
        self.remember(native_id, &cwd);
        Ok(session)
    }

    async fn fork(
        &self,
        native_id: &str,
        cwd: Option<&Path>,
        turn_id: Option<&str>,
        sink: EventSink,
    ) -> Result<Arc<dyn Session>> {
        if turn_id.is_some() {
            return Err(AgentError::new(
                ErrorCode::BadRequest,
                "This ACP agent only supports forking the whole session",
            ));
        }
        let runtime = self.runtime(cwd).await?;
        if !runtime.capabilities.fork {
            return Err(AgentError::new(
                ErrorCode::NotResumable,
                "ACP agent does not support native session forking",
            ));
        }
        let cwd = self.stored_cwd(&runtime, native_id, cwd).await?;
        let _lifecycle = runtime.connection.lifecycle.lock().await;
        let _capture = runtime.connection.capture_new();
        let result = runtime
            .call("session/fork", session_params(native_id, &cwd))
            .await?;
        let id = string(&result, "sessionId").ok_or_else(|| {
            AgentError::new(ErrorCode::Internal, "ACP session/fork omitted sessionId")
        })?;
        let session = AcpSession::new(
            Arc::clone(&runtime.connection),
            id.clone(),
            cwd.clone(),
            &runtime.capabilities,
            Some(sink),
            false,
        );
        session.initialize(&result);
        runtime.connection.register(&id, &session)?;
        session.capture_initial_options();
        session.refresh_context();
        self.remember(&id, &cwd);
        Ok(session)
    }

    fn supports_rate_limit_refresh(&self) -> bool {
        self.quota.is_some()
    }

    async fn refresh_rate_limits(&self) -> Option<Vec<RateLimit>> {
        let (reader, spec) = self.quota_spec().await?;
        reader
            .read(&spec, QUOTA_MAX_AGE)
            .await
            .map(|(limits, _)| limits)
    }

    async fn shutdown(&self) {
        let mut current = self.runtime.lock().await;
        if let Some(runtime) = current.take() {
            let prepared = runtime.prepared.lock().unwrap().take();
            if let Some((_, session)) = prepared {
                let _ =
                    tokio::time::timeout(Duration::from_secs(2), runtime.discard_prepared(session))
                        .await;
            }
            runtime.connection.stop().await;
        }
    }

    async fn maintain(&self) {
        let runtime = self.runtime.lock().await.clone();
        if let Some(runtime) = runtime {
            let _lifecycle = runtime.connection.lifecycle.lock().await;
            if let Some(session) = runtime.take_expired_prepared() {
                let _ =
                    tokio::time::timeout(Duration::from_secs(2), runtime.discard_prepared(session))
                        .await;
            }
        }
    }
}

fn session_params(id: &str, cwd: &Path) -> Value {
    json!({ "sessionId": id, "cwd": cwd, "mcpServers": [] })
}

fn with_permissions(mut params: Value, permissions: Option<&ConfigOption>) -> Value {
    if let Some(option) =
        permissions.filter(|option| option.current_value != KIRO_DEFAULT_PERMISSIONS)
    {
        params["_meta"] = json!({ "kiro": { "policyPreset": [option.current_value] } });
    }
    params
}

async fn apply_options(
    session: &AcpSession,
    desired: &BTreeMap<String, String>,
    reset_to_initial: bool,
) -> Result<()> {
    let mut target = BTreeMap::new();
    if reset_to_initial {
        if let Some(initial) = session.initial_options() {
            for option in initial.options {
                target.insert(option.id, option.current_value);
            }
        }
    }
    for (id, value) in desired {
        target.insert(id.clone(), value.clone());
    }
    if target.is_empty() {
        return Ok(());
    }
    let mut applied = Vec::new();
    // Apply Model first so dependent options (e.g. thought_level) update before validation,
    // then Mode, then remaining options.
    for pass in 0..3 {
        let current = session.options().options;
        let pending: Vec<(String, String)> = target
            .iter()
            .filter(|(id, _)| !applied.contains(*id))
            .filter_map(|(id, value)| {
                let option = current.iter().find(|option| option.id == *id)?;
                let bucket = match option.category {
                    verre_proto::ConfigCategory::Model => 0,
                    verre_proto::ConfigCategory::Mode => 1,
                    _ => 2,
                };
                if bucket != pass || option.current_value == *value {
                    return None;
                }
                (option.choices.is_empty()
                    || option.choices.iter().any(|choice| choice.value == *value))
                .then(|| (id.clone(), value.clone()))
            })
            .collect();
        for (id, value) in pending {
            session.set_option(&id, &value).await?;
            applied.push(id);
        }
    }
    Ok(())
}

fn standard_spec(program: &str) -> SpawnSpec {
    let mut spec = SpawnSpec::new(program);
    spec.args.push("acp".into());
    spec
}

fn resolve(program: &Path) -> Option<PathBuf> {
    let search = |path: PathBuf| {
        if path.is_file() {
            return std::path::absolute(path).ok();
        }
        #[cfg(windows)]
        if path.extension().is_none() {
            let path = path.with_extension("exe");
            if path.is_file() {
                return std::path::absolute(path).ok();
            }
        }
        None
    };
    if program.components().count() > 1 || program.is_absolute() {
        search(program.to_owned())
    } else {
        env::var_os("PATH")
            .and_then(|path| env::split_paths(&path).find_map(|dir| search(dir.join(program))))
    }
}

async fn version(mut spec: SpawnSpec) -> Option<String> {
    spec.args = vec!["--version".into()];
    let (process, mut stdout) = Process::spawn(spec, Arc::new(WireLog::new(0))).ok()?;
    let result = tokio::time::timeout(Duration::from_secs(5), async {
        let mut version = None;
        while let Some(Ok(line)) = stdout.recv().await {
            if version.is_none() && !line.trim().is_empty() {
                version = Some(line.trim().to_owned());
            }
        }
        process
            .wait()
            .await
            .ok()
            .filter(|status| status.success())?;
        version
    })
    .await
    .ok()
    .flatten();
    if result.is_none() {
        let _ = process.kill().await;
    }
    result
}

fn parse_antigravity_usage(output: &str) -> Option<Vec<RateLimit>> {
    let trimmed = output.trim();
    if trimmed.is_empty() {
        return None;
    }
    let root: Value = serde_json::from_str(trimmed).ok().or_else(|| {
        trimmed
            .lines()
            .rev()
            .map(str::trim)
            .find(|line| line.starts_with('{'))
            .and_then(|line| serde_json::from_str(line).ok())
    })?;
    if root["status"]
        .as_str()
        .is_some_and(|status| !status.eq_ignore_ascii_case("success"))
    {
        return None;
    }
    let groups = root["command"]["data"]["groups"].as_array()?;
    let mut limits = Vec::new();
    for group in groups {
        let group_name = normalize_antigravity_group(group["name"].as_str().unwrap_or(""));
        let Some(buckets) = group["buckets"].as_array() else {
            continue;
        };
        let mut parsed: Vec<(u8, RateLimit)> = buckets
            .iter()
            .filter_map(|bucket| {
                let remaining = bucket["remaining_fraction"].as_f64()?;
                if !remaining.is_finite() {
                    return None;
                }
                let used_percent = ((1.0 - remaining.clamp(0.0, 1.0)) * 100.0).clamp(0.0, 100.0);
                let raw_window = bucket["window"]
                    .as_str()
                    .or_else(|| bucket["name"].as_str())
                    .or_else(|| bucket["id"].as_str())?
                    .trim();
                if raw_window.is_empty() {
                    return None;
                }
                let (rank, window) = normalize_antigravity_window(raw_window);
                let label = if group_name.is_empty() {
                    window
                } else {
                    format!("{group_name} ({window})")
                };
                let resets_at = bucket["reset_time"].as_str().and_then(parse_rfc3339_millis);
                Some((
                    rank,
                    RateLimit {
                        label,
                        used_percent,
                        resets_at,
                        detail: None,
                    },
                ))
            })
            .collect();
        parsed.sort_by_key(|(rank, _)| *rank);
        limits.extend(parsed.into_iter().map(|(_, limit)| limit));
    }
    (!limits.is_empty()).then_some(limits)
}

fn normalize_antigravity_group(raw: &str) -> String {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("gemini") {
        return "Gemini".into();
    }
    if lower.contains("claude") && lower.contains("gpt") {
        return "Claude & GPT".into();
    }
    if let Some(stripped) = trimmed
        .strip_suffix(" Models")
        .or_else(|| trimmed.strip_suffix(" models"))
    {
        return stripped.trim().into();
    }
    trimmed.into()
}

fn normalize_antigravity_window(raw: &str) -> (u8, String) {
    let lower = raw.trim().to_ascii_lowercase();
    if lower == "5h" || lower.contains("five hour") || lower.contains("5-hour") {
        (0, "5h".into())
    } else if lower == "daily" || lower == "1d" || lower == "24h" {
        (1, "1d".into())
    } else if lower == "weekly" || lower == "7d" || lower == "1w" || lower.contains("week") {
        (2, "7d".into())
    } else {
        (3, raw.trim().into())
    }
}

fn parse_rfc3339_millis(raw: &str) -> Option<i64> {
    let parsed = humantime::parse_rfc3339(raw.trim()).ok()?;
    let duration = parsed.duration_since(UNIX_EPOCH).ok()?;
    let millis = i64::try_from(duration.as_millis()).ok()?;
    (millis > 0).then_some(millis)
}

async fn devin_auth_status(spec: &SpawnSpec) -> (AuthState, Option<String>) {
    use std::process::Stdio;

    let mut command = tokio::process::Command::new(&spec.program);
    command
        .args(["auth", "status"])
        .envs(&spec.env)
        .stdin(Stdio::null())
        .kill_on_drop(true);
    if let Some(cwd) = &spec.cwd {
        command.current_dir(cwd);
    }
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    #[cfg(target_os = "linux")]
    verre_agent_api::process::remove_appimage_environment(command.as_std_mut());
    match tokio::time::timeout(Duration::from_secs(5), command.output()).await {
        Ok(Ok(output)) => parse_devin_auth_status(&String::from_utf8_lossy(&output.stdout)),
        _ => (AuthState::Unknown, None),
    }
}

fn parse_devin_auth_status(output: &str) -> (AuthState, Option<String>) {
    let lower = output.to_ascii_lowercase();
    if [
        "not logged in",
        "not currently logged in",
        "not yet logged in",
        "not signed in",
        "not authenticated",
        "unauthenticated",
        "logged out",
        "login required",
        "sign in required",
    ]
    .iter()
    .any(|message| lower.contains(message))
    {
        return (AuthState::Required, None);
    }
    if lower.contains("logged in") {
        let tier = output.lines().find_map(|line| {
            let (key, value) = line.split_once(':')?;
            let value = value.trim();
            (key.trim().eq_ignore_ascii_case("tier") && !value.is_empty()).then(|| value.to_owned())
        });
        return (AuthState::Ok, tier);
    }
    (AuthState::Unknown, None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn devin_status_parses_login_and_optional_tier() {
        assert_eq!(
            parse_devin_auth_status("LOGGED IN\n Tier: Devin Max"),
            (AuthState::Ok, Some("Devin Max".into()))
        );
        assert_eq!(parse_devin_auth_status("Logged in"), (AuthState::Ok, None));
        assert_eq!(
            parse_devin_auth_status("Not logged in\nTier: none"),
            (AuthState::Required, None)
        );
        assert_eq!(
            parse_devin_auth_status("Not authenticated"),
            (AuthState::Required, None)
        );
        assert_eq!(
            parse_devin_auth_status("You are not currently logged in"),
            (AuthState::Required, None)
        );
        assert_eq!(
            parse_devin_auth_status("unexpected output"),
            (AuthState::Unknown, None)
        );
    }

    #[test]
    fn antigravity_usage_parses_groups_orders_windows_and_clears_epoch_reset() {
        let payload = r#"
Fetching usage...
{"conversation_id":"","status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-weekly","name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":0.9,"reset_time":"2026-12-08T07:35:41Z"},{"id":"gemini-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":0.97,"reset_time":"2026-12-02T06:16:16Z"}]},{"name":"Claude and GPT models","buckets":[{"id":"3p-weekly","name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"},{"id":"3p-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":0.25,"reset_time":"2026-12-02T09:00:00Z"}]}]}}}
"#;
        let limits = parse_antigravity_usage(payload).expect("parsed limits");
        assert_eq!(limits.len(), 4);
        assert_eq!(limits[0].label, "Gemini (5h)");
        assert!((limits[0].used_percent - 3.0).abs() < 1e-6);
        assert!(limits[0].resets_at.is_some());
        assert_eq!(limits[1].label, "Gemini (7d)");
        assert!((limits[1].used_percent - 10.0).abs() < 1e-6);
        assert!(limits[1].resets_at.is_some());
        assert_eq!(limits[2].label, "Claude & GPT (5h)");
        assert!((limits[2].used_percent - 75.0).abs() < 1e-6);
        assert!(limits[2].resets_at.is_some());
        assert_eq!(limits[3].label, "Claude & GPT (7d)");
        assert!((limits[3].used_percent - 0.0).abs() < 1e-6);
        assert_eq!(limits[3].resets_at, None);
    }

    #[test]
    fn antigravity_usage_rejects_errors_and_empty_groups() {
        assert_eq!(parse_antigravity_usage(""), None);
        assert_eq!(parse_antigravity_usage("not json"), None);
        assert_eq!(
            parse_antigravity_usage(r#"{"status":"ERROR","command":{"data":{"groups":[]}}}"#),
            None
        );
        assert_eq!(
            parse_antigravity_usage(r#"{"status":"SUCCESS","command":{"data":{"groups":[]}}}"#),
            None
        );
    }
}
