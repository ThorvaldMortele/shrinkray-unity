import { describe, expect, it } from 'vitest';
import { markdown } from './markdown';
import { buildFixes } from './rules';
import type { BuildScan } from './types';

const MB = 1024 * 1024;

const scan: BuildScan = {
  root: 'C:\\Games\\Skyline\\Build',
  buildDir: 'C:\\Games\\Skyline\\Build\\Build',
  name: 'Build',
  unityVersion: '6000.0.44f1',
  builtAt: Date.UTC(2026, 11, 20, 12),
  files: [
    { name: 'Build.loader.js', kind: 'loader', compression: 'none', fallback: false, shipped: 26_000, unpacked: 26_000, brotliEstimate: null },
    { name: 'Build.wasm', kind: 'code', compression: 'none', fallback: false, shipped: 40 * MB, unpacked: 40 * MB, brotliEstimate: 8 * MB },
    { name: 'Build.data', kind: 'data', compression: 'none', fallback: false, shipped: 12 * MB, unpacked: 12 * MB, brotliEstimate: 5 * MB },
  ],
  dataEntries: [],
  wasmSections: [],
  pageBytes: 20_000,
  streamingBytes: 2 * MB,
  streamingFiles: 3,
  warnings: [],
};

describe('markdown', () => {
  it('writes a shareable report', () => {
    const md = markdown(scan, null, buildFixes(scan, null), null);
    expect(md).toMatch(/^# Skyline: 52\.0 MB download/);
    expect(md).toContain('| Build.wasm | 40.0 MB | 40.0 MB |');
    expect(md).toContain('1. **Turn on Brotli compression**: saves about 39.0 MB');
    expect(md).toContain('StreamingAssets: 2.0 MB in 3 files');
  });
});
