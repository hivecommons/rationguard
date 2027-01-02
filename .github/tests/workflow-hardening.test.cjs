// Run with: node --test .github/tests/workflow-hardening.test.cjs
//
// Structural gate over every workflow under .github/workflows/. Each one
// today pins every `uses:` to a full commit SHA with a `# <version>` comment,
// declares a top-level `permissions:` block and bounds every runner job with
// `timeout-minutes`. Nothing else enforces that: the other files in this
// directory execute `run:` scripts, and OpenSSF Scorecard reads the same
// files only on push to main and weekly, where a lower score fails nothing.
//
// Rules, each with a fixture self-test:
//   1. Every `uses:` is `owner/repo[/path]@<40-hex SHA>` followed by a
//      `# <version>` comment on the same line (what Dependabot rewrites on a
//      bump). `./local` paths are exempt; `docker://` images need `@sha256:`.
//      Flow-mapped (`- { uses: ... }`) and quoted `"uses":` keys are read too.
//   2. The workflow declares a top-level `permissions:` block, and neither it
//      nor any job grants `write-all`.
//   3. Every job with `runs-on:` also has `timeout-minutes:` (jobs that call
//      a reusable workflow via `uses:` cannot, and are exempt).
//      Job and body indentation are derived from the file; a `jobs:` block
//      that parses to zero jobs is itself a failure.
//   4. The workflow directory contributes at least one `uses:` line, so the
//      gate cannot pass vacuously on a tree it did not read.
//   5. No expression GitHub evaluates uses `!` directly before `(`: the
//      expression parser rejects that juxtaposition, the workflow fails
//      validation before any job is created, and every check it defines goes
//      silently missing. This suite only runs once CI itself runs, so nothing
//      else can catch a workflow file that creates zero jobs (#711).
// `persist-credentials: false` on checkouts is deliberately not asserted:
// the release workflows may need the token, and no checkout sets it today.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');

const WORKFLOWS = join(__dirname, '../workflows');

const SHA40 = /^[0-9a-f]{40}$/;
const SHA256 = /^sha256:[0-9a-f]{64}$/;

// --- parsing -----------------------------------------------------------------

// Every `uses:` occurrence as { line (1-based), ref, comment }. The key may be
// a block-mapping entry, a quoted key, or the first member of a flow mapping
// such as `- { uses: owner/repo@sha }`.
const USES_KEY = /(?:^\s*(?:-\s+)?|[{,]\s*)["']?uses["']?\s*:\s*([^,}]*)/;
function usesLines(yaml) {
  const out = [];
  yaml.split('\n').forEach((text, i) => {
    const m = USES_KEY.exec(text);
    if (!m) return;
    let rest = m[1].trim();
    let comment = null;
    const hash = rest.search(/\s#/);
    if (hash >= 0) {
      comment = rest.slice(hash + 2).trim();
      rest = rest.slice(0, hash).trim();
    }
    out.push({ line: i + 1, ref: rest.replace(/^["']|["']$/g, ''), comment });
  });
  return out;
}

// The `jobs:` block as { name, line, body[], bodyIndent } entries. The header
// indent comes from the first content line after `jobs:`, the body indent from
// the first content line of each job, so neither is tied to a 2/4-space layout.
function workflowJobs(yaml) {
  const lines = yaml.split('\n');
  const start = lines.findIndex(l => /^jobs:\s*(?:#.*)?$/.test(l));
  if (start < 0) return [];
  const content = l => /\S/.test(l) && !/^\s*#/.test(l);
  const first = lines.slice(start + 1).find(content);
  if (first === undefined) return [];
  const indent = /^ */.exec(first)[0].length;
  if (indent === 0) return [];
  const header = new RegExp(`^ {${indent}}([\\w.-]+):\\s*(?:#.*)?$`);
  const jobs = [];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^\S/.test(l)) break;
    const m = header.exec(l);
    if (m) jobs.push({ name: m[1], line: i + 1, body: [], bodyIndent: null });
    else if (jobs.length) {
      const job = jobs[jobs.length - 1];
      job.body.push(l);
      if (job.bodyIndent === null && content(l)) job.bodyIndent = /^ */.exec(l)[0].length;
    }
  }
  return jobs;
}

function hasTopLevelPermissions(yaml) {
  return yaml.split('\n').some(l => /^permissions:\s*(\S.*)?$/.test(l));
}

// Every expression GitHub evaluates, as { line, text }: each `${{ ... }}`
// block (they may span lines) and each `if:` value — the one key whose value
// is an expression that needs no `${{ }}` wrapper. A `run:` script line can
// start with neither, so bash `!(extglob)` patterns there are not read.
const EXPR_BLOCK = /\$\{\{([\s\S]*?)\}\}/g;
const IF_KEY = /^\s*(?:-\s+)?["']?if["']?\s*:\s*(.*)$/;
function workflowExpressions(yaml) {
  const out = [];
  for (const m of yaml.matchAll(EXPR_BLOCK)) {
    out.push({ line: yaml.slice(0, m.index).split('\n').length, text: m[1] });
  }
  yaml.split('\n').forEach((l, i) => {
    const m = IF_KEY.exec(l);
    if (!m) return;
    let value = m[1];
    const hash = value.indexOf(' #');
    if (hash >= 0) value = value.slice(0, hash); // trailing YAML comment
    if (value.includes('${{')) return; // already read as a block above
    out.push({ line: i + 1, text: value });
  });
  return out;
}

// --- rules -------------------------------------------------------------------

function pinProblems(yaml) {
  const problems = [];
  for (const { line, ref, comment } of usesLines(yaml)) {
    if (ref.startsWith('./')) continue;
    if (ref.startsWith('docker://')) {
      const at = ref.lastIndexOf('@');
      if (at < 0 || !SHA256.test(ref.slice(at + 1))) problems.push(`line ${line}: docker image ${ref} is not pinned to an @sha256 digest`);
      continue;
    }
    const at = ref.lastIndexOf('@');
    const sha = at < 0 ? '' : ref.slice(at + 1);
    if (!SHA40.test(sha)) problems.push(`line ${line}: uses: ${ref} is not pinned to a 40-hex commit SHA`);
    else if (!comment) problems.push(`line ${line}: uses: ${ref} has no "# <version>" comment after the SHA`);
  }
  return problems;
}

function permissionProblems(yaml) {
  const problems = [];
  if (!hasTopLevelPermissions(yaml)) problems.push('no top-level permissions: block');
  yaml.split('\n').forEach((l, i) => {
    if (/^\s*permissions:\s*(["']?)write-all\1\s*(#.*)?$/.test(l)) problems.push(`line ${i + 1}: permissions: write-all`);
  });
  return problems;
}

function timeoutProblems(yaml) {
  const problems = [];
  for (const job of workflowJobs(yaml)) {
    const key = k => job.body.some(l => new RegExp(`^ {${job.bodyIndent}}${k}:`).test(l));
    const runsOn = job.bodyIndent !== null && key('runs-on');
    const timeout = job.bodyIndent !== null && key('timeout-minutes');
    if (runsOn && !timeout) problems.push(`line ${job.line}: job ${job.name} has runs-on: but no timeout-minutes:`);
  }
  return problems;
}

// A top-level `jobs:` that parses to zero jobs would make the timeout rule vacuous.
function jobsProblems(yaml) {
  if (/^jobs:/m.test(yaml) && workflowJobs(yaml).length === 0) return ['top-level jobs: block parsed to zero jobs, so the timeout rule would pass vacuously'];
  return [];
}

// GitHub's expression grammar has no `!(` production: `!` must be followed by
// an operand and `(` by an operator, so the juxtaposition fails to parse and
// the whole workflow fails validation before creating any job. `! (...)` and
// `(! ...)` parse, which is why only the juxtaposition is flagged.
function expressionProblems(yaml) {
  const problems = [];
  for (const { line, text } of workflowExpressions(yaml)) {
    if (text.includes('!(')) problems.push(`line ${line}: expression uses "!(" — GitHub's expression parser rejects it, the workflow fails validation and creates no jobs; negate with != / || instead`);
  }
  return problems;
}

function workflowProblems(yaml) {
  return [...pinProblems(yaml), ...permissionProblems(yaml), ...jobsProblems(yaml), ...timeoutProblems(yaml), ...expressionProblems(yaml)];
}

// --- fixture self-tests -------------------------------------------------------

const GOOD = `name: CI
on: [push]
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: ./.github/actions/local
      - uses: docker://alpine@sha256:${'a'.repeat(64)}
  reuse:
    uses: hivecommons/infra/.github/workflows/reusable-stale.yml@1416d68a1fd5bd475b96c8ddfcffc8539bfa6b08 # main 2026-09-24
`;

test('fixture: a SHA-pinned, commented, permission-scoped, bounded workflow passes', () => {
  assert.deepEqual(workflowProblems(GOOD), []);
});

test('fixture: a tag ref, a bare SHA without a version comment and an undigested docker image are reported', () => {
  const yaml = GOOD
    .replace('actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1', 'actions/checkout@v7')
    .replace(/reusable-stale\.yml@(\w+) # main 2026-09-24/, 'reusable-stale.yml@$1')
    .replace(/docker:\/\/alpine@sha256:a+/, 'docker://alpine:3.20');
  const p = workflowProblems(yaml).join('\n');
  assert.match(p, /actions\/checkout@v7 is not pinned to a 40-hex commit SHA/);
  assert.match(p, /reusable-stale\.yml@1416d68a\w+ has no "# <version>" comment/);
  assert.match(p, /docker:\/\/alpine:3\.20 is not pinned to an @sha256 digest/);
});

test('fixture: a missing top-level permissions: block, and write-all at either level, are reported', () => {
  assert.deepEqual(permissionProblems(GOOD.replace('permissions:\n  contents: read\n', '')), ['no top-level permissions: block']);
  assert.deepEqual(permissionProblems(GOOD.replace('permissions:\n  contents: read\n', 'permissions: write-all\n')), ['line 3: permissions: write-all']);
  assert.deepEqual(permissionProblems(GOOD.replace('    runs-on: ubuntu-latest\n', '    runs-on: ubuntu-latest\n    permissions: write-all\n')), ['line 8: permissions: write-all']);
});

test('fixture: a job-level permissions: block does not satisfy the top-level rule', () => {
  const yaml = GOOD.replace('permissions:\n  contents: read\n', '').replace('    runs-on: ubuntu-latest\n', '    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n');
  assert.deepEqual(permissionProblems(yaml), ['no top-level permissions: block']);
});

test('fixture: a runner job without timeout-minutes is reported; reusable-workflow jobs are exempt', () => {
  assert.deepEqual(timeoutProblems(GOOD.replace('    timeout-minutes: 5\n', '')), ['line 6: job test has runs-on: but no timeout-minutes:']);
  assert.deepEqual(timeoutProblems(GOOD), []);
});

test('fixture: a quoted uses: ref and a trailing-comment job header are read', () => {
  const yaml = GOOD
    .replace('- uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1', '- uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1" # v7.0.1')
    .replace('  test:\n', '  test: # unit\n');
  assert.deepEqual(workflowProblems(yaml), []);
  assert.equal(workflowJobs(yaml)[0].name, 'test');
});

test('fixture: a 4-space-indented workflow is parsed, and a quoted write-all is reported', () => {
  const y4 = `name: CI
on: [push]
permissions:
    contents: read
jobs:
    # comment before the first job
    test:
        runs-on: ubuntu-latest
        steps:
            - run: echo hi
`;
  assert.equal(workflowJobs(y4)[0].name, 'test');
  assert.deepEqual(timeoutProblems(y4), ['line 7: job test has runs-on: but no timeout-minutes:']);
  assert.deepEqual(timeoutProblems(y4.replace('        steps:', '        timeout-minutes: 5\n        steps:')), []);
  assert.deepEqual(permissionProblems(GOOD.replace('permissions:\n  contents: read\n', 'permissions: "write-all"\n')), ['line 3: permissions: write-all']);
  assert.deepEqual(permissionProblems(GOOD.replace('permissions:\n  contents: read\n', "permissions: 'write-all' # x\n")), ['line 3: permissions: write-all']);
});

test('fixture: a jobs: block that parses to zero jobs is reported', () => {
  assert.match(jobsProblems('permissions: read-all\njobs:\nbuild:\n  runs-on: x\n').join('\n'), /parsed to zero jobs/);
  assert.deepEqual(jobsProblems(GOOD), []);
});

test('fixture: flow-mapped and quoted-key uses: steps, and a commented jobs: header, are read', () => {
  const pinned = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1';
  const flow = GOOD.replace(`- uses: ${pinned}`, `- { uses: actions/checkout@v7, with: { fetch-depth: 1 } }`);
  assert.match(pinProblems(flow).join('\n'), /actions\/checkout@v7 is not pinned/);
  const quoted = GOOD.replace(`- uses: ${pinned}`, `- "uses": actions/checkout@v7`);
  assert.match(pinProblems(quoted).join('\n'), /actions\/checkout@v7 is not pinned/);
  const commented = GOOD.replace('jobs:\n', 'jobs: # all of them\n');
  assert.deepEqual(workflowProblems(commented), []);
  assert.equal(workflowJobs(commented).length, 2);
});

test('fixture: "!(" in a bare if: value and inside a ${{ }} block are reported', () => {
  const bad = GOOD
    .replace('    timeout-minutes: 5\n', "    timeout-minutes: 5\n    if: !(matrix.node-version == 24 && runner.os == 'Linux')\n")
    .replace('      - uses: ./.github/actions/local\n', "      - uses: ./.github/actions/local\n      - run: echo ${{ !(github.event_name == 'push') }}\n");
  const p = expressionProblems(bad).join('\n');
  assert.match(p, /line 9: expression uses "!\("/);
  assert.match(p, /line 13: expression uses "!\(/);
});

test('fixture: the De Morgan negation and the spaced ! ( / (! spellings pass', () => {
  const ok = GOOD
    .replace('    timeout-minutes: 5\n', "    timeout-minutes: 5\n    if: matrix.node-version != 24 || runner.os != 'Linux'\n")
    .replace('      - uses: ./.github/actions/local\n', "      - uses: ./.github/actions/local\n      - run: echo ${{ ! (github.event_name == 'push') && (! matrix.node-version) }}\n");
  assert.deepEqual(workflowProblems(ok), []);
});

test('fixture: a bash !(extglob) in a run: script and a trailing YAML comment are not read as expressions', () => {
  const sh = GOOD.replace('      - uses: ./.github/actions/local\n', "      - uses: ./.github/actions/local\n      - run: |\n          case $x in !(a|b) echo hi;; esac\n");
  assert.deepEqual(expressionProblems(sh), []);
  const commented = GOOD.replace('    timeout-minutes: 5\n', "    timeout-minutes: 5\n    if: matrix.node-version != 24 # not !( this\n");
  assert.deepEqual(expressionProblems(commented), []);
});

// --- live tree ----------------------------------------------------------------

const files = readdirSync(WORKFLOWS).filter(f => /\.ya?ml$/.test(f)).sort();

test('every .github/workflows/*.yml pins uses: to a commented SHA, declares permissions: and bounds runner jobs', () => {
  assert.ok(files.length > 0, 'no workflows found');
  const problems = [];
  for (const f of files) {
    for (const p of workflowProblems(readFileSync(join(WORKFLOWS, f), 'utf8'))) problems.push(`${f}: ${p}`);
  }
  assert.deepEqual(problems, []);
});

test('live tree: the workflow directory contributes uses: lines, so the pin rule actually ran', () => {
  const total = files.reduce((n, f) => n + usesLines(readFileSync(join(WORKFLOWS, f), 'utf8')).length, 0);
  assert.ok(total > 0, 'no uses: lines found under .github/workflows — the pin rule would pass vacuously');
});

test('live tree: the workflow directory contributes if: lines and ${{ }} blocks, so the expression rule actually ran', () => {
  const total = files.reduce((n, f) => n + workflowExpressions(readFileSync(join(WORKFLOWS, f), 'utf8')).length, 0);
  assert.ok(total > 0, 'no if: lines or ${{ }} blocks found under .github/workflows — the expression rule would pass vacuously');
});
