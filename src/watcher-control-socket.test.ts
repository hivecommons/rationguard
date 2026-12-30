import { describe, it, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createWatcher, type WatcherDetection } from './watcher.js';
import type { PlukEvent } from '@hivecommons/pluk';

const SESSION = 'test-session';
const ENV_KEYS = ['HOME', 'PATH', 'PLUK_RUN_DIR', 'RATIONGUARD_PLUK_SEND_BIN', 'RG_TEST_TMUX_ARGS_FILE', 'RG_TEST_RUN_DIR_FILE'];
const saved = ENV_KEYS.map(key => [key, process.env[key]] as const);

let sandbox: string;
let runDir: string;
let tmuxArgsFile: string;
let runDirFile: string;
let server: net.Server;

before(async () => {
  // Kept short: unix socket paths are limited to about 100 bytes.
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-cs-'));
  runDir = path.join(sandbox, 'run');
  tmuxArgsFile = path.join(sandbox, 'tmux-args');
  runDirFile = path.join(sandbox, 'run-dir');
  const binDir = path.join(sandbox, 'bin');
  fs.mkdirSync(binDir);
  fs.writeFileSync(path.join(binDir, 'tmux'), '#!/bin/sh\nprintf \'%s\\n\' "$@" >> "$RG_TEST_TMUX_ARGS_FILE"\n', { mode: 0o755 });
  const plukSend = path.join(binDir, 'pluk-send');
  fs.writeFileSync(plukSend, '#!/bin/sh\nprintf \'%s\' "$PLUK_RUN_DIR" > "$RG_TEST_RUN_DIR_FILE"\nexit 1\n', { mode: 0o755 });
  process.env['HOME'] = sandbox;
  process.env['PATH'] = `${binDir}:${process.env['PATH']}`;
  process.env['RATIONGUARD_PLUK_SEND_BIN'] = plukSend;
  process.env['RG_TEST_TMUX_ARGS_FILE'] = tmuxArgsFile;
  process.env['RG_TEST_RUN_DIR_FILE'] = runDirFile;

  // The socket path pluk documents as stable in its docs/control-protocol.md.
  const socketPath = path.join(runDir, 'sessions', `${SESSION}.sock`);
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });
  server = net.createServer();
  server.listen(socketPath);
  await once(server, 'listening');
});

after(() => {
  server.close();
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(path.join(sandbox, '.rationguard'), { recursive: true, force: true });
  fs.rmSync(tmuxArgsFile, { force: true });
  fs.rmSync(runDirFile, { force: true });
  delete process.env['PLUK_RUN_DIR'];
});

function event(session: string, type: PlukEvent['type'], data: Record<string, string>): PlukEvent {
  return { v: 1, ts: new Date().toISOString(), seq: 1, pid: 1, session, pane: '0', source: 'test', type, data };
}

async function detect(session: string, opts: { runDir?: string; logFormat?: 'json' }): Promise<{ detection: WatcherDetection; stderr: string }> {
  const detections: WatcherDetection[] = [];
  const watcher = createWatcher({ session, mode: 'subscribe', rebuttal: 'send', onDetection: d => detections.push(d), ...opts });
  const w = watcher as unknown as { subscriber: unknown; handleEvent(e: PlukEvent): void };
  // A real start(), because that is where the watcher gets pluk's
  // hasControlSocket. It only resolves after stop().
  const started = watcher.start();
  for (let i = 0; i < 100 && !w.subscriber; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(w.subscriber, 'start() did not create the subscriber');
  const lines: string[] = [];
  const spies = [
    mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); }),
  ];
  try {
    w.handleEvent(event(session, 'raw_output', { line: 'no work found' }));
    w.handleEvent(event(session, 'state_change', { from: 'working', to: 'idle' }));
    watcher.stop();
  } finally {
    for (const spy of spies) spy.mock.restore();
  }
  await started;
  assert.strictEqual(detections.length, 1);
  return { detection: detections[0], stderr: lines.join('\n') };
}

describe('rebuttal delivery for control-socket sessions', () => {
  it('does not fall back to tmux and reports the delivery as failed', async () => {
    const { detection, stderr } = await detect(SESSION, { runDir });

    assert.ok(detection.failedRebuttals?.includes('no work found'));
    assert.strictEqual(detection.sentRebuttals, undefined);
    assert.strictEqual(fs.existsSync(tmuxArgsFile), false, 'nothing may be typed into the same-named tmux session');
    assert.match(stderr, /not falling back to tmux/);
    assert.strictEqual(fs.readFileSync(runDirFile, 'utf-8'), runDir, 'pluk-send must use the watcher run dir');
  });

  it('finds the socket through PLUK_RUN_DIR and logs a bounded reason', async () => {
    process.env['PLUK_RUN_DIR'] = runDir;
    const { stderr } = await detect(SESSION, { logFormat: 'json' });

    assert.match(stderr, /"reason":"control_socket"/);
    assert.strictEqual(fs.existsSync(tmuxArgsFile), false);
  });

  it('still falls back to tmux for a session without a control socket', async () => {
    const { detection } = await detect('tmux-session', { runDir });

    assert.ok(detection.sentRebuttals?.includes('no work found'));
    assert.match(fs.readFileSync(tmuxArgsFile, 'utf-8'), /=tmux-session:/);
  });
});
