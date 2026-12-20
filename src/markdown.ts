import { bytes, percent, signedBytes, time } from './format';
import type { Comparison } from './history';
import type { BuildReport } from './report';
import { compressionLabel, displayName, downloadSize, unpackedSize, type Fix } from './rules';
import type { BuildScan } from './types';

const cell = (s: string) => s.replace(/\|/g, '\\|');

export function markdown(scan: BuildScan, report: BuildReport | null, fixes: Fix[], comparison: Comparison | null): string {
  const download = downloadSize(scan);
  const lines: string[] = [];
  lines.push(`# ${displayName(scan)}: ${bytes(download)} download`);
  lines.push('');
  lines.push(
    `${bytes(unpackedSize(scan))} unpacked · ${compressionLabel(scan)}` +
      (scan.unityVersion ? ` · Unity ${scan.unityVersion}` : '') +
      ` · built ${time(scan.builtAt)}`,
  );
  if (comparison) {
    lines.push('');
    lines.push(`${signedBytes(comparison.download.delta)} since the build of ${time(comparison.previous.builtAt)}.`);
  }

  lines.push('', '## Files players download', '', '| File | Download | Unpacked |', '| --- | ---: | ---: |');
  for (const f of scan.files) {
    if (f.kind === 'symbols' || f.kind === 'other') continue;
    lines.push(`| ${cell(f.name)} | ${bytes(f.shipped)} | ${bytes(f.unpacked)} |`);
  }
  if (scan.pageBytes) lines.push(`| index.html and template | ${bytes(scan.pageBytes)} | ${bytes(scan.pageBytes)} |`);
  if (scan.streamingBytes) {
    lines.push('', `StreamingAssets: ${bytes(scan.streamingBytes)} in ${scan.streamingFiles} files, loaded only when the game asks for them.`);
  }

  if (fixes.length) {
    lines.push('', '## What to change');
    fixes.forEach((fix, i) => {
      const amount = fix.saving ? `saves about ${bytes(fix.saving)}` : fix.stake ? `${bytes(fix.stake)} ${fix.stakeLabel}` : '';
      lines.push('', `${i + 1}. **${fix.title}**${fix.level === 'check' ? ' (check)' : ''}${amount ? `: ${amount}` : ''}`);
      lines.push(`   ${fix.why}`);
      for (const w of fix.where) lines.push(`   - ${w}`);
    });
  }

  if (report) {
    const total = report.totalUserAssets ?? report.categories.reduce((s, c) => s + c.size, 0);
    lines.push('', '## Unity build report (uncompressed)', '', '| Category | Size | Share |', '| --- | ---: | ---: |');
    for (const c of [...report.categories].sort((a, b) => b.size - a.size)) {
      if (c.size) lines.push(`| ${cell(c.name)} | ${bytes(c.size)} | ${percent(c.size, total)} |`);
    }
    const top = report.assets.slice(0, 20);
    if (top.length) {
      lines.push('', '| Biggest assets | Size |', '| --- | ---: |');
      for (const a of top) lines.push(`| ${cell(a.path)} | ${bytes(a.size)} |`);
    }
  }

  lines.push('', '_Made with Shrinkray._', '');
  return lines.join('\n');
}
