// Run with: node --test .github/tests/pluk-send-delivery.test.cjs
//
// Pins the "pluk-send delivery smoke test" step in ci.yml: rebuttal delivery
// is the load-bearing interface between rationguard and @hivecommons/pluk
// (src/watcher.ts shells out to `pluk-send --session=… --text=… --enter`), and
// the unit suite only ever exercises a stub that accepts anything
// (hivecommons/rationguard#560). The step must execute the real binary
// against a live tmux pane, and it must still *fail* when pluk-send stops
// delivering (the probe never lands in the pane) or stops failing (exit 0 on
// a nonexistent session), so a future flag rename in @hivecommons/pluk turns
// CI red instead of silently degrading rebuttals to the tmux fallback.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, delimiter } = require('node:path');
const { spawnSync } = require('node:child_process');

const repoRoot = join(__dirname, '../..');
const workflow = readFileSync(join(__dirname, '../workflows/ci.yml'), 'utf8');

function stepScript(name) {
  const stepStart = workflow.indexOf(`      - name: ${name}\n`);
  assert.notEqual(stepStart, -1, `ci.yml no longer has a "${name}" step`);
  const next = workflow.indexOf('\n      - name:', stepStart + 1);
  const end = next === -1 ? workflow.indexOf('\n\n  ', stepStart + 1) : next;
  const step = workflow.slice(stepStart, end === -1 ? undefined : end);
  const scripts = [...step.matchAll(/        run: \|\n((?:          .*\n|\n)+)/g)]
    .map(match => match[1].replace(/^          /gm, ''));
  assert.equal(scripts.length, 1, `expected exactly one run block in "${name}"`);
  assert.doesNotMatch(scripts[0], /\$\{\{/, `unexpected unexpanded workflow expression in "${name}"`);
  return scripts[0];
}

const script = stepScript('pluk-send delivery smoke test');

const realBin = join(repoRoot, 'node_modules', '.bin', 'pluk-send');
const realTmux = spawnSync('tmux', ['-V'], { encoding: 'utf8' }).status === 0;
const realPrereqs = existsSync(join(repoRoot, 'dist/watcher.js')) && existsSync(realBin) && realTmux;

test('the step resolves the binary the same way sendRebuttal does and pins the argv shape', () => {
  assert.match(script, /resolvePlukSendBin/, 'the step must resolve pluk-send through resolvePlukSendBin(), not trust PATH');
  assert.match(script, /"--session=\$session" "--text=\$probe" --enter/, 'the step must invoke pluk-send with the exact argv sendRebuttal builds');
  assert.match(script, /capture-pane/, 'the step must assert the probe reached the tmux pane');
});

test('the delivery step passes against the real installed pluk-send and a live tmux pane', { skip: !realPrereqs && 'dist/ not built, pluk-send not installed, or tmux missing' }, () => {
  const res = spawnSync('bash', ['-c', script], { cwd: repoRoot, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stdout + res.stderr);
});

/**
 * Run the step against a fixture tree: a stub dist/watcher.js whose
 * resolvePlukSendBin() points at a fake pluk-send, and a fake tmux whose
 * capture-pane replays a pane file the fake pluk-send appends to when it
 * "delivers". The fake pluk-send records every argv, so the happy path also
 * pins the exact three-argument shape sendRebuttal builds.
 */
function deliveryWith({ deliver = true, missingSessionExit = 1 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-send-delivery-'));
  try {
    mkdirSync(join(dir, 'dist'));
    mkdirSync(join(dir, 'bin'));
    const paneFile = join(dir, 'pane.txt');
    const argsFile = join(dir, 'pluk-send-args.txt');
    const fakeBin = join(dir, 'bin', 'pluk-send');
    const fakeTmux = join(dir, 'bin', 'tmux');
    // The real resolvePlukSendBin() returns the .bin shim of the installed
    // @hivecommons/pluk; the stub only fixes the path it returns.
    writeFileSync(join(dir, 'dist', 'watcher.js'),
      `export function resolvePlukSendBin() { return ${JSON.stringify(fakeBin)}; }\n`);
    // Delivering writes the --text value into the pane file (what a real
    // terminal echoes back); a session whose name ends in "-gone" stands in
    // for the nonexistent session the step must see fail. Every argv is
    // recorded one argument per line, like the fakePlukSend in the unit suite.
    writeFileSync(fakeBin, `#!/bin/sh\nprintf '%s\\n' "$@" >> ${JSON.stringify(argsFile)}\n` +
      `case "$*" in *-gone*) exit ${missingSessionExit};; esac\n` +
      (deliver ? `printf '%s\\n' "\${2#--text=}" >> ${JSON.stringify(paneFile)}\n` : '') +
      'exit 0\n');
    writeFileSync(fakeTmux, `#!/bin/sh\n` +
      `if [ "$1" = capture-pane ]; then cat ${JSON.stringify(paneFile)} 2>/dev/null; fi\n` +
      'exit 0\n');
    chmodSync(fakeBin, 0o755);
    chmodSync(fakeTmux, 0o755);
    const res = spawnSync('bash', ['-c', script], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}` },
    });
    // Three recorded args per invocation: --session=, --text=, --enter.
    const argv = existsSync(argsFile) ? readFileSync(argsFile, 'utf8').trim().split('\n') : [];
    return { status: res.status, stdout: res.stdout, stderr: res.stderr, argv };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the delivery step passes against a fixture honouring the delivery contract', () => {
  const res = deliveryWith();
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.argv.length, 6, `expected two three-argument invocations, got: ${res.argv.join(' | ')}`);
  // First invocation: the exact argv sendRebuttal builds in src/watcher.ts.
  assert.match(res.argv[0], /^--session=rg-pluk-send-[0-9]+$/, 'session flag shape changed');
  assert.match(res.argv[1], /^--text=rationguard pluk-send probe /, 'text flag shape changed');
  assert.equal(res.argv[2], '--enter', 'enter flag shape changed');
  // Second invocation: the nonexistent-session probe must name a *different*
  // session, not reuse the live one, or the failure check is vacuous.
  assert.match(res.argv[3], /^--session=rg-pluk-send-[0-9]+-gone$/, 'nonexistent-session probe shape changed');
});

test('a pluk-send whose probe never reaches the pane fails the delivery step', () => {
  const res = deliveryWith({ deliver: false });
  assert.notEqual(res.status, 0, 'the step accepted a pluk-send that delivered nothing');
  assert.match(res.stdout + res.stderr, /probe text never reached the tmux pane/);
});

test('a pluk-send that exits 0 on a nonexistent session fails the delivery step', () => {
  // Exactly the regression the issue describes: a binary (or stub) that
  // accepts anything makes exit-code-only checks vacuous.
  const res = deliveryWith({ missingSessionExit: 0 });
  assert.notEqual(res.status, 0, 'the step accepted exit 0 on a nonexistent session');
  assert.match(res.stdout + res.stderr, /exited 0 sending to a nonexistent session/);
});
