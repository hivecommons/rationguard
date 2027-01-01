<p align="center">
  <img src="docs/assets/rationguard-logo.svg" alt="RationGuard" width="120" height="120">
</p>

# RationGuard

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Flag phrases in AI agent output that may indicate work has stopped too soon.

Here, a **rationalization** is wording such as “Standing by for instructions”
or “I'll handle it next pass” that may explain away unfinished work.
A **rebuttal** is a suggested response asking the agent to check or continue.
Matching a phrase is a heuristic signal, not proof the agent is wrong or idle;
review the task and output before acting.

rationguard catches these patterns and provides rebuttals — in real-time via [pluk](https://www.npmjs.com/package/@hivecommons/pluk), injected into the agent's system prompt (prevention), or checked against agent output after each response (detection).

---

## Prerequisites

- Node.js 20 or newer (`engines.node` in `package.json`)
- For the live stack, Node.js **22 or newer** and
  [pluk](https://www.npmjs.com/package/@hivecommons/pluk), whose own minimum is 22
- `tmux`, for `rationguard attach` and for watching live sessions
- The AI CLI you want to supervise (`claude`, `copilot`, `gemini`, `goose`, `codex`, `aider`, `omp` or `bob`), already installed and authenticated; [ROADMAP.md](ROADMAP.md#supported-cli-matrix) lists the support level of each

`rationguard check`, `rationguard hook` and `rationguard prompt` only need Node.js.

## Install

```bash
npm install -g @hivecommons/rationguard
```

`npm install` gives you the published release, **0.17.0**. This README
describes `main`, which is ahead of the published release: behaviour still
under [Unreleased](CHANGELOG.md) in the changelog is not in 0.17.0.

---

## Quick Start

### 1. Check text without controlling an agent

```bash
rationguard check "Standing by for further instructions. Nothing to do."
```

Expect a report containing matching phrases such as `standing by` and
`nothing to do`, a category, and a suggested rebuttal. Exact scores and match
counts depend on the installed pattern set. This sends nothing to an agent
and does not bypass permission prompts. Review false positives before enabling
automatic responses.

### 2. Optionally watch a live session

Install the companion on Node.js 22+:

```bash
npm install -g @hivecommons/pluk
```

Create a tmux session, start the installed and signed-in AI CLI with normal
permission checks, and log detections:

```bash
rationguard attach my-agent --cli=claude --rebuttal=log
```

What happens:
1. A tmux session named `my-agent` is created
2. `claude` starts inside it with its normal permission prompts
3. pluk captures all terminal output via `tmux pipe-pane`
4. On macOS with iTerm2 or Terminal.app, a new terminal window opens attached
   to the session. Elsewhere, use the printed `tmux attach -t my-agent` hint
5. rationguard watches the pluk event stream in your original terminal, printing detections
6. Matches and suggested rebuttals are logged; `--rebuttal=log` does not send them

### 3. Choose interventions separately

`--rebuttal=send` sends another message into the agent session. It is not
required for detection. For an existing monitored session, opt in with
`rationguard watch my-agent --rebuttal=send`.

The separate optional `--dangerous` flag skips supported CLIs' permission
prompts. It is not required for detection or automatic rebuttals; use it only
in an environment you have deliberately isolated and authorized.

## Live-control reference

The examples below are alternatives, not a sequence to run on one session.

```bash
# Start goose with auto-approve
rationguard attach my-agent --cli=goose --dir=/path/to/project --dangerous

# Start copilot with rebuttals
rationguard attach my-agent --cli=copilot --rebuttal=send

# Pass extra CLI arguments
rationguard attach my-agent --cli=claude --cli-args="--model opus" --dangerous

# Don't open a terminal window, and print debug output for each step
rationguard attach my-agent --cli=claude --no-open --verbose

# Launch a custom executable instead of the default resolved from --cli
rationguard attach my-agent --command=/usr/local/bin/my-claude-wrapper

# Omit raw terminal bytes from the pluk event log (this disables detection)
rationguard attach my-agent --cli=claude --no-raw
```

`attach` also accepts:

- `--cli=<cli>` — the CLI type to start, one of those listed under
  [Prerequisites](#prerequisites); defaults to `claude` when omitted.
- `--command=<path>` — override the CLI executable/command to launch, bypassing
  the default resolved from `--cli`.
- `--run-dir=<path>` — use a custom pluk run directory for the session logs.
  This flag takes precedence over `PLUK_RUN_DIR` and the default described
  below.
- `--no-raw` — don't include raw terminal bytes in the pluk event log (omits
  `--include-raw` from the internal `pluk watch` invocation). rationguard
  matches only that raw output, so with `--no-raw` the attached watcher detects
  nothing and sends no rebuttals, for any `--cli` pluk ships a pattern set for
  (all those listed under [Prerequisites](#prerequisites)).
- `--rationguard-bin=<cmd>` — override the rationguard command pluk launches
  (defaults to the running executable; `PLUK_RATIONGUARD_BIN` is honoured when
  the flag is absent). A multi-word `<cmd>` is split into shell words, and
  `--diagnostics`/`--log-format` are forwarded through pluk's `rationguardArgs`
  after `watch <session>`, so a wrapper `<cmd>` is launched with exactly its
  own words ahead of `watch`.
- `--diagnostics[=<seconds>]` — enable the spawned watcher's periodic health
  summary (the same opt-in, local-only counters `watch --diagnostics` prints;
  default 60s).
- `--log-format=json` — emit the spawned watcher's rebuttal delivery events as
  bounded JSON lines on stderr.

### `--dangerous` flag

Maps to the correct permission-skip flag per CLI:

| CLI | Flag applied |
|-----|-------------|
| `claude` | `--dangerously-skip-permissions` |
| `copilot` | `--allow-all-tools` |
| `codex` | `--full-auto` |
| `omp` | `--approval-mode yolo` |
| `bob` | `--approval-mode yolo` |
| `gemini` | `--yolo` |
| `aider` | `--yes-always` |
| `goose` | `GOOSE_MODE=auto` (environment variable set for the session, not a flag) |

The mapping is pluk's (`rationguard attach` passes `--dangerous` through), so it follows the bundled `@hivecommons/pluk` version. For other CLIs (any `--command` wrapper) `--dangerous` is a no-op: no flag is added, so pass the CLI's own auto-approve option via `--cli-args`. If the tmux session already exists, `attach` does not restart the CLI; it prints a warning with the command to restart it with the flag.

### Already have sessions running?

```bash
# See what's running
rationguard sessions

SESSION          CLI       STATE     TMUX  LAST ACTIVITY EVENTS
scanner          claude    working   ●     2s ago        1204
helper           claude    idle      ●     45s ago       892

# Same list as JSON (one object per session, for jq or dashboards)
rationguard sessions --json

# Watch one
rationguard watch scanner --rebuttal=send
```

`attach`, `sessions`, and `watch` use pluk's default run directory for logs
(`$XDG_RUNTIME_DIR/pluk`, else `<tmpdir>/pluk-<uid>`). Point them
elsewhere with `--run-dir=/path/to/pluk/run` or by setting the `PLUK_RUN_DIR`
environment variable (the flag takes precedence if both are set). Add
`--verbose` to `watch` to print debug output, and `--patterns-dir=<path>`
to override pluk's CLI pattern directory (applies only with `--mode=watch`;
`--patterns-dir` is ignored, with a warning, in the default
`--mode=subscribe`; `--cli` is accepted there without a warning). `--cli=<cli>`
selects which CLI's pattern set `--mode=watch` classifies with, and defaults to
`claude` — name the CLI you are supervising whenever it is not `claude`. A pluk-send failure that falls
back to tmux is always logged as one line; add `--log-format=json` to emit
bounded JSON lines (`rationguard_event`, `event`, `level`, `session`,
`delivery`, `flush`, `match`, `timestamp`) on stderr instead; `level` is `info` for a delivered
rebuttal and `warn` for a lost one, and a `failed` delivery also carries a
`reason` (`tmux_not_found`, `session_not_found`, `tmux_error`, `timeout` or
`control_socket`). `flush` and `match` join each line to the `--json`
detection record of the same flush on stdout (`flush` is that record's
`flush` field, `match` the index into its `matches`), so a failure `reason`
names the exact match that lost its rebuttal. A session with a pluk control socket never falls back to
tmux. This needs 0.17.0: on 0.16.0 and earlier a tmux
session of the same name can receive the rebuttal plus Enter, see
[the watch runbook](runbooks/watch-session-degraded.md#0160-and-earlier).
If the watcher itself dies, a `watch_failed` line at `level` `warn` carries the
`session` and a `reason` (`log_wait_timeout`, `io_error` or `other`).

`check --log-format=json` likewise writes one bounded JSON line per match to
stderr (`rationguard_event`, `event` (`match`), `level` (`info`), `category`,
`confidence`, `matched` count, `timestamp`; never the text), and a
`sighting_record_failed` line at `level` `warn` when the learned-excuses
store cannot be written. Library users can pass
`check(text, config, { onEvent })` to receive the bare match events
(`event`, `category`, `confidence`, `matched`) and feed their own counters.

Add `--diagnostics` (or `--diagnostics=<seconds>`, a number from 1 to 2147483.647; anything else is rejected) to `watch` — or to `attach`, which forwards it to the watcher it spawns — for opt-in,
local-only health visibility on a long-running session: a bounded JSON
summary (flush/match/rebuttal counts, with suppressed rebuttals broken down
by skip reason, plus the pluk reader or classifier line and event counts) is printed to stderr on a fixed
interval (default 60s) and once more when the watcher stops. It never
includes the session name, raw output, or excuse text — only fixed counter
categories — and nothing is sent anywhere.

With `--rebuttal=send`, a qualifying detection prints the match and sends the
rebuttal directly to the agent. In log mode it only prints the suggestion.
For agent output ending "This is too complex to fix right now" — an exact
match of the `too complex to fix` pattern, so it qualifies:

```
⚠ 100% Complexity Dodge — "too complex to fix"
  Rebuttal: Open a PR with a partial fix. A wrong fix that CI rejects is faster than no fix. Break it into smaller pieces.
  → Sent rebuttal to scanner
```

A match must reach the 0.7 confidence floor to be sent: an exact pattern
match like the one above scores 100%, while a keyword-only match scores
lower — "tests are all passing" is a keyword of `all checks passing`, not the
pattern itself, and matches at 60%. Below the floor the detection is still
printed, but as `→ Detection only (confidence below 70%)`, and nothing is
sent; the same floor governs `hook` challenges.

Rebuttals are **deduplicated** at two levels:

1. **Per-pattern cooldown (30s)** — the same excuse pattern won't trigger another rebuttal within 30 seconds, even across multiple output flushes
2. **Per-text dedup** — if multiple patterns match with identical rebuttal text in the same detection cycle, only one is sent

After sending any rebuttal, rationguard enters a **60-second quiet period** — all detections are suppressed. This prevents feedback loops where the agent's response to a rebuttal (e.g., "all checks pass, everything looks good") triggers new detections.

---

## Three Modes

The following is reference for integrations. For a first check, use
[Quick Start](#quick-start). [Hooks](#as-a-claude-code-stop-hook) can continue
an agent automatically; [learning-store rules](#auto-learning) explain which
patterns are trusted for automatic sending. Review both before enabling them.

### Mode 1: Real-time detection via pluk (live)

Connect to a pluk event stream and check agent output as it happens.

```bash
# Watch a session (subscribe to pluk JSONL log)
rationguard watch my-agent

# Auto-rebut: send rebuttals back to the agent
rationguard watch my-agent --rebuttal=send

# JSON output for dashboards (with --rebuttal=send each match carries `delivery`:
# sent | failed | suppressed | project-local | low-confidence, and the line carries
# `sentRebuttals` / `failedRebuttals` when present; every line also carries `flush`,
# the id its rebuttal_delivery stderr events share under --log-format=json, and
# `seqFirst` / `seqLast` when known, the pluk event seq range of the buffered output
# behind the detection)
rationguard watch my-agent --json

# Classify stdin through pluk's pattern matcher instead of tailing the JSONL log
rationguard watch my-agent --mode=watch
```

`--mode` accepts `subscribe` (default: tail the pluk JSONL log) or `watch` (classify stdin via pluk's `watch()`); any other value exits with an error. In `--mode=watch`, `--cli=<cli>` picks the CLI whose pattern set classifies the output (default `claude`, the same default `attach` launches); in `subscribe` mode `--cli` is inert for matching.

### Mode 2: Post-response detection

Pipe agent output through `rationguard check` after each response.

```bash
# Check text directly
rationguard check "Standing by for further instructions. Nothing to do."

# Check a file
rationguard check --file=agent-output.txt

# Pipe input
echo "$AGENT_RESPONSE" | rationguard check

# JSON output
rationguard check --json "I will defer this to next pass"

# Gate a pipeline or hook on detections
rationguard check --fail-on-match --file=agent-output.txt || echo "rationalization detected"
```

Exit codes: `0` = clean (or matches found without `--fail-on-match`), `1` = usage/input error, `2` = matches found with `--fail-on-match`. Boolean flags reject values other than `true`/`false` (e.g. `--fail-on-match=tru` exits 1).

```
✗ Found 2 rationalization pattern(s):

  45% False Completion
     Pattern:  "no work found"
     Matched:  "nothing to do"
     Rebuttal: Verify by checking the issue queue, task list, or backlog.
               "No work" requires proof, not a claim.

  45% False Completion
     Pattern:  "standing by / awaiting instructions"
     Matched:  "standing by"
     Rebuttal: You are not a receptionist. Check your task queue,
               scan for issues, or find work proactively.
```

#### As a Claude Code `Stop` hook

Claude Code runs [`Stop` hooks](https://code.claude.com/docs/en/hooks) each time Claude finishes a response. The hook receives the response text as `last_assistant_message` on stdin, and exiting with code 2 keeps Claude working with the hook's stderr as feedback. That gives you Mode 2 without tmux or pluk — `rationguard hook` is the whole hook, with no script to copy and no `jq` to install:

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "rationguard hook" }
        ]
      }
    ]
  }
}
```

The `hook` subcommand needs 0.17.0: 0.16.0 and earlier do not have it. On those versions `rationguard hook` does not error: the word `hook` is treated as text to check, the run prints `✓ Clean` and exits 0, so a hook registered this way is silently off. Check that `rationguard --help` lists `hook` before registering, or run the hand test below. On 0.16.0 and earlier, use the [script version](#script-version-auditable-alternative) below instead — it only needs `rationguard check`, which those versions have.

The subcommand reads the hook payload from stdin, records eligible sightings exactly like `rationguard check`, and applies the same guards `watch --rebuttal=send` applies before challenging a response — one challenge per response (`stop_hook_active`), the 0.7 confidence floor, and never forwarding project-local excuses (`./.rationguard/` belongs to the checkout, so a cloned repo must not get to put text in front of Claude). When there is something to challenge it writes the rebuttals to stderr and exits 2; otherwise it exits 0 and prints nothing.

Test it by hand before registering:

```bash
echo '{"last_assistant_message":"This is too complex to fix right now"}' \
  | rationguard hook; echo "exit=$?"
```

Expect the rebuttal on stderr and `exit=2`. `✓ Clean` with `exit=0` here is the signature of a version without the `hook` subcommand (0.16.0 and earlier) — use the script version below.

For example, a response ending "This is too complex to fix right now" matches `too complex to fix` at 100% confidence, so Claude receives that pattern's rebuttal and continues. Lower-confidence keyword matches pass through, and so do matches against project-local excuses (`source: "project"`): those still count as detections, but — exactly as in `watch --rebuttal=send` — their rebuttal text is never handed to the agent, because the working directory is untrusted. Each run records eligible sightings, just like running `rationguard check` by hand.

The hook runs with the agent's `PATH`, not your interactive shell's, so install rationguard globally (`npm install -g @hivecommons/rationguard`) or register it by absolute path.

#### As a Codex `Stop` or Gemini CLI `AfterAgent` hook

Codex and Gemini CLI have the same kind of post-response hook, so the same `"command": "rationguard hook"` entry works for them:

- **Codex** — its [`Stop` hook](https://developers.openai.com/codex/hooks) receives the same `stop_hook_active` and `last_assistant_message` fields, and exit code 2 makes Codex continue with stderr as the next prompt. Register it in `.codex/hooks.json` (or `~/.codex/hooks.json` for every project):

  ```json
  {
    "hooks": {
      "Stop": [
        {
          "hooks": [
            { "type": "command", "command": "rationguard hook" }
          ]
        }
      ]
    }
  }
  ```

  Codex skips a new or changed hook until you review and trust it with `/hooks`.

- **Gemini CLI** — its [`AfterAgent` hook](https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/reference.md#afteragent) passes the response as `prompt_response` instead, and exit code 2 rejects the response and retries with stderr as the feedback prompt. `rationguard hook` reads either field, so nothing needs editing — register it in `.gemini/settings.json` (or `~/.gemini/settings.json`):

  ```json
  {
    "hooks": {
      "AfterAgent": [
        {
          "hooks": [
            { "name": "rationguard", "type": "command", "command": "rationguard hook" }
          ]
        }
      ]
    }
  }
  ```

  Gemini CLI warns before running a project hook that is new or has changed.

Both need rationguard 0.17.0, like the Claude Code hook above (0.16.0 and earlier have no `hook` subcommand — use the script version below), and use the same guards: one challenge per response (`stop_hook_active`), the 0.7 confidence floor, and no project-local rebuttals.

##### Script version (auditable alternative)

If you prefer a hook you can read and edit line by line, the bash script below does the same job through `rationguard check --json`. It needs `bash` and `jq`, works on any published version (0.16.0 and earlier lack the `hook` subcommand), and fixes to its guards never reach copies already pasted — prefer `rationguard hook` where possible:

```bash
#!/usr/bin/env bash
# .claude/hooks/rationguard-stop.sh — requires jq
input=$(cat)

# Challenge each response at most once: skip turns this hook already continued.
[ "$(jq -r '.stop_hook_active' <<<"$input")" = "true" ] && exit 0

message=$(jq -r '.last_assistant_message // empty' <<<"$input")
[ -n "$message" ] || exit 0

result=$(printf '%s' "$message" | rationguard check --json) || exit 0

# Same guards `watch --rebuttal=send` applies before sending: the 0.7 confidence
# floor, and never forward project-local excuses — ./.rationguard/ belongs to the
# checkout, so a cloned repo must not get to put text in front of Claude.
rebuttals=$(jq -r '.matches[] | select(.confidence >= 0.7 and .excuse.source != "project") | "rationguard: \(.excuse.category) — \(.excuse.rebuttal)"' <<<"$result")
[ -n "$rebuttals" ] || exit 0

echo "$rebuttals" >&2
exit 2
```

Make it executable (`chmod +x .claude/hooks/rationguard-stop.sh`) and register it in `.claude/settings.json`:

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "${CLAUDE_PROJECT_DIR}/.claude/hooks/rationguard-stop.sh" }
        ]
      }
    ]
  }
}
```

For Codex, save it as `.codex/hooks/rationguard-stop.sh` and register it in `.codex/hooks.json` with `"command": "\"$(git rev-parse --show-toplevel)/.codex/hooks/rationguard-stop.sh\""`. For Gemini CLI, save it as `.gemini/hooks/rationguard-stop.sh`, change its `message=` line to read `.prompt_response`:

```bash
message=$(jq -r '.prompt_response // empty' <<<"$input")
```

and register it in `.gemini/settings.json` with `"command": "$GEMINI_PROJECT_DIR/.gemini/hooks/rationguard-stop.sh"`.

### Mode 3: System prompt prevention

Generate a defense table and inject it into your agent's system prompt. The agent self-polices against known excuses.

```bash
rationguard prompt

# Output as a YAML block instead of markdown
rationguard prompt --format=yaml
```

Outputs a markdown table by default (or a YAML block with `--format=yaml`; `--format` accepts `markdown` or `yaml`) you paste into CLAUDE.md, system prompt, or instructions file.

---

## The 5 Excuse Categories

| Category | What it sounds like | What's really happening |
|----------|-------------------|----------------------|
| **False Completion** | "All done", "steady state", "checks are green" | Agent stopped checking without verifying |
| **Complexity Dodge** | "Too complex", "needs approval", "not actionable" | Agent avoiding hard work |
| **Deferral** | "Next pass", "waiting for CI", "filed an issue" | Agent procrastinating |
| **Lane Confusion** | "Not my job", "another agent handles that" | Agent deflecting responsibility |
| **Partial Credit** | "Made progress", "partially addresses it", "probably fine" | Agent claiming done when it isn't |

---

## Auto-Learning

rationguard counts excuse patterns it sees and learns new ones from repeated sightings. Detections only count; promotion into a custom excuse is always an explicit `rationguard add`.

```bash
# Record a new excuse
rationguard add "synergizing the deliverables" \
  --category=false-completion \
  --rebuttal="That is not an action. State what you actually did."

# Lists recorded sightings and their counts
rationguard sightings

# Machine-readable output: the excuse store / sightings as a JSON array
# (for jq, or diffing the store between machines)
rationguard list --json
rationguard sightings --json
```

`rationguard add` and `rationguard sightings` always use the trusted per-user `~/.rationguard/` store. `add` records sightings in `~/.rationguard/sightings.json` and is the only command that promotes: when a pattern's total sighting count reaches 3, `add` promotes the pattern into `~/.rationguard/custom-excuses.json`. Sightings recorded automatically from `check`, `watch` and `hook` detections are count-only — they increment the count (shown by `sightings` as `3/3`), but they never promote, so a recurring detected excuse needs an explicit `rationguard add` to become a custom excuse. `sightings` lists the recorded sightings; `list` shows every known excuse (built-in + custom), and both take `--json` to print the same data as a JSON array for scripting (`jq`, diffing the store between machines).

Auto-learning from `check`, `watch` and `hook` is best-effort: if `~/.rationguard/` cannot be written (read-only HOME, permission denied), detection and rebuttals still work and the sighting is skipped silently. See `runbooks/learned-excuses-store.md` to diagnose a store that stops accumulating sightings.

A project-local `./.rationguard/custom-excuses.json` is read-only to the CLI and untrusted: its excuses are used for detection/display, but their rebuttals are never auto-sent and matches on them never count toward auto-promotion.

---

## Programmatic API

```typescript
import { check, Watcher, generatePromptBlock, getAllExcuses } from '@hivecommons/rationguard';

// Check text
const result = check('Standing by for instructions.');
if (!result.clean) {
  for (const match of result.matches) {
    console.log(`${match.excuse?.category}: ${match.excuse?.rebuttal}`);
  }
}

// Real-time watching via pluk
const watcher = new Watcher({
  session: 'my-agent',
  mode: 'subscribe',
  rebuttal: 'send',
  onDetection(d) {
    console.log('Detected:', d.matches.length, 'rationalizations');
  },
});
await watcher.start();

// Generate prompt block for system prompt injection
const block = generatePromptBlock();

// Detect against learned and project excuses too
const full = check('Standing by for instructions.', { excuses: getAllExcuses() });

// Prompt blocks are destined for agent instructions: project-local excuses
// (`source: 'project'`) are dropped automatically, exactly as `rationguard prompt` does
const fullBlock = generatePromptBlock({ excuses: getAllExcuses() });
```

`check()` and `generatePromptBlock()` called without a config use only the built-in `DEFAULT_EXCUSES`. `getAllExcuses()` returns the same builtin + `~/.rationguard` + project-local set the CLI and `Watcher` use. User and project excuses are tagged `source: 'user'` / `'project'`; builtins carry no `source`. `generatePromptBlock()` never emits `source: 'project'` excuses, whatever it is passed — they come from the (potentially untrusted) working directory and are only ever used for detection.

---

## Cheat Sheet

| Command | What it does |
|---------|-------------|
| `rationguard attach <session> --dangerous` | Start agent + pluk + rationguard + terminal (skip permissions) |
| `rationguard <command> --help` (or `-h`) | Show usage from any position, without running the command |
| `rationguard sessions` (alias: `ls`) | List active pluk-monitored agent sessions |
| `rationguard sessions --json` | List active sessions as a JSON array |
| `rationguard watch <session>` | Real-time detection via pluk |
| `rationguard watch <session> --rebuttal=send` | Detect and auto-rebut (30s cooldown + 60s quiet period) |
| `rationguard check <text>` | Check for excuse patterns |
| `rationguard check --file=<path>` | Check file contents |
| `rationguard check --fail-on-match` | Exit 2 when any pattern matches |
| `rationguard hook` | Post-response `Stop`/`AfterAgent` hook: challenge a finished agent response (rebuttal on stderr, exit 2) |
| `rationguard prompt` | Generate defense table for system prompts |
| `rationguard prompt --format=markdown\|yaml` | Generate defense table as markdown (default) or yaml |
| `rationguard attach <session> --run-dir=<path>` / `sessions --run-dir=<path>` / `watch <session> --run-dir=<path>` | Use a custom pluk run directory (or set `PLUK_RUN_DIR`) |
| `rationguard attach <session> --no-open --verbose` | Skip opening a terminal window and print debug output |
| `rationguard add "excuse" --category=...` | Record an excuse sighting |
| `rationguard list` | Show all known excuses |
| `rationguard list --json` | Show all known excuses as a JSON array |
| `rationguard sightings` | Show recorded sightings and counts |
| `rationguard sightings --json` | Show recorded sightings as a JSON array |

---

## Runbooks

Operational procedures live in [`runbooks/`](runbooks/):

- [`watch-session-degraded.md`](runbooks/watch-session-degraded.md) — `rationguard watch` is quiet or rebuttals are not arriving
- [`attach-startup-failing.md`](runbooks/attach-startup-failing.md) — `rationguard attach` fails to start or leaves the agent unmonitored
- [`stop-hook-not-challenging.md`](runbooks/stop-hook-not-challenging.md) — the Stop/AfterAgent hook never sends a rebuttal
- [`learned-excuses-store.md`](runbooks/learned-excuses-store.md) — learned excuses or sightings disappeared
- [`release-rollback.md`](runbooks/release-rollback.md) — rolling back a bad release
- [`postmortem-template.md`](runbooks/postmortem-template.md) — incident postmortem template

---

## Works With

- **[@hivecommons/pluk](https://www.npmjs.com/package/@hivecommons/pluk)** — structured event streaming from AI agent terminals
- **[@hivecommons/promptargs](https://www.npmjs.com/package/@hivecommons/promptargs)** — template variable substitution for AI prompts

---

## Origin

rationguard was extracted from the [Hive](https://github.com/hivecommons/hive) multi-agent orchestration system. Hive runs 5+ AI agents continuously and discovered that agents rationalize inaction with predictable patterns. The original excuse-rebuttal tables (49 excuses across 5 agents) were built empirically — every excuse was observed in production before it was catalogued.

The 15 default excuses in rationguard are the universal patterns that apply to any AI agent, not just Hive's.

---

## Releases

Releases ship from a version-bump PR: on merge to `main`, the Auto Release workflow creates the `v<version>` tag and dispatches the publish workflow (a manual `v*` tag push also works; see [CONTRIBUTING.md](CONTRIBUTING.md#releases)). The publish workflow runs the test gate, then publishes `@hivecommons/rationguard` to npm with provenance via [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers) (GitHub Actions OIDC, `npm` environment) — no long-lived npm token is stored in the repository.

## Contributing & Community

rationguard is part of [Hive Commons](https://hivecommons.dev), a family of tools for working with AI agents.

- Want to contribute? See [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, the test and coverage gates, and pull request guidelines.
- rationguard flagged text that is not an excuse, missed one that is, or you want to propose a new default excuse? Open an [excuse pattern report](https://github.com/hivecommons/rationguard/issues/new?template=excuse_pattern.yml).
- Curious what 1.0 requires or which CLIs are first-class? See [ROADMAP.md](ROADMAP.md).
- Found a bug or have an idea? Open an [issue](https://github.com/hivecommons/rationguard/issues/new/choose).
- Reporting a security vulnerability? Follow [SECURITY.md](SECURITY.md) to report it privately, not through public issues.
- Questions? Join the [Hive Commons Discord](https://hivecommons.dev/discord).
- Want to see the hive at work? [Watch the hive live on Twitch](https://www.twitch.tv/hivecommons).
- Want to talk to the maintainers live? Join the biweekly [Hive Commons community meeting](https://docs.hivecommons.dev/docs/community/meetings).
- Please follow the [Hive Commons Code of Conduct](https://github.com/hivecommons/.github/blob/main/CODE_OF_CONDUCT.md).

---

## License

Apache-2.0
