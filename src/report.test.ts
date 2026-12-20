import { describe, expect, it } from 'vitest';
import { assetType, otherPlatform, parseBuildReport, parseSize } from './report';

// Same layout as Unity 6's Editor.log: tab before the percentage, trailing spaces.
const LOG = [
  'Refreshing native plugins compatible for Editor in 25.15 ms, found 8 plugins.',
  '',
  '-------------------------------------------------------------------------------',
  'Build Report',
  'Uncompressed usage by category (Percentages based on user generated assets only):',
  'Textures               88.9 mb\t 87.0% ',
  'Meshes                 2.5 mb\t 2.4% ',
  'Animations             173.7 kb\t 0.2% ',
  'Sounds                 0.0 kb\t 0.0% ',
  'Shaders                4.1 mb\t 4.0% ',
  'Other Assets           5.8 mb\t 5.7% ',
  'Levels                 0.0 kb\t 0.0% ',
  'File headers           385.7 kb\t 0.4% ',
  'Total User Assets      102.2 mb\t 100.0% ',
  'Complete build size    236.8 mb',
  'Used Assets and files from the Resources folder, sorted by uncompressed size:',
  ' 21.4 mb\t 9.0% Assets/Art/Meshes/rescue_boat.glb',
  ' 4.0 mb\t 1.7% Assets/ThirdParty/AllSkyFree/Cold Night/Cold Night__Cam_3_Right-X.png',
  ' 3.3 mb\t 1.4% Assets/Art/Fonts/MPLUSRounded1c-Bold.ttf',
  ' 2.7 mb\t 1.1% Built-in Texture2D: Splash Screen Unity Logo',
  ' 1.8 mb\t 0.8% Assets/Crest/Crest/Shaders/Underwater/Resources/UnderwaterEffectURP.shader',
  ' 1.0 mb\t 0.4% Assets/ThirdParty/TextMesh Pro/Resources/Fonts & Materials/LiberationSans SDF.asset',
  ' 1012.6 kb\t 0.4% Assets/Art/UI/PauseMenu/MainBG.jpg',
  ' 0.1 kb\t 0.0% Assets/Scripts/GamePlay/Utils/Loc.cs',
  '-------------------------------------------------------------------------------',
  'Unloading 0 Unused Serialized files (Serialized files now loaded: 0)',
].join('\r\n');

describe('parseBuildReport', () => {
  it('reads categories, totals and assets', () => {
    const report = parseBuildReport(LOG)!;
    expect(report.categories.map((c) => c.name)).toEqual([
      'Textures',
      'Meshes',
      'Animations',
      'Sounds',
      'Shaders',
      'Other Assets',
      'Levels',
      'File headers',
    ]);
    expect(report.categories[0]!.size).toBe(parseSize('88.9', 'mb'));
    expect(report.totalUserAssets).toBe(parseSize('102.2', 'mb'));
    expect(report.completeBuildSize).toBe(parseSize('236.8', 'mb'));
    expect(report.assets).toHaveLength(8);
    expect(report.assets[0]).toMatchObject({ path: 'Assets/Art/Meshes/rescue_boat.glb', type: 'mesh', builtIn: false });
    expect(report.assets.find((a) => a.path.startsWith('Built-in'))).toMatchObject({ type: 'texture', builtIn: true });
  });

  it('uses the last report in the log', () => {
    const twice = LOG.replace('21.4 mb', '30.0 mb') + '\n' + LOG;
    expect(parseBuildReport(twice)!.assets[0]!.size).toBe(parseSize('21.4', 'mb'));
  });

  it('returns null without a report', () => {
    expect(parseBuildReport('just a log')).toBeNull();
    expect(parseBuildReport(null)).toBeNull();
  });
});

describe('otherPlatform', () => {
  it('names reports from other platforms only', () => {
    expect(otherPlatform('Win')).toBe('Windows');
    expect(otherPlatform('Switch')).toBe('Switch');
    expect(otherPlatform('WebGL')).toBeNull();
    expect(otherPlatform(null)).toBeNull();
  });
});

describe('assetType', () => {
  it.each([
    ['Assets/a.PNG', 'texture'],
    ['Assets/music.wav', 'audio'],
    ['Assets/intro.mp4', 'video'],
    ['Assets/LiberationSans SDF.asset', 'font'],
    ['Assets/Fonts/Inter.ttf', 'font'],
    ['Packages/com.unity.render-pipelines.universal/Shaders/Lit.shader', 'shader'],
    ['Assets/Player.controller', 'animation'],
    ['Assets/Data/levels.asset', 'other'],
  ])('%s is %s', (path, type) => {
    expect(assetType(path)).toBe(type);
  });
});
