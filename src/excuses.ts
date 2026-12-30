import { DEFAULT_EXCUSES } from './defaults.js';
import fs from 'node:fs';
import path from 'node:path';
import { getTrustedBase, loadCustomExcuses } from './learner.js';
import type { Excuse } from './types.js';

/** Realpath when the directory exists, so a symlinked HOME or cwd compares equal; plain resolve otherwise. */
function canonical(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Assembles the full excuse set: builtins, the user's trusted HOME store,
 * and the (potentially untrusted) project-local store — each tagged with
 * its `source` so callers can tell them apart.
 *
 * Project-local excuses are repo-controlled (untrusted): they are used for
 * detection/display, but their rebuttals must never be auto-sent back into
 * an agent session, and matches on them must never feed recordSighting
 * (which records into the trusted HOME store and counts toward the
 * promotion threshold that only an explicit `rationguard add` crosses —
 * see cli.ts/watcher.ts).
 */
export function getAllExcuses(): Excuse[] {
  const custom = loadCustomExcuses().map((e): Excuse => ({ ...e, source: 'user' }));
  // When cwd is $HOME the project store is the trusted store; loading it again
  // would duplicate every excuse under an untrusted source tag.
  const trusted = getTrustedBase();
  const sameStore = trusted !== null && canonical(trusted) === canonical(path.resolve('.', '.rationguard'));
  const projectCustom = (sameStore ? [] : loadCustomExcuses('.')).map((e): Excuse => ({ ...e, source: 'project' }));
  return [...DEFAULT_EXCUSES, ...custom, ...projectCustom];
}
