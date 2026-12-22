// Tests for the opt-in, local-only `--diagnostics` summary (mirrors
// @hivecommons/pluk's startDiagnostics, hivecommons/pluk#102).
import { describe, it, mock } from 'node:test';
import assert from 'node:assert';
import { startDiagnostics, isValidDiagnosticsSeconds, logEvent } from './diagnostics.js';

const settle = (ms = 60): Promise<void> => new Promise(r => setTimeout(r, ms));

describe('startDiagnostics', () => {
  it('is a no-op without the flag', () => {
    const lines: string[] = [];
    const stop = startDiagnostics('watch', () => ({ a: 1 }), undefined, l => lines.push(l));
    stop();
    assert.deepEqual(lines, []);
  });

  it('writes periodic and final JSON lines with fixed keys only', async () => {
    const lines: string[] = [];
    let n = 0;
    mock.timers.enable({ apis: ['setInterval'] });
    const stop = startDiagnostics('watch', () => ({ flushCount: ++n }), '1', l => lines.push(l));
    mock.timers.tick(2000);
    mock.timers.reset();
    stop();
    stop(); // idempotent
    assert.ok(lines.length >= 2, `expected periodic + final, got ${lines.length}`);
    const parsed = lines.map(l => JSON.parse(l));
    for (const p of parsed) {
      assert.equal(p.rationguard_diagnostics, 1);
      assert.equal(p.command, 'watch');
      assert.equal(typeof p.uptime_s, 'number');
      assert.deepEqual(Object.keys(p).sort(), ['command', 'final', 'flushCount', 'rationguard_diagnostics', 'uptime_s']);
    }
    assert.equal(parsed.at(-1).final, true);
    assert.ok(parsed.slice(0, -1).every(p => p.final === false));
  });

  it('fires exactly on the requested period, reports wall-clock uptime, and stops the timer', () => {
    const lines: string[] = [];
    mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_700_000_000_000 });
    try {
      const stop = startDiagnostics('watch', () => ({ flushCount: 0 }), '2', l => lines.push(l));
      mock.timers.tick(1999);
      assert.deepEqual(lines, [], 'a 2s period must not report before 2000ms');
      mock.timers.tick(1);
      assert.equal(lines.length, 1, 'first periodic line lands at exactly 2000ms');
      assert.equal(JSON.parse(lines[0]).uptime_s, 2);
      mock.timers.tick(2000);
      assert.equal(lines.length, 2);
      assert.equal(JSON.parse(lines[1]).uptime_s, 4);
      stop();
      assert.equal(lines.length, 3);
      assert.equal(JSON.parse(lines[2]).uptime_s, 4);
      assert.equal(JSON.parse(lines[2]).final, true);
      mock.timers.tick(60_000);
      assert.equal(lines.length, 3, 'stop() must clear the interval so nothing fires afterwards');
    } finally {
      mock.timers.reset();
    }
  });

  it('falls back to the default period for a bad value and survives a throwing writer', async () => {
    const lines: string[] = [];
    const stop = startDiagnostics('watch', () => ({ x: 1 }), 'nope', l => { lines.push(l); throw new Error('stderr gone'); });
    await settle(30);
    stop();
    assert.equal(lines.length, 1, 'bad period means no periodic line within 30ms, only the final one');
  });

  it('writes to stderr by default, never stdout', () => {
    const stderrLines: string[] = [];
    const stdoutLines: string[] = [];
    const origErr = process.stderr.write;
    const origOut = process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array) => { stderrLines.push(String(chunk)); return true; }) as typeof process.stderr.write;
    process.stdout.write = ((chunk: string | Uint8Array) => { stdoutLines.push(String(chunk)); return true; }) as typeof process.stdout.write;
    try {
      const stop = startDiagnostics('watch', () => ({ flushCount: 0 }), 'true');
      stop();
    } finally {
      process.stderr.write = origErr;
      process.stdout.write = origOut;
    }
    assert.deepEqual(stdoutLines, [], 'diagnostics must never reach stdout (it may carry --json detections)');
    assert.equal(stderrLines.length, 1);
    assert.ok(stderrLines[0].endsWith('\n'), 'default writer must terminate the line');
    const parsed = JSON.parse(stderrLines[0]);
    assert.equal(parsed.rationguard_diagnostics, 1);
    assert.equal(parsed.final, true);
    assert.equal(parsed.flushCount, 0);
  });

  it('never includes a session name or raw output', async () => {
    const lines: string[] = [];
    mock.timers.enable({ apis: ['setInterval'] });
    const stop = startDiagnostics('watch', () => ({ flushCount: 3, matchCount: 1 }), '1', l => lines.push(l));
    mock.timers.tick(2000);
    mock.timers.reset();
    stop();
    assert.ok(lines.length >= 2, `expected periodic + final, got ${lines.length}`);
    for (const l of lines) {
      assert.ok(!l.includes('session'), `unexpected session-like field in: ${l}`);
    }
  });

  it('falls back to the default period for an overflow value', async () => {
    const lines: string[] = [];
    const stop = startDiagnostics('watch', () => ({ x: 1 }), '3000000', l => lines.push(l));
    await settle(30);
    stop();
    assert.equal(lines.length, 1, 'overflow value should fall back to default (60s), so no periodic line within 30ms');
  });

  it('falls back to the default period for a sub-second value', async () => {
    const lines: string[] = [];
    const stop = startDiagnostics('watch', () => ({ x: 1 }), '0.0001', l => lines.push(l));
    await settle(30);
    stop();
    assert.equal(lines.length, 1, 'sub-second value should fall back to default (60s), so no periodic line within 30ms');
  });

  it('accepts exactly the 1s..2147483.647s range', () => {
    assert.equal(isValidDiagnosticsSeconds(0.999), false);
    assert.equal(isValidDiagnosticsSeconds(1), true);
    assert.equal(isValidDiagnosticsSeconds(2147483.647), true);
    assert.equal(isValidDiagnosticsSeconds(2147483.648), false);
  });
});

describe('logEvent', () => {
  it('writes one JSON line with the schema marker, event, level, fields and an ISO timestamp', () => {
    const lines: string[] = [];
    logEvent('rebuttal_delivery', 'info', { session: 's', delivery: 'tmux' }, undefined, l => lines.push(l));
    assert.strictEqual(lines.length, 1);
    const parsed = JSON.parse(lines[0]!);
    assert.deepStrictEqual(Object.keys(parsed).sort(), ['delivery', 'event', 'level', 'rationguard_event', 'session', 'timestamp']);
    assert.strictEqual(parsed.rationguard_event, 1);
    assert.strictEqual(parsed.event, 'rebuttal_delivery');
    assert.strictEqual(parsed.level, 'info');
    assert.ok(!Number.isNaN(Date.parse(parsed.timestamp)));
  });

  it('carries the call site level unchanged', () => {
    const lines: string[] = [];
    logEvent('store_read_failed', 'warn', { filePath: '/x', reason: 'EACCES' }, undefined, l => lines.push(l));
    const parsed = JSON.parse(lines[0]!);
    assert.strictEqual(parsed.level, 'warn');
    assert.strictEqual(parsed.event, 'store_read_failed');
  });

  it('prints the human line instead when stderr is a TTY', () => {
    const lines: string[] = [];
    const desc = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');
    Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true });
    try {
      logEvent('x', 'warn', {}, 'human line', l => lines.push(l));
    } finally {
      if (desc) Object.defineProperty(process.stderr, 'isTTY', desc);
      else delete (process.stderr as { isTTY?: boolean }).isTTY;
    }
    assert.deepStrictEqual(lines, ['human line']);
  });
});
