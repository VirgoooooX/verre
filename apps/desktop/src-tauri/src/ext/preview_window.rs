use std::sync::Mutex;

use tauri::{PhysicalPosition, PhysicalSize, State, WebviewWindow};

#[derive(Default)]
pub(crate) struct Expansion(Mutex<Option<(u32, u32)>>);

impl Expansion {
    pub(crate) fn normal_width(&self, width: u32) -> Option<u32> {
        // The window can emit a resize synchronously while the drawer command holds this lock.
        let saved = self.0.try_lock().ok()?;
        Some(match *saved {
            Some((original, expanded)) if width == expanded => original,
            _ => width,
        })
    }
}

#[tauri::command]
pub(crate) fn set_preview_window_width(
    window: WebviewWindow,
    expansion: State<'_, Expansion>,
    extra: u32,
) -> Result<Option<u32>, String> {
    crate::require_local_window(&window)?;
    let mut saved = expansion.0.lock().map_err(|error| error.to_string())?;
    apply_width(&window, &mut saved, extra).map_err(|error| error.to_string())
}

fn apply_width(
    window: &WebviewWindow,
    saved: &mut Option<(u32, u32)>,
    extra: u32,
) -> tauri::Result<Option<u32>> {
    if extra == 0 {
        if saved.is_none() {
            return Ok(None);
        }
    } else if let Some((_, expanded)) = *saved {
        return Ok(Some(expanded));
    }
    if window.is_maximized()? || window.is_fullscreen()? || window.is_minimized()? {
        *saved = None;
        return Ok(None);
    }
    let inner = window.inner_size()?;
    if let Some((original, expanded)) = *saved {
        if inner.width == expanded {
            window.set_size(PhysicalSize::new(original, inner.height))?;
        }
        *saved = None;
        return Ok(None);
    }
    let Some(monitor) = window.current_monitor()? else {
        return Ok(None);
    };
    let work = monitor.work_area();
    if can_expand(
        window.outer_position()?,
        window.outer_size()?,
        work.position,
        work.size,
        extra,
    ) {
        let expanded = inner.width.saturating_add(extra);
        window.set_size(PhysicalSize::new(expanded, inner.height))?;
        *saved = Some((inner.width, expanded));
        return Ok(Some(expanded));
    }
    Ok(None)
}

fn can_expand(
    position: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    work_position: PhysicalPosition<i32>,
    work_size: PhysicalSize<u32>,
    extra: u32,
) -> bool {
    let left = i64::from(position.x) - i64::from(work_position.x);
    let right = i64::from(work_size.width) - left - i64::from(size.width);
    right >= i64::from(extra)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_expands_whenever_the_extra_width_fits_on_the_right() {
        let work_position = PhysicalPosition::new(-1920, 0);
        let work_size = PhysicalSize::new(1920, 1040);
        let fits = |x, y, width, height| {
            can_expand(
                PhysicalPosition::new(x, y),
                PhysicalSize::new(width, height),
                work_position,
                work_size,
                480,
            )
        };
        assert!(fits(-1680, 100, 1200, 800));
        assert!(!fits(-1679, 100, 1200, 800));
        assert!(fits(-1928, 0, 976, 1048));
        assert!(fits(-1680, 0, 1200, 1040));
        assert!(fits(-1928, 0, 976, 528));
        assert!(fits(-1928, 520, 976, 528));
    }
}
