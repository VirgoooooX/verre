//! One host-side resolver for automatic raster previews. Existing image grants remain
//! persisted and revocable for compatibility; local ordinary files need no new grant.
use std::{
    fs, io,
    path::{Component, Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use verre_agent_api::{AgentError, Result};
use verre_proto::{
    rpc::{ErrorCode, FilePreviewContent, WorkspaceFileResult},
    ThreadSummary,
};

use crate::{bad_request, files, home::Home, registry::Registry, workspace, Core};

const MAX_GRANTS: usize = 128;

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Grant {
    project: String,
    directory: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReadImage {
    project: String,
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReadPreview {
    pub(crate) thread_id: String,
    pub(crate) path: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Failure {
    Missing,
    NotShared,
    Unsafe,
    Unsupported,
    TooLarge,
    ReadFailed,
    SourceUnavailable,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub(crate) enum PreviewResult {
    Ready { file: WorkspaceFileResult },
    Unavailable { reason: Failure },
}

type Preview<T> = std::result::Result<T, Failure>;

fn denied() -> AgentError {
    AgentError::new(
        ErrorCode::Unauthorized,
        "Image is outside the project's approved output folders",
    )
}

fn legacy_error(reason: Failure) -> AgentError {
    match reason {
        Failure::Missing => AgentError::new(
            ErrorCode::NotFound,
            "Image file or directory does not exist",
        ),
        _ => denied(),
    }
}

/// A path is only syntax at this point. No filesystem access until it is authorized.
pub(super) fn local_path_structure(path: &Path) -> bool {
    if !path.is_absolute() || !workspace::valid_preview_path(path) {
        return false;
    }
    let Some(text) = path.to_str() else {
        return false;
    };
    if text.len() > 8192
        || text.starts_with("//")
        || text.starts_with(r"\\")
        || text.chars().any(char::is_control)
        || text
            .split(['/', '\\'])
            .any(|part| matches!(part, "." | ".."))
    {
        return false;
    }
    path.components().all(|component| match component {
        Component::Normal(_) | Component::RootDir => true,
        #[cfg(windows)]
        Component::Prefix(prefix) => matches!(prefix.kind(), std::path::Prefix::Disk(_)),
        _ => false,
    })
}

fn under(child: &Path, root: &Path) -> bool {
    files::lexical(child)
        .zip(files::lexical(root))
        .is_some_and(|(child, root)| child.starts_with(&root))
}

fn normalized_target(raw: &str, cwd: Option<&str>, home: &Path) -> Preview<PathBuf> {
    if raw.is_empty()
        || raw.len() > 8192
        || raw.chars().any(char::is_control)
        || raw.starts_with("//")
        || raw.starts_with(r"\\")
    {
        return Err(Failure::Unsafe);
    }
    let expanded = if let Some(tail) = raw
        .strip_prefix("~/")
        .or_else(|| cfg!(windows).then(|| raw.strip_prefix("~\\")).flatten())
    {
        let tail = Path::new(tail);
        if matches!(
            tail.components().next(),
            Some(Component::Prefix(_) | Component::RootDir)
        ) {
            return Err(Failure::Unsafe);
        }
        home.join(tail)
    } else {
        let path = Path::new(raw);
        if path.is_absolute() {
            path.to_owned()
        } else {
            // In Windows a drive-relative or rooted-without-drive path is ambiguous.
            if matches!(
                path.components().next(),
                Some(Component::Prefix(_) | Component::RootDir)
            ) {
                return Err(Failure::Unsafe);
            }
            let cwd = cwd.map(Path::new).ok_or(Failure::SourceUnavailable)?;
            if !local_path_structure(cwd) {
                return Err(Failure::Unsafe);
            }
            cwd.join(path)
        }
    };
    // Resolve .. lexically; no alias or intermediate link is followed. Relative paths
    // inside shared project roots are allowed, including ordinary dot directories.
    let mut target = PathBuf::new();
    let mut depth = 0usize;
    for part in expanded.components() {
        match part {
            #[cfg(windows)]
            Component::Prefix(prefix) if matches!(prefix.kind(), std::path::Prefix::Disk(_)) => {
                target.push(prefix.as_os_str());
            }
            Component::RootDir => target.push(part.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if depth == 0 {
                    return Err(Failure::Unsafe);
                }
                target.pop();
                depth -= 1;
            }
            Component::Normal(name) => {
                if !workspace::valid_preview_path(Path::new(name)) {
                    return Err(Failure::Unsafe);
                }
                target.push(name);
                depth += 1;
            }
            #[allow(unreachable_patterns)]
            _ => return Err(Failure::Unsafe),
        }
    }
    if !local_path_structure(&target) {
        return Err(Failure::Unsafe);
    }
    Ok(target)
}

const PRIVATE_HOME_DIRS: &[&str] = &[
    ".codex",
    ".gemini",
    ".claude",
    ".pi",
    ".dsh",
    ".agents",
    ".config",
    ".local/share/keyrings",
    ".local/share/kwalletd",
    ".mozilla",
    ".cache/google-chrome",
    ".cache/chromium",
    ".cache/mozilla",
    ".ssh",
    ".gnupg",
    ".aws",
    ".azure",
    ".kube",
    ".password-store",
    ".docker",
    ".gcloud",
];

#[derive(Default)]
struct ProtectionAliases {
    private: Vec<PathBuf>,
    data: Vec<PathBuf>,
    scratch: Vec<PathBuf>,
    #[cfg(windows)]
    appdata: Vec<PathBuf>,
    #[cfg(windows)]
    temp: Vec<PathBuf>,
}

// Resolve only trusted host metadata, never an unshared candidate path. Inspect links
// without following them: a redirected registry/config root may point to a network
// share, and a private local physical target must not become an ordinary raster scope.
fn trusted_root_alias(root: &Path, local: &impl Fn(&Path) -> bool) -> Option<PathBuf> {
    let mut path = root.to_owned();
    'redirect: for _ in 0..32 {
        if !local_path_structure(&path) || !local(&path) {
            return None;
        }
        let mut current = PathBuf::new();
        for (index, component) in path.components().enumerate() {
            current.push(component.as_os_str());
            if !current.is_absolute() {
                continue;
            }
            match files::is_link_or_reparse(&current) {
                Ok(false) => {}
                Ok(true) => {
                    let link = fs::read_link(&current).ok()?;
                    let actual = if link.is_absolute() {
                        files::display_path(link)
                    } else {
                        current.parent()?.join(link)
                    };
                    let tail: PathBuf = path.components().skip(index + 1).collect();
                    let combined = actual.join(tail);
                    path = normalized_target(combined.to_str()?, None, Path::new("")).ok()?;
                    continue 'redirect;
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    // Missing children of an existing redirected root remain protected.
                    return Some(path);
                }
                Err(_) => return None,
            }
        }
        let canonical = fs::canonicalize(&path).ok().map(files::display_path)?;
        if !local_path_structure(&canonical) || !local(&canonical) {
            return None;
        }
        return Some(canonical);
    }
    None
}

fn include_root(roots: &mut Vec<PathBuf>, root: PathBuf, local: &impl Fn(&Path) -> bool) {
    let root = files::display_path(root);
    if !local_path_structure(&root) || roots.contains(&root) {
        return;
    }
    if let Some(alias) = trusted_root_alias(&root, local) {
        if alias != root && !roots.contains(&alias) {
            roots.push(alias);
        }
    }
    roots.push(root);
}

impl ProtectionAliases {
    fn new(home: &Home, registry: &Registry, source_cwd: Option<&str>) -> Self {
        let mut result = Self::default();
        let local = local_mount_checker();
        include_root(&mut result.data, home.root().to_owned(), &local);
        include_root(&mut result.data, home.user_home().join(".verre"), &local);
        // Home::scratch_root only permits the actual data root's scratch child,
        // never an independently redirected scratch junction into private data.
        result
            .scratch
            .push(files::display_path(home.root().to_owned()).join("scratch"));
        if let Some(actual) = trusted_root_alias(home.root(), &local) {
            let expected = actual.join("scratch");
            if !result.scratch.contains(&expected) {
                result.scratch.push(expected);
            }
        }
        for name in PRIVATE_HOME_DIRS {
            include_root(&mut result.private, home.user_home().join(name), &local);
        }
        #[cfg(target_os = "macos")]
        include_root(
            &mut result.private,
            home.user_home().join("Library"),
            &local,
        );
        #[cfg(windows)]
        {
            include_root(
                &mut result.appdata,
                home.user_home().join("AppData"),
                &local,
            );
            for name in ["APPDATA", "LOCALAPPDATA"] {
                if let Some(path) = std::env::var_os(name) {
                    include_root(&mut result.appdata, PathBuf::from(path), &local);
                }
            }
            include_root(&mut result.temp, std::env::temp_dir(), &local);
            if let Some(root) = std::env::var_os("LOCALAPPDATA") {
                include_root(&mut result.temp, PathBuf::from(root).join("Temp"), &local);
            }
            for name in [
                "SystemRoot",
                "WINDIR",
                "ProgramData",
                "ProgramFiles",
                "ProgramFiles(x86)",
            ] {
                if let Some(path) = std::env::var_os(name) {
                    include_root(&mut result.private, PathBuf::from(path), &local);
                }
            }
        }
        let current_dir = std::env::current_dir().ok();
        let mut add_profile = |path: &Path| {
            if path.is_absolute() {
                include_root(&mut result.private, path.to_owned(), &local);
            } else {
                for base in [source_cwd.map(Path::new), current_dir.as_deref()]
                    .into_iter()
                    .flatten()
                {
                    if let Some(path) = path.to_str() {
                        if let Ok(root) = normalized_target(path, base.to_str(), home.user_home()) {
                            include_root(&mut result.private, root, &local);
                        }
                    }
                }
            }
        };
        for root in registry.history_paths.values().flatten() {
            add_profile(root);
        }
        // Claude/Pi history roots may only identify a projects/sessions subfolder;
        // also protect their actual configured profile directories, including local aliases.
        let settings = home.settings();
        for (agent, name) in [
            ("codex", "CODEX_HOME"),
            ("claude", "CLAUDE_CONFIG_DIR"),
            ("pi", "PI_CODING_AGENT_DIR"),
            ("pi", "PI_CODING_AGENT_SESSION_DIR"),
            ("deepseek", "DSH_HOME"),
        ] {
            let configured = settings
                .agents
                .get(agent)
                .and_then(|a| a.env.get(name))
                .map(PathBuf::from)
                .or_else(|| std::env::var_os(name).map(PathBuf::from));
            if let Some(path) = configured {
                add_profile(&path);
            }
        }
        if let Some(pi) = settings.agents.get("pi") {
            for pair in pi.extra_args.windows(2) {
                if matches!(pair[0].as_str(), "--agent-dir" | "--session-dir") {
                    add_profile(Path::new(&pair[1]));
                }
            }
        }
        result
    }
}

fn protected(path: &Path, aliases: &ProtectionAliases) -> bool {
    // The default scratch directory is a quick-chat workspace, not private data.
    let scratch = aliases.scratch.iter().any(|root| under(path, root));
    if (!scratch && aliases.data.iter().any(|root| under(path, root)))
        || aliases.private.iter().any(|root| under(path, root))
    {
        return true;
    }
    // VCS metadata and credential stores are sensitive even when nested in a project.
    if path.components().any(|part| match part {
        Component::Normal(name) => matches!(
            name.to_string_lossy().to_ascii_lowercase().as_str(),
            ".git"
                | ".hg"
                | ".svn"
                | ".ssh"
                | ".gnupg"
                | ".aws"
                | ".azure"
                | ".kube"
                | ".password-store"
                | ".docker"
                | ".gcloud"
                | "$recycle.bin"
                | "system volume information"
        ),
        _ => false,
    }) {
        return true;
    }
    #[cfg(windows)]
    {
        // The actual OS temporary directory also hosts normal project outputs.
        aliases.appdata.iter().any(|root| under(path, root))
            && !aliases.temp.iter().any(|root| under(path, root))
            && !scratch
    }
    #[cfg(unix)]
    {
        [
            "/etc",
            "/proc",
            "/sys",
            "/dev",
            "/boot",
            "/run",
            "/usr",
            "/bin",
            "/sbin",
            "/lib",
            "/lib64",
            "/var/lib",
            "/var/run",
            "/System",
            "/Library/Keychains",
        ]
        .iter()
        .any(|root| under(path, Path::new(root)))
    }
    #[cfg(not(any(windows, unix)))]
    {
        true
    }
}

fn narrow_project(root: &Path, home: &Home, aliases: &ProtectionAliases) -> bool {
    local_path_structure(root)
        && root.parent().is_some()
        && !under(home.user_home(), root)
        && !under(home.root(), root)
        && files::lexical(root) != files::lexical(&home.root().join("scratch"))
        && ![
            "Desktop",
            "Documents",
            "Downloads",
            "Pictures",
            "Music",
            "Movies",
            "Videos",
        ]
        .iter()
        .any(|name| files::lexical(root) == files::lexical(&home.user_home().join(name)))
        && !protected(root, aliases)
        && ![
            "/tmp", "/var", "/home", "/Users", "/mnt", "/media", "/Volumes", "/private", "/opt",
        ]
        .iter()
        .any(|broad| root == Path::new(broad))
}

// On Windows only fixed local drives qualify. UNC/device paths are already rejected.
#[cfg(windows)]
fn locally_mounted(path: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return false;
    };
    let mut drive = PathBuf::from(prefix.as_os_str());
    drive.push(r"\");
    let wide: Vec<u16> = drive.as_os_str().encode_wide().chain(Some(0)).collect();
    // DRIVE_FIXED = 3; mapped network shares and device/UNC paths are not eligible.
    unsafe { GetDriveTypeW(wide.as_ptr()) == 3 }
}

#[cfg(target_os = "linux")]
fn mount_name(field: &str) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStringExt;
    let bytes = field.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            let octal = bytes.get(i + 1..i + 4)?;
            if !octal.iter().all(|b| (b'0'..=b'7').contains(b)) {
                return None;
            }
            let value = ((octal[0] - b'0') as u16) * 64
                + ((octal[1] - b'0') as u16) * 8
                + (octal[2] - b'0') as u16;
            decoded.push(u8::try_from(value).ok()?);
            i += 4;
        } else {
            decoded.push(bytes[i]);
            i += 1;
        }
    }
    Some(PathBuf::from(std::ffi::OsString::from_vec(decoded)))
}

#[cfg(target_os = "linux")]
fn local_mount_table() -> Vec<(PathBuf, bool)> {
    // Mount metadata, rather than stat(path), avoids activating an automount or a
    // remote filesystem solely because an AI reply names one.
    let Ok(table) = fs::read_to_string("/proc/self/mountinfo") else {
        return Vec::new();
    };
    table
        .lines()
        .filter_map(|line| {
            let (left, right) = line.split_once(" - ")?;
            let root = mount_name(left.split_whitespace().nth(4)?)?;
            let fs = right.split_whitespace().next()?;
            Some((
                root,
                matches!(
                    fs,
                    "ext2"
                        | "ext3"
                        | "ext4"
                        | "btrfs"
                        | "xfs"
                        | "zfs"
                        | "ntfs"
                        | "ntfs3"
                        | "vfat"
                        | "exfat"
                        | "overlay"
                        | "tmpfs"
                        | "ramfs"
                        | "f2fs"
                        | "jfs"
                        | "reiserfs"
                        | "bcachefs"
                        | "erofs"
                ),
            ))
        })
        .collect()
}

#[cfg(target_os = "macos")]
fn local_mount_table() -> Vec<(PathBuf, bool)> {
    use std::{ffi::CStr, os::unix::ffi::OsStrExt};
    let count = unsafe { libc::getfsstat(std::ptr::null_mut(), 0, libc::MNT_NOWAIT) };
    if count <= 0 {
        return Vec::new();
    }
    let count = count as usize + 16;
    let Some(size) = count
        .checked_mul(std::mem::size_of::<libc::statfs>())
        .and_then(|n| i32::try_from(n).ok())
    else {
        return Vec::new();
    };
    let mut entries: Vec<libc::statfs> =
        (0..count).map(|_| unsafe { std::mem::zeroed() }).collect();
    let used = unsafe { libc::getfsstat(entries.as_mut_ptr(), size, libc::MNT_NOWAIT) };
    if used <= 0 || used as usize >= count {
        return Vec::new();
    }
    entries[..used as usize]
        .iter()
        .map(|entry| {
            let name = unsafe { CStr::from_ptr(entry.f_mntonname.as_ptr()) }.to_bytes();
            (
                PathBuf::from(std::ffi::OsStr::from_bytes(name)),
                entry.f_flags & libc::MNT_LOCAL as u32 != 0,
            )
        })
        .collect()
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn local_ancestors(path: &Path, mounts: &[(PathBuf, bool)]) -> bool {
    path.ancestors().all(|ancestor| {
        mounts
            .iter()
            .filter(|(root, _)| ancestor.starts_with(root))
            .max_by_key(|(root, _)| root.components().count())
            .is_some_and(|(_, local)| *local)
    })
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn local_mount_checker() -> impl Fn(&Path) -> bool {
    let mounts = local_mount_table();
    move |path| local_ancestors(path, &mounts)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn locally_mounted(path: &Path) -> bool {
    local_mount_checker()(path)
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn locally_mounted(_: &Path) -> bool {
    false
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn local_mount_checker() -> impl Fn(&Path) -> bool {
    locally_mounted
}

fn io_failure(error: io::Error) -> Failure {
    match error.kind() {
        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory => Failure::Missing,
        _ => Failure::ReadFailed,
    }
}

/// Check every ancestor before canonicalization, then insist that the resolved path has
/// not changed. In particular, even an ancestor junction cannot redirect an image read.
fn verified_existing(path: &Path) -> Preview<PathBuf> {
    if !local_path_structure(path) || !locally_mounted(path) {
        return Err(Failure::Unsafe);
    }
    let ancestors: Vec<_> = path.ancestors().filter(|p| p.is_absolute()).collect();
    for ancestor in ancestors.into_iter().rev() {
        if files::is_link_or_reparse(ancestor).map_err(io_failure)? {
            return Err(Failure::Unsafe);
        }
    }
    let canonical = fs::canonicalize(path)
        .map(files::display_path)
        .map_err(io_failure)?;
    if !local_path_structure(&canonical) || files::lexical(path) != files::lexical(&canonical) {
        return Err(Failure::Unsafe);
    }
    Ok(canonical)
}

fn verified_directory(path: &Path) -> Preview<PathBuf> {
    let path = verified_existing(path)?;
    if !fs::metadata(&path).map_err(io_failure)?.is_dir() {
        return Err(Failure::Missing);
    }
    Ok(path)
}

fn verified_raster_path(root: &Path, target: &Path) -> Preview<(PathBuf, PathBuf)> {
    if !under(target, root) || !local_path_structure(root) {
        return Err(Failure::Unsafe);
    }
    let actual = verified_existing(target)?;
    let allowed = fs::canonicalize(root)
        .map(files::display_path)
        .map_err(io_failure)?;
    if files::lexical(&allowed) != files::lexical(root) {
        return Err(Failure::Unsafe);
    }
    actual.strip_prefix(&allowed).map_err(|_| Failure::Unsafe)?;
    Ok((allowed, actual))
}

fn read_raster(root: &Path, target: &Path) -> Preview<WorkspaceFileResult> {
    let (allowed, actual) = verified_raster_path(root, target)?;
    let relative = actual.strip_prefix(&allowed).map_err(|_| Failure::Unsafe)?;
    let metadata = fs::metadata(&actual).map_err(io_failure)?;
    if !metadata.is_file() {
        return Err(Failure::Unsupported);
    }
    if metadata.len() > workspace::IMAGE_LIMIT as u64 {
        return Err(Failure::TooLarge);
    }
    let relative = relative.to_str().ok_or(Failure::Unsafe)?;
    let result = workspace::read_verified_image(&allowed, relative, &actual)
        .map_err(|_| Failure::ReadFailed)?;
    if result.size_bytes > workspace::IMAGE_LIMIT as u64 {
        return Err(Failure::TooLarge);
    }
    if !matches!(result.content, FilePreviewContent::Image { .. }) {
        return Err(Failure::Unsupported);
    }
    Ok(result)
}

#[derive(Clone)]
enum Scope {
    Local(PathBuf),
    Project(PathBuf),
    Grant(Grant),
    Native(PathBuf),
}

impl Scope {
    fn root(&self) -> &Path {
        match self {
            Self::Local(root) | Self::Project(root) | Self::Native(root) => root,
            Self::Grant(grant) => Path::new(&grant.directory),
        }
    }
}

fn legacy_grant_path(path: &Path) -> bool {
    local_path_structure(path)
        && path.components().all(|component| match component {
            Component::Normal(name) => {
                let name = name.to_string_lossy().to_lowercase();
                !name.starts_with(['.', '$'])
                    && !matches!(
                        name.as_str(),
                        "appdata"
                            | "programdata"
                            | "windows"
                            | "program files"
                            | "program files (x86)"
                            | "system volume information"
                            | "recovery"
                            | "proc"
                            | "sys"
                            | "dev"
                            | "etc"
                            | "keychains"
                            | "library"
                            | "credentials"
                            | "secrets"
                            | "system"
                    )
            }
            #[cfg(windows)]
            Component::Prefix(prefix) => matches!(prefix.kind(), std::path::Prefix::Disk(_)),
            Component::RootDir => true,
            _ => false,
        })
}

fn grant_directory_is_specific(path: &Path, home: &Home) -> bool {
    if !legacy_grant_path(path) {
        return false;
    }
    let count = path
        .components()
        .filter(|c| matches!(c, Component::Normal(_)))
        .count();
    let broad_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_lowercase();
    let user_home = home.user_home();
    let broad = count < 2
        || under(user_home, path)
        || under(home.root(), path)
        || under(path, home.root())
        || user_home
            .parent()
            .is_some_and(|parent| path.parent() == Some(parent))
        || matches!(
            broad_name.as_str(),
            "desktop"
                | "documents"
                | "downloads"
                | "pictures"
                | "videos"
                | "music"
                | "onedrive"
                | "users"
                | "home"
                | "public"
                | "temp"
                | "tmp"
                | "mnt"
                | "media"
                | "var"
                | "usr"
                | "bin"
                | "sbin"
                | "boot"
                | "run"
        );
    !broad
}

fn checked_directory(path: &Path, home: &Home) -> Result<PathBuf> {
    if !grant_directory_is_specific(path, home) {
        return Err(bad_request(
            "Choose a specific local output folder, not an entire drive or personal/system folder",
        ));
    }
    verified_directory(path).map_err(legacy_error)
}

pub(super) fn raster(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "png" | "jpeg" | "jpg" | "webp" | "gif" | "bmp" | "avif"
            )
        })
}

impl Core {
    pub(crate) fn artifact_image_grants(&self, remote: bool) -> Result<Vec<Grant>> {
        let grants = self
            .home
            .read_state(|state| state.artifact_image_grants.clone());
        if !remote {
            return Ok(grants);
        }
        let projects = self.known_project_paths()?;
        Ok(grants
            .into_iter()
            .filter(|grant| {
                projects.contains(&grant.project)
                    && verified_directory(Path::new(&grant.project)).is_ok()
            })
            .collect())
    }

    pub(crate) fn grant_artifact_images(&self, grant: Grant) -> Result<Vec<Grant>> {
        if !self.known_project_paths()?.contains(&grant.project)
            || verified_directory(Path::new(&grant.project)).is_err()
        {
            return Err(bad_request("Unknown project"));
        }
        let aliases = ProtectionAliases::new(&self.home, &self.registry(), None);
        if protected(Path::new(&grant.directory), &aliases) {
            return Err(denied());
        }
        let directory = checked_directory(Path::new(&grant.directory), &self.home)?
            .to_str()
            .ok_or_else(denied)?
            .to_owned();
        let grant = Grant {
            project: grant.project,
            directory,
        };
        self.home.change_state(|state| {
            if state.artifact_image_grants.contains(&grant) {
                return Ok(());
            }
            if state.artifact_image_grants.len() >= MAX_GRANTS {
                return Err(bad_request("Remove an unused image folder grant first"));
            }
            state.artifact_image_grants.push(grant);
            Ok(())
        })??;
        self.publish_projects();
        self.artifact_image_grants(false)
    }

    pub(crate) fn revoke_artifact_images(&self, grant: Grant) -> Result<Vec<Grant>> {
        self.home
            .change_state(|state| state.artifact_image_grants.retain(|g| *g != grant))?;
        self.publish_projects();
        self.artifact_image_grants(false)
    }

    fn image_thread(&self, id: &str) -> Preview<ThreadSummary> {
        let indexed = self.store.get(id).map_err(|_| Failure::ReadFailed)?;
        let live = self
            .sessions
            .get(id)
            .map(|actor| actor.summary())
            .filter(|thread| thread.live);
        // Merely opening an invented ID creates an idle actor; it is not provenance.
        live.or(indexed)
            .filter(|thread| thread.id == id)
            .ok_or(Failure::SourceUnavailable)
    }

    fn source_project(
        &self,
        thread: &ThreadSummary,
        projects: &[String],
        aliases: &ProtectionAliases,
    ) -> Preview<String> {
        let cwd = Path::new(thread.cwd.as_deref().ok_or(Failure::NotShared)?);
        let project = projects
            .iter()
            .filter(|root| {
                let root = Path::new(root);
                narrow_project(root, &self.home, aliases) && under(cwd, root)
            })
            .max_by_key(|root| Path::new(root).components().count())
            .ok_or(Failure::NotShared)?;
        // Native and persisted-grant access retains the established requirement that
        // the source workspace is a real directory inside its live known project.
        verified_directory(Path::new(project))?;
        verified_directory(cwd)?;
        Ok(project.clone())
    }

    async fn read_scope<T: Send + 'static>(
        &self,
        scope: Scope,
        target: PathBuf,
        registry: std::sync::Arc<Registry>,
        reader: impl FnOnce(&Path, &Path) -> Preview<T> + Send + 'static,
    ) -> Preview<T> {
        if let Scope::Grant(grant) = &scope {
            if !grant_directory_is_specific(Path::new(&grant.directory), &self.home) {
                return Err(Failure::Unsafe);
            }
        }
        let check = scope.clone();
        let result = tokio::task::spawn_blocking(move || reader(scope.root(), &target))
            .await
            .map_err(|_| Failure::ReadFailed)??;
        match check {
            Scope::Grant(grant) => {
                if !self
                    .home
                    .read_state(|state| state.artifact_image_grants.contains(&grant))
                    || !self
                        .known_project_paths()
                        .map_err(|_| Failure::ReadFailed)?
                        .contains(&grant.project)
                {
                    return Err(Failure::NotShared);
                }
            }
            Scope::Project(root) => {
                if !self
                    .known_project_paths()
                    .map_err(|_| Failure::ReadFailed)?
                    .iter()
                    .any(|p| files::lexical(Path::new(p)) == files::lexical(&root))
                {
                    return Err(Failure::NotShared);
                }
            }
            Scope::Local(_) | Scope::Native(_) => {}
        }
        if !std::sync::Arc::ptr_eq(&registry, &self.registry()) {
            return Err(Failure::SourceUnavailable);
        }
        Ok(result)
    }

    async fn preview<T: Send + 'static>(
        &self,
        params: ReadPreview,
        remote: bool,
        native_only: bool,
        reader: impl FnOnce(&Path, &Path) -> Preview<T> + Send + 'static,
    ) -> Preview<T> {
        let thread = self.image_thread(&params.thread_id)?;
        let registry = self.registry();
        let target = normalized_target(&params.path, thread.cwd.as_deref(), self.home.user_home())?;
        if !raster(&target) {
            return Err(Failure::Unsupported);
        }
        let aliases = ProtectionAliases::new(&self.home, &registry, thread.cwd.as_deref());

        // Native runtime roots are private, except the exact verified source's output.
        let native = super::native_artifact_images::resolve(&thread, &registry, &target);
        let plan = if native_only {
            None
        } else {
            // Codex/Claude plans already have a narrow host preview share. Reuse that
            // root for the matching source agent, not arbitrary private runtime images.
            super::remote_preview::matching_plan_root(
                &thread.agent_id,
                &target,
                self.home.user_home(),
            )
            .filter(|root| {
                let relative: PathBuf = target
                    .components()
                    .skip(root.components().count())
                    .collect();
                super::native_artifact_images::safe_relative(&relative)
            })
        };
        let scope = if let Some(root) = native.or(plan) {
            if remote {
                let projects = self
                    .known_project_paths()
                    .map_err(|_| Failure::ReadFailed)?;
                self.source_project(&thread, &projects, &aliases)?;
            }
            Scope::Native(root)
        } else if native_only {
            return Err(Failure::NotShared);
        } else if protected(&target, &aliases) {
            return Err(Failure::Unsafe);
        } else if !remote {
            Scope::Local(target.parent().ok_or(Failure::Unsafe)?.to_owned())
        } else {
            // This is the same known-project scope already available to paired file
            // previews, including another project; authorize lexically BEFORE any IO.
            let projects = self
                .known_project_paths()
                .map_err(|_| Failure::ReadFailed)?;
            if let Some(root) = projects
                .iter()
                .map(Path::new)
                .filter(|root| narrow_project(root, &self.home, &aliases) && under(&target, root))
                .max_by_key(|root| root.components().count())
            {
                Scope::Project(root.to_owned())
            } else {
                let grants = self
                    .home
                    .read_state(|state| state.artifact_image_grants.clone());
                let Some(origin) = thread.cwd.as_deref().and_then(|cwd| {
                    projects
                        .iter()
                        .filter(|p| {
                            narrow_project(Path::new(p), &self.home, &aliases)
                                && under(Path::new(cwd), Path::new(p))
                        })
                        .max_by_key(|p| Path::new(p).components().count())
                }) else {
                    return Err(Failure::NotShared);
                };
                let grant = grants
                    .into_iter()
                    .filter(|grant| {
                        &grant.project == origin && under(&target, Path::new(&grant.directory))
                    })
                    .max_by_key(|grant| Path::new(&grant.directory).components().count())
                    .ok_or(Failure::NotShared)?;
                self.source_project(&thread, &projects, &aliases)?;
                Scope::Grant(grant)
            }
        };
        self.read_scope(scope, target, registry, reader).await
    }

    pub(crate) async fn read_binary_image(
        &self,
        params: ReadPreview,
        remote: bool,
        variant: super::image_payload::Variant,
        expected_sha256: Option<String>,
        permit: std::sync::Arc<tokio::sync::OwnedSemaphorePermit>,
    ) -> Preview<super::image_payload::Payload> {
        self.preview(params, remote, false, move |root, target| {
            let _permit = permit;
            let (allowed, actual) = verified_raster_path(root, target)?;
            let metadata = fs::metadata(&actual).map_err(io_failure)?;
            if !metadata.is_file() {
                return Err(Failure::Unsupported);
            }
            let limit = super::image_payload::SOURCE_LIMIT;
            if metadata.len() > limit as u64 {
                return Err(Failure::TooLarge);
            }
            let bytes = workspace::read_verified_raster_bytes(&allowed, &actual, limit)
                .map_err(|_| Failure::ReadFailed)?;
            super::image_payload::verify_source_sha256(&bytes, expected_sha256.as_deref())?;
            super::image_payload::render(&actual, bytes, variant)
        })
        .await
    }

    /// Read the authorized original for a local native save, without sending it over IPC.
    pub async fn read_original_image_for_save(
        &self,
        thread_id: String,
        path: String,
        expected_sha256: Option<String>,
        permit: std::sync::Arc<tokio::sync::OwnedSemaphorePermit>,
    ) -> Result<Vec<u8>> {
        self.read_binary_image(
            ReadPreview { thread_id, path },
            false,
            super::image_payload::Variant::Download,
            expected_sha256,
            permit,
        )
        .await
        .map(|payload| payload.bytes)
        .map_err(|reason| match reason {
            Failure::TooLarge => bad_request("Image exceeds original size or pixel limits"),
            Failure::Unsupported => bad_request("Unsupported or corrupt image"),
            Failure::ReadFailed => bad_request("Image could not be read or changed during read"),
            Failure::SourceUnavailable => bad_request("Image source is unavailable"),
            _ => legacy_error(reason),
        })
    }

    pub(crate) async fn read_image_preview(
        &self,
        params: ReadPreview,
        remote: bool,
    ) -> PreviewResult {
        match self.preview(params, remote, false, read_raster).await {
            Ok(file) => PreviewResult::Ready { file },
            Err(reason) => PreviewResult::Unavailable { reason },
        }
    }

    // Compatibility RPCs are deliberately restricted to their former scopes and share the
    // exact same regular-raster read, not the broader authenticated desktop preview.
    pub(crate) async fn read_native_artifact_image(
        &self,
        params: ReadPreview,
        remote: bool,
    ) -> Result<WorkspaceFileResult> {
        if !local_path_structure(Path::new(&params.path)) {
            return Err(denied());
        }
        self.preview(params, remote, true, read_raster)
            .await
            .map_err(legacy_error)
    }

    pub(crate) async fn read_artifact_image(
        &self,
        params: ReadImage,
    ) -> Result<WorkspaceFileResult> {
        let target = PathBuf::from(params.path);
        let registry = self.registry();
        let aliases = ProtectionAliases::new(&self.home, &registry, None);
        if !legacy_grant_path(&target) || protected(&target, &aliases) || !raster(&target) {
            return Err(denied());
        }
        let grant = self
            .artifact_image_grants(true)?
            .into_iter()
            .filter(|grant| {
                grant.project == params.project && under(&target, Path::new(&grant.directory))
            })
            .max_by_key(|grant| Path::new(&grant.directory).components().count())
            .ok_or_else(denied)?;
        self.read_scope(Scope::Grant(grant), target, registry, read_raster)
            .await
            .map_err(legacy_error)
    }
}

pub(crate) fn forget_project(grants: &mut Vec<Grant>, project: &str) {
    grants.retain(|grant| grant.project != project);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::registry::Registry;
    use verre_proto::rpc::ProjectAddParams;

    use verre_agent_api::SessionRecord;
    use verre_proto::ThreadSource;

    fn stored_thread(core: &Core, agent: &str, id: &str, cwd: &Path) -> String {
        let thread = crate::service::summary(
            agent,
            SessionRecord {
                native_id: id.into(),
                title: "Image source".into(),
                preview: None,
                cwd: Some(cwd.to_owned()),
                created_at: None,
                updated_at: 1,
                source: ThreadSource::Cli,
                origin: None,
                model: None,
                resumable: true,
                parent_native_id: None,
                internal: false,
            },
        );
        core.store.mark(&thread, None, "1", &thread.title).unwrap();
        thread.id
    }

    fn png(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        image::save_buffer_with_format(
            path,
            &[100, 125, 150],
            1,
            1,
            image::ColorType::Rgb8,
            image::ImageFormat::Png,
        )
        .unwrap();
    }

    fn read(id: &str, path: &Path) -> ReadPreview {
        ReadPreview {
            thread_id: id.into(),
            path: path.to_str().unwrap().into(),
        }
    }

    async fn expect_preview(
        core: &Core,
        id: &str,
        path: &Path,
        remote: bool,
        failure: Option<Failure>,
    ) {
        use crate::ext::image_payload::Variant;
        let mut validated_download = None;
        for variant in [Variant::Thumbnail, Variant::Original, Variant::Download] {
            let permit = std::sync::Arc::new(
                std::sync::Arc::new(tokio::sync::Semaphore::new(1))
                    .try_acquire_owned()
                    .unwrap(),
            );
            let result = core
                .read_binary_image(read(id, path), remote, variant, None, permit)
                .await;
            let expected = if failure == Some(Failure::TooLarge) {
                // The legacy oversized fixture has no valid raster signature.
                Some(Failure::Unsupported)
            } else {
                failure
            };
            match (result, expected) {
                (Ok(payload), None) => {
                    assert_eq!(payload.mime, "image/png");
                    if matches!(variant, Variant::Download) {
                        if path.is_absolute() {
                            assert_eq!(payload.bytes, fs::read(path).unwrap());
                        }
                        validated_download = Some(payload.bytes);
                    }
                }
                (Err(reason), Some(expected)) => assert_eq!(reason, expected, "{path:?}"),
                _ => panic!("binary image scope differs: {path:?}, expected {expected:?}"),
            }
        }
        if !remote {
            let permit = std::sync::Arc::new(
                std::sync::Arc::new(tokio::sync::Semaphore::new(1))
                    .try_acquire_owned()
                    .unwrap(),
            );
            let saved = core
                .read_original_image_for_save(
                    id.into(),
                    path.to_str().unwrap().into(),
                    None,
                    permit,
                )
                .await;
            if failure.is_none() {
                assert_eq!(saved.unwrap(), validated_download.unwrap());
            } else {
                assert!(saved.is_err(), "native save incorrectly allowed {path:?}");
            }
        }
        let result = core.read_image_preview(read(id, path), remote).await;
        match (result, failure) {
            (PreviewResult::Ready { file }, None) => {
                assert!(matches!(file.content, FilePreviewContent::Image { .. }));
            }
            (PreviewResult::Unavailable { reason }, Some(expected)) => {
                assert_eq!(reason, expected, "{path:?}")
            }
            (PreviewResult::Unavailable { reason }, None) => {
                panic!("unexpected failure {reason:?}: {path:?}")
            }
            (PreviewResult::Ready { .. }, Some(expected)) => {
                panic!("unexpected read (expected {expected:?}): {path:?}")
            }
        }
    }

    #[tokio::test]
    async fn unified_preview_reuses_local_and_paired_scopes_without_a_new_grant() {
        let temp = tempfile::Builder::new()
            .prefix("image-preview-")
            .tempdir_in(std::env::current_dir().unwrap())
            .unwrap();
        let base = files::normalize(temp.path());
        let home = base.join("profile");
        let first = base.join("Atmosphere Desktop");
        let second = base.join("Atmosphere");
        let outside = home.join("Desktop").join("Specific generated output");
        let images = first.join(".run");
        let a = images.join("sky-before-day.png");
        let b = images.join("sky-after-day.png");
        let c = images.join("sky-after-night.png");
        let cached = first.join(".cache").join("预览 图.PNG");
        let output = first.join(".output").join("final.png");
        let ordinary = second.join("library").join("project image.png");
        let external = outside.join("01 我的壁纸.PNG");
        let missing = second
            .join("Atmosphere-D1")
            .join("png")
            .join("atmosphere-2048.png");
        let codex_plan = home.join(".codex").join("plans").join("diagram.png");
        let claude_plan = home.join(".claude").join("plans").join("diagram.png");
        let private = home.join(".codex").join("private.png");
        let key = first.join(".ssh").join("id.png");
        let custom = base.join("custom-codex-runtime").join("private.png");
        for path in [
            &a, &b, &c, &cached, &output, &ordinary, &external, &private, &key, &custom,
        ] {
            png(path);
        }
        png(&codex_plan);
        png(&claude_plan);
        let core = Core::new(
            Home::open(home.join(".verre"), home.clone()).unwrap(),
            Registry::default().watch_history("codex", vec![custom.parent().unwrap().to_owned()]),
        );
        let project = core
            .add_project(ProjectAddParams {
                path: first.to_str().unwrap().into(),
            })
            .unwrap()
            .path;
        let project2 = core
            .add_project(ProjectAddParams {
                path: second.to_str().unwrap().into(),
            })
            .unwrap()
            .path;
        let id = stored_thread(&core, "pi", "actual-origin", &first);
        let other = stored_thread(&core, "deepseek", "another-origin", &second);
        let scratch_dir = home.join(".verre").join("scratch").join("quick chat");
        let scratch_image = scratch_dir.join("output.png");
        let internal_image = home.join(".verre").join("logs").join("private.png");
        png(&scratch_image);
        png(&internal_image);
        let quick = stored_thread(&core, "pi", "quick-chat-origin", &scratch_dir);
        let codex = stored_thread(&core, "codex", "plan-origin", &first);
        let claude = stored_thread(&core, "claude", "plan-origin", &second);
        for remote in [false, true] {
            expect_preview(&core, &quick, Path::new("output.png"), remote, None).await;
            expect_preview(
                &core,
                &quick,
                &internal_image,
                remote,
                Some(Failure::Unsafe),
            )
            .await;
            expect_preview(&core, &codex, &codex_plan, remote, None).await;
            expect_preview(&core, &claude, &claude_plan, remote, None).await;
            expect_preview(&core, &codex, &claude_plan, remote, Some(Failure::Unsafe)).await;
            expect_preview(&core, &id, &codex_plan, remote, Some(Failure::Unsafe)).await;
            for picture in [
                a.as_path(),
                &b,
                &c,
                &cached,
                &output,
                &ordinary,
                Path::new(".run/sky-after-night.png"),
                Path::new("../Atmosphere/library/project image.png"),
            ] {
                expect_preview(&core, &id, picture, remote, None).await;
            }
            expect_preview(&core, &id, &missing, remote, Some(Failure::Missing)).await;
            for denied in [
                &private,
                &key,
                &custom,
                &first.join(".git").join("secret.png"),
            ] {
                expect_preview(&core, &id, denied, remote, Some(Failure::Unsafe)).await;
            }
            expect_preview(
                &core,
                "pi:invented",
                &a,
                remote,
                Some(Failure::SourceUnavailable),
            )
            .await;
            expect_preview(
                &core,
                &other,
                Path::new(".run/sky-before-day.png"),
                remote,
                Some(Failure::Missing),
            )
            .await;
        }
        expect_preview(&core, &id, &external, false, None).await;
        expect_preview(
            &core,
            &id,
            Path::new("~/Desktop/Specific generated output/01 我的壁纸.PNG"),
            false,
            None,
        )
        .await;
        expect_preview(&core, &id, &external, true, Some(Failure::NotShared)).await;
        expect_preview(
            &core,
            &id,
            &outside.join("absent.png"),
            true,
            Some(Failure::NotShared),
        )
        .await;
        expect_preview(
            &core,
            &id,
            &outside.join("absent.png"),
            false,
            Some(Failure::Missing),
        )
        .await;

        let grant = Grant {
            project,
            directory: outside.to_str().unwrap().into(),
        };
        let grant = core.grant_artifact_images(grant).unwrap().remove(0);
        expect_preview(&core, &id, &external, true, None).await;
        expect_preview(&core, &other, &external, true, Some(Failure::NotShared)).await;
        core.revoke_artifact_images(grant).unwrap();
        expect_preview(&core, &id, &external, true, Some(Failure::NotShared)).await;
        expect_preview(&core, &id, &external, false, None).await;

        let malformed = images.join("fake.png");
        fs::write(&malformed, "<html>not a raster</html>").unwrap();
        let huge = images.join("big.png");
        let file = fs::File::create(&huge).unwrap();
        file.set_len(workspace::IMAGE_LIMIT as u64 + 1).unwrap();
        drop(file);
        for remote in [false, true] {
            expect_preview(&core, &id, &malformed, remote, Some(Failure::Unsupported)).await;
            expect_preview(&core, &id, &huge, remote, Some(Failure::TooLarge)).await;
            expect_preview(
                &core,
                &id,
                &images.join("interactive.html"),
                remote,
                Some(Failure::Unsupported),
            )
            .await;
            expect_preview(
                &core,
                &id,
                Path::new("//server/private/image.png"),
                remote,
                Some(Failure::Unsafe),
            )
            .await;
        }

        // Another known project stops being readable when its registration is removed.
        // It retains a thread-derived root here, so remove its project metadata using an
        // independent explicitly registered folder with no associated session instead.
        let registered = base.join("independent project");
        let shared = registered.join("image.png");
        png(&shared);
        let shared_project = core
            .add_project(ProjectAddParams {
                path: registered.to_str().unwrap().into(),
            })
            .unwrap()
            .path;
        expect_preview(&core, &id, &shared, true, None).await;
        core.remove_project(ProjectAddParams {
            path: shared_project,
        })
        .unwrap();
        expect_preview(&core, &id, &shared, true, Some(Failure::NotShared)).await;
        assert!(core.known_project_paths().unwrap().contains(&project2));

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, first.join("alias")).unwrap();
            for remote in [false, true] {
                expect_preview(
                    &core,
                    &id,
                    &first.join("alias").join("01 我的壁纸.PNG"),
                    remote,
                    Some(Failure::Unsafe),
                )
                .await;
            }
        }
        #[cfg(windows)]
        {
            let link = first.join("alias");
            let result = std::process::Command::new("cmd")
                .args(["/D", "/C", "mklink", "/J"])
                .arg(&link)
                .arg(&outside)
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "junction fixture setup: {} {}",
                String::from_utf8_lossy(&result.stdout),
                String::from_utf8_lossy(&result.stderr)
            );
            assert!(files::is_link_or_reparse(&link).unwrap());
            for remote in [false, true] {
                expect_preview(
                    &core,
                    &id,
                    &link.join("01 我的壁纸.PNG"),
                    remote,
                    Some(Failure::Unsafe),
                )
                .await;
            }
            fs::remove_dir(link).unwrap();
        }
    }

    #[cfg(any(unix, windows))]
    #[tokio::test]
    async fn canonical_targets_of_redirected_runtime_roots_remain_private() {
        let temp = tempfile::Builder::new()
            .prefix("image-protected-alias-")
            .tempdir_in(std::env::current_dir().unwrap())
            .unwrap();
        let base = files::normalize(temp.path());
        let home = base.join("profile");
        let project = base.join("project");
        let physical = base.join("ordinary-looking directory");
        let image = physical.join("private.png");
        png(&image);
        fs::create_dir_all(&project).unwrap();
        let alias = base.join("runtime-alias");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&physical, &alias).unwrap();
        #[cfg(windows)]
        {
            let result = std::process::Command::new("cmd")
                .args(["/D", "/C", "mklink", "/J"])
                .arg(&alias)
                .arg(&physical)
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "junction fixture setup: {} {}",
                String::from_utf8_lossy(&result.stdout),
                String::from_utf8_lossy(&result.stderr)
            );
        }
        assert!(files::is_link_or_reparse(&alias).unwrap());
        assert_eq!(
            trusted_root_alias(&alias, &local_mount_checker()).unwrap(),
            physical
        );
        let core = Core::new(
            Home::open(home.join(".verre"), home).unwrap(),
            Registry::default().watch_history("codex", vec![alias.clone()]),
        );
        let id = stored_thread(&core, "pi", "real-session", &project);
        let internal = core.home.root().join("logs").join("internal.png");
        png(&internal);
        let scratch = core.home.root().join("scratch");
        #[cfg(unix)]
        std::os::unix::fs::symlink(internal.parent().unwrap(), &scratch).unwrap();
        #[cfg(windows)]
        {
            let output = std::process::Command::new("cmd")
                .args(["/D", "/C", "mklink", "/J"])
                .arg(&scratch)
                .arg(internal.parent().unwrap())
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
        for remote in [false, true] {
            expect_preview(&core, &id, &internal, remote, Some(Failure::Unsafe)).await;
            expect_preview(&core, &id, &image, remote, Some(Failure::Unsafe)).await;
        }
        #[cfg(windows)]
        {
            fs::remove_dir(alias).unwrap();
            fs::remove_dir(scratch).unwrap();
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn local_mount_classification_does_not_authorize_nested_network_paths() {
        let mounts = vec![
            (PathBuf::from("/"), true),
            (PathBuf::from("/home/work/network"), false),
            (PathBuf::from("/home/work/network/local-submount"), true),
        ];
        assert!(local_ancestors(
            Path::new("/home/work/output/image.png"),
            &mounts
        ));
        assert!(!local_ancestors(
            Path::new("/home/work/network/image.png"),
            &mounts
        ));
        assert!(!local_ancestors(
            Path::new("/home/work/network/local-submount/image.png"),
            &mounts
        ));
        assert_eq!(mount_name(r"/a/b\040c").unwrap(), PathBuf::from("/a/b c"));
    }

    #[tokio::test]
    async fn grants_are_specific_bounded_persistent_and_revocable() {
        // Real paths outside the OS temp profile (which might be AppData on Windows).
        let temp = tempfile::Builder::new()
            .prefix("artifact-test-")
            .tempdir_in(std::env::current_dir().unwrap())
            .unwrap();
        let base = files::normalize(temp.path());
        let user = base.join("profile");
        let data = user.join(".verre");
        let desktop = user.join("Desktop");
        let output = desktop.join("Atmosphere 设置设计");
        let nested = output.join("晴空第二版字体优化");
        let sibling = desktop.join("other output");
        let project_a = base.join("project-a");
        let project_b = base.join("project-b");
        for path in [
            &nested,
            &sibling,
            &project_a,
            &project_b,
            &user.join("AppData"),
        ] {
            fs::create_dir_all(path).unwrap();
        }
        let picture = nested.join("01 我的壁纸.PNG");
        let another = output.join("brother.png");
        let outside = sibling.join("outside.png");
        for path in [&picture, &another, &outside] {
            fs::write(path, b"\x89PNG\r\n\x1a\nimage").unwrap();
        }
        let non_image = output.join("plan.html");
        fs::write(&non_image, "<h1>plan</h1>").unwrap();
        let fake_image = output.join("fake.png");
        fs::write(&fake_image, b"not an image").unwrap();
        let large = output.join("large.png");
        let large_file = fs::File::create(&large).unwrap();
        large_file.set_len(4 * 1024 * 1024 + 1).unwrap();
        drop(large_file);

        let core = Core::new(
            Home::open(data.clone(), user.clone()).unwrap(),
            Registry::default(),
        );
        let as_text = |p: &Path| p.to_str().unwrap().to_owned();
        let project = core
            .add_project(ProjectAddParams {
                path: as_text(&project_a),
            })
            .unwrap()
            .path;
        let other_project = core
            .add_project(ProjectAddParams {
                path: as_text(&project_b),
            })
            .unwrap()
            .path;
        let read = |project: &str, path: &Path| ReadImage {
            project: project.into(),
            path: as_text(path),
        };
        assert!(core
            .read_artifact_image(read(&project, &picture))
            .await
            .is_err());
        for dir in [&user, &desktop, &base, &data, &user.join("AppData")] {
            assert!(
                core.grant_artifact_images(Grant {
                    project: project.clone(),
                    directory: as_text(dir)
                })
                .is_err(),
                "{dir:?}"
            );
        }
        let grant = Grant {
            project: project.clone(),
            directory: as_text(&output),
        };
        let grants = core.grant_artifact_images(grant).unwrap();
        assert_eq!(grants.len(), 1);
        let grant = grants[0].clone();
        assert_eq!(core.grant_artifact_images(grant.clone()).unwrap().len(), 1);
        for path in [&picture, &another] {
            assert!(matches!(
                core.read_artifact_image(read(&project, path))
                    .await
                    .unwrap()
                    .content,
                FilePreviewContent::Image { .. }
            ));
        }
        for path in [
            &outside,
            &non_image,
            &fake_image,
            &large,
            &output.join("../other output/outside.png"),
            &output.join(".git/image.png"),
        ] {
            assert!(
                core.read_artifact_image(read(&project, path))
                    .await
                    .is_err(),
                "{path:?}"
            );
        }
        assert!(core
            .read_artifact_image(read(&other_project, &picture))
            .await
            .is_err());
        #[cfg(unix)]
        {
            let link = output.join("linked");
            std::os::unix::fs::symlink(&sibling, &link).unwrap();
            assert!(core
                .read_artifact_image(read(&project, &link.join("outside.png")))
                .await
                .is_err());
            let link = output.join("alias.png");
            std::os::unix::fs::symlink(&another, &link).unwrap();
            assert!(core
                .read_artifact_image(read(&project, &link))
                .await
                .is_err());
            let link = desktop.join("output alias");
            std::os::unix::fs::symlink(&output, &link).unwrap();
            assert!(core
                .grant_artifact_images(Grant {
                    project: project.clone(),
                    directory: as_text(&link)
                })
                .is_err());
        }
        #[cfg(windows)]
        {
            let link = output.join("linked");
            let status = std::process::Command::new("cmd")
                .args(["/D", "/C", "mklink", "/J"])
                .arg(&link)
                .arg(&sibling)
                .status()
                .unwrap();
            assert!(status.success(), "junction fixture setup");
            assert!(core
                .read_artifact_image(read(&project, &link.join("outside.png")))
                .await
                .is_err());
            fs::remove_dir(&link).unwrap();
        }
        drop(core);
        let core = Core::new(Home::open(data, user).unwrap(), Registry::default());
        assert_eq!(
            core.artifact_image_grants(true).unwrap(),
            vec![grant.clone()]
        );
        assert!(core
            .read_artifact_image(read(&project, &picture))
            .await
            .is_ok());
        assert!(core.revoke_artifact_images(grant).unwrap().is_empty());
        assert!(core
            .read_artifact_image(read(&project, &picture))
            .await
            .is_err());
    }
}
