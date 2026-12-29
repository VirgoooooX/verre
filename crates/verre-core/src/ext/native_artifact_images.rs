//! Read-only native image providers. A path in model text is never proof of provenance.
//! Resolve only against a stored/live native thread and the corresponding registered
//! runtime profile. Other agents use normal workspace/explicit project-folder permissions.
use std::path::{Component, Path, PathBuf};

use verre_proto::ThreadSummary;

use super::artifact_images::{local_path_structure, raster};
use crate::{files, registry::Registry};

#[derive(Clone, Copy)]
enum ImagePolicy {
    CodexExec,
    ConversationRaster,
}

fn uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

fn codex_exec_name(path: &Path) -> bool {
    path.components().count() == 1
        && path
            .file_name()
            .and_then(|n| n.to_str())
            .and_then(|n| n.strip_prefix("exec-"))
            .and_then(|n| n.strip_suffix(".png"))
            .is_some_and(uuid)
}

pub(super) fn safe_relative(path: &Path) -> bool {
    path.components().all(|part| match part {
        Component::Normal(name) => name.to_str().is_some_and(|name| {
            !name.starts_with(['.', '$'])
                && !name.contains([':', '*', '?', '"', '<', '>', '|', '\\'])
                && !name.chars().any(char::is_control)
        }),
        _ => false,
    })
}

// Registry::from_settings uses the real CODEX_HOME and Antigravity runtime roots,
// not a user's machine-specific absolute path. Add providers only after establishing
// their native conversation identity and a bounded, verified artifact namespace.
fn provider_roots(thread: &ThreadSummary, registry: &Registry) -> Vec<(PathBuf, ImagePolicy)> {
    if !uuid(&thread.native_id) || thread.id != format!("{}:{}", thread.agent_id, thread.native_id)
    {
        return Vec::new();
    }
    let (sub, policy) = match thread.agent_id.as_str() {
        "codex" => ("generated_images", ImagePolicy::CodexExec),
        "antigravity" => ("brain", ImagePolicy::ConversationRaster),
        _ => return Vec::new(),
    };
    registry
        .history_paths
        .get(&thread.agent_id)
        .into_iter()
        .flatten()
        .map(|root| (root.join(sub).join(&thread.native_id), policy))
        .collect()
}

pub(super) fn resolve(thread: &ThreadSummary, registry: &Registry, path: &Path) -> Option<PathBuf> {
    if !local_path_structure(path) || !raster(path) {
        return None;
    }
    let parts = files::lexical(path)?;
    for (root, policy) in provider_roots(thread, registry) {
        if !local_path_structure(&root) {
            continue;
        }
        let Some(base) = files::lexical(&root) else {
            continue;
        };
        if !parts.starts_with(&base) || parts.len() <= base.len() {
            continue;
        }
        let relative: PathBuf = path.components().skip(root.components().count()).collect();
        if !safe_relative(&relative)
            || !raster(&relative)
            || match policy {
                ImagePolicy::CodexExec => !codex_exec_name(&relative),
                ImagePolicy::ConversationRaster => false,
            }
        {
            continue;
        }
        return Some(root);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::super::artifact_images::{Failure, PreviewResult, ReadPreview as ReadNativeImage};
    use super::*;
    use crate::{home::Home, Core};
    use std::fs;
    use verre_agent_api::SessionRecord;
    use verre_proto::{
        rpc::{FilePreviewContent, ProjectAddParams},
        ThreadSource,
    };

    const A: &str = "e9b7199b-593a-49f4-9739-dd841583c31d";
    const B: &str = "17c33c13-4ed8-4e86-ac75-a926384e3d67";
    const NAME: &str = "exec-5314eab6-d6a2-4675-88ea-9dbefddc7fc4.png";
    const OTHER: &str = "exec-864cf40e-1ab2-4d28-9b94-70083d6c4f72.png";

    fn add_thread(core: &Core, agent: &str, id: &str, cwd: &Path) -> ThreadSummary {
        let thread = crate::service::summary(
            agent,
            SessionRecord {
                native_id: id.into(),
                title: "Native session".into(),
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
        thread
    }

    fn write_png(path: &Path) {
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

    #[tokio::test]
    async fn native_provider_artifacts_are_bound_to_real_sessions_and_runtime_profiles() {
        let temp = tempfile::Builder::new()
            .prefix("native-images-")
            .tempdir_in(std::env::current_dir().unwrap())
            .unwrap();
        let base = files::normalize(temp.path());
        let user = base.join("profile");
        let project = base.join("project");
        let other_project = base.join("other project");
        fs::create_dir_all(&project).unwrap();
        // The second native session has a now-missing project directory.
        let codex = user.join(".codex-custom");
        let agy = user.join(".gemini").join("antigravity-cli");
        let registry = Registry::default()
            .watch_history("codex", vec![codex.clone()])
            .watch_history("antigravity", vec![agy.clone()]);
        let core = Core::new(
            Home::open(user.join(".verre"), user.clone()).unwrap(),
            registry,
        );
        core.add_project(ProjectAddParams {
            path: project.to_string_lossy().into_owned(),
        })
        .unwrap();
        let thread = add_thread(&core, "codex", A, &project);
        let other_thread = add_thread(&core, "codex", B, &other_project);
        let pi = add_thread(&core, "pi", A, &project);
        let dsh = add_thread(&core, "deepseek", A, &project);
        let agy_thread = add_thread(&core, "antigravity", A, &project);
        let path = codex.join("generated_images").join(A).join(NAME);
        let sibling = codex.join("generated_images").join(A).join(OTHER);
        let other = codex.join("generated_images").join(B).join(NAME);
        let foreign = user
            .join(".codex")
            .join("generated_images")
            .join(A)
            .join(NAME);
        let secret = codex.join("private.png");
        let fake = codex.join("generated_images").join(A).join("secret.png");
        let agy_pic = agy.join("brain").join(A).join("页面/中文 图.png");
        let agy_other = agy.join("brain").join(B).join("other.png");
        for f in [
            &path, &sibling, &other, &foreign, &secret, &fake, &agy_pic, &agy_other,
        ] {
            write_png(f);
        }
        let read = |thread_id: &str, path: &Path| ReadNativeImage {
            thread_id: thread_id.into(),
            path: path.to_string_lossy().into_owned(),
        };
        for remote in [false, true] {
            use crate::ext::image_payload::Variant;
            for variant in [Variant::Thumbnail, Variant::Original] {
                for (id, candidate, expected) in [
                    (&thread.id, &path, None),
                    (&thread.id, &sibling, None),
                    (&agy_thread.id, &agy_pic, None),
                    (&pi.id, &path, Some(Failure::Unsafe)),
                    (&thread.id, &other, Some(Failure::Unsafe)),
                    (&thread.id, &foreign, Some(Failure::Unsafe)),
                    (&thread.id, &secret, Some(Failure::Unsafe)),
                    (&thread.id, &fake, Some(Failure::Unsafe)),
                    (&thread.id, &agy_pic, Some(Failure::Unsafe)),
                ] {
                    let permit = std::sync::Arc::new(
                        std::sync::Arc::new(tokio::sync::Semaphore::new(1))
                            .try_acquire_owned()
                            .unwrap(),
                    );
                    match (
                        core.read_binary_image(read(id, candidate), remote, variant, None, permit)
                            .await,
                        expected,
                    ) {
                        (Ok(payload), None) => assert_eq!(payload.mime, "image/png"),
                        (Err(reason), Some(expected)) => {
                            assert_eq!(reason, expected, "{candidate:?}")
                        }
                        _ => panic!(
                            "binary native scope differs: {candidate:?}, expected {expected:?}"
                        ),
                    }
                }
            }
            for valid in [&path, &sibling] {
                assert!(matches!(
                    core.read_native_artifact_image(read(&thread.id, valid), remote)
                        .await
                        .unwrap()
                        .content,
                    FilePreviewContent::Image { .. }
                ));
                assert!(matches!(
                    core.read_image_preview(read(&thread.id, valid), remote)
                        .await,
                    PreviewResult::Ready { .. }
                ));
            }
            assert!(matches!(
                core.read_native_artifact_image(read(&agy_thread.id, &agy_pic), remote)
                    .await
                    .unwrap()
                    .content,
                FilePreviewContent::Image { .. }
            ));
            assert!(matches!(
                core.read_image_preview(read(&agy_thread.id, &agy_pic), remote)
                    .await,
                PreviewResult::Ready { .. }
            ));
            assert!(matches!(
                core.read_image_preview(read(&pi.id, &path), remote).await,
                PreviewResult::Unavailable {
                    reason: Failure::Unsafe
                }
            ));
            for blocked in [&other, &foreign, &secret, &fake, &agy_pic] {
                assert!(
                    matches!(
                        core.read_image_preview(read(&thread.id, blocked), remote)
                            .await,
                        PreviewResult::Unavailable {
                            reason: Failure::Unsafe
                        }
                    ),
                    "{blocked:?}"
                );
            }
            for invalid in [
                &other,
                &foreign,
                &secret,
                &fake,
                &agy_pic,
                &path.parent().unwrap().join("../").join(B).join(NAME),
            ] {
                assert!(
                    core.read_native_artifact_image(read(&thread.id, invalid), remote)
                        .await
                        .is_err(),
                    "{invalid:?}"
                );
            }
            for unsuitable in [
                &pi.id,
                &dsh.id,
                &other_thread.id,
                &agy_thread.id,
                &format!("codex:{}", "7b1bd354-733c-4fdc-b353-af31f1ba5519"),
            ] {
                assert!(core
                    .read_native_artifact_image(read(unsuitable, &path), remote)
                    .await
                    .is_err());
            }
            assert!(core
                .read_native_artifact_image(read(&agy_thread.id, &agy_other), remote)
                .await
                .is_err());
        }
        assert!(core
            .read_native_artifact_image(read(&other_thread.id, &other), true)
            .await
            .is_err());
        assert!(core
            .read_native_artifact_image(read(&other_thread.id, &other), false)
            .await
            .is_ok());
        // A misleading suffix or oversized file cannot become an image.
        fs::write(&sibling, "<script>not raster</script>").unwrap();
        assert!(core
            .read_native_artifact_image(read(&thread.id, &sibling), true)
            .await
            .is_err());
        let huge = fs::File::options().write(true).open(&sibling).unwrap();
        huge.set_len(4 * 1024 * 1024 + 1).unwrap();
        drop(huge);
        assert!(core
            .read_native_artifact_image(read(&thread.id, &sibling), true)
            .await
            .is_err());
        #[cfg(unix)]
        {
            fs::remove_file(&sibling).unwrap();
            std::os::unix::fs::symlink(&secret, &sibling).unwrap();
            assert!(core
                .read_native_artifact_image(read(&thread.id, &sibling), true)
                .await
                .is_err());
            let root = agy.join("brain").join(A);
            let nested = root.join("alias");
            std::os::unix::fs::symlink(agy.join("brain").join(B), &nested).unwrap();
            assert!(core
                .read_native_artifact_image(read(&agy_thread.id, &nested.join("other.png")), true)
                .await
                .is_err());
        }
        #[cfg(windows)]
        {
            // mklink treats a forward slash inside an unquoted mixed-separator
            // path as an option. Resolve both existing directories to native
            // Windows paths before asking it to create a real junction.
            let nested = fs::canonicalize(agy.join("brain").join(A))
                .map(files::display_path)
                .unwrap()
                .join("alias");
            let target = fs::canonicalize(agy.join("brain").join(B))
                .map(files::display_path)
                .unwrap();
            let result = std::process::Command::new("cmd")
                .args(["/D", "/C", "mklink", "/J"])
                .arg(&nested)
                .arg(&target)
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "junction fixture setup: {} {}",
                String::from_utf8_lossy(&result.stdout),
                String::from_utf8_lossy(&result.stderr)
            );
            assert!(files::is_link_or_reparse(&nested).unwrap());
            assert_eq!(
                fs::read(nested.join("other.png")).unwrap(),
                fs::read(target.join("other.png")).unwrap()
            );
            assert!(core
                .read_native_artifact_image(read(&agy_thread.id, &nested.join("other.png")), true)
                .await
                .is_err());
            fs::remove_dir(&nested).unwrap();
        }
    }
}
