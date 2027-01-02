// Run with: node --test .github/tests/mutation-workflow.test.cjs
//
// Contract between .github/workflows/mutation.yml, stryker.config.json and
// .github/scripts/mutation-summary.cjs. The three files name the same paths
// and budgets independently and nothing else checks they agree:
//   1. The cache step's `path` is the job's INCREMENTAL_FILE, every Stryker
//      step passes it as `--incrementalFile`, and `incremental` is on —
//      otherwise the restored cache is never read and every nightly starts
//      from zero (#347).
//   2. The cache `key` is per-shard and per-commit, and `restore-keys` fall
//      back to the same shard's prefix, so a new SHA still restores that
//      shard's previous results without reading another shard's file.
//   3. Every step `timeout-minutes` is below the job's, leaving room for the
//      Summary, sticky comment and artifact upload after a timed-out run.
//   4. The summary script's default report path lives inside the directory
//      the artifact step uploads, so a report the job summarises is also the
//      report it keeps.
//   5. Both Stryker output locations are git-ignored, so a local run cannot
//      commit a report or the incremental file.
//   6. The shard matrix mutates every non-test src file exactly once, so a
//      new source file cannot silently drop out of the nightly run (#400).
//   7. The nightly Stryker step passes --force and the pull-request step does
//      not: the command test runner cannot see test-file changes, so a nightly
//      that reuses the restored file reports last night's survivors verbatim,
//      while a PR run must reuse it to fit its budget (#431).
//   8. A non-pull-request run fails when any shard job produced no report
//      (hivecommons/pluk#752).
//   9. Every shard, sized at the measured nightly rate of ~0.33 minutes per
//      non-test src line, fits the nightly step budget with at least 15
//      percent of it in reserve: the three-shard split of #401 silently
//      outgrew its budget once #595/#599/#604 landed and two shards were
//      killed mid-run two nights in a row (#620), and the four-shard split
//      that followed left no reserve — the watch shard sat one minute under
//      budget on main, so the first watcher PR after the guard landed (#684)
//      failed it without doing anything wrong (#687). Shard sizing is checked
//      in PR CI instead of only in the Actions tab.
//  10. A complete nightly records one whole-tree score (#625): the `score`
//      job runs only after `unmeasured` succeeded, downloads the reports the
//      shard jobs uploaded and runs the npm script that combines them, so the
//      number the 1.0 criterion floors against exists per nightly run.
//  11. `thresholds.break` is the #625 floor: a number, not null, set a few
//      points under the whole-tree score three consecutive healthy nightlies
//      recorded, and the same number ROADMAP.md's 1.0 criterion names — so
//      the gate and the bar cannot silently drift apart.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync, mkdtempSync, rmSync } = require('node:fs');
const { join, dirname, relative, sep } = require('node:path');
const { tmpdir } = require('node:os');
const { spawnSync } = require('node:child_process');

const ROOT = join(__dirname, '../..');
const WORKFLOW = readFileSync(join(ROOT, '.github/workflows/mutation.yml'), 'utf8');
const STRYKER = JSON.parse(readFileSync(join(ROOT, 'stryker.config.json'), 'utf8'));
const SUMMARY = readFileSync(join(ROOT, '.github/scripts/mutation-summary.cjs'), 'utf8');
const GITIGNORE = readFileSync(join(ROOT, '.gitignore'), 'utf8');
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

// --- parsing -----------------------------------------------------------------

// The `mutation` job body, split into `steps:` entries. Each step is the text
// from its `- ` line up to the next one at the same indent.
function jobBody() {
  const start = WORKFLOW.indexOf('\n  mutation:\n');
  assert.ok(start >= 0, 'mutation.yml must define a `mutation` job');
  const rest = WORKFLOW.slice(start + '\n  mutation:\n'.length);
  const end = rest.search(/\n {2}\S/);
  return end < 0 ? rest : rest.slice(0, end);
}

function steps(body) {
  const idx = body.indexOf('\n    steps:\n');
  assert.ok(idx >= 0, 'mutation job must declare steps');
  const text = body.slice(idx + '\n    steps:\n'.length);
  const out = text.split(/\n(?= {6}- )/).map(s => s.replace(/^\s*\n/, ''));
  assert.ok(out.length > 0, 'mutation job must have at least one step');
  return out;
}

function scalar(text, key) {
  const m = new RegExp(`^\\s*${key}:[ \\t]*(.*?)\\s*(?:#.*)?$`, 'm').exec(text);
  return m ? m[1].replace(/^["']|["']$/g, '') : undefined;
}

// `restore-keys: |` block scalar as a list of trimmed lines.
function restoreKeys(text) {
  const m = /^\s*restore-keys:\s*\|\s*\n((?:\s{12,}.*\n?)+)/m.exec(text);
  return m ? m[1].split('\n').map(l => l.trim()).filter(Boolean) : [];
}

// `- shard: <name>` / `files: <a,b>` pairs from the job's matrix include list.
function shards(head) {
  return [...head.matchAll(/^\s*- shard:\s*(\S+)\s*\n\s*files:\s*(\S+)/gm)]
    .map(m => ({ shard: m[1], files: m[2].split(',') }));
}

const BODY = jobBody();
const HEAD = BODY.split('\n    steps:\n')[0];
const STEPS = steps(BODY);
const INCREMENTAL_FILE = scalar(HEAD, 'INCREMENTAL_FILE');
const cacheStep = STEPS.find(s => /uses:\s*actions\/cache@/.test(s));
const uploadStep = STEPS.find(s => /uses:\s*actions\/upload-artifact@/.test(s) && scalar(s, 'path') === 'reports/mutation');
const strykerSteps = STEPS.filter(s => /npx stryker run/.test(s));
const summaryStep = STEPS.find(s => /test:mutation:summary/.test(s));

// --- 1. cache path is the incremental file ----------------------------------

test('stryker.config.json enables incremental mode with a file under reports/', () => {
  assert.equal(STRYKER.incremental, true, 'incremental must be on or the cached file is never read');
  assert.equal(typeof STRYKER.incrementalFile, 'string');
  assert.ok(!STRYKER.incrementalFile.startsWith('/'), 'incrementalFile must be repo-relative');
});

test('mutation.yml restores the cache at exactly the incrementalFile Stryker is given', () => {
  assert.ok(cacheStep, 'mutation job must have an actions/cache step');
  assert.ok(INCREMENTAL_FILE, 'mutation job must set INCREMENTAL_FILE');
  assert.match(INCREMENTAL_FILE, /\$\{\{\s*matrix\.shard\s*\}\}/, 'each shard needs its own incremental file');
  assert.equal(scalar(cacheStep, 'path'), INCREMENTAL_FILE);
  assert.ok(strykerSteps.length > 0, 'mutation job must run Stryker');
  for (const s of strykerSteps) assert.match(s, /--incrementalFile "\$INCREMENTAL_FILE"/, `Stryker step does not read the restored file:\n${s}`);
  assert.ok(STEPS.indexOf(cacheStep) < STEPS.indexOf(strykerSteps[0]), 'cache must be restored before Stryker runs');
});

// --- 2. per-commit key with a prefix fallback -------------------------------

test('cache key is per-shard and per-commit and restore-keys fall back to the shard prefix', () => {
  const key = scalar(cacheStep, 'key');
  assert.ok(key, 'cache step must declare a key');
  assert.match(key, /\$\{\{\s*github\.sha\s*\}\}$/, 'a fixed key would never save a newer incremental file');
  assert.match(key, /\$\{\{\s*matrix\.shard\s*\}\}/, 'shards sharing a key would restore one another\'s file');
  const prefix = key.replace(/\$\{\{\s*github\.sha\s*\}\}$/, '');
  assert.ok(/^[\w-]+-/.test(prefix), 'key must have a literal prefix for restore-keys to match');
  const fallbacks = restoreKeys(cacheStep);
  assert.ok(fallbacks.length > 0, 'without restore-keys a new commit never sees the previous run');
  assert.ok(fallbacks.includes(prefix), `restore-keys ${JSON.stringify(fallbacks)} must include the shard prefix ${JSON.stringify(prefix)}`);
});

// --- 3. step budgets sit inside the job budget ------------------------------

test('every step timeout is below the job timeout so reporting still runs', () => {
  const job = Number(scalar(BODY.split('\n    steps:\n')[0], 'timeout-minutes'));
  assert.ok(Number.isInteger(job) && job > 0, 'job must declare timeout-minutes');
  const budgets = STEPS.map(s => scalar(s, 'timeout-minutes')).filter(v => v !== undefined).map(Number);
  assert.ok(budgets.length >= strykerSteps.length, 'each Stryker step must carry its own timeout-minutes');
  for (const s of strykerSteps) assert.ok(scalar(s, 'timeout-minutes'), `Stryker step lacks timeout-minutes:\n${s}`);
  for (const b of budgets) assert.ok(b < job, `step timeout ${b} must be below job timeout ${job}`);
  assert.ok(Math.max(...budgets) <= job - 15, `largest step budget ${Math.max(...budgets)} leaves under 15 minutes of ${job} for summary and upload`);
});

test('Stryker steps continue-on-error and the summary runs on always()', () => {
  for (const s of strykerSteps) assert.equal(scalar(s, 'continue-on-error'), 'true', `Stryker step must not fail the job:\n${s}`);
  assert.ok(summaryStep, 'mutation job must run test:mutation:summary');
  assert.match(scalar(summaryStep, 'if'), /^always\(\)/);
  assert.equal(scalar(uploadStep, 'if'), 'always()');
});

// --- 4. summary default report is inside the uploaded artifact ------------

test('summary script default report path is inside the uploaded artifact directory', () => {
  const m = /argv\[0\]\s*\|\|\s*'([^']+)'/.exec(SUMMARY);
  assert.ok(m, 'mutation-summary.cjs must have a default report path');
  const report = m[1];
  assert.ok(uploadStep, 'mutation job must upload the report');
  const uploaded = scalar(uploadStep, 'path');
  const rel = relative(uploaded, report);
  assert.ok(rel && !rel.startsWith('..') && !rel.includes(sep + '..'), `${report} is not under uploaded ${uploaded}`);
  assert.equal(scalar(uploadStep, 'if-no-files-found'), 'ignore', 'a timed-out run has no report; upload must not fail the job');
  const summaryRun = scalar(summaryStep, 'run');
  assert.ok(summaryRun && !/mutation\.json/.test(summaryRun), 'summary step must rely on the script default, not restate the path');
});

// --- 5. nothing Stryker writes is committable --------------------------------

test('.gitignore covers both the incremental file and the report directory', () => {
  const rules = GITIGNORE.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')).map(l => l.replace(/\/$/, ''));
  const covers = p => {
    for (let dir = p; dir && dir !== '.'; dir = dirname(dir)) if (rules.includes(dir)) return true;
    return rules.includes(p);
  };
  assert.ok(covers(STRYKER.incrementalFile), `${STRYKER.incrementalFile} is not git-ignored`);
  assert.ok(covers(INCREMENTAL_FILE), `${INCREMENTAL_FILE} is not git-ignored`);
  assert.ok(covers(scalar(uploadStep, 'path')), `${scalar(uploadStep, 'path')} is not git-ignored`);
});

// --- 6. shards partition the mutated tree -----------------------------------

test('shard matrix mutates every non-test src/*.ts file exactly once', () => {
  const list = shards(HEAD);
  assert.ok(list.length > 1, 'mutation job must split the tree into a shard matrix');
  assert.equal(new Set(list.map(s => s.shard)).size, list.length, 'shard names must be unique');
  const sources = readdirSync(join(ROOT, 'src')).filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts')).map(f => `src/${f}`).sort();
  const listed = list.flatMap(s => s.files);
  for (const f of listed) assert.ok(sources.includes(f), `shard file ${f} is not a non-test src/*.ts file`);
  assert.equal(new Set(listed).size, listed.length, `a file is listed in two shards: ${listed}`);
  assert.deepEqual([...listed].sort(), sources, 'every non-test src/*.ts file must belong to a shard');
});

// --- 6b. shards fit the nightly step budget ----------------------------------

// The 12-27..12-29 nightlies measured what a shard costs: the command runner
// executes the full build+test suite per mutant, and a shard's wall time tracks
// its non-test src lines at ~0.31-0.33 minutes per line on the 4-vCPU runners
// (12-29: cli 329 min / 1070 lines, learner 228 / 742; 12-27: rest 257 / 1258).
// The three-shard split of #401 stopped fitting once #595/#599/#604 landed:
// cli finished one minute under the 330-minute step budget on 12-29 and rest
// (1271 lines, ~417 projected minutes) was killed at 79% (#620). Nightly
// run-time cannot be asserted here, but line counts can: this fails a shard
// whose size at the measured rate exceeds the nightly step budget, so growth
// re-trips the guard in PR CI instead of silently killing the nightly run.
// The rate deliberately counts blank and comment lines — cheap lines only make
// the estimate conservative — and assumes a typical night; a runner that is
// ~35% slower (as on 12-28) can still lose a shard, which is what the
// `unmeasured` job reports.
const NIGHTLY_RATE_MIN_PER_LINE = 0.33;

// #687: fitting the budget is not enough. The watch shard sat at 999 lines
// (≈ 330 estimated minutes — one minute under the step budget) while main was
// green, so the first pull request that added lines to the watcher (#684)
// failed this guard without doing anything wrong: a shard with no reserve
// turns ordinary growth into a CI failure. Every shard must keep at least 15
// percent of the nightly step budget in reserve; a shard that outgrows that
// is split or rebalanced, not nudged back under the budget.
const NIGHTLY_HEADROOM_FRACTION = 0.15;

test('every shard fits the nightly step budget with 15 percent headroom at the measured nightly rate', () => {
  const isNightly = s => /github\.event_name\s*!=\s*'pull_request\b/.test(scalar(s, 'if') ?? '');
  const nightly = strykerSteps.find(isNightly);
  assert.ok(nightly, 'mutation job must have a nightly Stryker step');
  const budget = Number(scalar(nightly, 'timeout-minutes'));
  assert.ok(Number.isInteger(budget) && budget > 0, 'nightly Stryker step must declare timeout-minutes');
  const ceiling = budget * (1 - NIGHTLY_HEADROOM_FRACTION);
  for (const { shard, files } of shards(HEAD)) {
    const lines = files.reduce((n, f) => n + readFileSync(join(ROOT, f), 'utf8').split('\n').length, 0);
    const estimate = lines * NIGHTLY_RATE_MIN_PER_LINE;
    assert.ok(estimate <= ceiling,
      `shard ${shard} is ${lines} non-test src lines (${files.join(',')}), ` +
      `≈ ${Math.round(estimate)} min at the measured ${NIGHTLY_RATE_MIN_PER_LINE} min/line nightly rate, ` +
      `over the ${Math.round(ceiling)}-minute ceiling (${budget}-minute step budget less 15 percent headroom): ` +
      `move files to another shard or split one along an existing seam, as #671 did for src/cli.ts (#620, #687)`);
  }
});

// --- 7. nightly remeasures, pull requests reuse ------------------------------

test('nightly Stryker step passes --force and the pull-request step does not', () => {
  const isPullRequest = s => /github\.event_name\s*==\s*'pull_request\b/.test(scalar(s, 'if') ?? '');
  const isNightly = s => /github\.event_name\s*!=\s*'pull_request\b/.test(scalar(s, 'if') ?? '');
  const nightly = strykerSteps.filter(isNightly);
  const pullRequest = strykerSteps.filter(isPullRequest);
  assert.equal(nightly.length, 1, 'exactly one Stryker step must run on the nightly schedule');
  assert.equal(pullRequest.length, 1, 'exactly one Stryker step must run on pull requests');
  assert.equal(nightly.length + pullRequest.length, strykerSteps.length, 'every Stryker step must be gated on the event name');
  const force = /npx stryker run\b[^\n]*\s--force(?:\s|$)/;
  assert.match(scalar(nightly[0], 'run'), force, 'without --force the nightly reuses the restored incremental file and never remeasures a survivor a new test now kills');
  assert.doesNotMatch(scalar(pullRequest[0], 'run'), force, 'a forced pull-request run cannot reuse the nightly seed and blows its budget');
});

// --- 8. a shard without a report turns the run red ---------------------------

test('unmeasured job fails a non-pull-request run when a shard has no report', t => {
  const start = WORKFLOW.indexOf('\n  unmeasured:\n');
  assert.ok(start >= 0, 'mutation.yml must define an `unmeasured` job');
  const rest = WORKFLOW.slice(start + '\n  unmeasured:\n'.length);
  const end = rest.search(/\n {2}\S/);
  const job = `\n  unmeasured:\n${end < 0 ? rest : rest.slice(0, end)}`;
  assert.match(job, /^ {4}needs: mutation$/m);
  assert.match(job, /^ {4}if: \$\{\{ !cancelled\(\) && github\.event_name != 'pull_request' \}\}$/m);
  assert.doesNotMatch(job, /continue-on-error:/);

  const script = job.slice(job.indexOf('        run: |\n') + '        run: |\n'.length)
    .split('\n').map(l => l.slice(10)).join('\n');
  const tmp = mkdtempSync(join(tmpdir(), 'mutation-gate-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const output = join(tmp, 'output');
  const run = (jobs, artifacts) => spawnSync('bash', ['-c', `gh() {
  case "$3" in
    */jobs) printf '%s\\n' "$JOBS" ;;
    */artifacts) printf '%s\\n' "$ARTIFACTS" ;;
    *) return 1 ;;
  esac
}
${script}`], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '1', GITHUB_OUTPUT: output, JOBS: jobs.join('\n'), ARTIFACTS: artifacts.join('\n') },
  });

  const names = shards(HEAD).map(s => s.shard);
  const jobs = [...names.map(n => `mutation (${n}, src/x.ts)`), 'comment', 'Every nightly shard produced a report'];
  const reports = names.map(n => `mutation-report-${n}`);
  const summaries = names.map(n => `mutation-summary-${n}`);

  const all = run(jobs, [...reports, ...summaries]);
  assert.equal(all.status, 0, all.stdout + all.stderr);

  const partial = run(jobs, [...reports.slice(1), ...summaries]);
  assert.equal(partial.status, 1, partial.stdout + partial.stderr);
  assert.match(readFileSync(output, 'utf8'), new RegExp(`^reason=only ${names.length - 1} of ${names.length} shards produced a report$`, 'm'));

  assert.equal(run(jobs, []).status, 1, 'no report at all must fail');
  assert.equal(run(['comment'], []).status, 1, 'no shard jobs found must not pass');
});

// --- 9. report-check failures reach the tracking issue -----------------------

test('notifier opens one tracking issue and comments on it on later failures', () => {
  const job = WORKFLOW.split('\n  notify:\n')[1]?.split(/\n {2}\S/)[0];
  assert.ok(job, 'mutation.yml must define a failure notifier');
  assert.match(job, /^ {4}needs: unmeasured$/m);
  assert.match(scalar(job, 'if'), /!cancelled\(\) && github\.event_name != 'pull_request' && needs\.unmeasured\.result == 'failure'/);
  assert.match(scalar(job, 'FAILURE_REASON'), /needs\.unmeasured\.outputs\.reason/);
  const script = job.split('        run: |\n')[1]
    .split('\n').map(l => l.slice(10)).join('\n');
  const run = (issues, reason) => spawnSync('bash', ['-c', `gh() {
  if [ "$1" = api ]; then
    printf '%s\\n' "$ISSUES"
  else
    printf '%s\\n' "$@"
  fi
}
${script}`], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_REPOSITORY: 'o/r',
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_RUN_ID: '123',
      GITHUB_RUN_ATTEMPT: '2',
      ISSUES: issues.map(page => JSON.stringify(page)).join('\n'),
      FAILURE_REASON: reason,
    },
  });
  const title = 'Nightly mutation report failed';
  const bot = { login: 'github-actions[bot]' };
  const unrelated = [
    { title, number: 10, user: { login: 'maintainer' } },
    { title, number: 11, user: bot, pull_request: {} },
  ];
  const created = run([unrelated], 'only 3 of 4 shards produced a report');
  assert.equal(created.status, 0, created.stderr);
  assert.match(created.stdout, /^issue\ncreate\n/);
  assert.match(created.stdout, /only 3 of 4 shards produced a report/);
  assert.match(created.stdout, /https:\/\/github\.com\/o\/r\/actions\/runs\/123\/attempts\/2/);

  const commented = run([unrelated, [{ title, number: 12, user: bot }]], '');
  assert.equal(commented.status, 0, commented.stderr);
  assert.match(commented.stdout, /^issue\ncomment\n12\n/);
  assert.match(commented.stdout, /see the report-check logs for details/);
});

// --- 10. a complete nightly records a whole-tree score -----------------------

test('score job records the whole-tree score of a complete nightly', () => {
  const start = WORKFLOW.indexOf('\n  score:\n');
  assert.ok(start >= 0, 'mutation.yml must define a `score` job recording the whole-tree score (#625)');
  const rest = WORKFLOW.slice(start + '\n  score:\n'.length);
  const end = rest.search(/\n {2}\S/);
  const job = `\n  score:\n${end < 0 ? rest : rest.slice(0, end)}`;

  assert.match(job, /^ {4}needs: unmeasured$/m, 'the whole-tree score must be computed only from a nightly every shard of which produced a report');
  assert.match(job, /github\.event_name != 'pull_request'/, 'the whole-tree score is a nightly record; pull requests mutate changed files only');
  assert.match(job, /needs\.unmeasured\.result == 'success'/, 'a nightly that lost a shard has no whole-tree score to record');
  assert.doesNotMatch(job, /continue-on-error:/, 'a score job that cannot read a shard report must fail loudly, like `unmeasured`');

  const download = job.split(/\n(?= {6}- )/).find(s => /actions\/download-artifact@/.test(s));
  assert.ok(download, 'score job must download the shard reports');
  assert.equal(scalar(download, 'pattern'), 'mutation-report-*', 'score job must download every shard report the mutation job uploads');
  assert.match(scalar(STEPS.find(s => /actions\/upload-artifact@/.test(s) && scalar(s, 'path') === 'reports/mutation'), 'name'),
    /^mutation-report-\$\{\{ matrix\.shard \}\}$/, 'the download pattern must cover the artifact name the shard jobs upload');

  const record = job.split(/\n(?= {6}- )/).find(s => /test:mutation:whole-tree/.test(s));
  assert.ok(record, 'score job must run the whole-tree npm script');
  assert.match(record, /shards\/\*\/mutation\.json/, 'a shard artifact zips the contents of reports/mutation, so mutation.json sits at its root: shards/<artifact>/mutation.json');
  assert.doesNotMatch(record, /shards\/\*\/reports\//, 'the shard artifact has no reports/mutation prefix; that glob matches nothing');
  assert.match(record, /tee -a "\$GITHUB_STEP_SUMMARY"/, 'the whole-tree score must land in the run summary, where consecutive nightlies are compared');

  const script = PKG.scripts['test:mutation:whole-tree'];
  assert.ok(script, 'package.json must define test:mutation:whole-tree');
  const path = /^node (\S+)$/.exec(script);
  assert.ok(path, `the npm script must run the script directly: ${script}`);
  readFileSync(join(ROOT, path[1]), 'utf8');
});

// --- 11. the #625 whole-tree floor is set and documented ---------------------

test('thresholds.break carries the #625 whole-tree floor ROADMAP documents', () => {
  const floor = STRYKER.thresholds?.break;
  assert.ok(typeof floor === 'number' && Number.isFinite(floor),
    `thresholds.break must be a number — the #625 floor set a few points under the observed whole-tree score — not null: ${JSON.stringify(floor)}`);
  assert.ok(floor > STRYKER.thresholds.low,
    `thresholds.break (${floor}) must sit above thresholds.low (${STRYKER.thresholds.low}), or Stryker's score coloring contradicts the gate`);
  const roadmap = readFileSync(join(ROOT, 'ROADMAP.md'), 'utf8');
  assert.match(roadmap, new RegExp('`thresholds\\.break` is set to ' + floor + '\\b'),
    `ROADMAP.md's 1.0 mutation-score criterion must name the floor value ${floor} so the bar and stryker.config.json cannot drift apart (#625)`);
});

// --- fixture self-test -------------------------------------------------------

test('scalar() and restoreKeys() read the shapes mutation.yml uses', () => {
  const step = [
    '      - name: Restore',
    '        uses: actions/cache@abc # v4',
    '        with:',
    '          path: reports/x.json',
    '          key: pre-${{ github.sha }}',
    '          restore-keys: |',
    '            pre-',
    '            other-',
    '      - run: next',
  ].join('\n');
  assert.equal(scalar(step, 'path'), 'reports/x.json');
  assert.equal(scalar(step, 'key'), 'pre-${{ github.sha }}');
  assert.deepEqual(restoreKeys(step), ['pre-', 'other-']);
  assert.equal(scalar(step, 'missing'), undefined);
});

test('shards() reads the matrix include shape mutation.yml uses', () => {
  const head = [
    '    strategy:',
    '      matrix:',
    '        include:',
    '          - shard: a',
    '            files: src/a.ts',
    '          - shard: b',
    '            files: src/b.ts,src/c.ts',
    '    env:',
  ].join('\n');
  assert.deepEqual(shards(head), [
    { shard: 'a', files: ['src/a.ts'] },
    { shard: 'b', files: ['src/b.ts', 'src/c.ts'] },
  ]);
});
