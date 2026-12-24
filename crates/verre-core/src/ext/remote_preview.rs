use std::path::{Component, Path, PathBuf};

use crate::files;

const CODEX_PLAN_ROOT: &str = ".codex/plans";
const CLAUDE_PLAN_ROOT: &str = ".claude/plans";
const ALLOWED_REMOTE_ARTIFACT_ROOTS: &[&str] = &[
    ".gemini/antigravity-cli/brain",
    ".gemini/antigravity/brain",
    CODEX_PLAN_ROOT,
    CLAUDE_PLAN_ROOT,
];

/// Only the already shared plan namespaces, and only the matching real source
/// agent. Image preview additionally verifies the actual path before opening it.
pub(super) fn matching_plan_root(agent: &str, candidate: &Path, home: &Path) -> Option<PathBuf> {
    let sub = match agent {
        "codex" => CODEX_PLAN_ROOT,
        "claude" => CLAUDE_PLAN_ROOT,
        _ => return None,
    };
    let root = home.join(sub);
    strip_root_prefix(candidate, &root)?;
    Some(root)
}

/// Resolves a remote file-preview request against the read-only allowlist of
/// agent plan/artifact directories under the host user's home directory.
///
/// Returns `(canonical_root, relative_path)` so callers can delegate directly
/// to `workspace::read_file(Some(&root), &rel, true)` and preserve all
/// workspace-containment, symlink, and regular-file checks.
pub(crate) fn resolve_remote_artifact(raw: &str, home: &Path) -> Option<(PathBuf, String)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let expanded = expand_tilde_with_home(trimmed, home);
    let candidate = files::display_path(expanded);
    if !candidate.is_absolute()
        || candidate
            .components()
            .any(|component| matches!(component, Component::ParentDir))
    {
        return None;
    }

    for sub in ALLOWED_REMOTE_ARTIFACT_ROOTS {
        let raw_root = home.join(sub);
        if !raw_root.is_dir() {
            continue;
        }
        let canonical_root = files::normalize(&raw_root);
        let relative = strip_root_prefix(&candidate, &canonical_root)
            .or_else(|| strip_root_prefix(&candidate, &raw_root));
        if let Some(relative) = relative {
            return Some((canonical_root, relative));
        }
    }
    None
}

fn expand_tilde_with_home(raw: &str, home: &Path) -> PathBuf {
    if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix(r"~\")) {
        home.join(rest)
    } else {
        PathBuf::from(raw)
    }
}

fn strip_root_prefix(candidate: &Path, root: &Path) -> Option<String> {
    let root = files::display_path(root.to_path_buf());
    let root_parts = normalized_parts(&root)?;
    let candidate_parts = normalized_parts(candidate)?;
    if candidate_parts.len() <= root_parts.len() {
        return None;
    }
    for (left, right) in root_parts.iter().zip(candidate_parts.iter()) {
        if !parts_equal(left, right) {
            return None;
        }
    }
    let tail = &candidate_parts[root_parts.len()..];
    if tail.is_empty() || tail.iter().any(|part| part.is_empty()) {
        return None;
    }
    Some(tail.join("/"))
}

fn normalized_parts(path: &Path) -> Option<Vec<String>> {
    let mut parts = Vec::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => {
                parts.push(prefix.as_os_str().to_str()?.to_owned());
            }
            Component::RootDir => {
                parts.push(String::from("/"));
            }
            Component::CurDir => {}
            Component::ParentDir => return None,
            Component::Normal(part) => {
                parts.push(part.to_str()?.to_owned());
            }
        }
    }
    Some(parts)
}

fn parts_equal(left: &str, right: &str) -> bool {
    #[cfg(windows)]
    {
        left.eq_ignore_ascii_case(right)
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::workspace;

    #[test]
    fn resolves_allowed_agent_plan_and_artifact_roots() {
        let temp = tempfile::tempdir().unwrap();
        let home = files::normalize(temp.path());

        let cases = [
            ".gemini/antigravity-cli/brain/conv-1/implementation_plan.md",
            ".gemini/antigravity/brain/conv-2/task.md",
            ".codex/plans/thread-1/plan.md",
            ".claude/plans/plan.md",
        ];

        for rel_from_home in cases {
            let file = home.join(rel_from_home);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(&file, "# Plan\n").unwrap();

            let (root, rel) =
                resolve_remote_artifact(file.to_str().unwrap(), &home).expect("allowed artifact");
            let preview = workspace::read_file(Some(&root), &rel, true).unwrap();
            assert_eq!(preview.size_bytes, 7);

            let tilde = format!("~/{rel_from_home}");
            let (tilde_root, tilde_rel) =
                resolve_remote_artifact(&tilde, &home).expect("tilde artifact");
            assert_eq!(tilde_root, root);
            assert_eq!(tilde_rel, rel);
        }
    }

    #[test]
    fn rejects_non_allowlisted_home_files_and_traversals() {
        let temp = tempfile::tempdir().unwrap();
        let home = files::normalize(temp.path());
        fs::create_dir_all(home.join(".gemini/antigravity-cli/brain/conv-1")).unwrap();
        fs::create_dir_all(home.join(".codex/plans")).unwrap();
        fs::create_dir_all(home.join(".claude/plans")).unwrap();
        fs::write(home.join(".codex/auth.json"), "{}").unwrap();
        fs::write(home.join(".claude/settings.json"), "{}").unwrap();
        fs::write(home.join(".gemini/GEMINI.md"), "rules").unwrap();

        let rejected = [
            home.join(".codex/auth.json").to_string_lossy().into_owned(),
            home.join(".claude/settings.json")
                .to_string_lossy()
                .into_owned(),
            home.join(".gemini/GEMINI.md")
                .to_string_lossy()
                .into_owned(),
            home.join(".codex/plans/../auth.json")
                .to_string_lossy()
                .into_owned(),
            home.join(".gemini/antigravity-cli/brain")
                .to_string_lossy()
                .into_owned(),
            String::from("~/.codex/auth.json"),
            String::from("relative/implementation_plan.md"),
        ];

        for path in rejected {
            assert!(
                resolve_remote_artifact(&path, &home).is_none(),
                "expected rejection for {path}"
            );
        }
    }
}
