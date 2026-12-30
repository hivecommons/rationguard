// Run with: node --test .github/tests/mutation-whole-tree.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const { combine, render, main } = require('../scripts/mutation-whole-tree.cjs');

const SCRIPT = join(__dirname, '../scripts/mutation-whole-tree.cjs');

const mutant = (status, line) => ({
  id: `${status}-${line}`,
  mutatorName: 'ConditionalExpression',
  status,
  replacement: 'true',
  location: { start: { line, column: 1 }, end: { line, column: 5 } },
});

const report = (...mutants) => ({ schemaVersion: '2', files: { 'src/x.ts': { language: 'typescript', source: '', mutants } } });

function run(...args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}

test('combine sums detected and valid mutants across shard reports', () => {
  const combined = combine([report(mutant('Killed', 1), mutant('Survived', 2)), report(mutant('Timeout', 3), mutant('NoCoverage', 4), mutant('Killed', 5))]);
  assert.equal(combined.detected, 3);
  assert.equal(combined.undetected, 2);
  assert.equal(combined.valid, 5);
  assert.equal(combined.score, 60);
  assert.deepEqual(combined.per.map(s => s.valid), [2, 3], 'each report keeps its own shard score');
});

test('combine reports n/a when no shard measured any valid mutant', () => {
  const combined = combine([report(mutant('CompileError', 1)), report()]);
  assert.equal(combined.valid, 0);
  assert.equal(combined.score, null);
});

test('render names the whole-tree score, the shard count and each shard', () => {
  const md = render(['cli', 'check'], combine([report(mutant('Killed', 1), mutant('Survived', 2)), report(mutant('Killed', 3))]));
  assert.match(md, /^### Whole-tree mutation score \(advisory\)\n/);
  assert.match(md, /\*\*Whole-tree mutation score: 66\.67%\*\* \(2 detected \/ 3 valid mutants across 2 shard reports\)/);
  assert.match(md, /never fails CI/);
  assert.match(md, /\| cli \| 50\.00% \| 1 \| 2 \|/);
  assert.match(md, /\| check \| 100\.00% \| 1 \| 1 \|/);
});

test('main writes the report to stdout and exits 0 for readable reports', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mutation-whole-tree-test-'));
  try {
    const good = join(dir, 'mutation.json');
    writeFileSync(good, JSON.stringify(report(mutant('Killed', 1))));
    let res = run(good);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Whole-tree mutation score: 100\.00%/);

    let out = '';
    main([good], { write: text => { out += text; } });
    assert.match(out, /Whole-tree mutation score: 100\.00%/);
    assert.equal(process.exitCode, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('main exits 1 on an unreadable report or no reports at all', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mutation-whole-tree-test-'));
  try {
    const res = run(join(dir, 'missing.json'));
    assert.equal(res.status, 1);
    assert.match(res.stdout, /Could not read shard report/);

    const usage = run();
    assert.equal(usage.status, 1);
    assert.match(usage.stdout, /Usage: /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
