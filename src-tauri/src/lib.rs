pub mod editor_log;
pub mod scan;
pub mod unity;
mod watch;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

/// The Unity run in progress, if any: one at a time.
#[derive(Default)]
struct UnityRun(Mutex<Option<Arc<AtomicBool>>>);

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

#[tauri::command]
async fn find_projects(build_root: String, name: String, log_project: Option<String>) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        unity::find_projects(Path::new(&build_root), &name, log_project.as_deref().map(Path::new))
            .into_iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect()
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn project_info(path: String, editor: Option<String>) -> Result<unity::ProjectInfo, String> {
    tauri::async_runtime::spawn_blocking(move || unity::project_info(Path::new(&path), editor.as_deref().map(Path::new)))
        .await
        .map_err(|e| e.to_string())
}

/// Starts Unity; progress arrives as "unity-progress" events and the end as "unity-done".
#[tauri::command]
fn start_unity(app: AppHandle, run: State<'_, UnityRun>, request: unity::RunRequest) -> Result<unity::RunStarted, String> {
    let mut slot = run.0.lock().map_err(|e| e.to_string())?;
    if slot.is_some() {
        return Err("Unity is already running for Shrinkray.".into());
    }
    let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let prepared = unity::prepare(&request, &data_dir)?;
    let started = unity::RunStarted {
        log_path: prepared.log_path.to_string_lossy().to_string(),
        output_path: prepared.output.as_ref().map(|o| o.to_string_lossy().to_string()),
    };
    let cancel = Arc::new(AtomicBool::new(false));
    *slot = Some(cancel.clone());
    std::thread::spawn(move || {
        let outcome = unity::run_blocking(&prepared, &cancel, |line| {
            let _ = app.emit("unity-progress", line);
        });
        if let Ok(mut slot) = app.state::<UnityRun>().0.lock() {
            *slot = None;
        }
        let _ = app.emit("unity-done", outcome);
    });
    Ok(started)
}

#[tauri::command]
fn cancel_unity(run: State<'_, UnityRun>) {
    if let Ok(slot) = run.0.lock() {
        if let Some(cancel) = slot.as_ref() {
            cancel.store(true, Ordering::Relaxed);
        }
    }
}

#[tauri::command]
async fn export_zip(folder: String, dest: String) -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(move || unity::export_zip(Path::new(&folder), Path::new(&dest)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn reveal(path: String) -> Result<(), String> {
    unity::reveal(Path::new(&path))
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
        .manage(UnityRun::default())
        .invoke_handler(tauri::generate_handler![
            scan_build,
            read_editor_log,
            watch_build,
            stop_watching,
            initial_path,
            find_projects,
            project_info,
            start_unity,
            cancel_unity,
            export_zip,
            reveal
        ])
        .run(tauri::generate_context!())
        .expect("error while running Shrinkray");
}
