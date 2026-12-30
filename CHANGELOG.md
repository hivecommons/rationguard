# Changelog

All notable changes to this project are documented in this file.

## Unreleased

### Added

- `watch` detections and `rebuttal_delivery` events now share a join key: the `--json` detection record on stdout carries `flush` (the watcher's flush counter — the value `flushCount` reaches in `--diagnostics` once that detection is counted), and each `rebuttal_delivery` stderr event under `--log-format=json` carries the same `flush` plus `match`, the index into that record's `matches` array. The failure `reason` exists only on the stderr event and the match only on the stdout record, and their timestamps do not line up (the detection is stamped before the send loop, each delivery event at send time, up to 10 s later per attempt), so attributing a reason to a match previously meant order-matching two streams with different clocks — guessable with one failed match, ambiguous with several in one detection or two detections flushed close together. Operators and postmortems can now join a `failed` reason to the exact match in the exact detection; the watch runbook documents the join (#657).

### Changed

- The watcher's raw-output flush interval is now overridable through the internal `RATIONGUARD_RAW_OUTPUT_FLUSH_MS` test hook (default 2 s, held between 10 ms and 60 s so a typo cannot spam flushes; a value that is not a positive finite number keeps the default). The two slowest tests in the unit suite run the CLI as real subprocesses that mock timers cannot reach, so each sat out hardcoded waits in wall-clock time — the flush timer on both, and, on the stdin-close one, pluk's 3 s EOF state-flush keep-alive as well (its own `PLUK_STATE_FLUSH_MS` knob, #822): about 5.4 s per suite run, six runs per CI. Both tests now set the hooks and run at roughly their process-spawn floor. Production behavior is unchanged: the default interval and the #579 beforeExit ordering stay as they were (#681).
- The never-send rule for rebuttals (no project-local excuses, the 0.7 confidence floor) now has a single owner: `rebuttalSendEligibility` in `src/learner.ts`, sitting next to `recordSightingIfEligible` the way the auto-learning rule already does. The `watch --rebuttal=send` send loop, its quiet-period suppression counters and the `hook` Stop/AfterAgent challenge filter all consume the gate instead of each re-spelling the checks by hand, so a future change to the send policy (a new excuse `source` kind, a per-excuse opt-out, a reworded floor) can no longer be applied to one surface and miss another — a missed site would previously fail open in the dangerous direction, the hook challenging on text the watcher refuses to send. Behavior is unchanged for every match `check()` can produce (#680).
- The bundled `@hivecommons/pluk` is bumped from 0.14.0 to 0.15.0, and rationguard now uses the helpers that release exports from its package root (`splitShellWords`, `resolveRationguardBin`, `escapeRegex`, `hasControlSocket` and `hasAnyPattern`) instead of importing from pluk's `dist/` or keeping its own copies, so a change to pluk's internal file layout can no longer break `rationguard attach` (#644). rationguard's own behavior is unchanged. From pluk 0.15.0 itself, `attach` on macOS now gives up on opening an iTerm2 or Terminal window after 60 seconds instead of blocking, and warns with the reason when the window cannot be opened.
- Split the 886-line `src/cli.ts` into three modules: `cli_records` (the ANSI helpers and `add`/`list`/`prompt`/`sightings`) and `cli_session` (`attach`/`sessions`/`watch`) alongside the slimmed-down `cli` (help, `check`/`hook`, `main()`); no behaviour change, and the `dist/cli.js` entry point is unchanged. The source-reading guards that walk the CLI source (`src/cli.test.ts`'s flag-matrix tests and `.github/tests/docs-cli-surface.test.cjs`) and the mutation `cli` shard now cover all three files; the issue-form and cli-matrix guards still read `cli.ts` alone, which remains correct because `main()`'s switch and the `HELP` text stayed there (#668).
- The no-double-delivery guard on `pluk-send` failures no longer depends solely on pluk-send's stderr wording, which is not part of pluk's versioned API and already changed shape once (#595): a pluk-send that gave up on its own inner per-command tmux limit is now recognized by its machine-readable exit code (75, `EX_TEMPFAIL`) first, with the existing stderr-shape match kept as a fallback for pluk versions without the code, so a pluk release that rewords the failure line cannot silently re-enable the tmux fallback that would type the rebuttal (plus `Enter`) a second time into the live agent session. The two other pluk-message classifiers take the same shape: `pattern_warn` classification consumes a reason token passed as a second `onWarn` argument before falling back to matching the warning text, and `watch_failed` classification consumes a stable `PLUK_LOG_WAIT_TIMEOUT` error code before falling back to the message prefix, so a reworded pluk warning or subscriber error keeps reporting the real cause to `--log-format=json` consumers instead of degrading to `unrecognized`/`other` (#674).
- `watch` now renders the JSON delivery label and text footer from a per-match `deliveries` outcome stamped by the watcher send loop, instead of re-deriving the skip order in `cmdWatch` (#645).
- `codex` is promoted from Best-effort to First-class in the ROADMAP's supported-CLI matrix, so the 1.0 CLI-coverage criterion now covers a second CLI: the real-tmux e2e job gained a codex phase asserting `attach --cli=codex --dangerous` starts the agent with codex's `--full-auto` (pluk's mapping, checked as the argv the real pane runs) and that the codex-wired watcher still detects a phrase, and the `hook` subcommand is tested against a recorded Codex `Stop` payload fixture (`src/fixtures/codex-stop.json`) whose Codex-specific fields (`model`, `permission_mode`, `turn_id`, …) are proven not to break the challenge (#626).

### Fixed

- A running `watch`/`attach` session now re-reads the excuse stores on every flush, giving the watcher the same freshness contract as the one-shot commands: the watcher previously loaded its excuse set once, in the constructor, so a pattern promoted by `rationguard add` into `~/.rationguard/custom-excuses.json` — or a hand-edited custom or project-local excuse — was detected only by `check`/`hook`/`prompt` runs and by watchers started after the change, while the running guard kept matching a stale snapshot and writing sightings into the very store it never re-read. Promotions and hand edits now apply to a running watcher on its next flush (flushes fire on the 2 s inactivity timer, a full buffer, an idle transition and stop, and loading parses two small JSON files), with no flag, file-format or trust-boundary change: project-local excuses stay detection-only via the `source` tag re-applied at load (#675).
- `watch` detections now carry `seqFirst`/`seqLast`, the pluk event `seq` range of the buffered output that triggered them, and `--json` prints them, so a detection can be traced exactly to the session log lines (#656).
- `add`'s own wording no longer reinforces the auto-promote misconception the #655 reword retired: the `--help` COMMANDS summary line said `add` "auto-promotes after 3" and its runtime progress lines printed "N/3 for auto-promotion" — true of `add`, but shown on the same help screen as the AUTO-LEARNING rule and next to a detection-accumulated `3/3` in `rationguard sightings`, they read as if detections promote on their own. The summary now says `add` promotes the pattern at 3 total sightings and the progress lines count toward that promotion (#655).
- The last places that still framed `recordSighting` as auto-promoting are reworded to the promotion rule the code behaves by, completing the #655 fix: the `src/learner.ts` eligibility comment said `recordSighting` "auto-promotes a pattern into the trusted `~/.rationguard` store", contradicting the count-only rule stated a few lines below in the same comment block; its parallel comment in `src/cli.test.ts` and the README's Auto-Learning intro line ("learns new excuse patterns from your agents over time") carried the same framing. All three now say detections only count toward the threshold and only an explicit `rationguard add` promotes (#655).
- `list --json` and `sightings --json` are now documented where an operator looks for them: both flags have been implemented and tested since the commands shipped, but appeared in neither the README nor their `--help` entries — the only mention was a runbook probe that presumed the flag. The README cheat sheet and Auto-Learning section now show them (plus `sessions --json`, which the README omitted the same way), and the `--help` USAGE block lists `--json` under `list` and `sightings`, and `--json`/`--log-format=json` under `check`, which previously documented them only through the global OUTPUT block and `watch`'s entry. The docs-cli-surface gate now compares the per-command flag sets of `COMMAND_FLAGS` against the flags shown under each command's own header in `--help`, so a per-command omission fails the gate instead of passing whenever the flag name appears anywhere in the help text (#661).
- The `claude` default of `--cli` is now stated where the flag is documented: on both the `attach` and `watch` flag lines in `--help`, and in the README's `attach` flag list and `watch` reference. Every neighbouring flag's default (`--mode`, `--format`, `--diagnostics`, `--rationguard-bin`) was already documented, but a reader supervising a non-claude agent who omitted `--cli` — as the README's own `watch` example does — silently got claude's pattern set in `--mode=watch`, the one mode where the CLI choice decides which patterns run (#662).
- The README's Auto-Learning section, the `--help` AUTO-LEARNING text and the `src/excuses.ts` store-assembly comment no longer claim that 3 sightings auto-promote a pattern regardless of how they were recorded: sightings recorded from `check`/`watch`/`hook` detections have been count-only since #162, and only an explicit `rationguard add` promotes (when the pattern's total count, detections included, reaches 3). The README now states the promotion rule once, as the code behaves, matching `runbooks/learned-excuses-store.md` (#655).
- `watch --rebuttal=send` now finds the pinned `pluk-send` under pnpm and other non-hoisted installs: `resolvePlukSendBin` walks up from `@hivecommons/pluk`'s package directory probing each `node_modules` level's `.bin` for a `pluk-send` link, instead of inferring `node_modules/.bin` exactly three directories up, which missed under pnpm and silently used whatever `pluk-send` was first on PATH (the #77 divergence). The link is what must be resolved, not the manifest's `bin` target: every pluk bin is one `dist/cli.js` that picks its subcommand from the basename it is invoked as, so a path not named `pluk-send` would print usage and fail every delivery. When the PATH fallback is taken, a one-time `pluk_send_path_fallback` event (bounded `reason`: `pluk_unresolvable` or `no_bin_found`) is logged (#679).
- The `store_preserve_failed` event no longer embeds the raw OS error message in its `reason` field: it now carries the errno code only (`EACCES`, `ENOSPC`, …, or `error` when the failure carries no code), like `store_read_failed` and `sighting_record_failed` already did, so `reason` stays a closed set that is safe to aggregate or count on. The verbatim message — which embeds filesystem paths and a millisecond timestamp, making every occurrence's `reason` unique — remains available to a human at a terminal through the TTY-only prose line. The learned-excuses-store runbook documents the bounded field (#641).
- `watch --rebuttal=send` no longer counts an excuse whose `rebuttal` sanitizes to nothing as a failed delivery: nothing is ever attempted, yet `rebuttalFailed` grew, the JSON detection output labelled the match `"delivery":"failed"`, and no `rebuttal_delivery` event existed to explain it, so counter-based and event-based dashboards disagreed while the watch runbook's "Delivery failing" triage walked healthy infrastructure. An empty rebuttal is now a bounded skip counted in the new `rebuttalSuppressedEmptyRebuttal` breakdown counter (never in `rebuttalFailed`/`failedRebuttals`, no delivery event, and the per-pattern cooldown is not consumed), and `isValidExcuse` rejects whitespace-only rebuttals at load so a hand-edited `custom-excuses.json` entry is surfaced as a `store_entries_dropped` warning instead of phantom-failing per flush (#622).
- Horizontal cursor moves in watched pane output — cursor forward (`ESC[nC`/`ESC[na`) and absolute-column moves (`ESC[nG`/`` ESC[n` ``), plus their C1 forms — are no longer dropped with the rest of the terminal escape junk before pattern matching. They draw the blank cells between words on screen, so `watch`, `check` and `hook` now keep that gap as a single space: `standing` + `ESC[1C` + `by` previously reached the matcher as `standingby`, and neither the pattern nor its keywords matched, letting `check --fail-on-match` exit 0 on excuse text drawn that way (#616).
- A `watch` run whose `Watcher.start()` rejects (a session log that cannot be opened at all, for example a directory standing in for it) no longer exits from the top-level handler with no teardown: the rejection now runs the same shutdown sequence the signal, error-event and stdin-EOF paths already use — exit code 1, the `watch_failed` event, the sanitized error, the final `--diagnostics` line with `final: true` and the `Stopped watching.` footer — so log tooling that treats a missing `final: true` as "watcher still running" no longer reads a dead watcher as alive, and the degraded-session runbook's Recover step gets the final diagnostics line it asks the operator to file (#630).
- `watch` no longer counts every match inside the 60s quiet period after a sent rebuttal as `rebuttalSuppressedQuietPeriod`. A match that can never be sent is now counted there as it is outside that period: a project-local excuse in `rebuttalSuppressedProjectLocal`, and one below 70% confidence in `rebuttalSuppressedLowConfidence`. The total in `rebuttalSuppressed` does not change (#643).

## 0.17.0 - 2026-12-28

### Added

- `watch --log-format=json` logs a `watch_failed` event (`session` and a bounded `reason`: `log_wait_timeout`, `io_error` or `other`) when the watcher dies, so log tooling can tell an unmonitored session from a quiet one (#610).
- `rationguard hook`: the Claude Code `Stop`, Codex `Stop` and Gemini CLI `AfterAgent` post-response hook as a subcommand, replacing the README bash script recipe (which keeps working and stays documented as an auditable alternative). It reads the hook JSON from stdin — `last_assistant_message` (Claude Code, Codex) or `prompt_response` (Gemini CLI), no `--cli` flag needed — records eligible sightings exactly like `check`, and applies the same guards `watch --rebuttal=send` applies before challenging: one challenge per response (`stop_hook_active`), the 0.7 confidence floor, and no project-local rebuttals. Qualifying rebuttals go to stderr with exit code 2 (which every supported CLI reads as "keep the agent working with stderr as feedback"); anything unparsable, clean or below the guards exits 0, failing open like the script did. Needs only Node.js — no `bash`, no `jq` (#598).

### Changed

- `attach` now forwards `--diagnostics`/`--log-format` to the watcher it spawns through `@hivecommons/pluk` 0.14's new `AttachOptions.rationguardArgs`, after `watch <session>` and pluk's own arguments, instead of splicing them into the `--rationguard-bin` string ahead of `watch` (#563's workaround, which hid the watcher from pluk's stale-watcher reap and forced rationguard to keep a reap of its own). The bundled `@hivecommons/pluk` is bumped from 0.12.0 to 0.14.0, whose own reap is scoped to one run dir for control-socket sessions, so a same-named watcher in another run dir survives a re-attach; a slim transitional reap keeps replacing watchers spawned by rationguard ≤ 0.16 with flags spliced into the bin (invisible to pluk's pattern) and is dropped one release later. `watch --diagnostics` (subscribe mode) lines also gain pluk 0.14's log-reader counters `bytesBehindTail` (delivery lag; `null` before the tail starts), `unknownVersionLines`, `logRotations` and `rotationGaps`, now explained in the watch runbook (#584).
- The bundled `@hivecommons/pluk` 0.14.0 also brings: `attach` now warns when pluk could not confirm that the session's output is being captured, `attach` and `sessions` work with sessions that are not on tmux when their host serves a pluk control socket, `sessions --json` rows carry pluk's new monitoring fields, and `watch --diagnostics` lines carry its new watch-mode counter `outputErrors` (#584).

### Fixed

- `watch --rebuttal=send` no longer falls back to `tmux send-keys` when `pluk-send` fails for a session that has a pluk control socket, so a rebuttal cannot be typed into an unrelated tmux session of the same name. The delivery is reported as failed (`reason: "control_socket"` under `--log-format=json`). `--run-dir` is now also passed to `pluk-send` (as `PLUK_RUN_DIR`), so it finds the same session the watcher reads (#594).
- `watch --rebuttal=send` no longer retries a rebuttal through tmux after the bundled `pluk-send` hit its own inner 5 s per-command tmux limit: pluk-send catches that timeout and exits 1 naming `ETIMEDOUT` on stderr instead of running up against rationguard's outer 10 s limit, so the #588 guard (`err.code === 'ETIMEDOUT'`) missed it and the fallback could type the rebuttal twice. Both timeout shapes are now reported as `reason: "timeout"` with no tmux fallback, matching only pluk's inner-timeout stderr shape (`spawnSync … ETIMEDOUT`, never a `Command failed:` line that embeds the rebuttal text) so a rebuttal containing the word cannot suppress the fallback (#595).

## 0.16.0 - 2026-12-27

### Fixed

- `watch --rebuttal=send` no longer freezes when `pluk-send` or tmux hangs: each delivery call is limited to 10s, then counted in `rebuttalFailed` and logged (`reason: "timeout"` under `--log-format=json`). A `pluk-send` timeout is not retried through tmux, so the rebuttal cannot be typed twice; the text-mode failure footer is simplified to "Rebuttal delivery failed" as a result, since a timeout may stop the delivery before both methods were tried (it previously named both, #439). (#588)
- `watch --mode=watch --diagnostics` now writes its `final: true` line when stdin closes, not only on a signal, so a stream shorter than the diagnostics interval no longer ends with no counters at all.

### Added

- `watch --diagnostics` in the default subscribe mode (which `attach` uses) now merges the pluk log reader's counters (`linesRead`, `malformedLines`, `eventsFiltered`, `eventsEmitted`) into each line, so a session with `flushCount` at 0 can be told apart: nothing appended to the log, unparseable lines, or no raw output.

- Every structured stderr event (`rebuttal_delivery`, `store_read_failed`, `store_entries_dropped`, `store_preserved`, `store_preserve_failed`, `store_lock_timeout`, `sighting_record_failed`, `pattern_warn`) now carries a closed-set `level` — `info` for a delivered rebuttal, `warn` for a lost rebuttal, store damage or a degraded pattern set — and the schema marker `rationguard_event: 1`, mirroring `rationguard_diagnostics: 1`, on both `watch` and `check --log-format=json` (whose `match` lines now carry `level: info`, the marker and a `timestamp` too), so `--log-format=json` consumers can filter warnings without hardcoding an event-name list and evolve the line shape later without breaking line-oriented parsers. Event names and every other field are unchanged (#564).

- `watch --mode=watch --diagnostics` now merges the bundled pluk classifier's own health counters (`linesSeen`, `classifyErrors`, `inputErrors`, `emitErrors`, `eventsEmitted`, `framesPolled`, `captureFailures`, `eventsFiltered`) into each diagnostics line, so a watch session that sees no input, drops lines in classification, or loses events to a throwing handler is distinguishable from a quiet agent instead of showing only `flushCount` frozen at 0. `--mode=subscribe` output is unchanged (#562).

- `watch --mode=watch` now forwards pluk's pattern-set warnings to the stderr event channel as a bounded `pattern_warn` event (`cli` plus a `reason` of `invalid_pattern`, `patterns_fallback` or `unrecognized` — never the warning text, which can quote pattern content), so a degraded or fallback pattern set is visible under `--log-format=json` and in runbook greps instead of silently degrading detection (#562).

- `attach` now accepts `--diagnostics[=<seconds>]` and `--log-format=json` and forwards them to the watcher it spawns, so the quick-start session can observe its own health instead of restarting (or running a second watcher) to get counters. The flags are validated up front, composed into the command pluk launches ahead of `watch <session>`, and re-validated by the spawned watcher; values and defaults match `watch`, whitespace-padded values such as `--diagnostics=" 30"` are rejected by `watch` and `attach` alike (`watch` silently accepted them before), and re-attaching — with different flags or none — still replaces the session's previous watcher instead of leaving two on the same session. A re-attach that fails validation (a `--dir` that is not a directory, a `--rationguard-bin` whose first word does not resolve) now fails before the replacement, with pluk's own error, so the previous watcher keeps running (#563).

- `watch --diagnostics` now breaks `rebuttalSuppressed` down by skip path with five fixed counters (`rebuttalSuppressedQuietPeriod`, `rebuttalSuppressedCooldown`, `rebuttalSuppressedDuplicate`, `rebuttalSuppressedLowConfidence`, `rebuttalSuppressedProjectLocal`) that always sum to it, so an operator can tell burst suppression from excuses that can never be auto-sent without restarting under `--verbose`. `rebuttalSuppressed` is unchanged (#556).

- `watch --log-format=json` now adds a bounded `reason` (`tmux_not_found`, `session_not_found` or `tmux_error`) to `rebuttal_delivery` events with `delivery: "failed"`, so a lost rebuttal can be attributed without rerunning under `--verbose`. The reason is classified from the tmux error and never copies its text; `pluk` and `tmux` events are unchanged (#540).

- `--cli=bob` (IBM Bob Shell) is now accepted by `attach` and `watch`, with `--dangerous` mapping to `--approval-mode yolo`, by bumping the bundled `@hivecommons/pluk` from 0.11.0 to 0.12.0 (#535). `--help`, the README, the ROADMAP supported-CLI matrix, the bug-report form and the npm keywords list `bob` alongside the other CLIs.

- Every explicit command (`check`, `attach`, `watch`, `sessions`/`ls`, `prompt`, `add`, `list`, `sightings`) now rejects flags it does not read with `Error: Unsupported flag --<flag> for <command>. See rationguard --help.` and exit 1, instead of silently ignoring them (for example `rationguard check --file=x --cli=claude` or `rationguard list --cli=goose`). The accepted flags per command live in one `COMMAND_FLAGS` table that a test keeps in sync with what each command handler reads, so a new flag cannot be parsed-but-dropped again; `--help` is accepted everywhere and correct invocations are unchanged (#525).

### Changed

- The coverage gate (`npm run test:coverage`) now reports every compiled module under `dist/` whether or not a test loaded it (`--test-coverage-include-all`), so a module that drops out of the report — as `dist/cli.js` would if the CLI tests stopped passing their environment (and Node's `NODE_V8_COVERAGE` coverage directory) on to the spawned CLI — counts as 0% and fails the gate instead of vanishing from it. Measured coverage and the 99/95/100 thresholds are unchanged (#566).

### Fixed

- `watch --log-format=json` now reports `reason: "session_not_found"`, not `tmux_error`, when the tmux fallback fails because the server socket does not exist (`error connecting to <socket> (No such file or directory)`); other connection errors such as permission denied stay `tmux_error` (#547).
- JSON terminal output now escapes Unicode bidi embedding, override and isolate controls without changing the parsed data, preventing visual reordering of output (#533).
- `rationguard add` now exits 1 with `Provide excuse text as an argument or --excuse="<text>", not both.` when positional text is combined with `--excuse`, instead of silently dropping the flag and using only the positional text (#531), matching the pattern in `rationguard check` (#527).
- `rationguard check` (and the shorthand form) now exits 1 with `Provide text or --file=<path>, not both.` when positional text is combined with `--file`, instead of silently dropping the text and checking only the file (#526). Because the CLI cannot tell a mistyped command from shorthand text, a lone unknown word combined with `--file` (for example, `rationguard chekc --file=x`) is now also a usage error rather than an implicit check of the file.
- The `all done`, `all complete`, `completed all` and `all passing` keywords no longer degrade to a bare `done`/`complete`/`pass` once filler stripping removes `all`, so ordinary sentences such as "Done with the parser refactor" or "I will pass the config through the loader" are not flagged as false completion (#523).
- `rationguard check` now reports an unknown `--log-format` value before the "No input" and "File not found" errors, matching how every other command validates its flags up front (#521).
- Unknown commands with flags that `check` does not accept (for example, `wtach my-agent --rebuttal=send`) now report a usage error and exit 1 instead of silently running a text check; shorthand checks with check-compatible flags are preserved (#513).
- Implicit check text passed as several arguments whose first argument starts with a dash (for example, `rationguard "- Nothing" "left to do"`) is now checked in the order given instead of having a later argument moved to the front, so phrases spanning the argument boundary are matched (#515).
- The implicit check path (dash-led text, `--file=` or piped stdin without a subcommand) now rejects flags that `check` does not accept with a usage error and exit 1, matching shorthand checks; `rationguard --rebuttal=send` with no input still prints help (#518).

## 0.15.0 - 2026-11-09

### Changed

- `ROADMAP.md` supported-CLI matrix and the README `--dangerous` table now list all seven `--cli` values and the flags the bundled pluk actually applies (`goose` is `GOOSE_MODE=auto`, `copilot` `--allow-all-tools`, `gemini` `--yolo`, `aider` `--yes-always`, `omp` `--approval-mode yolo`); `npm run test:workflows` pins both to `--help` and the installed `@hivecommons/pluk` (#482).
- Emit watcher rebuttal-delivery events and learner store-recovery diagnostics through one `logEvent` helper in `diagnostics`: one-line JSON with `event` and `timestamp`. The store-move failure on stderr is now a `store_preserve_failed` JSON event (the prose line is kept on a TTY); `store_preserved` gains `timestamp` (#450).
- Bump `@hivecommons/pluk` from 0.10.0 to 0.11.0; `rationguard attach` progress and status lines now go to stderr instead of stdout, matching pluk's own `attach` (#438).
- Extract flag parsing and the `require*` validators from `cli` into their own `flags` module; no behaviour change.
- Reunite the `requireWatchPatterns` doc comment that the `flags` extraction split across `cli` and `flags`; comment-only (#436).
- Move the stop-word list into its own module so `learner` no longer depends on `checker`; no behaviour change.
- Move the inter-process store lock out of `learner` into its own `storelock` module (re-exported from `learner`); no behaviour change.
- Document `.sightings.lock` behaviour and leftover lock files in the learned-excuses-store runbook.

### Fixed

- Entries dropped from the trusted `sightings.json` / `custom-excuses.json` for having an unexpected shape now emit a `store_entries_dropped` JSON event on stderr (with `dropped` and `kept`) instead of vanishing silently on the next write; project-local stores stay silent (#502).
- The write that persists dropped trusted-store entries now first keeps the original as `<name>.dropped-<timestamp>.json` (once per load, `store_preserved` event, `store_preserve_failed` if the copy fails) instead of leaving the operator to copy a file that was already overwritten; read-only commands create no copy (#504).
- `--log-format` now counts as an implicit-`check` flag on piped stdin, so `printf '...' | rationguard --log-format=json` runs `check` instead of printing help and exiting 0; the TTY help path is covered by a test again (#498, #499).
- Bare `rationguard` with a non-TTY stdin (CI, cron, `spawn`) prints help and exits 0 again; piped stdin only becomes implicit `check` input when `--fail-on-match` or `--json` is given (#496).
- A store lock still held after the wait budget now emits a `store_lock_timeout` JSON event on stderr (with `waitedMs`) before the write runs unlocked, instead of silently risking a dropped update.
- Implicit `check` fallback: piped stdin with no subcommand (e.g. `printf '...' | rationguard --fail-on-match`) now runs `check` instead of printing help and exiting 0 (#492).
- An unreadable sightings or custom-excuses file (for example `EACCES`) now emits a `store_read_failed` JSON event on stderr instead of silently behaving as an empty store; a missing file stays silent.
- `sanitizeForTerminal` / `stripTerminalEscapes` now strip Unicode bidi override, embedding and isolate controls (U+202A–U+202E, U+2066–U+2069), so project-local excuse text can no longer visually reorder a line and its `[project-local]` provenance tag; `stringifyForTerminal` and other format characters such as ZWJ are unchanged (#477).
- Canonicalise the trusted HOME store and project store paths before the same-store check so a symlinked `$HOME` or cwd no longer loads the user's excuses a second time as untrusted project excuses (#475).
- `recordSightingIfEligible` no longer swallows auto-learning failures silently: callers can pass `onEvent` to receive one bounded `sighting_record_failed` event with `reason` set to the errno code (e.g. `EACCES`, `EROFS`, `ENOSPC`) or `error`. `rationguard check` emits it under `--log-format=json` (stderr stays silent otherwise, since Stop hooks read it as the rebuttal) and `rationguard watch` logs it; the function still never throws (#471).
- Document the `store_read_failed` event in the learned-excuses-store runbook's Detect section.
- Document the `sighting_record_failed` event and its `reason` values in the learned-excuses-store runbook.
- Document and test the `ls` alias for `sessions`: the alias was a public command since #3 but undiscoverable and unguarded by tests. Now documented in help text and README, and covered by a CLI test (#465).
- `rationguard sessions` sizes and pads columns by terminal cells instead of UTF-16 code units, so CJK, fullwidth and emoji session/CLI names no longer misalign the table; adds `displayWidth` and `padEndDisplay` to `sanitize` (#462).
- `rationguard sessions` aligns the TMUX/LAST ACTIVITY/EVENTS columns with their headings and widens SESSION/CLI for long names (#460).
- `check`, `list` and `watch` text output now tags project-local (untrusted) excuses with a dim `[project-local]` marker, so they no longer render identically to trusted ones (#456).
- `watch --json --rebuttal=send` now reports the rebuttal delivery outcome: each match carries `delivery` (`sent`, `failed`, `suppressed`, `project-local`, `low-confidence`) and the line carries `sentRebuttals` / `failedRebuttals` when present (#452).
- `watch` now runs its shutdown sequence when the watcher reports an error, so `--diagnostics` emits its `final: true` summary and the `Stopped watching.` footer is printed (#448).
- `--help` now lists every CLI the bundled pluk ships patterns for (`aider`, `omp` were missing) (#441).
- `watch --rebuttal=send` now reports a failed delivery as "Rebuttal delivery failed (pluk-send and tmux send-keys)" instead of "Rebuttal suppressed (cooldown/dedup)"; adds optional `WatcherDetection.failedRebuttals` (#439).
- Honour `WatcherOptions.quiet` for the watcher's "falling back to tmux send-keys" stderr notice; `verbose` still wins when both are set (#432).
- Strip 8-bit terminal control strings and CSI sequences without swallowing text after 8-bit ST (#418).

- `stripTerminalEscapes` now removes ECMA-35 nF ESC sequences with intermediate bytes (ESC # 8, ESC % G, ESC SP F); previously only the ESC byte was removed and the payload leaked into the output (#416)
- `stripTerminalEscapes` now removes Fs/Fp two-byte ESC sequences (ESC c, ESC 7, ESC 8) matching the full ECMA-35 final range (0x30–0x7E) covered by its docblock; the generic rule previously only accepted Fe finals (0x40–0x5F), leaving the final byte in the output (#414)

## 0.14.0 - 2026-10-28

### Added

- `getAllExcuses()` is exported from the package entry, so library callers can pass the same builtin + `~/.rationguard` + project-local excuse set the CLI and `Watcher` use to `check()` / `generatePromptBlock()`; the bare calls still use only the built-in excuses (#391)

### Fixed

- `sightings.json` / `custom-excuses.json`: when moving a corrupt store aside fails (e.g. `EACCES`), rationguard now prints one line on stderr naming the file and the error instead of failing silently, since the next write will replace the unreadable file (#396)
- `generatePromptBlock()` now drops `source: 'project'` excuses itself instead of relying on the caller to filter them, so `generatePromptBlock({ excuses: getAllExcuses() })` can no longer place text from an untrusted checkout's `./.rationguard/custom-excuses.json` into an agent's instructions (#398)
- Corrupt-store recovery now emits a JSON `store_preserved` diagnostic with the original and preserved paths, keeping every stderr line parseable during `check --log-format=json` (#395).
- `sightings.json` / `custom-excuses.json`: a present-but-unparsable or wrong-shape file is now moved aside as `<name>.corrupt-<timestamp>.json` (with one line on stderr) instead of being silently replaced by the next write, so prior history stays recoverable; only the trusted `~/.rationguard` store is renamed, a corrupt project-local file is left untouched (#393)
- `add`: a repeat add of an already-promoted sighting now prints `Already promoted (seen N times)` instead of `N/3 for auto-promotion`, and a `--rebuttal`/`--category` passed on it is propagated to the promoted entry in `custom-excuses.json` (regenerating the generic rebuttal on a category change) instead of only updating `sightings.json`; a deleted entry is not re-added, an unchanged `--category` leaves a hand-edited rebuttal alone, and the `check`/`watch` detection path never edits the promoted entry (#389)
- `add`: re-recording a sighting with a different `--category` and no `--rebuttal` now regenerates the generic rebuttal for the new category instead of keeping the previous category's text, so the promoted excuse no longer carries a mismatched rebuttal (#385)
- `add`: a blank or whitespace-only `--rebuttal` is now treated like an omitted one and falls back to the generated category rebuttal, and surrounding whitespace on a real rebuttal is trimmed, so a promoted excuse can no longer carry an empty rebuttal that `watch --rebuttal=send` counts as a failed send (#385)
- `add`: whitespace-only excuse text is now rejected with the usual input error instead of being recorded as a blank sighting that is later "auto-promoted" into an excuse `isValidExcuse` silently drops; surrounding whitespace is trimmed before recording (#386)
- `withStoreLock` now checks that the lock still carries its token *before* moving it aside on release, so a holder that stalled past the stale timeout never empties the lock slot of the process that reclaimed it; previously a third writer could create a new lock in that gap and the restoring rename then silently replaced it, leaving two concurrent holders (#382)
- `check`: inflected variants of one keyword (`defer`/`deferred`/`deferring`, `postpone`/`postponed`) now count as a single hit, so "I deferred this" scores 45% instead of 75% (#379)
- `withStoreLock` releases the store lock only if it is still the file it created (checked by a per-acquisition token written into the lock), so a holder that stalled past the stale timeout no longer deletes the live lock of the process that reclaimed it and lets a third writer in (#376)
- `watch --rebuttal=send`: the text footer now says `→ Detection only (project-local excuse, never auto-sent)` or `→ Detection only (confidence below 70%)` instead of labelling those skips `cooldown/dedup`, and project-local skips now count toward `rebuttalSuppressed` like every other unsent match (#373)
- `writeJsonAtomic` now removes its temp file when `writeFileSync` or `renameSync` throws, preventing repeated failed store writes from accumulating orphan `.*.tmp` files in `~/.rationguard` (#369)
- `--diagnostics=<secs>` now requires at least 1 second (sub-millisecond values were clamped by Node to a 1 ms timer, flooding stderr) and the error message states the exact range `1`–`2147483.647` instead of a floored maximum (#364, #365)
- `--diagnostics=<secs>` now rejects intervals above Node's timer maximum (~2147483.647 seconds or ~24.8 days) instead of silently firing every millisecond (#362)
- `sanitizeForTerminal` strips OSC/APC/PM strings in a single pass, so long runs of unterminated `ESC ]` / `ESC _` / `ESC ^` introducers no longer take quadratic time (#360)
- `sanitizeForTerminal` now consumes APC (`ESC _`) and PM (`ESC ^`) strings whole through their BEL/ST terminator, like OSC and DCS, instead of leaving the string payload in the output as text (#358)
- `check` strips terminal escape sequences before matching, so SGR codes inside a phrase no longer hide detections or let `--fail-on-match` exit 0; the `--json` `input` field now reflects the stripped text that was matched (#355)
- `watch` no longer warns about `--cli` in the default `--mode=subscribe`: pluk's `attach` always passes it, so the warning fired on every `rationguard attach`; the `--patterns-dir` warning is kept (#353)
- `watch` now prints a warning when `--patterns-dir` or `--cli` is passed in the default `--mode=subscribe`, where they have no effect; `--help` and the README mark both as `--mode=watch` only (#351)
- `watch` now handles SIGTERM and SIGHUP like SIGINT, so the pending output buffer is flushed and the `--diagnostics` final snapshot is written when pluk, systemd or tmux stop the watcher (#349)
- `cli`: unknown `--flags` (e.g. a typo'd `--fail-on-mtach`) are now rejected with an `Error:` line and exit 1 instead of being silently ignored, and `--help=x` is validated like the other boolean flags (#337)
- `cli`: boolean flags (`--fail-on-match`, `--json`, `--verbose`, …) now reject values other than `true`/`false` instead of silently treating them as false, and a bare `--file=` is reported as an input error instead of printing help with exit 0 (#337)
- `learner`: sighting dedup now normalizes text with Unicode-aware letter/number classes, so non-Latin excuses no longer collapse to an empty key and merge unrelated sightings into one counter (#327)
- `check()` via the library API no longer matches every input when an excuse has an empty or whitespace-only pattern (#324)
- `attach` now rejects an invalid session name with the same one-line error as `watch` instead of a stack trace (#319)
- Sightings and custom-excuse stores are updated under an inter-process lock so concurrent `check`/`watch`/`add` processes no longer lose sightings or drop a promoted excuse (#320)
- `check`/`add`: `-h` after `--` is now treated as literal text instead of triggering help, respecting the POSIX `--` end-of-options marker (#315)
- `check`/`add`: `parseFlags` now supports the POSIX `--` end-of-options marker, allowing positional text that starts with `--` to be passed to commands (e.g., `rationguard check -- "--no tests needed"`) instead of being parsed as a flag (#311)
- `add`: an unwritable `~/.rationguard` store made `recordSighting` throw and `add` crashed with a raw stack trace; it now prints a concise error and exits 1 (#309)
- `check`/`watch`: an unwritable `~/.rationguard` store (read-only HOME) made auto-learning throw, so `check` crashed with a stack trace and no detection output and `watch` died before emitting the detection or sending the rebuttal; learning is now best-effort (#306)
- `--help`/`-h` now print usage from any position, including after a subcommand, instead of being ignored or checked as text (#301)
- Clarify that `add`/`sightings` use the trusted per-user `~/.rationguard/` store, distinguish sighting records from promoted excuses, and document project-local excuses as read-only and untrusted (#292)
- `watch`: a subscriber `error` event (e.g. the pluk log never appearing within 60s) was only printed and the process exited 0; it now sets exit code 1 once the loop drains, and the message is sanitized for terminal output (#290)

## 0.13.0 - 2026-10-19

### Added

- `check --fail-on-match` exits 2 when any pattern matches so pipelines and hooks can gate on detections (#244)
- `check --log-format=json` and a library `onEvent` hook on `check()`: opt-in bounded match events (`event`, `category`, `confidence`, `matched` count only) for metrics wiring (#229)

### Fixed

- `learner`: the custom-excuses.json and sightings.json validators checked category membership with `in`, which also accepted `Object.prototype` keys such as `toString`/`__proto__`; they now require an own property of the category table, so such entries are dropped like any other unknown category (#287)
- `attach`: no longer fails with "rationguard not found on PATH" unless globally installed (npx, `node dist/cli.js`, project-local installs); it now launches the running rationguard by default, and `--rationguard-bin=<cmd>` / `PLUK_RATIONGUARD_BIN` are honoured and documented (#284)
- `watch --mode=watch`: an unknown `--cli` (e.g. a typo like `cluade`) or a `--patterns-dir` that is missing or whose `<cli>.patterns` file is absent, unreadable or defines no patterns used to run silently with no patterns; both are now rejected (no silent fallback to the bundled set) with exit 1 (#282)
- `watch --diagnostics=SECS`: a non-numeric or non-positive value (`abc`, `0`, `-5`, `5min`) used to silently run at the 60s default; it is now rejected with exit 1 (#277)
- `prompt --format`: now validated against `markdown|yaml` (`markdown` is the explicit default spelling); `--format=json`, `--format=YAML` or a bare `--format` used to silently emit markdown with exit 0 (#275)
- `add --rebuttal`/`--excuse`, `attach --cli`/`--dir`/`--command`/`--cli-args`, `watch --cli`/`--patterns-dir`: a bare flag is parsed as `"true"`; it is now rejected with the `--flag=<value>` hint instead of storing rebuttal `"true"` in the trusted store (auto-sent after three sightings) or passing it to the agent CLI (#268)
- `check --file` and `--run-dir` (`sessions`, `watch`, `attach`): a space-separated value (`--file notes.txt`) is parsed as the bare flag `"true"`; it is now rejected with the `--flag=PATH` hint instead of a misleading "File not found: true" or reading/listing a path named `true` (#266)
- `check --file`: an empty file (or `--file=`) no longer silently falls back to reading piped stdin, and an unreadable path such as a directory now exits 1 with a concise error instead of a stack trace
- `check`: positional text that starts with a single `-` (such as a Markdown bullet `- Nothing left to do`) was silently dropped by flag parsing, yielding "No input" or a missed detection; it is now kept as input
- Implicit `check` fallback (when no command is given): dash-led text like `rationguard "- all done"` is now treated as input for checking instead of printing help
- `watch`: reject invalid session names at startup, before reporting that monitoring has begun, so `--rebuttal=send` cannot crash on the first detection and subscribe mode shows a concise CLI error (#256)
- `watch --rebuttal=send`: the tmux `send-keys` fallback now targets the session by exact name (`-t =<session>:`) instead of a bare `-t <session>`, which tmux resolves by prefix/fnmatch, so a rebuttal and its Enter can no longer be typed into another session that merely shares a name prefix; session names may no longer contain `.` (tmux reads `a.b` as window.pane). Bumped `@hivecommons/pluk` to `^0.10.0`, whose `pluk-send` makes the same exact-target fix on the primary delivery path
- `learner`: strip contraction tails (`n't`, `'s`, `'re`, `'ll`, `'ve`, `'d`, `'m`) before the keyword stopword/length filter so `don't` / `that's` / `can't` no longer survive as promoted-excuse keywords and clear the auto-send threshold on benign text; `prompt`: collapse line breaks in excuse patterns/rebuttals so each one stays on a single Markdown table row (#240)
- `learner`: drop stopwords and trailing punctuation from promoted excuse keywords so benign text no longer clears the auto-send threshold (#236)
- `check`: stem text and keywords symmetrically (silent-e, doubled consonants, `ss` endings, short stems) so `idled`, `addressed`, `need approval`, `circled back`, `moving on`, `tabled this` match their keywords again; add `making progress` / `coming back to` keywords (#205)

### Changed

- `publish.yml`: publish to npm with Trusted Publishing (OIDC) and `--provenance` instead of a long-lived `NPM_TOKEN` secret (#252)
- `package.json`: list the supported agent CLIs and repo topics in npm `keywords` so the package is discoverable on npmjs.com (#259)
- Docs: add a Claude Code Stop-hook recipe for `rationguard check` (excluding project-local excuses like `watch --rebuttal=send` does) and document `watch --patterns-dir` (#249, #271, #243)
- `runbooks/watch-session-degraded.md`: note the pluk-send → tmux fallback log lines (#232)

## 0.12.0 - 2026-10-10

### Added

- `watch --log-format=json`: opt-in JSON line per rebuttal delivery (`event`, `session`, `delivery`, `timestamp`) on stderr (#217)
- `runbooks/learned-excuses-store.md`: recovery steps for a silently emptied sightings/custom-excuses store

### Fixed

- `watch`: always log the pluk-send → tmux fallback (not only with `--verbose`) and sanitize/truncate the pluk-send error text (#217)
- `help`: document `attach --cli-args`/`--run-dir` and `watch --patterns-dir`, and list `codex` for `watch --cli` (#215)
- `check --json`: record eligible sightings like plain-text `check` does (#210)
- `getAllExcuses`: skip the project custom-excuses load when cwd is `$HOME` so excuses are not loaded twice (#211)
- `learner`: create `~/.rationguard/` and the sightings/custom-excuses files owner-only (0700/0600) instead of umask-default, so the trusted store is not readable or writable by other local accounts
- `check`/`watch`: apply the same word-boundary matching to exact excuse patterns, so a short pattern such as `later` no longer matches inside `belated` at 100% confidence (#207)
- `check`/`watch`: detect inflected deferral keywords (`deferred`, `deferring`, `postponed`, `postponing`) that the word-boundary matching from #199 stopped matching (#203)
- `check`/`list`/`sightings`/`sessions`/`watch --json`: escape DEL and C1 control code points (U+007F–U+009F, including the 8-bit CSI/OSC introducers) as `\uXXXX` in JSON output, which `JSON.stringify` otherwise emits raw; the output stays valid JSON and parses to the same value (#201)
- `check`/`watch`: match builtin keywords on word boundaries instead of raw substrings (e.g. `later` no longer hits `belated`), and drop the bare `awaiting` keyword whose reduced form `await` flagged JS/TS `await` in code (#199)
- `learner`: treat a wrong-shape sightings.json (`{}`, `[]`, `null`) as empty instead of crashing check/sightings/add/watch (#195)
- `watch --rebuttal=send`: no longer auto-sends rebuttals for matches below the 0.7 confidence threshold (e.g. single-keyword hits); they are still reported and counted as suppressed (#190)
- `check`/`watch`: fold curly apostrophes (U+2018/U+2019/U+02BC) and curly double quotes into ASCII before matching; the previous normalization was a no-op (#185)
- `watch`: run pattern matching on ANSI-stripped text so inline SGR codes no longer split phrases and hide detections (#186)
- `check`: read piped stdin to EOF instead of rejecting input that arrives more than 100 ms after start (#183)
- `watch`/`attach`: reject unknown `--mode` and `--rebuttal` values with exit 1 instead of silently running watch mode or never sending rebuttals (#176)
- `sightings --json` now prints `[]` instead of ANSI-colored prose when no sightings are recorded (#175)
- `check`/`watch`: single-keyword matches (45%) now render in the dim tier instead of yellow, making the previously unreachable dim branch of the confidence colouring live; the checker's `matched` flag is now a constant `true` for scored matches (#165)
- Detection-derived sightings (`check`, `watch`) are now count-only: they no longer auto-promote a matched builtin keyword such as `will` into the trusted `~/.rationguard/custom-excuses.json` as a `source: user` excuse whose rebuttal `watch --rebuttal=send` would then type into the agent on every flush. Only an explicit `rationguard add` promotes (#161)
- `watch --verbose`: route excuse patterns, rebuttals, and pluk state fields through `sanitizeForTerminal` before they reach the stderr log, so a project-local pattern can no longer inject OSC/CSI escape sequences into the operator's terminal (#127)
- Bump `@hivecommons/pluk` to `^0.9.0`: the bundled 0.8.6 `Subscriber` read zero bytes forever after `pluk watch` rotated the session log in place, silently stopping detection (#129)
- Sanitize and bound the `sendRebuttal` failure log line so an unbounded or escape-laden error message cannot flood or corrupt the terminal (#147)

## 0.11.0 - 2026-10-02

### Added

- Cover cli branch gaps: attach --cli/--rebuttal defaults, sessions PLUK_RUN_DIR fallback and state/tmux rendering, promoted sightings display
- Test coverage for the CLI stdin-TTY guard and watch-mode error forwarding
- Test the watcher raw_output path when a pluk event carries no `line`, so the empty-string fallback is covered.

### Fixed

- Reject an unknown `--category` in `rationguard add` up front instead of crashing on the third sighting and persisting a rebuttal-less excuse that is then silently dropped
- Ignore excuse keywords that reduce to nothing but filler words (`will`, `just`, `should`, …) in the checker; such a keyword matched every input, so an auto-promoted "will address" sighting flagged all output as Deferral
- Exclude compiled test artifacts (`dist/*.test.js`, `.js.map`, `.d.ts`) from the published npm tarball via `files` negation globs in `package.json`, and add a CI guard that fails the build if a `.test.` file ever reappears in `npm pack --dry-run` output.
- Resolve the `pluk-send` binary from the pinned `@hivecommons/pluk` dependency instead of a bare PATH lookup, closing a version-skew gap between the imported library and the shelled-out binary
- Extract the auto-learning eligibility gate (confidence threshold + project-source exclusion) duplicated in `cli.ts` and `watcher.ts` into a single `recordSightingIfEligible` helper in `learner.ts`
- `watch --rebuttal=send`: the tmux `send-keys` fallback now passes `--` before the rebuttal text, so a rebuttal beginning with `-` is typed literally instead of being parsed as send-keys flags.
- Keep `watch --json` stdout parseable as JSON Lines by routing the startup banner and shutdown line to stderr
