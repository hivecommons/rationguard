import { before, after, beforeEach } from 'node:test';
import { spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Shared setup for the CLI end-to-end suites (cli.test.ts, cli_watch.test.ts,
// cli_attach.test.ts). Importing this module registers the sandbox hooks below
// on the importing file's root, so every suite file gets its own sandboxed
// HOME and project dir. It is named *.test.ts so it stays out of the shipped
// tarball, the coverage gate and the mutation run; it defines no tests itself.

// End-to-end tests: run the compiled CLI as a subprocess with HOME and cwd
// sandboxed so sightings/custom-excuse stores never touch real state.
export const CLI = fileURLToPath(new URL('./cli.js', import.meta.url));

// Stryker rewrites every expression in the sandboxed source as a mutant
// switch (`stryMutAct_9fa48("12") ? ... : (stryCov_9fa48("12"), 'x')`), so
// tests that regex the source text for flag names cannot see it any more.
// They lint the source rather than exercise behaviour, so skipping them under
// instrumentation loses nothing — without the skip, the dry run fails and the
// mutation report is never produced.
export function sourceIsInstrumented(text: string): boolean {
  return /\bstry(?:MutAct|Cov)_[0-9a-f]+\(/.test(text);
}
export const SKIP_UNDER_MUTATION = 'source-introspection test; skipped under Stryker instrumentation';

export let sandbox: string;
export let homeDir: string;
export let projectDir: string;

before(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'rationguard-cli-'));
  homeDir = path.join(sandbox, 'home');
  projectDir = path.join(sandbox, 'project');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
});

after(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(path.join(homeDir, '.rationguard'), { recursive: true, force: true });
  fs.rmSync(path.join(projectDir, '.rationguard'), { recursive: true, force: true });
});

export interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  // The CLI child's pid. The attach reap tests derive their fake pgrep pids
  // from it so they can never collide with the one process the reap must
  // refuse to kill — the attach process itself (see "reaps a stale watcher
  // from the bin alone").
  pid: number;
}

// pluk's attach() polls for up to 3s for an open pane pipe and the watcher's
// stats snapshot. Stubbed tools provide neither on their own, and the mutation
// nightly pays that wait once per mutant. The tmux stubs report the pipe; this
// publishes the snapshot, dated ahead so it is newer than any wiring time.
export function publishWatchSnapshot(args: string[]): void {
  const runDir = args.find((a) => a.startsWith('--run-dir='))?.slice('--run-dir='.length);
  if (args[0] !== 'attach' || !runDir) return;
  const statsDir = path.join(runDir, 'stats');
  fs.mkdirSync(statsDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(statsDir, `watch-${args[1]}.json`), '{"updated_at":"2100-01-01T00:00:00Z"}');
}

export function run(args: string[], input?: string, envOverrides?: Record<string, string>): RunResult {
  if (envOverrides?.['STUB_LOG']) publishWatchSnapshot(args);
  const res = spawnSync(process.execPath, [CLI, ...args], {
    input,
    cwd: projectDir,
    env: { ...process.env, HOME: homeDir, ...envOverrides },
    encoding: 'utf-8',
    timeout: 15_000,
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', pid: res.pid };
}

export function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}

// One project-local and one user (HOME) custom excuse, for provenance-tag tests.
export function writeProvenanceFixtures(): void {
  const entry = (pattern: string) => JSON.stringify([
    { pattern, rebuttal: 'r', category: 'deferral', keywords: [pattern] },
  ]) + '\n';
  fs.mkdirSync(path.join(projectDir, '.rationguard'), { recursive: true });
  fs.writeFileSync(path.join(projectDir, '.rationguard', 'custom-excuses.json'), entry('zorble projtag'));
  fs.mkdirSync(path.join(homeDir, '.rationguard'), { recursive: true });
  fs.writeFileSync(path.join(homeDir, '.rationguard', 'custom-excuses.json'), entry('zorble usertag'));
}

// --- Long-path tests: populated sessions, stdin timeout, live watch ---

export interface RawPlukEvent {
  v: number;
  ts: string;
  seq: number;
  pid: number;
  session: string;
  pane: string;
  source: string;
  type: string;
  data: Record<string, string>;
}

export function plukEvent(session: string, type: string, data: Record<string, string>): RawPlukEvent {
  return {
    v: 1,
    ts: new Date().toISOString(),
    seq: 0,
    pid: process.pid,
    session,
    pane: '0',
    source: 'test',
    type,
    data,
  };
}

export function jsonlLines(events: RawPlukEvent[]): string {
  return events.map(e => JSON.stringify(e)).join('\n') + '\n';
}

export function makeRunDir(name: string, session: string, events: RawPlukEvent[]): { runDir: string; logFile: string } {
  const runDir = path.join(sandbox, name);
  const logsDir = path.join(runDir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const logFile = path.join(logsDir, `${session}.jsonl`);
  fs.writeFileSync(logFile, events.length > 0 ? jsonlLines(events) : '');
  return { runDir, logFile };
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function waitForExit(child: ChildProcess): Promise<number | null> {
  return new Promise(resolve => child.on('close', code => resolve(code)));
}


// The remaining cli.ts paths cannot be reached through a plain subprocess
// invocation: a piped child never has a TTY stdin, and the watch-mode error
// forwarder only fires when a constructed Watcher emits after start(). The
// eval-wrapper tests run the CLI through an --input-type=module eval wrapper
// that prepares process state (and, for watch, patches the shared Watcher
// module instance) before dynamically importing the compiled cli.js.
export function runEval(script: string, envOverrides?: Record<string, string>): RunResult {
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: projectDir,
    env: { ...process.env, HOME: homeDir, ...envOverrides },
    encoding: 'utf-8',
    timeout: 15_000,
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', pid: res.pid };
}
