// Turns a scanned build (and Unity's build report, when there is one) into a ranked list
// of fixes. Every number shown comes from the build itself; savings are only claimed where
// they can be measured (compression, debug info) and labelled as estimates.

import { bytes } from './format';
import type { Asset, AssetType, BuildReport } from './report';
import type { BuildFile, BuildScan } from './types';

export interface FixItem {
  label: string;
  size: number;
  /** The asset's project path, for items from Unity's build report. */
  path?: string;
}

export interface Fix {
  id: string;
  /** fix: likely to shrink the build. check: worth verifying, may be fine. */
  level: 'fix' | 'check';
  title: string;
  why: string;
  /** Where the setting lives in Unity. */
  where: string[];
  /** Bytes this concerns. */
  stake: number;
  stakeLabel: string;
  /** Estimated bytes saved from the download, when it can be measured. */
  saving: number | null;
  items: FixItem[];
}

const KB = 1024;
const MB = 1024 * 1024;

export const THRESHOLDS = {
  codeShipped: 3 * MB,
  textureItem: 512 * KB,
  textureTotal: 2 * MB,
  audioItem: 256 * KB,
  audioTotal: 1 * MB,
  fontItem: 256 * KB,
  fontTotal: 512 * KB,
  resourcesTotal: 1 * MB,
  shaders: 2 * MB,
  meshes: 4 * MB,
  animations: 2 * MB,
  gzipGain: 0.03,
} as const;

/** What a player's browser fetches before the game starts. */
export const DOWNLOAD_KINDS = new Set(['loader', 'framework', 'code', 'data']);

export function downloadSize(scan: BuildScan): number {
  return scan.files.filter((f) => DOWNLOAD_KINDS.has(f.kind)).reduce((s, f) => s + f.shipped, 0) + scan.pageBytes;
}

export function unpackedSize(scan: BuildScan): number {
  return scan.files.filter((f) => DOWNLOAD_KINDS.has(f.kind)).reduce((s, f) => s + f.unpacked, 0) + scan.pageBytes;
}

/** "Build" is Unity's default file name; then the project's folder name says more. */
export function displayName(scan: BuildScan): string {
  const generic = /^(build|builds|webgl|web|bin|out|dist|release|export)$/i;
  if (scan.name && !generic.test(scan.name)) return scan.name;
  const parts = scan.root.split(/[\\/]/).filter(Boolean);
  for (let i = parts.length - 1; i > 0; i--) if (!generic.test(parts[i]!)) return parts[i]!;
  return scan.name || 'Unity WebGL build';
}

export function compressionLabel(scan: BuildScan): string {
  const packed = scan.files.filter((f) => f.kind === 'data' || f.kind === 'code' || f.kind === 'framework');
  const kinds = new Set(packed.map((f) => f.compression));
  const name = kinds.size > 1 ? 'Mixed compression' : kinds.has('brotli') ? 'Brotli' : kinds.has('gzip') ? 'Gzip' : 'Uncompressed';
  return packed.some((f) => f.fallback) ? `${name} with Decompression Fallback` : name;
}

/** "2020.3.30f1" → [2020, 3]; Unity 6 is 6000.x. */
export function unityVersion(v: string | null | undefined): [number, number] | null {
  const m = /^(\d+)\.(\d+)/.exec(v ?? '');
  return m ? [Number(m[1]), Number(m[2])] : null;
}

function atLeast(v: [number, number] | null, major: number, minor: number): boolean {
  return !!v && (v[0] > major || (v[0] === major && v[1] >= minor));
}

export function buildFixes(scan: BuildScan, report: BuildReport | null): Fix[] {
  const version = unityVersion(scan.unityVersion);
  const platformTab = atLeast(version, 6000, 0) ? 'Web' : 'WebGL';
  const fixes: Fix[] = [];
  const packed = scan.files.filter((f) => f.kind === 'framework' || f.kind === 'code' || f.kind === 'data');
  const code = scan.files.find((f) => f.kind === 'code');
  const framework = scan.files.find((f) => f.kind === 'framework');

  // Compression off.
  const raw = packed.filter((f) => f.compression === 'none');
  if (raw.length) {
    const saving = sumSaving(raw);
    fixes.push({
      id: 'compression-off',
      level: 'fix',
      title: 'Turn on Brotli compression',
      why:
        `${raw.map((f) => f.name).join(', ')} ${raw.length === 1 ? 'ships' : 'ship'} uncompressed. ` +
        'The saving is estimated with a fast Brotli setting; Unity’s own usually does a bit better. ' +
        'If your host doesn’t send Content-Encoding headers, also turn on Decompression Fallback.',
      where: ['Player Settings → Publishing Settings → Compression Format: Brotli'],
      stake: raw.reduce((s, f) => s + f.shipped, 0),
      stakeLabel: 'of the download',
      saving,
      items: raw.map((f) => ({ label: `${f.name} → about ${bytes(f.brotliEstimate ?? f.shipped)}`, size: f.shipped })),
    });
  }

  // Gzip instead of Brotli.
  const gz = packed.filter((f) => f.compression === 'gzip');
  const gzSaving = sumSaving(gz);
  const gzShipped = gz.reduce((s, f) => s + f.shipped, 0);
  if (gz.length && gzSaving > gzShipped * THRESHOLDS.gzipGain) {
    fixes.push({
      id: 'gzip',
      level: 'fix',
      title: 'Switch from Gzip to Brotli',
      why: 'Brotli packs the same build smaller than Gzip. Browsers only decode Brotli over HTTPS, which game portals use.',
      where: ['Player Settings → Publishing Settings → Compression Format: Brotli'],
      stake: gzShipped,
      stakeLabel: 'of the download',
      saving: gzSaving,
      items: gz.map((f) => ({ label: `${f.name} → about ${bytes(f.brotliEstimate ?? f.shipped)}`, size: f.shipped })),
    });
  }

  // Debug info inside the wasm.
  const debug = scan.wasmSections.filter((s) => s.name === 'custom:name' || s.name.startsWith('custom:.debug'));
  if (code && debug.length) {
    const unpacked = debug.reduce((s, d) => s + d.size, 0);
    const ratio = code.unpacked > 0 ? code.shipped / code.unpacked : 1;
    fixes.push({
      id: 'wasm-debug',
      level: 'fix',
      title: 'Leave debug info out of the .wasm',
      why:
        `The .wasm carries ${bytes(unpacked)} of function names or debug data. A Development Build or embedded debug symbols add it; players don’t need it.`,
      where: [
        'Build Settings → Development Build: off',
        'Player Settings → Publishing Settings → Debug Symbols: Off or External',
      ],
      stake: unpacked,
      stakeLabel: 'inside the unpacked .wasm',
      saving: Math.round(unpacked * ratio),
      items: debug.map((d) => ({ label: d.name.replace('custom:', 'section ') , size: d.size })),
    });
  }

  // Code size.
  const codeShipped = (code?.shipped ?? 0) + (framework?.shipped ?? 0);
  if (codeShipped > THRESHOLDS.codeShipped) {
    const metadata = scan.dataEntries.find((e) => e.name.endsWith('global-metadata.dat'));
    const where = [
      'Player Settings → Other Settings → Managed Stripping Level: High (test the build after; a link.xml keeps what reflection needs)',
      'Package Manager → Built-in: disable modules you don’t use (Physics, AI, Terrain, Video, …)',
      'Player Settings → Publishing Settings → Enable Exceptions: None saves more if you don’t rely on catching exceptions',
    ];
    if (atLeast(version, 2022, 2)) where.splice(1, 0, 'Build Settings → Code Optimization: Disk Size with LTO');
    else if (atLeast(version, 2021, 2)) where.splice(1, 0, 'Player Settings → IL2CPP Code Generation: Faster (smaller) builds');
    const items: FixItem[] = [];
    if (code) items.push({ label: `${code.name} (${bytes(code.unpacked)} unpacked)`, size: code.shipped });
    if (framework) items.push({ label: framework.name, size: framework.shipped });
    if (metadata) items.push({ label: `${metadata.name} inside the .data (unpacked)`, size: metadata.size });
    fixes.push({
      id: 'code',
      level: 'fix',
      title: 'Strip unused code',
      why:
        'The .wasm holds your scripts, the code of every package you use and the engine modules. ' +
        'Stripping removes what the build never calls.',
      where,
      stake: codeShipped,
      stakeLabel: 'of the download',
      saving: null,
      items,
    });
  }

  if (report) fixes.push(...reportFixes(report, platformTab, version));

  // Symbols file.
  for (const f of scan.files.filter((f) => f.kind === 'symbols')) {
    fixes.push({
      id: 'symbols',
      level: 'check',
      title: 'Leave the symbols file out of uploads',
      why: `${f.name} isn’t downloaded by players, but it makes the folder you upload ${bytes(f.shipped)} bigger.`,
      where: ['Delete it from the copy you upload, or set Debug Symbols: Off'],
      stake: f.shipped,
      stakeLabel: 'of the upload',
      saving: null,
      items: [],
    });
  }

  // Host headers.
  const compressedNoFallback = packed.filter((f) => f.compression !== 'none' && !f.fallback);
  if (compressedNoFallback.length && compressedNoFallback.length === packed.length) {
    const encoding = compressedNoFallback.every((f) => f.compression === 'brotli') ? 'br' : 'gzip';
    fixes.push({
      id: 'host-headers',
      level: 'check',
      title: 'Check that your host sends Content-Encoding',
      why:
        `The build is compressed without Decompression Fallback. That loads fastest, but only if the server sends ` +
        `“Content-Encoding: ${encoding}” for these files. If the game won’t load on your host, turn on Decompression Fallback.`,
      where: ['Player Settings → Publishing Settings → Decompression Fallback'],
      stake: 0,
      stakeLabel: '',
      saving: null,
      items: [],
    });
  }

  return rank(fixes);
}

function reportFixes(report: BuildReport, tab: string, version: [number, number] | null): Fix[] {
  const fixes: Fix[] = [];
  const own = report.assets.filter((a) => !a.builtIn);
  const category = (name: string) => report.categories.find((c) => c.name.toLowerCase() === name)?.size ?? 0;
  const pick = (type: AssetType, min: number) => own.filter((a) => a.type === type && a.size >= min);
  const total = (assets: Asset[]) => assets.reduce((s, a) => s + a.size, 0);
  const items = (assets: Asset[]) => assets.map((a) => ({ label: a.path, size: a.size, path: a.path }));
  const uncompressed = 'uncompressed in the build';

  const textures = pick('texture', THRESHOLDS.textureItem);
  if (total(textures) >= THRESHOLDS.textureTotal) {
    fixes.push({
      id: 'textures',
      level: 'fix',
      title: 'Shrink the biggest textures',
      why:
        `${textures.length} texture${textures.length === 1 ? '' : 's'} over ${bytes(THRESHOLDS.textureItem)} each. ` +
        'Usual causes: textures larger than they ever appear on screen, uncompressed formats, and no Crunch.',
      where: [
        `Texture Inspector → ${tab} tab → Override for ${tab}: Max Size 1024 or 2048`,
        'Same tab: a compressed Format (DXT/ASTC) and Use Crunch Compression',
      ],
      stake: total(textures),
      stakeLabel: uncompressed,
      saving: null,
      items: items(textures),
    });
  }

  const audio = pick('audio', THRESHOLDS.audioItem);
  if (total(audio) >= THRESHOLDS.audioTotal) {
    fixes.push({
      id: 'audio',
      level: 'fix',
      title: 'Compress the biggest audio clips',
      why: 'Music and long ambience loops are usually the biggest audio in a build.',
      where: [
        'Audio Clip Inspector → Default: lower Quality (Unity has no WebGL-only audio settings)',
        'Force To Mono for sound effects; Override Sample Rate (22050 Hz) where nobody will hear the difference',
      ],
      stake: total(audio),
      stakeLabel: uncompressed,
      saving: null,
      items: items(audio),
    });
  }

  const video = own.filter((a) => a.type === 'video');
  if (video.length) {
    fixes.push({
      id: 'video',
      level: 'fix',
      title: 'Stream videos instead of building them in',
      why: 'These videos are packed into the first download. From StreamingAssets they load only when they play.',
      where: ['Move the files to Assets/StreamingAssets', 'Video Player → Source: URL'],
      stake: total(video),
      stakeLabel: uncompressed,
      saving: null,
      items: items(video),
    });
  }

  const fonts = pick('font', THRESHOLDS.fontItem);
  if (total(fonts) >= THRESHOLDS.fontTotal) {
    fixes.push({
      id: 'fonts',
      level: 'fix',
      title: 'Trim fonts and font atlases',
      why: 'Full fonts with every glyph (CJK especially) and big TextMeshPro atlases add up fast.',
      where: [
        'TextMeshPro → Font Asset Creator: a smaller Atlas Resolution and only the characters you use',
        'Remove fallback fonts and legacy Text fonts you don’t need',
      ],
      stake: total(fonts),
      stakeLabel: uncompressed,
      saving: null,
      items: items(fonts),
    });
  }

  const resources = own.filter((a) => /(^|\/)Resources\//.test(a.path));
  if (total(resources) >= THRESHOLDS.resourcesTotal) {
    fixes.push({
      id: 'resources',
      level: 'fix',
      title: 'Check what’s in Resources folders',
      why: 'Unity builds in everything inside a Resources folder, whether anything loads it or not.',
      where: [
        'Move what you never load with Resources.Load out of Resources folders',
        'Or load it on demand with Addressables',
      ],
      stake: total(resources),
      stakeLabel: uncompressed,
      saving: null,
      items: items(resources.slice(0, 40)),
    });
  }

  const shaders = category('shaders');
  if (shaders >= THRESHOLDS.shaders) {
    fixes.push({
      id: 'shaders',
      level: 'fix',
      title: 'Strip shader variants',
      why: 'Shader size is mostly variants: one compiled copy per combination of features, most of which a game never uses.',
      where: [
        'Project Settings → Graphics: remove unused shaders from Always Included Shaders, and use Shader Stripping',
        'URP/HDRP asset: turn off features you don’t use',
      ],
      stake: shaders,
      stakeLabel: uncompressed,
      saving: null,
      items: items(pick('shader', 256 * KB)),
    });
  }

  const meshes = category('meshes');
  if (meshes >= THRESHOLDS.meshes) {
    fixes.push({
      id: 'meshes',
      level: 'fix',
      title: 'Compress meshes',
      why: 'Mesh data compresses well, and Read/Write keeps an extra copy in memory.',
      where: ['Model Import Settings → Mesh Compression: Medium or High', 'Same tab: Read/Write off, and skip normals or tangents you don’t need'],
      stake: meshes,
      stakeLabel: uncompressed,
      saving: null,
      items: items(pick('mesh', 512 * KB)),
    });
  }

  const animations = category('animations');
  if (animations >= THRESHOLDS.animations) {
    fixes.push({
      id: 'animations',
      level: 'fix',
      title: 'Compress animations',
      why: 'Uncompressed or keyframe-reduced-only clips take far more room than they need.',
      where: ['Model Import Settings → Animation → Anim. Compression: Optimal'],
      stake: animations,
      stakeLabel: uncompressed,
      saving: null,
      items: items(pick('animation', 256 * KB)),
    });
  }

  const splash = report.assets.find((a) => /^built-in texture2d: splash screen/i.test(a.path));
  if (splash && atLeast(version, 6000, 0)) {
    fixes.push({
      id: 'splash',
      level: 'check',
      title: 'Turn off the splash screen if you don’t need it',
      why: 'The Unity splash logo ships with the build. Unity 6 lets every plan turn the splash screen off.',
      where: ['Player Settings → Splash Image → Show Splash Screen: off'],
      stake: splash.size,
      stakeLabel: uncompressed,
      saving: null,
      items: [],
    });
  }

  return fixes;
}

function sumSaving(files: BuildFile[]): number {
  return files.reduce((s, f) => s + Math.max(0, f.shipped - (f.brotliEstimate ?? f.shipped)), 0);
}

/** Measured savings first, then the most bytes at stake; checks last. */
export function rank(fixes: Fix[]): Fix[] {
  return [...fixes].sort((a, b) => {
    if (a.level !== b.level) return a.level === 'fix' ? -1 : 1;
    return (b.saving ?? b.stake * 0.5) - (a.saving ?? a.stake * 0.5);
  });
}
