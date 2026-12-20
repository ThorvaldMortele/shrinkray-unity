//! Runs Shrinkray's apply-and-rebuild without the window, for testing against a real Unity.
//!
//!   cargo run --example apply -- <project> <changes.json> <build folder>   apply and rebuild
//!   cargo run --example apply -- <project> --revert <undo.json>           undo an earlier apply
//!
//! The editor is the one Unity Hub has for the project's version.

use shrinkray_unity_lib::unity;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::Instant;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let project = Path::new(&args[0]);
    let info = unity::project_info(project, None);
    eprintln!("project: {info:?}");
    if let Some(problem) = &info.problem {
        eprintln!("can't build: {problem}");
        std::process::exit(1);
    }
    let revert = args[1] == "--revert";
    let request = unity::RunRequest {
        project: args[0].clone(),
        editor: info.editor.clone().unwrap(),
        mode: if revert { "revert".into() } else { "apply".into() },
        changes: if revert { Vec::new() } else { serde_json::from_str(&std::fs::read_to_string(&args[1]).unwrap()).unwrap() },
        build: !revert,
        near: (!revert).then(|| args[2].clone()),
        undo_file: revert.then(|| args[2].clone()),
    };
    let data_dir = std::env::temp_dir().join("shrinkray-apply-example");
    let prepared = unity::prepare(&request, &data_dir).unwrap_or_else(|e| panic!("{e}"));
    let start = Instant::now();
    let outcome = unity::run_blocking(&prepared, &Arc::new(AtomicBool::new(false)), |line| {
        eprintln!("[{:>5.0}s] {line}", start.elapsed().as_secs_f64());
    });
    println!("{}", serde_json::to_string_pretty(&outcome).unwrap());
}
