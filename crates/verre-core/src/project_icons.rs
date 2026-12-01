//! Project icons are read as inert image data. All project-file reads use the
//! existing canonical workspace path checks, even for local clients.
use crate::{bad_request, workspace};
use base64::{engine::general_purpose::STANDARD, Engine};
use ignore::WalkBuilder;
use std::path::Path;
use verre_agent_api::Result;
use verre_proto::rpc::FilePreviewContent;

const MAX_IMAGE: u64 = 512 * 1024;
const UPLOAD_PREFIX: &str = "data:image/png;base64,";
const CANDIDATES: &[&str] = &[
    "favicon.svg",
    "favicon.ico",
    "favicon.png",
    "public/favicon.svg",
    "public/favicon.ico",
    "public/favicon.png",
    "app/favicon.ico",
    "app/icon.png",
    "src/favicon.svg",
    "src/app/favicon.ico",
    "src/app/icon.png",
    "icon.svg",
    "icon.png",
    "app-icon.png",
    "assets/icon.png",
    "assets/logo.svg",
    "assets/logo.png",
    "logo.svg",
    "logo.png",
    "src-tauri/icons/icon.png",
    "src-tauri/icons/128x128.png",
    "frontend/public/favicon.svg",
    "frontend/public/favicon.ico",
    "frontend/public/favicon.png",
    "frontend/src/assets/logo.svg",
    "web/public/favicon.svg",
    "web/public/favicon.ico",
    "web/favicon.png",
    "app/src/main/res/mipmap-xxxhdpi/ic_launcher.png",
];

fn image_file(path: &str) -> bool {
    Path::new(path)
        .extension()
        .and_then(|v| v.to_str())
        .is_some_and(|v| {
            matches!(
                v.to_ascii_lowercase().as_str(),
                "png" | "jpg" | "jpeg" | "webp" | "gif" | "svg" | "ico"
            )
        })
}

pub(crate) fn read(root: &Path, path: &str) -> Result<String> {
    if !image_file(path) {
        return Err(bad_request("Expected an image file"));
    }
    let result = workspace::read_file(Some(root), path, true)?;
    if result.size_bytes > MAX_IMAGE {
        return Err(bad_request("Project icon exceeds 512 KB"));
    }
    match result.content {
        FilePreviewContent::Image { mime_type, base64 } => {
            Ok(format!("data:{mime_type};base64,{base64}"))
        }
        FilePreviewContent::Text {
            text,
            truncated: false,
            ..
        } if path.to_ascii_lowercase().ends_with(".svg") && text.contains("<svg") => Ok(format!(
            "data:image/svg+xml;base64,{}",
            STANDARD.encode(text.as_bytes())
        )),
        _ => Err(bad_request("Image is not supported or is too large")),
    }
}

pub(crate) fn validate(root: &Path, setting: &str) -> Result<()> {
    if setting.is_empty() {
        return Ok(());
    }
    if let Some(encoded) = setting.strip_prefix(UPLOAD_PREFIX) {
        if encoded.len() > 128 * 1024 {
            return Err(bad_request("Uploaded icon exceeds limit"));
        }
        let bytes = STANDARD
            .decode(encoded)
            .map_err(|_| bad_request("Invalid PNG icon"))?;
        if bytes.len() < 24
            || !bytes.starts_with(b"\x89PNG\r\n\x1a\n")
            || bytes.get(12..16) != Some(b"IHDR")
        {
            return Err(bad_request("Invalid PNG icon"));
        }
        let w = u32::from_be_bytes(bytes[16..20].try_into().unwrap());
        let h = u32::from_be_bytes(bytes[20..24].try_into().unwrap());
        if w == 0 || h == 0 || w > 128 || h > 128 {
            return Err(bad_request("Invalid icon dimensions"));
        }
        return Ok(());
    }
    read(root, setting).map(|_| ())
}

fn walk(root: &Path) -> impl Iterator<Item = String> + '_ {
    WalkBuilder::new(root)
        .require_git(false)
        .max_depth(Some(9))
        .filter_entry(|entry| {
            !entry.file_type().is_some_and(|ty| ty.is_dir())
                || !matches!(
                    entry
                        .file_name()
                        .to_str()
                        .unwrap_or("")
                        .to_ascii_lowercase()
                        .as_str(),
                    "node_modules"
                        | "target"
                        | "dist"
                        | "build"
                        | "vendor"
                        | ".git"
                        | ".venv"
                        | "coverage"
                )
        })
        .build()
        .take(25_000)
        .filter_map(std::result::Result::ok)
        .filter(|entry| entry.file_type().is_some_and(|ty| ty.is_file()))
        .filter_map(move |entry| {
            let rel = entry
                .path()
                .strip_prefix(root)
                .ok()?
                .to_string_lossy()
                .replace('\\', "/");
            image_file(&rel).then_some(rel)
        })
}

fn rank(path: &str) -> usize {
    let name = path.rsplit('/').next().unwrap_or(path).to_ascii_lowercase();
    if name.starts_with("favicon.") {
        0
    } else if matches!(
        name.as_str(),
        "icon.svg" | "icon.png" | "icon.ico" | "app-icon.png" | "ic_launcher.png"
    ) {
        1
    } else if matches!(name.as_str(), "logo.svg" | "logo.png") {
        2
    } else {
        3
    }
}

pub(crate) fn images(root: &Path, query: &str) -> Vec<String> {
    let query = query.to_lowercase();
    let terms = query.split_whitespace().collect::<Vec<_>>();
    let mut paths = walk(root)
        .filter(|p| {
            let lower = p.to_lowercase();
            terms.iter().all(|term| lower.contains(term))
        })
        .collect::<Vec<_>>();
    paths.sort_by_key(|p| (rank(p), p.len(), p.to_lowercase()));
    paths.truncate(100);
    paths
}

pub(crate) fn resolve(root: &Path, setting: Option<&str>) -> Option<String> {
    if let Some(setting) = setting.filter(|v| !v.is_empty()) {
        if setting.starts_with(UPLOAD_PREFIX) && validate(root, setting).is_ok() {
            return Some(setting.into());
        }
        if let Ok(data) = read(root, setting) {
            return Some(data);
        }
    }
    for path in CANDIDATES {
        if let Ok(data) = read(root, path) {
            return Some(data);
        }
    }
    let mut paths = walk(root).filter(|p| rank(p) < 3).collect::<Vec<_>>();
    paths.sort_by_key(|p| (rank(p), p.len(), p.to_lowercase()));
    paths.into_iter().take(25).find_map(|p| read(root, &p).ok())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn discovers_and_searches_nested_icons() {
        let tmp = tempfile::tempdir().unwrap();
        let root = crate::files::directory(tmp.path()).unwrap();
        std::fs::create_dir_all(root.join("frontend/assets")).unwrap();
        std::fs::write(
            root.join("frontend/assets/logo.svg"),
            "<svg xmlns=\"http://www.w3.org/2000/svg\"/>",
        )
        .unwrap();
        std::fs::write(root.join("frontend/assets/cover.jpg"), "not an image").unwrap();
        assert!(resolve(&root, None)
            .unwrap()
            .starts_with("data:image/svg+xml;base64,"));
        assert_eq!(images(&root, "logo"), vec!["frontend/assets/logo.svg"]);
        assert!(read(&root, "../logo.svg").is_err());
        assert!(validate(&root, "data:text/html;base64,AAAA").is_err());
    }
}
