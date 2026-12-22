//! Quick chats can live outside the data folder, in folders the user chooses
//! in Settings → Storage. Everything else stays in the data folder.

use std::{
    fs, io,
    path::{Path, PathBuf},
};

use verre_agent_api::Result;
use verre_proto::rpc::{StorageFolder, StoragePart, StoragePartKind, StorageStatus};

use crate::{bad_request, files, home::Home, internal};

/// Checks `path` as the new folder for `kind`. `None` means the default inside the data folder.
/// A new folder, the default included, must be empty or missing and must not sit inside a
/// folder Verre already uses, so Verre never mixes its files with others. Quick chats are never
/// moved, so they may also go back to the default or an earlier folder.
pub(crate) fn chosen(home: &Home, path: Option<&str>) -> Result<Option<PathBuf>> {
    let default = home.default_dir("scratch");
    let path = match path.map(str::trim).filter(|path| !path.is_empty()) {
        None => default.clone(),
        Some(path) => {
            let path = Path::new(path);
            if !path.is_absolute() {
                return Err(bad_request(format!(
                    "Choose a folder by its full path, not {}",
                    path.display()
                )));
            }
            resolve(path)
        }
    };
    if path.parent().is_none() {
        return Err(bad_request(format!(
            "Choose a folder inside {}, not the whole drive",
            path.display()
        )));
    }
    let dir = (path != default).then(|| path.clone());
    let locations = home.locations();
    let known = |dir: &PathBuf| files::normalize(dir) == path;
    if dir.is_none()
        || locations.quick_chats.iter().any(known)
        || locations.earlier_quick_chats.iter().any(known)
    {
        return Ok(dir);
    }
    {
        let used = [files::normalize(home.root())].into_iter().chain(
            locations
                .quick_chats
                .iter()
                .chain(&locations.earlier_quick_chats)
                .map(|dir| files::normalize(dir)),
        );
        for dir in used {
            if path == dir {
                return Err(bad_request(format!(
                    "Verre already uses {}",
                    path.display()
                )));
            }
            if path.starts_with(&dir) {
                return Err(bad_request(format!(
                    "{} is inside {}, which Verre already uses",
                    path.display(),
                    dir.display()
                )));
            }
        }
    }
    unused(&path)?;
    Ok(dir)
}

/// Accepts a folder only while it is missing or empty. A link is refused, as files written
/// through it would land somewhere else.
fn unused(path: &Path) -> Result<()> {
    let cannot = |error: io::Error| bad_request(format!("Cannot use {}: {error}", path.display()));
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(cannot(error)),
    };
    if !metadata.is_dir() {
        return Err(bad_request(format!("{} is not a folder", path.display())));
    }
    if entries(path).map_err(cannot)? == Some(true) {
        return Err(bad_request(format!(
            "{} is not empty. Choose an empty or new folder.",
            path.display()
        )));
    }
    Ok(())
}

/// The resolved form of `path`, which may not exist yet: links in the part that exists are
/// followed, the same way the folders Verre creates are recorded.
fn resolve(path: &Path) -> PathBuf {
    let mut existing = path;
    let mut missing = Vec::new();
    while fs::symlink_metadata(existing).is_err() {
        let (Some(parent), Some(name)) = (existing.parent(), existing.file_name()) else {
            break;
        };
        missing.push(name);
        existing = parent;
    }
    let mut resolved = files::normalize(existing);
    resolved.extend(missing.into_iter().rev());
    resolved
}

pub(crate) fn status(home: &Home) -> Result<StorageStatus> {
    let locations = home.locations();
    let data = files::normalize(home.root());
    let default_scratch = home.default_dir("scratch");
    let folder = |path: &Path, custom: bool| StorageFolder {
        path: path.to_string_lossy().into_owned(),
        bytes: dir_size(path),
        custom,
    };
    let quick_chat_dirs = home.quick_chat_dirs();
    let (current, earlier) = quick_chat_dirs
        .split_first()
        .ok_or_else(|| internal("No quick chat folder"))?;
    let shown_elsewhere = [default_scratch.clone()];
    let bytes = size(&data, &shown_elsewhere);
    let part = |names: &[&str]| -> u64 {
        names
            .iter()
            .map(|name| {
                let path = data.join(name);
                match fs::symlink_metadata(&path) {
                    Ok(metadata) if metadata.is_dir() => size(&path, &shown_elsewhere),
                    Ok(metadata) if metadata.is_file() => metadata.len(),
                    _ => 0,
                }
            })
            .sum()
    };
    let mut data_parts: Vec<_> = [
        (
            StoragePartKind::Index,
            part(&[
                "index.db",
                "index.db-wal",
                "index.db-shm",
                "index.db-journal",
            ]),
        ),
        (StoragePartKind::Diagnostics, part(&["raw", "logs"])),
        (StoragePartKind::Attachments, part(&["attachments"])),
        (
            StoragePartKind::Browser,
            part(&["webview", "webview-instances"]),
        ),
    ]
    .into_iter()
    .map(|(kind, bytes)| StoragePart { kind, bytes })
    .collect();
    let named: u64 = data_parts.iter().map(|part| part.bytes).sum();
    data_parts.push(StoragePart {
        kind: StoragePartKind::Other,
        bytes: bytes.saturating_sub(named),
    });
    data_parts.retain(|part| part.bytes > 0);
    data_parts.sort_by_key(|part| std::cmp::Reverse(part.bytes));
    Ok(StorageStatus {
        data: StorageFolder {
            path: data.to_string_lossy().into_owned(),
            bytes,
            custom: data != files::normalize(&home.user_home().join(".verre")),
        },
        data_parts,
        quick_chats: folder(current, locations.quick_chats.is_some()),
        earlier_quick_chats: earlier
            .iter()
            .map(|dir| folder(dir, *dir != default_scratch))
            .collect(),
    })
}

/// Total size of the files under `dir`. Links, including Windows junctions, are not followed.
pub(crate) fn dir_size(dir: &Path) -> u64 {
    size(dir, &[])
}

fn size(dir: &Path, skip: &[PathBuf]) -> u64 {
    let mut total = 0;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(current) = stack.pop() {
        for entry in fs::read_dir(&current).into_iter().flatten().flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                let path = entry.path();
                if !skip.contains(&path) {
                    stack.push(path);
                }
            } else if kind.is_file() {
                total += entry.metadata().map_or(0, |metadata| metadata.len());
            }
        }
    }
    total
}

/// Whether the folder holds anything; `None` when it does not exist.
fn entries(dir: &Path) -> io::Result<Option<bool>> {
    match fs::read_dir(dir) {
        Ok(mut entries) => Ok(Some(entries.next().is_some())),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open_home(parent: &Path) -> Home {
        Home::open(parent.join(".verre"), parent.into()).unwrap()
    }

    fn text(path: &Path) -> String {
        path.to_string_lossy().into_owned()
    }

    #[test]
    fn a_new_folder_must_be_empty_and_apart_from_verre_folders() {
        let parent = tempfile::tempdir().unwrap();
        let home = open_home(parent.path());
        let data = files::normalize(home.root());
        let pick = |path: &Path| chosen(&home, Some(&text(path)));

        assert_eq!(chosen(&home, None).unwrap(), None);
        assert_eq!(pick(&data.join("scratch")).unwrap(), None);
        assert!(chosen(&home, Some("relative/chats")).is_err());

        let missing = parent.path().join("new").join("chats");
        assert_eq!(
            pick(&missing).unwrap(),
            Some(files::normalize(parent.path()).join("new").join("chats"))
        );
        let empty = parent.path().join("empty");
        fs::create_dir(&empty).unwrap();
        assert_eq!(pick(&empty).unwrap(), Some(files::normalize(&empty)));

        let full = parent.path().join("full");
        fs::create_dir(&full).unwrap();
        fs::write(full.join("notes.txt"), "mine").unwrap();
        assert!(pick(&full).is_err());
        assert!(pick(&full.join("notes.txt")).is_err());
        assert!(pick(&data.join("models")).is_err());
        assert!(pick(parent.path()).is_err());

        let drive = parent.path().ancestors().last().unwrap();
        assert!(pick(drive).is_err());
    }

    #[test]
    fn quick_chats_move_on_while_earlier_folders_stay_known() {
        let parent = tempfile::tempdir().unwrap();
        let home = open_home(parent.path());
        let default = home.default_dir("scratch");
        let before = home.create_scratch_dir("Before").unwrap();
        assert_eq!(before.parent(), Some(default.as_path()));

        let first = parent.path().join("Quick chats");
        let first_dir = pick(&home, &first);
        home.set_quick_chat_dir(first_dir.clone()).unwrap();
        let in_first = home.create_scratch_dir("First").unwrap();
        assert_eq!(in_first.parent(), first_dir.as_deref());
        assert_eq!(
            home.quick_chat_dirs(),
            [first_dir.clone().unwrap(), default.clone()]
        );

        let unused = parent.path().join("unused");
        home.set_quick_chat_dir(pick(&home, &unused)).unwrap();
        let second = parent.path().join("second");
        let second_dir = pick(&home, &second);
        home.set_quick_chat_dir(second_dir.clone()).unwrap();
        assert_eq!(
            home.quick_chat_dirs(),
            [
                second_dir.unwrap(),
                first_dir.clone().unwrap(),
                default.clone()
            ],
            "a chosen folder that never held a chat is forgotten"
        );

        assert!(fs::read_dir(&first).unwrap().next().is_some());
        let back = pick(&home, &first);
        assert_eq!(back, first_dir);
        home.set_quick_chat_dir(back).unwrap();
        assert_eq!(
            home.quick_chat_dirs(),
            [first_dir.clone().unwrap(), default.clone()]
        );

        home.set_quick_chat_dir(None).unwrap();
        assert_eq!(home.scratch_root().unwrap(), default);
        assert_eq!(
            home.quick_chat_dirs(),
            [default.clone(), first_dir.clone().unwrap()]
        );
        assert!(in_first.is_dir() && before.is_dir());

        drop(home);
        let reopened = open_home(parent.path());
        assert_eq!(reopened.quick_chat_dirs(), [default, first_dir.unwrap()]);
    }

    fn pick(home: &Home, path: &Path) -> Option<PathBuf> {
        chosen(home, Some(&text(path))).unwrap()
    }

    #[test]
    fn status_counts_each_folder_once() {
        let parent = tempfile::tempdir().unwrap();
        let home = open_home(parent.path());
        let chat = home.create_scratch_dir("Sizes").unwrap();
        fs::write(chat.join("out.bin"), vec![0; 3000]).unwrap();
        fs::write(home.root().join("notes.bin"), vec![0; 700]).unwrap();

        let status = status(&home).unwrap();
        assert_eq!(status.quick_chats.bytes, 3000);
        assert!(!status.quick_chats.custom);
        assert!(status.earlier_quick_chats.is_empty());
        assert!(
            (700..3000).contains(&status.data.bytes),
            "{}",
            status.data.bytes
        );
        assert!(!status.data.custom);

        let chats = parent.path().join("chats");
        home.set_quick_chat_dir(pick(&home, &chats)).unwrap();
        let status = super::status(&home).unwrap();
        assert_eq!(status.quick_chats.path, text(&files::normalize(&chats)));
        assert!(status.quick_chats.custom);
        assert_eq!(status.quick_chats.bytes, 0);
        assert_eq!(status.earlier_quick_chats.len(), 1);
        assert_eq!(status.earlier_quick_chats[0].bytes, 3000);
        assert!(!status.earlier_quick_chats[0].custom);
        assert!(
            (700..3000).contains(&status.data.bytes),
            "{}",
            status.data.bytes
        );
    }
}
