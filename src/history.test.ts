import { describe, expect, it } from 'vitest';
import { budget, compare, record, recentFolders, rememberFolder, setBudget, snapshot, type Store } from './history';
import type { BuildScan } from './types';

function memoryStore(): Store {
  const map = new Map<string, string>();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v) };
}

function scan(builtAt: number, dataSize: number, texture = 0): BuildScan {
  return {
    root: 'C:/b',
    buildDir: 'C:/b/Build',
    name: 'Game',
    unityVersion: null,
    builtAt,
    files: [
      { name: 'Game.data.br', kind: 'data', compression: 'brotli', fallback: false, shipped: dataSize, unpacked: dataSize * 2, brotliEstimate: null },
      { name: 'Game.wasm.br', kind: 'code', compression: 'brotli', fallback: false, shipped: 4_000_000, unpacked: 20_000_000, brotliEstimate: null },
    ],
    dataEntries: [{ name: 'data.unity3d', size: dataSize * 2 - texture }],
    wasmSections: [],
    pageBytes: 0,
    streamingBytes: 0,
    streamingFiles: 0,
    warnings: [],
  };
}

describe('history', () => {
  it('compares a new build with the one before, not with itself', () => {
    const store = memoryStore();
    expect(record(store, 'C:/b/Build', snapshot(scan(1, 10_000_000), null))).toBeNull();
    // Re-scanning the same build replaces its entry.
    expect(record(store, 'C:/b/Build', snapshot(scan(1, 10_000_000), null))).toBeNull();
    const previous = record(store, 'C:/b/Build', snapshot(scan(2, 6_000_000), null))!;
    expect(previous.builtAt).toBe(1);

    const result = compare(previous, snapshot(scan(2, 6_000_000), null));
    expect(result.download.delta).toBe(-4_000_000);
    expect(result.changes[0]).toMatchObject({ label: '.data: data.unity3d', delta: -8_000_000 });
    expect(result.changes.find((c) => c.label.startsWith('Code'))).toBeUndefined();
  });

  it('keeps recent folders unique, newest first', () => {
    const store = memoryStore();
    rememberFolder(store, 'C:/a');
    rememberFolder(store, 'C:/b');
    rememberFolder(store, 'c:/A');
    expect(recentFolders(store)).toEqual(['c:/A', 'C:/b']);
  });

  it('stores the budget', () => {
    const store = memoryStore();
    expect(budget(store)).toBeNull();
    setBudget(store, 30);
    expect(budget(store)).toBe(30);
    setBudget(store, null);
    expect(budget(store)).toBeNull();
  });
});
