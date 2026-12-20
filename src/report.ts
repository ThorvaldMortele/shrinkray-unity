// Parses the "Build Report" Unity writes to Editor.log after every build:
//
//   Build Report
//   Uncompressed usage by category (Percentages based on user generated assets only):
//   Textures               88.9 mb	 87.0%
//   ...
//   Total User Assets      102.2 mb	 100.0%
//   Complete build size    236.8 mb
//   Used Assets and files from the Resources folder, sorted by uncompressed size:
//    21.4 mb	 9.0% Assets/Art/Meshes/rescue_boat.glb
//   ...
//   -------------------------------------------------------------------------------
//
// All sizes are uncompressed, before the build's own compression.

import type { Entry } from './types';

export type AssetType =
  | 'texture'
  | 'audio'
  | 'video'
  | 'mesh'
  | 'font'
  | 'shader'
  | 'animation'
  | 'script'
  | 'material'
  | 'other';

export interface Asset {
  path: string;
  size: number;
  type: AssetType;
  /** Shipped by Unity itself (built-in resources, splash screen), not from the project. */
  builtIn: boolean;
}

export interface BuildReport {
  categories: Entry[];
  totalUserAssets: number | null;
  completeBuildSize: number | null;
  assets: Asset[];
}

const UNITS: Record<string, number> = { b: 1, byte: 1, bytes: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 };
const CATEGORY = /^([A-Za-z][A-Za-z ]*?)\s+([\d.]+)\s*(kb|mb|gb|bytes?|b)\b/i;
const ASSET = /^\s*([\d.]+)\s*(kb|mb|gb|bytes?|b)\s+[\d.]+%\s+(.+?)\s*$/i;

const PLATFORM_NAMES: Record<string, string> = { Win: 'Windows', OSX: 'macOS', Linux: 'Linux', Android: 'Android', iOS: 'iOS' };

/** The platform named when a report isn't from a WebGL build, else null (WebGL or unknown). */
export function otherPlatform(reportPlatform: string | null | undefined): string | null {
  if (!reportPlatform || /^(webgl|web)$/i.test(reportPlatform)) return null;
  return PLATFORM_NAMES[reportPlatform] ?? reportPlatform;
}

export function parseSize(value: string, unit: string): number {
  return Math.round(parseFloat(value) * (UNITS[unit.toLowerCase()] ?? 1));
}

export function parseBuildReport(text: string | null | undefined): BuildReport | null {
  if (!text) return null;
  const start = text.lastIndexOf('Build Report');
  if (start < 0) return null;
  const lines = text.slice(start).split(/\r?\n/);

  const report: BuildReport = { categories: [], totalUserAssets: null, completeBuildSize: null, assets: [] };
  let inAssets = false;
  for (const line of lines.slice(1)) {
    if (/^-{10,}/.test(line.trim())) {
      if (inAssets || report.categories.length) break;
      continue;
    }
    if (/^Used Assets/i.test(line)) {
      inAssets = true;
      continue;
    }
    if (inAssets) {
      const m = ASSET.exec(line);
      if (!m) {
        if (report.assets.length) break;
        continue;
      }
      const path = m[3]!;
      report.assets.push({ path, size: parseSize(m[1]!, m[2]!), type: assetType(path), builtIn: isBuiltIn(path) });
      continue;
    }
    const m = CATEGORY.exec(line.trim());
    if (!m) continue;
    const name = m[1]!.trim();
    const size = parseSize(m[2]!, m[3]!);
    if (/^total user assets$/i.test(name)) report.totalUserAssets = size;
    else if (/^complete build size$/i.test(name)) report.completeBuildSize = size;
    else report.categories.push({ name, size });
  }
  if (!report.categories.length && !report.assets.length) return null;
  report.assets.sort((a, b) => b.size - a.size);
  return report;
}

const EXTENSIONS: [AssetType, string[]][] = [
  ['texture', ['png', 'jpg', 'jpeg', 'tga', 'psd', 'tif', 'tiff', 'exr', 'hdr', 'bmp', 'gif', 'iff', 'pict', 'webp', 'spriteatlas', 'spriteatlasv2', 'rendertexture', 'cubemap']],
  ['audio', ['wav', 'mp3', 'ogg', 'aif', 'aiff', 'flac', 'mod', 'it', 's3m', 'xm']],
  ['video', ['mp4', 'webm', 'mov', 'ogv', 'avi', 'm4v', 'mpg', 'mpeg', 'wmv', 'asf', 'dv', 'vp8']],
  ['mesh', ['fbx', 'obj', 'glb', 'gltf', 'blend', 'dae', '3ds', 'max', 'ma', 'mb', 'mesh']],
  ['font', ['ttf', 'otf', 'ttc', 'fnt', 'fon', 'fontsettings']],
  ['shader', ['shader', 'shadergraph', 'shadersubgraph', 'compute', 'cginc', 'hlsl', 'shadervariants']],
  ['animation', ['anim', 'controller', 'overridecontroller', 'mask']],
  ['script', ['cs', 'dll', 'asmdef', 'jslib', 'jspre']],
  ['material', ['mat']],
];

export function assetType(path: string): AssetType {
  const lower = path.toLowerCase();
  if (lower.startsWith('built-in texture2d')) return 'texture';
  if (lower.startsWith('built-in shader')) return 'shader';
  if (lower.startsWith('built-in mesh')) return 'mesh';
  if (lower.startsWith('built-in font')) return 'font';
  const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : '';
  // TextMeshPro font assets: "LiberationSans SDF.asset"
  if (ext === 'asset' && /\bsdf\b/i.test(path)) return 'font';
  for (const [type, exts] of EXTENSIONS) if (exts.includes(ext)) return type;
  return 'other';
}

function isBuiltIn(path: string): boolean {
  return /^built-in /i.test(path) || /^Resources\/unity_builtin_extra/i.test(path) || /^Library\//.test(path);
}
