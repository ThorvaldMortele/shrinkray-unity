// Which fixes Shrinkray can apply to the Unity project, and the exact changes each one makes.
// The changes go to ShrinkrayRunner.cs (src-tauri/unity), which runs inside Unity in batch mode.
// Fonts, Resources folders, shaders and video need a person: moving or re-baking them can break
// a game, so they stay as advice.

import { unityVersion } from './rules';
import type { Fix } from './rules';

/** Player and build settings ShrinkrayRunner.cs knows how to read and set. */
export type PlayerSetting =
  | 'compressionFormat'
  | 'decompressionFallback'
  | 'development'
  | 'debugSymbols'
  | 'strippingLevel'
  | 'codeOptimization'
  | 'il2cppCodeGeneration'
  | 'exceptionSupport'
  | 'splashScreen';

/** One change, in the shape ShrinkrayRunner.cs reads (its Change class). */
export type Change =
  | { kind: 'player'; value: PlayerSetting; value2: string }
  /** number: WebGL Max Size (0 leaves it); flag: Crunch Compression. */
  | { kind: 'texture'; path: string; number: number; flag: boolean }
  /** number: quality in percent; flag: Force To Mono. Unity has no WebGL-only audio settings. */
  | { kind: 'audio'; path: string; number: number; flag: boolean }
  /** value: Mesh Compression (or ''); flag: turn Read/Write off; value2: animation compression (or ''). */
  | { kind: 'model'; path: string; value: string; flag: boolean; value2: string };

export interface Option {
  id: string;
  label: string;
  note?: string;
  /** Can break a game: it's off until the person turns it on. */
  risky?: boolean;
  default: boolean | string;
  /** For a choice; a checkbox otherwise. */
  choices?: { value: string; label: string }[];
}

export interface Plan {
  options: Option[];
  /** Per-asset fixes: which of the fix's items Shrinkray can change. */
  canChange?: (path: string) => boolean;
  changes: (opts: Record<string, boolean | string>, paths: string[]) => Change[];
}

/** What the person picked for one fix. */
export interface FixChoice {
  on: boolean;
  options: Record<string, boolean | string>;
  /** Items the person left out. */
  off: string[];
}

export type Selection = Record<string, FixChoice>;

const IMAGE = /\.(png|jpe?g|tga|psd|tiff?|bmp|exr|hdr|gif|iff|pict)$/i;
const SOUND = /\.(wav|mp3|ogg|aiff?|flac|mod|it|s3m|xm)$/i;
const MODEL = /\.(fbx|obj|blend|dae|3ds|max|mb|ma|dxf)$/i;

const player = (value: PlayerSetting, value2: string): Change => ({ kind: 'player', value, value2 });

/** How Shrinkray can apply a fix, or null when it has to be done by hand. */
export function planFor(fix: Fix, version: string | null): Plan | null {
  const v = unityVersion(version);
  const atLeast = (major: number, minor: number) => !v || v[0] > major || (v[0] === major && v[1] >= minor);
  switch (fix.id) {
    case 'compression-off':
      return {
        options: [
          {
            id: 'fallback',
            label: 'Turn on Decompression Fallback',
            note: 'loads on any host, even one that doesn’t send Content-Encoding headers',
            default: true,
          },
        ],
        changes: (o) => [
          player('compressionFormat', 'Brotli'),
          ...(o.fallback ? [player('decompressionFallback', 'True')] : []),
        ],
      };
    case 'gzip':
      return { options: [], changes: () => [player('compressionFormat', 'Brotli')] };
    case 'wasm-debug':
      return { options: [], changes: () => [player('development', 'False'), player('debugSymbols', 'Off')] };
    case 'code': {
      const options: Option[] = [];
      if (atLeast(2021, 2))
        options.push({
          id: 'size',
          label: 'Optimize the code for size',
          note: atLeast(2022, 2) ? 'Code Optimization: Disk Size with LTO. Builds take longer.' : 'IL2CPP Code Generation: Faster (smaller) builds',
          default: true,
        });
      options.push(
        {
          id: 'stripping',
          label: 'Managed Stripping Level: High',
          note: 'test the game after: code used only through reflection can be stripped',
          risky: true,
          default: false,
        },
        {
          id: 'exceptions',
          label: 'Enable Exceptions: None',
          note: 'an exception then stops the game instead of being caught',
          risky: true,
          default: false,
        },
      );
      return {
        options,
        changes: (o) => [
          ...(o.size ? [player('codeOptimization', 'DiskSizeLTO'), player('il2cppCodeGeneration', 'OptimizeSize')] : []),
          ...(o.stripping ? [player('strippingLevel', 'High')] : []),
          ...(o.exceptions ? [player('exceptionSupport', 'None')] : []),
        ],
      };
    }
    case 'textures':
      return {
        options: [
          {
            id: 'maxSize',
            label: 'Max Size for WebGL',
            default: '1024',
            choices: ['2048', '1024', '512'].map((s) => ({ value: s, label: s })),
          },
          {
            id: 'crunch',
            label: 'Use Crunch Compression',
            note: 'a much smaller download, slightly lower quality; uncompressed textures get compressed',
            default: false,
          },
        ],
        canChange: (path) => IMAGE.test(path),
        changes: (o, paths) => paths.map((path) => ({ kind: 'texture', path, number: Number(o.maxSize) || 0, flag: !!o.crunch })),
      };
    case 'audio':
      return {
        options: [
          {
            id: 'quality',
            label: 'Quality',
            note: 'Unity has no WebGL-only audio settings, so this changes the clips for every platform',
            default: '50',
            choices: ['70', '50', '30'].map((q) => ({ value: q, label: `${q}%` })),
          },
          { id: 'mono', label: 'Force To Mono', default: false },
        ],
        canChange: (path) => SOUND.test(path),
        changes: (o, paths) => paths.map((path) => ({ kind: 'audio', path, number: Number(o.quality) || 0, flag: !!o.mono })),
      };
    case 'meshes':
      return {
        options: [
          {
            id: 'compression',
            label: 'Mesh Compression',
            note: 'for every platform',
            default: 'Medium',
            choices: ['Low', 'Medium', 'High'].map((c) => ({ value: c, label: c })),
          },
          {
            id: 'readWrite',
            label: 'Turn Read/Write off',
            note: 'breaks scripts that read mesh data at runtime',
            risky: true,
            default: false,
          },
        ],
        canChange: (path) => MODEL.test(path),
        changes: (o, paths) =>
          paths.map((path) => ({ kind: 'model', path, value: String(o.compression ?? ''), flag: !!o.readWrite, value2: '' })),
      };
    case 'animations':
      return {
        options: [],
        canChange: (path) => MODEL.test(path),
        changes: (_o, paths) => paths.map((path) => ({ kind: 'model', path, value: '', flag: false, value2: 'Optimal' })),
      };
    case 'splash':
      return { options: [], changes: () => [player('splashScreen', 'False')] };
    case 'symbols':
      return { options: [], changes: () => [player('debugSymbols', 'Off')] };
    case 'host-headers':
      return { options: [], changes: () => [player('decompressionFallback', 'True')] };
    default:
      return null;
  }
}

/** A fresh choice for a fix: not picked yet, options at their defaults. */
export function defaultChoice(plan: Plan): FixChoice {
  return { on: false, options: Object.fromEntries(plan.options.map((o) => [o.id, o.default])), off: [] };
}

/** Item paths a fix's changes cover. */
export function pickedPaths(fix: Fix, plan: Plan, choice: FixChoice): string[] {
  if (!plan.canChange) return [];
  return fix.items.flatMap((i) => (i.path && plan.canChange!(i.path) && !choice.off.includes(i.path) ? [i.path] : []));
}

/** Every change the picked fixes make, merged: one change per setting and per asset. */
export function changesFor(fixes: Fix[], selection: Selection, version: string | null): Change[] {
  const players = new Map<PlayerSetting, Change>();
  const assets = new Map<string, Change>();
  for (const fix of fixes) {
    const choice = selection[fix.id];
    const plan = planFor(fix, version);
    if (!choice?.on || !plan) continue;
    for (const change of plan.changes(choice.options, pickedPaths(fix, plan, choice))) {
      if (change.kind === 'player') {
        players.set(change.value, change);
        continue;
      }
      const key = `${change.kind}:${change.path}`;
      const before = assets.get(key);
      // A model can be in both the meshes and the animations fix.
      if (before?.kind === 'model' && change.kind === 'model')
        assets.set(key, { ...before, value: change.value || before.value, flag: change.flag || before.flag, value2: change.value2 || before.value2 });
      else assets.set(key, change);
    }
  }
  return [...players.values(), ...assets.values()];
}

const SETTING_LABEL: Record<PlayerSetting, string> = {
  compressionFormat: 'Compression Format',
  decompressionFallback: 'Decompression Fallback',
  development: 'Development Build',
  debugSymbols: 'Debug Symbols',
  strippingLevel: 'Managed Stripping Level',
  codeOptimization: 'Code Optimization',
  il2cppCodeGeneration: 'IL2CPP Code Generation',
  exceptionSupport: 'Enable Exceptions',
  splashScreen: 'Show Splash Screen',
};

const VALUE_LABEL: Record<string, string> = {
  True: 'on',
  False: 'off',
  DiskSizeLTO: 'Disk Size with LTO',
  OptimizeSize: 'Faster (smaller) builds',
};

/** One line for the confirmation list. */
export function describe(change: Change): string {
  switch (change.kind) {
    case 'player':
      return `${SETTING_LABEL[change.value]}: ${VALUE_LABEL[change.value2] ?? change.value2}`;
    case 'texture':
      return [change.number ? `Max Size ${change.number}` : null, change.flag ? 'Crunch Compression' : null].filter(Boolean).join(', ');
    case 'audio':
      return [`quality ${change.number}%`, change.flag ? 'Force To Mono' : null].filter(Boolean).join(', ');
    case 'model':
      return [
        change.value ? `Mesh Compression ${change.value}` : null,
        change.flag ? 'Read/Write off' : null,
        change.value2 ? `Anim. Compression ${change.value2}` : null,
      ]
        .filter(Boolean)
        .join(', ');
  }
}
