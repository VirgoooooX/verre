use std::{
    collections::{BTreeMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use verre_agent_acp::AcpAgent;
use verre_agent_api::{
    async_trait, Agent, AgentOptions, EventSink, Result, Session, SessionPage, SessionRecord,
    StartRequest, Transcript,
};
use verre_proto::{rpc::AuthenticateResult, AgentInfo, ThreadSource};
use verre_store_antigravity::{ListCache, NativeListing, Store};

use crate::{bad_request, internal};

pub(crate) struct Antigravity {
    acp: AcpAgent,
    roots: [PathBuf; 2],
    acp_records: Mutex<Vec<SessionRecord>>,
    caches: Arc<[Mutex<ListCache>; 2]>,
}

impl Antigravity {
    pub(crate) fn new(acp: AcpAgent, home: PathBuf) -> Self {
        let gemini = home.join(".gemini");
        let desktop = gemini.join("antigravity");
        let cli = gemini.join("antigravity-cli");
        Self {
            acp: acp.with_antigravity_context([cli.clone(), desktop.clone()]),
            roots: [desktop, cli],
            acp_records: Mutex::default(),
            caches: Arc::default(),
        }
    }

    async fn acp_list(&self) -> Result<Option<Vec<SessionRecord>>> {
        let mut sessions = Vec::new();
        let mut cursor = None;
        let mut seen = HashSet::new();
        loop {
            let page = self.acp.list(cursor).await?;
            if page.incomplete {
                return Ok(None);
            }
            sessions.extend(page.sessions);
            let Some(next) = page.next_cursor else {
                return Ok(Some(sessions));
            };
            if !seen.insert(next.clone()) {
                return Err(internal("ACP returned a repeated history cursor"));
            }
            cursor = Some(next);
        }
    }

    async fn list_combined(&self, use_acp: bool) -> Result<SessionPage> {
        let roots = self.roots.clone();
        let caches = self.caches.clone();
        let disk = tokio::task::spawn_blocking(move || {
            [0, 1].map(|index| {
                Store::open(&roots[index]).list_cached(&mut caches[index].lock().unwrap())
            })
        });
        let acp = if use_acp {
            self.acp_list().await
        } else {
            Ok(None)
        };
        if let Ok(Some(records)) = &acp {
            self.acp_records.lock().unwrap().clone_from(records);
        }
        let acp_records = self.acp_records.lock().unwrap().clone();
        let [desktop_disk, cli_disk] = disk.await.map_err(internal)?;
        let (mut sessions, disk_error, disk_incomplete) =
            combine_listings(acp_records, desktop_disk, cli_disk, self.disk_resumable());
        let incomplete =
            disk_error.is_some() || disk_incomplete || (use_acp && !matches!(&acp, Ok(Some(_))));
        if sessions.is_empty() {
            if let Some(error) = disk_error {
                return Err(error);
            }
            acp?;
        }
        for record in &mut sessions {
            record.resumable &= !self.acp.refused(&record.native_id);
        }
        Ok(SessionPage {
            sessions,
            next_cursor: None,
            incomplete,
        })
    }

    fn forget_cached(&self, native_id: &str) {
        self.acp_records
            .lock()
            .unwrap()
            .retain(|record| record.native_id != native_id);
        for cache in self.caches.iter() {
            *cache.lock().unwrap() = ListCache::default();
        }
    }

    /// Whether CLI sessions the agent did not list can be continued. Before the agent has started
    /// in this process, being installed is the best guess, so a scan that never asked it (or a
    /// listing that came back empty) does not turn every session read-only; `attach` corrects a
    /// wrong guess.
    fn disk_resumable(&self) -> bool {
        self.acp
            .can_resume()
            .unwrap_or_else(|| self.acp.snapshot().is_some_and(|info| info.installed))
    }
}

fn combine_listings(
    acp_records: Vec<SessionRecord>,
    desktop_disk: Result<NativeListing>,
    cli_disk: Result<NativeListing>,
    cli_resumable: bool,
) -> (
    Vec<SessionRecord>,
    Option<verre_agent_api::AgentError>,
    bool,
) {
    let acp_by_id: BTreeMap<_, _> = acp_records
        .into_iter()
        .map(|record| (record.native_id.clone(), record))
        .collect();
    let mut sessions = BTreeMap::new();
    let mut skipped_ids = HashSet::new();
    let mut disk_error = None;
    let cli_ok = cli_disk.is_ok();
    for result in [desktop_disk, cli_disk] {
        match result {
            Ok(listing) => {
                skipped_ids.extend(listing.skipped_ids);
                for (mut record, native_activity) in listing.records {
                    if let Some(acp) = acp_by_id.get(&record.native_id) {
                        merge_acp_record(&mut record, native_activity, acp);
                    } else if record.source != ThreadSource::Desktop {
                        record.resumable = cli_resumable;
                    }
                    sessions.insert(record.native_id.clone(), record);
                }
            }
            Err(error) => disk_error = Some(error),
        }
    }
    // Only surface unmatched ACP records when the CLI disk store was read cleanly; otherwise
    // transient SQLite busy errors leak unverified empty preparation drafts into the sidebar.
    if cli_ok {
        for (id, record) in acp_by_id {
            if !skipped_ids.contains(&id) {
                sessions.entry(id).or_insert(record);
            }
        }
    }
    let disk_incomplete = !skipped_ids.is_empty();
    let mut sessions: Vec<_> = sessions.into_values().collect();
    sessions.sort_by(|left, right| {
        right
            .updated_at
            .cmp(&left.updated_at)
            .then_with(|| left.native_id.cmp(&right.native_id))
    });
    (sessions, disk_error, disk_incomplete)
}

fn merge_acp_record(record: &mut SessionRecord, native_activity: Option<i64>, acp: &SessionRecord) {
    if record.source != ThreadSource::Desktop {
        record.resumable = acp.resumable;
    }
    record.model = record.model.take().or_else(|| acp.model.clone());
    let acp_activity = (acp.updated_at != 0)
        .then_some(acp.updated_at)
        .or(acp.created_at);
    record.updated_at = native_activity
        .max(acp_activity)
        .unwrap_or(record.updated_at);
}

#[async_trait]
impl Agent for Antigravity {
    fn id(&self) -> &str {
        self.acp.id()
    }

    fn snapshot(&self) -> Option<AgentInfo> {
        let mut info = self.acp.snapshot()?;
        info.capabilities.list_sessions |= self.roots.iter().any(|path| path.is_dir());
        Some(info)
    }

    async fn version(&self) -> Option<String> {
        self.acp.version().await
    }

    async fn rate_limits(&self) -> Option<(Vec<verre_proto::RateLimit>, i64)> {
        self.acp.rate_limits().await
    }

    async fn info(&self) -> AgentInfo {
        let mut info = self.acp.info().await;
        info.capabilities.list_sessions |= self.roots.iter().any(|path| path.is_dir());
        info
    }

    async fn authenticate(&self, method_id: &str) -> Result<AuthenticateResult> {
        self.acp.authenticate(method_id).await
    }

    fn options_need_session(&self) -> bool {
        true
    }

    async fn options(
        &self,
        cwd: Option<&Path>,
        selected: &BTreeMap<String, String>,
    ) -> Result<AgentOptions> {
        self.acp.options(cwd, selected).await
    }

    async fn prepare_options(
        &self,
        cwd: Option<&Path>,
        selected: &BTreeMap<String, String>,
    ) -> Result<AgentOptions> {
        self.acp.prepare_options(cwd, selected).await
    }

    async fn list(&self, cursor: Option<String>) -> Result<SessionPage> {
        if cursor.is_some() {
            return Err(bad_request("Antigravity does not return a list cursor"));
        }
        self.list_combined(true).await
    }

    async fn list_without_runtime(&self) -> Result<Option<SessionPage>> {
        self.list_combined(false).await.map(Some)
    }

    async fn read(&self, native_id: &str, cwd: Option<&Path>) -> Result<Transcript> {
        match self.read_without_runtime(native_id).await? {
            Some(transcript) => Ok(transcript),
            None => self.acp.read(native_id, cwd).await,
        }
    }

    async fn read_without_runtime(&self, native_id: &str) -> Result<Option<Transcript>> {
        let roots = self.roots.clone();
        let id = native_id.to_owned();
        tokio::task::spawn_blocking(move || {
            let mut best: Option<Transcript> = None;
            let mut error = None;
            for root in roots {
                let path = root.join("conversations").join(format!("{id}.db"));
                if !path.is_file() {
                    continue;
                }
                match Store::open(root).read(&id) {
                    Ok(transcript) => {
                        if best
                            .as_ref()
                            .is_none_or(|current| transcript.items.len() > current.items.len())
                        {
                            best = Some(transcript);
                        }
                    }
                    Err(e) => error = Some(e),
                }
            }
            if best.is_none() {
                if let Some(e) = error {
                    return Err(e);
                }
            }
            Ok(best)
        })
        .await
        .map_err(internal)?
    }

    async fn start(&self, req: StartRequest, sink: EventSink) -> Result<Arc<dyn Session>> {
        self.acp.start(req, sink).await
    }

    async fn attach(
        &self,
        native_id: &str,
        cwd: Option<&Path>,
        sink: EventSink,
    ) -> Result<Arc<dyn Session>> {
        self.acp.attach(native_id, cwd, sink).await
    }

    async fn attach_with_options(
        &self,
        native_id: &str,
        cwd: Option<&Path>,
        options: BTreeMap<String, String>,
        sink: EventSink,
    ) -> Result<Arc<dyn Session>> {
        self.acp
            .attach_with_options(native_id, cwd, options, sink)
            .await
    }

    async fn fork(
        &self,
        native_id: &str,
        cwd: Option<&Path>,
        turn_id: Option<&str>,
        sink: EventSink,
    ) -> Result<Arc<dyn Session>> {
        self.acp.fork(native_id, cwd, turn_id, sink).await
    }

    async fn delete(&self, native_id: &str, cwd: Option<&Path>) -> Result<()> {
        self.acp.delete(native_id, cwd).await?;
        self.forget_cached(native_id);
        Ok(())
    }

    async fn shutdown(&self) {
        self.acp.shutdown().await;
    }

    async fn maintain(&self) {
        self.acp.maintain().await;
    }

    fn runtime_running(&self) -> bool {
        self.acp.runtime_running()
    }
}

#[cfg(test)]
mod tests {
    use verre_agent_acp::SpawnSpec;

    use super::*;

    #[test]
    fn disk_sessions_stay_resumable_until_the_agent_says_otherwise() {
        let home = tempfile::tempdir().unwrap();
        let adapter = |program: PathBuf| {
            Antigravity::new(
                AcpAgent::new("antigravity", "Antigravity", SpawnSpec::new(program)),
                home.path().into(),
            )
        };
        let missing = adapter(home.path().join("missing-agy"));
        assert!(!missing.disk_resumable());
        let installed = adapter(std::env::current_exe().unwrap());
        assert_eq!(installed.acp.can_resume(), None);
        assert!(installed.disk_resumable());
    }

    #[test]
    fn only_cli_records_inherit_protocol_resumability() {
        let acp = SessionRecord {
            native_id: "conversation".into(),
            title: "Conversation".into(),
            preview: None,
            cwd: None,
            created_at: None,
            updated_at: 2,
            source: ThreadSource::Unknown,
            origin: None,
            model: Some("model".into()),
            resumable: true,
            parent_native_id: None,
            internal: false,
        };
        for (source, resumable) in [(ThreadSource::Desktop, false), (ThreadSource::Cli, true)] {
            let mut disk = SessionRecord {
                source,
                resumable: false,
                model: None,
                updated_at: 1,
                ..acp.clone()
            };
            merge_acp_record(&mut disk, Some(1), &acp);
            assert_eq!(disk.resumable, resumable);
            assert_eq!(disk.model, acp.model);
            assert_eq!(disk.updated_at, 2);
            disk.updated_at = 3;
            merge_acp_record(&mut disk, None, &acp);
            assert_eq!(disk.updated_at, 2);
        }
    }

    fn sample_record(id: &str, title: &str, source: ThreadSource) -> SessionRecord {
        SessionRecord {
            native_id: id.into(),
            title: title.into(),
            preview: None,
            cwd: None,
            created_at: None,
            updated_at: 10,
            source,
            origin: None,
            model: None,
            resumable: true,
            parent_native_id: None,
            internal: false,
        }
    }

    #[test]
    fn cli_disk_busy_does_not_leak_unverified_acp_records() {
        let acp_records = vec![
            sample_record("empty-prep", "Untitled conversation", ThreadSource::Unknown),
            sample_record("cli-real", "Real CLI", ThreadSource::Unknown),
        ];
        let desktop_record = sample_record("desktop-1", "Desktop thread", ThreadSource::Desktop);
        let desktop_disk = Ok(NativeListing {
            records: vec![(desktop_record, Some(10))],
            skipped_ids: HashSet::new(),
        });
        let cli_disk = Err(verre_agent_api::AgentError::new(
            verre_proto::rpc::ErrorCode::Busy,
            "antigravity store: busy",
        ));

        let (sessions, disk_error, disk_incomplete) =
            combine_listings(acp_records, desktop_disk, cli_disk, true);
        assert!(disk_error.is_some());
        assert!(!disk_incomplete);
        let ids: Vec<_> = sessions.iter().map(|r| r.native_id.as_str()).collect();
        assert_eq!(ids, vec!["desktop-1"]);
    }

    #[test]
    fn skipped_cli_ids_are_not_leaked_from_acp_records() {
        let acp_records = vec![
            sample_record("empty-prep", "Untitled conversation", ThreadSource::Unknown),
            sample_record("acp-only", "ACP only", ThreadSource::Unknown),
        ];
        let cli_disk = Ok(NativeListing {
            records: Vec::new(),
            skipped_ids: HashSet::from(["empty-prep".into()]),
        });

        let (sessions, disk_error, disk_incomplete) =
            combine_listings(acp_records, Ok(NativeListing::default()), cli_disk, true);
        assert!(disk_error.is_none());
        assert!(disk_incomplete);
        let ids: Vec<_> = sessions.iter().map(|r| r.native_id.as_str()).collect();
        assert_eq!(ids, vec!["acp-only"]);
    }

    #[test]
    fn disk_only_cli_sessions_follow_resume_capability() {
        for cli_resumable in [false, true] {
            let mut desktop_record = sample_record("desktop", "Desktop", ThreadSource::Desktop);
            desktop_record.resumable = false;
            let desktop = NativeListing {
                records: vec![(desktop_record, None)],
                skipped_ids: HashSet::new(),
            };
            let cli = NativeListing {
                records: vec![(sample_record("cli", "CLI", ThreadSource::Cli), None)],
                skipped_ids: HashSet::new(),
            };
            let (sessions, _, _) = combine_listings(vec![], Ok(desktop), Ok(cli), cli_resumable);
            assert_eq!(sessions[0].native_id, "cli");
            assert_eq!(sessions[0].resumable, cli_resumable);
            assert_eq!(sessions[1].native_id, "desktop");
            assert!(!sessions[1].resumable);
        }
    }

    #[tokio::test]
    async fn forgetting_a_deleted_session_removes_it_from_offline_listings() {
        let home = tempfile::tempdir().unwrap();
        let adapter = Antigravity::new(
            AcpAgent::new(
                "antigravity",
                "Antigravity",
                SpawnSpec::new(std::env::current_exe().unwrap()),
            ),
            home.path().into(),
        );
        adapter.acp_records.lock().unwrap().push(sample_record(
            "gone",
            "Deleted",
            ThreadSource::Cli,
        ));
        assert!(adapter
            .list_without_runtime()
            .await
            .unwrap()
            .unwrap()
            .sessions
            .iter()
            .any(|record| record.native_id == "gone"));
        adapter.forget_cached("gone");
        assert!(adapter
            .list_without_runtime()
            .await
            .unwrap()
            .unwrap()
            .sessions
            .is_empty());
    }
}
