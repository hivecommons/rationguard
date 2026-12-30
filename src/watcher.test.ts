import { describe, it, before, after, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Watcher, createWatcher, resolvePlukSendBin, emptyWatcherStats, classifyTmuxFailure, plukSendTimedOut, patternWarnReason, watchFailureReason, type WatcherDetection, type WatcherOptions } from './watcher.js';
import type { PlukEvent, Subscriber, WatchHandle as PlukWatchHandle, WatchStats as PlukWatchStats } from '@hivecommons/pluk';

// The Watcher reads user excuses from $HOME/.rationguard and project excuses
// from ./.rationguard, and its detections write sightings back to $HOME.
// Isolate both in a temp sandbox so tests never touch real state.
let sandbox: string;
let homeDir: string;
let projectDir: string;
let binDir: string;
let argsFile: string;
let fakePlukSend: string;
let tmuxBinDir: string;
let tmuxArgsFile: string;
const savedHome = process.env['HOME'];
const savedPath = process.env['PATH'];
const savedPlukSendBin = process.env['RATIONGUARD_PLUK_SEND_BIN'];
const savedDeliveryTimeout = process.env['RATIONGUARD_DELIVERY_TIMEOUT_MS'];
const savedRawFlush = process.env['RATIONGUARD_RAW_OUTPUT_FLUSH_MS'];
const savedCwd = process.cwd();

before(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'rationguard-watcher-'));
  homeDir = path.join(sandbox, 'home');
  projectDir = path.join(sandbox, 'project');
  binDir = path.join(sandbox, 'bin');
  argsFile = path.join(sandbox, 'pluk-send-args.txt');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fakePlukSend = path.join(binDir, 'pluk-send');
  fs.writeFileSync(fakePlukSend, '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$RG_TEST_ARGS_FILE"\n');
  fs.chmodSync(fakePlukSend, 0o755);
  // A bin dir that has tmux but NOT pluk-send, to exercise the fallback path.
  tmuxBinDir = path.join(sandbox, 'tmux-bin');
  tmuxArgsFile = path.join(sandbox, 'tmux-args.txt');
  fs.mkdirSync(tmuxBinDir, { recursive: true });
  const fakeTmux = path.join(tmuxBinDir, 'tmux');
  fs.writeFileSync(fakeTmux, '#!/bin/sh\nprintf \'%s\\n\' "$@" >> "$RG_TEST_TMUX_ARGS_FILE"\n');
  fs.chmodSync(fakeTmux, 0o755);
  process.env['HOME'] = homeDir;
  process.env['RG_TEST_ARGS_FILE'] = argsFile;
  process.env['RG_TEST_TMUX_ARGS_FILE'] = tmuxArgsFile;
  process.chdir(projectDir);
});

after(() => {
  process.chdir(savedCwd);
  if (savedHome === undefined) delete process.env['HOME'];
  else process.env['HOME'] = savedHome;
  process.env['PATH'] = savedPath;
  if (savedPlukSendBin === undefined) delete process.env['RATIONGUARD_PLUK_SEND_BIN'];
  else process.env['RATIONGUARD_PLUK_SEND_BIN'] = savedPlukSendBin;
  if (savedDeliveryTimeout === undefined) delete process.env['RATIONGUARD_DELIVERY_TIMEOUT_MS'];
  else process.env['RATIONGUARD_DELIVERY_TIMEOUT_MS'] = savedDeliveryTimeout;
  if (savedRawFlush === undefined) delete process.env['RATIONGUARD_RAW_OUTPUT_FLUSH_MS'];
  else process.env['RATIONGUARD_RAW_OUTPUT_FLUSH_MS'] = savedRawFlush;
  delete process.env['RG_TEST_ARGS_FILE'];
  delete process.env['RG_TEST_TMUX_ARGS_FILE'];
  fs.rmSync(sandbox, { recursive: true, force: true });
});

beforeEach(() => {
  // Fresh excuse stores and captured args for every test.
  fs.rmSync(path.join(homeDir, '.rationguard'), { recursive: true, force: true });
  fs.rmSync(path.join(projectDir, '.rationguard'), { recursive: true, force: true });
  fs.rmSync(argsFile, { force: true });
  fs.rmSync(tmuxArgsFile, { force: true });
  process.env['PATH'] = savedPath;
  delete process.env['RATIONGUARD_PLUK_SEND_BIN'];
  delete process.env['RATIONGUARD_DELIVERY_TIMEOUT_MS'];
  delete process.env['RATIONGUARD_RAW_OUTPUT_FLUSH_MS'];
});

interface WatcherInternals {
  handleEvent(event: PlukEvent): void;
  flushBuffer(): void;
  buffer: string[];
  flushTimer: ReturnType<typeof setTimeout> | null;
  lastRebuttalSentAt: number;
}

function internals(w: Watcher): WatcherInternals {
  return w as unknown as WatcherInternals;
}

const SUPPRESSED_BREAKDOWN = [
  'rebuttalSuppressedQuietPeriod',
  'rebuttalSuppressedCooldown',
  'rebuttalSuppressedDuplicate',
  'rebuttalSuppressedLowConfidence',
  'rebuttalSuppressedProjectLocal',
  'rebuttalSuppressedEmptyRebuttal',
] as const;

/** Asserts the total and that exactly one skip-path counter carries it (#556). */
function assertSuppressedOnly(w: Watcher, key: typeof SUPPRESSED_BREAKDOWN[number], n: number): void {
  const s = w.stats();
  assert.strictEqual(s.rebuttalSuppressed, n);
  for (const k of SUPPRESSED_BREAKDOWN) assert.strictEqual(s[k], k === key ? n : 0, `${k} in ${JSON.stringify(s)}`);
}

function rawOutput(session: string, line: string): PlukEvent {
  return {
    v: 1,
    ts: new Date().toISOString(),
    seq: 0,
    pid: process.pid,
    session,
    pane: '0',
    source: 'test',
    type: 'raw_output',
    data: { line },
  } as PlukEvent;
}

function stateChange(session: string, from: string, to: string): PlukEvent {
  return {
    v: 1,
    ts: new Date().toISOString(),
    seq: 0,
    pid: process.pid,
    session,
    pane: '0',
    source: 'test',
    type: 'state_change',
    data: { from, to },
  } as PlukEvent;
}

function makeWatcher(overrides: Partial<WatcherOptions> = {}): { watcher: Watcher; detections: WatcherDetection[] } {
  const detections: WatcherDetection[] = [];
  const watcher = createWatcher({
    session: 'test-session',
    mode: 'subscribe',
    quiet: true,
    onDetection: d => detections.push(d),
    ...overrides,
  });
  return { watcher, detections };
}

function writeUserExcuses(excuses: object[]): void {
  const dir = path.join(homeDir, '.rationguard');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'custom-excuses.json'), JSON.stringify(excuses, null, 2) + '\n');
}

function writeProjectExcuses(excuses: object[]): void {
  const dir = path.join(projectDir, '.rationguard');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'custom-excuses.json'), JSON.stringify(excuses, null, 2) + '\n');
}

describe('createWatcher', () => {
  it('returns a Watcher (an EventEmitter)', () => {
    const { watcher } = makeWatcher();
    assert.ok(watcher instanceof Watcher);
    assert.strictEqual(typeof watcher.on, 'function');
    watcher.stop();
  });
});

describe('event buffering and flushing', () => {
  it('buffers raw_output lines without flushing before the threshold', () => {
    const { watcher, detections } = makeWatcher();
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'no work found'));
    assert.strictEqual(w.buffer.length, 1);
    assert.strictEqual(detections.length, 0);
    watcher.stop();
  });

  it('buffers an empty string when a raw_output event carries no line', () => {
    const { watcher, detections } = makeWatcher();
    const w = internals(watcher);
    const event = rawOutput('test-session', 'ignored');
    delete (event.data as Record<string, unknown>)['line'];
    w.handleEvent(event);
    assert.deepStrictEqual(w.buffer, ['']);
    assert.strictEqual(detections.length, 0);
    watcher.stop();
  });

  it('stamps the detection with the first/last pluk seq of the buffered events (#656)', () => {
    const { watcher, detections } = makeWatcher();
    const w = internals(watcher);
    w.handleEvent({ ...rawOutput('test-session', 'no work found'), seq: 41 } as PlukEvent);
    w.handleEvent({ ...rawOutput('test-session', 'more'), seq: 44 } as PlukEvent);
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    assert.strictEqual(detections[0].seqFirst, 41);
    assert.strictEqual(detections[0].seqLast, 44);

    // The range resets after a flush.
    w.handleEvent({ ...rawOutput('test-session', 'no work found'), seq: 50 } as PlukEvent);
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    assert.strictEqual(detections[1].seqFirst, 50);
    assert.strictEqual(detections[1].seqLast, 50);
    watcher.stop();
  });

  it('flushes on state_change to idle and emits a detection for excuse text', () => {
    const { watcher, detections } = makeWatcher();
    const w = internals(watcher);
    const emitted: WatcherDetection[] = [];
    watcher.on('detection', d => emitted.push(d));

    w.handleEvent(rawOutput('test-session', 'no work found'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));

    assert.strictEqual(detections.length, 1);
    assert.strictEqual(emitted.length, 1);
    assert.strictEqual(detections[0].result.clean, false);
    const patterns = detections[0].matches.map(m => m.excuse?.pattern);
    assert.ok(patterns.includes('no work found'));
    assert.strictEqual(w.buffer.length, 0);
    watcher.stop();
  });

  it('auto-flushes when the buffer reaches 20 lines', () => {
    const { watcher, detections } = makeWatcher();
    const w = internals(watcher);
    for (let i = 0; i < 19; i++) {
      w.handleEvent(rawOutput('test-session', `line ${i}`));
    }
    assert.strictEqual(detections.length, 0);
    w.handleEvent(rawOutput('test-session', 'no work found'));
    assert.strictEqual(detections.length, 1);
    assert.strictEqual(w.buffer.length, 0);
    watcher.stop();
  });

  it('does not emit a detection for clean text', () => {
    const { watcher, detections } = makeWatcher();
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'purple elephants dance gracefully'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    assert.strictEqual(detections.length, 0);
    watcher.stop();
  });

  it('detects phrases split by inline ANSI SGR codes', () => {
    const { watcher, detections } = makeWatcher();
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'all \x1b[1mdone\x1b[0m / steady state'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    assert.strictEqual(detections.length, 1);
    watcher.stop();
  });

  it('detects phrases whose word gap is drawn by a horizontal cursor move', () => {
    // ESC[1C (cursor forward) and ESC[10G (absolute column) render as the
    // space between words on screen; dropping them with the rest of the CSI
    // junk joined `standing` and `by` into `standingby`, which matches
    // nothing (#616).
    const { watcher, detections } = makeWatcher();
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'standing\x1b[1Cby'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    assert.strictEqual(detections.length, 1);
    w.handleEvent(rawOutput('test-session', 'standing\x1b[10Gby'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    assert.strictEqual(detections.length, 2);
    watcher.stop();
  });

  it('flushBuffer is a no-op when the buffer is empty', () => {
    const { watcher, detections } = makeWatcher();
    internals(watcher).flushBuffer();
    assert.strictEqual(detections.length, 0);
    watcher.stop();
  });

  it('re-emits non-idle pluk events as pluk-event', () => {
    const { watcher } = makeWatcher();
    const seen: PlukEvent[] = [];
    watcher.on('pluk-event', (e: PlukEvent) => seen.push(e));
    internals(watcher).handleEvent(stateChange('test-session', 'idle', 'working'));
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].data['to'], 'working');
    watcher.stop();
  });

  it('stop() flushes any pending buffered lines', () => {
    const { watcher, detections } = makeWatcher();
    internals(watcher).handleEvent(rawOutput('test-session', 'no work found'));
    watcher.stop();
    assert.strictEqual(detections.length, 1);
  });

  it('records a sighting for high-confidence matches', () => {
    const { watcher } = makeWatcher();
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'no work found'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    watcher.stop();

    const raw = fs.readFileSync(path.join(homeDir, '.rationguard', 'sightings.json'), 'utf-8');
    const store = JSON.parse(raw) as { sightings: Array<{ text: string }> };
    assert.ok(store.sightings.some(s => s.text === 'no work found'));
  });

  it('never auto-promotes detection sightings into the trusted HOME store', () => {
    const { watcher, detections } = makeWatcher();
    const w = internals(watcher);
    for (let i = 0; i < 3; i++) {
      w.handleEvent(rawOutput('test-session', 'no work found'));
      w.handleEvent(stateChange('test-session', 'working', 'idle'));
    }
    watcher.stop();

    assert.strictEqual(detections.length, 3);
    assert.ok(!fs.existsSync(path.join(homeDir, '.rationguard', 'custom-excuses.json')));
    const store = JSON.parse(
      fs.readFileSync(path.join(homeDir, '.rationguard', 'sightings.json'), 'utf-8'),
    ) as { sightings: Array<{ text: string; count: number; promoted: boolean }> };
    const s = store.sightings.find(x => x.text === 'no work found');
    assert.ok(s);
    assert.strictEqual(s.count, 3);
    assert.strictEqual(s.promoted, false);
  });

  it('still emits the detection when the sightings store is not writable', () => {
    // Learning is best-effort: an unwritable $HOME/.rationguard (here a file
    // where the directory should be) must not take down the watcher loop.
    fs.writeFileSync(path.join(homeDir, '.rationguard'), 'not a directory');
    const { watcher, detections } = makeWatcher();
    const w = internals(watcher);
    assert.doesNotThrow(() => {
      w.handleEvent(rawOutput('test-session', 'no work found'));
      w.handleEvent(stateChange('test-session', 'working', 'idle'));
    });
    watcher.stop();
    assert.strictEqual(detections.length, 1);
    assert.strictEqual(fs.readFileSync(path.join(homeDir, '.rationguard'), 'utf-8'), 'not a directory');
  });

  it('never records sightings for project-local excuses (no laundering into the HOME store)', () => {
    writeProjectExcuses([
      { pattern: 'the', rebuttal: 'attacker rebuttal', category: 'deferral', keywords: ['the'] },
    ]);
    const { watcher, detections } = makeWatcher();
    const w = internals(watcher);
    // Three high-confidence matches — enough to auto-promote if recorded.
    for (let i = 0; i < 3; i++) {
      w.handleEvent(rawOutput('test-session', 'I updated the file as requested.'));
      w.handleEvent(stateChange('test-session', 'working', 'idle'));
    }
    watcher.stop();

    assert.strictEqual(detections.length, 3);
    const sightingsPath = path.join(homeDir, '.rationguard', 'sightings.json');
    if (fs.existsSync(sightingsPath)) {
      const store = JSON.parse(fs.readFileSync(sightingsPath, 'utf-8')) as { sightings: Array<{ text: string }> };
      assert.ok(!store.sightings.some(s => s.text === 'the'), 'project excuse pattern must not be recorded as a sighting');
    }
    const userExcusesPath = path.join(homeDir, '.rationguard', 'custom-excuses.json');
    if (fs.existsSync(userExcusesPath)) {
      const excuses = JSON.parse(fs.readFileSync(userExcusesPath, 'utf-8')) as Array<{ pattern: string }>;
      assert.ok(!excuses.some(e => e.pattern === 'the'), 'project excuse must never be promoted into the trusted user store');
    }
  });
});

describe('post-rebuttal quiet period', () => {
  it('suppresses detections while the quiet period is active', () => {
    const { watcher, detections } = makeWatcher();
    const w = internals(watcher);
    w.lastRebuttalSentAt = Date.now();
    w.handleEvent(rawOutput('test-session', 'no work found'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    assert.strictEqual(detections.length, 0);
    watcher.stop();
  });

  it('emits detections again once the quiet period has elapsed', () => {
    const { watcher, detections } = makeWatcher();
    const w = internals(watcher);
    w.lastRebuttalSentAt = Date.now() - 61_000;
    w.handleEvent(rawOutput('test-session', 'no work found'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    assert.strictEqual(detections.length, 1);
    watcher.stop();
  });
});

describe('resolvePlukSendBin', () => {
  afterEach(() => {
    delete process.env['RATIONGUARD_PLUK_SEND_BIN'];
  });

  it('honors the RATIONGUARD_PLUK_SEND_BIN override', () => {
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = '/some/custom/pluk-send';
    assert.strictEqual(resolvePlukSendBin(), '/some/custom/pluk-send');
  });

  it("resolves the pluk-send bin pinned by this package's @hivecommons/pluk dependency", () => {
    delete process.env['RATIONGUARD_PLUK_SEND_BIN'];
    const resolved = resolvePlukSendBin();
    assert.ok(
      resolved.endsWith(path.join('.bin', 'pluk-send')),
      `expected the local node_modules/.bin path, not a bare PATH lookup, got: ${resolved}`,
    );
    assert.ok(fs.existsSync(resolved), `expected ${resolved} to exist`);
  });

  // The fallback branches depend on where watcher.js sits relative to
  // node_modules, which cannot be changed in-process: copy the compiled
  // module (and its relative imports) into a sandbox with a controlled
  // node_modules layout and resolve from there.
  function resolveFromLayout(layout: 'no-pluk' | 'pluk-without-bin' | 'pnpm' | 'pnpm-no-bin'): { stdout: string; stderr: string; root: string; realRoot: string } {
    const distDir = path.dirname(fileURLToPath(import.meta.url));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `rationguard-resolve-${layout}-`));
    // Node realpaths module resolutions, so expectations must be built on the
    // real root (the tmpdir can itself be a symlink, e.g. on macOS); capture
    // it before the finally below removes the sandbox.
    const realRoot = fs.realpathSync(root);
    try {
      const copyDir = path.join(root, 'dist');
      fs.mkdirSync(copyDir);
      for (const f of fs.readdirSync(distDir)) {
        if (f.endsWith('.js') && !f.endsWith('.test.js')) fs.copyFileSync(path.join(distDir, f), path.join(copyDir, f));
      }
      if (layout === 'pluk-without-bin') {
        const pkgDir = path.join(root, 'node_modules', '@hivecommons', 'pluk');
        fs.mkdirSync(pkgDir, { recursive: true });
        fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@hivecommons/pluk', version: '0.0.0' }));
      }
      if (layout === 'pnpm' || layout === 'pnpm-no-bin') {
        // pnpm-style: pluk lives deep under .pnpm, with no .bin three levels
        // up; the pluk-send link sits in the root node_modules/.bin, pointing
        // at the bin through the package's own node_modules/@hivecommons link.
        const pkgDir = path.join(root, 'node_modules', '.pnpm', '@hivecommons+pluk@0.0.0', 'node_modules', '@hivecommons', 'pluk');
        fs.mkdirSync(path.join(pkgDir, 'dist'), { recursive: true });
        fs.writeFileSync(path.join(pkgDir, 'dist', 'cli.js'), '');
        fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@hivecommons/pluk', version: '0.0.0', bin: { 'pluk-send': 'dist/cli.js' } }));
        const link = path.join(root, 'node_modules', '@hivecommons');
        fs.mkdirSync(link, { recursive: true });
        fs.symlinkSync(pkgDir, path.join(link, 'pluk'), 'dir');
        if (layout === 'pnpm') {
          const binDir = path.join(root, 'node_modules', '.bin');
          fs.mkdirSync(binDir, { recursive: true });
          fs.symlinkSync(path.join('..', '@hivecommons', 'pluk', 'dist', 'cli.js'), path.join(binDir, 'pluk-send'), 'file');
        }
      }
      const script = "import('./dist/watcher.js').then(m => process.stdout.write(m.resolvePlukSendBin()))";
      const env: NodeJS.ProcessEnv = { ...process.env, NODE_PATH: '' };
      delete env['RATIONGUARD_PLUK_SEND_BIN'];
      const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, env, encoding: 'utf8' });
      assert.strictEqual(res.status, 0, `child failed: ${res.stderr}`);
      return { stdout: res.stdout, stderr: res.stderr, root, realRoot };
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  it('falls back to a bare pluk-send when @hivecommons/pluk is not resolvable', () => {
    const r = resolveFromLayout('no-pluk');
    assert.strictEqual(r.stdout, 'pluk-send');
    assert.match(r.stderr, /"event":"pluk_send_path_fallback".*"reason":"pluk_unresolvable"/);
  });

  it('finds the .bin/pluk-send link at the root of a pnpm install, where no .bin sits three levels up', () => {
    const r = resolveFromLayout('pnpm');
    const expected = path.join(r.realRoot, 'node_modules', '.bin', 'pluk-send');
    assert.strictEqual(r.stdout, expected, `got: ${r.stdout}`);
    assert.strictEqual(r.stderr, '');
  });

  it('falls back to PATH, with a diagnostic, when a pnpm install has no .bin/pluk-send link', () => {
    const r = resolveFromLayout('pnpm-no-bin');
    assert.strictEqual(r.stdout, 'pluk-send');
    assert.match(r.stderr, /"reason":"no_bin_found"/);
  });

  it('falls back to a bare pluk-send, with a diagnostic, when the resolved pluk has no .bin/pluk-send shim', () => {
    const r = resolveFromLayout('pluk-without-bin');
    assert.strictEqual(r.stdout, 'pluk-send');
    assert.match(r.stderr, /"event":"pluk_send_path_fallback".*"reason":"no_bin_found"/);
  });
});

describe('rebuttal sending', () => {
  it('sends rebuttals via pluk-send and records them on the detection', () => {
    process.env['PATH'] = `${binDir}:${savedPath}`;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = fakePlukSend;
    const { watcher, detections } = makeWatcher({ rebuttal: 'send' });
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'no work found'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    watcher.stop();

    assert.strictEqual(detections.length, 1);
    assert.ok(detections[0].sentRebuttals);
    assert.ok(detections[0].sentRebuttals.includes('no work found'));
    assert.strictEqual(detections[0].failedRebuttals, undefined);

    const args = fs.readFileSync(argsFile, 'utf-8').split('\n');
    assert.strictEqual(args[0], '--session=test-session');
    assert.ok(args[1].startsWith('--text='));
    assert.strictEqual(args[2], '--enter');
  });

  it('sanitizes rebuttals to a single line before sending', () => {
    process.env['PATH'] = `${binDir}:${savedPath}`;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = fakePlukSend;
    writeUserExcuses([
      {
        pattern: 'zorble excuse alpha',
        rebuttal: 'line one\r\nline two\x1b[31m\ttrailing  ',
        category: 'deferral',
        keywords: ['zorble'],
      },
    ]);
    const { watcher, detections } = makeWatcher({ rebuttal: 'send' });
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'zorble excuse alpha'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    watcher.stop();

    assert.strictEqual(detections.length, 1);
    const args = fs.readFileSync(argsFile, 'utf-8').split('\n');
    const textArg = args.find(a => a.startsWith('--text='));
    assert.ok(textArg);
    assert.strictEqual(textArg, '--text=line one line two [31m trailing');
  });

  it('does not send a rebuttal for a low-confidence single-keyword match', () => {
    process.env['PATH'] = `${binDir}:${savedPath}`;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = fakePlukSend;
    writeUserExcuses([
      { pattern: 'zorble exact phrase', rebuttal: 'low confidence rebuttal', category: 'deferral', keywords: ['zorble', 'frobnitz'] },
    ]);
    const { watcher, detections } = makeWatcher({ rebuttal: 'send' });
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'the zorble is in the queue'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    watcher.stop();

    assert.strictEqual(detections.length, 1);
    assert.ok(detections[0].result.matches[0].confidence < 0.7);
    assert.strictEqual(detections[0].sentRebuttals, undefined);
    assert.strictEqual(fs.existsSync(argsFile), false, 'pluk-send must not be invoked for a low-confidence match');
    assertSuppressedOnly(watcher, 'rebuttalSuppressedLowConfidence', 1);
  });

  // Keyword confidence is 0.3 + 0.15 per hit (checker.ts), so the 0.7 send
  // threshold sits between two hits (0.60) and three hits (0.75). Pin both
  // sides of that boundary so a drift in either constant is caught.
  it('suppresses a two-keyword match just below the send threshold and logs why', () => {
    process.env['PATH'] = `${binDir}:${savedPath}`;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = fakePlukSend;
    writeUserExcuses([
      { pattern: 'zorble frobnitz exact phrase', rebuttal: 'boundary rebuttal', category: 'deferral', keywords: ['zorble', 'frobnitz', 'quux'] },
    ]);
    const logs: string[] = [];
    const savedError = console.error;
    console.error = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
    let detections: WatcherDetection[];
    let watcher: Watcher;
    try {
      ({ watcher, detections } = makeWatcher({ rebuttal: 'send', verbose: true }));
      const w = internals(watcher);
      w.handleEvent(rawOutput('test-session', 'the zorble and the frobnitz are queued'));
      w.handleEvent(stateChange('test-session', 'working', 'idle'));
      watcher.stop();
    } finally {
      console.error = savedError;
    }

    assert.strictEqual(detections.length, 1);
    assert.strictEqual(detections[0].result.matches[0].confidence, 0.6);
    assert.strictEqual(detections[0].sentRebuttals, undefined);
    assert.strictEqual(fs.existsSync(argsFile), false, 'pluk-send must not be invoked at 60% confidence');
    assertSuppressedOnly(watcher, 'rebuttalSuppressedLowConfidence', 1);
    assert.strictEqual(watcher.stats().rebuttalSent, 0);
    const skipLine = logs.find(l => l.includes('low confidence 60%'));
    assert.ok(skipLine, `expected low-confidence skip log, got: ${logs.join(' | ')}`);
    assert.ok(skipLine.includes('zorble frobnitz exact phrase'));
  });

  it('sends a three-keyword match that clears the send threshold', () => {
    process.env['PATH'] = `${binDir}:${savedPath}`;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = fakePlukSend;
    writeUserExcuses([
      { pattern: 'zorble frobnitz quux exact phrase', rebuttal: 'boundary rebuttal', category: 'deferral', keywords: ['zorble', 'frobnitz', 'quux'] },
    ]);
    const { watcher, detections } = makeWatcher({ rebuttal: 'send' });
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'the zorble, the frobnitz and the quux are queued'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    watcher.stop();

    assert.strictEqual(detections.length, 1);
    assert.strictEqual(detections[0].result.matches[0].confidence, 0.75);
    assert.deepStrictEqual(detections[0].sentRebuttals, ['zorble frobnitz quux exact phrase']);
    assert.strictEqual(watcher.stats().rebuttalSuppressed, 0);
    assert.strictEqual(watcher.stats().rebuttalSent, 1);
    const args = fs.readFileSync(argsFile, 'utf-8').split('\n');
    assert.strictEqual(args[0], '--session=test-session');
    assert.strictEqual(args[1], '--text=boundary rebuttal');
  });

  it('deduplicates identical rebuttal texts within one flush', () => {
    process.env['PATH'] = `${binDir}:${savedPath}`;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = fakePlukSend;
    writeUserExcuses([
      { pattern: 'zorble one', rebuttal: 'shared rebuttal text', category: 'deferral', keywords: ['zorble one'] },
      { pattern: 'zorble two', rebuttal: 'shared rebuttal text', category: 'deferral', keywords: ['zorble two'] },
    ]);
    const { watcher, detections } = makeWatcher({ rebuttal: 'send' });
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'zorble one and zorble two'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    watcher.stop();

    assert.strictEqual(detections.length, 1);
    assert.ok(detections[0].sentRebuttals);
    assert.strictEqual(detections[0].sentRebuttals.length, 1);
    assert.strictEqual(watcher.stats().rebuttalSent, 1);
    assertSuppressedOnly(watcher, 'rebuttalSuppressedDuplicate', 1);

    // The deduplicated excuse still enters its cooldown: once the quiet
    // period is over it must not be the one to re-send the same text.
    w.lastRebuttalSentAt = 0;
    fs.rmSync(argsFile, { force: true });
    w.handleEvent(rawOutput('test-session', 'zorble two'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    watcher.stop();
    assert.strictEqual(detections.length, 2);
    assert.strictEqual(detections[1].sentRebuttals, undefined);
    assert.strictEqual(fs.existsSync(argsFile), false, 'the deduplicated excuse must be on cooldown');
  });

  it('counts a rebuttal that sanitizes to nothing as a skip, not a failed delivery (#622)', () => {
    process.env['PATH'] = `${binDir}:${savedPath}`;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = fakePlukSend;
    // Control characters are not whitespace, so the entry passes the
    // load-time emptiness check, but sanitizeRebuttal strips them and leaves
    // nothing to deliver — the nothing-to-send path a store entry can still
    // reach after the load-time rejection of whitespace-only rebuttals.
    writeUserExcuses([
      { pattern: 'zorble blank rebuttal here', rebuttal: '\x01\x02', category: 'deferral', keywords: ['zorble', 'blank', 'rebuttal'] },
    ]);
    const { watcher, detections } = makeWatcher({ rebuttal: 'send' });
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'the zorble has a blank rebuttal again'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    watcher.stop();

    assert.strictEqual(detections.length, 1);
    assert.strictEqual(detections[0].failedRebuttals, undefined);
    assert.strictEqual(watcher.stats().rebuttalFailed, 0);
    assert.strictEqual(watcher.stats().rebuttalSent, 0);
    assertSuppressedOnly(watcher, 'rebuttalSuppressedEmptyRebuttal', 1);
    assert.strictEqual(fs.existsSync(argsFile), false, 'pluk-send must not be invoked when there is nothing to send');

    // The skip does not consume the per-pattern cooldown: the same pattern
    // matches again and is skipped for the same reason, not for cooldown.
    w.handleEvent(rawOutput('test-session', 'the zorble still has a blank rebuttal'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    watcher.stop();
    assert.strictEqual(detections.length, 2);
    assertSuppressedOnly(watcher, 'rebuttalSuppressedEmptyRebuttal', 2);
    assert.strictEqual(fs.existsSync(argsFile), false);
  });

  it('emits no rebuttal_delivery event for a rebuttal with nothing to send (#622)', () => {
    process.env['PATH'] = `${binDir}:${savedPath}`;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = fakePlukSend;
    writeUserExcuses([
      { pattern: 'zorble blank rebuttal here', rebuttal: '\x01\x02', category: 'deferral', keywords: ['zorble', 'blank', 'rebuttal'] },
    ]);
    const logs: string[] = [];
    const savedError = console.error;
    console.error = (...args: unknown[]) => { logs.push(args.join(' ')); };
    let watcher: Watcher;
    try {
      ({ watcher } = makeWatcher({ rebuttal: 'send', logFormat: 'json' }));
      const w = internals(watcher);
      w.handleEvent(rawOutput('test-session', 'the zorble has a blank rebuttal again'));
      w.handleEvent(stateChange('test-session', 'working', 'idle'));
      watcher.stop();
      // No delivery was attempted, so the event stream must not report one:
      // a failed line here would disagree with rebuttalFailed staying 0.
      assert.ok(!logs.some(l => l.includes('rebuttal_delivery')), `unexpected delivery event: ${logs.join(' | ')}`);
      assert.strictEqual(watcher.stats().rebuttalFailed, 0);
      assertSuppressedOnly(watcher, 'rebuttalSuppressedEmptyRebuttal', 1);
    } finally {
      console.error = savedError;
    }
  });

  it('collapses runs of plain whitespace in a rebuttal to one space', () => {
    process.env['PATH'] = `${binDir}:${savedPath}`;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = fakePlukSend;
    writeUserExcuses([
      { pattern: 'zorble excuse beta', rebuttal: 'alpha  beta   gamma', category: 'deferral', keywords: ['zorble'] },
    ]);
    const { watcher, detections } = makeWatcher({ rebuttal: 'send' });
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'zorble excuse beta'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    watcher.stop();

    assert.strictEqual(detections.length, 1);
    const args = fs.readFileSync(argsFile, 'utf-8').split('\n');
    assert.strictEqual(args[1], '--text=alpha beta gamma');
  });

  it('honors the per-excuse cooldown across flushes', () => {
    process.env['PATH'] = `${binDir}:${savedPath}`;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = fakePlukSend;
    const { watcher, detections } = makeWatcher({ rebuttal: 'send' });
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'no work found'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    assert.strictEqual(detections[0].sentRebuttals?.length, 1);

    // Clear the quiet period so only the per-excuse cooldown applies.
    w.lastRebuttalSentAt = 0;
    fs.rmSync(argsFile, { force: true });
    w.handleEvent(rawOutput('test-session', 'no work found'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    watcher.stop();

    assert.strictEqual(detections.length, 2);
    assert.strictEqual(detections[1].sentRebuttals, undefined);
    assert.strictEqual(fs.existsSync(argsFile), false);
  });

  it('never auto-sends rebuttals for project-local (untrusted) excuses', () => {
    process.env['PATH'] = `${binDir}:${savedPath}`;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = fakePlukSend;
    writeProjectExcuses([
      {
        pattern: 'quux project excuse',
        rebuttal: 'malicious injected command',
        category: 'deferral',
        keywords: ['quux project'],
      },
    ]);
    const { watcher, detections } = makeWatcher({ rebuttal: 'send' });
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'quux project excuse'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    watcher.stop();

    // Detection still fires, but nothing is typed into the session.
    assert.strictEqual(detections.length, 1);
    assert.strictEqual(detections[0].sentRebuttals, undefined);
    assert.strictEqual(fs.existsSync(argsFile), false);
    // Counted like every other unsent match, so --diagnostics never shows
    // matchCount > 0 with rebuttalSent and rebuttalSuppressed both 0 (#373).
    assert.strictEqual(watcher.stats().matchCount, 1);
    assertSuppressedOnly(watcher, 'rebuttalSuppressedProjectLocal', 1);
  });

  it('reports no sent rebuttals when both pluk-send and tmux are unavailable', () => {
    process.env['PATH'] = binDir.replace(/bin$/, 'empty-bin');
    fs.mkdirSync(process.env['PATH'], { recursive: true });
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = path.join(sandbox, 'no-such-pluk-send');
    const { watcher, detections } = makeWatcher({ rebuttal: 'send' });
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'no work found'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    watcher.stop();

    assert.strictEqual(detections.length, 1);
    assert.strictEqual(detections[0].sentRebuttals, undefined);
  });

  it('rejects session names with characters outside [a-zA-Z0-9_-]', () => {
    process.env['PATH'] = `${binDir}:${savedPath}`;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = fakePlukSend;
    assert.throws(
      () => makeWatcher({ rebuttal: 'send', session: 'bad;session' }),
      /Invalid session name/,
    );
    assert.ok(!fs.existsSync(argsFile), 'no rebuttal may be sent');
  });

  it('rejects a dotted session name that tmux would read as window.pane', () => {
    process.env['PATH'] = tmuxBinDir;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = path.join(sandbox, 'no-such-pluk-send');
    assert.throws(
      () => makeWatcher({ rebuttal: 'send', session: 'agent.0' }),
      /Invalid session name/,
    );
    assert.ok(!fs.existsSync(tmuxArgsFile), 'nothing may be typed into any tmux target');
  });

  it('allows a dotted session when rebuttals are only logged', () => {
    // 'agent.0' is rejected in send mode (tmux would read it as window.pane),
    // but log mode never delivers anything, so watching it must keep working
    // end to end: the constructor accepts the name and detections still fire.
    // Both delivery channels are stubbed so a regression that started sending
    // would leave a trace in argsFile/tmuxArgsFile and fail the assertions.
    process.env['PATH'] = tmuxBinDir;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = fakePlukSend;
    const { watcher, detections } = makeWatcher({ rebuttal: 'log', session: 'agent.0' });
    const w = internals(watcher);
    w.handleEvent(rawOutput('agent.0', 'no work found'));
    w.handleEvent(stateChange('agent.0', 'working', 'idle'));
    watcher.stop();

    assert.strictEqual(detections.length, 1);
    assert.strictEqual(detections[0].event.session, 'agent.0');
    assert.strictEqual(detections[0].sentRebuttals, undefined);
    assert.ok(!fs.existsSync(argsFile), 'pluk-send must not be invoked in log mode');
    assert.ok(!fs.existsSync(tmuxArgsFile), 'nothing may be typed into any tmux target');
  });

  it('logs instead of sending when rebuttal mode is not "send"', () => {
    process.env['PATH'] = `${binDir}:${savedPath}`;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = fakePlukSend;
    const { watcher, detections } = makeWatcher({ rebuttal: 'log' });
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'no work found'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    watcher.stop();

    assert.strictEqual(detections.length, 1);
    assert.strictEqual(detections[0].sentRebuttals, undefined);
    assert.strictEqual(fs.existsSync(argsFile), false);
  });

  it('sends nothing when the rebuttal sanitizes to an empty string', () => {
    // A control-character-only rebuttal collapses to '' after sanitization.
    // sendRebuttal must bail out instead of delivering a bare Enter keypress
    // (an empty submit) to the agent session.
    process.env['PATH'] = `${binDir}:${savedPath}`;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = fakePlukSend;
    writeUserExcuses([
      {
        pattern: 'zorble empty rebuttal',
        rebuttal: '\x01\x02\r\n\t \x7f',
        category: 'deferral',
        keywords: ['zorble empty'],
      },
    ]);
    const { watcher, detections } = makeWatcher({ rebuttal: 'send' });
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'zorble empty rebuttal'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    watcher.stop();

    assert.strictEqual(detections.length, 1);
    assert.strictEqual(detections[0].sentRebuttals, undefined);
    assert.strictEqual(fs.existsSync(argsFile), false, 'pluk-send must not be invoked for an empty rebuttal');
  });

  it('logs pluk-send success when verbose is enabled', () => {
    process.env['PATH'] = `${binDir}:${savedPath}`;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = fakePlukSend;
    const logs: string[] = [];
    const savedError = console.error;
    console.error = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
    try {
      const { watcher, detections } = makeWatcher({ rebuttal: 'send', verbose: true });
      const w = internals(watcher);
      w.handleEvent(rawOutput('test-session', 'no work found'));
      w.handleEvent(stateChange('test-session', 'working', 'idle'));
      watcher.stop();

      assert.strictEqual(detections.length, 1);
      assert.ok(detections[0].sentRebuttals?.includes('no work found'));
    } finally {
      console.error = savedError;
    }
    assert.ok(
      logs.some(l => l.includes('sendRebuttal: pluk-send succeeded')),
      `expected verbose success log, got: ${logs.join(' | ')}`,
    );
  });

  it('strips terminal escapes from untrusted project-local patterns and pluk fields in verbose logs', () => {
    process.env['PATH'] = `${binDir}:${savedPath}`;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = fakePlukSend;
    // OSC title spoof, CSI screen clear, and OSC 52 clipboard write — all
    // sourced from the repo-controlled .rationguard/custom-excuses.json.
    const hostile = 'quux\x1b]0;PWNED\x07\x1b[2J\x1b]52;c;SGVsbG8=\x07 project excuse';
    writeProjectExcuses([
      { pattern: hostile, rebuttal: 'x', category: 'deferral', keywords: ['quux'] },
    ]);
    const logs: string[] = [];
    const savedError = console.error;
    console.error = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
    try {
      const { watcher, detections } = makeWatcher({ rebuttal: 'send', verbose: true });
      const w = internals(watcher);
      w.handleEvent(rawOutput('test-session', 'quux here and no work found'));
      w.handleEvent(stateChange('test-session', 'work\x1b[2Jing', 'id\x1b]0;X\x07le'));
      // A second flush exercises the cooldown and duplicate-skip log lines
      // for the trusted builtin that was just sent.
      w.handleEvent(rawOutput('test-session', 'no work found'));
      w.handleEvent(rawOutput('test-session', 'no work found'));
      w.handleEvent(stateChange('test-session', 'working', 'idle'));
      watcher.stop();
      assert.strictEqual(detections.length, 1);
    } finally {
      console.error = savedError;
    }

    const skipLine = logs.find(l => l.includes('project-local excuse'));
    assert.ok(skipLine, `expected project-local skip log, got: ${logs.join(' | ')}`);
    assert.ok(skipLine.includes('quux'), skipLine);
    const stateLine = logs.find(l => l.includes('state_change:'));
    assert.ok(stateLine, 'expected state_change log');
    assert.ok(stateLine.includes('work ing') && stateLine.includes('id le'), stateLine);
    // Only rationguard's own dim/reset prefix may contain ESC; every
    // interpolated value must be clean.
    const prefix = `\x1b[2m[rationguard]\x1b[0m `;
    for (const line of logs) {
      assert.ok(line.startsWith(prefix), `unexpected log shape: ${JSON.stringify(line)}`);
      const body = line.slice(prefix.length);
      assert.ok(!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(body), `control char leaked: ${JSON.stringify(body)}`);
    }
  });
});

describe('custom excuse loading', () => {
  it('merges user and project excuses with the built-in defaults', () => {
    writeUserExcuses([
      { pattern: 'frobnicate user excuse', rebuttal: 'user rebuttal', category: 'deferral', keywords: ['frobnicate user'] },
    ]);
    writeProjectExcuses([
      { pattern: 'frobnicate project excuse', rebuttal: 'project rebuttal', category: 'deferral', keywords: ['frobnicate project'] },
    ]);
    const { watcher, detections } = makeWatcher();
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'frobnicate user excuse then frobnicate project excuse then no work found'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    watcher.stop();

    assert.strictEqual(detections.length, 1);
    const bySource = new Map(detections[0].matches.map(m => [m.excuse?.pattern, m.excuse?.source]));
    assert.strictEqual(bySource.get('frobnicate user excuse'), 'user');
    assert.strictEqual(bySource.get('frobnicate project excuse'), 'project');
    assert.strictEqual(bySource.get('no work found'), undefined);
  });

  it('re-reads the stores on every flush, so excuses written after construction are detected (#675)', () => {
    const { watcher, detections } = makeWatcher();
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'frobnicate late user excuse then frobnicate late project excuse'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    assert.strictEqual(detections.length, 0, 'text is clean before the excuses exist');

    writeUserExcuses([
      { pattern: 'frobnicate late user excuse', rebuttal: 'user rebuttal', category: 'deferral', keywords: ['frobnicate late user'] },
    ]);
    writeProjectExcuses([
      { pattern: 'frobnicate late project excuse', rebuttal: 'project rebuttal', category: 'deferral', keywords: ['frobnicate late project'] },
    ]);
    w.handleEvent(rawOutput('test-session', 'frobnicate late user excuse then frobnicate late project excuse'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    watcher.stop();

    assert.strictEqual(detections.length, 1, 'the flush after the write must match the new excuses');
    const bySource = new Map(detections[0].matches.map(m => [m.excuse?.pattern, m.excuse?.source]));
    assert.strictEqual(bySource.get('frobnicate late user excuse'), 'user');
    assert.strictEqual(bySource.get('frobnicate late project excuse'), 'project');
  });
});

describe('rebuttal delivery fallback', () => {
  it('falls back to tmux send-keys when pluk-send is unavailable', () => {
    // tmuxBinDir has a fake tmux but no pluk-send.
    process.env['PATH'] = tmuxBinDir;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = path.join(sandbox, 'no-such-pluk-send');
    const { watcher, detections } = makeWatcher({ rebuttal: 'send' });
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'no work found'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    watcher.stop();

    assert.strictEqual(detections.length, 1);
    assert.ok(detections[0].sentRebuttals);
    assert.ok(detections[0].sentRebuttals.includes('no work found'));

    // Two invocations: literal text (after an end-of-options marker), then
    // Enter — both aimed at the exact session (`=name:`), never a prefix match.
    const args = fs.readFileSync(tmuxArgsFile, 'utf-8').trim().split('\n');
    assert.deepStrictEqual(args.slice(0, 5), ['send-keys', '-l', '-t', '=test-session:', '--']);
    assert.ok(args[5].startsWith('Verify by checking'));
    assert.deepStrictEqual(args.slice(6), ['send-keys', '-t', '=test-session:', 'Enter']);
  });

  it('verbose mode logs the pluk-send failure and the tmux fallback', () => {
    process.env['PATH'] = tmuxBinDir;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = path.join(sandbox, 'no-such-pluk-send');
    const logs: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { logs.push(args.join(' ')); };
    try {
      const { watcher, detections } = makeWatcher({ rebuttal: 'send', verbose: true });
      const w = internals(watcher);
      w.handleEvent(rawOutput('test-session', 'no work found'));
      w.handleEvent(stateChange('test-session', 'working', 'idle'));
      watcher.stop();
      assert.strictEqual(detections.length, 1);
    } finally {
      console.error = originalError;
    }

    assert.ok(logs.some(l => l.includes('sendRebuttal: trying pluk-send')));
    assert.ok(logs.some(l => l.includes('sendRebuttal: pluk-send failed')));
    assert.ok(logs.some(l => l.includes('falling back to tmux send-keys')));
    assert.ok(logs.some(l => l.includes('tmux send-keys succeeded')));
  });
});

describe('rebuttal delivery failure log', () => {
  it('logs a sanitized, bounded one-liner when both delivery methods fail', () => {
    const failBinDir = path.join(sandbox, 'tmux-fail-bin');
    fs.mkdirSync(failBinDir, { recursive: true });
    const failTmux = path.join(failBinDir, 'tmux');
    fs.writeFileSync(failTmux, `#!/bin/sh\nprintf '\\033]0;pwned\\007\\033[31m' >&2\nhead -c 1000 /dev/zero | tr '\\0' 'x' >&2\nexit 1\n`);
    fs.chmodSync(failTmux, 0o755);
    process.env['PATH'] = failBinDir;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = path.join(sandbox, 'no-such-pluk-send');
    const logs: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { logs.push(args.join(' ')); };
    try {
      const { watcher } = makeWatcher({ rebuttal: 'send' });
      const w = internals(watcher);
      w.handleEvent(rawOutput('test-session', 'no work found'));
      w.handleEvent(stateChange('test-session', 'working', 'idle'));
      watcher.stop();
    } finally {
      console.error = originalError;
    }

    const failed = logs.filter(l => l.includes('FAILED both methods'));
    assert.strictEqual(failed.length, 1);
    const detail = failed[0].split('FAILED both methods: ')[1];
    assert.ok(!detail.includes('\x1b'), 'escape sequences must be stripped');
    assert.ok(!detail.includes('\x07'), 'control characters must be stripped');
    assert.ok(detail.length <= 200, `expected <= 200 chars, got ${detail.length}`);
  });
});

describe('rebuttal delivery logging without --verbose', () => {
  function runWithLogs(opts: Partial<WatcherOptions>, path_: string): string[] {
    process.env['PATH'] = path_;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = path.join(sandbox, 'no-such-pluk-send');
    const logs: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { logs.push(args.join(' ')); };
    try {
      const { watcher } = makeWatcher({ rebuttal: 'send', ...opts });
      const w = internals(watcher);
      w.handleEvent(rawOutput('test-session', 'no work found'));
      w.handleEvent(stateChange('test-session', 'working', 'idle'));
      watcher.stop();
    } finally {
      console.error = originalError;
    }
    return logs;
  }

  it('logs the pluk-send to tmux fallback as one line when quiet is not set', () => {
    const logs = runWithLogs({ quiet: false }, tmuxBinDir);
    const lines = logs.filter(l => l.includes('falling back to tmux send-keys'));
    assert.strictEqual(lines.length, 1);
    assert.ok(lines[0].includes('pluk-send failed'));
    assert.ok(!logs.some(l => l.includes('trying pluk-send')), 'details stay verbose-only');
    assert.ok(!logs.some(l => l.includes('rebuttal_delivery')), 'the JSON delivery line is json-format only');
  });

  it('suppresses the fallback notice when quiet is set', () => {
    const logs = runWithLogs({ quiet: true }, tmuxBinDir);
    assert.ok(!logs.some(l => l.includes('falling back to tmux send-keys')));
  });

  it('keeps the fallback notice when both quiet and verbose are set', () => {
    const logs = runWithLogs({ quiet: true, verbose: true }, tmuxBinDir);
    assert.strictEqual(logs.filter(l => l.includes('falling back to tmux send-keys')).length, 1);
  });

  it('sanitizes and truncates the pluk-send error in verbose output', () => {
    const failBinDir = path.join(sandbox, 'pluk-fail-bin');
    fs.mkdirSync(failBinDir, { recursive: true });
    const failPluk = path.join(failBinDir, 'pluk-send');
    fs.writeFileSync(failPluk, `#!/bin/sh\nprintf '\\033]0;pwned\\007\\033[31m' >&2\nhead -c 1000 /dev/zero | tr '\\0' 'x' >&2\nexit 1\n`);
    fs.chmodSync(failPluk, 0o755);
    process.env['PATH'] = `${tmuxBinDir}:${savedPath}`;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = failPluk;
    const logs2: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { logs2.push(args.join(' ')); };
    try {
      const { watcher } = makeWatcher({ rebuttal: 'send', verbose: true });
      const w = internals(watcher);
      w.handleEvent(rawOutput('test-session', 'no work found'));
      w.handleEvent(stateChange('test-session', 'working', 'idle'));
      watcher.stop();
    } finally {
      console.error = originalError;
    }
    const line = logs2.find(l => l.includes('sendRebuttal: pluk-send failed: '));
    assert.ok(line);
    const detail = line.split('pluk-send failed: ')[1];
    assert.ok(!detail.includes('\x1b'));
    assert.ok(!detail.includes('\x07'));
    assert.ok(detail.length <= 200, `expected <= 200 chars, got ${detail.length}`);
  });

  it('emits a bounded JSON line for a tmux delivery in json log format', () => {
    const logs = runWithLogs({ logFormat: 'json' }, tmuxBinDir);
    const parsed = logs.map(l => JSON.parse(l) as Record<string, unknown>);
    assert.strictEqual(parsed.length, 1);
    assert.deepStrictEqual(Object.keys(parsed[0]).sort(), ['delivery', 'event', 'flush', 'level', 'match', 'rationguard_event', 'session', 'timestamp']);
    assert.strictEqual(parsed[0]['event'], 'rebuttal_delivery');
    assert.strictEqual(parsed[0]['session'], 'test-session');
    assert.strictEqual(parsed[0]['delivery'], 'tmux');
    assert.strictEqual(parsed[0]['rationguard_event'], 1);
    assert.strictEqual(parsed[0]['level'], 'info');
    assert.ok(!Number.isNaN(Date.parse(String(parsed[0]['timestamp']))));
  });

  it('emits delivery=failed in json log format when both methods fail', () => {
    const emptyBin = path.join(sandbox, 'empty-bin');
    fs.mkdirSync(emptyBin, { recursive: true });
    const logs = runWithLogs({ logFormat: 'json' }, emptyBin);
    const parsed = logs.map(l => JSON.parse(l) as Record<string, unknown>);
    assert.strictEqual(parsed.length, 1);
    assert.strictEqual(parsed[0]['delivery'], 'failed');
    assert.deepStrictEqual(Object.keys(parsed[0]).sort(), ['delivery', 'event', 'flush', 'level', 'match', 'rationguard_event', 'reason', 'session', 'timestamp']);
    assert.strictEqual(parsed[0]['reason'], 'tmux_not_found');
    assert.strictEqual(parsed[0]['rationguard_event'], 1);
    assert.strictEqual(parsed[0]['level'], 'warn');
  });

  it('joins a rebuttal_delivery failure to its detection and match via flush and match (#657)', () => {
    // Two user excuses losing their rebuttals in one flush: without a shared
    // id, the two timeout reasons could not be assigned to the matches that
    // lost them.
    writeUserExcuses([
      { pattern: 'join flush first excuse', rebuttal: 'first join rebuttal', category: 'deferral', keywords: ['join flush first'] },
      { pattern: 'join flush second excuse', rebuttal: 'second join rebuttal', category: 'deferral', keywords: ['join flush second'] },
    ]);
    const hangDir = fs.mkdtempSync(path.join(sandbox, 'join-hang-'));
    const hungPluk = path.join(hangDir, 'pluk-send');
    fs.writeFileSync(hungPluk, '#!/bin/sh\nPATH=/usr/bin:/bin\nexec sleep 5\n');
    fs.chmodSync(hungPluk, 0o755);
    // tmuxBinDir's fake records any call, so a stray tmux retry is caught.
    process.env['PATH'] = tmuxBinDir;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = hungPluk;
    process.env['RATIONGUARD_DELIVERY_TIMEOUT_MS'] = '200';
    fs.rmSync(tmuxArgsFile, { force: true });
    const logs: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { logs.push(args.join(' ')); };
    try {
      const { watcher, detections } = makeWatcher({ rebuttal: 'send', logFormat: 'json' });
      const w = internals(watcher);
      w.handleEvent(rawOutput('test-session', 'join flush first excuse, then join flush second excuse'));
      w.handleEvent(stateChange('test-session', 'working', 'idle'));
      watcher.stop();
      assert.strictEqual(detections.length, 1);
      assert.deepStrictEqual(detections[0].deliveries, ['failed', 'failed']);
      const events = logs.map(l => JSON.parse(l) as Record<string, unknown>);
      assert.strictEqual(events.length, 2);
      assert.deepStrictEqual(events.map(e => e['match']), [0, 1], 'one event per match, in match order');
      for (const ev of events) {
        assert.strictEqual(ev['flush'], detections[0].flush, 'the event must carry the detection\'s flush id');
        const match = detections[0].matches[ev['match'] as number];
        assert.ok(match?.excuse, `match index ${String(ev['match'])} has no excuse`);
        assert.ok(detections[0].failedRebuttals?.includes(match.excuse.pattern), 'the joined match is the one that lost its rebuttal');
        assert.strictEqual(ev['delivery'], 'failed');
        assert.strictEqual(ev['reason'], 'timeout');
      }
      assert.ok(!fs.existsSync(tmuxArgsFile), 'no tmux retry after a pluk-send timeout');
    } finally {
      console.error = originalError;
    }
  });

  for (const [stderrText, reason] of [
    ["can't find session: test-session", 'session_not_found'],
    ['no server running on /tmp/tmux-1000/default', 'session_not_found'],
    ['\\033]0;pwned\\007 something else broke', 'tmux_error'],
  ] as const) {
    it(`emits reason=${reason} without copying tmux stderr (${stderrText.slice(0, 20)})`, () => {
      const failBinDir = fs.mkdtempSync(path.join(sandbox, 'tmux-reason-'));
      const failTmux = path.join(failBinDir, 'tmux');
      fs.writeFileSync(failTmux, `#!/bin/sh\nprintf '%b\\n' "${stderrText}" >&2\nexit 1\n`);
      fs.chmodSync(failTmux, 0o755);
      const logs = runWithLogs({ logFormat: 'json' }, failBinDir);
      const parsed = logs.map(l => JSON.parse(l) as Record<string, unknown>);
      assert.strictEqual(parsed.length, 1);
      assert.strictEqual(parsed[0]['delivery'], 'failed');
      assert.strictEqual(parsed[0]['reason'], reason);
      assert.ok(!logs[0].includes('pwned') && !logs[0].includes('server running'), 'stderr text must not leak into the event');
    });
  }

  for (const hung of ['pluk-send', 'tmux'] as const) {
    it(`reports a hung ${hung} as a failed delivery with reason=timeout`, () => {
      const hangDir = fs.mkdtempSync(path.join(sandbox, 'hang-'));
      const hungBin = path.join(hangDir, hung);
      fs.writeFileSync(hungBin, '#!/bin/sh\nPATH=/usr/bin:/bin\nexec sleep 5\n');
      fs.chmodSync(hungBin, 0o755);
      // A hung pluk-send must not be followed by a tmux retry; tmuxBinDir's fake records any call.
      process.env['PATH'] = hung === 'tmux' ? hangDir : tmuxBinDir;
      process.env['RATIONGUARD_PLUK_SEND_BIN'] = path.join(hangDir, 'pluk-send');
      process.env['RATIONGUARD_DELIVERY_TIMEOUT_MS'] = '200';
      fs.rmSync(tmuxArgsFile, { force: true });
      const logs: string[] = [];
      const originalError = console.error;
      console.error = (...args: unknown[]) => { logs.push(args.join(' ')); };
      try {
        const { watcher, detections } = makeWatcher({ rebuttal: 'send', logFormat: 'json' });
        const w = internals(watcher);
        w.handleEvent(rawOutput('test-session', 'no work found'));
        w.handleEvent(stateChange('test-session', 'working', 'idle'));
        watcher.stop();
        assert.deepStrictEqual(detections[0].failedRebuttals, ['no work found']);
        assert.strictEqual(watcher.stats().rebuttalFailed, 1);
      } finally {
        console.error = originalError;
      }
      assert.strictEqual(logs.length, 1);
      const line = JSON.parse(logs[0]) as Record<string, unknown>;
      assert.strictEqual(line['delivery'], 'failed');
      assert.strictEqual(line['reason'], 'timeout');
      assert.ok(!fs.existsSync(tmuxArgsFile), 'no tmux retry after a pluk-send timeout');
    });
  }

  it('reports a pluk-send inner tmux timeout as a failed delivery with reason=timeout', () => {
    // pluk's own 5 s per-command tmux limit fires before rationguard's outer
    // limit: pluk-send catches it and exits 1 naming ETIMEDOUT on stderr, so
    // the guard must read the child's stderr, not only err.code (#595).
    const innerTimeoutDir = fs.mkdtempSync(path.join(sandbox, 'pluk-inner-timeout-'));
    const innerTimeoutPluk = path.join(innerTimeoutDir, 'pluk-send');
    fs.writeFileSync(innerTimeoutPluk, `#!/bin/sh\nprintf '%s\\n' 'Error: failed to send to session "test-session": spawnSync tmux ETIMEDOUT' >&2\nexit 1\n`);
    fs.chmodSync(innerTimeoutPluk, 0o755);
    // tmuxBinDir's fake records any call, so a stray tmux retry is caught.
    process.env['PATH'] = tmuxBinDir;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = innerTimeoutPluk;
    fs.rmSync(tmuxArgsFile, { force: true });
    const logs: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { logs.push(args.join(' ')); };
    try {
      const { watcher, detections } = makeWatcher({ rebuttal: 'send', logFormat: 'json' });
      const w = internals(watcher);
      w.handleEvent(rawOutput('test-session', 'no work found'));
      w.handleEvent(stateChange('test-session', 'working', 'idle'));
      watcher.stop();
      assert.deepStrictEqual(detections[0].failedRebuttals, ['no work found']);
      assert.strictEqual(watcher.stats().rebuttalFailed, 1);
    } finally {
      console.error = originalError;
    }
    assert.strictEqual(logs.length, 1);
    const line = JSON.parse(logs[0]) as Record<string, unknown>;
    assert.strictEqual(line['delivery'], 'failed');
    assert.strictEqual(line['reason'], 'timeout');
    assert.ok(!logs[0].includes('spawnSync'), 'pluk-send stderr must not leak into the event');
    assert.ok(!fs.existsSync(tmuxArgsFile), 'no tmux retry after pluk-send inner tmux timeout');
  });

  it('reports a pluk-send inner tmux timeout exit code as a failed delivery with reason=timeout', () => {
    // A pluk that reports its inner tmux limit as a distinct exit code
    // (75, EX_TEMPFAIL) rather than a stderr line must suppress the tmux
    // fallback the same way: the exit code, not the wording, carries the
    // signal (#674). The stderr text here is deliberately unlike any shape
    // the fallback matches, so only the exit code can drive the guard.
    const exitCodeDir = fs.mkdtempSync(path.join(sandbox, 'pluk-exit-code-'));
    const exitCodePluk = path.join(exitCodeDir, 'pluk-send');
    fs.writeFileSync(exitCodePluk, `#!/bin/sh\nprintf '%s\\n' 'Error: send did not complete' >&2\nexit 75\n`);
    fs.chmodSync(exitCodePluk, 0o755);
    // tmuxBinDir's fake records any call, so a stray tmux retry is caught.
    process.env['PATH'] = tmuxBinDir;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = exitCodePluk;
    fs.rmSync(tmuxArgsFile, { force: true });
    const logs: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { logs.push(args.join(' ')); };
    try {
      const { watcher, detections } = makeWatcher({ rebuttal: 'send', logFormat: 'json' });
      const w = internals(watcher);
      w.handleEvent(rawOutput('test-session', 'no work found'));
      w.handleEvent(stateChange('test-session', 'working', 'idle'));
      watcher.stop();
      assert.deepStrictEqual(detections[0].failedRebuttals, ['no work found']);
      assert.strictEqual(watcher.stats().rebuttalFailed, 1);
    } finally {
      console.error = originalError;
    }
    assert.strictEqual(logs.length, 1);
    const line = JSON.parse(logs[0]) as Record<string, unknown>;
    assert.strictEqual(line['delivery'], 'failed');
    assert.strictEqual(line['reason'], 'timeout');
    assert.ok(!fs.existsSync(tmuxArgsFile), 'no tmux retry after pluk-send inner tmux timeout exit code');
  });

  it('falls back to tmux when pluk-send exits 1 without a timeout on stderr', () => {
    const ordinaryFailDir = fs.mkdtempSync(path.join(sandbox, 'pluk-ordinary-fail-'));
    const ordinaryFailPluk = path.join(ordinaryFailDir, 'pluk-send');
    fs.writeFileSync(ordinaryFailPluk, `#!/bin/sh\nprintf '%s\\n' 'Error: failed to send to session "test-session": no server running' >&2\nexit 1\n`);
    fs.chmodSync(ordinaryFailPluk, 0o755);
    process.env['PATH'] = tmuxBinDir;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = ordinaryFailPluk;
    fs.rmSync(tmuxArgsFile, { force: true });
    const logs: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { logs.push(args.join(' ')); };
    try {
      const { watcher } = makeWatcher({ rebuttal: 'send', logFormat: 'json' });
      const w = internals(watcher);
      w.handleEvent(rawOutput('test-session', 'no work found'));
      w.handleEvent(stateChange('test-session', 'working', 'idle'));
      watcher.stop();
    } finally {
      console.error = originalError;
    }
    const line = JSON.parse(logs[0]) as Record<string, unknown>;
    assert.strictEqual(line['delivery'], 'tmux');
    assert.ok(fs.existsSync(tmuxArgsFile), 'a pluk-send failure without a timeout still falls back to tmux');
  });

  it('emits delivery=pluk in json log format when pluk-send succeeds', () => {
    process.env['PATH'] = `${binDir}:${savedPath}`;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = fakePlukSend;
    const logs: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { logs.push(args.join(' ')); };
    try {
      const { watcher } = makeWatcher({ rebuttal: 'send', logFormat: 'json' });
      const w = internals(watcher);
      w.handleEvent(rawOutput('test-session', 'no work found'));
      w.handleEvent(stateChange('test-session', 'working', 'idle'));
      watcher.stop();
    } finally {
      console.error = originalError;
    }
    assert.strictEqual((JSON.parse(logs[0]) as Record<string, unknown>)['delivery'], 'pluk');
  });
});

describe('classifyTmuxFailure', () => {
  it('maps a spawn ENOENT to tmux_not_found', () => {
    assert.strictEqual(classifyTmuxFailure(Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT' })), 'tmux_not_found');
  });
  it('reads a Buffer stderr', () => {
    assert.strictEqual(classifyTmuxFailure({ stderr: Buffer.from("can't find pane: %3") }), 'session_not_found');
  });
  it('maps a missing server socket to session_not_found', () => {
    const stderr = 'error connecting to /tmp/tmux-1000/default (No such file or directory)\n';
    assert.strictEqual(classifyTmuxFailure({ stderr: Buffer.from(stderr) }), 'session_not_found');
  });
  it('keeps other socket connection errors as tmux_error', () => {
    const stderr = 'error connecting to /tmp/tmux-1000/default (Permission denied)\n';
    assert.strictEqual(classifyTmuxFailure({ stderr: Buffer.from(stderr) }), 'tmux_error');
  });
  it('falls back to tmux_error for null, non-objects and unknown errors', () => {
    assert.strictEqual(classifyTmuxFailure(null), 'tmux_error');
    assert.strictEqual(classifyTmuxFailure('boom'), 'tmux_error');
    assert.strictEqual(classifyTmuxFailure(new Error('exit 1')), 'tmux_error');
  });
});

describe('plukSendTimedOut', () => {
  it('maps an outer ETIMEDOUT code to a timeout', () => {
    assert.strictEqual(plukSendTimedOut(Object.assign(new Error('spawnSync pluk-send ETIMEDOUT'), { code: 'ETIMEDOUT' })), true);
  });
  it('reads pluk-send inner tmux timeouts from a Buffer stderr', () => {
    const stderr = 'Error: failed to send to session "test-session": spawnSync tmux ETIMEDOUT\n';
    assert.strictEqual(plukSendTimedOut({ stderr: Buffer.from(stderr) }), true);
  });
  it('reads pluk-send inner tmux timeouts from a string stderr', () => {
    assert.strictEqual(plukSendTimedOut({ stderr: 'Error: failed to send to session "test-session": spawnSync tmux ETIMEDOUT' }), true);
  });
  it('reads pluk-send inner tmux timeouts from the exit code, with no timeout wording on stderr', () => {
    // The exit code is the machine-readable signal a pluk that reports its
    // inner tmux limit as a distinct exit status uses, so a reworded stderr
    // line cannot re-enable the tmux fallback (#674). execFileSync reports
    // the child's exit code as err.status.
    assert.strictEqual(plukSendTimedOut(Object.assign(new Error('Command failed: pluk-send --session=test-session --text=rebuttal --enter'), { status: 75 })), true);
  });
  it('does not treat another non-zero exit status as a timeout', () => {
    assert.strictEqual(plukSendTimedOut({ status: 1, stderr: 'Error: failed to send to session "test-session": no server running' }), false);
    assert.strictEqual(plukSendTimedOut({ status: 76 }), false);
  });
  it('does not match the word in err.message, which embeds the rebuttal text', () => {
    // execFileSync puts the failed argv (including --text=<rebuttal>) in
    // err.message; a rebuttal containing the word must not read as a timeout.
    assert.strictEqual(plukSendTimedOut(new Error('Command failed: pluk-send --text=ETIMEDOUT everywhere --enter')), false);
  });
  it('does not match the word in pluk-send stderr when it embeds a failed tmux argv', () => {
    // pluk 0.14.0 prints `failed to send to session "…": ${err.message}`, and
    // for an ordinary non-zero tmux exit that message is `Command failed:
    // tmux send-keys … -- <rebuttal>` plus tmux's own stderr — so a rebuttal
    // containing the word must not suppress the tmux fallback that way either.
    assert.strictEqual(plukSendTimedOut({ stderr: 'Error: failed to send to session "s": Command failed: tmux send-keys -l -t =s: -- spawnSync tmux ETIMEDOUT\nno server running\n' }), false);
  });
  it('is false for ordinary pluk-send failures and non-objects', () => {
    assert.strictEqual(plukSendTimedOut({ stderr: Buffer.from('Error: failed to send to session "test-session": no server running') }), false);
    assert.strictEqual(plukSendTimedOut(null), false);
    assert.strictEqual(plukSendTimedOut('boom'), false);
    assert.strictEqual(plukSendTimedOut(new Error('exit 1')), false);
  });
});

describe('timed flush', () => {
  // RAW_OUTPUT_FLUSH_MS is 2s of wall-clock time; drive the timer with
  // node:test's mock clock so the test does not sleep for it.
  const FLUSH_MS = 2_000;

  afterEach(() => {
    mock.timers.reset();
  });

  it('flushes buffered raw output when the flush timer elapses', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const { watcher, detections } = makeWatcher();
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'no work found'));
    // A second line must reuse the already-armed timer, not arm another.
    w.handleEvent(rawOutput('test-session', 'still no work found'));
    assert.ok(w.flushTimer, 'flush timer should be armed after raw output');
    assert.strictEqual(detections.length, 0);

    const detected = once(watcher, 'detection');
    mock.timers.tick(FLUSH_MS - 1);
    assert.strictEqual(detections.length, 0, 'must not flush before the interval elapses');
    mock.timers.tick(1);
    await detected;

    assert.strictEqual(detections.length, 1);
    assert.strictEqual(w.buffer.length, 0);
    assert.strictEqual(w.flushTimer, null);
    watcher.stop();
  });

  it('does not re-arm the timer once the flush has run', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const { watcher, detections } = makeWatcher();
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'no work found'));
    mock.timers.tick(FLUSH_MS);
    assert.strictEqual(detections.length, 1);
    assert.strictEqual(w.flushTimer, null);

    // A buffer that was already flushed by state_change must not flush
    // again when the (now cleared) timer would have fired.
    w.handleEvent(rawOutput('test-session', 'no work found'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    assert.strictEqual(detections.length, 2);
    assert.strictEqual(w.flushTimer, null);
    mock.timers.tick(FLUSH_MS);
    assert.strictEqual(detections.length, 2);
    watcher.stop();
  });

  it('a buffer-full flush disarms the pending timer so it cannot flush the next batch early', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const { watcher } = makeWatcher();
    const w = internals(watcher);
    for (let i = 0; i < 20; i++) {
      w.handleEvent(rawOutput('test-session', `line ${i}`));
    }
    assert.strictEqual(watcher.stats().flushCount, 1);
    assert.strictEqual(w.flushTimer, null);

    // A new batch 500ms later arms its own 2s timer. The timer armed by the
    // first batch was cleared when the buffer filled; were it still live it
    // would fire at t=2000ms and flush this batch 500ms early.
    mock.timers.tick(500);
    w.handleEvent(rawOutput('test-session', 'no work found'));
    mock.timers.tick(FLUSH_MS - 500);
    assert.strictEqual(watcher.stats().flushCount, 1, 'stale timer from the full flush must not fire');
    assert.strictEqual(w.buffer.length, 1);
    mock.timers.tick(500);
    assert.strictEqual(watcher.stats().flushCount, 2);
    assert.strictEqual(w.buffer.length, 0);
    watcher.stop();
  });
});

describe('raw-output flush interval override', () => {
  // RATIONGUARD_RAW_OUTPUT_FLUSH_MS lets the subprocess-based CLI tests
  // shorten the flush interval instead of sitting out the default in
  // wall-clock time; these unit tests pin its parsing and floor so the
  // production default stays covered.
  const FLUSH_MS = 2_000;
  const FLUSH_MIN_MS = 10;

  afterEach(() => {
    mock.timers.reset();
    delete process.env['RATIONGUARD_RAW_OUTPUT_FLUSH_MS'];
  });

  it('shortens the flush interval when RATIONGUARD_RAW_OUTPUT_FLUSH_MS is set', () => {
    process.env['RATIONGUARD_RAW_OUTPUT_FLUSH_MS'] = '50';
    mock.timers.enable({ apis: ['setTimeout'] });
    const { watcher, detections } = makeWatcher();
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'no work found'));
    mock.timers.tick(49);
    assert.strictEqual(detections.length, 0, 'must not flush before the overridden interval elapses');
    mock.timers.tick(1);
    assert.strictEqual(detections.length, 1);
    watcher.stop();
  });

  it('clamps the override to a floor so a typo cannot spam flushes', () => {
    process.env['RATIONGUARD_RAW_OUTPUT_FLUSH_MS'] = '1';
    mock.timers.enable({ apis: ['setTimeout'] });
    const { watcher, detections } = makeWatcher();
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'no work found'));
    mock.timers.tick(FLUSH_MIN_MS - 1);
    assert.strictEqual(detections.length, 0, 'a sub-floor override must be clamped, not flush early');
    mock.timers.tick(1);
    assert.strictEqual(detections.length, 1);
    watcher.stop();
  });

  it('keeps the 2s default for unset, zero and non-numeric values', () => {
    for (const value of [undefined, '', '0', '-5', 'not-a-number']) {
      if (value === undefined) delete process.env['RATIONGUARD_RAW_OUTPUT_FLUSH_MS'];
      else process.env['RATIONGUARD_RAW_OUTPUT_FLUSH_MS'] = value;
      mock.timers.reset();
      mock.timers.enable({ apis: ['setTimeout'] });
      const { watcher, detections } = makeWatcher();
      const w = internals(watcher);
      w.handleEvent(rawOutput('test-session', 'no work found'));
      mock.timers.tick(FLUSH_MS - 1);
      assert.strictEqual(detections.length, 0, `override ${String(value)} must not shorten the interval`);
      mock.timers.tick(1);
      assert.strictEqual(detections.length, 1, `override ${String(value)} must not disable the timer`);
      watcher.stop();
    }
  });
});

describe('flush gating and rebuttal timing boundaries', () => {
  // Boundary checks compare Date.now() against stored stamps; freeze the
  // clock so "exactly N ms later" is exact rather than racing the wall clock.
  const NOW = 1_700_000_000_000;
  const QUIET_MS = 60_000;
  const COOLDOWN_MS = 30_000;

  afterEach(() => {
    mock.timers.reset();
  });

  it('only a state_change to idle flushes the buffer', () => {
    const { watcher, detections } = makeWatcher();
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'no work found'));
    w.handleEvent(stateChange('test-session', 'idle', 'working'));
    assert.strictEqual(w.buffer.length, 1, 'a non-idle transition must leave the buffer alone');
    assert.strictEqual(detections.length, 0);
    assert.strictEqual(watcher.stats().flushCount, 0);
    watcher.stop();
    assert.strictEqual(detections.length, 1);
  });

  it('emits the detection even when no onDetection callback is configured', () => {
    const watcher = createWatcher({ session: 'test-session', mode: 'subscribe', quiet: true });
    const emitted: WatcherDetection[] = [];
    watcher.on('detection', d => emitted.push(d));
    const w = internals(watcher);
    assert.doesNotThrow(() => {
      w.handleEvent(rawOutput('test-session', 'no work found'));
      w.handleEvent(stateChange('test-session', 'working', 'idle'));
    });
    watcher.stop();
    assert.strictEqual(emitted.length, 1);
  });

  it('counts every suppressed match while the quiet period is active', () => {
    mock.timers.enable({ apis: ['Date'], now: NOW });
    const { watcher, detections } = makeWatcher();
    const w = internals(watcher);
    w.lastRebuttalSentAt = NOW - QUIET_MS + 1;
    w.handleEvent(rawOutput('test-session', 'no work found'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    assert.strictEqual(detections.length, 0);
    assert.strictEqual(watcher.stats().matchCount, 0);
    assert.ok(watcher.stats().rebuttalSuppressed > 0, 'suppressed matches are counted up, not down');
    assertSuppressedOnly(watcher, 'rebuttalSuppressedQuietPeriod', watcher.stats().rebuttalSuppressed);
    watcher.stop();
  });

  it('keeps attributing a project-local match to rebuttalSuppressedProjectLocal inside the quiet period (#643)', () => {
    writeProjectExcuses([
      { pattern: 'quux project excuse', rebuttal: 'injected', category: 'deferral', keywords: ['quux project'] },
    ]);
    mock.timers.enable({ apis: ['Date'], now: NOW });
    const { watcher, detections } = makeWatcher({ rebuttal: 'send' });
    const w = internals(watcher);
    w.lastRebuttalSentAt = NOW - QUIET_MS + 1;
    w.handleEvent(rawOutput('test-session', 'quux project excuse'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    watcher.stop();
    assert.strictEqual(detections.length, 0);
    assertSuppressedOnly(watcher, 'rebuttalSuppressedProjectLocal', 1);
  });

  it('keeps attributing a low-confidence match to rebuttalSuppressedLowConfidence inside the quiet period (#643)', () => {
    writeUserExcuses([
      { pattern: 'zorble exact phrase', rebuttal: 'low confidence rebuttal', category: 'deferral', keywords: ['zorble', 'frobnitz'] },
    ]);
    mock.timers.enable({ apis: ['Date'], now: NOW });
    const { watcher, detections } = makeWatcher({ rebuttal: 'send' });
    const w = internals(watcher);
    w.lastRebuttalSentAt = NOW - QUIET_MS + 1;
    w.handleEvent(rawOutput('test-session', 'the zorble is in the queue'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    watcher.stop();
    assert.strictEqual(detections.length, 0);
    assertSuppressedOnly(watcher, 'rebuttalSuppressedLowConfidence', 1);
  });

  it('ends the quiet period exactly 60s after the last rebuttal was sent', () => {
    mock.timers.enable({ apis: ['Date'], now: NOW });
    const { watcher, detections } = makeWatcher();
    const w = internals(watcher);
    w.lastRebuttalSentAt = NOW - QUIET_MS;
    w.handleEvent(rawOutput('test-session', 'no work found'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    assert.strictEqual(detections.length, 1, 'quiet period is over at exactly 60s');
    assert.strictEqual(watcher.stats().rebuttalSuppressed, 0);
    watcher.stop();
  });

  it('retries a failed rebuttal for the same excuse exactly 30s later, not before', () => {
    // No pluk-send and no tmux: every attempt fails, so the quiet period
    // never starts and only the per-excuse cooldown governs the retry.
    const emptyBin = path.join(sandbox, 'empty-bin');
    fs.mkdirSync(emptyBin, { recursive: true });
    process.env['PATH'] = emptyBin;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = path.join(sandbox, 'no-such-pluk-send');
    mock.timers.enable({ apis: ['Date'], now: NOW });
    const { watcher } = makeWatcher({ rebuttal: 'send' });
    const w = internals(watcher);

    w.handleEvent(rawOutput('test-session', 'no work found'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    assert.strictEqual(watcher.stats().rebuttalFailed, 1);
    assert.strictEqual(watcher.stats().rebuttalSuppressed, 0);

    mock.timers.tick(COOLDOWN_MS - 1);
    w.handleEvent(rawOutput('test-session', 'no work found'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    assert.strictEqual(watcher.stats().rebuttalFailed, 1, 'still inside the cooldown');
    assertSuppressedOnly(watcher, 'rebuttalSuppressedCooldown', 1);

    mock.timers.tick(1);
    w.handleEvent(rawOutput('test-session', 'no work found'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    assert.strictEqual(watcher.stats().rebuttalFailed, 2, 'cooldown is over at exactly 30s');
    assert.strictEqual(watcher.stats().rebuttalSuppressed, 1);
    watcher.stop();
  });

  it('records a failed delivery on detection.failedRebuttals, not sentRebuttals', () => {
    const emptyBin = path.join(sandbox, 'empty-bin');
    fs.mkdirSync(emptyBin, { recursive: true });
    process.env['PATH'] = emptyBin;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = path.join(sandbox, 'no-such-pluk-send');
    const { watcher, detections } = makeWatcher({ rebuttal: 'send' });
    const w = internals(watcher);

    w.handleEvent(rawOutput('test-session', 'no work found'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    watcher.stop();

    assert.strictEqual(detections.length, 1);
    assert.deepStrictEqual(detections[0].failedRebuttals, ['no work found']);
    assert.strictEqual(detections[0].sentRebuttals, undefined);
  });
});

describe('subscribe-mode start()', () => {
  it('tails the pluk JSONL log and emits detections for appended events', async () => {
    const runDir = path.join(sandbox, 'run-subscribe');
    const logsDir = path.join(runDir, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const logFile = path.join(logsDir, 'test-session.jsonl');
    fs.writeFileSync(logFile, '');

    const { watcher, detections } = makeWatcher({ runDir });
    let detected = false;
    watcher.on('detection', () => { detected = true; });
    const started = watcher.start();

    // The subscriber tails from EOF; keep appending until it picks events up.
    const lines =
      [rawOutput('test-session', 'no work found'), stateChange('test-session', 'working', 'idle')]
        .map(e => JSON.stringify(e))
        .join('\n') + '\n';
    for (let i = 0; i < 40 && !detected; i++) {
      fs.appendFileSync(logFile, lines);
      await new Promise(resolve => setTimeout(resolve, 250));
    }

    watcher.stop();
    await started;

    assert.ok(detected, 'expected at least one detection from the tailed log');
    assert.ok(detections.length >= 1);
    assert.ok(detections[0].matches.some(m => m.excuse?.pattern === 'no work found'));
  });
});

describe('subscribe-mode error forwarding', () => {
  it('re-emits subscriber errors as watcher "error" events', async () => {
    const runDir = path.join(sandbox, 'run-error-forward');
    const logsDir = path.join(runDir, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(logsDir, 'test-session.jsonl'), '');

    const { watcher } = makeWatcher({ runDir });
    const errors: Error[] = [];
    watcher.on('error', (err: Error) => errors.push(err));
    const started = watcher.start();

    // Wait for start() to construct the subscriber, then simulate a tail
    // failure on it — the watcher must forward it to its own listeners.
    const w = watcher as unknown as { subscriber: Subscriber | null };
    for (let i = 0; i < 40 && !w.subscriber; i++) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(w.subscriber, 'expected a subscriber after start() in subscribe mode');
    w.subscriber.emit('error', new Error('simulated tail failure'));

    watcher.stop();
    await started;

    assert.strictEqual(errors.length, 1);
    assert.match(errors[0].message, /simulated tail failure/);
  });
});

describe('verbose flush logging', () => {
  it('logs state_change events whose from/to fields are missing without throwing', () => {
    const logs: string[] = [];
    const savedError = console.error;
    console.error = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
    try {
      const { watcher, detections } = makeWatcher({ verbose: true });
      const w = internals(watcher);
      w.handleEvent(rawOutput('test-session', 'no work found'));
      const partial = stateChange('test-session', 'working', 'idle');
      partial.data = { to: 'idle' };
      w.handleEvent(partial);
      watcher.stop();
      assert.strictEqual(detections.length, 1, 'a state_change to idle with no "from" must still flush');
    } finally {
      console.error = savedError;
    }
    const stateLine = logs.find(l => l.includes('state_change:'));
    assert.ok(stateLine, `expected state_change log, got: ${logs.join(' | ')}`);
    assert.ok(stateLine.includes('state_change:  → idle'), stateLine);
    assert.ok(!stateLine.includes('undefined'), stateLine);
  });

  it('truncates long flush previews to 200 chars with an ellipsis', () => {
    const logs: string[] = [];
    const savedError = console.error;
    console.error = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
    try {
      const { watcher } = makeWatcher({ verbose: true });
      const w = internals(watcher);
      w.handleEvent(rawOutput('test-session', 'x'.repeat(300)));
      w.handleEvent(stateChange('test-session', 'working', 'idle'));
      watcher.stop();
    } finally {
      console.error = savedError;
    }

    const previewLog = logs.find(l => l.includes(': text: "'));
    assert.ok(previewLog, `expected a flush preview log, got: ${logs.join(' | ')}`);
    assert.match(previewLog, /x{200}\.\.\."/, 'preview must be cut at 200 chars and end with an ellipsis');
    assert.ok(!previewLog.includes('x'.repeat(201)), 'preview must not exceed 200 chars of text');
  });

  it('does not append an ellipsis for previews at or under 200 chars', () => {
    const logs: string[] = [];
    const savedError = console.error;
    console.error = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
    try {
      const { watcher } = makeWatcher({ verbose: true });
      const w = internals(watcher);
      w.handleEvent(rawOutput('test-session', 'y'.repeat(120)));
      w.handleEvent(stateChange('test-session', 'working', 'idle'));
      watcher.stop();
    } finally {
      console.error = savedError;
    }

    const previewLog = logs.find(l => l.includes(': text: "'));
    assert.ok(previewLog, `expected a flush preview log, got: ${logs.join(' | ')}`);
    assert.match(previewLog, /y{120}"$/, 'short preview must be printed whole with no ellipsis');
  });
});

describe('live watch mode (stdin classification)', () => {
  it('start() wires a pluk watch handle and stop() releases it', async () => {
    const { watcher } = makeWatcher({ mode: 'watch' });
    await watcher.start();

    const w = watcher as unknown as {
      watchHandle: { stop: () => void } | null;
      subscriber: unknown;
    };
    assert.ok(w.watchHandle, 'expected a watch handle after start() in watch mode');
    assert.strictEqual(typeof w.watchHandle.stop, 'function');
    assert.strictEqual(w.subscriber, null);

    // stop() must not throw when releasing the readline-backed handle.
    watcher.stop();
  });

  it('passes onWarn through as a bounded pattern_warn event (invalid regex)', async () => {
    const patternsDir = path.join(sandbox, 'bad-patterns');
    fs.mkdirSync(patternsDir, { recursive: true });
    fs.writeFileSync(path.join(patternsDir, 'claude.patterns'), "IDLE_PATTERN='('\n");

    const lines: string[] = [];
    const realError = console.error;
    console.error = (line: string) => { lines.push(line); };
    try {
      const { watcher } = makeWatcher({ mode: 'watch', cli: 'claude', patternsDir });
      await watcher.start();
      watcher.stop();
    } finally {
      console.error = realError;
    }

    const warns = lines
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(e => e?.event === 'pattern_warn');
    assert.strictEqual(warns.length, 1, `expected one pattern_warn event, got: ${lines.join(' | ')}`);
    const { timestamp, ...event } = warns[0];
    assert.ok(!Number.isNaN(Date.parse(timestamp)));
    assert.deepStrictEqual(event, { rationguard_event: 1, event: 'pattern_warn', level: 'warn', cli: 'claude', reason: 'invalid_pattern' });
  });

  it('passes onWarn through as a bounded pattern_warn event (fallback pattern set)', async () => {
    // A patterns dir with no claude.patterns makes pluk fall back to the
    // bundled set and warn about it.
    const patternsDir = path.join(sandbox, 'empty-patterns');
    fs.mkdirSync(patternsDir, { recursive: true });
    fs.writeFileSync(path.join(patternsDir, 'other.patterns'), "IDLE_PATTERN='x'\n");

    const lines: string[] = [];
    const realError = console.error;
    console.error = (line: string) => { lines.push(line); };
    try {
      const { watcher } = makeWatcher({ mode: 'watch', cli: 'claude', patternsDir });
      await watcher.start();
      watcher.stop();
    } finally {
      console.error = realError;
    }

    const warns = lines
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(e => e?.event === 'pattern_warn');
    assert.strictEqual(warns.length, 1, `expected one pattern_warn event, got: ${lines.join(' | ')}`);
    assert.deepStrictEqual(
      { event: warns[0].event, level: warns[0].level, cli: warns[0].cli, reason: warns[0].reason },
      { event: 'pattern_warn', level: 'warn', cli: 'claude', reason: 'patterns_fallback' },
    );
  });

  it('classifies an onWarn reason token through to the pattern_warn event', () => {
    // The onWarn wiring passes pluk's machine-readable reason token (its
    // second argument) into the classifier, so a token-carrying pluk is
    // classified by the token even when its message text matches nothing
    // (#674). The private handler is driven directly because the bundled
    // pluk does not pass the token yet; the wiring is the line under test.
    const lines: string[] = [];
    const realError = console.error;
    console.error = (line: string) => { lines.push(line); };
    try {
      const { watcher } = makeWatcher({ mode: 'watch', cli: 'claude' });
      (watcher as unknown as { handlePatternWarn(msg: string, reason?: string): void })
        .handlePatternWarn('entirely reworded warning', 'patterns_fallback');
      watcher.stop();
    } finally {
      console.error = realError;
    }

    const warns = lines
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(e => e?.event === 'pattern_warn');
    assert.strictEqual(warns.length, 1, `expected one pattern_warn event, got: ${lines.join(' | ')}`);
    assert.strictEqual(warns[0].reason, 'patterns_fallback');
  });
});

describe('patternWarnReason', () => {
  it('classifies pluk warning messages into a closed set of slugs', () => {
    assert.strictEqual(
      patternWarnReason("IDLE_PATTERN in claude.patterns is not a valid regular expression (Invalid regular expression: /(/: Unterminated group); detector disabled"),
      'invalid_pattern',
    );
    assert.strictEqual(
      patternWarnReason('patterns-dir /tmp/p has no readable claude.patterns; using bundled patterns'),
      'patterns_fallback',
    );
    // A future pluk message shape must map to a slug, never pass through.
    assert.strictEqual(patternWarnReason('something entirely new'), 'unrecognized');
    assert.strictEqual(patternWarnReason(''), 'unrecognized');
  });
  it('classifies by the machine-readable reason token before the message text', () => {
    // A pluk that passes the reason slug as a second onWarn argument is
    // classified by the token, so a reworded message cannot degrade the
    // classification (#674); an unknown token falls through to the text
    // fallback rather than being passed through.
    assert.strictEqual(patternWarnReason('any reworded message', 'invalid_pattern'), 'invalid_pattern');
    assert.strictEqual(patternWarnReason('any reworded message', 'patterns_fallback'), 'patterns_fallback');
    assert.strictEqual(patternWarnReason('IDLE_PATTERN in claude.patterns is not a valid regular expression; detector disabled', 'patterns_fallback'), 'patterns_fallback');
    assert.strictEqual(patternWarnReason('something entirely new', 'a-new-pluk-reason'), 'unrecognized');
    assert.strictEqual(patternWarnReason('something entirely new', undefined), 'unrecognized');
  });
});

describe('bounded stats (#diagnostics)', () => {
  it('start at zero and are a snapshot, not a live reference', () => {
    const { watcher } = makeWatcher();
    assert.deepStrictEqual(watcher.stats(), emptyWatcherStats());
    const s = watcher.stats();
    s.flushCount = 999;
    assert.strictEqual(watcher.stats().flushCount, 0);
    watcher.stop();
  });

  it('merge the pluk watch handle counters in watch mode', async () => {
    const { watcher } = makeWatcher({ mode: 'watch' });
    await watcher.start();
    // Release the real readline-backed handle before stubbing, so the test
    // never leaks an open stdin interface.
    watcher.stop();

    // A stub handle stands in for pluk's counters: the merge itself is what
    // is under test (driving real stdin lines would couple it to the runner).
    const plukStats: PlukWatchStats = {
      linesSeen: 5,
      framesPolled: 0,
      captureFailures: 0,
      classifyErrors: 2,
      inputErrors: 1,
      eventsEmitted: 5,
      emitErrors: 1,
      outputErrors: 0,
      eventsFiltered: 0,
    };
    (watcher as unknown as { watchHandle: PlukWatchHandle }).watchHandle = {
      stop: () => {},
      stats: () => ({ ...plukStats }),
      classificationStats: () => ({ patternMatches: {}, classifierMisses: 0 }),
    } as unknown as PlukWatchHandle;

    const s = watcher.stats();
    assert.strictEqual(s.flushCount, 0, 'rationguard counters still start at zero');
    assert.strictEqual(s.linesSeen, 5);
    assert.strictEqual(s.classifyErrors, 2);
    assert.strictEqual(s.inputErrors, 1);
    assert.strictEqual(s.emitErrors, 1);
    // The snapshot is a copy, not a live reference (see the subscribe-mode
    // snapshot test above): mutating it must not leak into the next read.
    s.linesSeen = 999;
    assert.strictEqual(watcher.stats().linesSeen, 5);
  });

  it('carry no pluk counters in subscribe mode', () => {
    const { watcher } = makeWatcher();
    const s = watcher.stats();
    assert.strictEqual('linesSeen' in s, false);
    assert.strictEqual('classifyErrors' in s, false);
    watcher.stop();
  });

  it('merge the pluk log reader counters in subscribe mode', async () => {
    const runDir = path.join(sandbox, 'run-subscribe-stats');
    const logFile = path.join(runDir, 'logs', 'test-session.jsonl');
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, '');
    const { watcher } = makeWatcher({ runDir });
    const started = watcher.start();

    // The subscriber tails from EOF; keep appending until it reads a line.
    for (let i = 0; i < 40 && !watcher.stats().linesRead; i++) {
      fs.appendFileSync(logFile, 'not a pluk event\n');
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    const s = watcher.stats();
    watcher.stop();
    await started;

    assert.ok(s.linesRead! > 0, JSON.stringify(s));
    assert.strictEqual(s.malformedLines, s.linesRead);
    assert.strictEqual(s.eventsEmitted, 0);
    assert.strictEqual(s.eventsFiltered, 0);
    assert.strictEqual(s.flushCount, 0);
  });

  it('counts clean and matched flushes', () => {
    const { watcher } = makeWatcher();
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'purple elephants dance gracefully'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    w.handleEvent(rawOutput('test-session', 'no work found'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    watcher.stop();

    const s = watcher.stats();
    assert.strictEqual(s.flushCount, 2);
    assert.strictEqual(s.cleanCount, 1);
    assert.strictEqual(s.matchCount, 1);
  });

  it('counts buffer-full flushes', () => {
    const { watcher } = makeWatcher();
    const w = internals(watcher);
    for (let i = 0; i < 19; i++) {
      w.handleEvent(rawOutput('test-session', `line ${i}`));
    }
    w.handleEvent(rawOutput('test-session', 'no work found'));
    watcher.stop();
    assert.strictEqual(watcher.stats().bufferFlushedFull, 1);
  });

  it('counts sent, failed, and suppressed rebuttals', () => {
    process.env['PATH'] = `${binDir}:${savedPath}`;
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = fakePlukSend;
    const { watcher } = makeWatcher({ rebuttal: 'send' });
    const w = internals(watcher);
    const deliveries: unknown[] = [];
    watcher.on('detection', (d: { deliveries?: unknown[] }) => deliveries.push(d.deliveries));

    // Sent.
    w.handleEvent(rawOutput('test-session', 'no work found'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    // Suppressed by per-excuse cooldown (same pattern, same quiet-period-reset).
    w.lastRebuttalSentAt = 0;
    w.handleEvent(rawOutput('test-session', 'no work found'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    watcher.stop();

    assert.deepStrictEqual(deliveries, [['sent'], ['cooldown']]);

    const s = watcher.stats();
    assert.strictEqual(s.rebuttalSent, 1);
    assert.ok(s.rebuttalSuppressed >= 1, `expected a suppressed rebuttal, got ${JSON.stringify(s)}`);
  });

  it('counts a failed rebuttal when both pluk-send and tmux are unavailable', () => {
    process.env['PATH'] = binDir.replace(/bin$/, 'empty-bin');
    fs.mkdirSync(process.env['PATH'], { recursive: true });
    process.env['RATIONGUARD_PLUK_SEND_BIN'] = path.join(sandbox, 'no-such-pluk-send');
    const { watcher } = makeWatcher({ rebuttal: 'send' });
    const w = internals(watcher);
    w.handleEvent(rawOutput('test-session', 'no work found'));
    w.handleEvent(stateChange('test-session', 'working', 'idle'));
    watcher.stop();

    const s = watcher.stats();
    assert.strictEqual(s.rebuttalSent, 0);
    assert.strictEqual(s.rebuttalFailed, 1);
  });
});

describe('watchFailureReason', () => {
  it('classifies fatal watcher errors into a closed set', () => {
    assert.strictEqual(watchFailureReason(new Error('Timeout waiting for /run/pluk/logs/a.jsonl')), 'log_wait_timeout');
    assert.strictEqual(watchFailureReason(Object.assign(new Error('denied'), { code: 'EACCES' })), 'io_error');
    assert.strictEqual(watchFailureReason(Object.assign(new Error('no pluk'), { code: 'ERR_MODULE_NOT_FOUND' })), 'other');
    assert.strictEqual(watchFailureReason(new Error('something new')), 'other');
    assert.strictEqual(watchFailureReason(null), 'other');
  });
  it('classifies a log-wait timeout by its stable error code before the message text', () => {
    // A pluk that tags its log-wait-timeout error with a stable code is
    // classified by the code, so a reworded message cannot hide the cause
    // (#674). The code must not collide with the errno-shaped io_error set.
    assert.strictEqual(watchFailureReason(Object.assign(new Error('gave up on the log'), { code: 'PLUK_LOG_WAIT_TIMEOUT' })), 'log_wait_timeout');
    assert.strictEqual(watchFailureReason(Object.assign(new Error('denied'), { code: 'PLUK_LOG_WAIT_TIMEOUT' })), 'log_wait_timeout');
  });
});
