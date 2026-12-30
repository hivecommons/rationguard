#!/usr/bin/env node
// Combine the nightly shards' Stryker reports into one whole-tree mutation
// score (#625). Each shard mutates only its own files, so every shard report
// and per-shard summary carries a per-shard score only; the 1.0
// mutation-score criterion is agreed against the whole tree (ROADMAP.md), and
// the nightly run records that number so consecutive healthy nightlies leave
// the record the floor (`thresholds.break`) is later set against.
//
// Advisory only, like the per-shard summary: a score value never fails
// anything. A report that cannot be read is a wiring bug, not a verdict, and
// does exit 1 — the same way the `unmeasured` job treats a shard that
// produced no report.
//
// Usage: node .github/scripts/mutation-whole-tree.cjs <report.json> [<report.json> ...]
// The nightly workflow passes one report per shard, shell-globbed from the
// downloaded `mutation-report-*` artifacts.
const { readFileSync } = require('node:fs');
const { score } = require('./mutation-summary.cjs');

function mutantsOf(report) {
  return Object.values(report.files || {}).flatMap(file => file.mutants || []);
}

// One score() entry per report (the shard's own score), plus the totals the
// whole-tree score is computed from.
function combine(reports) {
  const per = reports.map(report => score(mutantsOf(report)));
  const detected = per.reduce((n, s) => n + s.detected, 0);
  const undetected = per.reduce((n, s) => n + s.undetected, 0);
  const valid = detected + undetected;
  return { per, detected, undetected, valid, score: valid === 0 ? null : (detected / valid) * 100 };
}

function fmt(value) {
  return value === null ? 'n/a' : `${value.toFixed(2)}%`;
}

// `mutation-report-<shard>/reports/mutation/mutation.json` (the download path
// of a shard artifact) labels the row by shard; any other path labels itself.
function shardLabel(path) {
  const m = /mutation-report-([^/]+)\//.exec(String(path).replaceAll('\\', '/'));
  return m ? m[1] : path;
}

function render(labels, combined) {
  const lines = ['### Whole-tree mutation score (advisory)', ''];
  lines.push(`**Whole-tree mutation score: ${fmt(combined.score)}** (${combined.detected} detected / ${combined.valid} valid mutants across ${combined.per.length} shard reports). Report-only; this never fails CI.`, '');
  if (combined.per.length > 0) {
    lines.push('| Shard | Score | Detected | Valid |', '| --- | --- | --- | --- |');
    labels.forEach((label, i) => {
      const s = combined.per[i];
      lines.push(`| ${label} | ${fmt(s.score)} | ${s.detected} | ${s.valid} |`);
    });
  }
  return lines.join('\n') + '\n';
}

function main(argv, out = process.stdout) {
  if (argv.length === 0) {
    out.write('Usage: node .github/scripts/mutation-whole-tree.cjs <report.json> [<report.json> ...]\n');
    process.exitCode = 1;
    return;
  }
  const reports = [];
  const labels = [];
  for (const path of argv) {
    let report;
    try {
      report = JSON.parse(readFileSync(path, 'utf8'));
    } catch (err) {
      out.write(`Could not read shard report ${path}: ${err.message}\n`);
      process.exitCode = 1;
      return;
    }
    reports.push(report);
    labels.push(shardLabel(path));
  }
  out.write(render(labels, combine(reports)));
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { combine, render, main };
