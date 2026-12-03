use std::sync::Mutex;

use tauri::{PhysicalPosition, PhysicalSize, State, WebviewWindow};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum WindowExpansion {
    Expanded {
        original: u32,
        expanded: u32,
    },
    Restoring {
        original: u32,
        previous_expanded: u32,
    },
}

#[derive(Default)]
pub(crate) struct Expansion(Mutex<Option<WindowExpansion>>);

impl Expansion {
    pub(crate) fn normal_width(&self, width: u32) -> Option<u32> {
        // The window can emit a resize synchronously while the drawer command holds this lock.
        let saved = self.0.try_lock().ok()?;
        Some(match *saved {
            Some(WindowExpansion::Expanded { original, expanded })
                if width.abs_diff(expanded) <= 1 =>
            {
                original
            }
            Some(WindowExpansion::Restoring {
                original,
                previous_expanded,
            }) if width.abs_diff(previous_expanded) <= 1 => original,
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

fn should_restore_width(current: u32, original: u32, expanded: u32) -> bool {
    current.abs_diff(expanded) <= 1 || current.abs_diff(original) <= 1
}

fn resolve_expand_base(current: u32, saved: Option<WindowExpansion>) -> u32 {
    match saved {
        Some(WindowExpansion::Restoring {
            original,
            previous_expanded,
        }) if current.abs_diff(previous_expanded) <= 1 => original,
        _ => current,
    }
}

fn apply_width(
    window: &WebviewWindow,
    saved: &mut Option<WindowExpansion>,
    extra: u32,
) -> tauri::Result<Option<u32>> {
    if extra == 0 {
        if !matches!(*saved, Some(WindowExpansion::Expanded { .. })) {
            return Ok(None);
        }
    } else if let Some(WindowExpansion::Expanded { expanded, .. }) = *saved {
        return Ok(Some(expanded));
    }
    if window.is_maximized()? || window.is_fullscreen()? || window.is_minimized()? {
        *saved = None;
        return Ok(None);
    }
    let inner = window.inner_size()?;
    if let Some(WindowExpansion::Expanded { original, expanded }) = *saved {
        if should_restore_width(inner.width, original, expanded) {
            *saved = Some(WindowExpansion::Restoring {
                original,
                previous_expanded: expanded,
            });
            if let Err(error) = window.set_size(PhysicalSize::new(original, inner.height)) {
                *saved = Some(WindowExpansion::Expanded { original, expanded });
                return Err(error);
            }
            return Ok(Some(original));
        }
        *saved = None;
        return Ok(None);
    }
    let base_width = resolve_expand_base(inner.width, *saved);
    if base_width != inner.width {
        let expanded = base_width.saturating_add(extra);
        if expanded == base_width {
            *saved = None;
            return Ok(None);
        }
        let previous = *saved;
        *saved = Some(WindowExpansion::Expanded {
            original: base_width,
            expanded,
        });
        if let Err(error) = window.set_size(PhysicalSize::new(expanded, inner.height)) {
            *saved = previous;
            return Err(error);
        }
        return Ok(Some(expanded));
    }
    *saved = None;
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
        if expanded == inner.width {
            return Ok(None);
        }
        *saved = Some(WindowExpansion::Expanded {
            original: inner.width,
            expanded,
        });
        if let Err(error) = window.set_size(PhysicalSize::new(expanded, inner.height)) {
            *saved = None;
            return Err(error);
        }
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

    #[test]
    fn restores_width_across_rounding_and_pending_async_resize_but_not_manual_resize() {
        assert!(should_restore_width(1760, 1280, 1760));
        assert!(should_restore_width(1759, 1280, 1760));
        assert!(should_restore_width(1761, 1280, 1760));
        assert!(should_restore_width(1280, 1280, 1760));
        assert!(should_restore_width(1281, 1280, 1760));
        assert!(!should_restore_width(1600, 1280, 1760));
        assert!(!should_restore_width(1900, 1280, 1760));

        let expansion = Expansion(Mutex::new(Some(WindowExpansion::Expanded {
            original: 1280,
            expanded: 1760,
        })));
        assert_eq!(expansion.normal_width(1760), Some(1280));
        assert_eq!(expansion.normal_width(1759), Some(1280));
        assert_eq!(expansion.normal_width(1600), Some(1600));

        let restoring = WindowExpansion::Restoring {
            original: 1280,
            previous_expanded: 1760,
        };
        assert_eq!(resolve_expand_base(1760, Some(restoring)), 1280);
        assert_eq!(resolve_expand_base(1759, Some(restoring)), 1280);
        assert_eq!(resolve_expand_base(1280, Some(restoring)), 1280);
        assert_eq!(resolve_expand_base(1500, Some(restoring)), 1500);
        let restoring_state = Expansion(Mutex::new(Some(restoring)));
        assert_eq!(restoring_state.normal_width(1760), Some(1280));
    }
}
