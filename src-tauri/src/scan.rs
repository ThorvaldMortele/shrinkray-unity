//! Reads a Unity WebGL build from disk: which files players download, how big they are
//! shipped and unpacked, what is inside the `.data` container and the `.wasm`.

use serde::Serialize;
use std::fs::{self, File};
use std::io::{self, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

/// Brotli quality for the "what if this were Brotli" estimate. Fast on purpose, so the
/// estimate is conservative: Unity's own Brotli setting usually ends up a bit smaller.
const ESTIMATE_QUALITY: u32 = 6;
const ESTIMATE_WINDOW: u32 = 22;
/// How many bytes of the `.data` file we keep to read its header (the file table).
const DATA_HEADER_LIMIT: usize = 1 << 20;
/// How deep to look for `*.loader.js` below the folder the user picked.
const SEARCH_DEPTH: u32 = 3;

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Compression {
    Brotli,
    Gzip,
    None,
}

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Loader,
    Framework,
    Code,
    Data,
    Symbols,
    Other,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BuildFile {
    pub name: String,
    pub kind: Kind,
    pub compression: Compression,
    /// Named `.unityweb`: built with Decompression Fallback.
    pub fallback: bool,
    pub shipped: u64,
    pub unpacked: u64,
    /// Size at a fast Brotli setting, for files not already Brotli-compressed.
    pub brotli_estimate: Option<u64>,
}

#[derive(Serialize, Debug, Clone)]
pub struct Entry {
    pub name: String,
    pub size: u64,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BuildScan {
    /// The export folder (the one with index.html), or the build folder when there is none.
    pub root: String,
    /// The folder with the `*.loader.js`.
    pub build_dir: String,
    pub name: String,
    pub unity_version: Option<String>,
    /// Newest modification time of the build files, in ms since the epoch.
    pub built_at: u64,
    pub files: Vec<BuildFile>,
    pub data_entries: Vec<Entry>,
    pub wasm_sections: Vec<Entry>,
    /// index.html and the template files around the build.
    pub page_bytes: u64,
    pub streaming_bytes: u64,
    pub streaming_files: u64,
    pub warnings: Vec<String>,
}

pub fn scan(picked: &Path) -> Result<BuildScan, String> {
    let build_dir = find_build_dir(picked).ok_or_else(|| {
        format!(
            "No Unity WebGL build found in {}. Shrinkray looks for a *.loader.js file up to {} folders deep.",
            picked.display(),
            SEARCH_DEPTH
        )
    })?;
    let root = export_root(&build_dir);
    let mut warnings = Vec::new();
    let mut files = Vec::new();
    let mut data_entries = Vec::new();
    let mut wasm_sections = Vec::new();
    let mut unity_version = None;
    let mut built_at = 0;
    let mut name = String::new();

    let mut paths: Vec<PathBuf> = fs::read_dir(&build_dir)
        .map_err(|e| format!("Can't read {}: {e}", build_dir.display()))?
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_file())
        .collect();
    paths.sort();

    for path in paths {
        let file_name = path.file_name().unwrap_or_default().to_string_lossy().to_string();
        let (base, suffix_compression, fallback) = split_compression(&file_name);
        let kind = kind_of(base);
        if kind == Kind::Loader {
            name = base.trim_end_matches(".loader.js").to_string();
        }
        let shipped = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        built_at = built_at.max(mtime_ms(&path));
        let compression = detect_compression(&path, suffix_compression);
        let wants_estimate = compression != Compression::Brotli
            && matches!(kind, Kind::Framework | Kind::Code | Kind::Data);

        let mut file = BuildFile {
            name: file_name.clone(),
            kind,
            compression,
            fallback,
            shipped,
            unpacked: shipped,
            brotli_estimate: None,
        };

        if compression != Compression::None || wants_estimate || matches!(kind, Kind::Data | Kind::Code) {
            match process(&path, compression, kind, wants_estimate) {
                Ok(p) => {
                    file.unpacked = p.unpacked;
                    file.brotli_estimate = p.brotli_estimate;
                    if kind == Kind::Data {
                        match p.data {
                            DataHeader::Entries(entries) => {
                                data_entries = entries
                                    .into_iter()
                                    .map(|e| Entry { name: e.name, size: e.size })
                                    .collect();
                            }
                            DataHeader::NotContainer => warnings.push(format!(
                                "{file_name} isn't a UnityWebData container, so its contents can't be listed."
                            )),
                            DataHeader::NeedMore => warnings.push(format!(
                                "{file_name} has a file table larger than {} KB; its contents weren't listed.",
                                DATA_HEADER_LIMIT / 1024
                            )),
                        }
                        unity_version = p.unity_version;
                    }
                    if kind == Kind::Code {
                        wasm_sections = p.wasm_sections;
                    }
                }
                Err(e) => warnings.push(format!("Couldn't unpack {file_name}: {e}")),
            }
        }
        files.push(file);
    }

    data_entries.sort_by(|a, b| b.size.cmp(&a.size));
    if !files.iter().any(|f| f.kind == Kind::Data) {
        warnings.push("No .data file next to the loader.".into());
    }
    if !files.iter().any(|f| f.kind == Kind::Code) {
        warnings.push("No .wasm file next to the loader.".into());
    }

    let page_bytes = if root != build_dir { page_size(&root) } else { 0 };
    let (streaming_bytes, streaming_files) = folder_size(&root.join("StreamingAssets"), 8);

    Ok(BuildScan {
        root: root.to_string_lossy().to_string(),
        build_dir: build_dir.to_string_lossy().to_string(),
        name,
        unity_version,
        built_at,
        files,
        data_entries,
        wasm_sections,
        page_bytes,
        streaming_bytes,
        streaming_files,
        warnings,
    })
}

/// The folder holding the newest `*.loader.js` at or below `start`.
pub fn find_build_dir(start: &Path) -> Option<PathBuf> {
    let start = if start.is_file() { start.parent()? } else { start };
    let mut best: Option<(u64, PathBuf)> = None;
    visit(start, 0, &mut best);
    best.map(|(_, dir)| dir)
}

fn visit(dir: &Path, depth: u32, best: &mut Option<(u64, PathBuf)>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let Ok(file_type) = entry.file_type() else { continue };
        if file_type.is_dir() {
            let skip = matches!(
                name.as_str(),
                "node_modules" | ".git" | "Library" | "Temp" | "Logs" | "StreamingAssets" | "TemplateData"
            );
            if depth < SEARCH_DEPTH && !skip {
                visit(&entry.path(), depth + 1, best);
            }
        } else if name.ends_with(".loader.js") {
            let modified = mtime_ms(&entry.path());
            if best.as_ref().is_none_or(|(m, _)| modified > *m) {
                *best = Some((modified, dir.to_path_buf()));
            }
        }
    }
}

/// Unity puts index.html one level above the Build folder.
fn export_root(build_dir: &Path) -> PathBuf {
    match build_dir.parent() {
        Some(parent) if parent.join("index.html").is_file() => parent.to_path_buf(),
        _ => build_dir.to_path_buf(),
    }
}

fn split_compression(name: &str) -> (&str, Option<Compression>, bool) {
    if let Some(base) = name.strip_suffix(".br") {
        (base, Some(Compression::Brotli), false)
    } else if let Some(base) = name.strip_suffix(".gz") {
        (base, Some(Compression::Gzip), false)
    } else if let Some(base) = name.strip_suffix(".unityweb") {
        (base, None, true)
    } else {
        (name, None, false)
    }
}

fn kind_of(base: &str) -> Kind {
    if base.ends_with(".loader.js") {
        Kind::Loader
    } else if base.ends_with(".framework.js") {
        Kind::Framework
    } else if base.ends_with(".wasm") {
        Kind::Code
    } else if base.ends_with(".data") {
        Kind::Data
    } else if base.ends_with(".symbols.json") {
        Kind::Symbols
    } else {
        Kind::Other
    }
}

/// Trusts the `.br`/`.gz` suffix; otherwise looks at the first bytes. Unity marks its
/// Brotli files with a "UnityWeb Compressed Content (brotli)" comment near the start.
fn detect_compression(path: &Path, from_suffix: Option<Compression>) -> Compression {
    if let Some(c) = from_suffix {
        return c;
    }
    let mut head = [0u8; 96];
    let n = File::open(path).and_then(|mut f| f.read(&mut head)).unwrap_or(0);
    let head = &head[..n];
    if head.starts_with(&[0x1f, 0x8b]) {
        Compression::Gzip
    } else if contains(head, b"UnityWeb Compressed Content (brotli)") {
        Compression::Brotli
    } else {
        Compression::None
    }
}

fn open_decoded(path: &Path, compression: Compression) -> io::Result<Box<dyn Read>> {
    let file = BufReader::with_capacity(1 << 16, File::open(path)?);
    Ok(match compression {
        Compression::Brotli => Box::new(brotli::Decompressor::new(file, 1 << 16)),
        Compression::Gzip => Box::new(flate2::read::MultiGzDecoder::new(file)),
        Compression::None => Box::new(file),
    })
}

struct Processed {
    unpacked: u64,
    brotli_estimate: Option<u64>,
    data: DataHeader,
    unity_version: Option<String>,
    wasm_sections: Vec<Entry>,
}

/// Streams the unpacked file once: counts it, feeds the Brotli estimate, keeps the
/// `.data` header (and the start of `data.unity3d`, for the Unity version) or the whole `.wasm`.
fn process(path: &Path, compression: Compression, kind: Kind, estimate: bool) -> io::Result<Processed> {
    let mut reader = open_decoded(path, compression)?;
    let mut encoder = estimate.then(|| {
        brotli::CompressorWriter::new(Counter(0), 1 << 16, ESTIMATE_QUALITY, ESTIMATE_WINDOW)
    });
    let keep_limit = match kind {
        Kind::Data => DATA_HEADER_LIMIT,
        Kind::Code => usize::MAX,
        _ => 0,
    };
    let mut kept: Vec<u8> = Vec::new();
    let mut data = DataHeader::NeedMore;
    let mut bundle_at: Option<u64> = None;
    let mut bundle_head: Vec<u8> = Vec::new();
    let mut total: u64 = 0;
    let mut buf = vec![0u8; 1 << 16];

    loop {
        let n = match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        let chunk = &buf[..n];
        let pos = total;
        total += n as u64;
        if let Some(enc) = encoder.as_mut() {
            enc.write_all(chunk)?;
        }
        if kept.len() < keep_limit {
            let take = n.min(keep_limit - kept.len());
            kept.extend_from_slice(&chunk[..take]);
        }
        if kind != Kind::Data {
            continue;
        }
        if matches!(data, DataHeader::NeedMore) {
            data = parse_data_header(&kept);
            if let DataHeader::Entries(entries) = &data {
                // Everything read so far is in `kept` (the header fits well within the limit).
                if let Some(at) = entries.iter().find(|e| e.name == "data.unity3d").map(|e| e.offset) {
                    if at < kept.len() as u64 {
                        let end = (at + 64).min(kept.len() as u64);
                        bundle_head.extend_from_slice(&kept[at as usize..end as usize]);
                    }
                    bundle_at = Some(at);
                }
            }
        } else if let Some(at) = bundle_at {
            let start = pos.max(at + bundle_head.len() as u64);
            let end = (pos + n as u64).min(at + 64);
            if start < end {
                bundle_head.extend_from_slice(&chunk[(start - pos) as usize..(end - pos) as usize]);
            }
        }
    }

    let brotli_estimate = match encoder {
        Some(mut enc) => {
            enc.flush()?;
            Some(enc.into_inner().0)
        }
        None => None,
    };
    let wasm_sections = if kind == Kind::Code { wasm_sections(&kept) } else { Vec::new() };
    if kind == Kind::Data && matches!(data, DataHeader::NeedMore) && (kept.len() as u64) == total {
        // The whole file was read and the header still wasn't complete.
        data = DataHeader::NotContainer;
    }
    Ok(Processed {
        unpacked: total,
        brotli_estimate,
        data,
        unity_version: bundle_version(&bundle_head),
        wasm_sections,
    })
}

struct Counter(u64);

impl Write for Counter {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0 += bytes.len() as u64;
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct RawEntry {
    pub name: String,
    pub offset: u64,
    pub size: u64,
}

#[derive(Debug)]
pub enum DataHeader {
    NeedMore,
    NotContainer,
    Entries(Vec<RawEntry>),
}

/// `UnityWebData1.0\0`, u32 header size, then (u32 offset, u32 size, u32 name length, name)
/// for every file until the header size is reached. All little-endian.
pub fn parse_data_header(bytes: &[u8]) -> DataHeader {
    const MAGIC: &[u8] = b"UnityWebData";
    if bytes.len() < MAGIC.len() {
        return DataHeader::NeedMore;
    }
    if !bytes.starts_with(MAGIC) {
        return DataHeader::NotContainer;
    }
    if bytes.len() < 20 {
        return DataHeader::NeedMore;
    }
    let header_size = u32_le(bytes, 16) as usize;
    if bytes.len() < header_size {
        return DataHeader::NeedMore;
    }
    let mut entries = Vec::new();
    let mut p = 20;
    while p + 12 <= header_size {
        let offset = u32_le(bytes, p) as u64;
        let size = u32_le(bytes, p + 4) as u64;
        let name_len = u32_le(bytes, p + 8) as usize;
        let name_end = p + 12 + name_len;
        if name_end > header_size {
            return DataHeader::NotContainer;
        }
        let name = String::from_utf8_lossy(&bytes[p + 12..name_end]).to_string();
        entries.push(RawEntry { name, offset, size });
        p = name_end;
    }
    DataHeader::Entries(entries)
}

fn u32_le(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

/// `UnityFS\0`, u32 format, `5.x.x\0`, then the Unity version, e.g. `2020.3.30f1\0`.
pub fn bundle_version(head: &[u8]) -> Option<String> {
    let rest = head.strip_prefix(b"UnityFS\0")?;
    let rest = rest.get(4..)?;
    let mut parts = rest.split(|b| *b == 0);
    parts.next()?;
    let version = parts.next()?;
    let ok = !version.is_empty() && version.iter().all(|b| b.is_ascii_graphic());
    ok.then(|| String::from_utf8_lossy(version).to_string())
}

/// Section sizes of a WebAssembly module, same-named sections added up.
pub fn wasm_sections(bytes: &[u8]) -> Vec<Entry> {
    const NAMES: [&str; 14] = [
        "custom", "type", "import", "function", "table", "memory", "global", "export", "start",
        "element", "code", "data", "datacount", "tag",
    ];
    if bytes.len() < 8 || &bytes[..4] != b"\0asm" {
        return Vec::new();
    }
    let mut out: Vec<Entry> = Vec::new();
    let mut p = 8;
    while p < bytes.len() {
        let id = bytes[p] as usize;
        p += 1;
        let Some((size, start)) = leb128(bytes, p) else { break };
        let end = start + size as usize;
        if end > bytes.len() {
            break;
        }
        let name = if id == 0 {
            match leb128(bytes, start) {
                Some((len, at)) if at + len as usize <= end => {
                    format!("custom:{}", String::from_utf8_lossy(&bytes[at..at + len as usize]))
                }
                _ => "custom".to_string(),
            }
        } else {
            NAMES.get(id).unwrap_or(&"unknown").to_string()
        };
        let size = (end - start) as u64;
        match out.iter_mut().find(|e| e.name == name) {
            Some(e) => e.size += size,
            None => out.push(Entry { name, size }),
        }
        p = end;
    }
    out.sort_by(|a, b| b.size.cmp(&a.size));
    out
}

fn leb128(bytes: &[u8], mut p: usize) -> Option<(u32, usize)> {
    let mut result: u32 = 0;
    let mut shift = 0;
    loop {
        let byte = *bytes.get(p)?;
        p += 1;
        result |= ((byte & 0x7f) as u32).checked_shl(shift)?;
        if byte & 0x80 == 0 {
            return Some((result, p));
        }
        shift += 7;
        if shift > 28 {
            return None;
        }
    }
}

/// index.html plus the template files players also load.
fn page_size(root: &Path) -> u64 {
    const PAGE_EXT: [&str; 12] = [
        "html", "css", "js", "ico", "png", "jpg", "jpeg", "gif", "svg", "webp", "json", "webmanifest",
    ];
    let mut total = folder_size(&root.join("TemplateData"), 4).0;
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            let path = entry.path();
            let ext = path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
            if path.is_file() && PAGE_EXT.contains(&ext.as_str()) {
                total += entry.metadata().map(|m| m.len()).unwrap_or(0);
            }
        }
    }
    total
}

fn folder_size(dir: &Path, depth: u32) -> (u64, u64) {
    let mut bytes = 0;
    let mut count = 0;
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_dir() {
                if depth > 0 {
                    let (b, c) = folder_size(&entry.path(), depth - 1);
                    bytes += b;
                    count += c;
                }
            } else {
                bytes += meta.len();
                count += 1;
            }
        }
    }
    (bytes, count)
}

fn mtime_ms(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn container(files: &[(&str, &[u8])]) -> Vec<u8> {
        let header_size: usize = 20 + files.iter().map(|(n, _)| 12 + n.len()).sum::<usize>();
        let mut out = b"UnityWebData1.0\0".to_vec();
        out.extend_from_slice(&(header_size as u32).to_le_bytes());
        let mut offset = header_size;
        for (name, body) in files {
            out.extend_from_slice(&(offset as u32).to_le_bytes());
            out.extend_from_slice(&(body.len() as u32).to_le_bytes());
            out.extend_from_slice(&(name.len() as u32).to_le_bytes());
            out.extend_from_slice(name.as_bytes());
            offset += body.len();
        }
        for (_, body) in files {
            out.extend_from_slice(body);
        }
        out
    }

    fn bundle() -> Vec<u8> {
        let mut b = b"UnityFS\0".to_vec();
        b.extend_from_slice(&7u32.to_be_bytes());
        b.extend_from_slice(b"5.x.x\0");
        b.extend_from_slice(b"6000.0.66f2\0");
        b.extend_from_slice(&[0u8; 200]);
        b
    }

    fn wasm() -> Vec<u8> {
        let mut w = b"\0asm\x01\0\0\0".to_vec();
        w.extend_from_slice(&[10, 4, 1, 2, 3, 4]); // code, 4 bytes
        w.extend_from_slice(&[0, 6, 4, b'n', b'a', b'm', b'e', 9]); // custom "name", 6 bytes
        w.extend_from_slice(&[11, 2, 0, 0]); // data, 2 bytes
        w
    }

    fn brotli(bytes: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        {
            let mut w = brotli::CompressorWriter::new(&mut out, 4096, 5, 22);
            w.write_all(bytes).unwrap();
        }
        out
    }

    fn gzip(bytes: &[u8]) -> Vec<u8> {
        let mut e = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        e.write_all(bytes).unwrap();
        e.finish().unwrap()
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("shrinkray-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("Build")).unwrap();
        dir
    }

    #[test]
    fn reads_the_data_file_table() {
        let bytes = container(&[("boot.config", b"abc"), ("data.unity3d", &bundle())]);
        let DataHeader::Entries(entries) = parse_data_header(&bytes) else { panic!("no entries") };
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].name, "boot.config");
        assert_eq!(entries[0].size, 3);
        assert_eq!(entries[1].name, "data.unity3d");
        assert!(matches!(parse_data_header(&bytes[..10]), DataHeader::NeedMore));
        assert!(matches!(parse_data_header(b"not a unity file"), DataHeader::NotContainer));
    }

    #[test]
    fn reads_the_unity_version() {
        assert_eq!(bundle_version(&bundle()).as_deref(), Some("6000.0.66f2"));
        assert_eq!(bundle_version(b"something else"), None);
    }

    #[test]
    fn reads_wasm_sections() {
        let sections = wasm_sections(&wasm());
        let get = |n: &str| sections.iter().find(|s| s.name == n).map(|s| s.size);
        assert_eq!(get("code"), Some(4));
        assert_eq!(get("custom:name"), Some(6));
        assert_eq!(get("data"), Some(2));
    }

    #[test]
    fn scans_a_brotli_build() {
        let dir = temp_dir("br");
        let big = vec![7u8; 300_000];
        let data = container(&[("boot.config", b"abc"), ("data.unity3d", &bundle()), ("resources.assets", &big)]);
        fs::write(dir.join("index.html"), "<html></html>").unwrap();
        fs::write(dir.join("Build/Game.loader.js"), "loader").unwrap();
        fs::write(dir.join("Build/Game.data.br"), brotli(&data)).unwrap();
        fs::write(dir.join("Build/Game.wasm.br"), brotli(&wasm())).unwrap();
        fs::write(dir.join("Build/Game.framework.js.br"), brotli(b"framework")).unwrap();

        let scan = scan(&dir).unwrap();
        assert_eq!(scan.name, "Game");
        assert_eq!(scan.unity_version.as_deref(), Some("6000.0.66f2"));
        assert_eq!(scan.page_bytes, 13);
        let data_file = scan.files.iter().find(|f| f.kind == Kind::Data).unwrap();
        assert_eq!(data_file.compression, Compression::Brotli);
        assert_eq!(data_file.unpacked, data.len() as u64);
        assert!(data_file.brotli_estimate.is_none());
        assert_eq!(scan.data_entries[0].name, "resources.assets");
        assert!(scan.wasm_sections.iter().any(|s| s.name == "custom:name"));
        assert!(scan.warnings.is_empty(), "{:?}", scan.warnings);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn scans_gzip_and_uncompressed_builds_with_an_estimate() {
        let dir = temp_dir("gz");
        let data = container(&[("data.unity3d", &bundle()), ("resources.assets", &vec![1u8; 200_000])]);
        fs::write(dir.join("Build/Game.loader.js"), "loader").unwrap();
        fs::write(dir.join("Build/Game.data.unityweb"), gzip(&data)).unwrap();
        fs::write(dir.join("Build/Game.wasm"), wasm()).unwrap();

        // Picking the Build folder itself works too.
        let scan = scan(&dir.join("Build")).unwrap();
        let data_file = scan.files.iter().find(|f| f.kind == Kind::Data).unwrap();
        assert_eq!(data_file.compression, Compression::Gzip);
        assert!(data_file.fallback);
        assert_eq!(data_file.unpacked, data.len() as u64);
        assert!(data_file.brotli_estimate.unwrap() < data_file.shipped);
        let code = scan.files.iter().find(|f| f.kind == Kind::Code).unwrap();
        assert_eq!(code.compression, Compression::None);
        assert!(code.brotli_estimate.is_some());
        assert_eq!(scan.page_bytes, 0);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn says_so_when_there_is_no_build() {
        let dir = temp_dir("empty");
        assert!(scan(&dir).unwrap_err().contains("No Unity WebGL build"));
        fs::remove_dir_all(&dir).unwrap();
    }
}
