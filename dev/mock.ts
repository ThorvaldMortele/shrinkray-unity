// Fakes the Tauri side so the UI can be checked in a plain browser. Not part of the app build.
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';

// Vite answers a missing file with index.html, so check the type too.
const fixture = async (path: string) => {
  const r = await fetch(path);
  return r.ok && !(r.headers.get('content-type') ?? '').includes('html') ? r.text() : null;
};
const scanText = await fixture('/dev/fixtures/scan.json');
const scan = scanText ? JSON.parse(scanText) : null;
const log = await fixture('/dev/fixtures/Editor.log');

// ?open: open the fixture build at start. ?platform=Win: pretend the report is from a Windows build.
const params = new URLSearchParams(location.search);

mockWindows('main');
mockIPC((cmd) => {
  switch (cmd) {
    case 'scan_build':
      if (!scan) throw new Error('No dev/fixtures/scan.json');
      return scan;
    case 'read_editor_log':
      return log === null
        ? null
        : { path: 'dev/fixtures/Editor.log', modifiedAt: Date.now(), report: log, reportPlatform: params.get('platform'), unityVersion: null };
    case 'initial_path':
      return null;
    case 'plugin:dialog|open':
      return scan?.root ?? null;
    default:
      return null;
  }
});

if (scan && params.has('open')) {
  localStorage.setItem('shrinkray:recent', JSON.stringify([scan.root]));
}

await import('../src/main');
