// Run with: node --test .github/tests/runbook-signals.test.cjs
//
// The runbooks tell an operator which `--diagnostics` counter to read and
// which stderr event to grep for (`grep store_read_failed`, a `failed`
// rebuttal_delivery with reason `session_not_found`). Those names are only
// useful if they match what the code emits: a counter added to WatcherStats
// or a new logEvent() name that no runbook mentions leaves the operator with
// a signal they cannot interpret, and a renamed one leaves the runbook
// pointing at a grep that never matches. docs-cli-surface.test.cjs pins the
// commands and flags; this pins the signals, read from the source the same
// way so it needs no build.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');

const repoRoot = join(__dirname, '../..');
const read = rel => readFileSync(join(repoRoot, rel), 'utf8');

const WATCHER_SRC = read('src/watcher.ts');
const WATCH_RUNBOOK = 'runbooks/watch-session-degraded.md';
const RUNBOOKS = readdirSync(join(repoRoot, 'runbooks'))
  .filter(f => f.endsWith('.md'))
  .map(f => ({ file: join('runbooks', f), text: read(join('runbooks', f)) }));

const SHIPPED_SRC = readdirSync(join(repoRoot, 'src'))
  .filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts'))
  .map(f => read(join('src', f)));

// Keys of the object emptyWatcherStats() returns: every counter that lands in
// a `rationguard_diagnostics` line for `watch`.
function watcherStatKeys() {
  const start = WATCHER_SRC.indexOf('export function emptyWatcherStats()');
  assert.notEqual(start, -1, 'src/watcher.ts must export emptyWatcherStats()');
  const body = WATCHER_SRC.slice(start, WATCHER_SRC.indexOf('\n}\n', start));
  const keys = [...body.matchAll(/^\s+(\w+):\s*0,/gm)].map(m => m[1]);
  assert.ok(keys.length > 0, 'found no counters in emptyWatcherStats()');
  return keys;
}

// Every event name passed to logEvent() in shipped code, plus bounded events
// declared as `event: '<name>'` in types (sighting_record_failed is emitted
// through an onEvent callback rather than logEvent directly).
function emittedEventNames() {
  const names = new Set();
  for (const src of SHIPPED_SRC) {
    for (const m of src.matchAll(/logEvent\(\s*'([a-z_]+)'/g)) names.add(m[1]);
    for (const m of src.matchAll(/\bevent:\s*'([a-z_]+)'/g)) names.add(m[1]);
  }
  assert.ok(names.size > 0, 'found no logEvent() names in src/');
  return [...names].sort();
}

function deliveryFailureReasons() {
  const m = WATCHER_SRC.match(/export type DeliveryFailureReason\s*=\s*([^;]+);/);
  assert.ok(m, 'src/watcher.ts must declare DeliveryFailureReason');
  const reasons = [...m[1].matchAll(/'([a-z_]+)'/g)].map(r => r[1]);
  assert.ok(reasons.length > 0, 'DeliveryFailureReason has no members');
  return reasons;
}

// A name counts only as the whole content of one backticked span on a single
// line, so an event name that is also an English word (`match`) cannot be
// satisfied by prose sitting between two unrelated code spans.
const mentions = (text, name) => new RegExp('`' + name + '`').test(text);

test('every watch diagnostics counter is explained in the watch runbook', () => {
  const text = read(WATCH_RUNBOOK);
  const missing = watcherStatKeys().filter(k => !mentions(text, k));
  assert.deepEqual(missing, [], `WatcherStats counters not named in ${WATCH_RUNBOOK}`);
});

test('every emitted stderr event is named in some runbook', () => {
  const missing = emittedEventNames().filter(e => !RUNBOOKS.some(r => mentions(r.text, e)));
  assert.deepEqual(missing, [], 'logEvent() names no runbook tells an operator to look for');
});

test('mentions() needs the name as a whole backticked span, not prose between spans', () => {
  assert.equal(mentions('run `rationguard list`; entries no longer match. See `store_read_failed`.', 'match'), false);
  assert.equal(mentions('a `match` event', 'match'), true);
  assert.equal(mentions('`grep match`', 'match'), false);
});

test('every rebuttal delivery failure reason is explained in the watch runbook', () => {
  const text = read(WATCH_RUNBOOK);
  const missing = deliveryFailureReasons().filter(r => !mentions(text, r));
  assert.deepEqual(missing, [], `DeliveryFailureReason values not named in ${WATCH_RUNBOOK}`);
});

test('the rollback runbook restarts watchers still running the bad release', () => {
  const text = read('runbooks/release-rollback.md');
  const contain = text.slice(text.indexOf('## Contain'), text.indexOf('## Fix forward'));
  assert.match(contain, /Restart every running watcher/);
});

// The rollback runbook is the one page an operator reads mid-incident, so its
// picture of the release mechanism must match what publish.yml actually runs:
// it once claimed a plain `npm publish` while the workflow (and CONTRIBUTING)
// publish with provenance via npm Trusted Publishing, and the wrong model is
// exactly what someone reasoning about a re-publish under Trusted Publishing
// needs to not have (#693).
test('the rollback runbook describes the publish the workflow actually runs', () => {
  const publishWorkflow = read('.github/workflows/publish.yml');
  assert.match(
    publishWorkflow,
    /npm publish --provenance/,
    'publish.yml no longer runs a provenance publish; update runbooks/release-rollback.md and CONTRIBUTING.md to match'
  );
  const text = read('runbooks/release-rollback.md');
  const contain = text.slice(text.indexOf('## Contain'), text.indexOf('## Fix forward'));
  assert.match(contain, /Trusted Publishing/);
  assert.match(contain, /provenance/);
  assert.doesNotMatch(contain, /plain `npm publish`/);
});

test('the watch runbook gives a lost-rebuttal check that works on releases without event levels', () => {
  const text = read(WATCH_RUNBOOK);
  const skew = text.slice(text.indexOf('## Check the installed version first'), text.indexOf('## Detect'));
  assert.match(skew, /0\.15\.0 and earlier/);
  assert.match(skew, /grep '"delivery":"failed"'/);
});

test('the watch runbook says releases up to 0.16.0 can type a rebuttal into the wrong tmux session', () => {
  const text = read(WATCH_RUNBOOK);
  const start = text.indexOf('### 0.16.0 and earlier');
  assert.notEqual(start, -1, `${WATCH_RUNBOOK} must have a 0.16.0 and earlier section`);
  const skew = text.slice(start, text.indexOf('### 0.15.0 and earlier'));
  assert.match(skew, /no `control_socket` reason/);
  assert.match(skew, /sessions\/<name>\.sock/);
  assert.match(skew, /without `--rebuttal=send`/);
  assert.match(skew, /0\.12\.0 and earlier also match by prefix/);
});
