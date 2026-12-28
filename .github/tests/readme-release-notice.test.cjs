// Run with: node --test .github/tests/readme-release-notice.test.cjs
//
// The README tells users to install the published release and then
// describes `main`. Two of the three instances behind issue #611 were
// README sentences silently wrong for the published package: a
// `rationguard hook` registration that 0.16.0 treats as text to check
// (prints `✓ Clean`, exits 0, guard off), and a control-socket delivery
// guard 0.16.0 does not have, so `--rebuttal=send` could type into an
// unrelated tmux session of the same name. docs-cli-surface.test.cjs pins
// the docs to main's source, so it cannot catch that class. While
// CHANGELOG.md carries entries under `## Unreleased`, the README's Install
// section must name the package.json version, say `main` is ahead of it
// and link the changelog — this catches the missing banner, not each
// individual sentence.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const repoRoot = join(__dirname, '../..');
const read = rel => readFileSync(join(repoRoot, rel), 'utf8');

// The `## Unreleased` section body, up to the next `## ` heading. A missing
// heading returns null: the gate is off, and the changelog-guard CI job
// owns the changelog's structure.
function unreleasedBody(changelog) {
  const match = changelog.match(/^## Unreleased[^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m);
  return match ? match[1] : null;
}

// Entries are section content beyond subsection headings: a release moves
// the bullets out and leaves only headings (or nothing) behind.
function hasUnreleasedEntries(body) {
  return body.split('\n').some(line => line.trim() !== '' && !/^#{1,6}\s/.test(line));
}

// The body of a `## <heading>` section, up to the next `## ` heading.
function sectionBody(markdown, heading) {
  const pattern = new RegExp(`^## ${heading}\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm');
  const match = markdown.match(pattern);
  return match ? match[1] : null;
}

// What the Install note must carry while unreleased entries exist. Returns
// a list of human-readable problems; empty means the gate holds.
function releaseNoticeProblems({ changelog, readme, version }) {
  const body = unreleasedBody(changelog);
  if (body === null || !hasUnreleasedEntries(body)) return [];
  const install = sectionBody(readme, 'Install');
  if (install === null) {
    return ['README.md has no `## Install` section to carry the release note in'];
  }
  const problems = [];
  const escapedVersion = version.replace(/\./g, '\\.');
  if (!new RegExp(`\\b${escapedVersion}\\b`).test(install)) {
    problems.push(`the Install section does not name the published version (${version})`);
  }
  // "`main` ... ahead" within one sentence's reach, either order.
  if (!/(`main`|main's)[\s\S]{0,120}\bahead\b|\bahead\b[\s\S]{0,120}(`main`|main's)/.test(install)) {
    problems.push('the Install section does not say `main` is ahead of the published release');
  }
  if (!/\]\(CHANGELOG\.md/.test(install)) {
    problems.push('the Install section does not link CHANGELOG.md');
  }
  return problems;
}

test('while CHANGELOG.md carries unreleased entries, README.md carries the release note', () => {
  const version = JSON.parse(read('package.json')).version;
  assert.match(version, /^\d+\.\d+\.\d+$/, 'package.json version must be a plain semver');
  assert.deepEqual(
    releaseNoticeProblems({ changelog: read('CHANGELOG.md'), readme: read('README.md'), version }),
    [],
    'README.md Install section must name the published version, say main is ahead of it, and link the changelog while changes are unreleased',
  );
});

const CHANGELOG_WITH_ENTRIES = [
  '# Changelog',
  '',
  '## Unreleased',
  '',
  '### Fixed',
  '',
  '- Something (#1).',
  '',
  '## 1.2.3 - 2026-01-01',
  '',
  '- Initial.',
  '',
].join('\n');

const CHANGELOG_EMPTY = [
  '# Changelog',
  '',
  '## Unreleased',
  '',
  '## 1.2.3 - 2026-01-01',
  '',
  '- Initial.',
  '',
].join('\n');

const README_WITH_NOTE = [
  '# Package',
  '',
  '## Install',
  '',
  '```bash',
  'npm install -g package',
  '```',
  '',
  '`npm install` gives you the published release, **1.2.3**. This README',
  'describes `main`, which is ahead of the published release: behaviour still',
  'under [Unreleased](CHANGELOG.md) in the changelog is not in 1.2.3.',
  '',
  '## Usage',
  '',
  'Use it.',
  '',
].join('\n');

test('an empty `## Unreleased` section turns the gate off', () => {
  // No note at all: nothing is unreleased, so nothing can be wrong for the
  // published release.
  const readme = '# Package\n\n## Install\n\n```bash\nnpm install -g package\n```\n';
  assert.deepEqual(releaseNoticeProblems({ changelog: CHANGELOG_EMPTY, readme, version: '1.2.3' }), []);
});

test('a missing Install section fails while entries are unreleased', () => {
  const readme = '# Package\n\n## Usage\n\nUse it.\n';
  const problems = releaseNoticeProblems({ changelog: CHANGELOG_WITH_ENTRIES, readme, version: '1.2.3' });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /no `## Install` section/);
});

test('a missing note fails while entries are unreleased', () => {
  const readme = '# Package\n\n## Install\n\n```bash\nnpm install -g package\n```\n';
  const problems = releaseNoticeProblems({ changelog: CHANGELOG_WITH_ENTRIES, readme, version: '1.2.3' });
  assert.equal(problems.length, 3);
  assert.match(problems[0], /does not name the published version/);
  assert.match(problems[1], /does not say `main` is ahead/);
  assert.match(problems[2], /does not link CHANGELOG\.md/);
});

test('a note naming a version other than package.json fails', () => {
  const readme = README_WITH_NOTE.replaceAll('1.2.3', '1.2.2');
  const problems = releaseNoticeProblems({ changelog: CHANGELOG_WITH_ENTRIES, readme, version: '1.2.3' });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /does not name the published version \(1\.2\.3\)/);
});

test('a note that does not say main is ahead fails', () => {
  const readme = README_WITH_NOTE
    .replace('describes `main`, which is ahead of the published release', 'describes the current development branch');
  const problems = releaseNoticeProblems({ changelog: CHANGELOG_WITH_ENTRIES, readme, version: '1.2.3' });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /does not say `main` is ahead/);
});

test('a note without a changelog link fails', () => {
  const readme = README_WITH_NOTE.replace('[Unreleased](CHANGELOG.md)', 'Unreleased');
  const problems = releaseNoticeProblems({ changelog: CHANGELOG_WITH_ENTRIES, readme, version: '1.2.3' });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /does not link CHANGELOG\.md/);
});

test('a note outside the Install section does not satisfy the gate', () => {
  // "Near Install" is part of the rule: a caveat buried three screens below
  // the install command is what the #605 hand-written fix already was.
  const readme = [
    '# Package',
    '',
    '## Install',
    '',
    '```bash',
    'npm install -g package',
    '```',
    '',
    '## Usage',
    '',
    '`npm install` gives you the published release, **1.2.3**. This README',
    'describes `main`, which is ahead of the published release: behaviour still',
    'under [Unreleased](CHANGELOG.md) in the changelog is not in 1.2.3.',
    '',
  ].join('\n');
  const problems = releaseNoticeProblems({ changelog: CHANGELOG_WITH_ENTRIES, readme, version: '1.2.3' });
  assert.equal(problems.length, 3);
});

test('a valid note passes', () => {
  assert.deepEqual(
    releaseNoticeProblems({ changelog: CHANGELOG_WITH_ENTRIES, readme: README_WITH_NOTE, version: '1.2.3' }),
    [],
  );
});
