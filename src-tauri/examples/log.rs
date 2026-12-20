//! Shows what Shrinkray reads from an Editor.log, without the window:
//! `cargo run --example log -- "%LOCALAPPDATA%\Unity\Editor\Editor-prev.log"` (no path: the default logs)

fn main() {
    let path = std::env::args().nth(1).map(std::path::PathBuf::from);
    match shrinkray_unity_lib::editor_log::read(path.as_deref()) {
        Ok(Some(log)) => println!(
            "{}\n  unity: {:?}\n  report platform: {:?}\n  report: {} bytes",
            log.path,
            log.unity_version,
            log.report_platform,
            log.report.map_or(0, |r| r.len())
        ),
        Ok(None) => println!("No Editor.log found."),
        Err(e) => eprintln!("{e}"),
    }
}
