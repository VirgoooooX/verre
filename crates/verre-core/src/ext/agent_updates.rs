use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tokio::{process::Command, task::JoinSet};
use verre_agent_api::{AgentError, Result};
use verre_proto::{rpc::ErrorCode, AgentInfo, ThreadStatus};

use crate::{bad_request, Core};

const CHECK_TTL: Duration = Duration::from_secs(300);
const HTTP_TIMEOUT: Duration = Duration::from_secs(10);
const UPDATE_TIMEOUT: Duration = Duration::from_secs(180);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum InstallSource {
    Npm,
    SelfManaged,
    DesktopBundled,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum UpdateState {
    UpToDate,
    UpdateAvailable,
    DesktopManaged,
    ManualOnly,
    CheckFailed,
    Unsupported,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentUpdateInfo {
    pub agent_id: String,
    pub current_version: Option<String>,
    pub latest_version: Option<String>,
    pub install_source: InstallSource,
    pub desktop_app: Option<String>,
    pub state: UpdateState,
    pub can_auto_update: bool,
    pub update_command_label: Option<String>,
    pub error: Option<String>,
    pub checked_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentUpdateResult {
    pub agent_id: String,
    pub updated: bool,
    pub previous_version: Option<String>,
    pub new_version: Option<String>,
    pub message: String,
    pub requires_manual_update: bool,
    pub agents: Vec<AgentInfo>,
    pub update_info: AgentUpdateInfo,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum RemoteSource {
    Npm(&'static str),
    GitHubLatest(&'static str),
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum UpdatePlan {
    Npm {
        package: &'static str,
        prefix: Option<PathBuf>,
    },
    SelfManaged {
        binary: PathBuf,
        args: Vec<&'static str>,
        label: &'static str,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct InstallClassification {
    source: InstallSource,
    desktop_app: Option<&'static str>,
    remote: Option<RemoteSource>,
    plan: Option<UpdatePlan>,
}

#[derive(Clone)]
struct CachedRemote {
    fetched_at: Instant,
    result: std::result::Result<String, String>,
}

fn remote_cache() -> &'static Mutex<HashMap<String, CachedRemote>> {
    static CACHE: OnceLock<Mutex<HashMap<String, CachedRemote>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn inflight_updates() -> &'static Mutex<HashSet<String>> {
    static INFLIGHT: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    INFLIGHT.get_or_init(|| Mutex::new(HashSet::new()))
}

struct InflightGuard(String);

impl Drop for InflightGuard {
    fn drop(&mut self) {
        if let Ok(mut set) = inflight_updates().lock() {
            set.remove(&self.0);
        }
    }
}

pub(crate) async fn check_updates(
    core: &Arc<Core>,
    force: bool,
) -> Result<HashMap<String, AgentUpdateInfo>> {
    let agents = core.agents(false).await;
    let client = http_client()?;
    let mut jobs = JoinSet::new();
    for agent in agents {
        if !agent.installed {
            continue;
        }
        let client = client.clone();
        jobs.spawn(async move {
            let info = check_single_agent(&client, &agent, force).await;
            (agent.id, info)
        });
    }
    let mut results = HashMap::new();
    while let Some(joined) = jobs.join_next().await {
        if let Ok((id, info)) = joined {
            results.insert(id, info);
        }
    }
    Ok(results)
}

pub(crate) async fn update_agent(core: &Arc<Core>, agent_id: &str) -> Result<AgentUpdateResult> {
    {
        let mut inflight = inflight_updates().lock().unwrap();
        if !inflight.insert(agent_id.to_owned()) {
            return Err(AgentError::new(
                ErrorCode::Busy,
                "An update for this agent is already in progress",
            ));
        }
    }
    let _guard = InflightGuard(agent_id.to_owned());

    // Refuse if this agent has active work or an unanswered nonblocking card.
    let active = core.active_threads()?;
    if active.threads.iter().any(|thread| {
        thread.agent_id == agent_id
            && (thread.open_question
                || matches!(
                    thread.status,
                    ThreadStatus::Running | ThreadStatus::AwaitingInput
                ))
    }) {
        return Err(AgentError::new(
            ErrorCode::Busy,
            "This agent has active tasks running. Wait for them to finish before updating.",
        ));
    }

    let agents_before = core.agents(false).await;
    let agent_info = agents_before
        .into_iter()
        .find(|info| info.id == agent_id)
        .ok_or_else(|| bad_request(format!("Unknown agent: {agent_id}")))?;
    if !agent_info.installed {
        return Err(bad_request(format!("Agent is not installed: {agent_id}")));
    }

    let previous_version = agent_info
        .version
        .as_deref()
        .and_then(extract_semver_string);
    let classification = classify_install(&agent_info.id, agent_info.path.as_deref());
    let plan = match classification.source {
        InstallSource::DesktopBundled => {
            let app = classification
                .desktop_app
                .unwrap_or("the corresponding desktop app");
            return Err(bad_request(format!(
                "This CLI is bundled with {app}. Check for updates inside {app}."
            )));
        }
        InstallSource::Unknown => {
            return Err(bad_request(
                "Could not determine the installation channel for this binary. Please update it manually.",
            ));
        }
        InstallSource::Npm | InstallSource::SelfManaged => classification
            .plan
            .ok_or_else(|| bad_request("Automatic update is not supported for this agent."))?,
    };

    // Release any idle runtime so Windows does not lock the executable during replacement.
    if let Ok(agent) = core.registry().get(agent_id) {
        agent.shutdown().await;
    }

    let exec = run_update_plan(&plan).await;
    match exec {
        Ok(output_summary) => {
            let refreshed = core.agents(true).await;
            let updated_agent = refreshed
                .iter()
                .find(|info| info.id == agent_id)
                .cloned()
                .unwrap_or(agent_info);
            let client = http_client()?;
            let update_info = check_single_agent(&client, &updated_agent, true).await;
            let new_version = update_info.current_version.clone();
            let (updated, message, requires_manual_update) = summarize_post_update(
                agent_id,
                previous_version.as_deref(),
                &update_info,
                output_summary.as_deref(),
            );
            Ok(AgentUpdateResult {
                agent_id: agent_id.to_owned(),
                updated,
                previous_version,
                new_version,
                message,
                requires_manual_update,
                agents: refreshed,
                update_info,
            })
        }
        Err(failure) => {
            let refreshed = core.agents(false).await;
            let current_agent = refreshed
                .iter()
                .find(|info| info.id == agent_id)
                .cloned()
                .unwrap_or(agent_info);
            let client = http_client()?;
            let update_info = check_single_agent(&client, &current_agent, false).await;
            Ok(AgentUpdateResult {
                agent_id: agent_id.to_owned(),
                updated: false,
                previous_version: previous_version.clone(),
                new_version: previous_version,
                message: failure.message,
                requires_manual_update: failure.requires_manual_update,
                agents: refreshed,
                update_info,
            })
        }
    }
}

async fn check_single_agent(
    client: &reqwest::Client,
    agent: &AgentInfo,
    force: bool,
) -> AgentUpdateInfo {
    let checked_at = crate::now();
    let current_version = agent.version.as_deref().and_then(extract_semver_string);
    let classification = classify_install(&agent.id, agent.path.as_deref());
    let update_command_label = classification.plan.as_ref().map(plan_label);

    let Some(remote) = classification.remote else {
        return AgentUpdateInfo {
            agent_id: agent.id.clone(),
            current_version,
            latest_version: None,
            install_source: classification.source,
            desktop_app: classification.desktop_app.map(str::to_owned),
            state: UpdateState::Unsupported,
            can_auto_update: false,
            update_command_label,
            error: None,
            checked_at,
        };
    };

    let latest_res = fetch_latest_cached(client, &remote, force).await;
    match latest_res {
        Ok(latest_version) => {
            let is_newer = current_version
                .as_deref()
                .is_some_and(|cur| compare_semver(cur, &latest_version).is_lt());
            let (state, can_auto_update) = match classification.source {
                InstallSource::DesktopBundled => (UpdateState::DesktopManaged, false),
                InstallSource::Unknown => {
                    if is_newer {
                        (UpdateState::ManualOnly, false)
                    } else {
                        (UpdateState::UpToDate, false)
                    }
                }
                InstallSource::Npm | InstallSource::SelfManaged => {
                    if is_newer {
                        (UpdateState::UpdateAvailable, classification.plan.is_some())
                    } else {
                        (UpdateState::UpToDate, false)
                    }
                }
            };
            AgentUpdateInfo {
                agent_id: agent.id.clone(),
                current_version,
                latest_version: Some(latest_version),
                install_source: classification.source,
                desktop_app: classification.desktop_app.map(str::to_owned),
                state,
                can_auto_update,
                update_command_label,
                error: None,
                checked_at,
            }
        }
        Err(error) => {
            let state = match classification.source {
                InstallSource::DesktopBundled => UpdateState::DesktopManaged,
                _ => UpdateState::CheckFailed,
            };
            AgentUpdateInfo {
                agent_id: agent.id.clone(),
                current_version,
                latest_version: None,
                install_source: classification.source,
                desktop_app: classification.desktop_app.map(str::to_owned),
                state,
                can_auto_update: false,
                update_command_label,
                error: Some(error),
                checked_at,
            }
        }
    }
}

fn plan_label(plan: &UpdatePlan) -> String {
    match plan {
        UpdatePlan::Npm { package, .. } => format!("npm install -g {package}@latest"),
        UpdatePlan::SelfManaged { label, .. } => (*label).to_owned(),
    }
}

fn http_client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(HTTP_TIMEOUT)
        .user_agent(concat!("VerreHandoff/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|err| AgentError::new(ErrorCode::Internal, format!("HTTP client error: {err}")))
}

async fn fetch_latest_cached(
    client: &reqwest::Client,
    remote: &RemoteSource,
    force: bool,
) -> std::result::Result<String, String> {
    let cache_key = match remote {
        RemoteSource::Npm(pkg) => format!("npm:{pkg}"),
        RemoteSource::GitHubLatest(repo) => format!("gh:{repo}"),
    };
    if !force {
        if let Ok(cache) = remote_cache().lock() {
            if let Some(entry) = cache.get(&cache_key) {
                if entry.fetched_at.elapsed() < CHECK_TTL {
                    return entry.result.clone();
                }
            }
        }
    }
    let result = fetch_latest_remote(client, remote).await;
    if let Ok(mut cache) = remote_cache().lock() {
        cache.insert(
            cache_key,
            CachedRemote {
                fetched_at: Instant::now(),
                result: result.clone(),
            },
        );
    }
    result
}

async fn fetch_latest_remote(
    client: &reqwest::Client,
    remote: &RemoteSource,
) -> std::result::Result<String, String> {
    match remote {
        RemoteSource::Npm(pkg) => {
            let encoded = pkg.replace('/', "%2F");
            let url = format!("https://registry.npmjs.org/{encoded}/latest");
            let resp = client
                .get(&url)
                .send()
                .await
                .map_err(|err| format!("Network error: {err}"))?;
            if !resp.status().is_success() {
                return Err(format!("npm registry returned HTTP {}", resp.status()));
            }
            #[derive(Deserialize)]
            struct NpmLatest {
                version: String,
            }
            let body: NpmLatest = resp
                .json()
                .await
                .map_err(|err| format!("Invalid npm metadata: {err}"))?;
            extract_semver_string(&body.version)
                .ok_or_else(|| format!("Unrecognized npm version: {}", body.version))
        }
        RemoteSource::GitHubLatest(repo) => {
            let url = format!("https://api.github.com/repos/{repo}/releases/latest");
            let resp = client
                .get(&url)
                .header("Accept", "application/vnd.github+json")
                .send()
                .await
                .map_err(|err| format!("Network error: {err}"))?;
            if !resp.status().is_success() {
                return Err(format!("GitHub API returned HTTP {}", resp.status()));
            }
            #[derive(Deserialize)]
            struct GhRelease {
                tag_name: String,
            }
            let body: GhRelease = resp
                .json()
                .await
                .map_err(|err| format!("Invalid GitHub release metadata: {err}"))?;
            extract_semver_string(&body.tag_name)
                .ok_or_else(|| format!("Unrecognized release tag: {}", body.tag_name))
        }
    }
}

struct UpdateFailure {
    message: String,
    requires_manual_update: bool,
}

async fn run_update_plan(plan: &UpdatePlan) -> std::result::Result<Option<String>, UpdateFailure> {
    let mut command = match plan {
        UpdatePlan::Npm { package, prefix } => {
            let npm = resolve_npm_binary().ok_or_else(|| UpdateFailure {
                message: "Could not find npm on PATH. Please update this CLI manually.".into(),
                requires_manual_update: true,
            })?;
            let mut cmd = Command::new(npm);
            cmd.arg("install")
                .arg("-g")
                .arg(format!("{package}@latest"))
                .arg("--no-audit")
                .arg("--no-fund");
            if let Some(prefix) = prefix {
                cmd.arg("--prefix").arg(prefix);
            }
            cmd.env("NPM_CONFIG_YES", "true").env("CI", "1");
            cmd
        }
        UpdatePlan::SelfManaged { binary, args, .. } => {
            let mut cmd = Command::new(binary);
            cmd.args(args);
            cmd
        }
    };

    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    let child = command.spawn().map_err(|err| UpdateFailure {
        message: format!("Failed to start update command: {err}"),
        requires_manual_update: true,
    })?;

    let output = tokio::time::timeout(UPDATE_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| UpdateFailure {
            message: "Update timed out. It may require manual confirmation or network access."
                .into(),
            requires_manual_update: true,
        })?
        .map_err(|err| UpdateFailure {
            message: format!("Update command failed: {err}"),
            requires_manual_update: true,
        })?;

    let stderr = String::from_utf8_lossy(&output.stderr);
    let stdout = String::from_utf8_lossy(&output.stdout);
    let combined = format!("{stderr}\n{stdout}");
    if output.status.success() {
        return Ok(last_non_empty_line(&combined));
    }

    Err(classify_update_failure(output.status.code(), &combined))
}

fn last_non_empty_line(output: &str) -> Option<String> {
    output
        .lines()
        .map(str::trim)
        .rfind(|line| !line.is_empty())
        .map(|line| line.chars().take(240).collect())
}

fn summarize_post_update(
    agent_id: &str,
    previous_version: Option<&str>,
    update_info: &AgentUpdateInfo,
    output_summary: Option<&str>,
) -> (bool, String, bool) {
    let new_version = update_info.current_version.as_deref();
    if update_info.state == UpdateState::UpdateAvailable && new_version == previous_version {
        let base = match (new_version, update_info.latest_version.as_deref()) {
            (Some(cur), Some(latest)) => {
                format!("{agent_id} remained at {cur} (latest {latest})")
            }
            (Some(cur), None) => format!("{agent_id} remained at {cur}"),
            _ => format!("{agent_id} did not update"),
        };
        let message = match output_summary {
            Some(summary) if !summary.is_empty() => format!("{base}: {summary}"),
            _ => base,
        };
        return (false, message, true);
    }
    let message = match (previous_version, new_version) {
        (Some(prev), Some(next)) if prev != next => {
            format!("Updated {agent_id} from {prev} to {next}")
        }
        (_, Some(next)) => format!("{agent_id} is now at {next}"),
        _ => format!("Updated {agent_id}"),
    };
    (true, message, false)
}

fn classify_update_failure(exit_code: Option<i32>, output: &str) -> UpdateFailure {
    let lower = output.to_ascii_lowercase();
    let requires_manual_update = lower.contains("eacces")
        || lower.contains("eperm")
        || lower.contains("permission denied")
        || lower.contains("access is denied")
        || lower.contains("administrator")
        || lower.contains("sudo")
        || lower.contains("unauthorized")
        || lower.contains("not logged in")
        || lower.contains("login")
        || lower.contains("authenticate")
        || lower.contains("interactive")
        || lower.contains("tty");

    let summary = last_non_empty_line(output).unwrap_or_else(|| "Update failed".into());

    let message = if requires_manual_update {
        format!("Manual update required: {summary}")
    } else if let Some(code) = exit_code {
        format!("Update failed (exit {code}): {summary}")
    } else {
        format!("Update failed: {summary}")
    };

    UpdateFailure {
        message,
        requires_manual_update,
    }
}

fn resolve_npm_binary() -> Option<PathBuf> {
    let candidates: &[&str] = if cfg!(windows) {
        &["npm.cmd", "npm.exe", "npm"]
    } else {
        &["npm"]
    };
    for dir in verre_agent_api::detection::search_directories() {
        for name in candidates {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    #[cfg(windows)]
    {
        for env_var in ["ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(root) = std::env::var_os(env_var) {
                let candidate = PathBuf::from(root).join("nodejs").join("npm.cmd");
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

fn classify_install(agent_id: &str, binary_path: Option<&str>) -> InstallClassification {
    let normalized = binary_path.map(normalize_path_for_match);
    let path = binary_path.map(Path::new);

    match agent_id {
        "codex" => {
            if let Some(norm) = normalized.as_deref() {
                if norm.contains("openai.codex_")
                    || (norm.contains("/windowsapps/") && norm.contains("codex"))
                    || norm.contains("/applications/codex.app/")
                    || norm.contains("/applications/chatgpt.app/")
                {
                    return InstallClassification {
                        source: InstallSource::DesktopBundled,
                        desktop_app: Some("Codex Desktop"),
                        remote: Some(RemoteSource::Npm("@openai/codex")),
                        plan: None,
                    };
                }
                if let Some(prefix) = detect_npm_prefix(path.unwrap(), norm, "@openai/codex") {
                    return InstallClassification {
                        source: InstallSource::Npm,
                        desktop_app: None,
                        remote: Some(RemoteSource::Npm("@openai/codex")),
                        plan: Some(UpdatePlan::Npm {
                            package: "@openai/codex",
                            prefix: Some(prefix),
                        }),
                    };
                }
            }
            InstallClassification {
                source: InstallSource::Unknown,
                desktop_app: None,
                remote: Some(RemoteSource::Npm("@openai/codex")),
                plan: None,
            }
        }
        "antigravity" => {
            if let (Some(bin), Some(norm)) = (path, normalized.as_deref()) {
                let file_name = norm.rsplit('/').next().unwrap_or_default();
                let is_agy = matches!(file_name, "agy" | "agy.exe" | "agy.cmd");
                let is_desktop =
                    norm.contains(".app/contents/") && !norm.contains("antigravity-cli");
                if is_agy && !is_desktop {
                    return InstallClassification {
                        source: InstallSource::SelfManaged,
                        desktop_app: None,
                        remote: Some(RemoteSource::GitHubLatest(
                            "google-antigravity/antigravity-cli",
                        )),
                        plan: Some(UpdatePlan::SelfManaged {
                            binary: bin.to_path_buf(),
                            args: vec!["update"],
                            label: "agy update",
                        }),
                    };
                }
            }
            InstallClassification {
                source: InstallSource::Unknown,
                desktop_app: None,
                remote: Some(RemoteSource::GitHubLatest(
                    "google-antigravity/antigravity-cli",
                )),
                plan: None,
            }
        }
        "pi" => {
            if let (Some(bin), Some(norm)) = (path, normalized.as_deref()) {
                for pkg in [
                    "@earendil-works/pi-coding-agent",
                    "@mariozechner/pi-coding-agent",
                ] {
                    if let Some(prefix) = detect_npm_prefix(bin, norm, pkg) {
                        return InstallClassification {
                            source: InstallSource::Npm,
                            desktop_app: None,
                            remote: Some(RemoteSource::Npm(pkg)),
                            plan: Some(UpdatePlan::Npm {
                                package: pkg,
                                prefix: Some(prefix),
                            }),
                        };
                    }
                }
            }
            InstallClassification {
                source: InstallSource::Unknown,
                desktop_app: None,
                remote: Some(RemoteSource::Npm("@earendil-works/pi-coding-agent")),
                plan: None,
            }
        }
        "deepseek" => {
            if let (Some(bin), Some(norm)) = (path, normalized.as_deref()) {
                if norm.contains("deepseek harness") || norm.contains("deepseek-harness.app") {
                    return InstallClassification {
                        source: InstallSource::DesktopBundled,
                        desktop_app: Some("DeepSeek Harness Desktop"),
                        remote: Some(RemoteSource::Npm("@deepseek-ai/dsh")),
                        plan: None,
                    };
                }
                if let Some(prefix) = detect_npm_prefix(bin, norm, "@deepseek-ai/dsh") {
                    return InstallClassification {
                        source: InstallSource::Npm,
                        desktop_app: None,
                        remote: Some(RemoteSource::Npm("@deepseek-ai/dsh")),
                        plan: Some(UpdatePlan::Npm {
                            package: "@deepseek-ai/dsh",
                            prefix: Some(prefix),
                        }),
                    };
                }
            }
            InstallClassification {
                source: InstallSource::Unknown,
                desktop_app: None,
                remote: Some(RemoteSource::Npm("@deepseek-ai/dsh")),
                plan: None,
            }
        }
        "claude" => {
            if let (Some(bin), Some(norm)) = (path, normalized.as_deref()) {
                if let Some(prefix) = detect_npm_prefix(bin, norm, "@anthropic-ai/claude-code") {
                    return InstallClassification {
                        source: InstallSource::Npm,
                        desktop_app: None,
                        remote: Some(RemoteSource::Npm("@anthropic-ai/claude-code")),
                        plan: Some(UpdatePlan::Npm {
                            package: "@anthropic-ai/claude-code",
                            prefix: Some(prefix),
                        }),
                    };
                }
                if norm.contains("/.local/bin/claude") {
                    return InstallClassification {
                        source: InstallSource::SelfManaged,
                        desktop_app: None,
                        remote: Some(RemoteSource::Npm("@anthropic-ai/claude-code")),
                        plan: Some(UpdatePlan::SelfManaged {
                            binary: bin.to_path_buf(),
                            args: vec!["update"],
                            label: "claude update",
                        }),
                    };
                }
            }
            InstallClassification {
                source: InstallSource::Unknown,
                desktop_app: None,
                remote: Some(RemoteSource::Npm("@anthropic-ai/claude-code")),
                plan: None,
            }
        }
        _ => InstallClassification {
            source: InstallSource::Unknown,
            desktop_app: None,
            remote: None,
            plan: None,
        },
    }
}

fn normalize_path_for_match(path: &str) -> String {
    path.trim_start_matches(r"\\?\")
        .replace('\\', "/")
        .to_ascii_lowercase()
}

fn detect_npm_prefix(path: &Path, normalized: &str, package: &str) -> Option<PathBuf> {
    let pkg_lower = package.to_ascii_lowercase();
    let needle = format!("/node_modules/{pkg_lower}");
    if let Some(idx) = normalized.find(&needle) {
        return Some(prefix_from_node_modules_index(path, idx));
    }
    // Check sibling `node_modules/<package>` (e.g. Windows `%APPDATA%\npm\pi.cmd` or Unix `<prefix>/bin/pi`)
    if let Some(parent) = path.parent() {
        let mut candidates = vec![parent.to_path_buf()];
        if parent
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case("bin"))
        {
            if let Some(grand) = parent.parent() {
                candidates.push(grand.to_path_buf());
            }
        }
        for root in candidates {
            let pkg_dir = root.join("node_modules").join(package);
            let lib_pkg_dir = root.join("lib").join("node_modules").join(package);
            if pkg_dir.is_dir() || lib_pkg_dir.is_dir() {
                return Some(root);
            }
        }
        // Inspect small Windows .cmd / .ps1 shim contents for `node_modules/<package>`
        if path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("ps1"))
        {
            if let Ok(content) = std::fs::read_to_string(path) {
                let norm_content = content.replace('\\', "/").to_ascii_lowercase();
                if norm_content.contains(&format!("node_modules/{pkg_lower}")) {
                    return Some(parent.to_path_buf());
                }
            }
        }
    }
    None
}

fn prefix_from_node_modules_index(path: &Path, norm_index: usize) -> PathBuf {
    let raw = path.to_string_lossy();
    let stripped = raw.trim_start_matches(r"\\?\");
    let prefix_str = stripped[..norm_index.min(stripped.len())].trim_end_matches(['/', '\\']);
    let prefix = PathBuf::from(prefix_str);
    // On Unix global installs, packages live in `<prefix>/lib/node_modules/...`.
    if prefix
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|name| name == "lib")
    {
        if let Some(parent) = prefix.parent() {
            return parent.to_path_buf();
        }
    }
    prefix
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Semver {
    major: u64,
    minor: u64,
    patch: u64,
    pre: Vec<PreIdent>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PreIdent {
    Num(u64),
    Alpha(String),
}

impl Ord for PreIdent {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        match (self, other) {
            (PreIdent::Num(a), PreIdent::Num(b)) => a.cmp(b),
            (PreIdent::Num(_), PreIdent::Alpha(_)) => std::cmp::Ordering::Less,
            (PreIdent::Alpha(_), PreIdent::Num(_)) => std::cmp::Ordering::Greater,
            (PreIdent::Alpha(a), PreIdent::Alpha(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for PreIdent {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Semver {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        (self.major, self.minor, self.patch)
            .cmp(&(other.major, other.minor, other.patch))
            .then_with(|| match (self.pre.is_empty(), other.pre.is_empty()) {
                (true, true) => std::cmp::Ordering::Equal,
                (true, false) => std::cmp::Ordering::Greater,
                (false, true) => std::cmp::Ordering::Less,
                (false, false) => self.pre.cmp(&other.pre),
            })
    }
}

impl PartialOrd for Semver {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

fn parse_semver(input: &str) -> Option<Semver> {
    let cleaned = input.trim().trim_start_matches(['v', 'V']);
    let without_build = cleaned.split('+').next()?;
    let (core, pre_str) = match without_build.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (without_build, None),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    let pre = pre_str
        .map(|s| {
            s.split('.')
                .filter(|seg| !seg.is_empty())
                .map(|seg| match seg.parse::<u64>() {
                    Ok(n) => PreIdent::Num(n),
                    Err(_) => PreIdent::Alpha(seg.to_owned()),
                })
                .collect()
        })
        .unwrap_or_default();
    Some(Semver {
        major,
        minor,
        patch,
        pre,
    })
}

pub(crate) fn extract_semver_string(input: &str) -> Option<String> {
    for token in input.split(|c: char| c.is_whitespace() || matches!(c, '(' | ')' | ',' | ';')) {
        let trimmed = token.trim_matches(|c: char| matches!(c, '"' | '\'' | ':' | '.'));
        if parse_semver(trimmed).is_some() {
            return Some(trimmed.trim_start_matches(['v', 'V']).to_owned());
        }
    }
    None
}

fn compare_semver(a: &str, b: &str) -> std::cmp::Ordering {
    match (parse_semver(a), parse_semver(b)) {
        (Some(sa), Some(sb)) => sa.cmp(&sb),
        _ => a.cmp(b),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_and_compares_semver_including_prereleases() {
        assert_eq!(
            extract_semver_string("codex-cli 0.172.0").as_deref(),
            Some("0.172.0")
        );
        assert_eq!(
            extract_semver_string("v0.2.2-rc.5").as_deref(),
            Some("0.2.2-rc.5")
        );
        assert_eq!(
            extract_semver_string("2.1.5 (Claude Code)").as_deref(),
            Some("2.1.5")
        );
        assert!(compare_semver("0.172.0", "0.173.0").is_lt());
        assert!(compare_semver("0.2.2-rc.5", "0.2.2").is_lt());
        assert!(compare_semver("0.2.2-rc.5", "0.2.3-alpha.1").is_lt());
        assert!(compare_semver("1.5.23", "1.5.23").is_eq());
    }

    #[test]
    fn classifies_codex_npm_vs_desktop_vs_unknown() {
        let npm = classify_install(
            "codex",
            Some(
                r"\\?\C:\Users\lonel\AppData\Roaming\npm\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\codex\codex.exe",
            ),
        );
        assert_eq!(npm.source, InstallSource::Npm);
        assert_eq!(
            npm.plan,
            Some(UpdatePlan::Npm {
                package: "@openai/codex",
                prefix: Some(PathBuf::from(r"C:\Users\lonel\AppData\Roaming\npm")),
            })
        );

        let desktop = classify_install(
            "codex",
            Some(
                r"C:\Program Files\WindowsApps\OpenAI.Codex_26.5.1.0_x64__abc\app\resources\codex.exe",
            ),
        );
        assert_eq!(desktop.source, InstallSource::DesktopBundled);
        assert_eq!(desktop.desktop_app, Some("Codex Desktop"));
        assert_eq!(desktop.plan, None);

        let mac_desktop = classify_install(
            "codex",
            Some("/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex"),
        );
        assert_eq!(mac_desktop.source, InstallSource::DesktopBundled);
        assert_eq!(mac_desktop.plan, None);

        let custom = classify_install("codex", Some(r"D:\custom-tools\codex.exe"));
        assert_eq!(custom.source, InstallSource::Unknown);
        assert_eq!(custom.plan, None);
    }

    #[test]
    fn classifies_dsh_desktop_vs_npm_and_antigravity_self_managed() {
        let dsh_desktop = classify_install(
            "deepseek",
            Some(
                r"C:\Users\lonel\AppData\Local\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd",
            ),
        );
        assert_eq!(dsh_desktop.source, InstallSource::DesktopBundled);
        assert_eq!(dsh_desktop.desktop_app, Some("DeepSeek Harness Desktop"));
        assert_eq!(dsh_desktop.plan, None);

        let dsh_npm = classify_install(
            "deepseek",
            Some("/usr/local/lib/node_modules/@deepseek-ai/dsh/bin/dsh.js"),
        );
        assert_eq!(dsh_npm.source, InstallSource::Npm);
        assert_eq!(
            dsh_npm.plan,
            Some(UpdatePlan::Npm {
                package: "@deepseek-ai/dsh",
                prefix: Some(PathBuf::from("/usr/local")),
            })
        );

        for binary in [
            r"C:\Users\developer\.local\bin\agy.exe",
            "/home/developer/.local/bin/agy",
            "/Users/developer/.local/bin/agy",
        ] {
            let agy = classify_install("antigravity", Some(binary));
            assert_eq!(agy.source, InstallSource::SelfManaged, "{binary}");
            assert!(matches!(agy.plan, Some(UpdatePlan::SelfManaged { .. })));
        }
    }

    #[test]
    fn classifies_permission_and_auth_update_failures_as_manual() {
        let perm = classify_update_failure(Some(1), "npm error EACCES: permission denied");
        assert!(perm.requires_manual_update);
        assert!(perm.message.contains("Manual update required"));

        let net = classify_update_failure(Some(1), "npm error network timeout");
        assert!(!net.requires_manual_update);
        assert!(net.message.contains("exit 1"));
    }

    #[test]
    fn summarize_post_update_flags_unchanged_version_when_update_still_available() {
        let base_info = AgentUpdateInfo {
            agent_id: "antigravity".into(),
            current_version: Some("1.5.24".into()),
            latest_version: Some("1.5.25".into()),
            install_source: InstallSource::SelfManaged,
            desktop_app: None,
            state: UpdateState::UpdateAvailable,
            can_auto_update: true,
            update_command_label: Some("agy update".into()),
            error: None,
            checked_at: 0,
        };

        let (updated, message, manual) = summarize_post_update(
            "antigravity",
            Some("1.5.24"),
            &base_info,
            Some("Could not replace binary"),
        );
        assert!(!updated);
        assert!(manual);
        assert!(message.contains("remained at 1.5.24 (latest 1.5.25)"));
        assert!(message.contains("Could not replace binary"));

        let upgraded_info = AgentUpdateInfo {
            current_version: Some("1.5.25".into()),
            state: UpdateState::UpToDate,
            can_auto_update: false,
            ..base_info.clone()
        };
        let (updated, message, manual) =
            summarize_post_update("antigravity", Some("1.5.24"), &upgraded_info, None);
        assert!(updated);
        assert!(!manual);
        assert_eq!(message, "Updated antigravity from 1.5.24 to 1.5.25");

        let already_latest = summarize_post_update(
            "antigravity",
            Some("1.5.25"),
            &upgraded_info,
            Some("Already up to date"),
        );
        assert!(already_latest.0);
        assert!(!already_latest.2);
        assert_eq!(already_latest.1, "antigravity is now at 1.5.25");
    }
}
