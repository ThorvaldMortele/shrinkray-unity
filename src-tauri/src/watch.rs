//! Watches the build folder and tells the window when Unity has written a new build.

use notify::{EventKind, RecursiveMode, Watcher};
use std::path::Path;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

/// Unity writes a build over a few seconds; wait until the folder has been quiet this long.
const QUIET: Duration = Duration::from_millis(2000);

#[derive(Default)]
pub struct WatchState(pub Mutex<Option<notify::RecommendedWatcher>>);

pub fn start(app: AppHandle, state: &WatchState, dir: &Path) -> Result<(), String> {
    let (tx, rx) = mpsc::channel::<notify::Result<notify::Event>>();
    let mut watcher = notify::recommended_watcher(tx).map_err(|e| e.to_string())?;
    watcher
        .watch(dir, RecursiveMode::Recursive)
        .map_err(|e| format!("Can't watch {}: {e}", dir.display()))?;
    // Replacing the old watcher drops its sender, which ends its thread below.
    *state.0.lock().unwrap() = Some(watcher);

    let root = dir.to_string_lossy().to_string();
    std::thread::spawn(move || {
        while let Ok(event) = rx.recv() {
            let relevant = matches!(
                event,
                Ok(notify::Event { kind: EventKind::Create(_) | EventKind::Modify(_) | EventKind::Remove(_), .. })
            );
            if !relevant {
                continue;
            }
            loop {
                match rx.recv_timeout(QUIET) {
                    Ok(_) => continue,
                    Err(RecvTimeoutError::Timeout) => break,
                    Err(RecvTimeoutError::Disconnected) => return,
                }
            }
            let _ = app.emit("build-changed", &root);
        }
    });
    Ok(())
}

pub fn stop(state: &WatchState) {
    *state.0.lock().unwrap() = None;
}
