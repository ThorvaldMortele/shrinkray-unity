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
}
