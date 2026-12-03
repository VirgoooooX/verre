use std::sync::Mutex;

use tauri::{PhysicalPosition, PhysicalSize, State, WebviewWindow};

#[derive(Default)]
pub(super) struct Expansion(Mutex<Option<(u32, u32)>>);

#[tauri::command]
pub(super) fn set_preview_window_width(
    window: WebviewWindow,
    expansion: State<'_, Expansion>,
    extra: u32,
) -> Result<(), String> {
    super::require_local_window(&window)?;
    let mut saved = expansion.0.lock().map_err(|error| error.to_string())?;
    apply_width(&window, &mut saved, extra).map_err(|error| error.to_string())
}

fn apply_width(
    window: &WebviewWindow,
    saved: &mut Option<(u32, u32)>,
    extra: u32,
) -> tauri::Result<()> {
    let closing = extra == 0;
    if (closing && saved.is_none()) || (!closing && saved.is_some()) {
        return Ok(());
    }
    if window.is_maximized()? || window.is_fullscreen()? || window.is_minimized()? {
        *saved = None;
        return Ok(());
    }
    let inner = window.inner_size()?;
    if let Some((original, expanded)) = *saved {
        if inner.width == expanded {
            window.set_size(PhysicalSize::new(original, inner.height))?;
        }
        *saved = None;
        return Ok(());
    }
    let Some(monitor) = window.current_monitor()? else {
        return Ok(());
    };
    let work = monitor.work_area();
    if can_expand(
        window.outer_position()?,
        window.outer_size()?,
        work.position,
        work.size,
        (12.0 * monitor.scale_factor()).ceil() as i64,
        extra,
    ) {
        let expanded = inner.width.saturating_add(extra);
        window.set_size(PhysicalSize::new(expanded, inner.height))?;
        *saved = Some((inner.width, expanded));
    }
    Ok(())
}

fn can_expand(
    position: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    work_position: PhysicalPosition<i32>,
    work_size: PhysicalSize<u32>,
    frame_tolerance: i64,
    extra: u32,
) -> bool {
    let left = i64::from(position.x) - i64::from(work_position.x);
    let top = i64::from(position.y) - i64::from(work_position.y);
    let right = i64::from(work_size.width) - left - i64::from(size.width);
    let bottom = i64::from(work_size.height) - top - i64::from(size.height);
    let near_edge = |distance: i64| distance.abs() <= frame_tolerance;
    let fills_height = near_edge(top) && near_edge(bottom);
    let corner_tile = (near_edge(left) || near_edge(right))
        && (near_edge(top) || near_edge(bottom))
        && (i64::from(size.height) * 2 - i64::from(work_size.height)).abs() <= frame_tolerance * 2;
    !fills_height && !corner_tile && right >= i64::from(extra)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_expands_only_when_the_full_width_fits_in_an_untiled_window() {
        let work_position = PhysicalPosition::new(-1920, 0);
        let work_size = PhysicalSize::new(1920, 1040);
        let fits = |x, y, width, height| {
            can_expand(
                PhysicalPosition::new(x, y),
                PhysicalSize::new(width, height),
                work_position,
                work_size,
                12,
                480,
            )
        };
        assert!(fits(-1680, 100, 1200, 800));
        assert!(!fits(-1679, 100, 1200, 800));
        assert!(!fits(-1928, 0, 976, 1048));
        assert!(!fits(-1928, 0, 976, 528));
        assert!(!fits(-1928, 520, 976, 528));
    }
}
