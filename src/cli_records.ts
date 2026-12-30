import { recordSighting, listSightings, AUTO_LEARN_CONFIDENCE_THRESHOLD } from './learner.js';
import { getAllExcuses } from './excuses.js';
import { CATEGORY_LABELS } from './types.js';
import type { ExcuseCategory, Excuse } from './types.js';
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
import { sanitizeForTerminal, stringifyForTerminal } from './sanitize.js';
import { requireBooleanFlag, requireValueFlag } from './flags.js';

export const ANSI_RED = '\x1b[31m';
export const ANSI_YELLOW = '\x1b[33m';
export const ANSI_GREEN = '\x1b[32m';
export const ANSI_CYAN = '\x1b[36m';
export const ANSI_DIM = '\x1b[2m';
export const ANSI_BOLD = '\x1b[1m';
export const ANSI_RESET = '\x1b[0m';

// One keyword hit scores 0.45 (the matcher's floor) and renders dim; two hits
// (0.6) render yellow.
const CONFIDENCE_MEDIUM = 0.6;

export function colorConfidence(confidence: number): string {
  if (confidence >= AUTO_LEARN_CONFIDENCE_THRESHOLD) return `${ANSI_RED}${(confidence * 100).toFixed(0)}%${ANSI_RESET}`;
  if (confidence >= CONFIDENCE_MEDIUM) return `${ANSI_YELLOW}${(confidence * 100).toFixed(0)}%${ANSI_RESET}`;
  return `${ANSI_DIM}${(confidence * 100).toFixed(0)}%${ANSI_RESET}`;
}

// Project-local excuses come from the working directory (untrusted); surface
// that provenance wherever an excuse is rendered as text.
export function provenanceTag(excuse: Excuse, label = 'project-local — untrusted'): string {
  return excuse.source === 'project' ? ` ${ANSI_DIM}[${label}]${ANSI_RESET}` : '';
}

export function cmdAdd(positional: string[], flags: Record<string, string>): void {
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
    console.log(`${ANSI_YELLOW}+${ANSI_RESET} Recorded new sighting (${result.count}/3 for auto-promotion)`);
  } else {
    console.log(`${ANSI_YELLOW}↑${ANSI_RESET} Sighting count: ${result.count}/3 for auto-promotion`);
  }
}

export function cmdList(flags: Record<string, string>): void {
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


export function cmdSightings(flags: Record<string, string>): void {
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
