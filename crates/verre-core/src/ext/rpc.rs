use std::{path::Path, sync::Arc};

use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;
use verre_agent_api::{AgentError, Result};
use verre_proto::rpc::{Empty, ErrorCode, ThreadIdParams};

use crate::{bad_request, files, internal, service::check_project_path, Core};

pub(crate) struct ExtReply {
    pub(crate) value: Value,
    pub(crate) subscribe_thread: Option<String>,
}

pub(crate) async fn dispatch(
    core: &Arc<Core>,
    remote: bool,
    device_key: &str,
    method: &str,
    params: Value,
) -> Option<Result<ExtReply>> {
    match method {
        "agents.codexUsageLimits" => Some(codex_usage_limits(core).await),
        "agents.checkUpdates" => Some(agents_check_updates(core, params).await),
        "agents.update" => Some(agents_update(core, remote, params).await),
        "threads.compact" => Some(threads_compact(core, params).await),
        "threads.codexCommand" => Some(threads_codex_command(core, params).await),
        "projects.icon" | "projects.images" => {
            Some(projects_icon_or_images(core, method, params).await)
        }
        "handoff.groups" => Some(reply(super::handoff::groups(core))),
        "handoff.group" => Some(handoff_group(core, params).await),
        "handoff.find" => Some(handoff_find(core, params).await),
        "handoff.branchContext" => Some(handoff_branch_context(core, params).await),
        "handoff.turn" => Some(handoff_turn(core, remote, device_key, params).await),
        "handoff.link" => Some(handoff_link(core, params).await),
        _ => None,
    }
}

async fn handoff_find(core: &Arc<Core>, params: Value) -> Result<ExtReply> {
    let params: verre_proto::rpc::ThreadFindParams = parse(params)?;
    reply(super::handoff::find(core, &params.thread_id, &params.query).await?)
}

async fn handoff_branch_context(core: &Arc<Core>, params: Value) -> Result<ExtReply> {
    reply(super::handoff::branch_context(core, parse(params)?).await?)
}

async fn codex_usage_limits(core: &Arc<Core>) -> Result<ExtReply> {
    core.check_agent_enabled("codex")?;
    let registry = core.registry();
    let agent = registry.get("codex")?;
    reply(agent.codex_usage_limits().await?)
}

async fn agents_check_updates(core: &Arc<Core>, params: Value) -> Result<ExtReply> {
    #[derive(serde::Deserialize, Default)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        #[serde(default)]
        force: bool,
    }
    let params: Params = if params.is_null() {
        Params::default()
    } else {
        parse(params)?
    };
    reply(super::agent_updates::check_updates(core, params.force).await?)
}

async fn agents_update(core: &Arc<Core>, remote: bool, params: Value) -> Result<ExtReply> {
    if remote {
        return Err(AgentError::new(
            ErrorCode::Unauthorized,
            "Agent updates can only be run from the local host",
        ));
    }
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        agent_id: String,
    }
    let params: Params = parse(params)?;
    reply(super::agent_updates::update_agent(core, &params.agent_id).await?)
}

async fn threads_compact(core: &Arc<Core>, params: Value) -> Result<ExtReply> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        thread_id: String,
        #[serde(default)]
        instructions: String,
    }
    let params: Params = parse(params)?;
    let core = Arc::clone(core);
    tokio::spawn(async move {
        let _guard = core.handoff_operations.lock().await;
        let group = super::handoff::group(&core, &params.thread_id);
        if group.active != params.thread_id {
            return Err(bad_request("Select the active session first"));
        }
        core.thread(&params.thread_id)
            .await?
            .compact(params.instructions.trim())
            .await
    })
    .await
    .map_err(internal)??;
    reply(Empty {})
}

async fn threads_codex_command(core: &Arc<Core>, params: Value) -> Result<ExtReply> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        thread_id: String,
        command: String,
        #[serde(default)]
        argument: String,
        #[serde(default)]
        confirmed: bool,
    }
    let params: Params = parse(params)?;
    if params.command == "feedback" && !params.confirmed {
        return Err(bad_request("Explicit log-upload confirmation is required"));
    }
    if !matches!(params.command.as_str(), "feedback" | "goal") {
        return Err(bad_request("Unknown native command"));
    }
    let _guard = core.handoff_operations.lock().await;
    let group = super::handoff::group(core, &params.thread_id);
    if group.active != params.thread_id {
        return Err(bad_request("Select the active Codex session first"));
    }
    let thread = core.thread(&params.thread_id).await?;
    reply(
        thread
            .codex_command(&params.command, &params.argument)
            .await?,
    )
}

async fn projects_icon_or_images(
    core: &Arc<Core>,
    method: &str,
    params: Value,
) -> Result<ExtReply> {
    #[derive(serde::Deserialize)]
    struct Params {
        path: String,
        file: Option<String>,
        query: Option<String>,
    }
    let params: Params = parse(params)?;
    let project = core
        .projects()?
        .into_iter()
        .find(|p| p.path == params.path)
        .ok_or_else(|| bad_request("Unknown project"))?;
    let root = files::directory(Path::new(&project.path))?;
    if method == "projects.images" {
        reply(
            tokio::task::spawn_blocking(move || {
                super::project_icons::images(&root, &params.query.unwrap_or_default())
            })
            .await
            .map_err(internal)?,
        )
    } else {
        reply(
            tokio::task::spawn_blocking(move || match params.file {
                Some(file) => super::project_icons::read(&root, &file).map(Some),
                None => Ok(super::project_icons::resolve(
                    &root,
                    project.icon.as_deref(),
                )),
            })
            .await
            .map_err(internal)??,
        )
    }
}

async fn handoff_group(core: &Arc<Core>, params: Value) -> Result<ExtReply> {
    let params: ThreadIdParams = parse(params)?;
    core.thread(&params.thread_id).await?;
    reply(super::handoff::group(core, &params.thread_id))
}

async fn handoff_turn(
    core: &Arc<Core>,
    remote: bool,
    device_key: &str,
    params: Value,
) -> Result<ExtReply> {
    let params: super::handoff::TurnParams = parse(params)?;
    let recover_only = params.recover_only.unwrap_or_default();
    let id = params.client_message_id.clone().filter(|id| !id.is_empty());
    if id.as_ref().is_some_and(|id| id.len() > 128) {
        return Err(bad_request("Client message ID is too long"));
    }
    let id = id.ok_or_else(|| {
        bad_request(if recover_only {
            "A client message ID is required to recover delivery"
        } else {
            "A client message ID is required"
        })
    })?;
    let key = (device_key.to_owned(), id);
    if remote && !recover_only {
        let summary = core
            .thread(&params.thread_id)
            .await?
            .snapshot(Some(1))
            .thread;
        let cwd = summary
            .cwd
            .ok_or_else(|| bad_request("No conversation workspace"))?;
        let path = files::directory(Path::new(&cwd)).map_err(|_| {
            AgentError::new(
                ErrorCode::Unauthorized,
                "Path is outside known project roots",
            )
        })?;
        check_project_path(&path, &core.projects()?)?;
    }
    let key = serde_json::to_string(&key).map_err(internal)?;
    let core_owned = Arc::clone(core);
    let result = tokio::spawn(async move { super::handoff::turn(&core_owned, params, key).await })
        .await
        .map_err(internal)??;
    let thread_id = result.thread.id.clone();
    Ok(ExtReply {
        value: serde_json::to_value(result).map_err(internal)?,
        subscribe_thread: Some(thread_id),
    })
}

async fn handoff_link(core: &Arc<Core>, params: Value) -> Result<ExtReply> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct LinkParams {
        source_id: String,
        target_id: String,
    }
    let params: LinkParams = parse(params)?;
    let source = core
        .thread(&params.source_id)
        .await?
        .snapshot(Some(1))
        .thread;
    let target = core
        .thread(&params.target_id)
        .await?
        .snapshot(Some(1))
        .thread;
    if source.id == target.id || source.agent_id == target.agent_id || source.cwd != target.cwd {
        return Err(bad_request(
            "Handoff requires different agents in the same workspace",
        ));
    }
    let members = core.home.change_state(|state| {
        super::handoff::link(&mut state.handoff_groups, &source, &target)
    })??;
    reply(serde_json::json!({ "members": members }))
}

fn parse<T: DeserializeOwned>(params: Value) -> Result<T> {
    let params = if params.is_null() {
        Value::Object(Default::default())
    } else {
        params
    };
    serde_json::from_value(params)
        .map_err(|error| bad_request(format!("Invalid parameters: {error}")))
}

fn reply(value: impl Serialize) -> Result<ExtReply> {
    Ok(ExtReply {
        value: serde_json::to_value(value).map_err(internal)?,
        subscribe_thread: None,
    })
}
