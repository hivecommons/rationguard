#!/usr/bin/env node

import { check, generatePromptBlock } from './checker.js';
import { recordSightingIfEligible, REBUTTAL_SEND_CONFIDENCE_THRESHOLD } from './learner.js';
import { getAllExcuses } from './excuses.js';
import { CATEGORY_LABELS } from './types.js';
import type { RationguardEvent, SightingRecordFailedEvent } from './types.js';
import { sanitizeForTerminal, stringifyForTerminal, stripTerminalEscapes } from './sanitize.js';
import { logEvent } from './diagnostics.js';
import fs from 'node:fs';
import { COMMAND_FLAGS, parseFlags, rejectUnsupportedFlags, requirePathFlag, requireBooleanFlag, requireOneOf } from './flags.js';
import { ANSI_RED, ANSI_GREEN, ANSI_CYAN, ANSI_DIM, ANSI_BOLD, ANSI_RESET, colorConfidence, provenanceTag, cmdAdd, cmdList, cmdSightings } from './cli_records.js';
import { cmdAttach, cmdSessions, cmdWatch } from './cli_session.js';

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
