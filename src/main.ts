import './theme.css';
import './styles.css';

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { open, save } from '@tauri-apps/plugin-dialog';

import { changesFor, defaultChoice, describe, planFor, type Change, type FixChoice, type Option, type Plan, type Selection } from './apply';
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
import type { BuildScan, Entry, LogRead, ProjectInfo, RunOutcome, RunStarted } from './types';

/** An apply run that can be undone: the undo file ShrinkrayRunner.cs wrote. */
interface UndoRecord {
  file: string;
  at: number;
  count: number;
}

interface ApplyState {
  selection: Selection;
  project: ProjectInfo | null;
  /** Looked for the project of this build already. */
  looked: boolean;
  phase: 'idle' | 'confirm' | 'running' | 'done';
  mode: 'apply' | 'revert';
  progress: string;
  startedAt: number;
  started: RunStarted | null;
  outcome: RunOutcome | null;
  /** The build that was optimized, and the scan of the new one. */
  before: BuildScan | null;
  after: BuildScan | null;
}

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
  apply: ApplyState;
}

const freshApply = (): ApplyState => ({
  selection: {},
  project: null,
  looked: false,
  phase: 'idle',
  mode: 'apply',
  progress: '',
  startedAt: 0,
  started: null,
  outcome: null,
  before: null,
  after: null,
});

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
  apply: freshApply(),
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
  if (state.apply.phase === 'running') {
    toast('Unity is still working on the last build');
    return;
  }
  state.folder = folder;
  state.comparison = null;
  state.reportAnyway = false;
  state.apply = freshApply();
  await rescan(opts);
  if (state.status === 'ready' && state.scan) {
    rememberFolder(store, folder);
    void findProject();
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

// ---------------------------------------------------------------- applying fixes

const key = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const projectKey = (scan: BuildScan) => `shrinkray:project:${key(scan.buildDir)}`;
const editorKey = (project: string) => `shrinkray:editor:${key(project)}`;
const undoKey = (project: string) => `shrinkray:undo:${key(project)}`;

function readJson<T>(name: string): T | null {
  try {
    return JSON.parse(store.getItem(name) ?? 'null') as T | null;
  } catch {
    return null;
  }
}

function undoRecord(project: string): UndoRecord | null {
  return readJson<UndoRecord>(undoKey(project));
}

/** The Unity version the fixes are planned for: the project's, else the build's. */
function planVersion(): string | null {
  return state.apply.project?.unityVersion ?? state.scan?.unityVersion ?? null;
}

function pickedChanges(): Change[] {
  return changesFor(state.fixes, state.apply.selection, planVersion());
}

function choiceFor(fixId: string, plan: Plan): FixChoice {
  return (state.apply.selection[fixId] ??= defaultChoice(plan));
}

/** The project chosen for this build before, else the best guess. */
async function findProject(): Promise<void> {
  const scan = state.scan;
  if (!scan) return;
  const saved = store.getItem(projectKey(scan));
  let candidates: string[] = [];
  try {
    candidates = await invoke<string[]>('find_projects', {
      buildRoot: scan.root,
      name: displayName(scan),
      logProject: state.log?.projectPath ?? null,
    });
  } catch (e) {
    console.warn('find_projects failed', e);
  }
  const path = saved ?? candidates[0];
  if (path) await useProject(path, { quiet: true });
  state.apply.looked = true;
  render();
}

async function useProject(path: string, opts: { quiet?: boolean } = {}): Promise<void> {
  try {
    const info = await invoke<ProjectInfo>('project_info', { path, editor: store.getItem(editorKey(path)) });
    if (info.problem && !info.unityVersion && !opts.quiet) {
      toast('That folder isn’t a Unity project');
      return;
    }
    if (info.unityVersion || !opts.quiet) {
      state.apply.project = info;
      if (state.scan) store.setItem(projectKey(state.scan), path);
    }
  } catch (e) {
    console.warn('project_info failed', e);
  }
  render();
}

async function chooseProject(): Promise<void> {
  const folder = await open({ directory: true, title: 'Choose the Unity project of this build' });
  if (typeof folder === 'string') await useProject(folder);
}

async function chooseEditor(): Promise<void> {
  const project = state.apply.project;
  if (!project) return;
  const windows = navigator.userAgent.includes('Windows');
  const file = await open({
    title: `Choose the Unity editor for Unity ${project.unityVersion ?? ''}`.trim(),
    filters: windows ? [{ name: 'Unity editor', extensions: ['exe'] }] : undefined,
  });
  if (typeof file !== 'string') return;
  store.setItem(editorKey(project.path), file);
  await useProject(project.path);
}

function confirmRun(mode: 'apply' | 'revert'): void {
  state.apply.mode = mode;
  state.apply.phase = 'confirm';
  state.apply.outcome = null;
  render();
  document.querySelector('#apply')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function startRun(): Promise<void> {
  const { project, mode } = state.apply;
  const scan = state.scan;
  if (!project?.editor || !scan) return;
  const undo = undoRecord(project.path);
  const changes = mode === 'apply' ? pickedChanges() : [];
  try {
    state.apply.started = await invoke<RunStarted>('start_unity', {
      request: {
        project: project.path,
        editor: project.editor,
        mode,
        changes,
        build: mode === 'apply',
        near: scan.root,
        undoFile: mode === 'revert' ? (undo?.file ?? null) : null,
      },
    });
  } catch (e) {
    toast(String(e));
    await useProject(project.path);
    return;
  }
  state.apply.phase = 'running';
  state.apply.progress = 'Starting Unity';
  state.apply.startedAt = Date.now();
  state.apply.before = scan;
  state.apply.after = null;
  render();
}

async function cancelRun(): Promise<void> {
  state.apply.progress = 'Stopping Unity';
  updateProgress();
  await invoke('cancel_unity');
}

async function finishRun(outcome: RunOutcome): Promise<void> {
  const a = state.apply;
  a.outcome = outcome;
  const project = a.project?.path;
  const undoFile = outcome.result?.undoPath;
  if (project && a.mode === 'apply' && undoFile) {
    const record: UndoRecord = { file: undoFile, at: Date.now(), count: outcome.result?.applied.length ?? 0 };
    store.setItem(undoKey(project), JSON.stringify(record));
  }
  if (project && a.mode === 'revert' && outcome.ok) store.removeItem(undoKey(project));
  if (outcome.ok && a.mode === 'apply' && outcome.outputPath) {
    try {
      a.after = await invoke<BuildScan>('scan_build', { path: outcome.outputPath });
    } catch (e) {
      console.warn('scan of the new build failed', e);
    }
  }
  if (outcome.ok) a.selection = {};
  a.phase = 'done';
  if (project) await useProject(project);
  render();
}

async function saveZip(): Promise<void> {
  const folder = state.apply.outcome?.outputPath;
  if (!folder || !state.scan) return;
  const dest = await save({
    title: 'Save the new build as a .zip',
    defaultPath: `${displayName(state.scan).replace(/[\\/:*?"<>|]/g, '')}-shrinkray.zip`,
    filters: [{ name: 'Zip archive', extensions: ['zip'] }],
  });
  if (!dest) return;
  toast('Zipping the build…');
  try {
    const size = await invoke<number>('export_zip', { folder, dest });
    toast(`Saved ${bytes(size)} zip`);
  } catch (e) {
    toast(String(e));
  }
}

async function reveal(path: string): Promise<void> {
  try {
    await invoke('reveal', { path });
  } catch (e) {
    toast(String(e));
  }
}

async function openNewBuild(): Promise<void> {
  const outcome = state.apply.outcome;
  if (!outcome?.outputPath) return;
  // Unity's batch log has the new build's report.
  state.logPath = outcome.logPath;
  await openFolder(outcome.outputPath);
}

/** Progress arrives several times a second: update the text without re-rendering. */
function updateProgress(): void {
  const line = document.querySelector('#run-progress');
  if (line) line.textContent = state.apply.progress;
  const elapsed = document.querySelector('#run-elapsed');
  if (elapsed) elapsed.textContent = duration(Date.now() - state.apply.startedAt);
}

function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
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
      h('div', { class: 'stack' }, fixesView(), applyView(), state.comparison ? changesView(state.comparison) : null),
      h('div', { class: 'stack' }, downloadView(scan), dataView(scan), wasmView(scan), reportView()),
    ),
    ...[applyBar()].filter((b) => b !== null),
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
  const plan = planFor(fix, planVersion());
  const choice = plan ? choiceFor(fix.id, plan) : null;
  const locked = state.apply.phase === 'running';
  const pick = plan
    ? h(
        'label',
        { class: 'pick', title: 'Let Shrinkray apply this fix' },
        h('input', {
          type: 'checkbox',
          checked: choice!.on,
          disabled: locked,
          'aria-label': `Apply: ${fix.title}`,
          onchange: (e) => {
            choice!.on = (e.target as HTMLInputElement).checked;
            render();
          },
        }),
      )
    : null;
  const perItem = !!(plan?.canChange && choice?.on);
  return h(
    'li',
    { class: `fix ${fix.level}${choice?.on ? ' picked' : ''}` },
    h('div', { class: 'fix-head' }, pick, h('span', { class: `tag ${fix.level}` }, fix.level === 'fix' ? 'Fix' : 'Check'), h('h3', {}, fix.title), amount),
    h('p', {}, fix.why),
    h('ul', { class: 'where' }, ...fix.where.map((w) => h('li', {}, w))),
    plan && choice?.on && plan.options.length ? optionsView(plan.options, choice, locked) : null,
    !plan ? h('p', { class: 'muted small' }, 'Shrinkray can’t apply this one for you: change it in Unity.') : null,
    fix.items.length
      ? h(
          'details',
          { open: perItem },
          h('summary', {}, perItem ? itemSummary(fix, plan!, choice!) : `${fix.items.length} item${fix.items.length === 1 ? '' : 's'}`),
          h(
            'table',
            { class: 'items' },
            h(
              'tbody',
              {},
              ...fix.items.map((i) =>
                h('tr', {}, perItem ? itemPick(i.path, plan!, choice!, locked) : null, pathCell(i.label), h('td', { class: 'num' }, bytes(i.size))),
              ),
            ),
          ),
        )
      : null,
  );
}

function optionsView(options: Option[], choice: FixChoice, locked: boolean): HTMLElement {
  return h(
    'div',
    { class: 'apply-options' },
    ...options.map((o) => {
      const note = o.note ? h('span', { class: `muted small${o.risky ? ' risky' : ''}` }, o.risky ? `Careful: ${o.note}` : o.note) : null;
      if (o.choices) {
        const select = h(
          'select',
          {
            disabled: locked,
            onchange: (e) => {
              choice.options[o.id] = (e.target as HTMLSelectElement).value;
              render();
            },
          },
          ...o.choices.map((c) => h('option', { value: c.value, selected: choice.options[o.id] === c.value }, c.label)),
        );
        return h('label', { class: 'option' }, h('span', {}, o.label), select, note);
      }
      return h(
        'label',
        { class: 'option' },
        h('input', {
          type: 'checkbox',
          checked: !!choice.options[o.id],
          disabled: locked,
          onchange: (e) => {
            choice.options[o.id] = (e.target as HTMLInputElement).checked;
            render();
          },
        }),
        h('span', {}, o.label),
        note,
      );
    }),
  );
}

function itemSummary(fix: Fix, plan: Plan, choice: FixChoice): string {
  const changeable = fix.items.filter((i) => i.path && plan.canChange!(i.path));
  const picked = changeable.filter((i) => !choice.off.includes(i.path!)).length;
  const rest = fix.items.length - changeable.length;
  return `${picked} of ${changeable.length} picked${rest ? `; Shrinkray can’t change the other ${rest}` : ''}`;
}

function itemPick(path: string | undefined, plan: Plan, choice: FixChoice, locked: boolean): HTMLElement {
  if (!path || !plan.canChange!(path)) return h('td', { class: 'pick-cell muted', title: 'Shrinkray can’t change this kind of file' }, '–');
  return h(
    'td',
    { class: 'pick-cell' },
    h('input', {
      type: 'checkbox',
      checked: !choice.off.includes(path),
      disabled: locked,
      'aria-label': `Change ${path}`,
      onchange: (e) => {
        const on = (e.target as HTMLInputElement).checked;
        choice.off = on ? choice.off.filter((p) => p !== path) : [...choice.off, path];
        render();
      },
    }),
  );
}

// ---------------------------------------------------------------- the apply panel

function applyBar(): HTMLElement | null {
  const a = state.apply;
  if (a.phase === 'running') {
    return h(
      'div',
      { class: 'apply-bar', role: 'status' },
      h('span', { class: 'spinner', 'aria-hidden': 'true' }),
      h('span', {}, a.mode === 'apply' ? 'Unity is rebuilding the project' : 'Unity is undoing the changes'),
      h('button', { class: 'secondary', onclick: () => document.querySelector('#apply')?.scrollIntoView({ behavior: 'smooth' }) }, 'Show'),
    );
  }
  const count = pickedChanges().length;
  if (a.phase !== 'idle' || count === 0) return null;
  return h(
    'div',
    { class: 'apply-bar' },
    h('span', {}, `${count} change${count === 1 ? '' : 's'} picked`),
    h('button', { onclick: () => confirmRun('apply'), disabled: !!a.project?.problem || !a.project }, 'Review and apply'),
  );
}

function applyView(): HTMLElement {
  const a = state.apply;
  const body: Child[] = [];
  if (a.phase === 'running') body.push(...runningView());
  else if (a.phase === 'done' && a.outcome) body.push(...doneView(a.outcome));
  else if (a.phase === 'confirm') body.push(...confirmView());
  else body.push(...idleView());
  return h('section', { class: 'card apply', id: 'apply' }, h('h2', {}, 'Apply and rebuild'), ...body);
}

function projectView(): HTMLElement {
  const a = state.apply;
  const p = a.project;
  if (!p) {
    return h(
      'div',
      { class: 'project' },
      h('p', { class: 'muted' }, a.looked ? 'Shrinkray didn’t find the Unity project of this build.' : 'Looking for the Unity project of this build…'),
      h('div', { class: 'row' }, h('button', { class: 'secondary', onclick: () => void chooseProject() }, 'Choose project…')),
    );
  }
  const actions = h('div', { class: 'row' }, h('button', { class: 'secondary', onclick: () => void chooseProject() }, 'Change project…'));
  if (!p.editor && p.unityVersion) actions.append(h('button', { class: 'secondary', onclick: () => void chooseEditor() }, 'Choose Unity editor…'));
  if (p.isOpen) actions.append(h('button', { class: 'secondary', onclick: () => void useProject(p.path) }, 'Check again'));
  return h(
    'div',
    { class: 'project' },
    h('p', { class: 'muted small' }, `Unity project${p.unityVersion ? ` · Unity ${p.unityVersion}` : ''}`),
    h('p', { class: 'mono small path', title: p.path }, p.path),
    p.problem ? h('p', { class: 'bad small' }, p.problem) : null,
    actions,
  );
}

function idleView(): Child[] {
  const count = pickedChanges().length;
  const p = state.apply.project;
  const undo = p ? undoRecord(p.path) : null;
  return [
    h(
      'p',
      { class: 'muted' },
      'Tick the fixes Shrinkray can apply. It changes those settings in your Unity project, builds it again with Unity in the background, and puts the new build next to this one.',
    ),
    projectView(),
    h(
      'div',
      { class: 'row apply-go' },
      h('button', { onclick: () => confirmRun('apply'), disabled: count === 0 || !p || !!p.problem }, count ? `Review ${count} change${count === 1 ? '' : 's'}` : 'Review changes'),
      count === 0 ? h('span', { class: 'muted small' }, 'No fixes ticked yet.') : null,
    ),
    undo
      ? h(
          'div',
          { class: 'undo' },
          h('p', { class: 'muted small' }, `Shrinkray changed ${undo.count} setting${undo.count === 1 ? '' : 's'} in this project on ${time(undo.at)}.`),
          h('button', { class: 'secondary', onclick: () => confirmRun('revert'), disabled: !!p?.problem }, 'Undo those changes'),
        )
      : null,
  ];
}

function confirmView(): Child[] {
  const p = state.apply.project!;
  const back = h('button', { class: 'secondary', onclick: () => ((state.apply.phase = 'idle'), render()) }, 'Back');
  if (state.apply.mode === 'revert') {
    const undo = undoRecord(p.path);
    return [
      h('p', {}, `Put back the settings Shrinkray changed${undo ? ` on ${time(undo.at)}` : ''}? Unity opens the project in the background to do it.`),
      h('div', { class: 'row' }, h('button', { onclick: () => void startRun(), disabled: !!p.problem }, 'Undo the changes'), back),
    ];
  }
  const changes = pickedChanges();
  const settings = changes.filter((c) => c.kind === 'player');
  const assets = changes.filter((c) => c.kind !== 'player');
  return [
    h('p', {}, 'Shrinkray will change these settings in ', h('span', { class: 'mono' }, p.path), ', then build the project for WebGL.'),
    settings.length ? h('ul', { class: 'change-list' }, ...settings.map((c) => h('li', {}, describe(c)))) : null,
    assets.length
      ? h(
          'details',
          { open: assets.length <= 8 },
          h('summary', {}, `Import settings of ${assets.length} asset${assets.length === 1 ? '' : 's'}`),
          h(
            'table',
            { class: 'items' },
            h('tbody', {}, ...assets.map((c) => h('tr', {}, pathCell('path' in c ? c.path : ''), h('td', { class: 'num' }, describe(c))))),
          ),
        )
      : null,
    h(
      'p',
      { class: 'muted small' },
      'Close the project in Unity first. If it’s in version control, commit before you go on, so you can review the changes. Shrinkray also keeps a record, so Undo can put the settings back.',
    ),
    h('div', { class: 'row' }, h('button', { onclick: () => void startRun(), disabled: !!p.problem }, 'Apply and rebuild'), back),
    p.problem ? h('p', { class: 'bad small' }, p.problem) : null,
  ];
}

function runningView(): Child[] {
  const a = state.apply;
  return [
    h(
      'div',
      { class: 'running' },
      h('span', { class: 'spinner', 'aria-hidden': 'true' }),
      h(
        'div',
        {},
        h('p', {}, a.mode === 'apply' ? `Rebuilding with Unity ${a.project?.unityVersion ?? ''}` : 'Undoing the changes with Unity'),
        h('p', { class: 'muted small', id: 'run-progress', role: 'status' }, a.progress),
      ),
      h('span', { class: 'num muted', id: 'run-elapsed' }, duration(Date.now() - a.startedAt)),
    ),
    h('p', { class: 'muted small' }, 'Unity works in the background without a window. A WebGL build takes a few minutes; the first one of a project takes longest.'),
    h('div', { class: 'row' }, h('button', { class: 'secondary', onclick: () => void cancelRun() }, 'Stop')),
  ];
}

function doneView(outcome: RunOutcome): Child[] {
  const a = state.apply;
  const result = outcome.result;
  const back = h('button', { class: 'secondary', onclick: () => ((a.phase = 'idle'), render()) }, 'Done');
  const lists = [
    result?.applied.length
      ? h('details', {}, h('summary', {}, `Changed (${result.applied.length})`), h('ul', { class: 'change-list' }, ...result.applied.map((t) => h('li', {}, t))))
      : null,
    result?.skipped.length
      ? h('details', {}, h('summary', {}, `Left as they were (${result.skipped.length})`), h('ul', { class: 'change-list muted' }, ...result.skipped.map((t) => h('li', {}, t))))
      : null,
  ];
  if (!outcome.ok) {
    return [
      h('p', { class: 'big' }, outcome.cancelled ? 'Stopped' : 'That didn’t work'),
      h('p', { class: outcome.cancelled ? 'muted' : 'bad' }, outcome.error ?? 'Unity stopped before it finished.'),
      result?.undoPath ? h('p', { class: 'muted small' }, 'The settings Shrinkray changed before that stay changed. Undo puts them back.') : null,
      ...lists,
      h('div', { class: 'row' }, h('button', { class: 'secondary', onclick: () => void reveal(outcome.logPath) }, 'Show Unity’s log'), back),
    ];
  }
  if (a.mode === 'revert') return [h('p', { class: 'big' }, 'Settings put back'), ...lists, h('div', { class: 'row' }, back)];

  const before = a.before ? downloadSize(a.before) : null;
  const after = a.after ? downloadSize(a.after) : null;
  const delta = before !== null && after !== null ? after - before : null;
  return [
    h('p', { class: 'big' }, 'New build ready'),
    h(
      'div',
      { class: 'headline' },
      before !== null ? h('div', {}, h('p', { class: 'muted small' }, 'Before'), h('p', { class: 'number dim' }, bytes(before))) : null,
      after !== null ? h('div', {}, h('p', { class: 'muted small' }, 'Players download now'), h('p', { class: 'number' }, bytes(after))) : null,
      delta !== null && before
        ? h(
            'div',
            {},
            h('p', { class: 'muted small' }, 'Difference'),
            h('p', { class: `number ${delta < 0 ? 'good' : delta > 0 ? 'bad' : 'dim'}` }, `${signedBytes(delta)} (${delta < 0 ? "−" : "+"}${percent(Math.abs(delta), before)})`),
          )
        : null,
    ),
    h('p', { class: 'mono small path', title: outcome.outputPath ?? '' }, outcome.outputPath ?? ''),
    result?.buildSeconds ? h('p', { class: 'muted small' }, `Unity built it in ${duration(result.buildSeconds * 1000)}.`) : null,
    h(
      'div',
      { class: 'row' },
      h('button', { onclick: () => void saveZip() }, 'Save as .zip…'),
      h('button', { class: 'secondary', onclick: () => void reveal(outcome.outputPath!) }, 'Show in folder'),
      h('button', { class: 'secondary', onclick: () => void openNewBuild() }, 'Open it in Shrinkray'),
      back,
    ),
    ...lists,
    h('p', { class: 'muted small' }, 'Test the new build before you upload it. Undo puts the project settings back.'),
  ];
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

void listen<string>('unity-progress', (event) => {
  state.apply.progress = event.payload;
  updateProgress();
});
void listen<RunOutcome>('unity-done', (event) => void finishRun(event.payload));
window.setInterval(() => {
  if (state.apply.phase === 'running') updateProgress();
}, 1000);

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
