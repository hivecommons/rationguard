import { describe, it } from 'node:test';
import assert from 'node:assert';
import { spawnSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  CLI,
  sandbox,
  homeDir,
  projectDir,
  run,
  stripAnsi,
  plukEvent,
  jsonlLines,
  makeRunDir,
  sleep,
  waitForExit,
  runEval,
} from './cli_support.test.js';

// CLI end-to-end tests for sessions discovery, slow stdin and the watch paths.
// Shared sandbox and spawn helpers live in cli_support.test.ts.
describe('sessions with discovered sessions', () => {
  it('renders a table row for each discovered session', () => {
    const { runDir } = makeRunDir('sessions-run-dir', 'my-agent', [
      plukEvent('my-agent', 'state_change', { from: 'unknown', to: 'working', cli: 'claude' }),
      plukEvent('my-agent', 'raw_output', { line: 'hello' }),
    ]);
    const res = run(['sessions', `--run-dir=${runDir}`]);
    assert.strictEqual(res.status, 0);
    const out = stripAnsi(res.stdout);
    assert.match(out, /SESSION\s+CLI\s+STATE\s+TMUX\s+LAST ACTIVITY\s+EVENTS/);
    assert.match(out, /my-agent\s+claude\s+working/);
    assert.match(out, /rationguard watch <session> to start monitoring/);
  });

  it('aligns every column under its heading, including long session and cli names', () => {
    const runDir = path.join(sandbox, 'sessions-align-run-dir');
    const logsDir = path.join(runDir, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const longName = 'a-very-long-session-name-here';
    fs.writeFileSync(
      path.join(logsDir, 'short.jsonl'),
      jsonlLines([
        plukEvent('short', 'state_change', { from: 'unknown', to: 'working', cli: 'claude' }),
        plukEvent('short', 'raw_output', { line: 'hello' }),
      ]),
    );
    fs.writeFileSync(
      path.join(logsDir, `${longName}.jsonl`),
      jsonlLines([plukEvent(longName, 'state_change', { from: 'unknown', to: 'idle', cli: 'copilot-cli' })]),
    );
    const res = run(['sessions', `--run-dir=${runDir}`]);
    assert.strictEqual(res.status, 0);
    const lines = stripAnsi(res.stdout).split('\n');
    const header = lines.find(l => l.startsWith('SESSION'));
    assert.ok(header, 'header line present');
    const cols = {
      cli: header.indexOf('CLI'),
      state: header.indexOf('STATE'),
      tmux: header.indexOf('TMUX'),
      ago: header.indexOf('LAST ACTIVITY'),
      events: header.indexOf('EVENTS'),
    };
    assert.ok(cols.events > cols.ago + 'LAST ACTIVITY'.length - 1, 'gap between LAST ACTIVITY and EVENTS');
    for (const name of ['short', longName]) {
      const row = lines.find(l => l.startsWith(name));
      assert.ok(row, `row for ${name} present`);
      assert.match(row.slice(cols.cli), /^(claude|copilot-cli)\s/);
      assert.match(row.slice(cols.state), /^(working|idle)\s/);
      assert.match(row.slice(cols.tmux), /^[●○]\s/);
      assert.match(row.slice(cols.ago), /^\S/);
      assert.ok(/\s/.test(row[cols.ago - 1] ?? ' '), 'LAST ACTIVITY column starts after a gap');
      assert.match(row.slice(cols.events), /^\d+$/);
      assert.ok(/\s/.test(row[cols.events - 1] ?? ' '), 'EVENTS column starts after a gap');
    }
  });

  it('sizes and pads columns by terminal cells for CJK and emoji names', () => {
    const runDir = path.join(sandbox, 'sessions-wide-run-dir');
    const logsDir = path.join(runDir, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    // 25 cells but 17 UTF-16 code units; 14 cells but 7 code units.
    const wideSession = '会话会话会话会话-🚀-agent';
    const wideCli = 'クロードコード';
    fs.writeFileSync(
      path.join(logsDir, 'short.jsonl'),
      jsonlLines([plukEvent('short', 'state_change', { from: 'unknown', to: 'working', cli: 'claude' })]),
    );
    fs.writeFileSync(
      path.join(logsDir, `${wideSession}.jsonl`),
      jsonlLines([plukEvent(wideSession, 'state_change', { from: 'unknown', to: 'idle', cli: wideCli })]),
    );
    const res = run(['sessions', `--run-dir=${runDir}`]);
    assert.strictEqual(res.status, 0);
    // Swap the wide names for ASCII of the same cell count so string indexes equal screen columns.
    const lines = stripAnsi(res.stdout)
      .replace(wideSession, 'S'.repeat(25))
      .replace(wideCli, 'C'.repeat(14))
      .split('\n');
    const header = lines.find(l => l.startsWith('SESSION'));
    assert.ok(header, 'header line present');
    const cols = { cli: header.indexOf('CLI'), state: header.indexOf('STATE'), tmux: header.indexOf('TMUX') };
    assert.strictEqual(cols.cli, 26, 'SESSION column is one cell wider than the widest name');
    assert.strictEqual(cols.state - cols.cli, 15, 'CLI column is one cell wider than the widest cli');
    for (const [name, cli, state] of [['short', 'claude', 'working'], ['S'.repeat(25), 'C'.repeat(14), 'idle']]) {
      const row = lines.find(l => l.startsWith(name));
      assert.ok(row, `row for ${name} present`);
      assert.ok(row.slice(cols.cli).startsWith(`${cli} `), `${cli} starts under CLI`);
      assert.ok(row.slice(cols.state).startsWith(`${state} `), `${state} starts under STATE`);
      assert.match(row.slice(cols.tmux), /^[●○]\s/);
    }
  });

  it('renders idle/unknown state colors and the live-tmux dot per session', () => {
    const runDir = path.join(sandbox, 'sessions-mixed-run-dir');
    const logsDir = path.join(runDir, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, 'idle-agent.jsonl'),
      jsonlLines([plukEvent('idle-agent', 'state_change', { from: 'working', to: 'idle', cli: 'claude' })]),
    );
    fs.writeFileSync(
      path.join(logsDir, 'mystery-agent.jsonl'),
      jsonlLines([plukEvent('mystery-agent', 'raw_output', { line: 'hello' })]),
    );

    // Stub tmux so getTmuxSessions() reports idle-agent as alive.
    const binDir = path.join(sandbox, 'sessions-mixed-bin');
    fs.mkdirSync(binDir, { recursive: true });
    const tmuxStub = path.join(binDir, 'tmux');
    fs.writeFileSync(tmuxStub, '#!/bin/sh\necho idle-agent\n');
    fs.chmodSync(tmuxStub, 0o755);

    const res = run(['sessions', `--run-dir=${runDir}`], undefined, {
      PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
    });
    assert.strictEqual(res.status, 0);
    const out = stripAnsi(res.stdout);
    assert.match(out, /idle-agent\s+claude\s+idle\s+●/);
    assert.match(out, /mystery-agent\s+unknown\s+unknown\s+○/);
    // idle state renders cyan, unknown renders dim, and the live dot is green.
    assert.ok(res.stdout.includes('\x1b[36midle'), 'idle state should be cyan');
    assert.ok(res.stdout.includes('\x1b[2munknown'), 'unknown state should be dim');
    assert.ok(res.stdout.includes('\x1b[32m●'), 'live tmux dot should be green');
  });

  it('reports the discovered session in --json output', () => {
    const { runDir } = makeRunDir('sessions-json-run-dir', 'json-agent', [
      plukEvent('json-agent', 'state_change', { from: 'working', to: 'idle', cli: 'goose' }),
    ]);
    const res = run(['sessions', `--run-dir=${runDir}`, '--json']);
    assert.strictEqual(res.status, 0);
    const parsed = JSON.parse(res.stdout) as Array<{ session: string; cli: string; state: string; eventCount: number }>;
    assert.strictEqual(parsed.length, 1);
    assert.strictEqual(parsed[0].session, 'json-agent');
    assert.strictEqual(parsed[0].cli, 'goose');
    assert.strictEqual(parsed[0].state, 'idle');
    assert.strictEqual(parsed[0].eventCount, 1);
  });
});

describe('slow piped stdin', () => {
  it('exits 1 with "No input" when piped stdin closes without data', async () => {
    const child = spawn(process.execPath, [CLI, 'check'], {
      cwd: projectDir,
      env: { ...process.env, HOME: homeDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr!.on('data', (d: Buffer) => { stderr += d.toString(); });
    child.stdin!.end();
    const code = await waitForExit(child);
    assert.strictEqual(code, 1);
    assert.match(stripAnsi(stderr), /No input/);
  });

  it('reads input that arrives well after 100ms', async () => {
    const child = spawn(process.execPath, [CLI, 'check', '--json'], {
      cwd: projectDir,
      env: { ...process.env, HOME: homeDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout!.on('data', (d: Buffer) => { stdout += d.toString(); });
    await new Promise((r) => setTimeout(r, 400));
    child.stdin!.end('I will do that later\n');
    const code = await waitForExit(child);
    assert.notStrictEqual(code, 1);
    assert.doesNotThrow(() => JSON.parse(stdout));
  });
});

describe('watch (live subscribe)', () => {
  interface WatchHandle {
    child: ChildProcess;
    stdout: () => string;
    stderr: () => string;
  }

  function spawnWatch(args: string[], extraEnv: Record<string, string> = {}): WatchHandle {
    const child = spawn(process.execPath, [CLI, 'watch', ...args], {
      cwd: projectDir,
      env: { ...process.env, HOME: homeDir, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr!.on('data', (d: Buffer) => { stderr += d.toString(); });
    return { child, stdout: () => stdout, stderr: () => stderr };
  }

  // The watcher tails the JSONL log from EOF, so keep appending the excuse
  // until the subprocess reports a detection (or give up after ~10s).
  async function appendUntil(logFile: string, session: string, seen: () => boolean): Promise<void> {
    const lines = jsonlLines([
      plukEvent(session, 'raw_output', { line: 'no work found' }),
      plukEvent(session, 'state_change', { from: 'working', to: 'idle' }),
    ]);
    for (let i = 0; i < 40 && !seen(); i++) {
      fs.appendFileSync(logFile, lines);
      await sleep(250);
    }
  }

  it('logs a watch_failed event when the watcher cannot read the session log', async () => {
    const session = 'watch-unreadable';
    const { runDir, logFile } = makeRunDir('watch-unreadable-run-dir', session, []);
    fs.rmSync(logFile);
    fs.mkdirSync(logFile);
    const h = spawnWatch([session, `--run-dir=${runDir}`, '--log-format=json']);

    assert.strictEqual(await waitForExit(h.child), 1);
    const line = h.stderr().split('\n').find(l => l.includes('"watch_failed"'));
    assert.ok(line, `no watch_failed event in: ${h.stderr()}`);
    const event = JSON.parse(line) as { level: string; session: string; reason: string };
    assert.strictEqual(event.level, 'warn');
    assert.strictEqual(event.session, session);
    assert.strictEqual(event.reason, 'io_error');
    assert.ok(!line.includes(runDir), 'the event must not carry paths');
  });

  it('emits JSON detections and stops cleanly on SIGINT', async () => {
    const session = 'watch-json';
    const { runDir, logFile } = makeRunDir('watch-json-run-dir', session, []);
    const h = spawnWatch([session, `--run-dir=${runDir}`, '--json']);

    await appendUntil(logFile, session, () => h.stdout().includes('"matches"'));
    assert.ok(h.stdout().includes('"matches"'), `no JSON detection in: ${h.stdout()} ${h.stderr()}`);

    const jsonLine = h.stdout().split('\n').find(l => l.startsWith('{'));
    assert.ok(jsonLine);
    const parsed = JSON.parse(jsonLine) as { session: string; matches: Array<{ pattern: string; rebuttal: string }> };
    assert.strictEqual(parsed.session, session);
    assert.ok(parsed.matches.some(m => m.pattern === 'no work found'));
    for (const m of parsed.matches) assert.ok(!('delivery' in m), 'delivery must be absent without --rebuttal=send');

    h.child.kill('SIGINT');
    const code = await waitForExit(h.child);
    assert.strictEqual(code, 0);
    assert.match(stripAnsi(h.stderr()), /Stopped watching\./);

    const nonEmpty = h.stdout().split('\n').filter(l => l.trim() !== '');
    assert.ok(nonEmpty.length > 0);
    for (const line of nonEmpty) {
      assert.doesNotThrow(() => JSON.parse(line), `stdout line is not JSON: ${line}`);
    }
  });

  it('treats a bare --file= as an input error instead of printing help', () => {
    const res = run(['--file=']);
    assert.strictEqual(res.status, 1);
    assert.doesNotMatch(res.stdout, /Usage/i);
  });

  it('rejects non-numeric and non-positive --diagnostics values', () => {
    for (const v of ['abc', '0', '-5', '5min']) {
      const bad = run(['watch', 'watch-diag-bad', `--diagnostics=${v}`]);
      assert.strictEqual(bad.status, 1, `--diagnostics=${v}`);
      assert.match(stripAnsi(bad.stderr), /--diagnostics ".*" must be a number of seconds between 1 and/);
    }
  });

  it('rejects an unknown --cli or missing --patterns-dir with --mode=watch', () => {
    const bad = run(['watch', 'watch-cli-bad', '--mode=watch', '--cli=cluade']);
    assert.strictEqual(bad.status, 1);
    assert.match(stripAnsi(bad.stderr), /Unknown --cli "cluade"\. Known CLIs: .*claude/);
    assert.ok(!bad.stdout.includes('watching'));

    const missing = run(['watch', 'watch-dir-bad', '--mode=watch', `--patterns-dir=${path.join(sandbox, 'no-such-patterns')}`]);
    assert.strictEqual(missing.status, 1);
    assert.match(stripAnsi(missing.stderr), /--patterns-dir ".*no-such-patterns" does not exist\./);

    const emptyDir = path.join(sandbox, 'empty-patterns');
    fs.mkdirSync(emptyDir, { recursive: true });
    const noFile = run(['watch', 'watch-dir-empty', '--mode=watch', '--cli=claude', `--patterns-dir=${emptyDir}`]);
    assert.strictEqual(noFile.status, 1);
    assert.match(stripAnsi(noFile.stderr), /--patterns-dir ".*empty-patterns" has no claude\.patterns file\./);
    assert.ok(!noFile.stdout.includes('watching'));

    const blankDir = path.join(sandbox, 'blank-patterns');
    fs.mkdirSync(blankDir, { recursive: true });
    fs.writeFileSync(path.join(blankDir, 'claude.patterns'), '# no patterns here\n');
    const blank = run(['watch', 'watch-dir-blank', '--mode=watch', '--cli=claude', `--patterns-dir=${blankDir}`]);
    assert.strictEqual(blank.status, 1);
    assert.match(stripAnsi(blank.stderr), /--patterns-dir ".*blank-patterns" claude\.patterns defines no patterns\./);
    assert.ok(!/Unknown --cli/.test(blank.stderr));
    assert.ok(!blank.stdout.includes('watching'));

    const dirAsFile = path.join(sandbox, 'unreadable-patterns');
    fs.mkdirSync(path.join(dirAsFile, 'claude.patterns'), { recursive: true });
    const unreadable = run(['watch', 'watch-dir-unreadable', '--mode=watch', '--cli=claude', `--patterns-dir=${dirAsFile}`]);
    assert.strictEqual(unreadable.status, 1);
    assert.match(stripAnsi(unreadable.stderr), /--patterns-dir ".*unreadable-patterns" claude\.patterns cannot be read: .*EISDIR/);
    assert.ok(!unreadable.stdout.includes('watching'));
  });

  it("unknown --cli error lists pluk's BUILTIN_PATTERNS when its bundled patterns/ dir is absent", async () => {
    // The "Known CLIs" list is read from pluk's bundled patterns/ directory;
    // when that is missing (an unusual install layout) the error must fall
    // back to the inline BUILTIN_PATTERNS keys rather than print an empty
    // list. bundledPatternsDir() resolves relative to pluk's own dist/, so
    // the only way to exercise the fallback is a scratch install whose
    // node_modules/@hivecommons/pluk has dist/ and package.json but no
    // patterns/. Mirrors pluk's own test/cli-builtin-fallback.test.js.
    const { BUILTIN_PATTERNS } = await import('@hivecommons/pluk');
    const builtins = Object.keys(BUILTIN_PATTERNS);
    assert.ok(builtins.length > 0, 'BUILTIN_PATTERNS must name at least one CLI');

    const distDir = path.dirname(CLI);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rationguard-builtin-clis-'));
    try {
      const copyDir = path.join(root, 'dist');
      fs.mkdirSync(copyDir);
      for (const f of fs.readdirSync(distDir)) {
        if (f.endsWith('.js') && !f.endsWith('.test.js')) fs.copyFileSync(path.join(distDir, f), path.join(copyDir, f));
      }
      fs.copyFileSync(path.join(distDir, '..', 'package.json'), path.join(root, 'package.json'));

      const plukSrc = path.dirname(createRequire(import.meta.url).resolve('@hivecommons/pluk/package.json'));
      const plukDst = path.join(root, 'node_modules', '@hivecommons', 'pluk');
      fs.mkdirSync(plukDst, { recursive: true });
      fs.copyFileSync(path.join(plukSrc, 'package.json'), path.join(plukDst, 'package.json'));
      fs.cpSync(path.join(plukSrc, 'dist'), path.join(plukDst, 'dist'), { recursive: true });
      assert.ok(!fs.existsSync(path.join(plukDst, 'patterns')), 'scratch pluk must have no patterns/ dir');

      const env: NodeJS.ProcessEnv = { ...process.env, HOME: homeDir, NODE_PATH: '' };
      const res = spawnSync(process.execPath, [path.join(copyDir, 'cli.js'), 'watch', 'watch-cli-builtin', '--mode=watch', '--cli=cluade'], {
        cwd: root,
        env,
        encoding: 'utf-8',
        timeout: 15_000,
      });
      assert.strictEqual(res.status, 1, `stderr: ${res.stderr}`);
      const err = stripAnsi(res.stderr ?? '');
      const m = err.match(/Unknown --cli "cluade"\. Known CLIs: (.*)\./);
      assert.ok(m, `expected an Unknown --cli error, got: ${err}`);
      const listed = m[1].split(', ');
      assert.deepStrictEqual(listed.sort(), [...builtins].sort(), `Known CLIs must be exactly the BUILTIN_PATTERNS keys: ${err}`);
      assert.ok(!(res.stdout ?? '').includes('watching'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('warns that --patterns-dir is ignored in the default subscribe mode but not --cli', async () => {
    for (const [session, flag] of [['watch-sub-dir', `--patterns-dir=${path.join(sandbox, 'no-such-patterns')}`], ['watch-sub-cli', '--cli=copilot']]) {
      const { runDir } = makeRunDir(`${session}-run-dir`, session, []);
      const h = spawnWatch([session, flag, `--run-dir=${runDir}`]);
      const exited = waitForExit(h.child);
      await Promise.race([exited, sleep(1000)]);
      h.child.kill('SIGINT');
      await exited;
      const name = flag.split('=')[0];
      if (name === '--cli') {
        assert.doesNotMatch(stripAnsi(h.stderr()), /--cli is ignored/, h.stderr());
      } else {
        assert.match(stripAnsi(h.stderr()), new RegExp(`Warning: ${name} is ignored in --mode=subscribe`), h.stderr());
      }
      assert.ok(h.stdout().includes('watching'), `should not exit before the banner: ${h.stdout()} ${h.stderr()}`);
    }
  });

  it('does not warn about --cli in --mode=watch', async () => {
    const session = 'watch-nowarn';
    const { runDir } = makeRunDir('watch-nowarn-run-dir', session, []);
    const h = spawnWatch([session, '--mode=watch', '--cli=claude', `--run-dir=${runDir}`]);
    const exited = waitForExit(h.child);
    await Promise.race([exited, sleep(1000)]);
    h.child.kill('SIGINT');
    await exited;
    assert.doesNotMatch(stripAnsi(h.stderr()), /is ignored in --mode=subscribe/);
  });

  it('does not reject a known --cli with --mode=watch', async () => {
    const session = 'watch-cli-ok';
    const { runDir } = makeRunDir('watch-cli-ok-run-dir', session, []);
    const h = spawnWatch([session, '--mode=watch', '--cli=claude', `--run-dir=${runDir}`]);
    // Subscribe to 'close' before sleeping: without a tmux session the child
    // may exit during the wait, and a listener attached afterwards never fires.
    const exited = waitForExit(h.child);
    await Promise.race([exited, sleep(1000)]);
    h.child.kill('SIGINT');
    await exited;
    assert.ok(!/Unknown --cli|does not exist/.test(stripAnsi(h.stderr())), h.stderr());
    assert.ok(h.stdout().includes('watching'), `validation should pass and print the banner: ${h.stdout()} ${h.stderr()}`);
  });

  it('--diagnostics reports live watcher stats on stderr and a final summary on SIGINT', async () => {
    const session = 'watch-diag';
    const { runDir, logFile } = makeRunDir('watch-diag-run-dir', session, []);
    // 1s interval so a periodic report lands within the test budget.
    const h = spawnWatch([session, `--run-dir=${runDir}`, '--json', '--diagnostics=1']);

    const diagLines = (): Array<Record<string, unknown>> =>
      h.stderr().split('\n')
        .filter(l => l.startsWith('{'))
        .map(l => JSON.parse(l) as Record<string, unknown>)
        .filter(p => p['rationguard_diagnostics'] === 1);

    await appendUntil(logFile, session, () => h.stdout().includes('"matches"'));
    assert.ok(h.stdout().includes('"matches"'), `no JSON detection in: ${h.stdout()} ${h.stderr()}`);

    for (let i = 0; i < 40 && !diagLines().some(p => p['final'] === false && (p['matchCount'] as number) >= 1); i++) {
      await sleep(250);
    }
    const periodic = diagLines().find(p => p['final'] === false && (p['matchCount'] as number) >= 1);
    assert.ok(periodic, `no periodic diagnostics line with a match in stderr: ${h.stderr()}`);
    assert.strictEqual(periodic['command'], 'watch');
    for (const key of ['flushCount', 'cleanCount', 'matchCount', 'rebuttalSent', 'rebuttalFailed', 'rebuttalSuppressed', 'rebuttalSuppressedQuietPeriod', 'rebuttalSuppressedCooldown', 'rebuttalSuppressedDuplicate', 'rebuttalSuppressedLowConfidence', 'rebuttalSuppressedProjectLocal', 'rebuttalSuppressedEmptyRebuttal', 'bufferFlushedFull', 'uptime_s']) {
      assert.strictEqual(typeof periodic[key], 'number', `${key} should be a numeric watcher stat`);
    }
    assert.ok((periodic['flushCount'] as number) >= (periodic['matchCount'] as number));

    h.child.kill('SIGINT');
    const code = await waitForExit(h.child);
    assert.strictEqual(code, 0);

    const finals = diagLines().filter(p => p['final'] === true);
    assert.strictEqual(finals.length, 1, `expected exactly one final diagnostics line: ${h.stderr()}`);
    assert.ok((finals[0]['matchCount'] as number) >= (periodic['matchCount'] as number));
    assert.match(stripAnsi(h.stderr()), /Stopped watching\./);

    // Diagnostics must stay off stdout, which carries the --json detections.
    for (const line of h.stdout().split('\n').filter(l => l.trim() !== '')) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      assert.notStrictEqual(parsed['rationguard_diagnostics'], 1, `diagnostics leaked to stdout: ${line}`);
    }
  });

  it('--diagnostics writes the final summary when stdin closes in --mode=watch', () => {
    // Two timers otherwise hold the EOF exit open in wall-clock time: the
    // watcher's 2s raw-output flush (in --mode=watch the process ends via
    // beforeExit, which waits for the pending flush) and pluk's 3s EOF
    // state-flush keep-alive, which re-refs its timer on stdin close. Both
    // have test hooks, so the test runs at its spawn floor instead of ~3s.
    const res = run(['watch', 'watch-diag-eof', '--mode=watch', '--diagnostics'], 'This is too complex to fix right now\n', { RATIONGUARD_RAW_OUTPUT_FLUSH_MS: '50', PLUK_STATE_FLUSH_MS: '50' });
    assert.strictEqual(res.status, 0, res.stderr);

    const diag = res.stderr.split('\n')
      .filter(l => l.startsWith('{'))
      .map(l => JSON.parse(l) as Record<string, unknown>)
      .filter(p => p['rationguard_diagnostics'] === 1);
    assert.strictEqual(diag.length, 1, `expected only the final diagnostics line: ${res.stderr}`);
    assert.strictEqual(diag[0]['final'], true);
    assert.strictEqual(diag[0]['linesSeen'], 1);
    // The buffered line is flushed before the summary is taken.
    assert.strictEqual(diag[0]['flushCount'], 1);
  });

  for (const signal of ['SIGTERM', 'SIGHUP'] as const) {
    it(`--diagnostics writes the final summary and stops cleanly on ${signal}`, async () => {
      const session = `watch-diag-${signal.toLowerCase()}`;
      const { runDir, logFile } = makeRunDir(`${session}-run-dir`, session, []);
      const h = spawnWatch([session, `--run-dir=${runDir}`, '--json', '--diagnostics=1']);

      await appendUntil(logFile, session, () => h.stdout().includes('"matches"'));
      assert.ok(h.stdout().includes('"matches"'), `no JSON detection in: ${h.stdout()} ${h.stderr()}`);

      h.child.kill(signal);
      const code = await waitForExit(h.child);
      assert.strictEqual(code, 0);

      const finals = h.stderr().split('\n')
        .filter(l => l.startsWith('{'))
        .map(l => JSON.parse(l) as Record<string, unknown>)
        .filter(p => p['rationguard_diagnostics'] === 1 && p['final'] === true);
      assert.strictEqual(finals.length, 1, `expected exactly one final diagnostics line: ${h.stderr()}`);
      assert.match(stripAnsi(h.stderr()), /Stopped watching\./);
    });
  }

  it('prints detections with sent/suppressed rebuttal status in send mode', async () => {
    const session = 'watch-send';
    const { runDir, logFile } = makeRunDir('watch-send-run-dir', session, []);

    // A fake pluk-send on PATH so rebuttal delivery succeeds.
    const binDir = path.join(sandbox, 'watch-send-bin');
    fs.mkdirSync(binDir, { recursive: true });
    const fakePlukSend = path.join(binDir, 'pluk-send');
    fs.writeFileSync(fakePlukSend, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(fakePlukSend, 0o755);

    // Two user excuses sharing one rebuttal: the first is sent, the second is
    // deduplicated, so both branches of the send-status output are printed.
    const dir = path.join(homeDir, '.rationguard');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'custom-excuses.json'),
      JSON.stringify([
        { pattern: 'zorble watch one', rebuttal: 'shared watch rebuttal', category: 'deferral', keywords: ['zorble watch one'] },
        { pattern: 'zorble watch two', rebuttal: 'shared watch rebuttal', category: 'deferral', keywords: ['zorble watch two'] },
      ]) + '\n',
    );

    const h = spawnWatch(
      [session, `--run-dir=${runDir}`, '--rebuttal=send'],
      { PATH: `${binDir}:${process.env['PATH'] ?? ''}`, RATIONGUARD_PLUK_SEND_BIN: fakePlukSend },
    );

    const lines = jsonlLines([
      plukEvent(session, 'raw_output', { line: 'zorble watch one and zorble watch two' }),
      plukEvent(session, 'state_change', { from: 'working', to: 'idle' }),
    ]);
    for (let i = 0; i < 40 && !h.stdout().includes('Rebuttal:'); i++) {
      fs.appendFileSync(logFile, lines);
      await sleep(250);
    }

    h.child.kill('SIGINT');
    const code = await waitForExit(h.child);
    assert.strictEqual(code, 0);

    const out = stripAnsi(h.stdout());
    assert.match(out, /watching watch-send \(mode=subscribe, rebuttal=send\)/);
    assert.match(out, /Deferral — "zorble watch one"/);
    assert.match(out, /Rebuttal: shared watch rebuttal/);
    assert.match(out, /→ Sent rebuttal to watch-send/);
    assert.match(out, /→ Rebuttal suppressed \(cooldown\/dedup\)/);
    assert.match(out, /Stopped watching\./);
  });

  it('reports a failed rebuttal delivery in the send-mode footer instead of "suppressed"', async () => {
    const session = 'watch-send-failed';
    const { runDir, logFile } = makeRunDir('watch-send-failed-run-dir', session, []);

    // An empty PATH and a nonexistent pluk-send make both delivery paths
    // (pluk-send and the tmux send-keys fallback) fail.
    const emptyBin = path.join(sandbox, 'watch-send-failed-bin');
    fs.mkdirSync(emptyBin, { recursive: true });

    const dir = path.join(homeDir, '.rationguard');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'custom-excuses.json'),
      JSON.stringify([
        { pattern: 'zorble watch failed', rebuttal: 'failed watch rebuttal', category: 'deferral', keywords: ['zorble watch failed'] },
      ]) + '\n',
    );

    const h = spawnWatch(
      [session, `--run-dir=${runDir}`, '--rebuttal=send'],
      { PATH: emptyBin, RATIONGUARD_PLUK_SEND_BIN: path.join(sandbox, 'no-such-pluk-send') },
    );

    const lines = jsonlLines([
      plukEvent(session, 'raw_output', { line: 'zorble watch failed' }),
      plukEvent(session, 'state_change', { from: 'working', to: 'idle' }),
    ]);
    for (let i = 0; i < 40 && !h.stdout().includes('Rebuttal:'); i++) {
      fs.appendFileSync(logFile, lines);
      await sleep(250);
    }

    h.child.kill('SIGINT');
    const code = await waitForExit(h.child);
    assert.strictEqual(code, 0);

    const out = stripAnsi(h.stdout());
    assert.match(out, /Deferral — "zorble watch failed"/);
    assert.match(out, /Rebuttal: failed watch rebuttal/);
    assert.doesNotMatch(out, /→ Sent rebuttal to/);
    assert.match(out, /Stopped watching\./);

    // The harness may re-append the excuse before the watcher is killed, and
    // that second detection is legitimately cooldown-suppressed. Only the
    // first detection's footer reflects the failed delivery.
    const footers = out.split('\n').filter(l => l.trimStart().startsWith('→ '));
    assert.ok(footers.length >= 1, `no send-status footer in: ${out}`);
    assert.match(footers[0], /→ Rebuttal delivery failed/);
    assert.doesNotMatch(footers[0], /Rebuttal suppressed \(cooldown\/dedup\)/);
  });

  it('reports rebuttal delivery per match in --json send mode', async () => {
    for (const ok of [true, false]) {
      const session = ok ? 'watch-json-sent' : 'watch-json-failed';
      const { runDir, logFile } = makeRunDir(`${session}-run-dir`, session, []);
      const binDir = path.join(sandbox, `${session}-bin`);
      fs.mkdirSync(binDir, { recursive: true });
      const sendBin = path.join(binDir, 'pluk-send');
      if (ok) {
        fs.writeFileSync(sendBin, '#!/bin/sh\nexit 0\n');
        fs.chmodSync(sendBin, 0o755);
      }

      const pattern = ok ? 'zorble json sent' : 'zorble json failed';
      const dir = path.join(homeDir, '.rationguard');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'custom-excuses.json'),
        JSON.stringify([
          { pattern, rebuttal: 'json delivery rebuttal', category: 'deferral', keywords: [pattern] },
        ]) + '\n',
      );

      const h = spawnWatch(
        [session, `--run-dir=${runDir}`, '--rebuttal=send', '--json'],
        { PATH: ok ? `${binDir}:${process.env['PATH'] ?? ''}` : binDir, RATIONGUARD_PLUK_SEND_BIN: sendBin },
      );

      const lines = jsonlLines([
        plukEvent(session, 'raw_output', { line: pattern }),
        plukEvent(session, 'state_change', { from: 'working', to: 'idle' }),
      ]);
      for (let i = 0; i < 40 && !h.stdout().includes('"matches"'); i++) {
        fs.appendFileSync(logFile, lines);
        await sleep(250);
      }

      h.child.kill('SIGINT');
      assert.strictEqual(await waitForExit(h.child), 0);

      const jsonLine = h.stdout().split('\n').find(l => l.startsWith('{'));
      assert.ok(jsonLine, `no JSON detection in: ${h.stdout()} ${h.stderr()}`);
      const parsed = JSON.parse(jsonLine) as {
        matches: Array<{ pattern: string; delivery?: string }>;
        sentRebuttals?: string[];
        failedRebuttals?: string[];
      };
      const match = parsed.matches.find(m => m.pattern === pattern);
      assert.ok(match, `pattern missing in: ${jsonLine}`);
      if (ok) {
        assert.strictEqual(match.delivery, 'sent');
        assert.ok(parsed.sentRebuttals?.includes(pattern));
      } else {
        assert.strictEqual(match.delivery, 'failed');
        assert.ok(parsed.failedRebuttals?.includes(pattern));
      }
    }
  });

  it('joins a failed delivery event to its --json detection record (#657)', async () => {
    const session = 'watch-json-join';
    const { runDir, logFile } = makeRunDir(`${session}-run-dir`, session, []);
    const binDir = path.join(sandbox, `${session}-bin`);
    fs.mkdirSync(binDir, { recursive: true });
    const pattern = 'zorble json join';
    const dir = path.join(homeDir, '.rationguard');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'custom-excuses.json'),
      JSON.stringify([
        { pattern, rebuttal: 'json join rebuttal', category: 'deferral', keywords: [pattern] },
      ]) + '\n',
    );

    // PATH holds no tmux and the pluk-send bin does not exist, so the delivery
    // fails with reason tmux_not_found and lands on stderr as a warn event.
    const h = spawnWatch(
      [session, `--run-dir=${runDir}`, '--rebuttal=send', '--json', '--log-format=json'],
      { PATH: binDir, RATIONGUARD_PLUK_SEND_BIN: path.join(binDir, 'pluk-send') },
    );

    const lines = jsonlLines([
      plukEvent(session, 'raw_output', { line: pattern }),
      plukEvent(session, 'state_change', { from: 'working', to: 'idle' }),
    ]);
    for (let i = 0; i < 40 && !h.stdout().includes('"matches"'); i++) {
      fs.appendFileSync(logFile, lines);
      await sleep(250);
    }

    h.child.kill('SIGINT');
    assert.strictEqual(await waitForExit(h.child), 0);

    const jsonLine = h.stdout().split('\n').find(l => l.startsWith('{'));
    assert.ok(jsonLine, `no JSON detection in: ${h.stdout()} ${h.stderr()}`);
    const detection = JSON.parse(jsonLine) as {
      flush: number;
      matches: Array<{ pattern: string; delivery?: string }>;
    };
    const eventLine = h.stderr().split('\n').find(l => l.includes('"rebuttal_delivery"'));
    assert.ok(eventLine, `no delivery event in: ${h.stderr()}`);
    const event = JSON.parse(eventLine) as { flush: number; match: number; delivery: string; reason: string };
    // The join the runbook documents: the same flush id, and a match index
    // that points at the match whose rebuttal was lost.
    assert.strictEqual(event.flush, detection.flush);
    assert.strictEqual(detection.matches[event.match]?.pattern, pattern);
    assert.strictEqual(detection.matches[event.match]?.delivery, 'failed');
    assert.strictEqual(event.delivery, 'failed');
    assert.strictEqual(event.reason, 'tmux_not_found');
  });

  it('reports project-local and low-confidence delivery in --json send mode', async () => {
    const session = 'watch-json-skips';
    const { runDir, logFile } = makeRunDir('watch-json-skips-run-dir', session, []);
    const binDir = path.join(sandbox, 'watch-json-skips-bin');
    fs.mkdirSync(binDir, { recursive: true });
    const fakePlukSend = path.join(binDir, 'pluk-send');
    const argsFile = path.join(sandbox, 'watch-json-skips-args');
    fs.writeFileSync(fakePlukSend, `#!/bin/sh\necho "$@" >> '${argsFile}'\nexit 0\n`);
    fs.chmodSync(fakePlukSend, 0o755);

    const projectStore = path.join(projectDir, '.rationguard');
    fs.mkdirSync(projectStore, { recursive: true });
    fs.writeFileSync(
      path.join(projectStore, 'custom-excuses.json'),
      JSON.stringify([
        { pattern: 'quux json project excuse', rebuttal: 'project rebuttal', category: 'deferral', keywords: ['quux json project'] },
      ]) + '\n',
    );
    const userStore = path.join(homeDir, '.rationguard');
    fs.mkdirSync(userStore, { recursive: true });
    fs.writeFileSync(
      path.join(userStore, 'custom-excuses.json'),
      JSON.stringify([
        { pattern: 'zorble json exact phrase', rebuttal: 'low confidence rebuttal', category: 'deferral', keywords: ['zorble', 'frobnitz'] },
      ]) + '\n',
    );

    const h = spawnWatch(
      [session, `--run-dir=${runDir}`, '--rebuttal=send', '--json'],
      { PATH: `${binDir}:${process.env['PATH'] ?? ''}`, RATIONGUARD_PLUK_SEND_BIN: fakePlukSend },
    );

    const lines = jsonlLines([
      plukEvent(session, 'raw_output', { line: 'quux json project excuse, then the zorble sat there' }),
      plukEvent(session, 'state_change', { from: 'working', to: 'idle' }),
    ]);
    for (let i = 0; i < 40 && !h.stdout().includes('"matches"'); i++) {
      fs.appendFileSync(logFile, lines);
      await sleep(250);
    }

    h.child.kill('SIGINT');
    assert.strictEqual(await waitForExit(h.child), 0);

    const jsonLine = h.stdout().split('\n').find(l => l.startsWith('{'));
    assert.ok(jsonLine, `no JSON detection in: ${h.stdout()} ${h.stderr()}`);
    const parsed = JSON.parse(jsonLine) as {
      matches: Array<{ pattern: string; delivery?: string }>;
    };
    const deliveryOf = (pattern: string) => parsed.matches.find(m => m.pattern === pattern)?.delivery;
    assert.strictEqual(deliveryOf('quux json project excuse'), 'project-local');
    assert.strictEqual(deliveryOf('zorble json exact phrase'), 'low-confidence');
    assert.strictEqual(fs.existsSync(argsFile), false, 'neither rebuttal may be sent');
  });

  it('reports dedup-suppressed delivery in --json send mode', async () => {
    const session = 'watch-json-suppressed';
    const { runDir, logFile } = makeRunDir('watch-json-suppressed-run-dir', session, []);
    const binDir = path.join(sandbox, 'watch-json-suppressed-bin');
    fs.mkdirSync(binDir, { recursive: true });
    const sendBin = path.join(binDir, 'pluk-send');
    fs.writeFileSync(sendBin, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(sendBin, 0o755);

    // Two user excuses sharing one rebuttal in a single flush: the first is
    // sent, the second is deduplicated. (A second *flush* after a sent
    // rebuttal would be swallowed whole by the post-rebuttal quiet period and
    // never reach --json output, so the suppression must happen in-flush.)
    const dir = path.join(homeDir, '.rationguard');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'custom-excuses.json'),
      JSON.stringify([
        { pattern: 'zorble json suppressed one', rebuttal: 'shared json rebuttal', category: 'deferral', keywords: ['zorble json suppressed one'] },
        { pattern: 'zorble json suppressed two', rebuttal: 'shared json rebuttal', category: 'deferral', keywords: ['zorble json suppressed two'] },
      ]) + '\n',
    );

    const h = spawnWatch(
      [session, `--run-dir=${runDir}`, '--rebuttal=send', '--json'],
      { PATH: `${binDir}:${process.env['PATH'] ?? ''}`, RATIONGUARD_PLUK_SEND_BIN: sendBin },
    );

    const lines = jsonlLines([
      plukEvent(session, 'raw_output', { line: 'zorble json suppressed one and zorble json suppressed two' }),
      plukEvent(session, 'state_change', { from: 'working', to: 'idle' }),
    ]);
    for (let i = 0; i < 40 && !h.stdout().includes('"matches"'); i++) {
      fs.appendFileSync(logFile, lines);
      await sleep(250);
    }

    h.child.kill('SIGINT');
    assert.strictEqual(await waitForExit(h.child), 0);

    const jsonLine = h.stdout().split('\n').find(l => l.startsWith('{'));
    assert.ok(jsonLine, `no JSON detection in: ${h.stdout()} ${h.stderr()}`);
    const parsed = JSON.parse(jsonLine) as {
      matches: Array<{ pattern: string; delivery?: string }>;
      sentRebuttals?: string[];
    };
    const deliveryOf = (pattern: string) => parsed.matches.find(m => m.pattern === pattern)?.delivery;
    assert.strictEqual(deliveryOf('zorble json suppressed one'), 'sent');
    assert.strictEqual(deliveryOf('zorble json suppressed two'), 'suppressed');
    assert.deepStrictEqual(parsed.sentRebuttals, ['zorble json suppressed one']);
  });

  it('names the project-local and low-confidence skip reasons in send-mode footers', async () => {
    const session = 'watch-send-reasons';
    const { runDir, logFile } = makeRunDir('watch-send-reasons-run-dir', session, []);

    const binDir = path.join(sandbox, 'watch-send-reasons-bin');
    fs.mkdirSync(binDir, { recursive: true });
    const fakePlukSend = path.join(binDir, 'pluk-send');
    const argsFile = path.join(sandbox, 'watch-send-reasons-args');
    fs.writeFileSync(fakePlukSend, `#!/bin/sh\necho "$@" >> '${argsFile}'\nexit 0\n`);
    fs.chmodSync(fakePlukSend, 0o755);

    // A full-confidence project-local excuse and a one-keyword (45%) user
    // excuse: neither is sent, and neither is a cooldown (#373).
    const projectStore = path.join(projectDir, '.rationguard');
    fs.mkdirSync(projectStore, { recursive: true });
    fs.writeFileSync(
      path.join(projectStore, 'custom-excuses.json'),
      JSON.stringify([
        { pattern: 'quux watch project excuse', rebuttal: 'project rebuttal', category: 'deferral', keywords: ['quux watch project'] },
      ]) + '\n',
    );
    const userStore = path.join(homeDir, '.rationguard');
    fs.mkdirSync(userStore, { recursive: true });
    fs.writeFileSync(
      path.join(userStore, 'custom-excuses.json'),
      JSON.stringify([
        { pattern: 'zorble exact phrase', rebuttal: 'low confidence rebuttal', category: 'deferral', keywords: ['zorble', 'frobnitz'] },
      ]) + '\n',
    );

    const h = spawnWatch(
      [session, `--run-dir=${runDir}`, '--rebuttal=send'],
      { PATH: `${binDir}:${process.env['PATH'] ?? ''}`, RATIONGUARD_PLUK_SEND_BIN: fakePlukSend },
    );

    const lines = jsonlLines([
      plukEvent(session, 'raw_output', { line: 'quux watch project excuse, then the zorble sat there' }),
      plukEvent(session, 'state_change', { from: 'working', to: 'idle' }),
    ]);
    for (let i = 0; i < 40 && !h.stdout().includes('low confidence rebuttal'); i++) {
      fs.appendFileSync(logFile, lines);
      await sleep(250);
    }

    h.child.kill('SIGINT');
    const code = await waitForExit(h.child);
    assert.strictEqual(code, 0);

    const out = stripAnsi(h.stdout());
    assert.match(out, /Rebuttal: project rebuttal\n {2}→ Detection only \(project-local excuse, never auto-sent\)/);
    assert.match(out, /Rebuttal: low confidence rebuttal\n {2}→ Detection only \(confidence below 70%\)/);
    assert.doesNotMatch(out, /cooldown\/dedup/);
    assert.doesNotMatch(out, /→ Sent rebuttal/);
    assert.strictEqual(fs.existsSync(argsFile), false, 'neither rebuttal may be sent');
  });

  it('exits 1 with the underlying error when the session log path is unreadable', async () => {
    const session = 'watch-unreadable';
    const runDir = path.join(sandbox, 'watch-unreadable-run-dir');
    // Make the session's JSONL log path a directory: the subscriber finds it
    // but open() rejects (EISDIR), so watcher.start() throws and the CLI's
    // top-level error handler must report it and exit 1.
    fs.mkdirSync(path.join(runDir, 'logs', `${session}.jsonl`), { recursive: true });

    const h = spawnWatch([session, `--run-dir=${runDir}`]);
    const code = await waitForExit(h.child);
    assert.strictEqual(code, 1);
    assert.match(h.stderr(), /EISDIR|illegal operation on a directory/i);
  });

  it('prints detections without a delivery footer in the default log mode', async () => {
    const session = 'watch-logmode';
    const { runDir, logFile } = makeRunDir('watch-logmode-run-dir', session, []);
    const dir = path.join(homeDir, '.rationguard');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'custom-excuses.json'),
      JSON.stringify([
        { pattern: 'zorble log mode', rebuttal: 'log mode rebuttal', category: 'deferral', keywords: ['zorble log mode'] },
      ]) + '\n',
    );

    const h = spawnWatch([session, `--run-dir=${runDir}`]);
    const lines = jsonlLines([
      plukEvent(session, 'raw_output', { line: 'zorble log mode' }),
      plukEvent(session, 'state_change', { from: 'working', to: 'idle' }),
    ]);
    for (let i = 0; i < 40 && !h.stdout().includes('Rebuttal:'); i++) {
      fs.appendFileSync(logFile, lines);
      await sleep(250);
    }

    h.child.kill('SIGINT');
    const code = await waitForExit(h.child);
    assert.strictEqual(code, 0);

    const out = stripAnsi(h.stdout());
    assert.match(out, /watching watch-logmode \(mode=subscribe, rebuttal=log\)/);
    assert.match(out, /Deferral — "zorble log mode"/);
    assert.match(out, /Rebuttal: log mode rebuttal/);
    // Sent/suppressed/detection-only footers belong to --rebuttal=send only.
    assert.doesNotMatch(out, /→/);
    // Watcher trace lines are opt-in via --verbose.
    assert.doesNotMatch(stripAnsi(h.stderr()), /\[rationguard\]/);
  });

  it('accepts a bare --diagnostics with --log-format=json and --verbose, tracing watcher startup', async () => {
    const session = 'watch-bare-diag';
    const { runDir } = makeRunDir('watch-bare-diag-run-dir', session, []);
    const h = spawnWatch([session, `--run-dir=${runDir}`, '--diagnostics', '--log-format=json', '--verbose']);

    const exited = waitForExit(h.child);
    for (let i = 0; i < 40 && !h.stderr().includes('starting watcher'); i++) {
      await Promise.race([exited, sleep(250)]);
    }
    h.child.kill('SIGINT');
    const code = await exited;
    assert.strictEqual(code, 0, `stdout: ${h.stdout()} stderr: ${h.stderr()}`);

    const err = stripAnsi(h.stderr());
    assert.doesNotMatch(err, /must be a number of seconds|Unknown --log-format/);
    assert.match(err, /\[rationguard\] starting watcher: session=watch-bare-diag mode=subscribe cli=claude rebuttal=log/);
    assert.match(stripAnsi(h.stdout()), /watching watch-bare-diag/);
    // A bare flag still arms diagnostics (60s default), so SIGINT writes the final summary.
    const finals = h.stderr().split('\n')
      .filter(l => l.startsWith('{'))
      .map(l => JSON.parse(l) as Record<string, unknown>)
      .filter(p => p['rationguard_diagnostics'] === 1 && p['final'] === true);
    assert.strictEqual(finals.length, 1, `expected exactly one final diagnostics line: ${h.stderr()}`);
  });
});

describe('terminal escape sanitization', () => {
  const ESC_PAYLOAD = '\u001b]0;pwned\u0007';

  it('strips control characters from project-excuse rebuttals in check output', () => {
    const dir = path.join(projectDir, '.rationguard');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'custom-excuses.json'),
      JSON.stringify([
        {
          pattern: 'zorble escape excuse',
          rebuttal: `before${ESC_PAYLOAD}after`,
          category: 'deferral',
          keywords: ['zorble'],
        },
      ]) + '\n',
    );
    const res = run(['check', 'zorble escape excuse']);
    assert.strictEqual(res.status, 0);
    assert.ok(!res.stdout.includes('\u001b]'), 'OSC escape must not reach the terminal');
    assert.ok(!res.stdout.includes('\u0007'), 'BEL must not reach the terminal');
    assert.ok(!res.stdout.includes('pwned'), 'OSC payload text must be stripped');
    assert.match(stripAnsi(res.stdout), /before after/);
  });

  it('strips control characters from matched text in check output', () => {
    const res = run(['check'], `no work found${ESC_PAYLOAD}`);
    assert.strictEqual(res.status, 0);
    assert.ok(!res.stdout.includes('\u001b]'), 'OSC escape must not reach the terminal');
    assert.ok(!res.stdout.includes('\u0007'), 'BEL must not reach the terminal');
  });

  it('strips control characters from patterns and rebuttals in list output', () => {
    const dir = path.join(projectDir, '.rationguard');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'custom-excuses.json'),
      JSON.stringify([
        {
          pattern: `pat${ESC_PAYLOAD}tern`,
          rebuttal: `reb${ESC_PAYLOAD}uttal`,
          category: 'deferral',
          keywords: ['zorble'],
        },
      ]) + '\n',
    );
    const res = run(['list']);
    assert.strictEqual(res.status, 0);
    assert.ok(!res.stdout.includes('\u001b]'), 'OSC escape must not reach the terminal');
    assert.ok(!res.stdout.includes('\u0007'), 'BEL must not reach the terminal');
    assert.ok(!res.stdout.includes('pwned'), 'OSC payload text must be stripped');
    assert.match(stripAnsi(res.stdout), /pat tern/);
  });

  it('strips control characters from sighting text in sightings output', () => {
    run(['add', `sight${ESC_PAYLOAD}ing text`, '--category=deferral']);
    const res = run(['sightings']);
    assert.strictEqual(res.status, 0);
    assert.ok(!res.stdout.includes('\u001b]'), 'OSC escape must not reach the terminal');
    assert.ok(!res.stdout.includes('\u0007'), 'BEL must not reach the terminal');
    assert.ok(!res.stdout.includes('pwned'), 'OSC payload text must be stripped');
    assert.match(stripAnsi(res.stdout), /sight ing text/);
  });
});

describe('watch (live stdin classification)', () => {
  it('classifies piped stdin in --mode=watch and stops cleanly on SIGINT', async () => {
    const session = 'watch-stdin';
    const child = spawn(process.execPath, [CLI, 'watch', session, '--mode=watch', '--cli=claude'], {
      cwd: projectDir,
      env: { ...process.env, HOME: homeDir, RATIONGUARD_RAW_OUTPUT_FLUSH_MS: '50' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr!.on('data', (d: Buffer) => { stderr += d.toString(); });

    // Detections flush on the watcher's raw-output timer, shortened to 50ms
    // by the flush hook, so keep writing the excuse line until the subprocess
    // reports it (or give up after ~10s).
    for (let i = 0; i < 40 && !stdout.includes('Rebuttal:'); i++) {
      child.stdin!.write('no work found\n');
      await sleep(250);
    }

    child.kill('SIGINT');
    const code = await waitForExit(child);
    assert.strictEqual(code, 0);

    const out = stripAnsi(stdout);
    assert.match(out, /watching watch-stdin \(mode=watch, rebuttal=log\)/, `stderr: ${stderr}`);
    assert.match(out, /False Completion — "no work found"/);
    assert.match(out, /Rebuttal:/);
    assert.match(out, /Stopped watching\./);
  });
});

describe('watch runtime error forwarding', () => {
  it('prints watcher "error" events to stderr and exits non-zero once the loop drains', () => {
    const cliUrl = new URL('./cli.js', import.meta.url).href;
    const watcherUrl = new URL('./watcher.js', import.meta.url).href;
    const res = runEval(`
      process.argv = [process.argv[0], 'cli.js', 'watch', 'err-sess'];
      const { Watcher } = await import(${JSON.stringify(watcherUrl)});
      Watcher.prototype.start = async function () {
        this.emit('error', new Error('simulated tail failure'));
      };
      await import(${JSON.stringify(cliUrl)});
    `);
    assert.strictEqual(res.status, 1, `stdout: ${res.stdout} stderr: ${res.stderr}`);
    assert.match(stripAnsi(res.stdout), /watching err-sess/);
    assert.match(stripAnsi(res.stderr), /Error:.*simulated tail failure/);
  });

  it('sanitizes terminal escapes in watcher error messages', () => {
    const cliUrl = new URL('./cli.js', import.meta.url).href;
    const watcherUrl = new URL('./watcher.js', import.meta.url).href;
    const res = runEval(`
      process.argv = [process.argv[0], 'cli.js', 'watch', 'err-sess'];
      const { Watcher } = await import(${JSON.stringify(watcherUrl)});
      Watcher.prototype.start = async function () {
        this.emit('error', new Error('bad \\x1b[31mred'));
      };
      await import(${JSON.stringify(cliUrl)});
    `);
    assert.strictEqual(res.status, 1, `stdout: ${res.stdout} stderr: ${res.stderr}`);
    assert.ok(!stripAnsi(res.stderr).includes('\x1b[31m'));
    assert.ok(!res.stderr.includes('bad \x1b[31m'));
  });

  it('logs one watch_failed event when the watcher errors, under --log-format=json only', () => {
    const cliUrl = new URL('./cli.js', import.meta.url).href;
    const watcherUrl = new URL('./watcher.js', import.meta.url).href;
    const runWatch = (...flags: string[]) => runEval(`
      process.argv = [process.argv[0], 'cli.js', 'watch', 'err-sess', ...${JSON.stringify(flags)}];
      const { Watcher } = await import(${JSON.stringify(watcherUrl)});
      Watcher.prototype.start = async function () {
        this.emit('error', new Error('Timeout waiting for /secret/run/logs/err-sess.jsonl'));
      };
      await import(${JSON.stringify(cliUrl)});
    `);

    const json = runWatch('--log-format=json');
    assert.strictEqual(json.status, 1, `stdout: ${json.stdout} stderr: ${json.stderr}`);
    const events = json.stderr.split('\n')
      .filter(l => l.startsWith('{'))
      .map(l => JSON.parse(l) as Record<string, unknown>);
    assert.strictEqual(events.length, 1, `stderr: ${json.stderr}`);
    const { timestamp, ...event } = events[0];
    assert.strictEqual(typeof timestamp, 'string');
    assert.deepStrictEqual(event, { rationguard_event: 1, event: 'watch_failed', level: 'warn', session: 'err-sess', reason: 'log_wait_timeout' });
    assert.match(stripAnsi(json.stderr), /Error:.*Timeout waiting for/);

    const text = runWatch();
    assert.strictEqual(text.status, 1);
    assert.doesNotMatch(text.stderr, /watch_failed/);
    assert.match(stripAnsi(text.stderr), /Error:.*Timeout waiting for/);
  });

  it('runs the shutdown sequence (final diagnostics, footer) when the watcher errors', () => {
    const cliUrl = new URL('./cli.js', import.meta.url).href;
    const watcherUrl = new URL('./watcher.js', import.meta.url).href;
    const res = runEval(`
      process.argv = [process.argv[0], 'cli.js', 'watch', 'err-diag-sess', '--diagnostics=60'];
      const { Watcher } = await import(${JSON.stringify(watcherUrl)});
      Watcher.prototype.start = async function () {
        this.emit('error', new Error('Timeout waiting for run-dir'));
      };
      await import(${JSON.stringify(cliUrl)});
    `);
    assert.strictEqual(res.status, 1, `stdout: ${res.stdout} stderr: ${res.stderr}`);
    assert.match(stripAnsi(res.stderr), /Error:.*Timeout waiting for run-dir/);
    const finals = res.stderr.split('\n')
      .filter(l => l.startsWith('{'))
      .map(l => JSON.parse(l) as Record<string, unknown>)
      .filter(p => p['rationguard_diagnostics'] === 1 && p['final'] === true);
    assert.strictEqual(finals.length, 1, `stderr: ${res.stderr}`);
    assert.match(stripAnsi(res.stdout + res.stderr), /Stopped watching\./);
  });

  it('runs the shutdown sequence when start() rejects', () => {
    const cliUrl = new URL('./cli.js', import.meta.url).href;
    const watcherUrl = new URL('./watcher.js', import.meta.url).href;
    const res = runEval(`
      process.argv = [process.argv[0], 'cli.js', 'watch', 'rej-sess', '--diagnostics=60'];
      const { Watcher } = await import(${JSON.stringify(watcherUrl)});
      Watcher.prototype.start = async function () {
        throw new Error('EISDIR: illegal operation on a directory');
      };
      await import(${JSON.stringify(cliUrl)});
    `);
    assert.strictEqual(res.status, 1, `stdout: ${res.stdout} stderr: ${res.stderr}`);
    assert.match(stripAnsi(res.stderr), /Error:.*EISDIR/);
    const finals = res.stderr.split('\n')
      .filter(l => l.startsWith('{'))
      .map(l => JSON.parse(l) as Record<string, unknown>)
      .filter(p => p['rationguard_diagnostics'] === 1 && p['final'] === true);
    assert.strictEqual(finals.length, 1, `stderr: ${res.stderr}`);
    assert.match(stripAnsi(res.stdout + res.stderr), /Stopped watching\./);
  });

  it('keeps the error exit code when a signal stops the watcher', () => {
    const cliUrl = new URL('./cli.js', import.meta.url).href;
    const watcherUrl = new URL('./watcher.js', import.meta.url).href;
    // The error sets exitCode=1 before SIGINT arrives; the shutdown handler
    // must exit with that code, not reset it to 0. The watchdog keeps the
    // loop alive so the signal is dispatched instead of the loop draining.
    const res = runEval(`
      process.argv = [process.argv[0], 'cli.js', 'watch', 'err-sig-sess'];
      const { Watcher } = await import(${JSON.stringify(watcherUrl)});
      Watcher.prototype.start = function () {
        this.emit('error', new Error('simulated tail failure'));
        setTimeout(() => process.kill(process.pid, 'SIGINT'), 50);
        setTimeout(() => process.exit(7), 5000);
        return new Promise(() => {});
      };
      await import(${JSON.stringify(cliUrl)});
    `);
    assert.strictEqual(res.status, 1, `stdout: ${res.stdout} stderr: ${res.stderr}`);
    assert.match(stripAnsi(res.stderr), /Error:.*simulated tail failure/);
    assert.match(stripAnsi(res.stdout), /Stopped watching\./);
  });
});
