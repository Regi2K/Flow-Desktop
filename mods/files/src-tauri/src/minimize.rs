//! Tells WebView2 when the main window is minimized (Windows).
//!
//! A minimized window is still "visible" to the web view unless the host says otherwise, so the page
//! keeps rendering and a playing video keeps being decoded and presented for a window nobody can see.
//! Microsoft's guidance is to set the controller's `IsVisible` to false when the app is minimized: the
//! page becomes `hidden`, rendering and compositing stop, and Chromium's own background handling
//! (pausing the video track of a video that has audio, throttling timers) takes over. Audio keeps
//! playing. Restoring the window makes the page visible again.

use tauri::AppHandle;

/// Follows the main window's minimized state. Does nothing off Windows.
pub fn install(app: &AppHandle) {
    #[cfg(windows)]
    {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicBool, Ordering};
        use tauri::{Manager, WindowEvent};

        let Some(window) = app.get_webview_window("main") else {
            return;
        };
        let minimized_before = Arc::new(AtomicBool::new(false));
        let target = window.clone();
        window.on_window_event(move |event| {
            if !matches!(event, WindowEvent::Resized(_) | WindowEvent::Focused(_)) {
                return;
            }
            let minimized = target.is_minimized().unwrap_or(false);
            if minimized_before.swap(minimized, Ordering::Relaxed) != minimized {
                set_page_visible(&target, !minimized);
            }
        });
    }
    #[cfg(not(windows))]
    let _ = app;
}

#[cfg(windows)]
fn set_page_visible(window: &tauri::WebviewWindow, visible: bool) {
    let result = window.with_webview(move |webview| {
        // SAFETY: the controller is the live COM object of this window's web view, and this closure
        // runs on the main thread that owns it.
        if let Err(error) = unsafe { webview.controller().SetIsVisible(visible.into()) } {
            tracing::warn!(%error, visible, "webview_visibility_failed");
        }
    });
    match result {
        Ok(()) => tracing::info!(visible, "webview_visibility"),
        Err(error) => tracing::warn!(%error, visible, "webview_visibility_failed"),
    }
}
