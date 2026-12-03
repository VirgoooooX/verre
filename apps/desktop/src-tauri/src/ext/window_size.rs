use std::{fs, path::PathBuf, sync::Mutex};

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, LogicalSize, Manager, WebviewWindow, WebviewWindowBuilder, WindowEvent, Wry,
};

use super::preview_window::Expansion;

pub(crate) const DEFAULT_WIDTH: f64 = 1280.0;
pub(crate) const DEFAULT_HEIGHT: f64 = 820.0;
pub(crate) const MIN_WIDTH: f64 = 900.0;
pub(crate) const MIN_HEIGHT: f64 = 600.0;

#[derive(Clone, Copy, PartialEq, Deserialize, Serialize)]
struct WindowSize {
    width: f64,
    height: f64,
    maximized: bool,
}

impl Default for WindowSize {
    fn default() -> Self {
        Self {
            width: DEFAULT_WIDTH,
            height: DEFAULT_HEIGHT,
            maximized: false,
        }
    }
}

struct WindowSizeState {
    path: PathBuf,
    initial: WindowSize,
    current: Mutex<WindowSize>,
}

pub(crate) fn restore<'a>(
    app: &AppHandle,
    builder: WebviewWindowBuilder<'a, Wry, AppHandle>,
) -> WebviewWindowBuilder<'a, Wry, AppHandle> {
    let Some(home) = crate::verre_home(app) else {
        return builder;
    };
    let path = home.join("window-size.json");
    let mut size = fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<WindowSize>(&bytes).ok())
        .filter(|size| size.width > 0.0 && size.height > 0.0)
        .unwrap_or_default();
    if let Ok(Some(monitor)) = app.primary_monitor() {
        let work: LogicalSize<f64> = monitor.work_area().size.to_logical(monitor.scale_factor());
        size.width = size.width.min(work.width);
        size.height = size.height.min(work.height);
    }
    size.width = size.width.max(MIN_WIDTH);
    size.height = size.height.max(MIN_HEIGHT);
    app.manage(WindowSizeState {
        path,
        initial: size,
        current: Mutex::new(size),
    });
    builder
        .inner_size(size.width, size.height)
        .maximized(size.maximized)
}

pub(crate) fn track(window: &WebviewWindow) {
    let window = window.clone();
    window.clone().on_window_event(move |event| {
        let size = match event {
            WindowEvent::Resized(size)
            | WindowEvent::ScaleFactorChanged {
                new_inner_size: size,
                ..
            } => *size,
            _ => return,
        };
        let Some(state) = window.try_state::<WindowSizeState>() else {
            return;
        };
        if size.width == 0
            || size.height == 0
            || !matches!(window.is_minimized(), Ok(false))
            || !matches!(window.is_fullscreen(), Ok(false))
        {
            return;
        }
        let Ok(maximized) = window.is_maximized() else {
            return;
        };
        let mut current = state.current.lock().unwrap();
        current.maximized = maximized;
        if !maximized {
            let Some(width) = window.state::<Expansion>().normal_width(size.width) else {
                return;
            };
            if let Ok(scale) = window.scale_factor() {
                current.width = (f64::from(width) / scale).max(MIN_WIDTH);
                current.height = (f64::from(size.height) / scale).max(MIN_HEIGHT);
            }
        }
    });
}

pub(crate) fn save(app: &AppHandle) {
    let Some(state) = app.try_state::<WindowSizeState>() else {
        return;
    };
    let size = *state.current.lock().unwrap();
    if size == state.initial {
        return;
    }
    if let Err(error) = write(&state.path, size) {
        eprintln!("Could not save the desktop window size: {error}");
    }
}

fn write(path: &std::path::Path, size: WindowSize) -> anyhow::Result<()> {
    let directory = path.parent().unwrap();
    fs::create_dir_all(directory)?;
    let mut file = tempfile::NamedTempFile::new_in(directory)?;
    serde_json::to_writer(file.as_file_mut(), &size)?;
    file.as_file().sync_all()?;
    file.persist(path)?;
    Ok(())
}
