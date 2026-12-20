import { describe, expect, it } from 'vitest';
import type { BuildReport } from './report';
import { buildFixes, compressionLabel, displayName, downloadSize, rank, unityVersion, type Fix } from './rules';
import type { BuildFile, BuildScan } from './types';

const MB = 1024 * 1024;

function file(kind: BuildFile['kind'], shipped: number, extra: Partial<BuildFile> = {}): BuildFile {
  const ext = { loader: '.loader.js', framework: '.framework.js.br', code: '.wasm.br', data: '.data.br', symbols: '.symbols.json', other: '.txt' }[kind];
  return { name: `Game${ext}`, kind, compression: 'brotli', fallback: false, shipped, unpacked: shipped * 3, brotliEstimate: null, ...extra };
}

function scan(files: BuildFile[], extra: Partial<BuildScan> = {}): BuildScan {
  return {
    root: 'C:/Builds/Game',
    buildDir: 'C:/Builds/Game/Build',
    name: 'Game',
    unityVersion: '6000.0.66f2',
    builtAt: 1,
    files,
    dataEntries: [],
    wasmSections: [],
    pageBytes: 10_000,
    streamingBytes: 0,
    streamingFiles: 0,
    warnings: [],
    ...extra,
  };
}

const ids = (fixes: Fix[]) => fixes.map((f) => f.id);

describe('buildFixes', () => {
  it('measures the saving from turning on Brotli', () => {
    const s = scan([
      file('loader', 20_000, { compression: 'none' }),
      file('code', 20 * MB, { name: 'Game.wasm', compression: 'none', unpacked: 20 * MB, brotliEstimate: 5 * MB }),
      file('data', 10 * MB, { name: 'Game.data', compression: 'none', unpacked: 10 * MB, brotliEstimate: 4 * MB }),
    ]);
    const fixes = buildFixes(s, null);
    expect(fixes[0]!.id).toBe('compression-off');
    expect(fixes[0]!.saving).toBe(21 * MB);
    expect(compressionLabel(s)).toBe('Uncompressed');
    expect(ids(fixes)).not.toContain('host-headers');
  });

  it('suggests Brotli over Gzip only when it is measurably smaller', () => {
    const gz = (estimate: number) => scan([file('data', 10 * MB, { compression: 'gzip', brotliEstimate: estimate })]);
    expect(ids(buildFixes(gz(8 * MB), null))).toContain('gzip');
    expect(ids(buildFixes(gz(9.9 * MB), null))).not.toContain('gzip');
  });

  it('flags debug info in the wasm with a saving scaled to the compression', () => {
    const s = scan([file('code', 2 * MB, { unpacked: 8 * MB })], {
      wasmSections: [
        { name: 'code', size: 6 * MB },
        { name: 'custom:name', size: 2 * MB },
      ],
    });
    const fix = buildFixes(s, null).find((f) => f.id === 'wasm-debug')!;
    expect(fix.saving).toBe(0.5 * MB);
  });

  it('names the right code settings for the Unity version', () => {
    const big = (v: string) => buildFixes(scan([file('code', 5 * MB)], { unityVersion: v }), null).find((f) => f.id === 'code')!;
    expect(big('6000.0.66f2').where.join()).toContain('Code Optimization');
    expect(big('2021.3.1f1').where.join()).toContain('IL2CPP Code Generation');
    expect(big('2020.3.30f1').where.join()).not.toMatch(/Code Optimization|IL2CPP Code Generation/);
  });

  it('asks to check host headers for compressed builds without fallback', () => {
    expect(ids(buildFixes(scan([file('data', MB), file('code', MB)]), null))).toContain('host-headers');
    expect(ids(buildFixes(scan([file('data', MB, { fallback: true })]), null))).not.toContain('host-headers');
  });

  it('turns the build report into per-asset fixes, skipping built-in assets', () => {
    const report: BuildReport = {
      categories: [
        { name: 'Textures', size: 20 * MB },
        { name: 'Shaders', size: 3 * MB },
      ],
      totalUserAssets: 23 * MB,
      completeBuildSize: null,
      assets: [
        { path: 'Assets/Sky/Front.png', size: 4 * MB, type: 'texture', builtIn: false },
        { path: 'Assets/UI/Resources/Big.png', size: 2 * MB, type: 'texture', builtIn: false },
        { path: 'Built-in Texture2D: Splash Screen Unity Logo', size: 2.7 * MB, type: 'texture', builtIn: true },
        { path: 'Assets/Video/intro.mp4', size: 5 * MB, type: 'video', builtIn: false },
      ],
    };
    const fixes = buildFixes(scan([file('data', 10 * MB)]), report);
    const textures = fixes.find((f) => f.id === 'textures')!;
    expect(textures.items.map((i) => i.label)).toEqual(['Assets/Sky/Front.png', 'Assets/UI/Resources/Big.png']);
    expect(textures.where.join()).toContain('Web tab');
    expect(ids(fixes)).toEqual(expect.arrayContaining(['video', 'resources', 'shaders', 'splash']));
    expect(ids(buildFixes(scan([file('data', 10 * MB)], { unityVersion: '2022.3.0f1' }), report))).not.toContain('splash');
  });
});

describe('helpers', () => {
  it('counts what players download, not symbols', () => {
    const s = scan([file('loader', 100), file('data', 1000), file('symbols', 5000)]);
    expect(downloadSize(s)).toBe(100 + 1000 + 10_000);
  });

  it('names the build after its project folder when Unity called it Build', () => {
    expect(displayName(scan([], { name: 'Build', root: 'C:\\Users\\me\\Documents\\GMTKJam2025\\Build' }))).toBe('GMTKJam2025');
    expect(displayName(scan([], { name: 'webversiongoatv4', root: 'C:/x/webversiongoatv4' }))).toBe('webversiongoatv4');
  });

  it('parses Unity versions', () => {
    expect(unityVersion('2020.3.30f1')).toEqual([2020, 3]);
    expect(unityVersion('6000.0.66f2')).toEqual([6000, 0]);
    expect(unityVersion(null)).toBeNull();
  });

  it('ranks measured savings first and checks last', () => {
    const base = { why: '', where: [], stakeLabel: '', items: [] };
    const ranked = rank([
      { ...base, id: 'check', level: 'check', title: '', stake: 99 * MB, saving: null },
      { ...base, id: 'small', level: 'fix', title: '', stake: 2 * MB, saving: null },
      { ...base, id: 'measured', level: 'fix', title: '', stake: 3 * MB, saving: 3 * MB },
    ]);
    expect(ids(ranked)).toEqual(['measured', 'small', 'check']);
  });
});
