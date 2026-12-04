//! Portable mode and the "disable GPU" launch option (Windows).
//!
//! **Portable data.** On Windows, Flow keeps everything it writes in a `Data` folder next to the
//! executable instead of `%APPDATA%` / `%LOCALAPPDATA%`: the databases, logs, lyrics and font
//! caches, the player-script cache, and the WebView2 user-data folder, which holds the HTTP cache,
//! code cache and GPU cache and is by far the heaviest writer. Put the app on a drive other than
//! the system SSD and none of it touches that SSD.
//!
//! ```text
//! <exe folder>/Data/AppData   databases, logs, lyrics, fonts, profiles
//!                  /Config    theme file
//!                  /Cache     local-media cover cache
//!                  /EBWebView WebView2 user data (HTTP cache, code cache, storage)
//!                  /Temp      the YouTube player script
//!                  /launch.json  launch options (see below)
//! ```
//!
//! Portable mode switches itself off when the executable's folder cannot be written to (an
//! installer build under Program Files), so a normal install keeps working exactly as before.
//! `FLOW_PORTABLE=0` turns it off by hand, and `FLOW_DATA_DIR=<folder>` puts `Data` elsewhere.
//!
//! **Disable GPU.** The same four Chromium switches YtWrap uses. They have to be in place before
//! WebView2 starts, and the database is not open yet at that point, so the choice lives in
//! `launch.json` (written by Settings) and can also be forced with `--disable-gpu` on the command
//! line or `FLOW_DISABLE_GPU=1`.
//!
//! Both are applied through WebView2's environment overrides (`WEBVIEW2_USER_DATA_FOLDER` and
//! `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`), which every window of the process shares. That keeps
//! the main window, the pop-out player and the hidden poToken window on identical arguments, which
//! WebView2 requires of windows that share a data folder.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const DATA_DIR: &str = "Data";
const LAUNCH_FILE: &str = "launch.json";

/// The Chromium switches that take the GPU out of the picture: no GPU process rendering, no GPU
/// compositing, and software video decode and encode.
pub const GPU_OFF_ARGS: &str = "--disable-gpu --disable-gpu-compositing \
--disable-accelerated-video-decode --disable-accelerated-video-encode";

#[derive(Debug, Clone, Copy, Default, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
struct LaunchFile {
    disable_gpu: bool,
}

#[derive(Debug)]
struct State {
    /// `<exe folder>/Data`, when portable mode is on.
    root: Option<PathBuf>,
    /// Where `launch.json` lives: the portable root, or the standard app data folder.
    launch_file: Option<PathBuf>,
    /// The GPU is off for this run (launch.json, `--disable-gpu` or `FLOW_DISABLE_GPU`).
    gpu_off: bool,
    /// Something other than launch.json asked for it, so the Settings switch cannot undo it.
    gpu_forced: bool,
}

static STATE: OnceLock<State> = OnceLock::new();

/// Everything Settings shows about this launch.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchInfo {
    /// This platform has these options (Windows).
    pub supported: bool,
    /// Portable mode is on for this run.
    pub portable: bool,
    /// The folder Flow's files are in.
    pub data_dir: Option<String>,
    /// The GPU is off for this run.
    pub gpu_off_now: bool,
    /// What `launch.json` says, i.e. what the next start will do unless forced.
    pub gpu_off_saved: bool,
    /// The command line or environment forces the GPU off, whatever Settings says.
    pub gpu_forced: bool,
}

/// Reads the launch options and sets WebView2's environment overrides. Must run first in `run()`,
/// before any window exists and while the process is still single-threaded. Safe to call twice.
pub fn init(identifier: &str) {
    STATE.get_or_init(|| {
        let root = detect_root();
        let launch_file = root
            .as_ref()
            .map(|root| root.join(LAUNCH_FILE))
            .or_else(|| standard_app_data(identifier).map(|dir| dir.join(LAUNCH_FILE)));

        let saved = launch_file
            .as_deref()
            .map(read_launch_file)
            .unwrap_or_default();
        let forced = forced_gpu_off();
        let gpu_off = cfg!(windows) && (saved.disable_gpu || forced);

        #[cfg(windows)]
        apply_webview2_env(root.as_deref(), gpu_off);

        State {
            root,
            launch_file,
            gpu_off,
            gpu_forced: cfg!(windows) && forced,
        }
    });
}

/// `<exe folder>/Data` when portable mode is on.
#[must_use]
pub fn root() -> Option<&'static Path> {
    STATE.get().and_then(|state| state.root.as_deref())
}

/// The GPU is switched off for this run.
#[must_use]
pub fn gpu_disabled() -> bool {
    STATE.get().is_some_and(|state| state.gpu_off)
}

/// Tauri's `app_data_dir()` rule, available before the app is built, with portable mode applied.
#[must_use]
pub fn app_data_dir(identifier: &str) -> Option<PathBuf> {
    match root() {
        Some(root) => Some(root.join("AppData")),
        None => standard_app_data(identifier),
    }
}

/// `app.path().app_data_dir()`, with portable mode applied.
pub fn app_data_dir_of<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<PathBuf> {
    use tauri::Manager;
    match root() {
        Some(root) => Ok(root.join("AppData")),
        None => app.path().app_data_dir(),
    }
}

/// `app.path().app_config_dir()`, with portable mode applied.
pub fn config_dir_of<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<PathBuf> {
    use tauri::Manager;
    match root() {
        Some(root) => Ok(root.join("Config")),
        None => app.path().app_config_dir(),
    }
}

/// `app.path().app_cache_dir()`, with portable mode applied.
pub fn cache_dir_of<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<PathBuf> {
    use tauri::Manager;
    match root() {
        Some(root) => Ok(root.join("Cache")),
        None => app.path().app_cache_dir(),
    }
}

/// The WebView2 user-data folder in portable mode (its `Default` profile holds the HTTP cache).
#[must_use]
pub fn webview_dir() -> Option<PathBuf> {
    root().map(|root| root.join("EBWebView"))
}

/// A scratch folder: `Data/Temp` in portable mode, the system temp folder otherwise.
#[must_use]
pub fn temp_dir() -> PathBuf {
    match root() {
        Some(root) => {
            let dir = root.join("Temp");
            let _ = std::fs::create_dir_all(&dir);
            dir
        }
        None => std::env::temp_dir(),
    }
}

/// What Settings shows.
#[must_use]
pub fn info() -> LaunchInfo {
    let saved = STATE
        .get()
        .and_then(|state| state.launch_file.as_deref())
        .map(read_launch_file)
        .unwrap_or_default();
    LaunchInfo {
        supported: cfg!(windows),
        portable: root().is_some(),
        data_dir: root().map(|root| root.display().to_string()),
        gpu_off_now: gpu_disabled(),
        gpu_off_saved: saved.disable_gpu,
        gpu_forced: STATE.get().is_some_and(|state| state.gpu_forced),
    }
}

/// Stores the GPU choice for the next start.
pub fn set_gpu_disabled(disabled: bool) -> std::io::Result<()> {
    let Some(path) = STATE.get().and_then(|state| state.launch_file.clone()) else {
        return Err(std::io::Error::other("no folder for the launch options"));
    };
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut file = read_launch_file(&path);
    file.disable_gpu = disabled;
    let json = serde_json::to_vec_pretty(&file).map_err(std::io::Error::other)?;
    std::fs::write(path, json)
}

fn read_launch_file(path: &Path) -> LaunchFile {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn standard_app_data(identifier: &str) -> Option<PathBuf> {
    dirs::data_dir().map(|dir| dir.join(identifier))
}

/// `--disable-gpu` / `-disable-gpu` / `/disable-gpu` on the command line, or `FLOW_DISABLE_GPU=1`.
fn forced_gpu_off() -> bool {
    let from_args = std::env::args().skip(1).any(|arg| {
        arg.trim_start_matches(['-', '/'])
            .eq_ignore_ascii_case("disable-gpu")
    });
    let from_env = std::env::var("FLOW_DISABLE_GPU")
        .is_ok_and(|value| matches!(value.trim(), "1" | "true" | "TRUE" | "yes"));
    from_args || from_env
}

/// `<exe folder>/Data`, created and proven writable; `None` off Windows, when switched off, or
/// when the folder cannot be written to.
fn detect_root() -> Option<PathBuf> {
    if !cfg!(windows) {
        return None;
    }
    if std::env::var("FLOW_PORTABLE").is_ok_and(|value| value.trim() == "0") {
        return None;
    }
    let base = match std::env::var_os("FLOW_DATA_DIR") {
        Some(dir) if !dir.is_empty() => PathBuf::from(dir),
        _ => std::env::current_exe().ok()?.parent()?.join(DATA_DIR),
    };
    writable_dir(&base).then_some(base)
}

fn writable_dir(dir: &Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(".write-test");
    let ok = std::fs::write(&probe, b"").is_ok();
    let _ = std::fs::remove_file(probe);
    ok
}

#[cfg(windows)]
fn apply_webview2_env(root: Option<&Path>, gpu_off: bool) {
    // SAFETY: called from `init`, at the top of `run()`, before Tauri starts any thread of its own.
    // Nothing else is reading the environment at that point.
    if let Some(root) = root {
        let profile = root.join("EBWebView");
        let _ = std::fs::create_dir_all(&profile);
        unsafe { std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &profile) };
    }
    if gpu_off {
        // Microsoft documents this variable as appended to the arguments a window asks for; older
        // text says it replaces them. The full set (the shared arguments plus the GPU switches)
        // is correct under both readings.
        let mut args = crate::webview2::BROWSER_ARGS.to_string();
        args.push(' ');
        args.push_str(GPU_OFF_ARGS);
        if let Ok(existing) = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS")
            && !existing.trim().is_empty()
        {
            args.push(' ');
            args.push_str(existing.trim());
        }
        unsafe { std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", args) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("flow-portable-{name}-{}", uuid::Uuid::new_v4()))
    }

    #[test]
    fn launch_file_round_trips_and_ignores_garbage() {
        let dir = temp("launch");
        let path = dir.join(LAUNCH_FILE);
        assert!(!read_launch_file(&path).disable_gpu);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&path, b"not json").unwrap();
        assert!(!read_launch_file(&path).disable_gpu);
        std::fs::write(&path, br#"{"disableGpu":true,"somethingElse":1}"#).unwrap();
        assert!(read_launch_file(&path).disable_gpu);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_folder_that_can_be_written_is_accepted() {
        let dir = temp("writable");
        assert!(writable_dir(&dir));
        assert!(!dir.join(".write-test").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_gpu_switches_are_the_ones_ytwrap_uses() {
        for flag in [
            "--disable-gpu",
            "--disable-gpu-compositing",
            "--disable-accelerated-video-decode",
            "--disable-accelerated-video-encode",
        ] {
            assert!(GPU_OFF_ARGS.split_whitespace().any(|arg| arg == flag), "{flag}");
        }
    }
}
