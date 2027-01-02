/**
 * Opt-in, local-only health diagnostics for `rationguard watch`, mirroring
 * @hivecommons/pluk's `--diagnostics` (#102). Writes one JSON line per
 * period to stderr — never stdout, which may carry `--json` detections —
 * with the bounded counters the watcher accumulates (flush/match/rebuttal
 * outcomes), so an operator running a long-lived watch session can tell a
 * quiet session from one that is repeatedly failing to send rebuttals.
 * The line names only fixed counter categories; no session name, raw
 * output, or other user-provided value is included, and nothing is sent
 * anywhere.
 */
const DIAGNOSTICS_INTERVAL_MS = 60_000;
// Node's setInterval caps timer delays at 2^31 - 1 ms (~24.8 days); larger
// values or Infinity are silently clamped to 1 ms, causing diagnostics spam.
export const MAX_TIMER_DELAY_MS = 2_147_483_647;
// Delays below 1 ms are clamped to 1 ms too, and anything this fast floods stderr.
export const MIN_DIAGNOSTICS_INTERVAL_MS = 1000;

export function isValidDiagnosticsSeconds(seconds: number): boolean {
  const ms = seconds * 1000;
  return Number.isFinite(ms) && ms >= MIN_DIAGNOSTICS_INTERVAL_MS && ms <= MAX_TIMER_DELAY_MS;
}

export function startDiagnostics(
  command: 'watch',
  // pluk's merged subscriber counters include `bytesBehindTail: number | null`
  // (null before the tail starts); a counter the snapshot leaves out (an
  // optional pluk stat) is omitted from the line, as JSON.stringify drops it.
  snapshot: () => Record<string, number | null | undefined>,
  flag: string | undefined,
  write: (line: string) => void = line => process.stderr.write(line + '\n'),
): () => void {
  if (!flag) return () => {};
  const seconds = flag === 'true' ? NaN : Number(flag);
  const intervalMs = isValidDiagnosticsSeconds(seconds) ? seconds * 1000 : DIAGNOSTICS_INTERVAL_MS;
  const startedAt = Date.now();
  const report = (final: boolean): void => {
    try {
      write(JSON.stringify({
        rationguard_diagnostics: 1,
        command,
        uptime_s: Math.round((Date.now() - startedAt) / 1000),
        final,
        ...snapshot(),
      }));
    } catch {
      // Diagnostics must never take the watcher down with them.
    }
  };
  const timer = setInterval(() => report(false), intervalMs);
  timer.unref();
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    report(true);
  };
}

/**
 * Severity of a `logEvent` line, chosen by the call site: `info` for normal
 * operation (a delivered rebuttal) and `warn` for anything an operator should
 * look at (a lost rebuttal, store damage, a skipped lock).
 */
export type EventLevel = 'info' | 'warn';

/**
 * The store-degradation events `src/learner.ts` and `src/storelock.ts` emit
 * when the trusted store is unreadable, corrupt, dropping entries or locked
 * (`store_read_failed`, `store_preserved`, `store_preserve_failed`,
 * `store_entries_dropped`, `store_lock_timeout`). `rationguard hook` mutes
 * them via `muteStoreDegradationEvents`: with exit code 2 the hook's stderr
 * is fed to the agent as its next prompt, so a diagnostics line would put a
 * raw JSON path-bearing record ahead of the rebuttal instead of reaching a
 * person or log tooling. An operator surfaces them for a hook deployment by
 * running `rationguard check --log-format=json` as the same user with the
 * same `HOME` (runbooks/learned-excuses-store.md, #709).
 */
export const STORE_DEGRADATION_EVENTS: readonly string[] = [
  'store_read_failed',
  'store_preserved',
  'store_preserve_failed',
  'store_entries_dropped',
  'store_lock_timeout',
];

const storeDegradationEvents = new Set(STORE_DEGRADATION_EVENTS);
let storeDegradationEventsMuted = false;

/**
 * One-way, process-local mute for the store-degradation events above, set by
 * `cmdHook` before any store load or write runs. One-way because nothing in
 * a hook process ever wants them back on stderr: the process exits right
 * after the challenge decision, and `sighting_record_failed` is already
 * silent there for the same reason.
 */
export function muteStoreDegradationEvents(): void {
  storeDegradationEventsMuted = true;
}

/**
 * Single structured emitter: one JSON line on stderr with a fixed `event`
 * name, a closed-set `level`, an ISO `timestamp`, and a closed set of
 * caller-supplied fields (enum values or filesystem paths, never rebuttal
 * text). The line carries the schema marker `rationguard_event: 1` (mirroring
 * `rationguard_diagnostics: 1`) so line-oriented consumers can evolve the
 * shape later without guessing which version they parsed. When stderr is a
 * TTY and the caller supplies a `human` line, that line is printed instead.
 */
export function logEvent(
  event: string,
  level: EventLevel,
  fields: Record<string, string | number | boolean> = {},
  human?: string,
  write: (line: string) => void = line => console.error(line),
): void {
  // Checked before the TTY human line so a muted event reaches no sink at
  // all — a hook's stderr is the agent's next prompt either way.
  if (storeDegradationEventsMuted && storeDegradationEvents.has(event)) return;
  if (human !== undefined && process.stderr.isTTY) {
    write(human);
    return;
  }
  write(JSON.stringify({ rationguard_event: 1, event, level, ...fields, timestamp: new Date().toISOString() }));
}
