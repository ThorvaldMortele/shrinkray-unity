//! Changes a Unity project with the fixes picked in Shrinkray and builds it again for WebGL.
//! It finds the project and a Unity editor for it, copies ShrinkrayRunner.cs into the project,
//! runs Unity in batch mode, follows Unity's log for progress, and removes the script again.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const RUNNER: &str = include_str!("../unity/ShrinkrayRunner.cs");
/// Its own assembly, editor-only, so no assembly definition in the project can pull it in.
const ASMDEF: &str = "{\n  \"name\": \"Shrinkray.Editor\",\n  \"includePlatforms\": [\"Editor\"],\n  \"autoReferenced\": false\n}\n";
const TEMP_FOLDER: &str = "ShrinkrayTemp";
/// Marks a folder Shrinkray built into, so it may clear it before the next build.
pub const OUTPUT_MARKER: &str = ".shrinkray";
const KEEP_RUNS: usize = 10;

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInfo {
    pub path: String,
    pub unity_version: Option<String>,
    pub editor: Option<String>,
    pub editor_has_webgl: bool,
    pub is_open: bool,
    /// Why Shrinkray can't build the project yet.
    pub problem: Option<String>,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RunRequest {
    pub project: String,
    pub editor: String,
    /// "apply" or "revert".
    pub mode: String,
    #[serde(default)]
    pub changes: Vec<Value>,
    pub build: bool,
    /// The build being optimized: the new one goes in a folder next to it.
    pub near: Option<String>,
    /// For "revert": the undo file an earlier run wrote.
    pub undo_file: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RunStarted {
    pub log_path: String,
    pub output_path: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RunOutcome {
    pub ok: bool,
    pub cancelled: bool,
    pub error: Option<String>,
    /// What ShrinkrayRunner.cs wrote: applied and skipped changes, the undo file, build time.
    pub result: Option<Value>,
    pub log_path: String,
    pub output_path: Option<String>,
}

/// Everything a run needs, written before Unity starts.
#[derive(Debug)]
pub struct Prepared {
    pub project: PathBuf,
    pub editor: PathBuf,
    pub build: bool,
    pub request_path: PathBuf,
    pub result_path: PathBuf,
    pub log_path: PathBuf,
    pub output: Option<PathBuf>,
}

// ---------------------------------------------------------------- projects

pub fn is_project(path: &Path) -> bool {
    path.join("Assets").is_dir() && path.join("ProjectSettings").join("ProjectVersion.txt").is_file()
}

/// "m_EditorVersion: 6000.0.44f1" in ProjectSettings/ProjectVersion.txt.
pub fn project_version(path: &Path) -> Option<String> {
    let text = fs::read_to_string(path.join("ProjectSettings").join("ProjectVersion.txt")).ok()?;
    text.lines()
        .find_map(|l| l.strip_prefix("m_EditorVersion:"))
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Unity projects that may have made this build, best guess first: a folder the build sits
/// in, the project of the Editor.log, then Unity Hub projects named like the build.
pub fn find_projects(build_root: &Path, name: &str, log_project: Option<&Path>) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = Vec::new();
    let mut add = |p: PathBuf| {
        let key = |p: &Path| p.to_string_lossy().replace('\\', "/").trim_end_matches('/').to_lowercase();
        if is_project(&p) && !found.iter().any(|f| key(f) == key(&p)) {
            found.push(p);
        }
    };
    for dir in build_root.ancestors().skip(1) {
        add(dir.to_path_buf());
    }
    if let Some(p) = log_project {
        add(p.to_path_buf());
    }
    let wanted = normalize(name);
    if !wanted.is_empty() {
        for (path, title) in hub_projects() {
            let folder = Path::new(&path).file_name().map(|f| f.to_string_lossy().to_string()).unwrap_or_default();
            if normalize(&title) == wanted || normalize(&folder) == wanted {
                add(PathBuf::from(path));
            }
        }
    }
    found
}

fn normalize(name: &str) -> String {
    name.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect()
}

fn hub_config_dir() -> Option<PathBuf> {
    if cfg!(target_os = "windows") {
        std::env::var_os("APPDATA").map(|d| PathBuf::from(d).join("UnityHub"))
    } else if cfg!(target_os = "macos") {
        std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Library/Application Support/UnityHub"))
    } else {
        std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
            .map(|c| c.join("UnityHub"))
    }
}

/// (path, title) of every project Unity Hub lists.
fn hub_projects() -> Vec<(String, String)> {
    let Some(file) = hub_config_dir().map(|d| d.join("projects-v1.json")) else { return Vec::new() };
    let Ok(json) = fs::read_to_string(file).map(|t| serde_json::from_str::<Value>(&t)) else { return Vec::new() };
    let Ok(json) = json else { return Vec::new() };
    let entries: Vec<&Value> = match json.get("data") {
        Some(Value::Object(map)) => map.values().collect(),
        Some(Value::Array(list)) => list.iter().collect(),
        _ => Vec::new(),
    };
    entries
        .into_iter()
        .filter_map(|e| {
            let path = e.get("path")?.as_str()?.to_string();
            let title = e.get("title").and_then(Value::as_str).unwrap_or_default().to_string();
            Some((path, title))
        })
        .collect()
}

// ---------------------------------------------------------------- editors

fn editor_exe(version_dir: &Path) -> PathBuf {
    if cfg!(target_os = "windows") {
        version_dir.join("Editor").join("Unity.exe")
    } else if cfg!(target_os = "macos") {
        version_dir.join("Unity.app/Contents/MacOS/Unity")
    } else {
        version_dir.join("Editor").join("Unity")
    }
}

/// Folders Unity Hub installs editors into, one subfolder per version.
fn hub_editor_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(dir) = hub_config_dir() {
        if let Ok(text) = fs::read_to_string(dir.join("secondaryInstallPath.json")) {
            if let Ok(Value::String(p)) = serde_json::from_str::<Value>(&text) {
                if !p.is_empty() {
                    roots.push(PathBuf::from(p));
                }
            }
        }
    }
    if cfg!(target_os = "windows") {
        for var in ["ProgramFiles", "ProgramW6432"] {
            if let Some(p) = std::env::var_os(var) {
                roots.push(PathBuf::from(p).join("Unity").join("Hub").join("Editor"));
            }
        }
    } else if cfg!(target_os = "macos") {
        roots.push(PathBuf::from("/Applications/Unity/Hub/Editor"));
    } else if let Some(home) = std::env::var_os("HOME") {
        roots.push(PathBuf::from(home).join("Unity").join("Hub").join("Editor"));
    }
    roots
}

/// The Unity editor of exactly this version: building with another version would upgrade
/// (or downgrade) the project.
pub fn find_editor(version: &str) -> Option<PathBuf> {
    for root in hub_editor_roots() {
        let exe = editor_exe(&root.join(version));
        if exe.is_file() {
            return Some(exe);
        }
    }
    // Editors added to Unity Hub from elsewhere ("Locate").
    let dir = hub_config_dir()?;
    for file in ["editors-v2.json", "editors.json"] {
        let Ok(text) = fs::read_to_string(dir.join(file)) else { continue };
        let Ok(json) = serde_json::from_str::<Value>(&text) else { continue };
        if let Some(exe) = located_editor(&json, version) {
            return Some(exe);
        }
    }
    None
}

/// Searches Hub's editor list for an entry with this version and a location.
fn located_editor(json: &Value, version: &str) -> Option<PathBuf> {
    match json {
        Value::Object(map) => {
            if map.get("version").and_then(Value::as_str) == Some(version) {
                let location = match map.get("location") {
                    Some(Value::String(s)) => Some(s.clone()),
                    Some(Value::Array(list)) => list.first().and_then(Value::as_str).map(str::to_string),
                    _ => None,
                };
                if let Some(exe) = location.map(PathBuf::from).filter(|p| p.is_file()) {
                    return Some(exe);
                }
            }
            map.values().find_map(|v| located_editor(v, version))
        }
        Value::Array(list) => list.iter().find_map(|v| located_editor(v, version)),
        _ => None,
    }
}

pub fn has_webgl(editor: &Path) -> bool {
    // Windows and Linux: <version>/Editor/Unity(.exe) next to Data/PlaybackEngines.
    // macOS: <version>/Unity.app/Contents/MacOS/Unity, with PlaybackEngines in <version>.
    let mut candidates = Vec::new();
    if let Some(dir) = editor.parent() {
        candidates.push(dir.join("Data").join("PlaybackEngines").join("WebGLSupport"));
    }
    if let Some(version_dir) = editor.ancestors().nth(4) {
        candidates.push(version_dir.join("PlaybackEngines").join("WebGLSupport"));
    }
    candidates.iter().any(|c| c.is_dir())
}

/// Unity keeps Temp/UnityLockfile locked while the project is open.
pub fn is_open(project: &Path) -> bool {
    let lock = project.join("Temp").join("UnityLockfile");
    if !lock.exists() {
        return false;
    }
    match fs::OpenOptions::new().read(true).write(true).open(&lock) {
        Err(_) => true,
        Ok(file) => match file.try_lock() {
            Ok(()) => {
                let _ = file.unlock();
                false
            }
            Err(_) => true,
        },
    }
}

pub fn project_info(path: &Path, editor: Option<&Path>) -> ProjectInfo {
    let mut info = ProjectInfo {
        path: path.to_string_lossy().to_string(),
        unity_version: None,
        editor: None,
        editor_has_webgl: false,
        is_open: false,
        problem: None,
    };
    if !is_project(path) {
        info.problem = Some("This folder isn’t a Unity project: it needs an Assets and a ProjectSettings folder.".into());
        return info;
    }
    info.unity_version = project_version(path);
    let exe = editor.map(Path::to_path_buf).filter(|e| e.is_file()).or_else(|| info.unity_version.as_deref().and_then(find_editor));
    info.editor_has_webgl = exe.as_deref().is_some_and(has_webgl);
    info.editor = exe.map(|e| e.to_string_lossy().to_string());
    info.is_open = is_open(path);
    let version = info.unity_version.clone().unwrap_or_else(|| "of this project".into());
    info.problem = if info.editor.is_none() {
        Some(format!("Unity {version} isn’t installed. Install it with Unity Hub, or choose its Unity editor."))
    } else if !info.editor_has_webgl {
        Some(format!("Unity {version} has no WebGL Build Support. Add the module in Unity Hub."))
    } else if info.is_open {
        Some("The project is open in Unity. Close it first: Unity can’t build a project that’s open in another editor.".into())
    } else {
        None
    };
    info
}

// ---------------------------------------------------------------- runs

/// The folder for the new build: "<build>-shrinkray" next to the original. A folder Shrinkray
/// built into before is cleared; any other folder of that name is left alone.
pub fn output_dir(near: &Path) -> Result<PathBuf, String> {
    // One kind of separator, also when the path came in with forward slashes on Windows.
    let near: PathBuf = near.components().collect();
    let parent = near.parent().ok_or("The build folder has no parent folder.")?;
    let base = near.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "build".into());
    for i in 1..100 {
        let name = if i == 1 { format!("{base}-shrinkray") } else { format!("{base}-shrinkray-{i}") };
        let dir = parent.join(name);
        if dir.exists() && !dir.join(OUTPUT_MARKER).is_file() {
            continue;
        }
        if dir.exists() {
            fs::remove_dir_all(&dir).map_err(|e| format!("Can’t clear {}: {e}", dir.display()))?;
        }
        fs::create_dir_all(&dir).map_err(|e| format!("Can’t create {}: {e}", dir.display()))?;
        mark_output(&dir);
        return Ok(dir);
    }
    Err("Too many folders named like this build already.".into())
}

fn mark_output(dir: &Path) {
    let _ = fs::write(dir.join(OUTPUT_MARKER), "Built by Shrinkray. Shrinkray clears this folder before it builds into it again.\n");
}

fn now_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
}

/// Writes the request and installs the editor script. `data_dir` keeps run logs and undo files.
pub fn prepare(req: &RunRequest, data_dir: &Path) -> Result<Prepared, String> {
    let project = PathBuf::from(&req.project);
    if !is_project(&project) {
        return Err("That folder isn’t a Unity project anymore.".into());
    }
    if is_open(&project) {
        return Err("The project is open in Unity. Close it first, then try again.".into());
    }
    let editor = PathBuf::from(&req.editor);
    if !editor.is_file() {
        return Err(format!("Can’t find the Unity editor at {}.", editor.display()));
    }

    let id = now_ms();
    let runs = data_dir.join("runs");
    let work = runs.join(id.to_string());
    let undo_dir = data_dir.join("undo");
    fs::create_dir_all(&work).and_then(|_| fs::create_dir_all(&undo_dir)).map_err(|e| format!("Can’t create {}: {e}", work.display()))?;
    prune_runs(&runs);

    let changes = if req.mode == "revert" {
        let file = req.undo_file.as_deref().ok_or("No undo file given.")?;
        let text = fs::read_to_string(file).map_err(|e| format!("Can’t read the undo record {file}: {e}"))?;
        let json: Value = serde_json::from_str(&text).map_err(|e| format!("The undo record is damaged: {e}"))?;
        json.get("changes").and_then(Value::as_array).cloned().unwrap_or_default()
    } else {
        req.changes.clone()
    };

    let output = if req.build {
        let near = req.near.as_deref().ok_or("No build folder given to build next to.")?;
        Some(output_dir(Path::new(near))?)
    } else {
        None
    };

    let result_path = work.join("result.json");
    let request_path = work.join("request.json");
    let request = serde_json::json!({
        "mode": req.mode,
        "build": req.build,
        "outputPath": output.as_ref().map(|o| o.to_string_lossy().to_string()).unwrap_or_default(),
        "resultPath": result_path.to_string_lossy(),
        "undoPath": undo_dir.join(format!("{id}.json")).to_string_lossy(),
        "changes": changes,
    });
    fs::write(&request_path, serde_json::to_string_pretty(&request).unwrap()).map_err(|e| e.to_string())?;
    install_runner(&project)?;

    Ok(Prepared {
        project,
        editor,
        build: req.build,
        request_path,
        result_path,
        log_path: work.join("unity.log"),
        output,
    })
}

fn prune_runs(runs: &Path) {
    let Ok(entries) = fs::read_dir(runs) else { return };
    let mut dirs: Vec<PathBuf> = entries.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
    dirs.sort();
    while dirs.len() > KEEP_RUNS {
        let _ = fs::remove_dir_all(dirs.remove(0));
    }
}

fn install_runner(project: &Path) -> Result<(), String> {
    let dir = project.join("Assets").join(TEMP_FOLDER).join("Editor");
    fs::create_dir_all(&dir)
        .and_then(|_| fs::write(dir.join("ShrinkrayRunner.cs"), RUNNER))
        .and_then(|_| fs::write(dir.join("Shrinkray.Editor.asmdef"), ASMDEF))
        .map_err(|e| format!("Can’t add Shrinkray’s editor script to the project: {e}"))
}

pub fn remove_runner(project: &Path) {
    let assets = project.join("Assets");
    let _ = fs::remove_dir_all(assets.join(TEMP_FOLDER));
    let _ = fs::remove_file(assets.join(format!("{TEMP_FOLDER}.meta")));
}

pub fn command(p: &Prepared) -> Command {
    let mut cmd = Command::new(&p.editor);
    cmd.arg("-batchmode").arg("-quit").arg("-projectPath").arg(&p.project);
    if p.build {
        // Opening in WebGL right away saves a platform switch inside the build.
        cmd.arg("-buildTarget").arg("WebGL");
    }
    cmd.arg("-executeMethod")
        .arg("Shrinkray.Editor.ShrinkrayRunner.Run")
        .arg("-logFile")
        .arg(&p.log_path)
        .arg("-shrinkrayRequest")
        .arg(&p.request_path);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // Its own process group, so cancelling stops the compilers Unity starts too.
        cmd.process_group(0);
    }
    cmd
}

/// Runs Unity until it exits or `cancel` is set, calling `on_line` with progress lines.
pub fn run_blocking(p: &Prepared, cancel: &Arc<AtomicBool>, mut on_line: impl FnMut(String)) -> RunOutcome {
    let log_path = p.log_path.to_string_lossy().to_string();
    let output_path = p.output.as_ref().map(|o| o.to_string_lossy().to_string());
    let mut outcome = RunOutcome { ok: false, cancelled: false, error: None, result: None, log_path, output_path };

    on_line("Starting Unity".into());
    let mut child = match command(p).spawn() {
        Ok(child) => child,
        Err(e) => {
            remove_runner(&p.project);
            outcome.error = Some(format!("Can’t start Unity: {e}"));
            return outcome;
        }
    };
    let mut tail = LogTail::default();
    let status = loop {
        for line in tail.read(&p.log_path) {
            if let Some(progress) = progress_line(&line) {
                on_line(progress);
            }
        }
        if cancel.load(Ordering::Relaxed) {
            kill_tree(child.id());
            let _ = child.kill();
            let _ = child.wait();
            outcome.cancelled = true;
            break None;
        }
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => std::thread::sleep(Duration::from_millis(400)),
            Err(e) => {
                outcome.error = Some(format!("Lost track of Unity: {e}"));
                break None;
            }
        }
    };
    for line in tail.read(&p.log_path) {
        if let Some(progress) = progress_line(&line) {
            on_line(progress);
        }
    }
    remove_runner(&p.project);

    outcome.result = fs::read_to_string(&p.result_path).ok().and_then(|t| serde_json::from_str(&t).ok());
    if outcome.cancelled {
        outcome.error = Some("Stopped. Settings changed before the stop stay changed; Undo puts them back.".into());
        return outcome;
    }
    let script_ok = outcome.result.as_ref().and_then(|r| r.get("ok")).and_then(Value::as_bool).unwrap_or(false);
    outcome.ok = script_ok && status.is_some_and(|s| s.success());
    if !outcome.ok && outcome.error.is_none() {
        let reported = outcome.result.as_ref().and_then(|r| r.get("error")).and_then(Value::as_str).filter(|e| !e.is_empty());
        let log = fs::read(&p.log_path).map(|b| String::from_utf8_lossy(&b).to_string()).unwrap_or_default();
        outcome.error = Some(reported.map(str::to_string).unwrap_or_else(|| log_error(&log)));
    }
    if outcome.ok {
        if let Some(out) = &p.output {
            mark_output(out);
        }
    }
    outcome
}

/// Reads what Unity appended to its log since the last call, whole lines only.
#[derive(Default)]
struct LogTail {
    offset: u64,
    partial: String,
}

impl LogTail {
    fn read(&mut self, path: &Path) -> Vec<String> {
        let Ok(mut file) = fs::File::open(path) else { return Vec::new() };
        if file.seek(SeekFrom::Start(self.offset)).is_err() {
            return Vec::new();
        }
        let mut bytes = Vec::new();
        if file.read_to_end(&mut bytes).is_err() {
            return Vec::new();
        }
        self.offset += bytes.len() as u64;
        self.partial.push_str(&String::from_utf8_lossy(&bytes));
        let Some(end) = self.partial.rfind('\n') else { return Vec::new() };
        let lines = self.partial[..end].lines().map(str::to_string).collect();
        self.partial.drain(..=end);
        lines
    }
}

/// The log lines worth showing while Unity works.
pub fn progress_line(line: &str) -> Option<String> {
    let line = line.trim();
    for prefix in ["[Shrinkray] ", "DisplayProgressbar: ", "DisplayProgressNotification: "] {
        if let Some(rest) = line.strip_prefix(prefix) {
            let rest = rest.trim();
            return (!rest.is_empty()).then(|| rest.to_string());
        }
    }
    if line.starts_with("Start importing") || line.starts_with("Asset Pipeline Refresh") {
        return Some("Importing assets".into());
    }
    None
}

/// A readable reason from Unity's log when the editor script didn't report one.
pub fn log_error(log: &str) -> String {
    if log.contains("another Unity instance is running with this project open") || log.contains("Multiple Unity instances cannot open the same project") {
        return "The project is open in another Unity editor. Close it, then try again.".into();
    }
    if log.contains("No valid Unity Editor license found") || log.contains("License is not active") || log.contains("No ULF license found") {
        return "Unity couldn’t find a license. Open Unity Hub and sign in, then try again.".into();
    }
    if let Some(line) = log.lines().find(|l| l.contains("error CS")) {
        return format!("The project’s scripts don’t compile: {}", line.trim());
    }
    if log.contains("Scripts have compiler errors") {
        return "The project’s scripts don’t compile. Unity’s log has the details.".into();
    }
    if log.contains("executeMethod class") || log.contains("executeMethod method") {
        return "Unity didn’t load Shrinkray’s editor script. Unity’s log has the details.".into();
    }
    "Unity stopped before it finished. Its log has the details.".into()
}

fn kill_tree(pid: u32) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).creation_flags(0x0800_0000).status();
    }
    #[cfg(unix)]
    {
        let _ = Command::new("kill").args(["-TERM", &format!("-{pid}")]).status();
    }
}

// ---------------------------------------------------------------- zip and folders

/// Zips a build folder for upload, with index.html at the root of the zip. Returns its size.
pub fn export_zip(folder: &Path, dest: &Path) -> Result<u64, String> {
    use zip::CompressionMethod;
    use zip::write::SimpleFileOptions;
    let mut files = Vec::new();
    collect_files(folder, &mut files).map_err(|e| format!("Can’t read {}: {e}", folder.display()))?;
    files.sort();
    let out = fs::File::create(dest).map_err(|e| format!("Can’t create {}: {e}", dest.display()))?;
    let mut zip = zip::ZipWriter::new(out);
    for file in files {
        let rel = file.strip_prefix(folder).map_err(|e| e.to_string())?;
        let name = rel.to_string_lossy().replace('\\', "/");
        if name == OUTPUT_MARKER {
            continue;
        }
        let size = fs::metadata(&file).map(|m| m.len()).unwrap_or(0);
        // Compressed already: storing them is as small and much faster.
        let packed = ["br", "gz", "unityweb", "png", "jpg", "jpeg", "webp", "zip"]
            .iter()
            .any(|ext| name.to_lowercase().ends_with(&format!(".{ext}")));
        let options = SimpleFileOptions::default()
            .compression_method(if packed { CompressionMethod::Stored } else { CompressionMethod::Deflated })
            .large_file(size >= u32::MAX as u64);
        zip.start_file(name, options).map_err(|e| e.to_string())?;
        let mut input = fs::File::open(&file).map_err(|e| format!("Can’t read {}: {e}", file.display()))?;
        std::io::copy(&mut input, &mut zip).map_err(|e| e.to_string())?;
    }
    zip.finish().map_err(|e| e.to_string())?;
    fs::metadata(dest).map(|m| m.len()).map_err(|e| e.to_string())
}

fn collect_files(dir: &Path, out: &mut Vec<PathBuf>) -> std::io::Result<()> {
    for entry in fs::read_dir(dir)? {
        let path = entry?.path();
        if path.is_dir() {
            collect_files(&path, out)?;
        } else {
            out.push(path);
        }
    }
    Ok(())
}

/// Shows a file or folder in the system's file manager.
pub fn reveal(path: &Path) -> Result<(), String> {
    let result = if cfg!(target_os = "windows") {
        if path.is_file() {
            Command::new("explorer").arg(format!("/select,{}", path.display())).spawn()
        } else {
            Command::new("explorer").arg(path).spawn()
        }
    } else if cfg!(target_os = "macos") {
        Command::new("open").arg("-R").arg(path).spawn()
    } else {
        let dir = if path.is_file() { path.parent().unwrap_or(path) } else { path };
        Command::new("xdg-open").arg(dir).spawn()
    };
    result.map(|_| ()).map_err(|e| format!("Can’t open the file manager: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("shrinkray-unity-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_project(dir: &Path, version: &str) {
        fs::create_dir_all(dir.join("Assets")).unwrap();
        fs::create_dir_all(dir.join("ProjectSettings")).unwrap();
        fs::write(dir.join("ProjectSettings/ProjectVersion.txt"), format!("m_EditorVersion: {version}\nm_EditorVersionWithRevision: {version} (abc)\n")).unwrap();
    }

    #[test]
    fn finds_the_project_a_build_sits_in() {
        let root = temp("find");
        let project = root.join("MyGame");
        make_project(&project, "6000.0.44f1");
        let build = project.join("Builds").join("WebGL");
        fs::create_dir_all(&build).unwrap();
        let found = find_projects(&build, "", None);
        assert_eq!(found, vec![project.clone()]);
        assert_eq!(project_version(&project).as_deref(), Some("6000.0.44f1"));
        // The log's project comes next; folders that aren't projects are ignored.
        let other = root.join("Other");
        make_project(&other, "2022.3.1f1");
        let found = find_projects(&build, "", Some(&other));
        assert_eq!(found, vec![project, other]);
        assert!(find_projects(&root.join("nowhere"), "", Some(&root)).is_empty());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn builds_next_to_the_original_and_never_clears_a_stranger_folder() {
        let root = temp("output");
        let near = root.join("Game");
        fs::create_dir_all(&near).unwrap();
        // Someone's own folder with the name Shrinkray would pick.
        fs::create_dir_all(root.join("Game-shrinkray")).unwrap();
        fs::write(root.join("Game-shrinkray/keep.txt"), "mine").unwrap();
        let out = output_dir(&near).unwrap();
        assert_eq!(out, root.join("Game-shrinkray-2"));
        assert!(root.join("Game-shrinkray/keep.txt").is_file());
        // Its own folder is cleared and reused.
        fs::write(out.join("old.wasm"), "x").unwrap();
        assert_eq!(output_dir(&near).unwrap(), out);
        assert!(!out.join("old.wasm").exists());
        assert!(out.join(OUTPUT_MARKER).is_file());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn zips_a_build_with_index_html_at_the_root() {
        let root = temp("zip");
        let build = root.join("Game-shrinkray");
        fs::create_dir_all(build.join("Build")).unwrap();
        fs::write(build.join("index.html"), "<html></html>").unwrap();
        fs::write(build.join("Build/Game.wasm.br"), vec![7u8; 1000]).unwrap();
        fs::write(build.join(OUTPUT_MARKER), "x").unwrap();
        let dest = root.join("game.zip");
        let size = export_zip(&build, &dest).unwrap();
        assert!(size > 0);
        let mut archive = zip::ZipArchive::new(fs::File::open(&dest).unwrap()).unwrap();
        let mut names: Vec<String> = (0..archive.len()).map(|i| archive.by_index(i).unwrap().name().unwrap().to_string()).collect();
        names.sort();
        assert_eq!(names, vec!["Build/Game.wasm.br", "index.html"]);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn picks_progress_lines_and_explains_failures() {
        assert_eq!(progress_line("[Shrinkray] Building 1 scene(s) for WebGL").as_deref(), Some("Building 1 scene(s) for WebGL"));
        assert_eq!(progress_line("DisplayProgressbar: Compiling shaders").as_deref(), Some("Compiling shaders"));
        assert_eq!(progress_line("Start importing Assets/Art/a.png using Guid(…)").as_deref(), Some("Importing assets"));
        assert_eq!(progress_line("Loaded scene"), None);
        assert!(log_error("Aborting batchmode due to failure:\nIt looks like another Unity instance is running with this project open.").contains("open in another"));
        assert!(log_error("Assets/Player.cs(3,1): error CS1002: ; expected").contains("error CS1002"));
        assert!(log_error("nothing useful").contains("log has the details"));
    }

    #[test]
    fn tails_whole_lines() {
        let root = temp("tail");
        let log = root.join("unity.log");
        fs::write(&log, "one\ntw").unwrap();
        let mut tail = LogTail::default();
        assert_eq!(tail.read(&log), vec!["one"]);
        fs::write(&log, "one\ntwo\nthree\n").unwrap();
        assert_eq!(tail.read(&log), vec!["two", "three"]);
        assert!(tail.read(&log).is_empty());
        fs::remove_dir_all(&root).unwrap();
    }
}
