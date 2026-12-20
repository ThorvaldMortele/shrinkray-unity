import './theme.css';
import './styles.css';

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { open } from '@tauri-apps/plugin-dialog';

import { bytes, percent, signedBytes, time, MEGABYTE } from './format';
import {
  budget,
  compare,
  forgetFolder,
  recentFolders,
  record,
  rememberFolder,
  setBudget,
  snapshot,
  type Comparison,
} from './history';
import { markdown } from './markdown';
import { otherPlatform, parseBuildReport, type AssetType, type BuildReport } from './report';
import { buildFixes, compressionLabel, displayName, downloadSize, unpackedSize, type Fix } from './rules';
import type { BuildScan, Entry, LogRead } from './types';

interface State {
  folder: string | null;
  scan: BuildScan | null;
  log: LogRead | null;
  /** A log the user picked by hand; otherwise the default Editor.log is used. */
  logPath: string | null;
  /** The report in use: null when there is none, or it's from another platform and set aside. */
  report: BuildReport | null;
  /** Set when the log's report is from another platform: that platform's name. */
  reportPlatform: string | null;
  /** The user chose to use a report from another platform anyway. */
  reportAnyway: boolean;
  fixes: Fix[];
  comparison: Comparison | null;
  status: 'empty' | 'scanning' | 'ready' | 'error';
  error: string;
  watching: boolean;
}

const state: State = {
  folder: null,
  scan: null,
  log: null,
  logPath: null,
  report: null,
  reportPlatform: null,
  reportAnyway: false,
  fixes: [],
  comparison: null,
  status: 'empty',
  error: '',
  watching: false,
};

const app = document.querySelector<HTMLElement>('#app')!;
const store = window.localStorage;

// ---------------------------------------------------------------- DOM helper

type Child = Node | string | number | null | undefined | false;
type Attrs = Record<string, string | number | boolean | ((e: Event) => void) | undefined>;

function h(tag: string, attrs: Attrs = {}, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === false) continue;
    if (typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'class') el.className = String(value);
    else if (value === true) el.setAttribute(key, '');
    else el.setAttribute(key, String(value));
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

function toast(message: string): void {
  const el = document.querySelector<HTMLElement>('#toast')!;
  el.textContent = message;
  el.hidden = false;
  clearTimeout(Number(el.dataset.timer));
  el.dataset.timer = String(window.setTimeout(() => (el.hidden = true), 2400));
}

// ---------------------------------------------------------------- actions

let scanning = false;
let rescanQueued = false;

async function openFolder(folder: string, opts: { quiet?: boolean } = {}): Promise<void> {
  state.folder = folder;
  state.comparison = null;
  state.reportAnyway = false;
  await rescan(opts);
  if (state.status === 'ready' && state.scan) {
    rememberFolder(store, folder);
    try {
      await invoke('watch_build', { path: state.scan.root });
      state.watching = true;
    } catch (e) {
      state.watching = false;
      console.warn('watch failed', e);
    }
    render();
  }
}

async function rescan(opts: { quiet?: boolean; fromWatcher?: boolean } = {}): Promise<void> {
  if (!state.folder) return;
  if (scanning) {
    rescanQueued = true;
    return;
  }
  scanning = true;
  if (!state.scan || !opts.fromWatcher) {
    state.status = 'scanning';
    render();
  }
  try {
    const scan = await invoke<BuildScan>('scan_build', { path: state.folder });
    state.scan = scan;
    await loadLog();
    state.status = 'ready';
    const previous = record(store, scan.buildDir, snapshot(scan, state.report));
    state.comparison = previous ? compare(previous, snapshot(scan, state.report)) : null;
    if (opts.fromWatcher) toast('New build found');
  } catch (e) {
    if (opts.fromWatcher && state.scan) {
      // Unity is probably still writing the build; the watcher fires again when it's done.
      console.warn('rescan failed', e);
    } else {
      state.status = 'error';
      state.error = String(e);
      if (opts.quiet) {
        state.status = 'empty';
        state.folder = null;
      }
    }
  } finally {
    scanning = false;
    render();
  }
  if (rescanQueued) {
    rescanQueued = false;
    await rescan({ fromWatcher: true });
  }
}

async function loadLog(): Promise<void> {
  try {
    state.log = await invoke<LogRead | null>('read_editor_log', { path: state.logPath });
  } catch (e) {
    state.log = null;
    console.warn('log failed', e);
  }
  const report = parseBuildReport(state.log?.report);
  state.reportPlatform = report ? otherPlatform(state.log?.reportPlatform) : null;
  state.report = report && (!state.reportPlatform || state.reportAnyway) ? report : null;
  if (state.scan) state.fixes = buildFixes(state.scan, state.report);
}

async function useReportAnyway(): Promise<void> {
  state.reportAnyway = true;
  await loadLog();
  render();
}

async function pickFolder(): Promise<void> {
  const folder = await open({ directory: true, title: 'Open a Unity WebGL build folder' });
  if (typeof folder === 'string') await openFolder(folder);
}

async function pickLog(): Promise<void> {
  const file = await open({ title: 'Choose a Unity Editor log', filters: [{ name: 'Unity log', extensions: ['log', 'txt'] }] });
  if (typeof file !== 'string') return;
  state.logPath = file;
  state.reportAnyway = false;
  await loadLog();
  render();
}

async function useDefaultLog(): Promise<void> {
  state.logPath = null;
  state.reportAnyway = false;
  await loadLog();
  render();
}

async function copyReport(): Promise<void> {
  if (!state.scan) return;
  try {
    await navigator.clipboard.writeText(markdown(state.scan, state.report, state.fixes, state.comparison));
    toast('Report copied as Markdown');
  } catch {
    toast('Couldn’t copy to the clipboard');
  }
}

async function handleDrop(path: string): Promise<void> {
  if (/\.(log|txt)$/i.test(path)) {
    state.logPath = path;
    state.reportAnyway = false;
    if (state.scan) {
      await loadLog();
      render();
    }
    toast('Using that log for the build report');
    return;
  }
  await openFolder(path);
}

// ---------------------------------------------------------------- rendering

function render(): void {
  const watch = document.querySelector<HTMLElement>('#watch')!;
  watch.hidden = !(state.watching && state.status === 'ready');
  app.replaceChildren(...view());
}

function view(): HTMLElement[] {
  switch (state.status) {
    case 'empty':
      return [emptyView()];
    case 'scanning':
      return [h('section', { class: 'card center' }, h('p', { class: 'big' }, 'Reading the build…'), h('p', { class: 'muted mono small' }, state.folder ?? ''))];
    case 'error':
      return [
        h(
          'section',
          { class: 'card center' },
          h('p', { class: 'big' }, 'That didn’t work'),
          h('p', { class: 'muted' }, state.error),
          h('div', { class: 'row center-row' }, h('button', { onclick: () => void pickFolder() }, 'Open another folder')),
        ),
        recentView(),
      ];
    case 'ready':
      return readyView();
  }
}

function emptyView(): HTMLElement {
  return h(
    'div',
    { class: 'stack' },
    h(
      'section',
      { class: 'drop card' },
      h('img', { src: '/icon.svg', alt: '', width: 72, height: 72 }),
      h('h1', {}, 'What makes your WebGL build big?'),
      h(
        'p',
        { class: 'muted' },
        'Drop a Unity WebGL build folder here: the export folder or its Build folder. Shrinkray reads it on this computer, ranks the settings that would shrink it, and re-checks every time you build.',
      ),
      h('div', { class: 'row center-row' }, h('button', { onclick: () => void pickFolder() }, 'Open build folder')),
    ),
    recentView(),
  );
}

function recentView(): HTMLElement {
  const recent = recentFolders(store);
  if (!recent.length) return h('div');
  return h(
    'section',
    { class: 'card' },
    h('h2', {}, 'Recent builds'),
    h(
      'ul',
      { class: 'recent' },
      ...recent.map((folder) =>
        h(
          'li',
          {},
          h('button', { class: 'link mono', title: folder, onclick: () => void openFolder(folder) }, folder),
          h(
            'button',
            {
              class: 'icon secondary',
              title: 'Remove from the list',
              'aria-label': `Remove ${folder} from the list`,
              onclick: () => {
                forgetFolder(store, folder);
                render();
              },
            },
            '×',
          ),
        ),
      ),
    ),
  );
}

function readyView(): HTMLElement[] {
  const scan = state.scan!;
  return [
    summaryView(scan),
    ...(scan.warnings.length ? [h('section', { class: 'card warn' }, ...scan.warnings.map((w) => h('p', {}, w)))] : []),
    h(
      'div',
      { class: 'columns' },
      h('div', { class: 'stack' }, fixesView(), state.comparison ? changesView(state.comparison) : null),
      h('div', { class: 'stack' }, downloadView(scan), dataView(scan), wasmView(scan), reportView()),
    ),
  ];
}

function summaryView(scan: BuildScan): HTMLElement {
  const download = downloadSize(scan);
  const limit = budget(store);
  const over = limit !== null && download > limit * MEGABYTE;
  const delta = state.comparison?.download.delta ?? 0;

  const budgetInput = h('input', {
    type: 'number',
    min: 1,
    step: 1,
    inputmode: 'numeric',
    value: limit ?? '',
    placeholder: 'none',
    'aria-label': 'Download budget in MB',
    onchange: (e) => {
      const value = Number((e.target as HTMLInputElement).value);
      setBudget(store, value > 0 ? value : null);
      render();
    },
  });

  return h(
    'section',
    { class: 'card summary' },
    h(
      'div',
      { class: 'summary-head' },
      h(
        'div',
        {},
        h('h1', {}, displayName(scan)),
        h(
          'p',
          { class: 'muted small' },
          [scan.unityVersion ? `Unity ${scan.unityVersion}` : null, `built ${time(scan.builtAt)}`, compressionLabel(scan)].filter(Boolean).join(' · '),
        ),
        h('p', { class: 'muted mono small path', title: scan.root }, scan.root),
      ),
      h(
        'div',
        { class: 'row' },
        h('button', { class: 'secondary', onclick: () => void rescan() }, 'Re-scan'),
        h('button', { class: 'secondary', onclick: () => void copyReport() }, 'Copy report'),
      ),
    ),
    h(
      'div',
      { class: 'headline' },
      h('div', {}, h('p', { class: 'muted small' }, 'Players download'), h('p', { class: 'number' }, bytes(download))),
      h('div', {}, h('p', { class: 'muted small' }, 'Unpacked in the browser'), h('p', { class: 'number dim' }, bytes(unpackedSize(scan)))),
      state.comparison
        ? h(
            'div',
            {},
            h('p', { class: 'muted small' }, `Since the build of ${time(state.comparison.previous.builtAt)}`),
            h('p', { class: `number ${delta < 0 ? 'good' : delta > 0 ? 'bad' : 'dim'}` }, signedBytes(delta)),
          )
        : null,
    ),
    h(
      'div',
      { class: 'budget' },
      h('label', { class: 'muted small' }, 'Budget ', budgetInput, ' MB'),
      limit !== null
        ? h(
            'div',
            { class: 'budget-bar', role: 'img', 'aria-label': `${bytes(download)} of a ${limit} MB budget` },
            h('div', { class: `fill ${over ? 'bad' : 'good'}`, style: `width:${Math.min(100, (download / (limit * MEGABYTE)) * 100)}%` }),
          )
        : null,
      limit !== null
        ? h('p', { class: `small ${over ? 'bad' : 'good'}` }, over ? `${bytes(download - limit * MEGABYTE)} over budget` : `${bytes(limit * MEGABYTE - download)} under budget`)
        : null,
    ),
    scan.streamingBytes
      ? h('p', { class: 'muted small' }, `Plus ${bytes(scan.streamingBytes)} in StreamingAssets (${scan.streamingFiles} files), loaded only when the game asks for them.`)
      : null,
  );
}

function fixesView(): HTMLElement {
  const fixes = state.fixes;
  return h(
    'section',
    { class: 'card' },
    h('h2', {}, 'What to change'),
    fixes.length
      ? h('ol', { class: 'fixes' }, ...fixes.map(fixView))
      : h('p', { class: 'muted' }, 'Nothing stands out. This build is in good shape.'),
    !state.report
      ? h(
          'p',
          { class: 'muted small hint' },
          state.reportPlatform
            ? `Per-asset fixes need Unity’s build report, and the one in Editor.log is from a ${state.reportPlatform} build.`
            : 'Per-asset fixes need Unity’s build report. Build the project with the Unity Editor open, or choose an Editor.log in the build report panel.',
        )
      : null,
  );
}

function fixView(fix: Fix): HTMLElement {
  const amount = fix.saving
    ? h('span', { class: 'amount good' }, `saves ~${bytes(fix.saving)}`)
    : fix.stake
      ? h('span', { class: 'amount' }, bytes(fix.stake), h('span', { class: 'muted' }, ` ${fix.stakeLabel}`))
      : null;
  return h(
    'li',
    { class: `fix ${fix.level}` },
    h('div', { class: 'fix-head' }, h('span', { class: `tag ${fix.level}` }, fix.level === 'fix' ? 'Fix' : 'Check'), h('h3', {}, fix.title), amount),
    h('p', {}, fix.why),
    h('ul', { class: 'where' }, ...fix.where.map((w) => h('li', {}, w))),
    fix.items.length
      ? h(
          'details',
          {},
          h('summary', {}, `${fix.items.length} item${fix.items.length === 1 ? '' : 's'}`),
          h(
            'table',
            { class: 'items' },
            h('tbody', {}, ...fix.items.map((i) => h('tr', {}, pathCell(i.label), h('td', { class: 'num' }, bytes(i.size))))),
          ),
        )
      : null,
  );
}

/** Keeps the file name whole and shortens the folders in front of it. */
function pathCell(path: string): HTMLElement {
  const cut = path.lastIndexOf('/');
  const dir = cut >= 0 ? path.slice(0, cut + 1) : '';
  const file = cut >= 0 ? path.slice(cut + 1) : path;
  return h('td', { title: path }, h('div', { class: 'path-cell mono' }, dir ? h('span', { class: 'dir' }, dir) : null, h('span', { class: 'file' }, file)));
}

function bars(entries: Entry[], total: number, opts: { limit?: number; label?: (e: Entry) => string } = {}): HTMLElement {
  const shown = entries.slice(0, opts.limit ?? 12);
  const rest = entries.slice(shown.length).reduce((s, e) => s + e.size, 0);
  const rows = rest > 0 ? [...shown, { name: `${entries.length - shown.length} more`, size: rest }] : shown;
  const max = Math.max(1, ...rows.map((e) => e.size));
  return h(
    'ul',
    { class: 'bars' },
    ...rows.map((e) =>
      h(
        'li',
        {},
        h('div', { class: 'bar-label' }, h('span', { class: 'mono', title: e.name }, opts.label ? opts.label(e) : e.name), h('span', { class: 'num' }, bytes(e.size), h('span', { class: 'muted' }, ` ${percent(e.size, total)}`))),
        h('div', { class: 'bar' }, h('div', { class: 'fill', style: `width:${(e.size / max) * 100}%` })),
      ),
    ),
  );
}

function downloadView(scan: BuildScan): HTMLElement {
  const order = ['data', 'code', 'framework', 'loader'];
  const files = scan.files
    .filter((f) => order.includes(f.kind))
    .sort((a, b) => b.shipped - a.shipped)
    .map((f) => ({ name: f.name, size: f.shipped }));
  if (scan.pageBytes) files.push({ name: 'index.html and template', size: scan.pageBytes });
  const symbols = scan.files.filter((f) => f.kind === 'symbols');
  return h(
    'section',
    { class: 'card' },
    h('h2', {}, 'What players download'),
    bars(files, downloadSize(scan)),
    symbols.length ? h('p', { class: 'muted small' }, `Not downloaded: ${symbols.map((s) => `${s.name} (${bytes(s.shipped)})`).join(', ')}.`) : null,
  );
}

const DATA_NAMES: [RegExp, string][] = [
  [/^data\.unity3d$/, 'scenes and assets'],
  [/^resources\.assets$/, 'Resources folders'],
  [/global-metadata\.dat$/, 'script metadata'],
  [/unity[ _]default[ _]resources$/, 'built into Unity'],
  [/\.resource$/, 'audio and video data'],
  [/\.resS$/, 'texture data'],
];

function dataLabel(e: Entry): string {
  const hit = DATA_NAMES.find(([re]) => re.test(e.name));
  return hit ? `${e.name} (${hit[1]})` : e.name;
}

function dataView(scan: BuildScan): HTMLElement | null {
  if (!scan.dataEntries.length) return null;
  const total = scan.dataEntries.reduce((s, e) => s + e.size, 0);
  return h(
    'section',
    { class: 'card' },
    h('h2', {}, 'Inside the .data file'),
    h('p', { class: 'muted small' }, `${bytes(total)} unpacked, ${scan.dataEntries.length} files.`),
    bars(scan.dataEntries, total, { label: dataLabel }),
  );
}

function wasmView(scan: BuildScan): HTMLElement | null {
  if (!scan.wasmSections.length) return null;
  const total = scan.wasmSections.reduce((s, e) => s + e.size, 0);
  const label = (e: Entry) =>
    e.name === 'code' ? 'code (compiled scripts and engine)' : e.name === 'data' ? 'data (static data)' : e.name.replace('custom:', 'custom section ');
  return h('section', { class: 'card' }, h('h2', {}, 'Inside the .wasm'), h('p', { class: 'muted small' }, `${bytes(total)} unpacked.`), bars(scan.wasmSections, total, { limit: 6, label }));
}

const TYPE_LABEL: Record<AssetType, string> = {
  texture: 'Texture',
  audio: 'Audio',
  video: 'Video',
  mesh: 'Mesh',
  font: 'Font',
  shader: 'Shader',
  animation: 'Anim',
  script: 'Script',
  material: 'Material',
  other: 'Other',
};

function reportView(): HTMLElement {
  const report = state.report;
  const log = state.log;
  const source = log
    ? h('p', { class: 'muted small' }, `From ${log.path}, updated ${time(log.modifiedAt)}. If it’s from a different build, choose its log.`)
    : null;
  const actions = h(
    'div',
    { class: 'row' },
    h('button', { class: 'secondary', onclick: () => void pickLog() }, 'Choose log…'),
    state.logPath ? h('button', { class: 'secondary', onclick: () => void useDefaultLog() }, 'Use Editor.log') : null,
  );
  if (!report) {
    const message = state.reportPlatform
      ? `The last build report in this log is from a ${state.reportPlatform} build, not WebGL, so Shrinkray set it aside. Build for WebGL with the editor open, or choose the log of this build.`
      : log
        ? 'This log has no build report yet. Unity adds one to Editor.log after each build, until the editor restarts.'
        : 'No Editor.log found. Unity writes one while the editor runs; build the project, then re-scan.';
    if (state.reportPlatform) actions.append(h('button', { class: 'secondary', onclick: () => void useReportAnyway() }, 'Use it anyway'));
    return h('section', { class: 'card' }, h('h2', {}, 'Unity build report'), h('p', { class: 'muted' }, message), source, actions);
  }
  const total = report.totalUserAssets ?? report.categories.reduce((s, c) => s + c.size, 0);
  const categories = report.categories.filter((c) => c.size > 0).sort((a, b) => b.size - a.size);
  return h(
    'section',
    { class: 'card' },
    h('h2', {}, 'Unity build report'),
    h('p', { class: 'muted small' }, `Uncompressed sizes. ${report.assets.length} assets in the build.`),
    bars(categories, total),
    h('h3', { class: 'sub' }, 'Biggest assets'),
    h(
      'table',
      { class: 'items' },
      h(
        'tbody',
        {},
        ...report.assets.slice(0, 25).map((a) =>
          h('tr', {}, h('td', {}, h('span', { class: `chip ${a.type}` }, TYPE_LABEL[a.type])), pathCell(a.path), h('td', { class: 'num' }, bytes(a.size))),
        ),
      ),
    ),
    source,
    actions,
  );
}

function changesView(c: Comparison): HTMLElement {
  return h(
    'section',
    { class: 'card' },
    h('h2', {}, 'Changes since the last build'),
    h('p', { class: 'muted small' }, `Compared with the build of ${time(c.previous.builtAt)}.`),
    c.changes.length
      ? h(
          'table',
          { class: 'items changes' },
          h(
            'tbody',
            {},
            ...c.changes.slice(0, 15).map((ch) =>
              h(
                'tr',
                {},
                h('td', { class: 'mono', title: ch.label }, ch.label),
                h('td', { class: 'num muted' }, `${bytes(ch.before)} → ${bytes(ch.after)}`),
                h('td', { class: `num ${ch.delta < 0 ? 'good' : 'bad'}` }, signedBytes(ch.delta)),
              ),
            ),
          ),
        )
      : h('p', { class: 'muted' }, 'Same sizes as before.'),
  );
}

// ---------------------------------------------------------------- start

document.querySelector('#open')!.addEventListener('click', () => void pickFolder());

void listen<string>('build-changed', () => void rescan({ fromWatcher: true }));

void getCurrentWebview().onDragDropEvent((event) => {
  const type = event.payload.type;
  document.body.classList.toggle('dragging', type === 'enter' || type === 'over');
  if (type === 'drop' && event.payload.paths[0]) void handleDrop(event.payload.paths[0]);
});

render();
void (async () => {
  const fromCommandLine = await invoke<string | null>('initial_path').catch(() => null);
  const last = recentFolders(store)[0];
  if (fromCommandLine) await openFolder(fromCommandLine);
  else if (last) await openFolder(last, { quiet: true });
})();
