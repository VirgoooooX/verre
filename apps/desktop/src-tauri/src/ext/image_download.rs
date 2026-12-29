use std::{
    io::Write,
    path::Path,
    sync::{Arc, OnceLock},
};

use tauri::{Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

use crate::{files::download_filter, require_local_window};

static IMAGE_SAVES: OnceLock<Arc<tokio::sync::Semaphore>> = OnceLock::new();

fn raster_extension(name: &str) -> Option<&str> {
    Path::new(name)
        .extension()
        .and_then(|ext| ext.to_str())
        .filter(|ext| {
            ["png", "jpg", "jpeg", "gif", "webp", "bmp"]
                .iter()
                .any(|candidate| ext.eq_ignore_ascii_case(candidate))
        })
}

fn persist_original(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let directory = path.parent().ok_or("Missing save directory")?;
    let mut file = tempfile::NamedTempFile::new_in(directory).map_err(|error| error.to_string())?;
    file.write_all(bytes).map_err(|error| error.to_string())?;
    file.as_file()
        .sync_all()
        .map_err(|error| error.to_string())?;
    file.persist(path).map_err(|error| error.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn save_original_image(
    window: WebviewWindow,
    thread_id: String,
    path: String,
    filename: String,
    expected_sha256: Option<String>,
) -> Result<bool, String> {
    require_local_window(&window)?;
    let (label, extensions) = download_filter(&filename)?;
    let source_ext = raster_extension(&path).ok_or("Unsupported original image")?;
    let filename_ext = raster_extension(&filename).ok_or("Unsupported image file name")?;
    if !(filename_ext.eq_ignore_ascii_case(source_ext)
        || (matches!(filename_ext.to_ascii_lowercase().as_str(), "jpg" | "jpeg")
            && matches!(source_ext.to_ascii_lowercase().as_str(), "jpg" | "jpeg")))
    {
        return Err("Original image extension does not match".into());
    }
    let permit = Arc::new(
        IMAGE_SAVES
            .get_or_init(|| Arc::new(tokio::sync::Semaphore::new(1)))
            .clone()
            .try_acquire_owned()
            .map_err(|_| "An original image is already being saved")?,
    );
    let core = window
        .try_state::<std::sync::Weak<verre_core::Core>>()
        .and_then(|state| state.upgrade())
        .ok_or("Core unavailable")?;
    let dialog = window
        .dialog()
        .file()
        .set_parent(&window)
        .set_file_name(&filename)
        .add_filter(label, extensions);
    let Some(destination) =
        tauri::async_runtime::spawn_blocking(move || dialog.blocking_save_file())
            .await
            .map_err(|e| e.to_string())?
    else {
        return Ok(false);
    };
    let destination = destination.into_path().map_err(|e| e.to_string())?;
    // Resolve and validate after the dialog so a cancellation never loads the original.
    require_local_window(&window)?;
    let bytes = core
        .read_original_image_for_save(thread_id, path, expected_sha256, permit.clone())
        .await
        .map_err(|error| error.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        persist_original(&destination, &bytes)
    })
    .await
    .map_err(|error| error.to_string())??;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atomic_original_save_preserves_bytes_and_existing_destination() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("image.png");
        std::fs::write(&path, b"previous").unwrap();
        let bytes = vec![137u8; 34 * 1024 * 1024];
        persist_original(&path, &bytes).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 1);
    }

    #[test]
    fn only_known_raster_extensions_are_accepted() {
        assert_eq!(raster_extension("large.PNG"), Some("PNG"));
        assert_eq!(raster_extension("file.webp"), Some("webp"));
        assert_eq!(raster_extension("file.svg"), None);
        assert_eq!(raster_extension("file.html"), None);
    }
}
