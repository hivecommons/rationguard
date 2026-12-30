#!/usr/bin/env node

import { check, generatePromptBlock } from './checker.js';
import { recordSighting, recordSightingIfEligible, listSightings, AUTO_LEARN_CONFIDENCE_THRESHOLD, REBUTTAL_SEND_CONFIDENCE_THRESHOLD } from './learner.js';
import { getAllExcuses } from './excuses.js';
import { CATEGORY_LABELS } from './types.js';
import type { ExcuseCategory, Excuse, RationguardEvent, SightingRecordFailedEvent } from './types.js';
import { Watcher, isValidSessionName, watchFailureReason } from './watcher.js';
import type { WatcherDetection } from './watcher.js';
import { discoverSessions, attach, type SessionInfo } from '@hivecommons/pluk';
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
import { displayWidth, padEndDisplay, sanitizeForTerminal, stringifyForTerminal, stripTerminalEscapes } from './sanitize.js';
import { logEvent, startDiagnostics } from './diagnostics.js';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { COMMAND_FLAGS, parseFlags, rejectUnsupportedFlags, requirePathFlag, requireBooleanFlag, requireValueFlag, requireDiagnosticsSeconds, requireOneOf, requireWatchPatterns } from './flags.js';

const ANSI_RED = '\x1b[31m';
const ANSI_YELLOW = '\x1b[33m';
const ANSI_GREEN = '\x1b[32m';
const ANSI_CYAN = '\x1b[36m';
const ANSI_DIM = '\x1b[2m';
const ANSI_BOLD = '\x1b[1m';
const ANSI_RESET = '\x1b[0m';

// One keyword hit scores 0.45 (the matcher's floor) and renders dim; two hits
// (0.6) render yellow.
const CONFIDENCE_MEDIUM = 0.6;

function colorConfidence(confidence: number): string {
  if (confidence >= AUTO_LEARN_CONFIDENCE_THRESHOLD) return `${ANSI_RED}${(confidence * 100).toFixed(0)}%${ANSI_RESET}`;
  if (confidence >= CONFIDENCE_MEDIUM) return `${ANSI_YELLOW}${(confidence * 100).toFixed(0)}%${ANSI_RESET}`;
  return `${ANSI_DIM}${(confidence * 100).toFixed(0)}%${ANSI_RESET}`;
}

// Project-local excuses come from the working directory (untrusted); surface
// that provenance wherever an excuse is rendered as text.
function provenanceTag(excuse: Excuse, label = 'project-local — untrusted'): string {
  return excuse.source === 'project' ? ` ${ANSI_DIM}[${label}]${ANSI_RESET}` : '';
}

const HELP = `${ANSI_BOLD}rationguard${ANSI_RESET} — Detect and rebut rationalization patterns in AI agent output

${ANSI_BOLD}QUICK START${ANSI_RESET}

  ${ANSI_CYAN}rationguard attach${ANSI_RESET} my-agent        Start agent + pluk + rationguard in one command
    --cli=claude                       CLI type (claude, copilot, gemini, goose, codex, aider, omp, bob) (default claude)
    --rebuttal=send                    Auto-send rebuttals back to the agent
    --dangerous                        Skip CLI permission prompts (auto-approve all)
    --dir=/path/to/project             Working directory for the agent
    --no-open                          Don't open a terminal window
    --verbose                          Show debug output for each step
    --command=<path>                   Override the CLI executable (bypasses --cli resolution)
    --no-raw                           Don't include raw terminal bytes in the pluk event log
    --cli-args="<args>"                Extra arguments passed to the agent CLI
    --rationguard-bin=<cmd>            Override the rationguard command pluk launches (default: this executable; also PLUK_RATIONGUARD_BIN)
    --run-dir=/var/run/pluk            Pluk run directory
    --log-format=json                  Log the spawned watcher's rebuttal delivery events as JSON lines on stderr
    --diagnostics[=secs]               Periodic bounded health summary from the spawned watcher on stderr (default 60s)

${ANSI_BOLD}USAGE${ANSI_RESET}

  ${ANSI_CYAN}rationguard check${ANSI_RESET} <text>           Check text for excuse patterns
  ${ANSI_CYAN}rationguard check${ANSI_RESET} --file=<path>    Check file contents
  echo "..." | ${ANSI_CYAN}rationguard check${ANSI_RESET}     Check piped input
    --fail-on-match                    Exit 2 when any pattern matches (for hooks/CI gates; 1 = usage error)
    --json                             Output results as JSON
    --log-format=json                  Log match events as JSON lines on stderr

  ${ANSI_CYAN}rationguard hook${ANSI_RESET}                   Stop/AfterAgent hook (Claude Code, Codex, Gemini CLI):
                                     read the hook JSON from stdin, challenge the response by
                                     writing rebuttals to stderr and exiting 2 (0 = nothing to
                                     challenge; reads last_assistant_message or prompt_response)

  ${ANSI_CYAN}rationguard sessions${ANSI_RESET} (alias: ${ANSI_CYAN}ls${ANSI_RESET})   List active pluk-monitored agent sessions
    --run-dir=/var/run/pluk            Pluk run directory
    --json                             Output as JSON

  ${ANSI_CYAN}rationguard watch${ANSI_RESET} <session>        Real-time detection via pluk event stream
    --cli=claude                       CLI type (claude, copilot, gemini, goose, codex, aider, omp, bob) (default claude)
    --mode=subscribe                   subscribe (tail JSONL) or watch (classify stdin)
    --rebuttal=log                     log (print) or send (pluk-send back)
    --run-dir=/var/run/pluk            Pluk run directory
    --patterns-dir=<path>              Override pluk's CLI pattern directory (--mode=watch only)
    --json                             Output detections as JSON
    --verbose                          Show debug output
    --log-format=json                  Log rebuttal delivery (watch) or match (check) events as JSON lines on stderr
    --diagnostics[=secs]               Periodic bounded health summary on stderr (default 60s)

  ${ANSI_CYAN}rationguard prompt${ANSI_RESET}                 Generate a defense table for agent prompts
    --format=yaml                      Output format: markdown (default) or yaml

  ${ANSI_CYAN}rationguard add${ANSI_RESET}                    Record a new excuse sighting (promotes the pattern at 3 total sightings)
    --excuse="<text>"                  The excuse pattern
    --rebuttal="<text>"                How to counter it
    --category=<category>              One of: false-completion, complexity-dodge,
                                       deferral, lane-confusion, partial-credit

  ${ANSI_CYAN}rationguard list${ANSI_RESET}                   Show all known excuses (built-in + custom)
    --json                             Output all excuses as JSON
  ${ANSI_CYAN}rationguard sightings${ANSI_RESET}              Show recorded sightings and their counts
    --json                             Output sightings as JSON

  ${ANSI_CYAN}rationguard help${ANSI_RESET}                   Show this help
  ${ANSI_CYAN}rationguard <command> --help${ANSI_RESET}     Show this help (also -h)

${ANSI_BOLD}REAL-TIME DETECTION${ANSI_RESET}

  ${ANSI_CYAN}rationguard attach${ANSI_RESET} creates a tmux session, starts the AI CLI, wires
  pluk event capture, and runs rationguard in this terminal. A new terminal
  window opens so you can interact with the agent.

  ${ANSI_DIM}# One command — starts claude + opens terminal + watches for excuses${ANSI_RESET}
  rationguard attach my-agent --cli=claude --rebuttal=send

  ${ANSI_DIM}# Start goose in a specific project directory${ANSI_RESET}
  rationguard attach my-agent --cli=goose --dir=/path/to/project

  ${ANSI_DIM}# Watch an already-running session (no attach, just monitor)${ANSI_RESET}
  rationguard watch my-agent --rebuttal=send

${ANSI_BOLD}AUTO-LEARNING${ANSI_RESET}

  When ${ANSI_CYAN}rationguard check${ANSI_RESET} finds no match but the text looks like an excuse,
  use ${ANSI_CYAN}rationguard add${ANSI_RESET} to record a sighting. Only ${ANSI_CYAN}rationguard add${ANSI_RESET} promotes:
  when a pattern's total sighting count (detections included) reaches ${ANSI_BOLD}3${ANSI_RESET},
  ${ANSI_CYAN}rationguard add${ANSI_RESET} promotes it to a custom excuse in ~/.rationguard/custom-excuses.json.
  Sightings recorded from ${ANSI_CYAN}check${ANSI_RESET}/${ANSI_CYAN}watch${ANSI_RESET}/${ANSI_CYAN}hook${ANSI_RESET} detections are
  count-only and never promote.

${ANSI_BOLD}MODES${ANSI_RESET}

  ${ANSI_BOLD}Post-response (detection):${ANSI_RESET}  Pipe agent output through ${ANSI_CYAN}rationguard check${ANSI_RESET}
  ${ANSI_BOLD}Real-time (live):${ANSI_RESET}           ${ANSI_CYAN}rationguard watch${ANSI_RESET} <session> via pluk
  ${ANSI_BOLD}System prompt (prevention):${ANSI_RESET} Inject ${ANSI_CYAN}rationguard prompt${ANSI_RESET} output into agent instructions

${ANSI_BOLD}OUTPUT${ANSI_RESET}

  --json    Output results as JSON
`;

async function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    const chunks: Buffer[] = [];
    process.stdin.on('data', (chunk) => {
      chunks.push(chunk as Buffer);
    });
    process.stdin.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf-8').trim());
    });
  });
}


async function cmdCheck(positional: string[], flags: Record<string, string>): Promise<void> {
  requireBooleanFlag('fail-on-match', flags['fail-on-match']);
  requireBooleanFlag('json', flags['json']);
  requireOneOf('log-format', flags['log-format'], ['text', 'json'], 'Valid values');
  let input = positional.join(' ');

  const fromFile = flags['file'] !== undefined;
  if (fromFile) {
    requirePathFlag('file', flags['file']);
    if (input) {
      console.error(`${ANSI_RED}Error:${ANSI_RESET} Provide text or --file=<path>, not both.`);
      process.exit(1);
    }
    const filePath = flags['file'];
    if (!fs.existsSync(filePath)) {
      console.error(`${ANSI_RED}Error:${ANSI_RESET} File not found: ${sanitizeForTerminal(filePath)}`);
      process.exit(1);
    }
    try {
      input = fs.readFileSync(filePath, 'utf-8');
    } catch (err) {
      console.error(`${ANSI_RED}Error:${ANSI_RESET} Cannot read file ${sanitizeForTerminal(filePath)}: ${sanitizeForTerminal((err as Error).message)}`);
      process.exit(1);
    }
  }

  // An explicit --file (even an empty one) must never be silently replaced by stdin.
  if (!input && !fromFile) {
    input = await readStdin();
  }

  if (!input) {
    console.error(`${ANSI_RED}Error:${ANSI_RESET} No input. Provide text, --file=<path>, or pipe input. Use -- to mark the end of options before positional text.`);
    process.exit(1);
  }

  const jsonLog = flags['log-format'] === 'json';
  const failOnMatch = flags['fail-on-match'] === 'true';
  const allExcuses = getAllExcuses();
  // Strip escapes before matching so inline SGR codes cannot split phrases.
  // Route through logEvent so check lines carry the same `rationguard_event`
  // marker, `level` and `timestamp` as watch's (#564).
  const onMatch = jsonLog
    ? (ev: RationguardEvent) => logEvent(ev.event, 'info', { category: ev.category, confidence: ev.confidence, matched: ev.matched })
    : undefined;
  const onSightingFailed = jsonLog
    ? (ev: SightingRecordFailedEvent) => logEvent(ev.event, 'warn', { reason: ev.reason })
    : undefined;
  const result = check(stripTerminalEscapes(input, ''), { excuses: allExcuses }, { onEvent: onMatch });

  // Eligibility (confidence threshold, project-source exclusion) is decided
  // once in learner.ts and shared with watcher.ts — see recordSightingIfEligible.
  // Learning failures only surface under --log-format=json: hooks read stderr.
  for (const match of result.matches) {
    recordSightingIfEligible(match, { onEvent: onSightingFailed });
  }

  if (flags['json'] === 'true') {
    console.log(stringifyForTerminal(result, 2));
    if (failOnMatch && !result.clean) process.exitCode = 2;
    return;
  }

  if (result.clean) {
    console.log(`${ANSI_GREEN}✓${ANSI_RESET} Clean — no rationalization patterns detected.`);
    return;
  }

  console.log(`${ANSI_RED}✗${ANSI_RESET} Found ${result.matches.length} rationalization pattern(s):\n`);

  for (const match of result.matches) {
    if (!match.excuse) continue;
    const category = CATEGORY_LABELS[match.excuse.category];
    console.log(`  ${colorConfidence(match.confidence)} ${ANSI_BOLD}${category}${ANSI_RESET}`);
    console.log(`     Pattern:  "${sanitizeForTerminal(match.excuse.pattern)}"${provenanceTag(match.excuse)}`);
    console.log(`     Matched:  "${sanitizeForTerminal(match.matchedText)}"`);
    console.log(`     Rebuttal: ${sanitizeForTerminal(match.excuse.rebuttal)}`);
    console.log();
  }
  if (failOnMatch) process.exitCode = 2;
}

// The Stop/AfterAgent hook entry point (Claude Code `Stop`, Codex `Stop`,
// Gemini CLI `AfterAgent`), shipped as a subcommand so the README recipe is
// one settings entry instead of a copied bash script. The hook JSON is
// read from stdin, and the same three guards `watch --rebuttal=send` applies
// decide whether to challenge the response — one challenge per turn
// (`stop_hook_active`), the REBUTTAL_SEND_CONFIDENCE_THRESHOLD floor, and no
// project-local rebuttals. Qualifying rebuttals go to stderr and the exit
// code is 2, which every supported CLI interprets as "keep the agent working
// with stderr as feedback". Anything unreadable, unparsable or clean exits 0:
// a hook error must never trap the agent in a loop, so the command fails open
// exactly like the script recipe did.
async function cmdHook(positional: string[]): Promise<void> {
  if (positional.length > 0) {
    console.error(`${ANSI_RED}Error:${ANSI_RESET} hook takes no arguments; it reads the hook JSON payload from stdin.`);
    process.exit(1);
  }

  const input = await readStdin();
  let payload: unknown;
  try {
    payload = JSON.parse(input);
  } catch {
    // Not JSON (empty stdin included): fail open rather than error.
    return;
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return;
  const record = payload as Record<string, unknown>;

  // One challenge per turn: a turn this hook already continued is skipped.
  if (record['stop_hook_active'] === true) return;

  // Claude Code and Codex pass the response as last_assistant_message,
  // Gemini CLI as prompt_response; accept either without a --cli flag.
  const raw = record['last_assistant_message'];
  const fallback = record['prompt_response'];
  const message = typeof raw === 'string' ? raw : typeof fallback === 'string' ? fallback : '';
  if (message.trim() === '') return;

  const result = check(stripTerminalEscapes(message, ''), { excuses: getAllExcuses() });
  // Record eligible sightings exactly as `check` does; learning failures stay
  // silent because the hook's stderr is the agent's next prompt.
  for (const match of result.matches) {
    recordSightingIfEligible(match);
  }

  const challengeable = result.matches.filter(m =>
    m.excuse !== null && m.excuse.source !== 'project' && m.confidence >= REBUTTAL_SEND_CONFIDENCE_THRESHOLD);
  if (challengeable.length === 0) return;

  for (const match of challengeable) {
    // Same line shape the README script emitted, so a hook consumer cannot
    // tell the subcommand and the script apart.
    console.error(`rationguard: ${sanitizeForTerminal(match.excuse!.category)} — ${sanitizeForTerminal(match.excuse!.rebuttal)}`);
  }
  process.exitCode = 2;
}

function cmdPrompt(flags: Record<string, string>): void {
  requireOneOf('format', flags['format'], ['markdown', 'yaml'], 'Valid values');
  // Project-local excuses come from the (potentially untrusted) working
  // directory — a cloned repo must never inject text into a block that is
  // destined for agent instructions. Builtin + user excuses only.
  const allExcuses = getAllExcuses().filter(e => e.source !== 'project');
  const block = generatePromptBlock({ excuses: allExcuses });

  if (flags['format'] === 'yaml') {
    console.log('rationalization_defense: |');
    for (const line of block.split('\n')) {
      console.log(`  ${line}`);
    }
    return;
  }

  console.log(block);
}

function cmdAdd(positional: string[], flags: Record<string, string>): void {
  requireValueFlag('excuse', flags['excuse']);
  requireValueFlag('rebuttal', flags['rebuttal']);
  const positionalText = positional.join(' ').trim();
  const flagExcuse = flags['excuse']?.trim();
  
  if (positionalText && flagExcuse) {
    console.error(`${ANSI_RED}Error:${ANSI_RESET} Provide excuse text as an argument or --excuse="<text>", not both.`);
    process.exit(1);
  }
  
  const excuse = (positionalText || flagExcuse || '').trim();
  if (!excuse) {
    console.error(`${ANSI_RED}Error:${ANSI_RESET} Provide excuse text as an argument or --excuse="<text>". Use -- to mark the end of options before positional text.`);
    console.error(`  rationguard add "I already handled that" --category=false-completion`);
    process.exit(1);
  }

  // An unknown category would be stored on the sighting as-is and, on the
  // third sighting, promoted into an excuse with no rebuttal that
  // isValidExcuse then silently drops — so reject it up front.
  const rawCategory = flags['category'];
  if (rawCategory !== undefined && !Object.prototype.hasOwnProperty.call(CATEGORY_LABELS, rawCategory)) {
    const valid = Object.keys(CATEGORY_LABELS).join(', ');
    console.error(`${ANSI_RED}Error:${ANSI_RESET} Unknown category "${sanitizeForTerminal(rawCategory)}". Valid categories: ${valid}.`);
    if (rawCategory === 'true') {
      console.error(`  Note: write --category=<name> (with '='); "--category <name>" is parsed as a bare flag and <name> becomes excuse text.`);
    }
    process.exit(1);
  }
  const category = rawCategory as ExcuseCategory | undefined;
  const rebuttal = flags['rebuttal']?.trim() || undefined;

  let result: ReturnType<typeof recordSighting>;
  try {
    result = recordSighting(excuse, category, rebuttal);
  } catch (err) {
    console.error(`${ANSI_RED}Error:${ANSI_RESET} Could not write the trusted store: ${sanitizeForTerminal((err as Error).message)}`);
    process.exit(1);
  }

  if (result.count === 0) {
    console.error(`${ANSI_RED}Error:${ANSI_RESET} Could not determine a home directory for the trusted store; sighting not recorded.`);
    process.exit(1);
  }

  if (result.autoPromoted && result.excuse) {
    console.log(`${ANSI_GREEN}⬆${ANSI_RESET} Auto-promoted to custom excuse! (seen ${result.count} times)`);
    console.log(`   Category: ${CATEGORY_LABELS[result.excuse.category]}`);
    console.log(`   Rebuttal: ${sanitizeForTerminal(result.excuse.rebuttal)}`);
  } else if (result.promoted) {
    console.log(`${ANSI_GREEN}✓${ANSI_RESET} Already promoted (seen ${result.count} times)`);
    if (category || rebuttal) {
      console.log(result.promotedUpdated ? '   Updated promoted excuse' : '   Promoted excuse unchanged');
    }
  } else if (result.isNew) {
    console.log(`${ANSI_YELLOW}+${ANSI_RESET} Recorded new sighting (${result.count}/3 toward promotion)`);
  } else {
    console.log(`${ANSI_YELLOW}↑${ANSI_RESET} Sighting count: ${result.count}/3 toward promotion`);
  }
}

function cmdList(flags: Record<string, string>): void {
  requireBooleanFlag('json', flags['json']);
  const allExcuses = getAllExcuses();

  if (flags['json'] === 'true') {
    console.log(stringifyForTerminal(allExcuses, 2));
    return;
  }

  const grouped = new Map<string, Excuse[]>();
  for (const excuse of allExcuses) {
    const cat = CATEGORY_LABELS[excuse.category];
    if (!grouped.has(cat)) grouped.set(cat, []);
    grouped.get(cat)!.push(excuse);
  }

  for (const [category, excuses] of grouped) {
    console.log(`\n${ANSI_BOLD}${category}${ANSI_RESET}`);
    for (const excuse of excuses) {
      console.log(`  ${ANSI_CYAN}•${ANSI_RESET} ${sanitizeForTerminal(excuse.pattern)}${provenanceTag(excuse, 'project-local')}`);
      console.log(`    ${ANSI_DIM}→ ${sanitizeForTerminal(excuse.rebuttal)}${ANSI_RESET}`);
    }
  }
  console.log();
}


function warnSubscribeIgnoredFlags(flags: Record<string, string>): void {
  // --cli is deliberately not warned about: pluk's attach always passes it to
  // `watch` without --mode, and the watcher still logs it in verbose mode.
  for (const name of ['patterns-dir']) {
    if (flags[name] !== undefined) {
      console.error(`${ANSI_YELLOW}Warning:${ANSI_RESET} --${name} is ignored in --mode=subscribe (only --mode=watch classifies through pluk's patterns).`);
    }
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// pluk takes the rationguard command as a shell-word string.
function selfCommand(): string {
  return `${shellQuote(process.execPath)} ${shellQuote(process.argv[1] ?? '')}`;
}

// Escape one literal word for a pgrep -f ERE — the same character set pluk's
// rationguardWatcherPattern escapes, so a pattern built here matches exactly
// what one built there would.
function escapePgrepWord(word: string): string {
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
function reapSplicedFlagWatchers(session: string, bin: string): void {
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

function cmdAttach(positional: string[], flags: Record<string, string>): void {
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

function cmdSessions(flags: Record<string, string>): void {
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

async function cmdWatch(positional: string[], flags: Record<string, string>): Promise<void> {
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

function cmdSightings(flags: Record<string, string>): void {
  requireBooleanFlag('json', flags['json']);
  const sightings = listSightings();

  if (flags['json'] === 'true') {
    console.log(stringifyForTerminal(sightings, 2));
    return;
  }

  if (sightings.length === 0) {
    console.log(`${ANSI_DIM}No sightings recorded yet. Use ${ANSI_CYAN}rationguard add${ANSI_RESET}${ANSI_DIM} to record excuses.${ANSI_RESET}`);
    return;
  }

  console.log(`\n${ANSI_BOLD}Recorded Sightings${ANSI_RESET} (sorted by frequency)\n`);
  for (const s of sightings) {
    const status = s.promoted
      ? `${ANSI_GREEN}promoted${ANSI_RESET}`
      : `${s.count}/3`;
    const category = CATEGORY_LABELS[s.suggestedCategory];
    console.log(`  ${ANSI_BOLD}${s.count}×${ANSI_RESET} "${sanitizeForTerminal(s.text)}" ${ANSI_DIM}[${category}]${ANSI_RESET} ${status}`);
  }
  console.log();
}

// Shorthand and implicit checks must not silently ignore another command's
// flags either; they keep their own wording because the "command" is text.
function rejectNonCheckFlags(flags: Record<string, string>, name: string): void {
  if (Object.keys(flags).some(flag => flag !== 'help' && !(COMMAND_FLAGS.check as readonly string[]).includes(flag))) {
    const subject = name === '' ? 'Unsupported flag for check' : `Unknown command "${sanitizeForTerminal(name)}"`;
    console.error(`${ANSI_RED}Error:${ANSI_RESET} ${subject}. See rationguard --help.`);
    process.exit(1);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const { command, positional, flags } = parseFlags(args);

  requireBooleanFlag('help', flags['help']);
  if (flags['help'] === 'true') {
    console.log(HELP);
    return;
  }

  switch (command) {
    case 'attach':
      rejectUnsupportedFlags('attach', flags);
      cmdAttach(positional, flags);
      break;
    case 'check':
      rejectUnsupportedFlags('check', flags);
      await cmdCheck(positional, flags);
      break;
    case 'hook':
      rejectUnsupportedFlags('hook', flags);
      await cmdHook(positional);
      break;
    case 'sessions':
    case 'ls':
      rejectUnsupportedFlags('sessions', flags);
      cmdSessions(flags);
      break;
    case 'watch':
      rejectUnsupportedFlags('watch', flags);
      await cmdWatch(positional, flags);
      break;
    case 'prompt':
      rejectUnsupportedFlags('prompt', flags);
      cmdPrompt(flags);
      break;
    case 'add':
      rejectUnsupportedFlags('add', flags);
      cmdAdd(positional, flags);
      break;
    case 'list':
      rejectUnsupportedFlags('list', flags);
      cmdList(flags);
      break;
    case 'sightings':
      rejectUnsupportedFlags('sightings', flags);
      cmdSightings(flags);
      break;
    case 'help':
      console.log(HELP);
      break;
    case '':
      // Implicit check fallback: if we have input (positional text, file flag,
      // or piped stdin alongside a check flag), treat as check; otherwise show help
      const checkFlagGiven = flags['fail-on-match'] !== undefined || flags['json'] !== undefined || flags['log-format'] !== undefined;
      if (positional.length > 0 || flags['file'] !== undefined || (!process.stdin.isTTY && checkFlagGiven)) {
        rejectNonCheckFlags(flags, positional[0] ?? '');
        await cmdCheck(positional, flags);
      } else {
        console.log(HELP);
      }
      break;
    default:
      rejectNonCheckFlags(flags, command);
      await cmdCheck([command, ...positional], flags);
      break;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
