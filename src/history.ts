// Remembers earlier scans of each build folder, so a new build can be compared with the last
// one. Stored in the app's own WebView storage; nothing leaves the computer.

import type { BuildReport } from './report';
import { downloadSize, unpackedSize } from './rules';
import type { BuildScan, Entry, FileKind } from './types';

export interface Snapshot {
  builtAt: number;
  scannedAt: number;
  download: number;
  unpacked: number;
  files: { kind: FileKind; name: string; shipped: number; unpacked: number }[];
  pageBytes: number;
  dataEntries: Entry[];
  categories: Entry[] | null;
}

export interface Change {
  label: string;
  before: number;
  after: number;
  delta: number;
}

export interface Comparison {
  previous: Snapshot;
  download: Change;
  unpacked: Change;
  changes: Change[];
}

const KEEP = 30;
const MIN_CHANGE = 1024;

export function snapshot(scan: BuildScan, report: BuildReport | null, now = Date.now()): Snapshot {
  return {
    builtAt: scan.builtAt,
    scannedAt: now,
    download: downloadSize(scan),
    unpacked: unpackedSize(scan),
    files: scan.files.map(({ kind, name, shipped, unpacked }) => ({ kind, name, shipped, unpacked })),
    pageBytes: scan.pageBytes,
    dataEntries: scan.dataEntries.slice(0, 50),
    categories: report?.categories ?? null,
  };
}

const KIND_LABEL: Record<FileKind, string> = {
  loader: 'Loader',
  framework: 'Framework (.js)',
  code: 'Code (.wasm)',
  data: 'Data (.data)',
  symbols: 'Symbols',
  other: 'Other',
};

export function compare(previous: Snapshot, current: Snapshot): Comparison {
  const changes: Change[] = [];
  const add = (label: string, before: number, after: number) => {
    if (Math.abs(after - before) >= MIN_CHANGE) changes.push({ label, before, after, delta: after - before });
  };
  const byKind = (s: Snapshot, kind: FileKind) => s.files.filter((f) => f.kind === kind).reduce((t, f) => t + f.shipped, 0);
  for (const kind of ['code', 'data', 'framework', 'loader'] as FileKind[]) {
    add(`${KIND_LABEL[kind]}, download`, byKind(previous, kind), byKind(current, kind));
  }
  add('Page and template', previous.pageBytes, current.pageBytes);

  const names = new Set([...previous.dataEntries, ...current.dataEntries].map((e) => e.name));
  const size = (list: Entry[], name: string) => list.find((e) => e.name === name)?.size ?? 0;
  for (const name of names) add(`.data: ${name}`, size(previous.dataEntries, name), size(current.dataEntries, name));

  if (previous.categories && current.categories) {
    const cats = new Set([...previous.categories, ...current.categories].map((e) => e.name));
    for (const name of cats) add(`Report: ${name}`, size(previous.categories, name), size(current.categories, name));
  }

  changes.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  return {
    previous,
    download: { label: 'Download', before: previous.download, after: current.download, delta: current.download - previous.download },
    unpacked: { label: 'Unpacked', before: previous.unpacked, after: current.unpacked, delta: current.unpacked - previous.unpacked },
    changes,
  };
}

export interface Store {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** The same folder reached by a dialog or a drop can differ in slashes and case on Windows. */
const historyKey = (buildDir: string) => `shrinkray:history:${buildDir.replace(/\\/g, '/').toLowerCase()}`;

function read<T>(store: Store, key: string, fallback: T): T {
  try {
    const raw = store.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Saves this scan and returns the snapshot of the build before it. Re-scanning the same
 * build replaces its entry instead of comparing the build with itself.
 */
export function record(store: Store, buildDir: string, snap: Snapshot): Snapshot | null {
  const list = read<Snapshot[]>(store, historyKey(buildDir), []);
  if (list[0]?.builtAt === snap.builtAt) list[0] = snap;
  else list.unshift(snap);
  store.setItem(historyKey(buildDir), JSON.stringify(list.slice(0, KEEP)));
  return list[1] ?? null;
}

export function recentFolders(store: Store): string[] {
  return read<string[]>(store, 'shrinkray:recent', []);
}

export function rememberFolder(store: Store, folder: string): void {
  const list = recentFolders(store).filter((f) => f.toLowerCase() !== folder.toLowerCase());
  list.unshift(folder);
  store.setItem('shrinkray:recent', JSON.stringify(list.slice(0, 8)));
}

export function forgetFolder(store: Store, folder: string): void {
  const list = recentFolders(store).filter((f) => f.toLowerCase() !== folder.toLowerCase());
  store.setItem('shrinkray:recent', JSON.stringify(list));
}

export function budget(store: Store): number | null {
  const value = Number(store.getItem('shrinkray:budget-mb'));
  return Number.isFinite(value) && value > 0 ? value : null;
}

export function setBudget(store: Store, mb: number | null): void {
  store.setItem('shrinkray:budget-mb', mb && mb > 0 ? String(mb) : '');
}
