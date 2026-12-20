import { describe as group, expect, it } from 'vitest';

import { changesFor, defaultChoice, describe, pickedPaths, planFor, type Selection } from './apply';
import type { Fix } from './rules';

function fix(id: string, paths: string[] = []): Fix {
  return {
    id,
    level: 'fix',
    title: id,
    why: '',
    where: [],
    stake: 0,
    stakeLabel: '',
    saving: null,
    items: paths.map((path) => ({ label: path, size: 1024, path })),
  };
}

/** Picks every fix with its default options. */
function pickAll(fixes: Fix[], version: string): Selection {
  const selection: Selection = {};
  for (const f of fixes) {
    const plan = planFor(f, version);
    if (plan) selection[f.id] = { ...defaultChoice(plan), on: true };
  }
  return selection;
}

group('planFor', () => {
  it('leaves fonts, Resources, shaders and video to the person', () => {
    for (const id of ['fonts', 'resources', 'shaders', 'video']) expect(planFor(fix(id), '6000.0.44f1')).toBeNull();
  });

  it('keeps the risky code options off until picked', () => {
    const plan = planFor(fix('code'), '6000.0.44f1')!;
    const choice = defaultChoice(plan);
    expect(choice.on).toBe(false);
    expect(choice.options).toEqual({ size: true, stripping: false, exceptions: false });
    expect(plan.options.filter((o) => o.risky).map((o) => o.id)).toEqual(['stripping', 'exceptions']);
  });

  it('offers code size settings only on versions that have them', () => {
    expect(planFor(fix('code'), '2020.3.30f1')!.options.map((o) => o.id)).toEqual(['stripping', 'exceptions']);
    expect(planFor(fix('code'), '2021.3.1f1')!.options[0]!.note).toContain('IL2CPP Code Generation');
    expect(planFor(fix('code'), '2022.3.1f1')!.options[0]!.note).toContain('Disk Size with LTO');
  });

  it('only changes files that have import settings', () => {
    const textures = fix('textures', ['Assets/a.png', 'Assets/Atlas.spriteatlas', 'Assets/b.PSD']);
    const plan = planFor(textures, '6000.0.44f1')!;
    expect(pickedPaths(textures, plan, defaultChoice(plan))).toEqual(['Assets/a.png', 'Assets/b.PSD']);
    expect(pickedPaths(textures, plan, { ...defaultChoice(plan), off: ['Assets/a.png'] })).toEqual(['Assets/b.PSD']);
  });
});

group('changesFor', () => {
  it('makes nothing for fixes that aren’t picked', () => {
    expect(changesFor([fix('gzip'), fix('textures', ['Assets/a.png'])], {}, '6000.0.44f1')).toEqual([]);
  });

  it('turns picked fixes into changes with their options', () => {
    const fixes = [fix('compression-off'), fix('wasm-debug'), fix('code'), fix('textures', ['Assets/a.png']), fix('audio', ['Assets/m.wav'])];
    const changes = changesFor(fixes, pickAll(fixes, '6000.0.44f1'), '6000.0.44f1');
    expect(changes).toEqual([
      { kind: 'player', value: 'compressionFormat', value2: 'Brotli' },
      { kind: 'player', value: 'decompressionFallback', value2: 'True' },
      { kind: 'player', value: 'development', value2: 'False' },
      { kind: 'player', value: 'debugSymbols', value2: 'Off' },
      { kind: 'player', value: 'codeOptimization', value2: 'DiskSizeLTO' },
      { kind: 'player', value: 'il2cppCodeGeneration', value2: 'OptimizeSize' },
      { kind: 'texture', path: 'Assets/a.png', number: 1024, flag: false },
      { kind: 'audio', path: 'Assets/m.wav', number: 50, flag: false },
    ]);
  });

  it('merges a setting two fixes both change, and a model both mesh fixes change', () => {
    const fixes = [fix('wasm-debug'), fix('symbols'), fix('meshes', ['Assets/Hero.fbx']), fix('animations', ['Assets/Hero.fbx', 'Assets/Run.anim'])];
    const changes = changesFor(fixes, pickAll(fixes, '6000.0.44f1'), '6000.0.44f1');
    expect(changes.filter((c) => c.kind === 'player' && c.value === 'debugSymbols')).toHaveLength(1);
    expect(changes.filter((c) => c.kind === 'model')).toEqual([
      { kind: 'model', path: 'Assets/Hero.fbx', value: 'Medium', flag: false, value2: 'Optimal' },
    ]);
  });

  it('leaves out an option the person turned off', () => {
    const fixes = [fix('compression-off')];
    const selection = pickAll(fixes, '6000.0.44f1');
    selection['compression-off']!.options.fallback = false;
    expect(changesFor(fixes, selection, '6000.0.44f1')).toEqual([{ kind: 'player', value: 'compressionFormat', value2: 'Brotli' }]);
  });
});

group('describe', () => {
  it('says each change in Unity’s words', () => {
    expect(describe({ kind: 'player', value: 'compressionFormat', value2: 'Brotli' })).toBe('Compression Format: Brotli');
    expect(describe({ kind: 'player', value: 'splashScreen', value2: 'False' })).toBe('Show Splash Screen: off');
    expect(describe({ kind: 'player', value: 'codeOptimization', value2: 'DiskSizeLTO' })).toBe('Code Optimization: Disk Size with LTO');
    expect(describe({ kind: 'texture', path: 'a.png', number: 1024, flag: true })).toBe('Max Size 1024, Crunch Compression');
    expect(describe({ kind: 'audio', path: 'm.wav', number: 50, flag: true })).toBe('quality 50%, Force To Mono');
    expect(describe({ kind: 'model', path: 'h.fbx', value: 'Medium', flag: true, value2: '' })).toBe('Mesh Compression Medium, Read/Write off');
  });
});
