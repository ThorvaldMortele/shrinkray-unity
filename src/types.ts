// Mirrors the structs in src-tauri/src/scan.rs and editor_log.rs.

export type Compression = 'brotli' | 'gzip' | 'none';
export type FileKind = 'loader' | 'framework' | 'code' | 'data' | 'symbols' | 'other';

export interface BuildFile {
  name: string;
  kind: FileKind;
  compression: Compression;
  /** Named `.unityweb`: built with Decompression Fallback. */
  fallback: boolean;
  shipped: number;
  unpacked: number;
  /** Size at a fast Brotli setting, for files not already Brotli-compressed. */
  brotliEstimate: number | null;
}

export interface Entry {
  name: string;
  size: number;
}

export interface BuildScan {
  root: string;
  buildDir: string;
  name: string;
  unityVersion: string | null;
  builtAt: number;
  files: BuildFile[];
  dataEntries: Entry[];
  wasmSections: Entry[];
  pageBytes: number;
  streamingBytes: number;
  streamingFiles: number;
  warnings: string[];
}

export interface LogRead {
  path: string;
  modifiedAt: number;
  report: string | null;
  /** The platform the report was built for, as the log names it: "WebGL", "Win", "Android"… */
  reportPlatform: string | null;
  unityVersion: string | null;
  /** The Unity project the log belongs to. */
  projectPath: string | null;
}

/** A Unity project Shrinkray can change and rebuild. Mirrors ProjectInfo in unity.rs. */
export interface ProjectInfo {
  path: string;
  /** From ProjectSettings/ProjectVersion.txt. */
  unityVersion: string | null;
  /** The Unity editor that will build it. */
  editor: string | null;
  editorHasWebgl: boolean;
  /** The project is open in the Unity Editor. */
  isOpen: boolean;
  /** Why Shrinkray can't build it yet. */
  problem: string | null;
}

export interface RunStarted {
  logPath: string;
  outputPath: string | null;
}

/** Written by the editor script (ShrinkrayRunner.cs). */
export interface RunResult {
  ok: boolean;
  error: string;
  applied: string[];
  skipped: string[];
  outputPath: string;
  unityVersion: string;
  buildSeconds: number;
  undoPath: string;
}

/** Sent when Unity exits. Mirrors RunOutcome in unity.rs. */
export interface RunOutcome {
  ok: boolean;
  cancelled: boolean;
  error: string | null;
  result: RunResult | null;
  logPath: string;
  outputPath: string | null;
}
