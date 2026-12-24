use std::{
    fs,
    path::{Component, Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use verre_agent_api::{AgentError, Result};
use verre_proto::rpc::{ErrorCode, FilePreviewContent, WorkspaceFileResult};

use crate::{bad_request, files, home::Home, workspace, Core};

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

fn denied() -> AgentError {
    AgentError::new(
        ErrorCode::Unauthorized,
        "Image is outside the project's approved output folders",
    )
}

pub(super) fn local_path_structure(path: &Path) -> bool {
    if !path.is_absolute() || !workspace::valid_preview_path(path) {
        return false;
    }
    // Reject aliases and special namespaces before performing any filesystem operation.
    let Some(text) = path.to_str() else {
        return false;
    };
    if text.len() > 8192
        || text.starts_with("//")
        || text.starts_with(r"\\")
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

fn valid_path(path: &Path) -> bool {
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

fn local_disk(path: &Path) -> bool {
    #[cfg(windows)]
    {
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
    #[cfg(not(windows))]
    {
        let _ = path;
        true
    }
}

fn under(child: &Path, root: &Path) -> bool {
    files::lexical(child)
        .zip(files::lexical(root))
        .is_some_and(|(child, root)| child.starts_with(&root))
}

fn safe_existing(path: &Path) -> Result<PathBuf> {
    verified_existing(path, valid_path)
}

// Native providers may authorize an exact hidden runtime directory. Their own allowlist
// must be resolved first; this helper never grants permission or broadens output-folder access.
pub(super) fn verified_existing(path: &Path, validate: impl Fn(&Path) -> bool) -> Result<PathBuf> {
    if !validate(path) || !local_disk(path) {
        return Err(denied());
    }
    // Check every ancestor, not just the selected root; a junction in its parent is also unsafe.
    let ancestors: Vec<_> = path.ancestors().filter(|p| p.is_absolute()).collect();
    for ancestor in ancestors.into_iter().rev() {
        if files::is_link_or_reparse(ancestor).unwrap_or(true) {
            return Err(denied());
        }
    }
    let canonical = fs::canonicalize(path)
        .map(files::display_path)
        .map_err(|_| denied())?;
    if !validate(&canonical) || files::lexical(path) != files::lexical(&canonical) {
        return Err(denied());
    }
    Ok(canonical)
}

fn checked_directory(path: &Path, home: &Home) -> Result<PathBuf> {
    let path = safe_existing(path)?;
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
        || under(user_home, &path)
        || under(home.root(), &path)
        || under(&path, home.root())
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
    if broad || !path.is_dir() {
        return Err(bad_request(
            "Choose a specific local output folder, not an entire drive or personal/system folder",
        ));
    }
    Ok(path)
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
        if !remote {
            return Ok(self
                .home
                .read_state(|state| state.artifact_image_grants.clone()));
        }
        let projects = self.projects()?;
        Ok(self.home.read_state(|state| {
            state
                .artifact_image_grants
                .iter()
                .filter(|grant| {
                    projects
                        .iter()
                        .any(|project| project.path == grant.project && project.exists)
                })
                .cloned()
                .collect()
        }))
    }

    pub(crate) fn grant_artifact_images(&self, grant: Grant) -> Result<Vec<Grant>> {
        if !self
            .projects()?
            .iter()
            .any(|p| p.path == grant.project && p.exists)
        {
            return Err(bad_request("Unknown project"));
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

    pub(crate) async fn read_artifact_image(
        &self,
        params: ReadImage,
    ) -> Result<WorkspaceFileResult> {
        let grants = self.artifact_image_grants(true)?;
        // Match the exact known project, and the written target, before touching a filesystem path.
        let root = grants
            .iter()
            .filter(|grant| {
                grant.project == params.project
                    && under(Path::new(&params.path), Path::new(&grant.directory))
            })
            .max_by_key(|grant| grant.directory.len())
            .cloned()
            .ok_or_else(denied)?;
        let path = PathBuf::from(params.path);
        if !valid_path(&path) || !raster(&path) {
            return Err(denied());
        }
        let root_path = PathBuf::from(&root.directory);
        let result = tokio::task::spawn_blocking(move || {
            let allowed = safe_existing(&root_path)?;
            let target = safe_existing(&path)?;
            let relative = target.strip_prefix(&allowed).map_err(|_| denied())?;
            if !target.is_file() || !raster(&target) {
                return Err(denied());
            }
            let result =
                workspace::read_file(Some(&allowed), relative.to_str().ok_or_else(denied)?, true)?;
            if !matches!(result.content, FilePreviewContent::Image { .. }) {
                return Err(denied());
            }
            Ok::<_, AgentError>(result)
        })
        .await
        .map_err(crate::internal)??;
        // A concurrent revocation wins over an in-flight read.
        if !self
            .home
            .read_state(|state| state.artifact_image_grants.contains(&root))
        {
            return Err(denied());
        }
        Ok(result)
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
