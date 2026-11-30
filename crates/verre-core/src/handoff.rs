//! Local, persistent associations between native sessions. No native-store writes.
use std::collections::BTreeMap;
use verre_agent_api::Result;
use verre_proto::ThreadSummary;

pub(crate) fn link(
    groups: &mut BTreeMap<String, Vec<String>>,
    source: &ThreadSummary,
    target: &ThreadSummary,
) -> Result<Vec<String>> {
    if source.cwd != target.cwd {
        return Err(crate::bad_request(
            "Handoff sessions must share a workspace",
        ));
    }
    link_ids(groups, &source.id, &target.id)
}

fn agent_of(id: &str) -> &str {
    id.split_once(':').map_or(id, |(agent, _)| agent)
}

fn link_ids(
    groups: &mut BTreeMap<String, Vec<String>>,
    source: &str,
    target: &str,
) -> Result<Vec<String>> {
    if source == target || agent_of(source) == agent_of(target) {
        return Err(crate::bad_request("Handoff requires different agents"));
    }
    let find = |id: &str| {
        groups
            .iter()
            .find(|(_, ids)| ids.iter().any(|member| member == id))
            .map(|(key, _)| key.clone())
    };
    let a = find(source);
    let b = find(target);
    if a.is_some() && b.is_some() && a != b {
        return Err(crate::bad_request(
            "Sessions already belong to different logical conversations",
        ));
    }
    let key = a.or(b).unwrap_or_else(|| source.to_owned());
    let mut members = groups.get(&key).cloned().unwrap_or_default();
    for id in [source, target] {
        if members.iter().any(|member| member == id) {
            continue;
        }
        if members
            .iter()
            .any(|member| agent_of(member) == agent_of(id))
        {
            return Err(crate::bad_request(
                "This logical conversation already has a session for that agent",
            ));
        }
        members.push(id.to_owned());
    }
    groups.insert(key, members.clone());
    Ok(members)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bind_once_and_return_to_original() {
        let mut groups = BTreeMap::new();
        let expected = vec!["codex:a", "pi:b"];
        assert_eq!(link_ids(&mut groups, "codex:a", "pi:b").unwrap(), expected);
        assert_eq!(link_ids(&mut groups, "pi:b", "codex:a").unwrap(), expected);
        assert_eq!(
            link_ids(&mut groups, "pi:b", "deepseek:c").unwrap(),
            vec!["codex:a", "pi:b", "deepseek:c"]
        );
        assert_eq!(groups.len(), 1);
    }

    #[test]
    fn refuses_conflicting_sessions_without_mutation() {
        let mut groups = BTreeMap::new();
        link_ids(&mut groups, "codex:a", "pi:b").unwrap();
        link_ids(&mut groups, "claude:c", "deepseek:d").unwrap();
        let snapshot = groups.clone();
        assert!(link_ids(&mut groups, "pi:b", "codex:x").is_err());
        assert!(link_ids(&mut groups, "pi:b", "claude:c").is_err());
        assert_eq!(groups, snapshot);
    }
}
