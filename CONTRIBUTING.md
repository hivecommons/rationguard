# Contributing to rationguard

Thanks for helping improve rationguard. This project follows the Hive Commons contribution conventions used across the organization.

See [ROADMAP.md](ROADMAP.md) for the 1.0 exit criteria, supported-CLI matrix and detection-pattern contribution policy.

## Finding something to work on

- Browse [`good first issue`](https://github.com/hivecommons/rationguard/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) for small, well-scoped tasks, or [`help wanted`](https://github.com/hivecommons/rationguard/issues?q=is%3Aissue+is%3Aopen+label%3A%22help+wanted%22) for work maintainers would welcome help with.
- rationguard flagged text that isn't an excuse, missed one that is, or you want a new default excuse? Use the [excuse pattern report form](https://github.com/hivecommons/rationguard/issues/new?template=excuse_pattern.yml) (`.github/ISSUE_TEMPLATE/excuse_pattern.yml`). To send the pattern change yourself, follow the [detection-pattern contribution policy](ROADMAP.md#detection-pattern-contribution-policy).
- Have an idea for a new feature? Use the [feature request form](https://github.com/hivecommons/rationguard/issues/new?template=feature_request.yml) (`.github/ISSUE_TEMPLATE/feature_request.yml`).
- Ask setup and contributor questions on [Discord](https://hivecommons.dev/discord).
- Meet the maintainers at the biweekly [Hive Commons community meeting](https://docs.hivecommons.dev/docs/community/meetings).

## Local setup

Prerequisites:

- Node.js 20 or newer
- npm

Install dependencies and build from source:

```bash
npm ci
npm run build
```

Run the standard checks before opening a PR:

```bash
npm run lint
npm run build
npm test
```

CI also enforces a coverage gate (99% lines / 95% branches / 100% functions)
on top of `npm test`. Check it locally before pushing:

```bash
npm run test:coverage
```

The gate measures every compiled module under `dist/`, loaded or not:
`--test-coverage-include-all` reports never-loaded modules as 0% coverage, so
a module no test executes fails the gate instead of silently vanishing from
the report.

`dist/cli.js` is never imported in-process — the CLI suites (`src/cli.test.ts`,
`src/cli_watch.test.ts`, `src/cli_attach.test.ts`) run the CLI as
subprocesses — yet its execution counts. Node's test runner collects coverage
through the `NODE_V8_COVERAGE` directory it sets in every test-file process,
and the spawn helpers in `src/cli_support.test.ts` pass `...process.env` on to
the CLI, so each subprocess writes V8 coverage into the same directory the
runner aggregates. Keep that
env inheritance when adding spawn helpers: building a minimal env for the
child drops the CLI's coverage (the 0% fallback above then fails the gate
loudly, which is the point).

`--test-coverage-include-all` requires Node >= 24.23; CI enforces the gate on
the Node 24 matrix leg.

An advisory mutation-testing report (Stryker, configured in
`stryker.config.json`) shows which mutants the tests do not catch, which line
coverage alone cannot. It never blocks CI, though a nightly or manually
dispatched run fails when a shard produced no report. The run also carries the
1.0 mutation-score floor (#625): `thresholds.break` is set to 88, a few points
under the whole-tree score three consecutive healthy nightlies recorded
(91.99–92.41%), so a run whose mutation score is under 88 exits non-zero. A
full local run mutates the whole tree at that score; the nightly's per-shard
runs each compare their own shard score against the same floor, and a shard
under it exits non-zero without failing the advisory nightly (its reports are
written before the verdict). Run it locally with:

```bash
npm run test:mutation
npm run test:mutation:summary   # Markdown score + surviving mutants per file
```

The summary script (`.github/scripts/mutation-summary.cjs`) renders
`reports/mutation/mutation.json` as the job summary / sticky PR comment used by
the advisory mutation workflow, and always exits 0.

Each nightly shard report covers only the files that shard mutated, so the
nightly also records one whole-tree score per complete run — the number the
1.0 mutation-score criterion floors against ([ROADMAP.md](ROADMAP.md), #625).
`npm run test:mutation:whole-tree -- <report.json> [<report.json> …]`
(`.github/scripts/mutation-whole-tree.cjs`) combines shard reports into that
single score; it lands in the nightly run's summary and never fails on the
score itself.

CI also runs a real-tmux end-to-end job (`watch-attach-e2e`) for the watch and
attach paths, which the stub-based unit suite cannot cover alone: it installs
tmux on the runner and runs `.github/scripts/e2e-tmux.sh` against a private
tmux server (its socket lives in an isolated `TMUX_TMPDIR`, so an ambient
server is never touched). The script checks that watch detects a phrase
streamed by a real pane through the pinned pluk pipe-pane wiring and delivers
the rebuttal via pluk-send, that the tmux send-keys fallback lands the
rebuttal in the real pane when pluk-send fails, that attach creates the
session, wires the pipe-pane, spawns the watcher and shuts down cleanly on
SIGINT, and that `attach --cli=codex --dangerous` starts the agent with
codex's `--full-auto` while its watcher still detects the phrase (the codex
first-class row of the
[supported-CLI matrix](ROADMAP.md#supported-cli-matrix)). It is the job's
script rather than part of `npm test`, which stays
stub-based and tmux-free; to run it locally you need tmux and a build first:

```bash
npm run build
.github/scripts/e2e-tmux.sh
```

CI additionally runs a workflow regression suite (`.github/tests/*.test.cjs`)
that executes the real `run:` scripts from the release, publish, changelog-guard
and tarball-guard workflows against fixture repositories, and checks that every
workflow pins `uses:` to a commented commit SHA, declares a top-level
`permissions:` block and bounds runner jobs with `timeout-minutes`, and that the CI
build-and-test matrix keeps exercising macOS alongside Linux while its Linux jobs
keep the exact check names branch protection requires (`build-and-test (24)` and
so on; the macOS job reports as `build-and-test (macos, 24)`). It also
pins the issue forms under `.github/ISSUE_TEMPLATE/` to the CLI surface: the
subcommand and `--cli` dropdowns are checked against `src/cli.ts`, the excuse
category dropdown against `ExcuseCategory` in `src/types.ts`, and the linked
README headings against `README.md`, and the starter-issue, issue-form and
community links in this guide must stay in place. Every `rationguard <command> --flag`
shown in code in `README.md`, `CONTRIBUTING.md`, `SECURITY.md` and
`runbooks/*.md` is likewise checked against the subcommands `main()`
dispatches and the flags the three CLI source files (`src/cli.ts`,
`src/cli_records.ts`, `src/cli_session.ts`) read, and the help text must list the
same flags. The supported-CLI matrix in `ROADMAP.md` and the `--dangerous`
table in `README.md` are checked against the `--cli` values in the help text
and the flag mapping in the installed `@hivecommons/pluk`. Every `watch`
diagnostics counter in `emptyWatcherStats()` and every `DeliveryFailureReason`
must be named in `runbooks/watch-session-degraded.md`, and every event name
passed to `logEvent()` must be named in some runbook. While `CHANGELOG.md`
carries entries under `## Unreleased`, the README's Install section must also
name the `package.json` version, say `main` is ahead of it and link the
changelog, so the docs cannot describe unreleased behaviour as published
without telling the reader. Run it whenever you touch anything under
`.github/`, the `files` field in `package.json`, the subcommands, flags or
`--cli` values in `src/cli.ts`, `src/cli_records.ts` or `src/cli_session.ts`,
`ExcuseCategory` in `src/types.ts`, a README
heading, the `--dangerous` table or supported-CLI matrix, the `@hivecommons/pluk`
version, a CLI invocation in the docs or runbooks, or a diagnostics counter,
delivery failure reason or `logEvent()` name:

```bash
npm run test:workflows
```

The package ships compiled files from `dist/`, but `dist/` is generated and intentionally not committed. `npm publish` runs `npm run build` through `prepublishOnly`.

## Releases

Prepare a release PR against `main` that bumps the version in both `package.json`
and `package-lock.json` (for example, `npm version 0.12.0 --no-git-tag-version`)
and moves the `## Unreleased` entries into a nonempty `## 0.12.0 - YYYY-MM-DD`
section in `CHANGELOG.md`, leaving an empty `## Unreleased` section for future changes.

On merge, Auto Release creates the missing `v<version>` tag at that commit and
explicitly dispatches Publish on the tag. An existing tag or a missing/empty
changelog section is a no-op. Publish checks the version, main ancestry and
changelog, then runs lint, build and tests before publishing to npm with provenance.
Manual `v*` tag pushes remain supported.

If tagging succeeds but dispatch fails, do not delete or move the tag: a maintainer
can retry with `gh workflow run publish.yml --ref refs/tags/v0.12.0`. Auto Release
skips existing tags, so rerunning it will not retry publishing. Before retrying a
failed Publish run, check whether npm already published that version; if so,
retry only the failed GitHub release job rather than republishing.

Publishing authenticates with [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers)
(OIDC) instead of a stored token: the `publish` job runs in the `npm` GitHub Environment with
`id-token: write`, upgrades npm to ≥ 11.5.1, and runs `npm publish --provenance --access public`
with no `NODE_AUTH_TOKEN`. The package on npmjs.com must have a Trusted Publisher configured for
GitHub Actions with organization `hivecommons`, repository `rationguard`, workflow `publish.yml`
and environment `npm` (equivalently: `npm trust github @hivecommons/rationguard --repo hivecommons/rationguard --file publish.yml --env npm --allow-publish`).
Do not add an `NPM_TOKEN`/`NODE_AUTH_TOKEN` to the publish job — npm rejects OIDC publishes when a
token is also present.

## Development notes

- Source lives under `src/` and is TypeScript ESM.
- CI also smoke-tests the built CLI with `node dist/cli.js help`; run it after building to check the compiled entry point starts.
- Add or update tests for behavior changes. Tests compile to `dist/` and are discovered with `node --test dist/*.test.js`.
- Keep changes focused: security fixes, behavior changes, docs, and refactors should be separate PRs when practical.
- Do not commit secrets, local credentials, generated `dist/` output, or machine-specific files.

## Commits and DCO

All commits must be signed off for the Developer Certificate of Origin (DCO):

```bash
git commit -s
```

This adds a `Signed-off-by:` trailer confirming you have the right to contribute the work.

Commit messages must not credit an AI tool, such as an AI co-author line; co-author lines for people are fine. The `ai-credit` check enforces this on every pull request.

## Pull requests

Before submitting:

1. Rebase on the latest `main`.
2. Run `npm run lint`, `npm run build`, and `npm test` (and the coverage-gate
   command from "Local setup" if you touched code paths).
3. Use a clear PR title, preferably with the repository convention: ✨ feature, 🐛 bug fix, 📖 docs, 🌱 infra/tests, or ⚠️ breaking.
4. Link related issues with `Fixes #123` when the PR fully resolves them.

PRs that change shipped code (`src/**/*.ts` other than tests, or `dependencies` in `package.json`) must add a line under `## Unreleased` in `CHANGELOG.md`; CI fails otherwise. Maintainers can apply the `skip-changelog` label to opt a PR out.

Maintainers review PRs for correctness, tests, security impact, and compatibility with the CLI behavior documented in `README.md`.
