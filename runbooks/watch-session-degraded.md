# Runbook: `rationguard watch` is quiet or rebuttals are not arriving

Use this when a long-running `rationguard watch`/`attach` session appears to
detect nothing, or the agent keeps "standing by" without receiving a rebuttal.
The failure is silent by design (the agent session itself keeps running), so
confirm with counters before assuming the agent is clean.

Related runbooks: `attach-startup-failing.md`, `release-rollback.md`, `postmortem-template.md`.

## Impact

Excuses go undetected or uncorrected for that session only. Nothing is lost
permanently, but the guard is not doing its job until the cause is fixed.

## Check the installed version first

```sh
npm ls -g @hivecommons/rationguard
```

The rest of this runbook describes the current `main`. Releases up to 0.17.0
do not have all of it, so an empty grep or a missing counter there does not mean
the watcher is healthy.

### 0.17.0 and earlier

- Delivery lines carry no `flush` or `match`, and `--json` detection records
  no `flush`, so a failure `reason` cannot be attributed to the match that
  lost its rebuttal: order-match the stderr events against the stdout records
  instead (workable with one failed match, ambiguous with several).

### 0.16.0 and earlier

- There is no control-socket guard and no `control_socket` reason: delivery is
  tmux only, even for a session that is not on tmux. With `--rebuttal=send`, a
  tmux session of the same name gets the rebuttal (plus Enter) and it is
  reported as delivered (`"delivery":"pluk"`). With no such session, 0.13.0
  and later report it as `failed`, normally with reason `session_not_found`.
  Look for `<run-dir>/sessions/<name>.sock`. If it exists and the agent is not
  the tmux session of that name, restart the watcher without `--rebuttal=send`.
- 0.12.0 and earlier also match by prefix: with no tmux session named exactly
  `<name>`, one whose name merely starts with it (`demo-2` for `demo`) can get
  the rebuttal plus Enter and be counted as delivered, with or without a
  control socket. Restart the watcher without `--rebuttal=send`, or upgrade to
  0.13.0 or later, which fixes this prefix match but not the control-socket
  case above.
- The log reader has no `bytesBehindTail`, `unknownVersionLines`,
  `logRotations` or `rotationGaps` counter, and `--mode=watch` has no
  `outputErrors`. Their absence does not rule out lag or skipped lines.

### 0.15.0 and earlier

Everything above applies, and also:

- Delivery lines carry no `level`, `rationguard_event` or `reason`, so
  `grep '"level":"warn"'` finds nothing even when rebuttals are lost. Use
  `grep '"delivery":"failed"'` instead.
- `attach` accepts `--diagnostics` and `--log-format=json` but does not pass
  them to the watcher it starts. Use the second-watcher procedure below.
- `--diagnostics` has only `flushCount`, `cleanCount`, `matchCount`,
  `rebuttalSent`, `rebuttalFailed`, `rebuttalSuppressed` and
  `bufferFlushedFull`: no suppression breakdown and no pluk counters. Use
  `--verbose` to see why a rebuttal was skipped.
- No `pattern_warn` event is logged.
- Delivery has no time limit, so a hung `pluk-send` or tmux freezes the
  watcher: no diagnostics lines and no delivery event.
- In `--mode=watch`, closing stdin writes no `final: true` line.

## Detect

Restart (or start a second) watcher with diagnostics enabled; the JSON summary
goes to stderr, never stdout. A last line with `final: true` is written when the
watcher stops on a signal, on a watcher error (including a failed start, such as
an unreadable session log) or, in `--mode=watch`, when stdin closes:

```sh
rationguard watch <session> --diagnostics=30 --verbose
```

For a session you are about to start (or are willing to restart) with
`attach`, pass the flag at launch instead — `rationguard attach <session> --diagnostics=30` —
so the watcher pluk spawns carries diagnostics from the start and its counters
are the ones that matter (the ones attached to the rebuttal-sending process).
Re-attaching with different flags (or none) is safe: attach kills the watcher
a previous attach left running for the session before spawning the new one,
whatever flags either side carried, so the old watcher's counters are the ones
that reset. A watcher that rationguard 0.16.0 attached with `--diagnostics` or
`--log-format` (flags spliced into the spawned command, ahead of `watch`) is
still found and replaced by the transitional reap. A re-attach rejected up front (a `--dir` that is not a directory,
a `--rationguard-bin` that does not resolve) fails before that kill, leaving
the previous watcher running. An already-running attach-launched watcher you
do not want to restart still needs the second-watcher procedure above.

Read the counters in each `rationguard_diagnostics` line. In `--mode=watch`
the line also carries the `@hivecommons/pluk` classifier's own health
counters. In `--mode=subscribe` (the default, and what `attach` runs) it
carries the counters of pluk's log reader instead (`linesRead`,
`malformedLines`, `unknownVersionLines`, `eventsFiltered`, `eventsEmitted`,
`bytesBehindTail`, `logRotations`, `rotationGaps`), which appear once the
watcher has started:

| Counter | Meaning if it looks wrong |
|---|---|
| `flushCount` stays 0 | No output is reaching the watcher — pluk is not capturing, or `--run-dir`/`PLUK_RUN_DIR` points at the wrong directory. |
| `flushCount` grows, `cleanCount` equals it | Output is arriving but nothing matches. Expected for a clean agent; suspect the matcher only if excuses are visibly present. |
| `matchCount` grows, `rebuttalSent` is 0, `rebuttalSuppressed` grows | `rebuttalSuppressed` counts every match that was not sent: cooldown (30s per pattern), the 60s post-rebuttal quiet period, a duplicate rebuttal text, confidence below 70%, a project-local excuse (never auto-sent), or a rebuttal that is empty after sanitizing (nothing to send). Matches that land in the 60s post-rebuttal quiet period are added to `rebuttalSuppressed` without being counted in `matchCount`, so `rebuttalSuppressed` can exceed `matchCount` after a send; those matches are not emitted as detections or recorded as sightings. The six breakdown counters say which path applies and always sum to `rebuttalSuppressed`. Inside the 60s quiet period a match is still classified first as project-local, then as below 70% confidence, and only otherwise as `rebuttalSuppressedQuietPeriod`, so a never-sendable excuse is not masked by the window: `rebuttalSuppressedQuietPeriod`, `rebuttalSuppressedCooldown` and `rebuttalSuppressedDuplicate` are normal under bursts and clear by themselves; `rebuttalSuppressedLowConfidence` or `rebuttalSuppressedProjectLocal` growing with `rebuttalSent` at 0 means the matching excuses can never be auto-sent (raise their keyword coverage, or move a project-local excuse to the user store if you trust it); `rebuttalSuppressedEmptyRebuttal` growing means the matching excuse's rebuttal field is empty (or only control characters) — a skip, never a failed delivery, and it does not consume the cooldown. Whitespace-only rebuttals in `~/.rationguard/custom-excuses.json` are dropped at load with a `store_entries_dropped` event (see `runbooks/learned-excuses-store.md`); give the entry a real rebuttal. `--verbose` logs each skip with its pattern. |
| `rebuttalFailed` grows | Detection works but `pluk-send` delivery fails. See "Delivery failing". Every failure here has an attempted delivery behind it and a `rebuttal_delivery` `failed` event under `--log-format=json`; an excuse with no rebuttal text is counted in `rebuttalSuppressed` instead, never here. |
| `bufferFlushedFull` grows quickly | Output volume is overflowing the buffer; matches may be split. Check for a runaway log loop in the agent. |
| `linesRead` stays 0 (subscribe mode) | Nothing new has been appended to the session's log: pluk is not capturing, or `--run-dir`/`PLUK_RUN_DIR` points at the wrong directory. |
| `malformedLines` grows (subscribe mode) | Lines in the session's log do not parse as pluk events and are dropped; check for a pluk version mismatch between the writer and `npm ls @hivecommons/pluk -g`, or another process writing to the log. |
| `unknownVersionLines` grows (subscribe mode) | The log carries events from a newer `pluk watch` than this build understands (envelope `v` ahead of the reader); update `@hivecommons/pluk` so the newer events are not silently skipped. |
| `bytesBehindTail` grows or stays high (subscribe mode) | The watcher is alive but reading the log slower than the agent writes it, so detections and rebuttals lag. `null` before the tail has started or when the log cannot be stat'd; 0 when caught up. |
| `logRotations` / `rotationGaps` (subscribe mode) | `logRotations` counts in-place log rotations the tail resumed after — normal on its own. `rotationGaps` grows when a rotation got ahead of the subscriber and the lines in between were never delivered, so detections are silently missing (a detection's `seqFirst`/`seqLast` in `--json` output show which session-log seq range it came from, so gaps can be joined to the log); the watcher keeps running (rationguard does not enable pluk's `exitOnRotationGap`), so watch the counter rather than an exit. |
| `eventsFiltered` / `eventsEmitted` (subscribe mode) | rationguard only asks for `raw_output` and `state_change`, so filtered events are normal. `eventsEmitted` growing with `flushCount` at 0 means state changes arrive but no raw output: pluk was started without raw lines (`--no-raw`, or `watch` without `--include-raw`). |
| `linesSeen` stays 0 (watch mode) | pluk's classifier is seeing no input at all — the stream feeding `watch` is closed or stalled, so nothing can be detected. |
| `classifyErrors` grows (watch mode) | pluk dropped lines whose classification threw; detection is silently missing output. |
| `inputErrors` grows (watch mode) | The input stream itself is erroring (stdin read failures); pluk keeps going but sees less and less. |
| `emitErrors` grows (watch mode) | rationguard's own event handler threw while pluk delivered an event, so the event was classified but never processed — the watcher is broken, not the agent. |
| `eventsEmitted` (watch mode) | Events pluk handed to the watcher, including ones the handler threw on; compare with `linesSeen` to see how much input became events. |
| `framesPolled`, `captureFailures`, `eventsFiltered`, `outputErrors` (watch mode) | Capture-mode, filter and pluk-CLI counters: rationguard runs pluk in-process in stream mode with no filter, so these stay 0 and only a pluk upgrade changing that would move them. |

Delivery fallbacks are also visible without `--verbose`: a failed `pluk-send`
that falls back to tmux is always logged to stderr, and
`--log-format=json` makes each one a bounded JSON line (`rationguard_event`,
`event`, `level`, `session`, `delivery`, `flush`, `match`, `timestamp`) that
log tooling can count. The event is
`rebuttal_delivery` and `delivery` is `pluk`, `tmux` or `failed`, with
`level` `info` for a delivered rebuttal and `warn` for a lost one (so
`grep '"level":"warn"'` isolates the losses): a rising
`tmux` count means `pluk-send` is failing but the fallback still delivers,
while any `failed` means a rebuttal was lost (`grep rebuttal_delivery` in
logs, then see "Delivery failing"). A `failed` line also carries a bounded
`reason`: `tmux_not_found` (tmux is not installed or not on `PATH`),
`session_not_found` (the tmux session or server is gone), `timeout`
(`pluk-send` or tmux did not return within 10s, or `pluk-send` hit its own
inner 5 s tmux limit and gave up — reported as exit code 75, or as exit 1
naming `ETIMEDOUT` on stderr on pluk versions without the exit code; a
`pluk-send` timeout is not retried through tmux, because the text may
already be typed,
so check the pane and whether the tmux server is hung), `control_socket`
(`pluk-send` failed and the run dir has a control socket for the session, so
the tmux fallback was skipped to avoid typing into an unrelated tmux session
of the same name; check the session's host, or remove `sessions/<name>.sock`
from the run dir if it was left behind and the session is now on tmux), or
`tmux_error`
(anything else; rerun without `--log-format=json`, where the
`FAILED both methods` line carries the underlying tmux error).

Every `rebuttal_delivery` line also carries `flush` and `match`, the join key
to the detection the delivery belongs to (#657): `flush` is the watcher's
flush counter — the same number the `--json` detection record on stdout
reports as `flush`, and the value `flushCount` reaches in `--diagnostics`
once that detection is counted — and `match` is the index into that record's
`matches` array (the same index its per-match `delivery` field uses). The
failure `reason` exists only on the stderr event and the match only on the
stdout record, and the two timestamps do not line up (the detection is
stamped before the send loop, each delivery event at send time, up to 10 s
later per attempt), so join on `flush` plus `match` rather than on ordering:
with `--json` and `--log-format=json` together, a `failed` line's `reason`
names exactly `matches[match]` of the detection record with the same `flush`
— the match that lost its rebuttal.

Pattern-set degradation has its own event: in `--mode=watch`, pluk loads the
pattern set it classifies with, and a warning about that set is logged as a
`pattern_warn` event (`grep pattern_warn`) carrying only `cli` and a bounded
`reason` — `invalid_pattern` (a pattern in the set is not a valid regular
expression and its detector was disabled), `patterns_fallback`
(`--patterns-dir` had no readable `<cli>.patterns`, so pluk fell back to its
bundled set), or `unrecognized` (a warning from a newer pluk this version
does not classify). Either of the first two means the classifier is running
degraded and may miss states it normally detects; fix the pattern file or the
`--patterns-dir` path and restart.

A watcher that dies logs a `watch_failed` event under `--log-format=json`
(`grep watch_failed`), after which the session is unmonitored and no rebuttals
are sent. It carries `session` and a bounded `reason`: `log_wait_timeout` (no
session log appeared within 60s; check that pluk is capturing and that
`--run-dir`/`PLUK_RUN_DIR` points at its run directory), `io_error` (the log
could not be read; check its type and permissions) or `other`. The plain error
text on stderr carries the detail. Releases 0.16.0 and earlier do not emit this
event, so there check that the watcher process is still running.

## Diagnose

1. `rationguard sessions` — confirm the session is listed and its state and
   tmux column are healthy. If it is missing, check the run directory
   (`--run-dir` takes precedence over `PLUK_RUN_DIR`; default is pluk's
   `$XDG_RUNTIME_DIR/pluk`, else `<tmpdir>/pluk-<uid>`).
2. Confirm the rebuttal mode: `--rebuttal=log` only prints; delivery requires
   `--rebuttal=send`.
3. Project-local excuses are detection-only and never trigger a rebuttal, so
   a match from an untrusted working directory with `rebuttalSent` at 0 is
   expected.
4. The excuse stores (`~/.rationguard` and `./.rationguard`) are re-read on
   every flush, so a pattern promoted by `rationguard add` or a hand-edited
   custom excuse applies to a running watcher on its next flush — no restart
   needed. (A degraded pluk pattern set in `--mode=watch` is separate and does
   require a restart; see `pattern_warn` above.)
5. `--verbose` logs `sendRebuttal: pluk-send failed: <error>` with the
   underlying reason.

## Delivery failing

- `tmux has-session -t <session>`: the tmux session must still exist (not
  applicable to control-socket sessions, see `control_socket` above).
- Confirm `pluk-send` resolves: rationguard prefers the copy bundled with its
  `@hivecommons/pluk` dependency, then falls back to `pluk-send` on `PATH`.
  `npm ls @hivecommons/pluk -g` shows which version is installed. Under
  `--log-format=json` the fallback is not silent: the first resolution that
  has to take it logs one `pluk_send_path_fallback` warn event with a
  bounded `reason` — `pluk_unresolvable` when `@hivecommons/pluk` itself
  cannot be resolved from the watcher, `no_bin_found` when it can but no
  `.bin/pluk-send` link is reachable in the install. A PATH copy taken here
  can be a different version than the pinned dependency and is the usual
  suspect for flag errors in the delivery failures above.
- If a recent upgrade coincides with the onset, treat it as a bad release and
  follow `release-rollback.md` (pin the last known-good version).

## Recover

1. Fix the cause above, then restart the watcher; counters reset on start.
2. Re-run with `--diagnostics` for a few minutes and confirm
   `rebuttalFailed` stays flat while `flushCount` grows.
3. If a code defect is found, file an issue with the final diagnostics line
   (it contains only counters, no session name or output) and use
   `postmortem-template.md` if users were affected.
