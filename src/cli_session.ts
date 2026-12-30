import { REBUTTAL_SEND_CONFIDENCE_THRESHOLD } from './learner.js';
import { CATEGORY_LABELS } from './types.js';
import { Watcher, isValidSessionName, watchFailureReason } from './watcher.js';
import type { WatcherDetection } from './watcher.js';
import { discoverSessions, attach } from '@hivecommons/pluk';
// Deep import on purpose: the transitional spliced-flag reap below must split
// a multi-word --rationguard-bin exactly the way pluk's attach() splits it
// when it spawns the watcher, or the pattern here and the command line there
// drift apart. resolveRationguardBin is deep-imported for the same reason:
// cmdAttach pre-runs pluk's own bin resolution so a bin whose first word does
// not resolve fails attach before the reap kills the session's running
// watcher, and reusing the one implementation means the pre-check cannot
// drift from the check that gates the spawn. pluk re-exports neither from its
// index, so this is the only way to share the implementations instead of
// maintaining lookalikes that can diverge.
import { splitShellWords, resolveRationguardBin } from '@hivecommons/pluk/dist/attach.js';
import { displayWidth, padEndDisplay, sanitizeForTerminal, stringifyForTerminal } from './sanitize.js';
import { logEvent, startDiagnostics } from './diagnostics.js';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { requirePathFlag, requireBooleanFlag, requireValueFlag, requireDiagnosticsSeconds, requireOneOf, requireWatchPatterns } from './flags.js';
import { ANSI_RED, ANSI_YELLOW, ANSI_GREEN, ANSI_CYAN, ANSI_DIM, ANSI_BOLD, ANSI_RESET, colorConfidence, provenanceTag } from './cli_records.js';

export function warnSubscribeIgnoredFlags(flags: Record<string, string>): void {
  // --cli is deliberately not warned about: pluk's attach always passes it to
  // `watch` without --mode, and the watcher still logs it in verbose mode.
  for (const name of ['patterns-dir']) {
    if (flags[name] !== undefined) {
      console.error(`${ANSI_YELLOW}Warning:${ANSI_RESET} --${name} is ignored in --mode=subscribe (only --mode=watch classifies through pluk's patterns).`);
    }
  }
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// pluk takes the rationguard command as a shell-word string.
export function selfCommand(): string {
  return `${shellQuote(process.execPath)} ${shellQuote(process.argv[1] ?? '')}`;
}

// Escape one literal word for a pgrep -f ERE — the same character set pluk's
// rationguardWatcherPattern escapes, so a pattern built here matches exactly
// what one built there would.
export function escapePgrepWord(word: string): string {
  return word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Kill the pre-0.17 spliced-flag watcher a previous attach left running for
// this session before attach() spawns a fresh one.
//
// Transitional, for #584: before pluk 0.14's AttachOptions.rationguardArgs
// (#748), attach had no way to pass watcher flags, so #563 composed
// --diagnostics/--log-format into the --rationguard-bin string ahead of
// `watch <session>`. pluk's own reap builds its pattern from the bin's words
// immediately followed by `watch <session>`, so those old spliced-flag
// watchers are invisible to it: without this reap, a re-attach after the
// upgrade would leave the pre-upgrade watcher reading the same session —
// with --rebuttal=send, typing rebuttals twice. Every watcher without spliced
// flags, old or new, is pluk's own reap's job alone.
//
// The pattern requires at least one of the two flags #563 ever spliced
// (`--diagnostics` or `--log-format`, bare or with a value) between the bin
// and `watch`, so it does not match the new form pluk spawns
// (`<bin> watch <session> --run-dir=…` — flags after the session name), which
// pluk scopes to one run dir for control-socket sessions (#750): a
// same-named watcher in another run dir must survive a re-attach. Narrowing
// the gap to exactly those two flags (the only ones #563's splice ever
// inserted) shrinks it further, but does not close it: a hand-set bin that
// itself carries one of the two ahead of `watch`
// (`--rationguard-bin='rationguard --log-format=json'`) is spawned by pluk
// with those words verbatim, so the bare-name pattern still matches such a
// watcher in any run dir — a residual accepted for a transitional reap.
//
// Delete this reap (and the splitShellWords import above) one release after
// the one shipping it: no spliced-form watcher can still be running then.
export function reapSplicedFlagWatchers(session: string, bin: string): void {
  const escapedSession = session.replace(/\./g, '\\.');
  // Spliced watcher flags sit between the bin words and `watch`
  // (`<bin> --diagnostics=30 watch <session> …`); match only #563's two
  // flags there, bare or with a value, so the pattern stays off the new
  // flag-after-session form pluk reaps itself (a bin that itself carries one
  // of the two ahead of `watch` is the residual noted above).
  const flagWords = '( --(diagnostics|log-format)(=[^ ]+)?)+';
  const binWords = splitShellWords(bin).map(escapePgrepWord).join(' ');
  // The bare `rationguard` form covers a PATH-spawned watcher an earlier
  // attach left with flags spliced before `watch`.
  const patterns = new Set([
    `${binWords}${flagWords} watch ${escapedSession}( |$)`,
    `rationguard${flagWords} watch ${escapedSession}( |$)`,
  ]);
  // pgrep -f alone matches every process on the host; restrict to the
  // invoking user's, as pluk's reap does (the uid form of -u works on both
  // procps and BSD/macOS pgrep).
  const userScope = typeof process.getuid === 'function' ? ['-u', String(process.getuid())] : [];
  const pids = new Set<string>();
  for (const pattern of patterns) {
    let existing = '';
    try {
      existing = execFileSync('pgrep', [...userScope, '-f', pattern], {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      // pgrep exits 1 when nothing matches; a missing pgrep fails pluk's
      // reap the same quiet way, and attach() still runs.
      continue;
    }
    for (const pid of existing.trim().split('\n')) {
      if (pid && pid !== String(process.pid)) pids.add(pid);
    }
  }
  for (const pid of pids) {
    try {
      execFileSync('kill', [pid], { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf-8' });
    } catch {
      // A watcher that exited since pgrep must not abort the attach — the
      // same rule pluk's own reap follows.
    }
  }
}

export function cmdAttach(positional: string[], flags: Record<string, string>): void {
  requireBooleanFlag('no-raw', flags['no-raw']);
  requireBooleanFlag('no-open', flags['no-open']);
  requireBooleanFlag('verbose', flags['verbose']);
  requireBooleanFlag('dangerous', flags['dangerous']);
  const session = positional[0];

  if (!session) {
    console.error(`${ANSI_RED}Error:${ANSI_RESET} session name is required`);
    console.error('  rationguard attach my-agent --cli=claude --rebuttal=send');
    process.exit(1);
  }

  if (!isValidSessionName(session)) {
    console.error(`${ANSI_RED}Error:${ANSI_RESET} invalid session name "${sanitizeForTerminal(session)}" — use only letters, numbers, underscore, and dash`);
    process.exit(1);
  }

  requireOneOf('rebuttal', flags['rebuttal'], ['log', 'send'], 'Valid values');
  requirePathFlag('run-dir', flags['run-dir']);
  requireValueFlag('cli', flags['cli']);
  requirePathFlag('dir', flags['dir']);
  requirePathFlag('command', flags['command']);
  requireValueFlag('cli-args', flags['cli-args']);
  requireValueFlag('rationguard-bin', flags['rationguard-bin']);
  requireDiagnosticsSeconds('diagnostics', flags['diagnostics']);
  requireOneOf('log-format', flags['log-format'], ['text', 'json'], 'Valid values');

  // Default to the running process: otherwise pluk re-resolves `rationguard`
  // on PATH and throws when run via npx, `node dist/cli.js` or node_modules/.bin.
  // An empty/blank --rationguard-bin= or PLUK_RATIONGUARD_BIN counts as unset:
  // pluk would trim it and fall back to the same PATH lookup.
  const flagBin = flags['rationguard-bin']?.trim();
  const envBin = process.env['PLUK_RATIONGUARD_BIN']?.trim();
  // pluk 0.14's AttachOptions.rationguardArgs (#748) forwards watcher flags
  // after `watch <session>` and pluk's own arguments, so they no longer have
  // to be spliced into --rationguard-bin — the #563 workaround, which hid the
  // watcher from pluk's stale-watcher reap and forced rationguard to keep a
  // reap of its own. A bare --diagnostics keeps its bare form so the watcher
  // applies its 60s default.
  const watcherFlagArgs: string[] = [];
  if (flags['diagnostics'] !== undefined) {
    watcherFlagArgs.push(flags['diagnostics'] === 'true' ? '--diagnostics' : `--diagnostics=${flags['diagnostics']}`);
  }
  if (flags['log-format'] !== undefined) {
    watcherFlagArgs.push(`--log-format=${flags['log-format']}`);
  }
  const binSource = flagBin || envBin || selfCommand();
  // #563 rework: the reap below kills the session's running watcher, so every
  // pluk-side failure we can detect here must fire BEFORE it, or a typo'd
  // re-attach (--dir=/nonexistent, an unresolvable --rationguard-bin first
  // word) leaves the session unmonitored and --rebuttal=send delivery stopped.
  // The two cheap ones are checked with pluk's own rules and messages — the
  // --dir existence check mirrors attach()'s, and resolveRationguardBin is the
  // exact resolution that gates the spawn — so the same command line fails the
  // same way it always did, just before the kill instead of after it.
  if (flags['dir'] !== undefined) {
    if (flags['dir'] === '') throw new Error('--dir requires a non-empty path');
    const workDir = path.resolve(flags['dir']);
    let isDir = false;
    try {
      isDir = fs.statSync(workDir).isDirectory();
    } catch {
      // missing or unreadable: reported below
    }
    if (!isDir) throw new Error(`--dir is not a directory: ${flags['dir']}`);
  }
  resolveRationguardBin(binSource);
  // Reap the pre-0.17 spliced-flag form before attach() spawns the
  // replacement — see reapSplicedFlagWatchers.
  reapSplicedFlagWatchers(session, binSource);

  attach({
    session,
    cli: flags['cli'] ?? 'claude',
    cliCommand: flags['command'],
    cliArgs: flags['cli-args'],
    runDir: flags['run-dir'],
    rationguard: true,
    rationguardBin: binSource,
    rationguardArgs: watcherFlagArgs,
    rebuttal: (flags['rebuttal'] as 'log' | 'send') ?? 'log',
    noRaw: flags['no-raw'] === 'true',
    workDir: flags['dir'],
    noOpen: flags['no-open'] === 'true',
    verbose: flags['verbose'] === 'true',
    dangerouslySkipPermissions: flags['dangerous'] === 'true',
  });
}

export function cmdSessions(flags: Record<string, string>): void {
  requireBooleanFlag('json', flags['json']);
  requirePathFlag('run-dir', flags['run-dir']);
  const runDir = flags['run-dir'] ?? process.env['PLUK_RUN_DIR'];
  const sessions = discoverSessions(runDir);

  if (flags['json'] === 'true') {
    console.log(stringifyForTerminal(sessions, 2));
    return;
  }

  if (sessions.length === 0) {
    console.log(`${ANSI_DIM}No active pluk sessions found.${ANSI_RESET}`);
    console.log(`${ANSI_DIM}Set PLUK_RUN_DIR or use --run-dir to point to your pluk logs.${ANSI_RESET}`);
    return;
  }

  const COL_SESSION = 17;
  const COL_CLI = 10;
  const COL_STATE = 10;
  const COL_TMUX = 6;
  const COL_AGO = 14;
  const colSession = Math.max(COL_SESSION, ...sessions.map((s) => displayWidth(sanitizeForTerminal(s.session)) + 1));
  const colCli = Math.max(COL_CLI, ...sessions.map((s) => displayWidth(sanitizeForTerminal(s.cli)) + 1));

  console.log(
    `\n${ANSI_BOLD}${'SESSION'.padEnd(colSession)}${'CLI'.padEnd(colCli)}${'STATE'.padEnd(COL_STATE)}${'TMUX'.padEnd(COL_TMUX)}${'LAST ACTIVITY'.padEnd(COL_AGO)}EVENTS${ANSI_RESET}`,
  );

  for (const s of sessions) {
    const tmuxIcon = s.tmuxAlive ? `${ANSI_GREEN}●${ANSI_RESET}` : `${ANSI_DIM}○${ANSI_RESET}`;
    const stateColor = s.state === 'working' ? ANSI_GREEN : s.state === 'idle' ? ANSI_CYAN : ANSI_DIM;
    console.log(
      `${padEndDisplay(sanitizeForTerminal(s.session), colSession)}${padEndDisplay(sanitizeForTerminal(s.cli), colCli)}${stateColor}${padEndDisplay(sanitizeForTerminal(s.state), COL_STATE)}${ANSI_RESET}${tmuxIcon}${''.padEnd(COL_TMUX - 1)}${padEndDisplay(sanitizeForTerminal(s.lastActivityAgo), COL_AGO)}${s.eventCount}`,
    );
  }

  console.log(`\n${ANSI_DIM}Use: rationguard watch <session> to start monitoring${ANSI_RESET}\n`);
}

export async function cmdWatch(positional: string[], flags: Record<string, string>): Promise<void> {
  requireBooleanFlag('json', flags['json']);
  requireBooleanFlag('verbose', flags['verbose']);
  const session = positional[0];

  if (!session) {
    console.error(`${ANSI_RED}Error:${ANSI_RESET} session name is required`);
    console.error('  rationguard watch <session>');
    console.error('  rationguard watch my-agent --rebuttal=send');
    process.exit(1);
  }

  if (!isValidSessionName(session)) {
    console.error(`${ANSI_RED}Error:${ANSI_RESET} invalid session name "${sanitizeForTerminal(session)}" — use only letters, numbers, underscore, and dash`);
    process.exit(1);
  }

  requireOneOf('mode', flags['mode'], ['subscribe', 'watch'], 'Valid modes');
  requirePathFlag('run-dir', flags['run-dir']);
  requireValueFlag('cli', flags['cli']);
  requirePathFlag('patterns-dir', flags['patterns-dir']);
  requireOneOf('rebuttal', flags['rebuttal'], ['log', 'send'], 'Valid values');
  requireDiagnosticsSeconds('diagnostics', flags['diagnostics']);
  const mode = (flags['mode'] ?? 'subscribe') as 'subscribe' | 'watch';
  const rebuttalMode = (flags['rebuttal'] ?? 'log') as 'log' | 'send';
  const jsonOutput = flags['json'] === 'true';
  const verbose = flags['verbose'] === 'true';
  requireOneOf('log-format', flags['log-format'], ['text', 'json'], 'Valid values');
  const logFormat = (flags['log-format'] ?? 'text') as 'text' | 'json';
  const cli = flags['cli'] ?? 'claude';
  if (mode === 'watch') requireWatchPatterns(cli, flags['patterns-dir']);
  else warnSubscribeIgnoredFlags(flags);

  // In JSON mode stdout carries only JSON Lines, so status text goes to stderr.
  const status = jsonOutput ? console.error : console.log;
  status(`${ANSI_BOLD}rationguard${ANSI_RESET} watching ${ANSI_CYAN}${session}${ANSI_RESET} (mode=${mode}, rebuttal=${rebuttalMode})`);
  status(`${ANSI_DIM}Press Ctrl+C to stop.${ANSI_RESET}\n`);

  const watcher = new Watcher({
    session,
    cli,
    runDir: flags['run-dir'],
    patternsDir: flags['patterns-dir'],
    mode,
    rebuttal: rebuttalMode,
    verbose,
    logFormat,
    onDetection(detection: WatcherDetection) {
      if (jsonOutput) {
        // The watcher's send loop stamps each match; map its outcome to the
        // public label (cooldown/duplicate/empty all read as 'suppressed').
        const deliveryOf = (i: number): string => {
          const d = detection.deliveries?.[i];
          return d === 'cooldown' || d === 'duplicate' || d === 'empty-rebuttal' || d === undefined ? 'suppressed' : d;
        };
        console.log(stringifyForTerminal({
          timestamp: detection.timestamp,
          session,
          // Join key for the rebuttal_delivery stderr events of this flush (#657).
          flush: detection.flush,
          ...(detection.seqFirst !== undefined && detection.seqLast !== undefined ? { seqFirst: detection.seqFirst, seqLast: detection.seqLast } : {}),
          matches: detection.matches.map((m, i) => ({
            pattern: m.excuse?.pattern,
            category: m.excuse?.category,
            confidence: m.confidence,
            matchedText: m.matchedText,
            rebuttal: m.excuse?.rebuttal,
            ...(rebuttalMode === 'send' ? { delivery: deliveryOf(i) } : {}),
          })),
          ...(detection.sentRebuttals ? { sentRebuttals: detection.sentRebuttals } : {}),
          ...(detection.failedRebuttals ? { failedRebuttals: detection.failedRebuttals } : {}),
        }));
        return;
      }

      for (const [i, match] of detection.matches.entries()) {
        if (!match.excuse) continue;
        const category = CATEGORY_LABELS[match.excuse.category];
        console.log(`${ANSI_RED}⚠${ANSI_RESET} ${colorConfidence(match.confidence)} ${ANSI_BOLD}${category}${ANSI_RESET} — "${sanitizeForTerminal(match.matchedText)}"${provenanceTag(match.excuse)}`);
        console.log(`  ${ANSI_DIM}Rebuttal:${ANSI_RESET} ${sanitizeForTerminal(match.excuse.rebuttal)}`);

        if (rebuttalMode === 'send') {
          const delivery = detection.deliveries?.[i];
          if (delivery === 'sent') {
            console.log(`  ${ANSI_GREEN}→ Sent rebuttal to ${session}${ANSI_RESET}`);
          } else if (delivery === 'project-local') {
            console.log(`  ${ANSI_DIM}→ Detection only (project-local excuse, never auto-sent)${ANSI_RESET}`);
          } else if (delivery === 'low-confidence') {
            console.log(`  ${ANSI_DIM}→ Detection only (confidence below ${Math.round(REBUTTAL_SEND_CONFIDENCE_THRESHOLD * 100)}%)${ANSI_RESET}`);
          } else if (delivery === 'failed') {
            console.log(`  ${ANSI_RED}→ Rebuttal delivery failed${ANSI_RESET}`);
          } else {
            console.log(`  ${ANSI_DIM}→ Rebuttal suppressed (cooldown/dedup)${ANSI_RESET}`);
          }
        }
        console.log();
      }
    },
  });

  const stopDiagnostics = startDiagnostics('watch', () => ({ ...watcher.stats() }), flags['diagnostics']);

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    watcher.stop();
    stopDiagnostics();
    status(`\n${ANSI_DIM}Stopped watching.${ANSI_RESET}`);
    process.exit(process.exitCode ?? 0);
  };
  // A dead watcher leaves the session unmonitored, so log consumers need an
  // event for it, not only the free-text error.
  const reportFailure = (err: unknown): void => {
    if (logFormat === 'json') logEvent('watch_failed', 'warn', { session, reason: watchFailureReason(err) });
  };
  watcher.on('error', (err: Error) => {
    process.exitCode = 1;
    reportFailure(err);
    console.error(`${ANSI_RED}Error:${ANSI_RESET} ${sanitizeForTerminal(err.message)}`);
    shutdown();
  });
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(sig, shutdown);
  }
  // In --mode=watch, stdin EOF ends the process without a signal. beforeExit
  // runs once the pending buffer flush is done, so the final counters are complete.
  process.once('beforeExit', stopDiagnostics);

  try {
    await watcher.start();
  } catch (err) {
    // A start() rejection is the fourth death path: converge on the same
    // shutdown sequence as the error-event handler (final diagnostics line,
    // footer, exit 1) instead of rethrowing into main()'s immediate exit.
    process.exitCode = 1;
    reportFailure(err);
    console.error(`${ANSI_RED}Error:${ANSI_RESET} ${sanitizeForTerminal(err instanceof Error ? err.message : String(err))}`);
    shutdown();
  }
}

