// Run with: node --test .github/tests/label-helper-gate.test.cjs
//
// The label helper delegates to a reusable workflow that applies labels
// (/help-wanted, /good-first-issue, /hacktober-fest) on the commenter's
// command without checking the commenter's permissions (#632). This test
// keeps the gate this repository puts in front of that delegation: the job
// may only run for commenters whose author_association is on the elevated
// allowlist. A regression that drops the gate, reads another field, or turns
// the allowlist into a blocklist fails here.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const WORKFLOW = readFileSync(join(__dirname, '../workflows/label-helper.yml'), 'utf8');

// The body of a top-level job: the `<name>:` key at indent 2 up to the next
// key at indent 2 or a non-indented line.
function jobBody(name) {
  const lines = WORKFLOW.split('\n');
  const start = lines.findIndex(line => new RegExp(`^  ${name}:`).test(line));
  assert.notEqual(start, -1, `job ${name} not found in label-helper.yml`);
  const body = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (!/^ /.test(lines[i]) || /^  [A-Za-z0-9_.-]+:/.test(lines[i])) break;
    body.push(lines[i]);
  }
  return body.join('\n');
}

// The `if:` value of the job, ignoring any comment lines around it.
function jobIf(name) {
  const match = /(^|\n)\s*if:\s*(.+)/.exec(jobBody(name));
  assert.ok(match, `job ${name} has no if: gate`);
  return match[2].replace(/\s+#.*$/, '').trim();
}

test('the label-helper job runs only for elevated commenters', () => {
  const condition = jobIf('label-helper');

  assert.match(
    condition,
    /github\.event\.comment\.author_association/,
    'the gate must read the comment author_association, not another field',
  );

  // An allowlist, never a blocklist: `!contains(...)` would let every other
  // association through and re-open the hole.
  assert.doesNotMatch(
    condition,
    /!\s*contains/,
    'the gate must be an allowlist of elevated associations, not a blocklist',
  );

  const list = /fromJSON\('(\[.*?\])'\)/.exec(condition);
  assert.ok(list, 'the gate must compare against a fromJSON allowlist');
  const allowed = JSON.parse(list[1]);
  assert.deepEqual(
    [...allowed].sort(),
    ['COLLABORATOR', 'CONTRIBUTOR', 'MEMBER', 'OWNER'],
    'the allowlist must be exactly the elevated associations from #632',
  );
});
