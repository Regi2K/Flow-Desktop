//! Commands for the mirror (see `crate::mirror`): Settings drives start/stop/configure, and the
//! window's streamer reports back through `mirror_rtc`, `mirror_state` and `mirror_restream`.

use tauri::State;

use crate::errors::{AppError, ErrorResponse};
use crate::mirror::{ConfigPatch, MirrorHost, Status};

#[tauri::command]
#[must_use]
pub fn mirror_status(host: State<'_, MirrorHost>) -> Status {
    host.status()
}

#[tauri::command]
pub async fn mirror_start(host: State<'_, MirrorHost>) -> Result<Status, ErrorResponse> {
    let host = host.inner().clone();
    host.start()
        .await
        .map_err(|message| AppError::Validation(message).into())
}

#[tauri::command]
#[must_use]
pub fn mirror_stop(host: State<'_, MirrorHost>) -> Status {
    host.stop();
    host.status()
}

#[tauri::command]
pub async fn mirror_configure(
    host: State<'_, MirrorHost>,
    patch: ConfigPatch,
) -> Result<Status, ErrorResponse> {
    let host = host.inner().clone();
    host.configure(patch)
        .await
        .map_err(|message| AppError::Validation(message).into())
}

/// A WebRTC message (offer, candidate, error) from the window for one viewer.
#[tauri::command]
pub fn mirror_rtc(host: State<'_, MirrorHost>, id: String, payload: String) {
    host.from_page(&id, payload);
}

/// The playing media's position, for the viewers' seek bar.
#[tauri::command]
pub fn mirror_state(host: State<'_, MirrorHost>, state: serde_json::Value) {
    host.set_state(&state);
}

/// The window asks one viewer to renegotiate its stream.
#[tauri::command]
pub fn mirror_restream(host: State<'_, MirrorHost>, id: String) {
    host.restream(&id);
}

/// The window (re)loaded: its streamer starts from nothing, so viewers must reconnect.
#[tauri::command]
pub fn mirror_page_ready(host: State<'_, MirrorHost>) {
    host.page_reloaded();
}

/// One diagnostic line from the streamer, into the log file.
#[tauri::command]
pub fn mirror_log(message: String) {
    let message: String = message.chars().take(300).collect();
    tracing::info!(target: "mirror", "{message}");
}
