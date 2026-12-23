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
//   4. The job declares a `name:` that renders "build-and-test (<node>)" for
//      every ubuntu-latest entry and something else for the macOS entry. Branch
//      protection on main matches those Linux names exactly; a renamed check
//      never reports, so every PR stays blocked with all of its checks green.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const CI_YML = join(__dirname, '../workflows/ci.yml');

// The build-and-test checks branch protection on main requires. Changing this
// list means changing the branch protection setting in step with it.
const REQUIRED_CHECKS = [
  'build-and-test (20)',
  'build-and-test (22)',
  'build-and-test (24)',
  'build-and-test (26)',
];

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
    // The job ends at the next job header or top-level key.
    if (/^ {0,2}[^\s#]/.test(lines[i])) break;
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

// The entries the matrix expands to: node-version x os, plus the macOS include.
function matrixEntries(matrix) {
  const list = key => {
    const line = matrix.find(l => new RegExp(`^\\s*${key}:\\s*\\[`).test(l));
    if (!line) return [];
    return line.slice(line.indexOf('[') + 1, line.indexOf(']')).split(',')
      .map(v => v.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
  };
  const entries = list('os').flatMap(os => list('node-version').map(node => ({ os, 'node-version': node })));
  const pin = (includeStanza(matrix, 'macos-latest') || [])
    .map(l => /^\s*node-version:\s*["']?([^\s"'#]+)/.exec(l)).find(Boolean);
  if (pin) entries.push({ os: 'macos-latest', 'node-version': pin[1] });
  return entries;
}

// The job-level `name:` value, or null when the job declares none.
function jobName(body) {
  const line = body.find(l => /^ {4}name:\s*\S/.test(l));
  return line ? line.replace(/^ {4}name:\s*/, '').replace(/\s+#.*$/, '').trim().replace(/^(["'])(.*)\1$/, '$2') : null;
}

// Renders the `${{ }}` parts of a job name for one matrix entry. Supports the
// subset a job name needs: matrix.<key>, 'literals', ==, !=, &&, ||, parentheses
// and format(). Anything else throws, so an unreadable name fails the gate.
function renderName(name, entry) {
  const format = (template, ...args) => template.replace(/\{(\d+)\}/g, (_, i) => String(args[i]));
  return name.replace(/\$\{\{(.*?)\}\}/g, (_, expr) => {
    const token = /\s*(?:matrix\.([\w-]+)|'([^']*)'|(==|!=|&&|\|\||[(),]|format\b))\s*/y;
    let js = '';
    while (token.lastIndex < expr.length) {
      const at = token.lastIndex;
      const m = token.exec(expr);
      if (!m) throw new Error(`unsupported expression in job name: ${expr.slice(at).trim()}`);
      if (m[1] !== undefined) js += JSON.stringify(entry[m[1]] ?? '');
      else if (m[2] !== undefined) js += JSON.stringify(m[2]);
      else js += ` ${m[3]} `;
    }
    return String(new Function('format', `return (${js});`)(format));
  });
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

// The check each matrix entry reports as. The job must declare a name.
function renderedChecks(yaml) {
  const body = jobBody(yaml, 'build-and-test');
  const name = jobName(body);
  return matrixEntries(matrixLines(body))
    .map(e => ({ os: e.os, node: e['node-version'], name: renderName(name, e) }));
}

function nameProblems(yaml) {
  const body = jobBody(yaml, 'build-and-test');
  if (body === null) return ['no build-and-test job found'];
  if (jobName(body) === null) return ['build-and-test declares no name:, so the os key leaks into the required check names'];
  const checks = renderedChecks(yaml);
  const linux = checks.filter(c => c.os === 'ubuntu-latest');
  if (linux.length === 0) return ['build-and-test has no ubuntu-latest matrix entries to name'];
  const problems = [];
  for (const c of linux) {
    const want = `build-and-test (${c.node})`;
    if (c.name !== want) problems.push(`the ubuntu-latest entry for Node ${c.node} reports as "${c.name}", not the required "${want}"`);
  }
  const linuxNames = new Set(linux.map(c => c.name));
  for (const c of checks) {
    if (c.os !== 'ubuntu-latest' && linuxNames.has(c.name)) problems.push(`the ${c.os} entry reuses the Linux check name "${c.name}"`);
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
    name: build-and-test (\${{ matrix.os == 'ubuntu-latest' && matrix.node-version || format('macos, {0}', matrix.node-version) }})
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

const withName = name => GOOD.replace(/^ {4}name: build-and-test .*\n/m, name === null ? '' : `    name: ${name}\n`);

test('fixture: a name that keeps the os out of the Linux checks passes', () => {
  assert.deepEqual(nameProblems(GOOD), []);
  assert.deepEqual(renderedChecks(GOOD).map(c => c.name), [...REQUIRED_CHECKS, 'build-and-test (macos, 24)']);
});

test('fixture: a build-and-test job with no name is reported, even when a later job has one', () => {
  const yaml = withName(null).replace('  other:\n', '  other:\n    name: build-and-test (${{ matrix.node-version }})\n');
  assert.deepEqual(nameProblems(yaml), ['build-and-test declares no name:, so the os key leaks into the required check names']);
});

test('fixture: a name that adds the os to the Linux checks is reported per entry', () => {
  const problems = nameProblems(withName('build-and-test (${{ matrix.node-version }}, ${{ matrix.os }})'));
  assert.equal(problems.length, REQUIRED_CHECKS.length);
  assert.equal(problems[0], 'the ubuntu-latest entry for Node 20 reports as "build-and-test (20, ubuntu-latest)", not the required "build-and-test (20)"');
});

test('fixture: a macOS entry sharing a required Linux check name is reported', () => {
  assert.deepEqual(nameProblems(withName('build-and-test (${{ matrix.node-version }})')), ['the macos-latest entry reuses the Linux check name "build-and-test (24)"']);
});

test('fixture: a name expression the gate cannot read fails instead of passing', () => {
  assert.throws(() => nameProblems(withName('build-and-test (${{ github.ref }})')), /unsupported expression in job name/);
});

// --- live tree ----------------------------------------------------------------

test('ci.yml keeps macOS and Linux coverage in the build-and-test matrix', () => {
  assert.deepEqual(osProblems(readFileSync(CI_YML, 'utf8')), []);
});

test('ci.yml reports the Linux jobs under exactly the check names branch protection requires', () => {
  const yaml = readFileSync(CI_YML, 'utf8');
  assert.deepEqual(nameProblems(yaml), []);
  assert.deepEqual(renderedChecks(yaml).filter(c => c.os === 'ubuntu-latest').map(c => c.name), REQUIRED_CHECKS);
});
