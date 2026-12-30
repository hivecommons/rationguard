import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { check } from './checker.js';
import { recordSightingIfEligible, rebuttalSendEligibility } from './learner.js';
import { logEvent } from './diagnostics.js';
import { getAllExcuses } from './excuses.js';
import { sanitizeForTerminal, stripTerminalEscapes } from './sanitize.js';
import type { Excuse, CheckResult, MatchResult } from './types.js';
import type { hasControlSocket, PlukEvent, PlukEventType, Subscriber, SubscriberStats as PlukSubscriberStats, WatchOptions, WatchHandle as PlukWatchHandle, WatchStats as PlukWatchStats } from '@hivecommons/pluk';

const RAW_OUTPUT_BUFFER_MAX_LINES = 20;
const RAW_OUTPUT_FLUSH_MS = 2_000;
// Floor for the RATIONGUARD_RAW_OUTPUT_FLUSH_MS test hook, so a typo cannot
// arm a near-zero timer that flushes (and re-reads the excuse stores) on
// every line.
const RAW_OUTPUT_FLUSH_MIN_MS = 10;
const REBUTTAL_COOLDOWN_MS = 30_000;
const POST_REBUTTAL_QUIET_MS = 60_000;
// Delivery runs synchronously, so a sender that never returns would freeze the
// watcher: no detections, no diagnostics lines and no delivery event.
const DELIVERY_TIMEOUT_MS = 10_000;

/**
 * Per-match outcome of the send loop, using the same vocabulary as the
 * `WatcherStats` suppression counters.
 */
export type RebuttalDelivery =
  | 'sent'
  | 'failed'
  | 'project-local'
  | 'low-confidence'
  | 'cooldown'
  | 'duplicate'
  | 'empty-rebuttal';

export interface WatcherDetection {
  event: PlukEvent;
  result: CheckResult;
  matches: MatchResult[];
  timestamp: string;
  /**
   * Join key shared with `rebuttal_delivery` stderr events: the watcher's
   * flush counter (the same value `flushCount` reports in diagnostics) for the
   * flush that produced this detection, so a delivery failure `reason` — which
   * exists only on the stderr event — can be attributed to the exact match in
   * the exact detection without ordering guesses across the two streams (#657).
   */
  flush: number;
  /** First/last pluk `seq` of the raw_output events joined into the flushed buffer; trace a detection back to the session log. */
  seqFirst?: number;
  seqLast?: number;
  sentRebuttals?: string[];
  failedRebuttals?: string[];
  /** Outcome per entry of `matches` (same index); only set with rebuttal 'send'. Undefined for matches without an excuse. */
  deliveries?: (RebuttalDelivery | undefined)[];
}

export interface WatcherOptions {
  session: string;
  cli?: string;
  runDir?: string;
  patternsDir?: string;
  mode: 'subscribe' | 'watch';
  filter?: PlukEventType[];
  rebuttal?: 'log' | 'send';
  quiet?: boolean;
  verbose?: boolean;
  logFormat?: 'text' | 'json';
  onDetection?: (detection: WatcherDetection) => void;
}

// No `.`: tmux reads `a.b` as window.pane, so a dotted name could never be
// an exact session target (matches @hivecommons/pluk >= 0.10.0).
const SESSION_NAME_RE = /^[a-zA-Z0-9_-]+$/;

/**
 * tmux resolves a bare `-t name` by exact match, then prefix, then fnmatch,
 * so when the monitored session is gone (or the name is a typo) the rebuttal
 * and its Enter would be typed into whichever other session shares the
 * prefix. A leading `=` forces an exact session-name match and the trailing
 * `:` makes pane-type commands such as send-keys accept it.
 */
function exactTarget(session: string): string {
  return `=${session}:`;
}

// Emit the PATH-fallback diagnostic once per process, not per delivery.
let warnedPathFallback = false;

/**
 * Resolve the pluk-send binary that matches the @hivecommons/pluk version
 * this package actually depends on, instead of trusting whatever `pluk-send`
 * happens to be first on PATH — a shelled-out lookup can silently diverge
 * from the npm-pinned dependency `Subscriber`/`watch`/`discoverSessions`/
 * `attach` are resolved against (hivecommons/rationguard#77).
 *
 * `RATIONGUARD_PLUK_SEND_BIN` is an internal test hook; it is not documented
 * for end users.
 */
export function resolvePlukSendBin(): string {
  const override = process.env['RATIONGUARD_PLUK_SEND_BIN'];
  if (override) return override;
  let reason = 'pluk_unresolvable';
  try {
    const require = createRequire(import.meta.url);
    const pkgJsonPath = require.resolve('@hivecommons/pluk/package.json');
    // Every pluk bin (pluk, pluk-send, …) is one dist/cli.js that picks its
    // subcommand from the basename it is invoked as, so the path returned
    // here must itself be *named* pluk-send — a .bin link — never the
    // manifest's bin target invoked directly: named cli.js, the same file
    // reads the first --flag as a subcommand and exits on usage. Walk up
    // from pluk's package directory while it stays inside a node_modules
    // tree, probing each level's .bin: a hoisted npm install links
    // pluk-send three directories up, and pnpm, which hides the package
    // under .pnpm, still links node_modules/.bin/pluk-send at the root of
    // the install (#679).
    reason = 'no_bin_found';
    for (let dir = dirname(pkgJsonPath); dir.split(sep).includes('node_modules'); dir = dirname(dir)) {
      const binPath = join(dir, '.bin', 'pluk-send');
      if (existsSync(binPath)) return binPath;
    }
  } catch {
    // @hivecommons/pluk isn't resolvable from here (e.g. an unusual install
    // layout) — fall back to whatever pluk-send is first on PATH.
  }
  if (!warnedPathFallback) {
    warnedPathFallback = true;
    logEvent('pluk_send_path_fallback', 'warn', { reason });
  }
  return 'pluk-send';
}

export function isValidSessionName(session: string): boolean {
  return SESSION_NAME_RE.test(session);
}

/**
 * Collapse CR/LF and other control characters so a rebuttal is delivered as
 * exactly one line followed by one Enter — embedded newlines would otherwise
 * submit extra, attacker-controllable lines to the agent CLI.
 */
function sanitizeRebuttal(rebuttal: string): string {
  return rebuttal.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Why the final delivery attempt failed, as a closed set so the JSON field stays bounded. */
export type DeliveryFailureReason = 'tmux_not_found' | 'session_not_found' | 'tmux_error' | 'timeout' | 'control_socket';

/**
 * Exit code a `pluk-send` that gave up on its own inner per-command tmux
 * limit reports: 75, `EX_TEMPFAIL` in sysexits.h — the conventional code for
 * a temporary failure a one-shot delivery command must not blindly retry.
 * The exit code is pluk's machine-readable timeout signal, so the
 * no-double-delivery guard below does not depend on pluk-send's stderr
 * wording, which is not part of pluk's versioned API and already changed
 * shape once (#595); pluk versions without the code still exit 1, which the
 * stderr-shape fallback keeps covering (hivecommons/rationguard#674).
 */
const PLUK_SEND_INNER_TIMEOUT_EXIT = 75;

/**
 * True when a failed `pluk-send` delivery was a timeout either way: killed by
 * rationguard's own outer limit (`err.code === 'ETIMEDOUT'`), or stopped by
 * pluk's inner per-command tmux limit (5 s in @hivecommons/pluk 0.14.0).
 * The inner limit is decided by the machine-readable signal first —
 * `pluk-send` exits {@link PLUK_SEND_INNER_TIMEOUT_EXIT} (execFileSync
 * reports the child's exit code as `err.status`; Node's own error names like
 * `ETIMEDOUT` stay in `err.code`) — and, for pluk versions without the code,
 * by matching the child's stderr against the shape it surfaces there:
 * exit 1 with the timeout named on stderr (`failed to send to session "…":
 * spawnSync tmux ETIMEDOUT`) instead of an ETIMEDOUT error
 * (hivecommons/rationguard#595). Only the child's stderr is matched — never
 * `err.message`, which embeds the rebuttal text on the failed command line —
 * and only in pluk's inner-timeout shape (`spawnSync … ETIMEDOUT` with no
 * `Command failed:` argv, which an ordinary non-zero tmux exit prefixes to
 * the rebuttal text), so a rebuttal or session name that happens to contain
 * the word cannot read as a timeout and suppress the tmux fallback.
 */
export function plukSendTimedOut(err: unknown): boolean {
  const e = err as { code?: unknown; status?: unknown; stderr?: unknown } | null;
  if (e?.code === 'ETIMEDOUT') return true;
  if (e?.status === PLUK_SEND_INNER_TIMEOUT_EXIT) return true;
  const stderr = String(e?.stderr ?? '');
  return !stderr.includes('Command failed:') && /spawnSync .+ ETIMEDOUT/.test(stderr);
}

/**
 * Classify a tmux send-keys failure without copying any of its text: a
 * missing binary, a session or server that no longer exists, a call that did
 * not return in time, or anything else.
 */
export function classifyTmuxFailure(err: unknown): DeliveryFailureReason {
  const e = err as { code?: unknown; stderr?: unknown } | null;
  if (e?.code === 'ENOENT') return 'tmux_not_found';
  if (e?.code === 'ETIMEDOUT') return 'timeout';
  const stderr = String(e?.stderr ?? '');
  if (/can't find (session|window|pane)|no server running|session not found|error connecting to .+ \(No such file or directory\)/i.test(stderr)) return 'session_not_found';
  return 'tmux_error';
}

/**
 * One bounded JSON line per delivery event: enum/validated fields only, never
 * rebuttal or session content. `flush` and `match` join the line back to the
 * stdout detection record of the same flush: `flush` is the watcher's flush
 * counter (the detection record's `flush` field) and `match` is the index into
 * that record's `matches`, so the failure `reason` — which exists only here —
 * names the match that lost its rebuttal (#657).
 */
function logDeliveryJson(session: string, delivery: 'pluk' | 'tmux' | 'failed', flush: number, match: number, reason?: DeliveryFailureReason): void {
  logEvent('rebuttal_delivery', delivery === 'failed' ? 'warn' : 'info', reason ? { session, delivery, flush, match, reason } : { session, delivery, flush, match });
}

/**
 * Outcome of a rebuttal delivery: `sent` (delivered through pluk-send or the
 * tmux fallback), `failed` (a delivery was attempted and lost — always paired
 * with a `rebuttal_delivery` failed event and a `rebuttalFailed` count), or
 * `skipped` (the rebuttal sanitizes to nothing, so no delivery is attempted
 * and nothing can be lost, #622).
 */
type RebuttalOutcome = 'sent' | 'failed' | 'skipped';

function sendRebuttal(session: string, rebuttalRaw: string, verbose = false, json = false, quiet = false, runDir?: string, flush = 0, match = 0, isControlSocketSession: typeof hasControlSocket = () => false): RebuttalOutcome {
  const rebuttal = sanitizeRebuttal(rebuttalRaw);
  if (!rebuttal) return 'skipped';

  // RATIONGUARD_DELIVERY_TIMEOUT_MS is an internal test hook.
  const timeout = Number(process.env['RATIONGUARD_DELIVERY_TIMEOUT_MS']) || DELIVERY_TIMEOUT_MS;
  const execOpts = { stdio: 'pipe', timeout, killSignal: 'SIGKILL' } as const;

  if (verbose) {
    console.error(`\x1b[2m[rationguard]\x1b[0m sendRebuttal: trying pluk-send`);
  }
  try {
    // pluk-send has to look in the same run dir as the watcher: without it a
    // control-socket session looks like a tmux one and pluk-send itself types
    // into a same-named tmux session.
    const env = runDir?.trim() ? { ...process.env, PLUK_RUN_DIR: runDir } : process.env;
    execFileSync(resolvePlukSendBin(), [`--session=${session}`, `--text=${rebuttal}`, '--enter'], { ...execOpts, env });
    if (verbose) {
      console.error(`\x1b[2m[rationguard]\x1b[0m sendRebuttal: pluk-send succeeded`);
    }
    if (json) logDeliveryJson(session, 'pluk', flush, match);
    return 'sent';
  } catch (err) {
    // pluk-send may have typed the text before it stalled — whether it was
    // killed by the outer limit above or gave up on its own inner tmux limit
    // — so sending it again through tmux could submit the rebuttal twice.
    if (plukSendTimedOut(err)) {
      if (json) {
        logDeliveryJson(session, 'failed', flush, match, 'timeout');
      } else {
        console.error(`\x1b[2m[rationguard]\x1b[0m sendRebuttal: FAILED, pluk-send timed out (no return within ${timeout}ms or pluk's own tmux limit); not retrying through tmux`);
      }
      return 'failed';
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    if (verbose) {
      console.error(`\x1b[2m[rationguard]\x1b[0m sendRebuttal: pluk-send failed: ${sanitizeForTerminal(errMsg).slice(0, 200)}`);
    }
    // A control-socket session is not on tmux, so send-keys could only reach
    // an unrelated session that happens to share its name.
    if (isControlSocketSession(session, runDir)) {
      if (json) {
        logDeliveryJson(session, 'failed', flush, match, 'control_socket');
      } else {
        console.error(`\x1b[2m[rationguard]\x1b[0m sendRebuttal: FAILED, pluk-send failed for a control-socket session; not falling back to tmux`);
      }
      return 'failed';
    }
    if (!json && (verbose || !quiet)) {
      console.error(`\x1b[2m[rationguard]\x1b[0m sendRebuttal: pluk-send failed, falling back to tmux send-keys`);
    }
    try {
      // `--` ends option parsing: tmux otherwise reads a rebuttal that starts
      // with '-' as send-keys flags (-R/-X/-N) instead of literal text.
      execFileSync('tmux', ['send-keys', '-l', '-t', exactTarget(session), '--', rebuttal], execOpts);
      execFileSync('tmux', ['send-keys', '-t', exactTarget(session), 'Enter'], execOpts);
      if (verbose) {
        console.error(`\x1b[2m[rationguard]\x1b[0m sendRebuttal: tmux send-keys succeeded`);
      }
      if (json) logDeliveryJson(session, 'tmux', flush, match);
      return 'sent';
    } catch (err2) {
      const errMsg2 = err2 instanceof Error ? err2.message : String(err2);
      if (json) {
        logDeliveryJson(session, 'failed', flush, match, classifyTmuxFailure(err2));
      } else {
        console.error(`\x1b[2m[rationguard]\x1b[0m sendRebuttal: FAILED both methods: ${sanitizeForTerminal(errMsg2).slice(0, 200)}`);
      }
      return 'failed';
    }
  }
}

const ANSI_DIM = '\x1b[2m';
const ANSI_RESET = '\x1b[0m';

/**
 * Bounded counters a long-lived watch session accumulates. Every field is a
 * fixed-cardinality count — never a raw message, pattern, or session name —
 * so this is safe to snapshot into `--diagnostics` output.
 */
export interface WatcherStats {
  flushCount: number;
  cleanCount: number;
  matchCount: number;
  rebuttalSent: number;
  rebuttalFailed: number;
  rebuttalSuppressed: number;
  /** Breakdown of rebuttalSuppressed by skip path; the six always sum to it. */
  rebuttalSuppressedQuietPeriod: number;
  rebuttalSuppressedCooldown: number;
  rebuttalSuppressedDuplicate: number;
  rebuttalSuppressedLowConfidence: number;
  rebuttalSuppressedProjectLocal: number;
  rebuttalSuppressedEmptyRebuttal: number;
  bufferFlushedFull: number;
}

export function emptyWatcherStats(): WatcherStats {
  return {
    flushCount: 0,
    cleanCount: 0,
    matchCount: 0,
    rebuttalSent: 0,
    rebuttalFailed: 0,
    rebuttalSuppressed: 0,
    rebuttalSuppressedQuietPeriod: 0,
    rebuttalSuppressedCooldown: 0,
    rebuttalSuppressedDuplicate: 0,
    rebuttalSuppressedLowConfidence: 0,
    rebuttalSuppressedProjectLocal: 0,
    rebuttalSuppressedEmptyRebuttal: 0,
    bufferFlushedFull: 0,
  };
}

/**
 * Why pluk reported a pattern-set warning through `WatchOptions.onWarn`, as a
 * closed set so the `pattern_warn` event's JSON field stays bounded. The
 * warning text itself can quote pattern content (regex compile errors name
 * the broken expression), so it is never logged verbatim — only the slug is.
 */
export type PatternWarnReason = 'invalid_pattern' | 'patterns_fallback' | 'unrecognized';

/**
 * Collapse a pluk onWarn report into one of the {@link PatternWarnReason}
 * slugs. The machine-readable signal is consumed first: a pluk that passes
 * the reason slug as a second onWarn argument (`reason`) is classified by
 * that token, which is part of the versioned contract, so a pluk release
 * that rewords its warning text cannot degrade the classification
 * (hivecommons/rationguard#674); an unknown or absent token falls back to
 * matching the message text, where pluk currently warns "… is not a valid
 * regular expression (…); detector disabled" for an unparsable pattern and
 * "patterns-dir … has no readable <cli>.patterns; …" for a fallback to the
 * bundled set. Anything else (a future pluk message shape with no token)
 * maps to `unrecognized` rather than being passed through.
 */
export function patternWarnReason(msg: string, reason?: string): PatternWarnReason {
  if (reason === 'invalid_pattern' || reason === 'patterns_fallback') return reason;
  if (/not a valid regular expression/.test(msg)) return 'invalid_pattern';
  if (/^patterns-dir /.test(msg)) return 'patterns_fallback';
  return 'unrecognized';
}

/** Why `watch` died, as a closed set so the `watch_failed` event stays bounded. */
export type WatchFailureReason = 'log_wait_timeout' | 'io_error' | 'other';

/**
 * Stable code a pluk subscriber tags its log-wait-timeout error with
 * (`err.code = 'PLUK_LOG_WAIT_TIMEOUT'`), so the classification does not
 * depend on the error's message wording, which is not part of pluk's
 * versioned API; pluk versions without the code still carry the
 * "Timeout waiting for <path>" message the fallback below matches
 * (hivecommons/rationguard#674).
 */
const PLUK_LOG_WAIT_TIMEOUT_CODE = 'PLUK_LOG_WAIT_TIMEOUT';

/**
 * Classify a fatal watcher error without copying any of its text, which names
 * log paths. The machine-readable signal is consumed first: a pluk that tags
 * the error with {@link PLUK_LOG_WAIT_TIMEOUT_CODE} is classified by that
 * code. Otherwise pluk's subscriber reports a log that never appeared as
 * "Timeout waiting for <path>"; filesystem failures carry an errno code
 * (`EACCES`), unlike Node's own `ERR_*` codes (a pluk that fails to import).
 */
export function watchFailureReason(err: unknown): WatchFailureReason {
  const e = err as { code?: unknown; message?: unknown } | null;
  if (e?.code === PLUK_LOG_WAIT_TIMEOUT_CODE) return 'log_wait_timeout';
  if (/^Timeout waiting for /.test(String(e?.message ?? ''))) return 'log_wait_timeout';
  if (/^E[A-Z0-9]+$/.test(String(e?.code ?? ''))) return 'io_error';
  return 'other';
}

/**
 * RATIONGUARD_RAW_OUTPUT_FLUSH_MS is an internal test hook, read the same way
 * as RATIONGUARD_DELIVERY_TIMEOUT_MS in sendRebuttal: the CLI tests run the
 * watcher as real subprocesses, where mock timers cannot reach the flush
 * timer, so they shorten the interval instead of sitting out the 2 s default
 * in wall-clock time (the #579 beforeExit ordering is preserved, just faster).
 * Unset, empty, non-numeric or non-positive values keep the production
 * default, and a positive value is clamped to RAW_OUTPUT_FLUSH_MIN_MS so a
 * typo cannot spam flushes.
 */
function rawOutputFlushInterval(): number {
  const override = Number(process.env['RATIONGUARD_RAW_OUTPUT_FLUSH_MS']);
  return Number.isFinite(override) && override > 0 ? Math.max(override, RAW_OUTPUT_FLUSH_MIN_MS) : RAW_OUTPUT_FLUSH_MS;
}

export class Watcher extends EventEmitter {
  /** Current excuse set. The constructor loads it once for the startup log; `flushBuffer` re-reads the stores on every flush (same freshness contract as the one-shot commands), so this is always the set the next flush matches against. */
  private excuses: Excuse[];
  private opts: WatcherOptions;
  private buffer: string[] = [];
  private bufferSeqFirst: number | undefined;
  private bufferSeqLast: number | undefined;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private subscriber: Subscriber | null = null;
  private watchHandle: PlukWatchHandle | null = null;
  /**
   * pluk's own `hasControlSocket`, set by start() before any event can arrive.
   * Not a static import: this module must stay importable when pluk is not
   * resolvable (see resolvePlukSendBin).
   */
  private isControlSocketSession: typeof hasControlSocket | undefined;
  private verbose: boolean;
  private flushCount = 0;
  private rebuttalCooldowns: Map<string, number> = new Map();
  private lastRebuttalSentAt = 0;
  private stats_: WatcherStats = emptyWatcherStats();

  constructor(opts: WatcherOptions) {
    super();
    if (opts.rebuttal === 'send' && !isValidSessionName(opts.session)) {
      throw new Error(`Invalid session name: ${opts.session}`);
    }
    this.opts = opts;
    this.excuses = getAllExcuses();
    this.verbose = opts.verbose ?? false;
  }

  private log(msg: string): void {
    if (this.verbose) {
      console.error(`${ANSI_DIM}[rationguard]${ANSI_RESET} ${msg}`);
    }
  }

  /**
   * Print-safety boundary for values interpolated into verbose log lines
   * that rationguard does not own: excuse patterns/rebuttals (the
   * project-local store is repo-controlled) and pluk event fields. Same
   * rule cli.ts applies to everything it prints.
   */
  private safe(value: unknown): string {
    return sanitizeForTerminal(String(value ?? ''));
  }

  /**
   * Snapshot of bounded counters since the watcher started (see WatcherStats).
   * In `--mode=watch` the pluk classifier's own health counters
   * (PlukWatchStats: `linesSeen`, `classifyErrors`, `inputErrors`,
   * `emitErrors`, …) are merged in, so a diagnostics line shows why pluk is
   * quiet (classifier or input failures) alongside rationguard's counters.
   * In subscribe mode the log reader's counters (PlukSubscriberStats:
   * `linesRead`, `malformedLines`, …) are merged instead, so a `flushCount`
   * of 0 can be told apart from a log nothing could be parsed from.
   */
  stats(): WatcherStats & Partial<PlukWatchStats & PlukSubscriberStats> {
    return {
      ...this.stats_,
      ...(this.watchHandle ? this.watchHandle.stats() : {}),
      ...(this.subscriber ? this.subscriber.stats() : {}),
    };
  }

  async start(): Promise<void> {
    this.log(`starting watcher: session=${this.opts.session} mode=${this.opts.mode} cli=${this.opts.cli ?? 'claude'} rebuttal=${this.opts.rebuttal ?? 'none'}`);
    this.log(`loaded ${this.excuses.length} excuses across ${new Set(this.excuses.map(e => e.category)).size} categories`);
    const pluk = await import('@hivecommons/pluk');
    this.isControlSocketSession = pluk.hasControlSocket;

    if (this.opts.mode === 'subscribe') {
      this.log(`subscribing to JSONL log (runDir=${this.opts.runDir ?? 'default'})`);
      this.subscriber = new pluk.Subscriber({
        session: this.opts.session,
        runDir: this.opts.runDir,
        filter: this.opts.filter ?? ['raw_output', 'state_change'],
        verbose: this.verbose,
      });

      this.subscriber.on('event', (event: PlukEvent) => this.handleEvent(event));
      this.subscriber.on('error', (err: Error) => this.emit('error', err));

      await this.subscriber.start();
    } else {
      this.log('starting in watch mode (classifying stdin)');
      this.watchHandle = pluk.watch({
        session: this.opts.session,
        cli: this.opts.cli ?? 'claude',
        patternsDir: this.opts.patternsDir,
        includeRaw: true,
        // The optional second argument is pluk's machine-readable reason token
        // (hivecommons/rationguard#674); a pluk that passes only the message
        // leaves it undefined and the text fallback classifies.
        onWarn: (msg: string, reason?: string) => this.handlePatternWarn(msg, reason),
        onEvent: (event: PlukEvent) => this.handleEvent(event),
      });
    }
  }

  /**
   * pluk reports a degraded pattern set — an invalid regex that disabled a
   * detector, or a fallback to the bundled patterns — through onWarn with a
   * human-readable message. Collapse it to a bounded `pattern_warn` event
   * (cli + reason slug, never the message) so a degraded classifier is
   * visible under `--log-format=json` instead of silently degrading.
   */
  private handlePatternWarn(msg: string, reasonToken?: string): void {
    const reason = patternWarnReason(msg, reasonToken);
    const cli = this.opts.cli ?? 'claude';
    logEvent(
      'pattern_warn',
      'warn',
      { cli, reason },
      `rationguard: pluk pattern warning for ${cli} (${reason}); the pattern set is degraded, see the runbook`,
    );
  }

  stop(): void {
    if (this.subscriber) this.subscriber.stop();
    if (this.watchHandle) this.watchHandle.stop();
    this.flushBuffer();
    if (this.flushTimer) clearTimeout(this.flushTimer);
  }

  private handleEvent(event: PlukEvent): void {
    if (event.type === 'raw_output') {
      this.buffer.push(event.data['line'] ?? '');
      if (this.bufferSeqFirst === undefined) this.bufferSeqFirst = event.seq;
      this.bufferSeqLast = event.seq;
      this.scheduleFlush();

      if (this.buffer.length >= RAW_OUTPUT_BUFFER_MAX_LINES) {
        this.log(`buffer full (${RAW_OUTPUT_BUFFER_MAX_LINES} lines), flushing`);
        this.stats_.bufferFlushedFull++;
        this.flushBuffer();
      }
      return;
    }

    if (event.type === 'state_change') {
      this.log(`state_change: ${this.safe(event.data['from'])} → ${this.safe(event.data['to'])}`);
      if (event.data['to'] === 'idle') {
        this.flushBuffer();
      }
    }

    this.emit('pluk-event', event);
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushBuffer();
    }, rawOutputFlushInterval());
  }

  private flushBuffer(): void {
    if (this.buffer.length === 0) return;

    // Re-read the stores on every flush so a running watcher has the same
    // freshness contract as the one-shot commands (check/hook/prompt load the
    // full set per invocation): a pattern promoted by `rationguard add`, or a
    // hand-edited custom or project-local excuse, is detected by the next
    // flush instead of only by watchers started after the change (#675).
    // Flushes fire on the RAW_OUTPUT_FLUSH_MS inactivity timer, a full
    // buffer, an idle transition and stop(), so the reload rate is bounded
    // by output rate, not time; getAllExcuses() parses two small JSON files,
    // so a plain per-flush reload stays cheap.
    // Project-local entries stay detection-only: getAllExcuses re-applies the
    // `source` tag on every load.
    this.excuses = getAllExcuses();

    this.flushCount++;
    this.stats_.flushCount++;
    const lineCount = this.buffer.length;
    const text = this.buffer.join('\n');
    this.buffer = [];
    const seqFirst = this.bufferSeqFirst;
    const seqLast = this.bufferSeqLast;
    this.bufferSeqFirst = undefined;
    this.bufferSeqLast = undefined;

    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    // Strip escapes before matching so inline SGR codes cannot split phrases.
    // Uses the shared helper from sanitize.ts so this cleanup can't drift
    // out of sync with the operator-facing print-safety boundary.
    const stripped = stripTerminalEscapes(text, '').trim();
    const preview = stripped.slice(0, 200).replace(/\n/g, ' ');
    this.log(`flush #${this.flushCount}: checking ${lineCount} lines (${text.length} chars)`);
    this.log(`flush #${this.flushCount}: text: "${preview}${stripped.length > 200 ? '...' : ''}"`);
    const result = check(stripped, { excuses: this.excuses });

    if (result.clean) {
      this.log(`flush #${this.flushCount}: clean`);
      this.stats_.cleanCount++;
    }

    const quietRemaining = POST_REBUTTAL_QUIET_MS - (Date.now() - this.lastRebuttalSentAt);
    if (!result.clean && quietRemaining > 0) {
      this.log(`flush #${this.flushCount}: ${result.matches.length} match(es) suppressed (post-rebuttal quiet period, ${Math.round(quietRemaining / 1000)}s remaining)`);
      // Same precedence as the send loop below: never-sendable matches
      // (project-local, low confidence) keep their permanent counters so the
      // quiet window cannot mask them (#643); the rest are transient. The
      // never-sendable classification is the shared gate from learner.ts, so
      // this block cannot drift from the send loop or the Stop hook.
      for (const match of result.matches) {
        this.stats_.rebuttalSuppressed++;
        const eligibility = rebuttalSendEligibility(match);
        if (eligibility === 'project-local') {
          this.stats_.rebuttalSuppressedProjectLocal++;
        } else if (eligibility === 'low-confidence') {
          this.stats_.rebuttalSuppressedLowConfidence++;
        } else {
          this.stats_.rebuttalSuppressedQuietPeriod++;
        }
      }
      return;
    }

    if (!result.clean) {
      this.log(`flush #${this.flushCount}: ${result.matches.length} match(es) found`);
      this.stats_.matchCount += result.matches.length;
      const detection: WatcherDetection = {
        event: {
          v: 1,
          ts: new Date().toISOString(),
          seq: 0,
          pid: process.pid,
          session: this.opts.session,
          pane: '0',
          source: 'rationguard',
          type: 'raw_output',
          data: { line: text },
        },
        result,
        matches: result.matches,
        timestamp: new Date().toISOString(),
        flush: this.flushCount,
        ...(typeof seqFirst === 'number' && typeof seqLast === 'number' ? { seqFirst, seqLast } : {}),
      };

      for (const match of result.matches) {
        // Eligibility (confidence threshold, project-source exclusion) is
        // decided once in learner.ts and shared with cli.ts — see
        // recordSightingIfEligible.
        recordSightingIfEligible(match, {
          onEvent: ev => logEvent(ev.event, 'warn', { reason: ev.reason }),
        });
      }

      if (this.opts.rebuttal === 'send') {
        const now = Date.now();
        const sent: string[] = [];
        const failed: string[] = [];
        const sentTexts = new Set<string>();
        const deliveries: (RebuttalDelivery | undefined)[] = [];
        detection.deliveries = deliveries;
        for (const match of result.matches) {
          const slot = deliveries.length;
          deliveries.push(undefined);
          if (!match.excuse) continue;
          // The never-send policy (source trust, confidence floor) is decided
          // once in learner.ts and shared with the Stop hook — see
          // rebuttalSendEligibility. Only the transient suppressions below
          // (cooldown, duplicate, empty rebuttal) are send-loop state.
          const eligibility = rebuttalSendEligibility(match);
          if (eligibility === 'project-local') {
            this.log(`skipping rebuttal for "${this.safe(match.excuse.pattern)}" (project-local excuse — untrusted working directory, detection only)`);
            this.stats_.rebuttalSuppressed++;
            this.stats_.rebuttalSuppressedProjectLocal++;
            deliveries[slot] = 'project-local';
            continue;
          }
          if (eligibility === 'low-confidence') {
            this.log(`skipping rebuttal for "${this.safe(match.excuse.pattern)}" (low confidence ${Math.round(match.confidence * 100)}%, detection only)`);
            this.stats_.rebuttalSuppressed++;
            this.stats_.rebuttalSuppressedLowConfidence++;
            deliveries[slot] = 'low-confidence';
            continue;
          }
          const key = match.excuse.pattern;
          const lastSent = this.rebuttalCooldowns.get(key) ?? 0;
          if (now - lastSent < REBUTTAL_COOLDOWN_MS) {
            this.log(`skipping rebuttal for "${this.safe(key)}" (cooldown, ${Math.round((REBUTTAL_COOLDOWN_MS - (now - lastSent)) / 1000)}s remaining)`);
            this.stats_.rebuttalSuppressed++;
            this.stats_.rebuttalSuppressedCooldown++;
            deliveries[slot] = 'cooldown';
            continue;
          }
          if (sentTexts.has(match.excuse.rebuttal)) {
            this.log(`skipping duplicate rebuttal text for "${this.safe(key)}"`);
            this.rebuttalCooldowns.set(key, now);
            this.stats_.rebuttalSuppressed++;
            this.stats_.rebuttalSuppressedDuplicate++;
            deliveries[slot] = 'duplicate';
            continue;
          }
          this.log(`sending rebuttal to ${this.opts.session}: "${this.safe(match.excuse.rebuttal.slice(0, 80))}..."`);
          const outcome = sendRebuttal(this.opts.session, match.excuse.rebuttal, this.verbose, this.opts.logFormat === 'json', this.opts.quiet, this.opts.runDir, detection.flush, slot, this.isControlSocketSession);
          if (outcome === 'skipped') {
            // Nothing to send is a bounded skip, never a lost delivery: no
            // attempt was made, so no rebuttal_delivery event either — the
            // same rule the other suppression paths follow. The skip does not
            // consume the per-pattern cooldown, so a later match with a fixed
            // rebuttal sends immediately (#622).
            this.log(`no rebuttal to send for "${this.safe(key)}" (rebuttal is empty after sanitizing — nothing to deliver)`);
            this.stats_.rebuttalSuppressed++;
            this.stats_.rebuttalSuppressedEmptyRebuttal++;
            deliveries[slot] = 'empty-rebuttal';
            continue;
          }
          // Cooldown is consumed by an attempted delivery (sent or failed),
          // never by a skip.
          this.rebuttalCooldowns.set(key, now);
          this.log(`rebuttal ${outcome === 'sent' ? 'DELIVERED' : 'FAILED'}`);
          if (outcome === 'sent') {
            this.stats_.rebuttalSent++;
            deliveries[slot] = 'sent';
            sent.push(key);
            sentTexts.add(match.excuse.rebuttal);
          } else {
            this.stats_.rebuttalFailed++;
            deliveries[slot] = 'failed';
            failed.push(key);
          }
        }
        if (failed.length > 0) {
          detection.failedRebuttals = failed;
        }
        if (sent.length > 0) {
          this.lastRebuttalSentAt = Date.now();
          detection.sentRebuttals = sent;
          this.log(`sent ${sent.length} unique rebuttal(s) for: ${this.safe(sent.join(', '))} (quiet period: ${POST_REBUTTAL_QUIET_MS / 1000}s)`);
        }
      }

      this.emit('detection', detection);

      if (this.opts.onDetection) {
        this.opts.onDetection(detection);
      }
    }
  }
}

export function createWatcher(opts: WatcherOptions): Watcher {
  return new Watcher(opts);
}
