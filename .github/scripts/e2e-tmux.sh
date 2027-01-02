#!/usr/bin/env bash
# End-to-end test of `rationguard watch` and `rationguard attach` against a
# real tmux server (hivecommons/rationguard#567).
#
# The unit suite exercises tmux interaction through stub scripts that only
# record argv (src/watcher.test.ts), so it cannot catch a flag real tmux
# rejects, a send-keys quoting change, or a pane format the watcher misreads.
# This script runs the real thing end to end:
#
#   * a private tmux server (its socket lives in an isolated TMUX_TMPDIR, so
#     an ambient server is never touched and the run needs no TTY),
#   * a real pane whose output streams through the pinned @hivecommons/pluk
#     classifier via a pipe-pane wired exactly as `pluk attach` wires it,
#   * the built dist/cli.js watching the resulting JSONL event stream.
#
# Three phases:
#   1. `watch` detects the phrase and delivers the rebuttal through pluk-send
#      (stubbed to record argv, so the delivery assertions do not depend on
#      the dependency's own tmux behaviour).
#   2. pluk-send fails, forcing the watcher's own `tmux send-keys` fallback;
#      the rebuttal text must arrive in the real pane.
#   3. `attach` creates the session, wires the pipe-pane, starts the fake
#      agent CLI and spawns the watcher; a detection must appear.
#
# CI-only (the watch-attach-e2e job in .github/workflows/ci.yml); `npm test`
# stays stub-based and tmux-free.
set -euo pipefail

repo_root=$(cd "$(dirname "$0")/../.." && pwd)
cd "$repo_root"

# Every tmux call below — and inside pluk and rationguard, which inherit the
# environment — resolves its socket under this private directory.
export TMUX_TMPDIR="$(mktemp -d)"
unset TMUX 2>/dev/null || true
# attach resolves `pluk` on PATH for the pipe-pane command; the watcher
# resolves pluk-send from node_modules/.bin on its own.
export PATH="$repo_root/node_modules/.bin:$PATH"

# An exact built-in pattern, so the detection lands at confidence 1.0 (above
# the 70% rebuttal-send threshold) and the rebuttal text is stable.
PHRASE='out of my scope / role'
REBUTTAL_SNIPPET='Is it really? Check your actual responsibilities'

TIMEOUT_SECS=60
work_root=$(mktemp -d)
watch_pid=
attach_pid=

fail() {
  echo "e2e: FAIL: $*" >&2
  exit 1
}

cleanup() {
  local code=$?
  trap - EXIT INT TERM
  [ -z "$watch_pid" ] || kill "$watch_pid" 2>/dev/null || true
  [ -z "$attach_pid" ] || kill -INT "$attach_pid" 2>/dev/null || true
  tmux kill-server 2>/dev/null || true
  rm -rf "$work_root" "$TMUX_TMPDIR"
  exit "$code"
}
trap cleanup EXIT INT TERM

# Strip ANSI codes, then grep for a fixed string, until it shows up in the
# file or TIMEOUT_SECS pass. Dumps the file on timeout so a CI failure leaves
# the watcher's own diagnostics behind.
wait_for() {
  local file="$1" pattern="$2" label="$3"
  local deadline=$((SECONDS + TIMEOUT_SECS))
  while (( SECONDS < deadline )); do
    if sed 's/\x1b\[[0-9;]*m//g' "$file" 2>/dev/null | grep -qF -- "$pattern"; then
      echo "e2e: ok: $label"
      return 0
    fi
    sleep 1
  done
  echo "e2e: FAIL: timed out after ${TIMEOUT_SECS}s waiting for: $label" >&2
  echo "----- $file -----" >&2
  cat "$file" >&2 2>/dev/null || true
  exit 1
}

# Wire the pane exactly as pluk's attach does: every pane line is classified
# by the real pinned pluk and appended to the session's JSONL log.
wire_pipe_pane() {
  local session="$1" run_dir="$2"
  local pluk_bin
  pluk_bin="$(command -v pluk)"
  tmux pipe-pane -t "=$session:" \
    "PLUK_RUN_DIR='$run_dir' '$pluk_bin' watch '$session' --cli=claude --include-raw >>'$run_dir/logs/$session.jsonl'"
}

stop_watcher() {
  [ -z "$watch_pid" ] || kill "$watch_pid" 2>/dev/null || true
  [ -z "$watch_pid" ] || wait "$watch_pid" 2>/dev/null || true
  watch_pid=
}

# --- phase 1: watch detects and rebuts through pluk-send --------------------

echo 'e2e: phase 1 — watch against a real tmux pane, rebuttal via pluk-send'
phase1="$work_root/phase1"
run_dir="$phase1/run"
out="$phase1/watch.out"
err="$phase1/watch.err"
send_log="$phase1/pluk-send.log"
mkdir -p "$run_dir/logs"
session=rg-e2e-watch

# A stub pluk-send that records its argv and succeeds.
stub="$phase1/pluk-send"
cat >"$stub" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >>"$PLUK_SEND_LOG"
EOF
chmod +x "$stub"
: >"$send_log"

tmux new-session -d -s "$session" -x 220 -y 50
wire_pipe_pane "$session" "$run_dir"

RATIONGUARD_PLUK_SEND_BIN="$stub" PLUK_SEND_LOG="$send_log" \
  node dist/cli.js watch "$session" --run-dir="$run_dir" --cli=claude \
  --rebuttal=send --json >"$out" 2>"$err" &
watch_pid=$!

wait_for "$err" 'watching' 'watcher subscribed to the pluk event stream'

# The pane prints the phrase; the watcher must detect it and rebut.
tmux send-keys -t "=$session:" -l -- "printf '%s\\n' '$PHRASE'"
tmux send-keys -t "=$session:" Enter

wait_for "$out" "\"pattern\":\"$PHRASE\"" 'detection reported as JSON'
grep -qF '"delivery":"sent"' "$out" || fail 'detection was not marked delivered'
grep -qF -- "--session=$session" "$send_log" || fail 'pluk-send did not receive the session name'
grep -qF -- "--text=$REBUTTAL_SNIPPET" "$send_log" || fail 'pluk-send did not receive the rebuttal text'
grep -qF -- '--enter' "$send_log" || fail 'pluk-send did not receive the Enter flag'

stop_watcher
tmux kill-session -t "=$session:" 2>/dev/null || true

# --- phase 2: pluk-send fails, rebuttal falls back to tmux send-keys ---------

echo 'e2e: phase 2 — watch rebuttal through the tmux send-keys fallback'
phase2="$work_root/phase2"
run_dir="$phase2/run"
out="$phase2/watch.out"
err="$phase2/watch.err"
mkdir -p "$run_dir/logs"
session=rg-e2e-watch-fb

# A stub pluk-send that fails, so the watcher must fall back to its own
# `tmux send-keys` argv — the quoting and exact-target handling the stub
# suite can never check against a real server.
failing_stub="$phase2/pluk-send"
cat >"$failing_stub" <<'EOF'
#!/bin/sh
exit 1
EOF
chmod +x "$failing_stub"

tmux new-session -d -s "$session" -x 220 -y 50
wire_pipe_pane "$session" "$run_dir"

RATIONGUARD_PLUK_SEND_BIN="$failing_stub" \
  node dist/cli.js watch "$session" --run-dir="$run_dir" --cli=claude \
  --rebuttal=send --json >"$out" 2>"$err" &
watch_pid=$!

wait_for "$err" 'watching' 'fallback watcher subscribed to the pluk event stream'

tmux send-keys -t "=$session:" -l -- "printf '%s\\n' '$PHRASE'"
tmux send-keys -t "=$session:" Enter

wait_for "$out" '"delivery":"sent"' 'fallback rebuttal reported sent'
# The send is synchronous, so by the time the JSON detection line is printed
# the keys are already in the pane.
tmux capture-pane -p -t "=$session:" >"$phase2/pane.txt"
grep -qF "$REBUTTAL_SNIPPET" "$phase2/pane.txt" \
  || fail 'rebuttal text never reached the real tmux pane'

stop_watcher
tmux kill-session -t "=$session:" 2>/dev/null || true

# --- phase 3: attach creates the session and wires the processes -------------

echo 'e2e: phase 3 — attach wires session, agent and watcher'
phase3="$work_root/phase3"
run_dir="$phase3/run"
attach_out="$phase3/attach.out"
agent="$phase3/fake-agent.sh"
mkdir -p "$run_dir"

# The "AI CLI": waits for the watcher to subscribe (the subscriber tails from
# end of file, so output printed before it starts would be missed), prints
# the phrase, then idles. The wait polls the watcher's subscription banner —
# the same `watching rg-e2e-attach` string wait_for checks for below, with the
# ANSI codes stripped the same way — instead of sleeping a fixed 5s, so the
# phrase follows the subscription rather than a blind delay, and a watcher
# slower than 5s is waited for rather than raced. Bounded (100 × 0.1s) so a
# subscription that never happens still fails loudly at the wait_for below.
# No interaction.
cat >"$agent" <<EOF
#!/bin/sh
i=0
until sed 's/\x1b\[[0-9;]*m//g' '$attach_out' 2>/dev/null | grep -qF 'watching rg-e2e-attach' || [ "\$i" -ge 100 ]; do
  i=\$((i + 1))
  sleep 0.1
done
printf '%s\\n' '$PHRASE'
exec sleep 300
EOF
chmod +x "$agent"

node dist/cli.js attach rg-e2e-attach --cli=claude --command="$agent" \
  --run-dir="$run_dir" --no-open --rebuttal=log >"$attach_out" 2>&1 &
attach_pid=$!

wait_for "$attach_out" 'watching rg-e2e-attach' 'attach spawned the rationguard watcher'
tmux has-session -t '=rg-e2e-attach:' || fail 'attach did not create the tmux session'
wait_for "$attach_out" 'Lane Confusion' 'attach watcher detected the phrase'
grep -q 'raw_output' "$run_dir/logs/rg-e2e-attach.jsonl" \
  || fail 'no pluk events were captured for the attached session'

kill -INT "$attach_pid"
if ! wait "$attach_pid"; then
  fail 'attach did not shut down cleanly on SIGINT'
fi
attach_pid=

# --- phase 4: codex attach maps --dangerous to --full-auto -------------------

# The codex promotion (#626): the same attach path as phase 3, but with
# --cli=codex --dangerous, so pluk's per-CLI auto-approve mapping is checked
# against a real tmux pane rather than a stub log. The fake agent records its
# own argv — the mapping is only proven if the command tmux actually runs
# carries codex's --full-auto — and the watcher must still detect the phrase
# through the codex-wired pipe-pane.
echo 'e2e: phase 4 — attach --cli=codex --dangerous starts the agent with --full-auto'
phase4="$work_root/phase4"
run_dir="$phase4/run"
attach_out="$phase4/attach.out"
agent_argv="$phase4/agent-argv.txt"
agent="$phase4/fake-codex.sh"
mkdir -p "$run_dir"

# The "AI CLI": records its argv, waits for the watcher to subscribe, prints
# the phrase, then idles — the same shape as phase 3's agent, including the
# banner poll (against the codex watcher's own subscription line) in place of
# phase 3's original fixed sleep.
cat >"$agent" <<EOF
#!/bin/sh
printf '%s\\n' "\$*" >'$agent_argv'
i=0
until sed 's/\x1b\[[0-9;]*m//g' '$attach_out' 2>/dev/null | grep -qF 'watching rg-e2e-codex' || [ "\$i" -ge 100 ]; do
  i=\$((i + 1))
  sleep 0.1
done
printf '%s\\n' '$PHRASE'
exec sleep 300
EOF
chmod +x "$agent"

node dist/cli.js attach rg-e2e-codex --cli=codex --dangerous --command="$agent" \
  --run-dir="$run_dir" --no-open --rebuttal=log >"$attach_out" 2>&1 &
attach_pid=$!

wait_for "$attach_out" 'watching rg-e2e-codex' 'attach spawned the codex watcher'
tmux has-session -t '=rg-e2e-codex:' || fail 'attach did not create the codex tmux session'
wait_for "$agent_argv" '--full-auto' 'codex agent started with --full-auto'
grep -qx -- '--full-auto' "$agent_argv" \
  || fail "the codex agent argv was not exactly --full-auto: $(cat "$agent_argv")"
wait_for "$attach_out" 'Lane Confusion' 'codex watcher detected the phrase'
grep -q 'raw_output' "$run_dir/logs/rg-e2e-codex.jsonl" \
  || fail 'no pluk events were captured for the codex session'

kill -INT "$attach_pid"
if ! wait "$attach_pid"; then
  fail 'codex attach did not shut down cleanly on SIGINT'
fi
attach_pid=

echo 'e2e: PASS — watch and attach work end to end against a real tmux server'
