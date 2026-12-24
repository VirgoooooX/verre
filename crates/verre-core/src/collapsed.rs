//! Tool calls as a client shows them before the user opens one. A timeline page carries these, so
//! its size follows what is on screen instead of what the tools printed.

use verre_proto::*;

/// A body up to this size travels with its item: asking for it later would cost more.
pub(crate) const INLINE_TOOL_BYTES: usize = 1024;
/// Match the fork renderer’s bounded Myers search.
const MYERS_MAX_D: isize = 2000;

/// A call that can still change keeps its body, which the client shows while it runs.
pub(crate) fn collapses(tool: &ToolCall, body_bytes: usize) -> bool {
    body_bytes > INLINE_TOOL_BYTES
        && matches!(
            tool.status,
            ToolStatus::Completed | ToolStatus::Failed | ToolStatus::Cancelled
        )
}

pub(crate) fn collapse(tool: &mut ToolCall) {
    let files = tool
        .content
        .iter()
        .filter_map(|block| match block {
            ToolContent::Diff {
                path,
                old_text,
                new_text,
                unified,
            } => {
                let (additions, deletions) = line_counts(
                    old_text.as_deref(),
                    new_text.as_deref().unwrap_or_default(),
                    unified.as_deref(),
                );
                Some(ToolFileStats {
                    path: path.clone(),
                    additions,
                    deletions,
                })
            }
            _ => None,
        })
        .collect();
    let exit_code = tool.content.iter().find_map(|block| match block {
        ToolContent::Terminal { exit_code, .. } => *exit_code,
        _ => None,
    });
    let subagent = tool
        .output
        .as_ref()
        .and_then(|output| output.get("subagentItems"))
        .and_then(|items| items.as_array())
        .is_some_and(|items| !items.is_empty());
    tool.input = None;
    tool.output = None;
    tool.content = vec![ToolContent::Omitted {
        files,
        exit_code,
        subagent,
    }];
}

/// Counts what `diffLines.ts` shows, so a row reads the same before and after its
/// body arrives.
fn line_counts(old: Option<&str>, new: &str, unified: Option<&str>) -> (u32, u32) {
    if let Some(unified) = unified.filter(|text| !text.is_empty()) {
        if !unified.split('\n').any(|line| line.starts_with("@@")) {
            return (unified.split('\n').count() as u32, 0);
        }
        let mut counts = (0, 0);
        let mut in_hunk = false;
        for line in unified.split('\n') {
            if line.starts_with("@@") {
                in_hunk = true;
            } else if line.starts_with("diff --git") {
                in_hunk = false;
            }
            if !in_hunk && (line.starts_with("--- ") || line.starts_with("+++ ")) {
                continue;
            }
            match line.as_bytes().first() {
                Some(b'+') => counts.0 += 1,
                Some(b'-') => counts.1 += 1,
                _ => {}
            }
        }
        return counts;
    }
    let new: Vec<_> = new.split('\n').collect();
    let Some(old) = old else {
        return (new.len() as u32, 0);
    };
    let old: Vec<_> = old.split('\n').collect();
    let head = old.iter().zip(&new).take_while(|(a, b)| a == b).count();
    let (a, b) = (&old[head..], &new[head..]);
    let tail = a
        .iter()
        .rev()
        .zip(b.iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let (a, b) = (&a[..a.len() - tail], &b[..b.len() - tail]);
    let (n, m) = (a.len() as isize, b.len() as isize);
    let max = (n + m).min(MYERS_MAX_D);
    // We need only the edit distance, not the renderer's backtracking trace.
    let offset = max + 1;
    let mut v = vec![0isize; (2 * max + 3) as usize];
    for d in 0..=max {
        for k in (-d..=d).step_by(2) {
            let i = (k + offset) as usize;
            let mut x = if k == -d || (k != d && v[i - 1] < v[i + 1]) {
                v[i + 1]
            } else {
                v[i - 1] + 1
            };
            let mut y = x - k;
            while x < n && y < m && a[x as usize] == b[y as usize] {
                x += 1;
                y += 1;
            }
            v[i] = x;
            if x == n && y == m {
                return (((d + m - n) / 2) as u32, ((d + n - m) / 2) as u32);
            }
        }
    }
    (m as u32, n as u32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_match_what_the_client_draws() {
        assert_eq!(line_counts(Some("a\nb\nc"), "a\nx\nc\nd", None), (2, 1));
        assert_eq!(
            line_counts(Some("a\nb\nc\nd"), "b\nd\na\nc", None),
            (2, 2),
            "a reordered file keeps its longest common run"
        );
        assert_eq!(line_counts(Some("same"), "same", None), (0, 0));
        assert_eq!(line_counts(None, "one\ntwo", None), (2, 0));
        assert_eq!(line_counts(Some("old"), "", Some("+x\ny")), (2, 0));
        assert_eq!(
            line_counts(
                None,
                "",
                Some("--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n ctx\n-old\n+new\n+more")
            ),
            (2, 1)
        );
        let comments = "diff --git a/f b/f\nindex 1..2 100644\n--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n--- old note\n+-- new note\n ctx\n@@ -9 +9 @@\n--- i;\n+++ i;\n";
        assert_eq!(line_counts(None, "", Some(comments)), (2, 2));
        let long = "line\n".repeat(2500);
        assert_eq!(line_counts(Some(&long), &long, None), (0, 0));
        let changed = format!(
            "{}changed\n{}",
            "line\n".repeat(1250),
            "line\n".repeat(1249)
        );
        assert_eq!(line_counts(Some(&long), &changed, None), (1, 1));
        let replaced = "other\n".repeat(2500);
        assert_eq!(line_counts(Some(&long), &replaced, None), (2500, 2500));
    }

    #[test]
    fn a_collapsed_call_keeps_what_its_row_shows() {
        let mut tool = ToolCall {
            call_id: "c".into(),
            kind: ToolKind::Execute,
            name: Some("Bash".into()),
            title: "cargo test".into(),
            status: ToolStatus::Failed,
            input: Some(serde_json::json!({ "command": "cargo test" })),
            output: Some(serde_json::json!({ "subagentItems": [{ "id": "s" }] })),
            content: vec![
                ToolContent::Terminal {
                    command: None,
                    cwd: None,
                    output: "failed".into(),
                    exit_code: Some(101),
                },
                ToolContent::Diff {
                    path: "src/lib.rs".into(),
                    old_text: Some("a".into()),
                    new_text: Some("b".into()),
                    unified: None,
                },
            ],
            locations: Vec::new(),
            child_thread_ids: vec!["codex:child".into()],
        };
        assert!(!collapses(&tool, INLINE_TOOL_BYTES));
        assert!(collapses(&tool, INLINE_TOOL_BYTES + 1));
        collapse(&mut tool);
        assert_eq!((&tool.input, &tool.output), (&None, &None));
        assert_eq!(tool.child_thread_ids, ["codex:child"]);
        assert_eq!(
            tool.content,
            [ToolContent::Omitted {
                files: vec![ToolFileStats {
                    path: "src/lib.rs".into(),
                    additions: 1,
                    deletions: 1,
                }],
                exit_code: Some(101),
                subagent: true,
            }]
        );
        tool.status = ToolStatus::InProgress;
        assert!(!collapses(&tool, usize::MAX));
    }
}
