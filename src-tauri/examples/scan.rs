//! Prints the scan of one or more build folders as JSON, without the window:
//! `cargo run --release --example scan -- "C:\path\to\build"`

fn main() {
    let paths: Vec<String> = std::env::args().skip(1).collect();
    if paths.is_empty() {
        eprintln!("usage: scan <build folder>...");
        std::process::exit(2);
    }
    for path in paths {
        match shrinkray_unity_lib::scan::scan(std::path::Path::new(&path)) {
            Ok(scan) => println!("{}", serde_json::to_string_pretty(&scan).unwrap()),
            Err(e) => eprintln!("{e}"),
        }
    }
}
