// Fakes the Tauri side so the UI can be checked in a plain browser. Not part of the app build.
import { emit } from '@tauri-apps/api/event';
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
// ?locked: the Unity project is open in Unity. ?fail: the fake Unity run fails.
const params = new URLSearchParams(location.search);
const output = scan ? `${scan.root}-shrinkray` : '';
let cancelled = false;

/** Pretends to be Unity: a few progress lines, then the end of the run. */
async function fakeRun(request: { mode: string; changes: unknown[] }): Promise<void> {
  cancelled = false;
  const steps = ['Compiling Scripts', `Changing ${request.changes.length} setting(s)`, 'Importing assets', 'Building 1 scene(s) for WebGL', 'Incremental Player Build', 'Build Successful'];
  for (const step of request.mode === 'apply' ? steps : steps.slice(0, 3)) {
    await new Promise((r) => setTimeout(r, 900));
    if (cancelled) break;
    await emit('unity-progress', step);
  }
  const ok = !cancelled && !params.has('fail');
  await emit('unity-done', {
    ok,
    cancelled,
    error: cancelled ? 'Stopped. Settings changed before the stop stay changed; Undo puts them back.' : ok ? null : 'The build failed. Shader error in Custom/Water: undeclared identifier',
    logPath: 'C:\\Users\\dev\\AppData\\Roaming\\shrinkray\\runs\\1\\unity.log',
    outputPath: request.mode === 'apply' ? output : null,
    result: {
      ok,
      error: '',
      applied: ['Compression Format: Gzip → Brotli', 'Code Optimization: BuildTimes → DiskSizeLTO', 'Assets/Art/Big.png: Max Size 4096 → 1024'],
      skipped: ['Debug Symbols is already Off'],
      outputPath: request.mode === 'apply' ? output : '',
      unityVersion: scan?.unityVersion ?? '',
      buildSeconds: 141,
      undoPath: request.mode === 'apply' ? 'C:\\Users\\dev\\AppData\\Roaming\\shrinkray\\undo\\1.json' : '',
    },
  });
}

/** The fixture build, shrunk, as the scan of the new build. */
function shrunk() {
  return { ...scan, root: output, files: scan.files.map((f: { shipped: number }) => ({ ...f, shipped: Math.round(f.shipped * 0.55) })) };
}

mockWindows('main');
mockIPC((cmd, args) => {
  const a = (args ?? {}) as Record<string, unknown>;
  switch (cmd) {
    case 'scan_build':
      if (!scan) throw new Error('No dev/fixtures/scan.json');
      return a.path === output ? shrunk() : scan;
    case 'find_projects':
      return [`C:\\Users\\dev\\Projects\\${a.name}`];
    case 'project_info':
      return {
        path: a.path,
        unityVersion: scan?.unityVersion ?? null,
        editor: `C:\\Program Files\\Unity\\Hub\\Editor\\${scan?.unityVersion}\\Editor\\Unity.exe`,
        editorHasWebgl: true,
        isOpen: params.has('locked'),
        problem: params.has('locked') ? 'The project is open in Unity. Close it first: Unity can’t build a project that’s open in another editor.' : null,
      };
    case 'start_unity': {
      const request = a.request as { mode: string; changes: unknown[] };
      void fakeRun(request);
      return { logPath: 'unity.log', outputPath: request.mode === 'apply' ? output : null };
    }
    case 'cancel_unity':
      cancelled = true;
      return null;
    case 'export_zip':
      return 15_400_000;
    case 'plugin:dialog|save':
      return 'C:\\Users\\dev\\Desktop\\game-shrinkray.zip';
    case 'read_editor_log':
      return log === null
        ? null
        : { path: 'dev/fixtures/Editor.log', modifiedAt: Date.now(), report: log, reportPlatform: params.get('platform'), unityVersion: null, projectPath: null };
    case 'initial_path':
      return null;
    case 'plugin:dialog|open':
      return scan?.root ?? null;
    default:
      return null;
  }
}, { shouldMockEvents: true });

if (scan && params.has('open')) {
  localStorage.setItem('shrinkray:recent', JSON.stringify([scan.root]));
}

await import('../src/main');
