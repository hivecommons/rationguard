# Runbook: `rationguard watch` is quiet or rebuttals are not arriving

Use this when a long-running `rationguard watch`/`attach` session appears to
detect nothing, or the agent keeps "standing by" without receiving a rebuttal.
The failure is silent by design (the agent session itself keeps running), so
confirm with counters before assuming the agent is clean.

Related runbooks: `attach-startup-failing.md`, `release-rollback.md`, `postmortem-template.md`.

## Impact

Excuses go undetected or uncorrected for that session only. Nothing is lost
permanently, but the guard is not doing its job until the cause is fixed.

## Detect

Restart (or start a second) watcher with diagnostics enabled; the JSON summary
goes to stderr, never stdout:

```sh
rationguard watch <session> --diagnostics=30 --verbose
```

Read the counters in each `rationguard_diagnostics` line:

| Counter | Meaning if it looks wrong |
|---|---|
| `flushCount` stays 0 | No output is reaching the watcher — pluk is not capturing, or `--run-dir`/`PLUK_RUN_DIR` points at the wrong directory. |
| `flushCount` grows, `cleanCount` equals it | Output is arriving but nothing matches. Expected for a clean agent; suspect the matcher only if excuses are visibly present. |
| `matchCount` grows, `rebuttalSent` is 0, `rebuttalSuppressed` grows | `rebuttalSuppressed` counts every match that was not sent: cooldown (30s per pattern), the 60s post-rebuttal quiet period, a duplicate rebuttal text, confidence below 70%, or a project-local excuse (never auto-sent). Matches that land in the 60s post-rebuttal quiet period are added to `rebuttalSuppressed` without being counted in `matchCount`, so `rebuttalSuppressed` can exceed `matchCount` after a send; those matches are not emitted as detections or recorded as sightings. The five breakdown counters say which path applies and always sum to `rebuttalSuppressed`: `rebuttalSuppressedQuietPeriod`, `rebuttalSuppressedCooldown` and `rebuttalSuppressedDuplicate` are normal under bursts and clear by themselves; `rebuttalSuppressedLowConfidence` or `rebuttalSuppressedProjectLocal` growing with `rebuttalSent` at 0 means the matching excuses can never be auto-sent (raise their keyword coverage, or move a project-local excuse to the user store if you trust it). `--verbose` logs each skip with its pattern. |
| `rebuttalFailed` grows | Detection works but `pluk-send` delivery fails. See "Delivery failing". |
| `bufferFlushedFull` grows quickly | Output volume is overflowing the buffer; matches may be split. Check for a runaway log loop in the agent. |

Delivery fallbacks are also visible without `--verbose`: a failed `pluk-send`
that falls back to tmux is always logged to stderr, and
`--log-format=json` makes each one a bounded JSON line (`event`, `session`,
`delivery`, `timestamp`) that log tooling can count. The event is
`rebuttal_delivery` and `delivery` is `pluk`, `tmux` or `failed`: a rising
`tmux` count means `pluk-send` is failing but the fallback still delivers,
while any `failed` means a rebuttal was lost (`grep rebuttal_delivery` in
logs, then see "Delivery failing"). A `failed` line also carries a bounded
`reason`: `tmux_not_found` (tmux is not installed or not on `PATH`),
`session_not_found` (the tmux session or server is gone), or `tmux_error`
(anything else; rerun without `--log-format=json`, where the
`FAILED both methods` line carries the underlying tmux error).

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
4. `--verbose` logs `sendRebuttal: pluk-send failed: <error>` with the
   underlying reason.

## Delivery failing

- `tmux has-session -t <session>` — the tmux session must still exist.
- Confirm `pluk-send` resolves: rationguard prefers the copy bundled with its
  `@hivecommons/pluk` dependency, then falls back to `pluk-send` on `PATH`.
  `npm ls @hivecommons/pluk -g` shows which version is installed.
- If a recent upgrade coincides with the onset, treat it as a bad release and
  follow `release-rollback.md` (pin the last known-good version).

## Recover

1. Fix the cause above, then restart the watcher; counters reset on start.
2. Re-run with `--diagnostics` for a few minutes and confirm
   `rebuttalFailed` stays flat while `flushCount` grows.
3. If a code defect is found, file an issue with the final diagnostics line
   (it contains only counters, no session name or output) and use
   `postmortem-template.md` if users were affected.
