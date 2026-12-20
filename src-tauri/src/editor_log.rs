//! Finds Unity's Editor.log and returns its last build report, where Unity lists the size
//! of every asset that went into the build.

use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

/// A build report is a few hundred KB at most; this is plenty.
const REPORT_LIMIT: usize = 8 << 20;

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LogRead {
    pub path: String,
    pub modified_at: u64,
    /// The log from the last "Build Report" line on, or None when the log has no report.
    pub report: Option<String>,
    /// The platform that report was built for, as the log names it: "WebGL", "Win", "Android"…
    pub report_platform: Option<String>,
    pub unity_version: Option<String>,
    /// The Unity project the log belongs to.
    pub project_path: Option<String>,
}

/// How far before the report to look for the platform of the build.
const PLATFORM_WINDOW: usize = 512 * 1024;

/// Where the Unity Editor writes its log on this OS: the current session's log first,
/// then the previous session's (Unity moves it there when the editor restarts).
pub fn default_logs() -> Vec<PathBuf> {
    let Some(dir) = log_dir() else { return Vec::new() };
    vec![dir.join("Editor.log"), dir.join("Editor-prev.log")]
}

fn log_dir() -> Option<PathBuf> {
    if cfg!(target_os = "windows") {
        std::env::var_os("LOCALAPPDATA").map(|d| PathBuf::from(d).join("Unity").join("Editor"))
    } else if cfg!(target_os = "macos") {
        std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Library/Logs/Unity"))
    } else {
        std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
            .map(|c| c.join("unity3d"))
    }
}

/// Reads `path`, or the default logs when it is None: the first one with a build report wins.
pub fn read(path: Option<&Path>) -> Result<Option<LogRead>, String> {
    if let Some(path) = path {
        return read_one(path).map(Some);
    }
    let mut first = None;
    for candidate in default_logs() {
        if !candidate.is_file() {
            continue;
        }
        let log = read_one(&candidate)?;
        if log.report.is_some() {
            return Ok(Some(log));
        }
        first.get_or_insert(log);
    }
    Ok(first)
}

fn read_one(path: &Path) -> Result<LogRead, String> {
    let bytes = fs::read(path).map_err(|e| format!("Can't read {}: {e}", path.display()))?;
    let at = rfind(&bytes, b"Build Report");
    let report = at.map(|at| {
        let end = (at + REPORT_LIMIT).min(bytes.len());
        String::from_utf8_lossy(&bytes[at..end]).to_string()
    });
    let report_platform = at.and_then(|at| platform_before(&bytes[at.saturating_sub(PLATFORM_WINDOW)..at]));
    let modified_at = fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Ok(LogRead {
        path: path.to_string_lossy().to_string(),
        modified_at,
        report,
        report_platform,
        unity_version: editor_version(&bytes),
        project_path: project_path(&bytes),
    })
}

/// The marker closest to the report wins. Newer Unity versions log the build program
/// ("WinPlayerBuildProgram", "WebGLPlayerBuildProgram"); older WebGL builds run Emscripten.
fn platform_before(before: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(before);
    let mut best: Option<(usize, String)> = None;
    let mut consider = |at: usize, name: String| {
        if best.as_ref().is_none_or(|(b, _)| at > *b) {
            best = Some((at, name));
        }
    };
    if let Some(at) = text.rfind("PlayerBuildProgram") {
        let start = text[..at].rfind(|c: char| !c.is_ascii_alphanumeric()).map_or(0, |i| i + 1);
        if start < at {
            consider(at, text[start..at].to_string());
        }
    }
    let markers = [
        ("StandaloneWindows", "Win"),
        ("StandaloneLinux", "Linux"),
        ("StandaloneOSX", "OSX"),
        ("emscripten", "WebGL"),
        ("emcc", "WebGL"),
        ("wasm-opt", "WebGL"),
    ];
    for (needle, platform) in markers {
        if let Some(at) = text.rfind(needle) {
            consider(at, platform.to_string());
        }
    }
    best.map(|(_, name)| name)
}

/// "Version is '6000.0.66f2 (b20bc5da3050) ..." near the top of the log.
fn editor_version(bytes: &[u8]) -> Option<String> {
    let head = &bytes[..bytes.len().min(64 * 1024)];
    let marker = b"Version is '";
    let at = head.windows(marker.len()).position(|w| w == marker)? + marker.len();
    let version: Vec<u8> = head[at..].iter().copied().take_while(|b| b.is_ascii_alphanumeric() || *b == b'.').collect();
    (!version.is_empty()).then(|| String::from_utf8_lossy(&version).to_string())
}

/// "Successfully changed project path to: C:\Dev\Game", logged when a project opens.
fn project_path(bytes: &[u8]) -> Option<String> {
    let marker = b"Successfully changed project path to: ";
    let at = rfind(bytes, marker)? + marker.len();
    let line: Vec<u8> = bytes[at..].iter().copied().take_while(|b| *b != b'\n' && *b != b'\r').collect();
    let path = String::from_utf8_lossy(&line).trim().to_string();
    (!path.is_empty()).then_some(path)
}

fn rfind(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).rposition(|w| w == needle)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn returns_the_last_report_and_the_version() {
        let dir = std::env::temp_dir().join(format!("shrinkray-log-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("Editor.log");
        fs::write(
            &path,
            "Built from '6000.0/respin' branch; Version is '6000.0.66f2 (b20bc5da3050) revision 1'\n\
             Successfully changed project path to: C:\\Dev\\Game\r\nC:/Dev/Game\n\
             Build Report\nold\n-----\nBuild Report\nnew\n",
        )
        .unwrap();
        let log = read(Some(&path)).unwrap().unwrap();
        assert_eq!(log.report.as_deref(), Some("Build Report\nnew\n"));
        assert_eq!(log.report_platform, None);
        assert_eq!(log.unity_version.as_deref(), Some("6000.0.66f2"));
        assert_eq!(log.project_path.as_deref(), Some("C:\\Dev\\Game"));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn names_the_platform_closest_to_the_report() {
        let windows = b"Loaded PlaybackEngines/WebGLSupport\n[1/9] Library/Bee/artifacts/WinPlayerBuildProgram/x\n";
        assert_eq!(platform_before(windows).as_deref(), Some("Win"));
        let web = b"StandaloneWindows64 earlier\n[3/9] WebGLPlayerBuildProgram/link\n";
        assert_eq!(platform_before(web).as_deref(), Some("WebGL"));
        let old_web = b"BuildTarget StandaloneWindows64\nRunning emcc -O3 build.bc\n";
        assert_eq!(platform_before(old_web).as_deref(), Some("WebGL"));
        assert_eq!(platform_before(b"nothing here"), None);
    }
}
