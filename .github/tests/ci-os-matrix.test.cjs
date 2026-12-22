// Run with: node --test .github/tests/ci-os-matrix.test.cjs
//
// Structural gate over .github/workflows/ci.yml: the build-and-test matrix
// must keep exercising macOS alongside Linux (#561). macOS is a documented
// target (the README attach flow opens an iTerm2/Terminal.app window, and the
// store locking and tmux delivery paths behave differently under APFS), yet
// nothing else enforces the OS dimension: a plain node-version matrix still
// runs every job on ubuntu-latest and the workflow stays green, so a
// platform-specific regression would ship undetected again.
//
// Rules, each with a fixture self-test:
//   1. The build-and-test matrix names macos-latest as an `os:` value — in
//      the os: list or an include: entry.
//   2. The same matrix still names ubuntu-latest, so the gate cannot pass
//      vacuously by trading Linux coverage away.
//   3. The matrix entry that carries macos-latest also pins a concrete
//      node-version; an entry that omits it floats on the setup-node default
//      and stops testing the Node range CI claims to test.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const CI_YML = join(__dirname, '../workflows/ci.yml');

// --- parsing -----------------------------------------------------------------

// The body lines of one job (indentation derived from the file), or null when
// the job is absent. Same line-based approach as workflow-hardening.test.cjs:
// the repo has no YAML parser dependency and these files stay plain node.
function jobBody(yaml, job) {
  const lines = yaml.split('\n');
  const header = lines.findIndex(l => new RegExp(`^  ${job}:\\s*(?:#.*)?$`).test(l));
  if (header < 0) return null;
  const body = [];
  for (let i = header + 1; i < lines.length; i++) {
    // The job ends at the next top-level key (a line with no indentation).
    if (/^\S/.test(lines[i])) break;
    body.push(lines[i]);
  }
  return body;
}

// The lines of the `matrix:` block inside a job body, or [] when absent.
function matrixLines(body) {
  const start = body.findIndex(l => /^\s*matrix:\s*(?:#.*)?$/.test(l));
  if (start < 0) return [];
  const indent = /^ */.exec(body[start])[0].length;
  const out = [];
  for (let i = start + 1; i < body.length; i++) {
    if (/^\S/.test(body[i])) break;
    const line = body[i];
    // Deeper or equal indentation belongs to the matrix block; the first
    // line at a shallower indent (steps:, uses:, ...) ends it.
    const lineIndent = /^ */.exec(line)[0].length;
    if (/\S/.test(line) && lineIndent <= indent && !/^\s*#/.test(line)) break;
    out.push(line);
  }
  return out;
}

// Every `os:` value in a matrix block: `os: [a, b]` lists, `- os: x` include
// entries and plain `os: x` mappings all count.
function osValues(matrix) {
  const out = [];
  for (const line of matrix) {
    const m = /^\s*(?:-\s+)?os:\s*(.*)$/.exec(line);
    if (!m) continue;
    const rest = m[1].replace(/#.*$/, '').trim();
    if (rest.startsWith('[')) {
      for (const v of rest.slice(1, rest.indexOf(']')).split(',')) {
        const t = v.trim().replace(/^["']|["']$/g, '');
        if (t) out.push(t);
      }
    } else if (rest) {
      out.push(rest.replace(/^["']|["']$/g, ''));
    }
  }
  return out;
}

// The include stanza (its lines) whose os: value is `os`, or null.
function includeStanza(matrix, os) {
  const idx = matrix.findIndex(l => new RegExp(`^\\s*-\\s+os:\\s*["']?${os}["']?\\s*(?:#.*)?$`).test(l));
  if (idx < 0) return null;
  // The stanza header indent comes from the `- os:` line; a following line at
  // that indent starting with `- ` (next entry) or shallower ends it.
  const indent = /^ */.exec(matrix[idx])[0].length;
  const stanza = [matrix[idx]];
  for (let i = idx + 1; i < matrix.length; i++) {
    const line = matrix[i];
    const lineIndent = /^ */.exec(line)[0].length;
    if (/\S/.test(line) && (lineIndent < indent || (lineIndent === indent && /^\s*- /.test(line)))) break;
    stanza.push(line);
  }
  return stanza;
}

function stanzaPinsNodeVersion(stanza) {
  return stanza !== null && stanza.some(l => /^\s*node-version:\s*\S/.test(l));
}

// --- rules -------------------------------------------------------------------

function osProblems(yaml) {
  const problems = [];
  const body = jobBody(yaml, 'build-and-test');
  if (body === null) return ['no build-and-test job found'];
  const matrix = matrixLines(body);
  if (matrix.length === 0) return ['build-and-test has no matrix: block'];
  const os = osValues(matrix);
  if (!os.includes('macos-latest')) problems.push('build-and-test matrix never runs on macos-latest; macOS is a documented target (#561)');
  if (!os.includes('ubuntu-latest')) problems.push('build-and-test matrix no longer runs on ubuntu-latest');
  if (!problems.length && !stanzaPinsNodeVersion(includeStanza(matrix, 'macos-latest'))) {
    problems.push('the macos-latest matrix entry does not pin a node-version');
  }
  return problems;
}

// --- fixture self-tests -------------------------------------------------------

const GOOD = `name: CI
on: [push]
permissions:
  contents: read
jobs:
  build-and-test:
    runs-on: \${{ matrix.os }}
    timeout-minutes: 10
    strategy:
      fail-fast: false
      matrix:
        node-version: [20, 22, 24, 26]
        os: [ubuntu-latest]
        include:
          - os: macos-latest
            node-version: 24
    steps:
      - run: echo hi
  other:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - run: echo hi
`;

test('fixture: an os list plus a pinned macOS include entry passes', () => {
  assert.deepEqual(osProblems(GOOD), []);
});

test('fixture: dropping the macOS include entry is reported', () => {
  const yaml = GOOD.replace(`        include:\n          - os: macos-latest\n            node-version: 24\n`, '');
  assert.deepEqual(osProblems(yaml), ['build-and-test matrix never runs on macos-latest; macOS is a documented target (#561)']);
});

test('fixture: trading ubuntu-latest away for macOS-only coverage is reported', () => {
  const yaml = GOOD.replace('os: [ubuntu-latest]', 'os: [macos-latest]').replace(/ {2}include:\n {4}- os: macos-latest\n {6}node-version: 24\n/, '');
  assert.deepEqual(osProblems(yaml), ['build-and-test matrix no longer runs on ubuntu-latest']);
});

test('fixture: a macOS include entry without a pinned node-version is reported', () => {
  const yaml = GOOD.replace('            node-version: 24\n', '');
  assert.deepEqual(osProblems(yaml), ['the macos-latest matrix entry does not pin a node-version']);
});

test('fixture: a matrix with no os dimension at all is reported', () => {
  const yaml = GOOD.replace(`        os: [ubuntu-latest]\n        include:\n          - os: macos-latest\n            node-version: 24\n`, '');
  assert.match(osProblems(yaml).join('\n'), /never runs on macos-latest/);
});

test('fixture: a missing job or matrix block is reported, not silently skipped', () => {
  assert.deepEqual(osProblems('permissions:\n  contents: read\njobs:\n  other:\n    runs-on: ubuntu-latest\n'), ['no build-and-test job found']);
  assert.deepEqual(osProblems('permissions:\n  contents: read\njobs:\n  build-and-test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n'), ['build-and-test has no matrix: block']);
});

// --- live tree ----------------------------------------------------------------

test('ci.yml keeps macOS and Linux coverage in the build-and-test matrix', () => {
  assert.deepEqual(osProblems(readFileSync(CI_YML, 'utf8')), []);
});
