//! Launch options Settings shows on Windows: the portable `Data` folder and "Disable GPU".
//! See `crate::portable`; both are read once at startup, so changes apply on the next start.

use crate::errors::{AppError, ErrorResponse};
use crate::portable::{self, LaunchInfo};

/// What this launch is doing and what the next one will do.
#[tauri::command]
#[must_use]
pub fn get_launch_info() -> LaunchInfo {
    portable::info()
}

/// Stores whether the GPU is switched off for the next start.
#[tauri::command]
pub fn set_disable_gpu(disable: bool) -> Result<(), ErrorResponse> {
    portable::set_gpu_disabled(disable)
        .map_err(|error| AppError::Internal(format!("Could not save the GPU option: {error}")))?;
    tracing::info!(disable, "disable_gpu_saved");
    Ok(())
}
