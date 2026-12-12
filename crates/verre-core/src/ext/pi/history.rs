//! Read-only Pi JSONL history. Native session files are never edited by Verre.
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};
use verre_agent_api::{ItemDraft, Result, SessionPage, SessionRecord, Transcript};
use verre_proto::{
    ContentBlock, ItemKind, NoticeLevel, StopReason, ThreadSource, ToolCall, ToolContent, ToolKind,
    ToolStatus,
};

pub(super) fn str_at<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key)?.as_str()
}
pub(super) fn text(value: &Value) -> String {
    if let Some(s) = value.as_str() {
        return s.to_owned();
    }
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter(|part| part["type"] == "text")
        .filter_map(|part| str_at(part, "text"))
        .collect::<Vec<_>>()
        .join("\n")
}
pub(super) fn content(value: &Value) -> Vec<ContentBlock> {
    if let Some(s) = value.as_str() {
        return vec![ContentBlock::Text { text: s.into() }];
    }
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|part| match part["type"].as_str()? {
            "text" => Some(ContentBlock::Text {
                text: str_at(part, "text")?.into(),
            }),
            "image" => Some(ContentBlock::Image {
                mime_type: str_at(part, "mimeType")?.into(),
                data: str_at(part, "data").map(str::to_owned),
                uri: None,
            }),
            _ => None,
        })
        .collect()
}
pub(super) fn message_id(message: &Value) -> String {
    format!(
        "pi-msg:{}:{}",
        message["timestamp"].as_i64().unwrap_or_default(),
        message["role"].as_str().unwrap_or("unknown")
    )
}
pub(super) fn tool_id(id: &str) -> String {
    format!("pi-tool:{id}")
}
pub(super) fn item(id: String, turn: Option<&str>, ts: Option<i64>, kind: ItemKind) -> ItemDraft {
    ItemDraft {
        id,
        ts,
        turn_id: turn.map(str::to_owned),
        kind,
    }
}
pub(super) fn tool_kind(name: &str) -> ToolKind {
    match name.to_ascii_lowercase().as_str() {
        "read" => ToolKind::Read,
        "edit" | "write" => ToolKind::Edit,
        "bash" | "powershell" | "pwsh" | "sh" | "shell" => ToolKind::Execute,
        "find" | "grep" | "ls" => ToolKind::Search,
        "subagent" | "agent" | "task" | "delegate" | "spawn_agent" | "invoke_subagent" => {
            ToolKind::Agent
        }
        n if n.starts_with("mcp__") => ToolKind::Mcp,
        _ => ToolKind::Other,
    }
}
fn first_arg<'a>(input: Option<&'a Value>, keys: &[&str]) -> Option<&'a str> {
    let input = input?;
    keys.iter().find_map(|key| {
        input
            .get(*key)?
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    })
}
fn tool_title(name: &str, kind: ToolKind, input: Option<&Value>) -> String {
    let derived = match kind {
        ToolKind::Execute => first_arg(input, &["command", "cmd", "commandLine", "CommandLine"]),
        ToolKind::Read | ToolKind::Edit => first_arg(input, &["path", "file_path", "filePath"]),
        ToolKind::Agent => first_arg(
            input,
            &[
                "role",
                "Role",
                "agent",
                "description",
                "task",
                "Task",
                "prompt",
                "Prompt",
            ],
        ),
        _ => None,
    };
    match derived {
        Some(value) => {
            let line = value.lines().next().unwrap_or(value).trim();
            if line.chars().count() > 80 {
                format!("{}…", line.chars().take(80).collect::<String>())
            } else {
                line.to_owned()
            }
        }
        None => name.into(),
    }
}
pub(super) fn refresh_tool_display(value: &mut ToolCall) {
    let name = value.name.as_deref().unwrap_or("tool");
    value.kind = tool_kind(name);
    value.title = tool_title(name, value.kind, value.input.as_ref());
    value.content = tool_content(value.kind, value.input.as_ref(), value.output.as_ref());
}
fn tool_content(kind: ToolKind, input: Option<&Value>, output: Option<&Value>) -> Vec<ToolContent> {
    let text_out = output
        .map(|value| {
            let raw = text(value);
            if !raw.is_empty() {
                raw
            } else {
                text(&value["content"])
            }
        })
        .unwrap_or_default();
    if kind == ToolKind::Execute {
        let command =
            first_arg(input, &["command", "cmd", "commandLine", "CommandLine"]).map(str::to_owned);
        let cwd = first_arg(input, &["cwd", "workdir", "workingDirectory"]).map(str::to_owned);
        if command.is_some() || !text_out.is_empty() {
            return vec![ToolContent::Terminal {
                command,
                cwd,
                output: text_out,
                exit_code: output
                    .and_then(|value| {
                        value["exitCode"]
                            .as_i64()
                            .or_else(|| value["exit_code"].as_i64())
                    })
                    .and_then(|code| i32::try_from(code).ok()),
            }];
        }
    } else if !text_out.is_empty() {
        return vec![ToolContent::Text { text: text_out }];
    }
    Vec::new()
}
pub(super) fn tool(
    call_id: &str,
    name: &str,
    status: ToolStatus,
    input: Option<Value>,
    output: Option<Value>,
) -> ToolCall {
    let kind = tool_kind(name);
    let title = tool_title(name, kind, input.as_ref());
    let content = tool_content(kind, input.as_ref(), output.as_ref());
    ToolCall {
        call_id: call_id.into(),
        kind,
        name: Some(name.into()),
        title,
        status,
        input,
        output,
        content,
        locations: vec![],
        child_thread_ids: vec![],
    }
}
pub(super) fn stop_reason(message: &Value) -> StopReason {
    match message["stopReason"].as_str() {
        Some("aborted") => StopReason::Cancelled,
        Some("error") => StopReason::Error,
        Some("length") => StopReason::MaxTokens,
        _ => StopReason::EndTurn,
    }
}
pub(super) fn message_items(message: &Value, turn: Option<&str>) -> Vec<ItemDraft> {
    let base = message_id(message);
    let ts = message["timestamp"].as_i64();
    match message["role"].as_str() {
        Some("user") => vec![item(
            base,
            turn,
            ts,
            ItemKind::UserMessage {
                content: content(&message["content"]),
            },
        )],
        Some("assistant") => {
            let mut result = Vec::new();
            let thought = message["content"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|part| part["type"] == "thinking")
                .filter_map(|part| str_at(part, "thinking"))
                .collect::<Vec<_>>()
                .join("\n");
            if !thought.is_empty() {
                result.push(item(
                    format!("{base}:reasoning"),
                    turn,
                    ts,
                    ItemKind::Reasoning {
                        text: thought,
                        streaming: false,
                    },
                ));
            }
            let s = text(&message["content"]);
            if !s.is_empty() {
                result.push(item(
                    format!("{base}:text"),
                    turn,
                    ts,
                    ItemKind::AgentMessage {
                        text: s,
                        streaming: false,
                    },
                ));
            }
            if let Some(error) = str_at(message, "errorMessage").filter(|s| !s.is_empty()) {
                result.push(item(
                    format!("{base}:error"),
                    turn,
                    ts,
                    ItemKind::Notice {
                        level: NoticeLevel::Error,
                        text: error.into(),
                        detail: None,
                    },
                ));
            }
            result
        }
        _ => vec![],
    }
}
fn timestamp(path: &Path) -> i64 {
    fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |t| t.as_millis() as i64)
}
fn read_rows(path: &Path) -> Result<Vec<Value>> {
    let file = fs::File::open(path).map_err(crate::internal)?;
    let mut rows = Vec::new();
    for line in BufReader::new(file).lines() {
        let line = line.map_err(crate::internal)?;
        if line.trim().is_empty() {
            continue;
        }
        rows.push(serde_json::from_str(&line).map_err(crate::internal)?);
    }
    Ok(rows)
}
/// The latest persisted entry is the leaf when the native session is reopened.
/// Walk parents, never concatenate abandoned sibling branches.
fn active_branch(rows: &[Value]) -> Vec<&Value> {
    let by_id: HashMap<_, _> = rows
        .iter()
        .skip(1)
        .filter_map(|row| Some((str_at(row, "id")?, row)))
        .collect();
    let mut cursor = rows.iter().rev().find_map(|row| str_at(row, "id"));
    let mut seen = HashSet::new();
    let mut branch = Vec::new();
    while let Some(id) = cursor {
        if !seen.insert(id) {
            break;
        }
        let Some(row) = by_id.get(id) else {
            break;
        };
        branch.push(*row);
        cursor = str_at(row, "parentId");
    }
    branch.reverse();
    branch
}
pub(super) fn user_entry_after_turn(path: &Path, turn: &str) -> Result<Option<String>> {
    let rows = read_rows(path)?;
    let branch = active_branch(&rows);
    let mut users = branch
        .iter()
        .copied()
        .filter(|row| row["type"] == "message" && row["message"]["role"] == "user");
    if !users
        .by_ref()
        .any(|row| message_id(&row["message"]) == turn)
    {
        return Err(super::bad(
            "Pi fork checkpoint was not found in the active session",
        ));
    }
    users
        .next()
        .map(|row| {
            str_at(row, "id")
                .map(str::to_owned)
                .ok_or_else(|| super::bad("Pi fork boundary has no native entry ID"))
        })
        .transpose()
}

fn transcript(rows: &[Value]) -> Transcript {
    let mut items = Vec::new();
    let mut turn: Option<String> = None;
    let mut last_assistant: Option<(StopReason, Option<i64>)> = None;
    let mut tools = BTreeMap::<String, ToolCall>::new();
    let mut usage = None;
    let finish = |items: &mut Vec<ItemDraft>,
                  turn: &Option<String>,
                  last: &mut Option<(StopReason, Option<i64>)>,
                  usage: &mut Option<verre_proto::TokenUsage>| {
        if let (Some(turn), Some((reason, ts))) = (turn, last.take()) {
            items.push(ItemDraft::turn_end(turn, reason, ts, None, usage.take()));
        }
    };
    for row in active_branch(rows) {
        if row["type"] != "message" {
            continue;
        }
        let message = &row["message"];
        match message["role"].as_str() {
            Some("user") => {
                finish(&mut items, &turn, &mut last_assistant, &mut usage);
                turn = Some(message_id(message));
                items.extend(message_items(message, turn.as_deref()));
            }
            Some("assistant") => {
                super::add_message_usage(&mut usage, &message["usage"]);
                items.extend(message_items(message, turn.as_deref()));
                for part in message["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|p| p["type"] == "toolCall")
                {
                    if let (Some(id), Some(name)) = (str_at(part, "id"), str_at(part, "name")) {
                        let value = tool(
                            id,
                            name,
                            ToolStatus::InProgress,
                            part.get("arguments").cloned(),
                            None,
                        );
                        tools.insert(id.into(), value.clone());
                        items.push(item(
                            tool_id(id),
                            turn.as_deref(),
                            message["timestamp"].as_i64(),
                            ItemKind::ToolCall(value),
                        ));
                    }
                }
                last_assistant = Some((stop_reason(message), message["timestamp"].as_i64()));
            }
            Some("toolResult") => {
                if let Some(id) = str_at(message, "toolCallId") {
                    let mut value = tools.remove(id).unwrap_or_else(|| {
                        tool(
                            id,
                            str_at(message, "toolName").unwrap_or("tool"),
                            ToolStatus::InProgress,
                            None,
                            None,
                        )
                    });
                    value.status = if message["isError"] == true {
                        ToolStatus::Failed
                    } else {
                        ToolStatus::Completed
                    };
                    value.output = message.get("content").cloned();
                    refresh_tool_display(&mut value);
                    if let Some(old) = items.iter_mut().find(|i| i.id == tool_id(id)) {
                        old.kind = ItemKind::ToolCall(value);
                    } else {
                        items.push(item(
                            tool_id(id),
                            turn.as_deref(),
                            message["timestamp"].as_i64(),
                            ItemKind::ToolCall(value),
                        ));
                    }
                }
            }
            _ => {}
        }
    }
    finish(&mut items, &turn, &mut last_assistant, &mut usage);
    Transcript {
        items,
        ..Default::default()
    }
}
fn files(root: &Path) -> Vec<PathBuf> {
    let mut stack = vec![root.to_owned()];
    let mut out = Vec::new();
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(dir) else {
            continue;
        };
        for e in entries.flatten() {
            let Ok(ty) = e.file_type() else { continue };
            if ty.is_dir() && !ty.is_symlink() {
                stack.push(e.path());
            } else if ty.is_file() && e.path().extension().is_some_and(|s| s == "jsonl") {
                out.push(e.path());
            }
        }
    }
    out
}
pub(super) fn locate(root: &Path, id: &str) -> Result<PathBuf> {
    for path in files(root) {
        let Ok(file) = fs::File::open(&path) else {
            continue;
        };
        let Some(Ok(line)) = BufReader::new(file).lines().next() else {
            continue;
        };
        let Ok(header) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if header["type"] == "session" && str_at(&header, "id") == Some(id) {
            return Ok(path);
        }
    }
    Err(crate::not_found("Pi native session not found"))
}
pub(super) fn read(root: &Path, id: &str) -> Result<Transcript> {
    Ok(transcript(&read_rows(&locate(root, id)?)?))
}
pub(super) fn list(root: &Path) -> SessionPage {
    let mut page = SessionPage::default();
    for path in files(root) {
        let Ok(rows) = read_rows(&path) else {
            page.incomplete = true;
            continue;
        };
        let Some(header) = rows.first() else { continue };
        if header["type"] != "session" {
            continue;
        }
        let Some(id) = str_at(header, "id") else {
            continue;
        };
        let branch = active_branch(&rows);
        let first = branch
            .iter()
            .find(|row| row["message"]["role"] == "user")
            .map(|row| text(&row["message"]["content"]));
        let name = branch
            .iter()
            .rev()
            .find(|row| row["type"] == "session_info")
            .and_then(|row| str_at(row, "name"));
        let model = branch
            .iter()
            .rev()
            .find(|row| row["type"] == "model_change")
            .and_then(|row| {
                Some(format!(
                    "{}/{}",
                    str_at(row, "provider")?,
                    str_at(row, "modelId")?
                ))
            });
        let created_at = branch
            .iter()
            .find_map(|row| row["message"]["timestamp"].as_i64());
        let updated_at = branch
            .iter()
            .filter_map(|row| row["message"]["timestamp"].as_i64())
            .max()
            .unwrap_or_else(|| timestamp(&path));
        let title = name
            .map(str::to_owned)
            .or_else(|| first.as_ref().map(|s| s.chars().take(100).collect()))
            .unwrap_or_else(|| "Pi session".into());
        page.sessions.push(SessionRecord {
            native_id: id.into(),
            title,
            preview: first.map(|s| s.chars().take(300).collect()),
            cwd: str_at(header, "cwd").map(PathBuf::from),
            created_at,
            updated_at,
            source: ThreadSource::Cli,
            origin: Some("Pi JSONL".into()),
            model,
            resumable: true,
            parent_native_id: str_at(header, "parentSession")
                .or_else(|| str_at(header, "parentSessionId"))
                .or_else(|| str_at(header, "parentThreadId"))
                .map(str::to_owned),
            internal: false,
        });
    }
    page
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn reads_only_latest_branch_and_visible_messages() {
        let rows = vec![
            json!({"type":"session","id":"s"}),
            json!({"type":"message","id":"a","parentId":null,"message":{"role":"user","content":"root","timestamp":1}}),
            json!({"type":"message","id":"b","parentId":"a","message":{"role":"assistant","content":[{"type":"text","text":"abandoned"}],"timestamp":2}}),
            json!({"type":"message","id":"c","parentId":"a","message":{"role":"user","content":"latest","timestamp":3}}),
            json!({"type":"message","id":"d","parentId":"c","message":{"role":"assistant","content":[{"type":"text","text":"answer"}],"timestamp":4}}),
        ];
        let result = transcript(&rows);
        assert!(!format!("{:?}", result.items).contains("abandoned"));
        assert!(format!("{:?}", result.items).contains("latest"));
        let mut file = tempfile::NamedTempFile::new().unwrap();
        use std::io::Write;
        for row in &rows {
            writeln!(file, "{row}").unwrap();
        }
        assert_eq!(
            user_entry_after_turn(file.path(), "pi-msg:1:user")
                .unwrap()
                .as_deref(),
            Some("c")
        );
        assert_eq!(
            user_entry_after_turn(file.path(), "pi-msg:3:user").unwrap(),
            None
        );
        assert!(user_entry_after_turn(file.path(), "missing").is_err());
    }

    #[test]
    fn classifies_pi_subagent_and_powershell_tools_with_readable_content() {
        let agent = tool(
            "call-1",
            "subagent",
            ToolStatus::Completed,
            Some(json!({"role": "Code Auditor", "task": "Inspect links.rs"})),
            Some(json!([{"type": "text", "text": "Done auditing"}])),
        );
        assert_eq!(agent.kind, ToolKind::Agent);
        assert_eq!(agent.title, "Code Auditor");
        assert_eq!(
            agent.content,
            vec![ToolContent::Text {
                text: "Done auditing".into()
            }]
        );

        let shell = tool(
            "call-2",
            "powershell",
            ToolStatus::Completed,
            Some(json!({"command": "pi -p hello", "cwd": "L:/Web/verre"})),
            Some(json!({"content": [{"type": "text", "text": "ok"}], "exitCode": 0})),
        );
        assert_eq!(shell.kind, ToolKind::Execute);
        assert_eq!(shell.title, "pi -p hello");
        assert_eq!(
            shell.content,
            vec![ToolContent::Terminal {
                command: Some("pi -p hello".into()),
                cwd: Some("L:/Web/verre".into()),
                output: "ok".into(),
                exit_code: Some(0),
            }]
        );
    }

    #[test]
    fn emits_reasoning_before_agent_message_in_history() {
        let rows = vec![
            json!({"type":"session","id":"s"}),
            json!({"type":"message","id":"a","parentId":null,"message":{"role":"user","content":"hi","timestamp":1}}),
            json!({"type":"message","id":"b","parentId":"a","message":{"role":"assistant","content":[{"type":"thinking","thinking":"plan"},{"type":"text","text":"reply"}],"timestamp":2}}),
        ];
        let result = transcript(&rows);
        assert!(matches!(result.items[1].kind, ItemKind::Reasoning { .. }));
        assert!(matches!(
            result.items[2].kind,
            ItemKind::AgentMessage { .. }
        ));
    }
}
