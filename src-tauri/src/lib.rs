pub mod editor_log;
pub mod scan;
mod watch;

use std::path::PathBuf;
use tauri::{AppHandle, State};

#[tauri::command]
async fn scan_build(path: String) -> Result<scan::BuildScan, String> {
    tauri::async_runtime::spawn_blocking(move || scan::scan(&PathBuf::from(path)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn read_editor_log(path: Option<String>) -> Result<Option<editor_log::LogRead>, String> {
    tauri::async_runtime::spawn_blocking(move || editor_log::read(path.map(PathBuf::from).as_deref()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn watch_build(app: AppHandle, state: State<'_, watch::WatchState>, path: String) -> Result<(), String> {
    watch::start(app, &state, &PathBuf::from(path))
}

#[tauri::command]
fn stop_watching(state: State<'_, watch::WatchState>) {
    watch::stop(&state);
}

/// `shrinkray <folder>` opens that build at start.
#[tauri::command]
fn initial_path() -> Option<String> {
    std::env::args().skip(1).find(|a| !a.starts_with('-'))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(watch::WatchState::default())
        .invoke_handler(tauri::generate_handler![
            scan_build,
            read_editor_log,
            watch_build,
            stop_watching,
            initial_path
        ])
        .run(tauri::generate_context!())
        .expect("error while running Shrinkray");
}
