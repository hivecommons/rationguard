import { describe, it } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  sandbox,
  projectDir,
  type RunResult,
  publishWatchSnapshot,
  run,
  stripAnsi,
  runEval,
} from './cli_support.test.js';

// CLI end-to-end tests for attach against a stubbed pluk toolchain.
// Shared sandbox and spawn helpers live in cli_support.test.ts.
describe('attach (stubbed pluk toolchain)', () => {
  it('creates the tmux session, attaches pipe-pane, and starts the watcher child', () => {
    const session = 'attach-sess';
    const attachDir = path.join(sandbox, 'attach-stubs');
    const binDir = path.join(attachDir, 'bin');
    const runDir = path.join(attachDir, 'run');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    const stubLog = path.join(attachDir, 'stub.log');

    // Stub every external binary attach() shells out to. tmux logs its argv
    // and reports "no such session" for has-session so attach takes the
    // create-session path; pgrep finds no existing watchers; pluk exists on
    // PATH so pipe-pane wiring is attempted; rationguard records its argv and
    // exits so the spawned watcher child terminates immediately.
    const stubs: Record<string, string> = {
      tmux: '#!/bin/sh\necho "tmux $*" >> "$STUB_LOG"\ncase "$1" in has-session) exit 1;; list-panes) echo 1;; esac\nexit 0\n',
      pluk: '#!/bin/sh\nexit 0\n',
      pgrep: '#!/bin/sh\nexit 1\n',
      rationguard: '#!/bin/sh\necho "rationguard $*" >> "$STUB_LOG"\nexit 0\n',
    };
    for (const [name, body] of Object.entries(stubs)) {
      const p = path.join(binDir, name);
      fs.writeFileSync(p, body);
      fs.chmodSync(p, 0o755);
    }

    const res = run(
      [
        'attach', session,
        '--no-open', '--dangerous',
        '--cli=claude', '--rebuttal=send',
        `--dir=${projectDir}`, `--run-dir=${runDir}`,
      ],
      undefined,
      // attach defaults the watcher to this executable (#284); point pluk at the
      // stub so the real `watch` loop never starts and the child exits at once.
      { PATH: `${binDir}:${process.env['PATH'] ?? ''}`, STUB_LOG: stubLog, PLUK_RATIONGUARD_BIN: 'rationguard' },
    );

    assert.strictEqual(res.status, 0, `stderr: ${res.stderr}`);
    // pluk >= 0.11.0 writes attach progress and status lines to stderr.
    const out = stripAnsi(res.stderr);
    assert.match(out, /Creating tmux session: attach-sess/);
    assert.match(out, /Starting claude: 'claude' '--dangerously-skip-permissions'/);
    assert.match(out, /Attaching pluk pipe-pane: claude/);
    assert.match(out, /Starting rationguard watcher in this terminal/);
    // A miss here means every stubbed attach is sitting out pluk's 3s wait again.
    assert.doesNotMatch(out, /was not confirmed/);

    const log = fs.readFileSync(stubLog, 'utf-8');
    assert.match(log, new RegExp(`tmux new-session -d -s ${session} -c ${projectDir}`));
    // pluk >= 0.10.0 targets the exact session (`=name:`) and ends option parsing with `--`.
    assert.match(log, new RegExp(`tmux send-keys -t =${session}: -- 'claude' '--dangerously-skip-permissions' Enter`));
    assert.match(log, new RegExp(`tmux pipe-pane -t =${session}: .*pluk'? watch '${session}' --cli='claude' --include-raw`));
    assert.match(log, new RegExp(`rationguard watch ${session} --run-dir=${runDir} --cli=claude --rebuttal=send`));
  });

  it('defaults to --cli=claude and --rebuttal=log when neither flag is given', () => {
    const session = 'attach-defaults';
    const attachDir = path.join(sandbox, 'attach-default-stubs');
    const binDir = path.join(attachDir, 'bin');
    const runDir = path.join(attachDir, 'run');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    const stubLog = path.join(attachDir, 'stub.log');

    const stubs: Record<string, string> = {
      tmux: '#!/bin/sh\necho "tmux $*" >> "$STUB_LOG"\ncase "$1" in has-session) exit 1;; list-panes) echo 1;; esac\nexit 0\n',
      pluk: '#!/bin/sh\nexit 0\n',
      pgrep: '#!/bin/sh\nexit 1\n',
      rationguard: '#!/bin/sh\necho "rationguard $*" >> "$STUB_LOG"\nexit 0\n',
    };
    for (const [name, body] of Object.entries(stubs)) {
      const p = path.join(binDir, name);
      fs.writeFileSync(p, body);
      fs.chmodSync(p, 0o755);
    }

    const res = run(
      ['attach', session, '--no-open', `--dir=${projectDir}`, `--run-dir=${runDir}`],
      undefined,
      { PATH: `${binDir}:${process.env['PATH'] ?? ''}`, STUB_LOG: stubLog, PLUK_RATIONGUARD_BIN: 'rationguard' },
    );

    assert.strictEqual(res.status, 0, `stderr: ${res.stderr}`);
    const out = stripAnsi(res.stderr);
    assert.match(out, /Creating tmux session: attach-defaults/);
    assert.match(out, /Starting claude: 'claude'/);

    const log = fs.readFileSync(stubLog, 'utf-8');
    assert.match(log, new RegExp(`tmux pipe-pane -t =${session}: .*pluk'? watch '${session}' --cli='claude'`));
    assert.match(log, new RegExp(`rationguard watch ${session} --run-dir=${runDir} --cli=claude --rebuttal=log`));
    // Without --dangerous/--verbose/--no-raw the defaults must hold: no
    // skip-permissions flag, no watcher trace, raw output still piped.
    assert.doesNotMatch(log, /--dangerously-skip-permissions/);
    assert.doesNotMatch(log, /--verbose/);
    assert.match(log, /--include-raw/);
    // Without --verbose pluk must not emit its [pluk] trace lines on stderr,
    // even though its ordinary progress lines do land there.
    assert.match(out, /Starting rationguard watcher in this terminal/);
    assert.doesNotMatch(out, /\[pluk\]/);
  });

  it('forwards --cli, --no-raw and --verbose to pluk and the watcher child', () => {
    const session = 'attach-flags';
    const attachDir = path.join(sandbox, 'attach-flag-stubs');
    const binDir = path.join(attachDir, 'bin');
    const runDir = path.join(attachDir, 'run');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    const stubLog = path.join(attachDir, 'stub.log');

    const stubs: Record<string, string> = {
      tmux: '#!/bin/sh\necho "tmux $*" >> "$STUB_LOG"\ncase "$1" in has-session) exit 1;; list-panes) echo 1;; esac\nexit 0\n',
      pluk: '#!/bin/sh\nexit 0\n',
      pgrep: '#!/bin/sh\nexit 1\n',
      rationguard: '#!/bin/sh\necho "rationguard $*" >> "$STUB_LOG"\nexit 0\n',
    };
    for (const [name, body] of Object.entries(stubs)) {
      const p = path.join(binDir, name);
      fs.writeFileSync(p, body);
      fs.chmodSync(p, 0o755);
    }

    const res = run(
      ['attach', session, '--no-open', '--no-raw', '--verbose', '--cli=codex', `--dir=${projectDir}`, `--run-dir=${runDir}`],
      undefined,
      { PATH: `${binDir}:${process.env['PATH'] ?? ''}`, STUB_LOG: stubLog, PLUK_RATIONGUARD_BIN: 'rationguard' },
    );

    assert.strictEqual(res.status, 0, `stderr: ${res.stderr}`);
    const out = stripAnsi(res.stderr);
    assert.match(out, /Starting codex: 'codex'/);
    assert.match(out, /\[pluk\] session=attach-flags cli=codex/);

    const log = fs.readFileSync(stubLog, 'utf-8');
    assert.match(log, new RegExp(`tmux pipe-pane -t =${session}: .*pluk'? watch '${session}' --cli='codex'`));
    assert.doesNotMatch(log, /--include-raw/);
    // codex's dangerous flag is --full-auto; it must not appear without --dangerous.
    assert.doesNotMatch(log, /--full-auto/);
    assert.match(log, new RegExp(`rationguard watch ${session} --run-dir=${runDir} --cli=codex --rebuttal=log --verbose`));
  });

  // #563, reworked for #584: pluk 0.14's AttachOptions.rationguardArgs
  // forwards the watcher flags after `watch <session>` and pluk's own fixed
  // arguments, instead of splicing them into --rationguard-bin ahead of
  // `watch` where they hid the watcher from pluk's stale-watcher reap.
  it('forwards --diagnostics and --log-format to the spawned watcher', () => {
    const session = 'attach-watcher-flags';
    const attachDir = path.join(sandbox, 'attach-watcher-flag-stubs');
    const binDir = path.join(attachDir, 'bin');
    const runDir = path.join(attachDir, 'run');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    const stubLog = path.join(attachDir, 'stub.log');

    const stubs: Record<string, string> = {
      tmux: '#!/bin/sh\necho "tmux $*" >> "$STUB_LOG"\ncase "$1" in has-session) exit 1;; list-panes) echo 1;; esac\nexit 0\n',
      pluk: '#!/bin/sh\nexit 0\n',
      pgrep: '#!/bin/sh\nexit 1\n',
      rationguard: '#!/bin/sh\necho "rationguard $*" >> "$STUB_LOG"\nexit 0\n',
    };
    for (const [name, body] of Object.entries(stubs)) {
      const p = path.join(binDir, name);
      fs.writeFileSync(p, body);
      fs.chmodSync(p, 0o755);
    }

    const res = run(
      ['attach', session, '--no-open', '--cli=claude', '--diagnostics=30', '--log-format=json', `--dir=${projectDir}`, `--run-dir=${runDir}`],
      undefined,
      { PATH: `${binDir}:${process.env['PATH'] ?? ''}`, STUB_LOG: stubLog, PLUK_RATIONGUARD_BIN: 'rationguard' },
    );

    assert.strictEqual(res.status, 0, `stderr: ${res.stderr}`);
    // The flags must land after the session name and pluk's own arguments —
    // the position AttachOptions.rationguardArgs appends them in — and must
    // not be dropped, reordered or spliced back into the bin ahead of `watch`.
    assert.match(
      fs.readFileSync(stubLog, 'utf-8'),
      new RegExp(`rationguard watch ${session} --run-dir=${runDir} --cli=claude --rebuttal=log --diagnostics=30 --log-format=json`),
    );
    assert.doesNotMatch(
      fs.readFileSync(stubLog, 'utf-8'),
      /rationguard --diagnostics=30 --log-format=json watch /,
    );
  });

  it('keeps a bare --diagnostics bare for the spawned watcher (60s default)', () => {
    const session = 'attach-watcher-bare';
    const attachDir = path.join(sandbox, 'attach-watcher-bare-stubs');
    const binDir = path.join(attachDir, 'bin');
    const runDir = path.join(attachDir, 'run');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    const stubLog = path.join(attachDir, 'stub.log');

    const stubs: Record<string, string> = {
      tmux: '#!/bin/sh\necho "tmux $*" >> "$STUB_LOG"\ncase "$1" in has-session) exit 1;; list-panes) echo 1;; esac\nexit 0\n',
      pluk: '#!/bin/sh\nexit 0\n',
      pgrep: '#!/bin/sh\nexit 1\n',
      rationguard: '#!/bin/sh\necho "rationguard $*" >> "$STUB_LOG"\nexit 0\n',
    };
    for (const [name, body] of Object.entries(stubs)) {
      const p = path.join(binDir, name);
      fs.writeFileSync(p, body);
      fs.chmodSync(p, 0o755);
    }

    const res = run(
      ['attach', session, '--no-open', '--cli=claude', '--diagnostics', `--dir=${projectDir}`, `--run-dir=${runDir}`],
      undefined,
      { PATH: `${binDir}:${process.env['PATH'] ?? ''}`, STUB_LOG: stubLog, PLUK_RATIONGUARD_BIN: 'rationguard' },
    );

    assert.strictEqual(res.status, 0, `stderr: ${res.stderr}`);
    const log = fs.readFileSync(stubLog, 'utf-8');
    assert.match(log, new RegExp(`rationguard watch ${session} --run-dir=${runDir} --cli=claude --rebuttal=log --diagnostics$`, 'm'));
    assert.doesNotMatch(log, /--diagnostics=true/);
    // No --log-format given: the watcher keeps its text default.
    assert.doesNotMatch(log, /--log-format/);
  });

  // #584: pluk 0.14's own reap matches the bin's words immediately followed
  // by `watch <session>`, so a watcher an earlier, pre-rationguardArgs attach
  // left running with #563 flags spliced into the bin is invisible to it.
  // attach must still reap that spliced form, from the bin alone, before pluk
  // spawns the replacement.
  it('reaps a pre-rationguardArgs spliced-flag watcher, not just the new form', () => {
    const session = 'attach-reap';
    const attachDir = path.join(sandbox, 'attach-reap-stubs');
    const binDir = path.join(attachDir, 'bin');
    const runDir = path.join(attachDir, 'run');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    const stubLog = path.join(attachDir, 'stub.log');

    // pgrep reports a stale watcher, a pid that dies before the kill lands,
    // and the attach process itself ($PPID): the reap must kill the first,
    // swallow the second's failure, and never kill itself. The first two are
    // derived from the CLI child's real pid ($PPID of every stub — they are
    // all its children), not hardcoded: a hardcoded stale pid once collided
    // with the CLI process's own pid on CI (build-and-test (24) at 67a494a),
    // and the reap's self-exclusion — correctly — refused to kill the
    // "stale watcher", so the `kill <stale>` assertion flaked.
    const stubs: Record<string, string> = {
      tmux: '#!/bin/sh\necho "tmux $*" >> "$STUB_LOG"\ncase "$1" in has-session) exit 1;; list-panes) echo 1;; esac\nexit 0\n',
      pluk: '#!/bin/sh\nexit 0\n',
      pgrep: '#!/bin/sh\necho "pgrep $*" >> "$STUB_LOG"\necho $(($PPID + 1000))\necho $(($PPID + 2000))\necho "$PPID"\nexit 0\n',
      kill: '#!/bin/sh\necho "kill $*" >> "$STUB_LOG"\nif [ "$1" -eq "$(($PPID + 2000))" ]; then exit 1; fi\nexit 0\n',
      rationguard: '#!/bin/sh\necho "rationguard $*" >> "$STUB_LOG"\nexit 0\n',
    };
    for (const [name, body] of Object.entries(stubs)) {
      const p = path.join(binDir, name);
      fs.writeFileSync(p, body);
      fs.chmodSync(p, 0o755);
    }

    const res = run(
      ['attach', session, '--no-open', '--cli=claude', '--diagnostics=30', '--log-format=json', `--dir=${projectDir}`, `--run-dir=${runDir}`],
      undefined,
      { PATH: `${binDir}:${process.env['PATH'] ?? ''}`, STUB_LOG: stubLog, PLUK_RATIONGUARD_BIN: 'rationguard' },
    );

    assert.strictEqual(res.status, 0, `stderr: ${res.stderr}`);
    const log = fs.readFileSync(stubLog, 'utf-8');
    // The same pids the pgrep stub derives from the CLI child's pid — the
    // arithmetic the stubs run, mirrored here for the assertions below.
    const stalePid = res.pid + 1000;
    const vanishingPid = res.pid + 2000;
    // The reap pattern is built from the bin words alone and requires at
    // least one of #563's two spliced flags (--diagnostics/--log-format,
    // bare or with a value) between them and `watch` — the pre-0.17 form
    // pluk's own pattern cannot see — without depending on this attach's
    // flag values (pluk's own pattern covers the flagless new form).
    assert.ok(
      log.includes(` -f rationguard( --(diagnostics|log-format)(=[^ ]+)?)+ watch ${session}( |$)`),
      `expected the spliced-flag reap pattern among the pgrep calls:\n${log}`,
    );
    // The stale watcher is killed; the vanished pid's failed kill is
    // swallowed; the attach process itself is never a kill target.
    for (const line of log.split('\n')) {
      if (line.startsWith('kill ')) {
        assert.ok(line === `kill ${stalePid}` || line === `kill ${vanishingPid}`, `unexpected kill target: ${line}`);
      }
    }
    assert.ok(log.includes(`kill ${stalePid}`), `the stale watcher was not killed:\n${log}`);
    // Flag forwarding itself is unchanged: the spawned watcher still gets them.
    assert.match(log, new RegExp(`rationguard watch ${session} --run-dir=${runDir} --cli=claude --rebuttal=log --diagnostics=30 --log-format=json`));
  });

  // A multi-word --rationguard-bin (or PLUK_RATIONGUARD_BIN) must be split
  // into shell words the same way pluk splits it when spawning, and a
  // PATH-spawned `rationguard watch` an earlier attach left with #563 flags
  // spliced before `watch` is reaped by the bare-name pattern.
  it('reaps spliced-flag watchers of a multi-word bin and of a PATH-spawned watcher', () => {
    const session = 'attach-reap-multi';
    const attachDir = path.join(sandbox, 'attach-reap-multi-stubs');
    const binDir = path.join(attachDir, 'bin');
    const runDir = path.join(attachDir, 'run');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    const stubLog = path.join(attachDir, 'stub.log');

    const stubs: Record<string, string> = {
      tmux: '#!/bin/sh\necho "tmux $*" >> "$STUB_LOG"\ncase "$1" in has-session) exit 1;; list-panes) echo 1;; esac\nexit 0\n',
      pluk: '#!/bin/sh\nexit 0\n',
      pgrep: '#!/bin/sh\necho "pgrep $*" >> "$STUB_LOG"\nexit 1\n',
      rationguard: '#!/bin/sh\necho "rationguard $*" >> "$STUB_LOG"\nexit 0\n',
    };
    for (const [name, body] of Object.entries(stubs)) {
      const p = path.join(binDir, name);
      fs.writeFileSync(p, body);
      fs.chmodSync(p, 0o755);
    }

    const res = run(
      ['attach', session, '--no-open', '--cli=claude', '--diagnostics=30', `--dir=${projectDir}`, `--run-dir=${runDir}`],
      undefined,
      { PATH: `${binDir}:${process.env['PATH'] ?? ''}`, STUB_LOG: stubLog, PLUK_RATIONGUARD_BIN: 'rationguard wrapped' },
    );

    assert.strictEqual(res.status, 0, `stderr: ${res.stderr}`);
    const log = fs.readFileSync(stubLog, 'utf-8');
    // Both patterns come from the un-flagged bin: the wrapper's own words…
    assert.ok(
      log.includes(` -f rationguard wrapped( --(diagnostics|log-format)(=[^ ]+)?)+ watch ${session}( |$)`),
      `expected the multi-word bin reap pattern among the pgrep calls:\n${log}`,
    );
    // …and the bare PATH-spawned form, both requiring one of #563's two
    // spliced flags before `watch`.
    assert.ok(
      log.includes(` -f rationguard( --(diagnostics|log-format)(=[^ ]+)?)+ watch ${session}( |$)`),
      `expected the bare-name reap pattern among the pgrep calls:\n${log}`,
    );
    // pgrep found nothing: no kill happens, and the watcher still spawns.
    assert.doesNotMatch(log, /^kill /m);
    assert.match(log, new RegExp(`rationguard wrapped watch ${session} --run-dir=${runDir} --cli=claude --rebuttal=log --diagnostics=30`));
  });

  // #584: a same-named watcher in another run dir must survive a
  // control-socket re-attach. pluk's own reap is scoped to the run dir for
  // control-socket sessions (pluk #751, pinned in pluk's
  // test/attach-security.test.js), so the only way rationguard can break
  // that is by issuing a pattern of its own that matches the NEW watcher
  // form (`<bin> watch <session> …`, flags after the session name). The
  // transitional spliced-flag reap must require at least one of #563's two
  // spliced flags between the bin and `watch`, so it matches only the
  // pre-0.17 spliced form, not a watcher pluk spawned — the one residual
  // being a hand-set bin that itself carries one of the two ahead of
  // `watch`, which pluk spawns verbatim.
  it('issues no reap pattern that can match a new-form watcher of a same-named session in another run dir', () => {
    const session = 'attach-reap-scoped';
    const attachDir = path.join(sandbox, 'attach-reap-scoped-stubs');
    const binDir = path.join(attachDir, 'bin');
    const runDir = path.join(attachDir, 'run');
    const otherRunDir = path.join(attachDir, 'other-run');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    fs.mkdirSync(otherRunDir, { recursive: true });
    const stubLog = path.join(attachDir, 'stub.log');

    const stubs: Record<string, string> = {
      tmux: '#!/bin/sh\necho "tmux $*" >> "$STUB_LOG"\ncase "$1" in has-session) exit 1;; list-panes) echo 1;; esac\nexit 0\n',
      pluk: '#!/bin/sh\nexit 0\n',
      pgrep: '#!/bin/sh\necho "pgrep $*" >> "$STUB_LOG"\nexit 1\n',
      rationguard: '#!/bin/sh\necho "rationguard $*" >> "$STUB_LOG"\nexit 0\n',
    };
    for (const [name, body] of Object.entries(stubs)) {
      const p = path.join(binDir, name);
      fs.writeFileSync(p, body);
      fs.chmodSync(p, 0o755);
    }

    const res = run(
      ['attach', session, '--no-open', '--cli=claude', '--diagnostics=30', `--dir=${projectDir}`, `--run-dir=${runDir}`],
      undefined,
      { PATH: `${binDir}:${process.env['PATH'] ?? ''}`, STUB_LOG: stubLog, PLUK_RATIONGUARD_BIN: 'rationguard' },
    );

    assert.strictEqual(res.status, 0, `stderr: ${res.stderr}`);
    const log = fs.readFileSync(stubLog, 'utf-8');
    // Every pattern rationguard itself issued (the two spliced-flag patterns,
    // ahead of pluk's own pgrep calls in the log).
    const transitional = log
      .split('\n')
      .filter(line => line.startsWith('pgrep ') && line.includes('( --(diagnostics|log-format)(=[^ ]+)?)+'))
      .map(line => line.slice(line.indexOf(' -f ') + 4));
    assert.ok(transitional.length > 0, `expected the transitional spliced-flag patterns among the pgrep calls:\n${log}`);
    // The old zero-or-more gap (the pre-#584 broad reap) matched the flagless
    // new form too; it must never come back.
    assert.ok(!log.includes('( --[^ ]+)*'), `a zero-or-more flag-gap pattern matches the new watcher form:\n${log}`);
    // A watcher pluk 0.14 spawned for a same-named session in another run
    // dir, flags after the session name: no transitional pattern may match it.
    const otherRunDirWatcher = `rationguard watch ${session} --run-dir=${otherRunDir} --cli=claude --rebuttal=send --diagnostics=30`;
    for (const pattern of transitional) {
      assert.ok(
        !new RegExp(pattern).test(otherRunDirWatcher),
        `reap pattern ${pattern} matches a new-form watcher in another run dir:\n${log}`,
      );
    }
    // …while the pre-0.17 spliced form it exists for is still matched.
    const splicedWatcher = `rationguard --diagnostics=30 watch ${session} --run-dir=${otherRunDir} --cli=claude --rebuttal=send`;
    assert.ok(
      transitional.some(pattern => new RegExp(pattern).test(splicedWatcher)),
      `no reap pattern matches the pre-0.17 spliced-flag watcher form:\n${log}`,
    );
  });

  // #563 rework: the reap kills the session's running watcher, so a re-attach
  // that fails pluk's own validations must fail BEFORE the kill — otherwise a
  // typo'd --dir or an unresolvable --rationguard-bin leaves the session
  // unmonitored and --rebuttal=send delivery stopped, where pre-PR the failed
  // re-attach left the old watcher running. pgrep here reports a stale watcher
  // (4242): neither failure path may reach it.
  // An empty --dir (an unset shell variable) is its own case: path.resolve('')
  // is the cwd, so without the guard it would pass the directory check.
  for (const [name, expected] of [
    ['does not exist', /Error: --dir is not a directory: /],
    ['is empty', /Error: --dir requires a non-empty path/],
  ] as const) it(`does not reap the running watcher when --dir ${name}`, () => {
    const session = 'attach-reap-dir-typo';
    const attachDir = path.join(sandbox, `attach-reap-dir-${name.replaceAll(' ', '-')}-stubs`);
    const dir = name === 'is empty' ? '' : path.join(attachDir, 'no-such-dir');
    const binDir = path.join(attachDir, 'bin');
    const runDir = path.join(attachDir, 'run');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    const stubLog = path.join(attachDir, 'stub.log');
    // Created empty up front: these attach runs must fail before any stub is
    // reached, so nothing would ever create the log the assertions read.
    fs.writeFileSync(stubLog, '');

    const stubs: Record<string, string> = {
      tmux: '#!/bin/sh\necho "tmux $*" >> "$STUB_LOG"\ncase "$1" in has-session) exit 1;; list-panes) echo 1;; esac\nexit 0\n',
      pluk: '#!/bin/sh\nexit 0\n',
      pgrep: '#!/bin/sh\necho "pgrep $*" >> "$STUB_LOG"\necho 4242\nexit 0\n',
      kill: '#!/bin/sh\necho "kill $*" >> "$STUB_LOG"\nexit 0\n',
      rationguard: '#!/bin/sh\necho "rationguard $*" >> "$STUB_LOG"\nexit 0\n',
    };
    for (const [name, body] of Object.entries(stubs)) {
      const p = path.join(binDir, name);
      fs.writeFileSync(p, body);
      fs.chmodSync(p, 0o755);
    }

    const res = run(
      ['attach', session, '--no-open', '--cli=claude', `--dir=${dir}`, `--run-dir=${runDir}`],
      undefined,
      { PATH: `${binDir}:${process.env['PATH'] ?? ''}`, STUB_LOG: stubLog, PLUK_RATIONGUARD_BIN: 'rationguard' },
    );

    // Rejected just before the reap.
    assert.strictEqual(res.status, 1, `stderr: ${res.stderr}`);
    assert.match(stripAnsi(res.stderr), expected);
    // The stale watcher survives: no pgrep pattern was built, nothing killed,
    // and pluk's setup (tmux) was never reached.
    const log = fs.readFileSync(stubLog, 'utf-8');
    assert.doesNotMatch(log, /^pgrep /m);
    assert.doesNotMatch(log, /^kill /m);
    assert.doesNotMatch(log, /^tmux /m);
  });

  it('does not reap the running watcher when --rationguard-bin does not resolve', () => {
    const session = 'attach-reap-bin-typo';
    const attachDir = path.join(sandbox, 'attach-reap-bin-typo-stubs');
    const binDir = path.join(attachDir, 'bin');
    const runDir = path.join(attachDir, 'run');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    const stubLog = path.join(attachDir, 'stub.log');
    // Created empty up front: these attach runs must fail before any stub is
    // reached, so nothing would ever create the log the assertions read.
    fs.writeFileSync(stubLog, '');

    const stubs: Record<string, string> = {
      tmux: '#!/bin/sh\necho "tmux $*" >> "$STUB_LOG"\ncase "$1" in has-session) exit 1;; list-panes) echo 1;; esac\nexit 0\n',
      pluk: '#!/bin/sh\nexit 0\n',
      pgrep: '#!/bin/sh\necho "pgrep $*" >> "$STUB_LOG"\necho 4242\nexit 0\n',
      kill: '#!/bin/sh\necho "kill $*" >> "$STUB_LOG"\nexit 0\n',
      rationguard: '#!/bin/sh\necho "rationguard $*" >> "$STUB_LOG"\nexit 0\n',
    };
    for (const [name, body] of Object.entries(stubs)) {
      const p = path.join(binDir, name);
      fs.writeFileSync(p, body);
      fs.chmodSync(p, 0o755);
    }

    const res = run(
      ['attach', session, '--no-open', '--cli=claude', `--dir=${projectDir}`, `--run-dir=${runDir}`, '--rationguard-bin=no-such-rationguard-binary'],
      undefined,
      { PATH: `${binDir}:${process.env['PATH'] ?? ''}`, STUB_LOG: stubLog },
    );

    // pluk's own resolution error, raised before the kill instead of after.
    assert.strictEqual(res.status, 1, `stderr: ${res.stderr}`);
    assert.match(stripAnsi(res.stderr), /command not found or not executable: no-such-rationguard-binary/);
    const log = fs.readFileSync(stubLog, 'utf-8');
    assert.doesNotMatch(log, /^pgrep /m);
    assert.doesNotMatch(log, /^kill /m);
    assert.doesNotMatch(log, /^tmux /m);
  });

  // Names on a control socket are only unique within a run dir, so attach must
  // replace this run dir's watcher and leave a namesake elsewhere alone (#584).
  it('re-attaching a control-socket session spares a same-named watcher in another run dir', async () => {
    const session = 'attach-ctl';
    const dir = path.join(sandbox, 'ctl');
    const binDir = path.join(dir, 'bin');
    // Short names: a unix socket path is limited to about 104 bytes on macOS.
    const runDir = path.join(dir, 'a');
    const otherRunDir = path.join(dir, 'b');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(runDir, 'sessions'), { recursive: true });
    const stubLog = path.join(dir, 'stub.log');
    fs.writeFileSync(stubLog, '');

    // The process list the pgrep stub matches the pattern it is given against,
    // as an ERE like the real one. The pids are above any real pid_max.
    const watcherLine = (pid: number, rd: string) =>
      `${pid} rationguard watch ${session} --run-dir=${rd} --cli=claude --rebuttal=log --diagnostics=30\n`;
    const stalePid = 9000001;
    const otherPid = 9000002;
    const processList = path.join(dir, 'processes');
    fs.writeFileSync(processList, watcherLine(stalePid, runDir) + watcherLine(otherPid, otherRunDir));
    const stubs: Record<string, string> = {
      pluk: '#!/bin/sh\nexit 0\n',
      pgrep: '#!/bin/sh\nfor pattern; do :; done\nwhile read -r pid cmd; do\n  if printf "%s\\n" "$cmd" | grep -Eq -e "$pattern"; then echo "$pid"; fi\ndone < "$PROCESS_LIST"\n',
      kill: '#!/bin/sh\necho "kill $*" >> "$STUB_LOG"\nexit 0\n',
      rationguard: '#!/bin/sh\necho "rationguard $*" >> "$STUB_LOG"\nexit 0\n',
    };
    for (const [name, body] of Object.entries(stubs)) {
      fs.writeFileSync(path.join(binDir, name), body, { mode: 0o755 });
    }

    // A separate process, because run() blocks this one while attach calls it.
    const host = spawn(process.execPath, ['--input-type=module', '-e', `
      import net from 'node:net';
      net.createServer(socket => socket.once('data', () => socket.end(JSON.stringify({ ok: true, piped: true, backend: 'fake' }))))
        .listen(${JSON.stringify(path.join(runDir, 'sessions', `${session}.sock`))}, () => console.log('listening'));
    `], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await new Promise<void>((resolve, reject) => {
        host.stdout.once('data', () => resolve());
        host.once('exit', code => reject(new Error(`fake session host exited with ${code}`)));
      });
      const res = run(
        ['attach', session, '--no-open', `--run-dir=${runDir}`],
        undefined,
        { PATH: `${binDir}:${process.env['PATH'] ?? ''}`, STUB_LOG: stubLog, PROCESS_LIST: processList, PLUK_RATIONGUARD_BIN: 'rationguard' },
      );
      assert.strictEqual(res.status, 0, `stderr: ${res.stderr}`);
      assert.match(stripAnsi(res.stderr), /Attaching to existing fake session: attach-ctl/);
      const kills = fs.readFileSync(stubLog, 'utf-8').split('\n').filter(line => line.startsWith('kill '));
      assert.deepStrictEqual(kills, [`kill ${stalePid}`], 'only the watcher in this run dir may be replaced');
    } finally {
      host.kill('SIGKILL');
    }
  });

  describe('rationguard command (#284)', () => {
    function setup(name: string) {
      const dir = path.join(sandbox, name);
      const binDir = path.join(dir, 'bin');
      const runDir = path.join(dir, 'run');
      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(runDir, { recursive: true });
      const stubLog = path.join(dir, 'stub.log');
      // No rationguard on PATH: attach must not depend on a global install.
      const stubs: Record<string, string> = {
        tmux: '#!/bin/sh\necho "tmux $*" >> "$STUB_LOG"\ncase "$1" in has-session) exit 1;; list-panes) echo 1;; esac\nexit 0\n',
        pluk: '#!/bin/sh\nexit 0\n',
        pgrep: '#!/bin/sh\necho "pgrep $*" >> "$STUB_LOG"\nexit 1\n',
      };
      for (const [n, body] of Object.entries(stubs)) {
        fs.writeFileSync(path.join(binDir, n), body);
        fs.chmodSync(path.join(binDir, n), 0o755);
      }
      const custom = path.join(dir, 'my rationguard');
      fs.writeFileSync(custom, '#!/bin/sh\necho "custom $*" >> "$STUB_LOG"\nexit 0\n');
      fs.chmodSync(custom, 0o755);
      const env = { PATH: `${binDir}:/usr/bin:/bin`, STUB_LOG: stubLog };
      return { runDir, stubLog, custom, env };
    }
    const baseArgs = (session: string, runDir: string) =>
      ['attach', session, '--no-open', `--dir=${projectDir}`, `--run-dir=${runDir}`];

    it('forwards --rationguard-bin (quoted path with spaces) to pluk', () => {
      const { runDir, stubLog, custom, env } = setup('rgbin-flag');
      const res = run([...baseArgs('rgbin-flag', runDir), `--rationguard-bin='${custom}'`], undefined, env);
      assert.strictEqual(res.status, 0, `stderr: ${res.stderr}`);
      assert.match(fs.readFileSync(stubLog, 'utf-8'), /custom watch rgbin-flag /);
    });

    it('falls back to PLUK_RATIONGUARD_BIN', () => {
      const { runDir, stubLog, custom, env } = setup('rgbin-env');
      const res = run(baseArgs('rgbin-env', runDir), undefined, { ...env, PLUK_RATIONGUARD_BIN: `'${custom}'` });
      assert.strictEqual(res.status, 0, `stderr: ${res.stderr}`);
      assert.match(fs.readFileSync(stubLog, 'utf-8'), /custom watch rgbin-env /);
    });

    it('treats a blank --rationguard-bin= as unset', () => {
      const { runDir, stubLog, env } = setup('rgbin-blank-flag');
      const res = runSelf('rgbin-blank-flag', runDir, stubLog, env, ['--rationguard-bin=']);
      assert.strictEqual(res.status, 0, `stderr: ${res.stderr}`);
      assert.doesNotMatch(res.stderr, /not found on PATH/);
      assert.match(fs.readFileSync(stubLog, 'utf-8'), /self watch rgbin-blank-flag /);
    });

    it('treats a whitespace-only --rationguard-bin= as unset', () => {
      const { runDir, stubLog, env } = setup('rgbin-space-flag');
      const res = runSelf('rgbin-space-flag', runDir, stubLog, env, ['--rationguard-bin=   ']);
      assert.strictEqual(res.status, 0, `stderr: ${res.stderr}`);
      assert.doesNotMatch(res.stderr, /not found on PATH/);
      assert.match(fs.readFileSync(stubLog, 'utf-8'), /self watch rgbin-space-flag /);
    });

    it('treats a blank PLUK_RATIONGUARD_BIN as unset', () => {
      const { runDir, stubLog, env } = setup('rgbin-blank');
      const res = runSelf('rgbin-blank', runDir, stubLog, { ...env, PLUK_RATIONGUARD_BIN: '  ' });
      assert.strictEqual(res.status, 0, `stderr: ${res.stderr}`);
      assert.doesNotMatch(res.stderr, /not found on PATH/);
      assert.match(fs.readFileSync(stubLog, 'utf-8'), /self watch rgbin-blank /);
    });

    it('defaults to the running CLI instead of looking for rationguard on PATH', () => {
      const { runDir, stubLog, env } = setup('rgbin-default');
      const res = runSelf('rgbin-default', runDir, stubLog, env);
      assert.strictEqual(res.status, 0, `stderr: ${res.stderr}`);
      assert.doesNotMatch(res.stderr, /not found on PATH/);
      assert.doesNotMatch(res.stderr, /was not confirmed/);
      assert.match(fs.readFileSync(stubLog, 'utf-8'), /self watch rgbin-default /);
    });

    // #584: the transitional reap exists to replace a watcher spawned by the
    // DEFAULT self-command form (`node …/cli.js`) with #563 flags spliced
    // between the bin words and `watch` — the exact shape pluk 0.14's own
    // pattern (bin words immediately followed by `watch`) does not cover.
    // runSelf points argv[1] at a stub script, so the self-command words (and
    // their pgrep escaping, including the space in "fake cli.mjs") are the
    // real ones a stale watcher of this form would carry.
    it('reaps spliced-flag watchers of the default self-command form', () => {
      const { runDir, stubLog, env } = setup('rgbin-self-reap');
      const res = runSelf('rgbin-self-reap', runDir, stubLog, env, ['--diagnostics=30']);
      assert.strictEqual(res.status, 0, `stderr: ${res.stderr}`);
      const log = fs.readFileSync(stubLog, 'utf-8');
      // The same word-for-word escaping reapSplicedFlagWatchers applies.
      const escapePgrepWord = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const fake = path.join(path.dirname(stubLog), 'fake cli.mjs');
      assert.ok(
        log.includes(` -f ${escapePgrepWord(process.execPath)} ${escapePgrepWord(fake)}( --(diagnostics|log-format)(=[^ ]+)?)+ watch rgbin-self-reap( |$)`),
        `expected the self-command reap pattern among the pgrep calls:\n${log}`,
      );
      // The bare PATH-spawned spliced form is reaped alongside it, and the
      // flags still reach the spawned watcher — after the session name now.
      assert.ok(
        log.includes(` -f rationguard( --(diagnostics|log-format)(=[^ ]+)?)+ watch rgbin-self-reap( |$)`),
        `expected the bare-name reap pattern among the pgrep calls:\n${log}`,
      );
      assert.match(log, /self watch rgbin-self-reap --run-dir=\S+ --cli=claude --rebuttal=log --diagnostics=30$/m);
    });

    // Runs the CLI with process.argv[1] pointing at a stub script, so the
    // self-command default launches the stub instead of the real watch loop.
    function runSelf(session: string, runDir: string, stubLog: string, env: Record<string, string>, extraArgs: string[] = []): RunResult {
      const fake = path.join(path.dirname(stubLog), 'fake cli.mjs');
      fs.writeFileSync(fake, `import fs from 'node:fs';\nfs.appendFileSync(process.env.STUB_LOG, 'self ' + process.argv.slice(2).join(' ') + '\\n');\n`);
      const cliUrl = new URL('./cli.js', import.meta.url).href;
      const args = [...baseArgs(session, runDir), ...extraArgs];
      publishWatchSnapshot(args);
      return runEval(`
        process.argv = [process.argv[0], ${JSON.stringify(fake)}, ...${JSON.stringify(args)}];
        await import(${JSON.stringify(cliUrl)});
      `, env);
    }
  });
});
