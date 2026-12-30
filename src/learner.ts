import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CATEGORY_LABELS } from './types.js';
import type { Excuse, ExcuseCategory, MatchResult, RecordSightingIfEligibleOptions } from './types.js';
import { isStopWord } from './stopwords.js';
import { logEvent } from './diagnostics.js';
import { withStoreLock } from './storelock.js';
export { withStoreLock, reclaimStaleLock, releaseOwnLock } from './storelock.js';
export type { StoreLockOptions } from './storelock.js';

const SIGHTINGS_FILE = 'sightings.json';
const AUTO_ADD_THRESHOLD = 3;

/**
 * Minimum confidence for a match to be eligible for auto-learning. Shared by
 * every call site that decides whether to call `recordSighting` so the
 * threshold can't drift between them (see `recordSightingIfEligible`).
 */
export const AUTO_LEARN_CONFIDENCE_THRESHOLD = 0.7;

/**
 * Minimum confidence for `watch --rebuttal=send` to inject a rebuttal into the
 * agent session. Lower-confidence matches (e.g. a single keyword hit) are
 * still reported but never auto-sent.
 */
export const REBUTTAL_SEND_CONFIDENCE_THRESHOLD = AUTO_LEARN_CONFIDENCE_THRESHOLD;

interface Sighting {
  text: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  suggestedCategory: ExcuseCategory;
  suggestedRebuttal: string;
  promoted: boolean;
}

interface SightingsStore {
  sightings: Sighting[];
}

/**
 * Resolves the trusted per-user store directory (~/.rationguard), or null
 * when no home directory can be determined. This must NEVER fall back to
 * the current working directory: the cwd is an untrusted project checkout,
 * and excuses loaded from the no-projectDir path are tagged `source: 'user'`
 * (trusted) by getAllExcuses — a cwd fallback would let a cloned repo's
 * .rationguard/custom-excuses.json bypass every project-source guard
 * (rebuttal auto-send, prompt-block inclusion, sighting auto-promotion).
 */
export function getTrustedBase(): string | null {
  let home = process.env['HOME'];
  if (!home) {
    try {
      home = os.homedir();
    } catch {
      home = undefined;
    }
  }
  if (!home || !path.isAbsolute(home)) return null;
  return path.join(home, '.rationguard');
}

function getBaseDir(projectDir?: string): string | null {
  return projectDir ? path.join(projectDir, '.rationguard') : getTrustedBase();
}

function getStorePath(projectDir?: string): string | null {
  const base = getBaseDir(projectDir);
  return base ? path.join(base, SIGHTINGS_FILE) : null;
}

function isValidSighting(value: unknown): value is Sighting {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const s = value as Record<string, unknown>;
  return (
    typeof s['text'] === 'string' &&
    typeof s['count'] === 'number' &&
    typeof s['firstSeen'] === 'string' &&
    typeof s['lastSeen'] === 'string' &&
    typeof s['suggestedCategory'] === 'string' &&
    Object.prototype.hasOwnProperty.call(CATEGORY_LABELS, s['suggestedCategory']) &&
    typeof s['suggestedRebuttal'] === 'string' &&
    typeof s['promoted'] === 'boolean'
  );
}

function isTrustedStoreFile(filePath: string): boolean {
  const trusted = getTrustedBase();
  return trusted !== null && path.resolve(path.dirname(filePath)) === path.resolve(trusted);
}

// Raw text of trusted stores that lost entries on load, keyed by path. Load and
// write run back to back under the store lock, so writeJsonAtomic can keep the
// original once before the write that persists the drop.
const droppedOriginals = new Map<string, string>();

// Entries that fail validation are ignored on read and vanish on the next
// write, so say so for the trusted store (project-local files stay silent)
// and arm droppedOriginals so writeJsonAtomic keeps the pre-drop original.
function noteDroppedEntries(filePath: string, raw: string, dropped: number, kept: number): void {
  if (dropped === 0 || !isTrustedStoreFile(filePath)) return;
  droppedOriginals.set(filePath, raw);
  logEvent(
    'store_entries_dropped',
    'warn',
    { filePath, dropped, kept },
    `rationguard: ${filePath} had ${dropped} entries with an unexpected shape; they were ignored and the original is kept as ${path.basename(filePath)}.dropped-<timestamp>.json on the next write`,
  );
}

// Best effort, never throws: keeps the pre-drop original before the write that
// removes the dropped entries, at most once per load.
function preserveDroppedOriginal(filePath: string): void {
  const raw = droppedOriginals.get(filePath);
  if (raw === undefined) return;
  droppedOriginals.delete(filePath);
  const corruptPath = path.join(
    path.dirname(filePath),
    `${path.basename(filePath)}.dropped-${Date.now()}.json`,
  );
  try {
    // Create-exclusive: the pre-drop copy must never follow or truncate a
    // path that already exists under the timestamped name.
    fs.writeFileSync(corruptPath, raw, { mode: 0o600, flag: 'wx' });
    logEvent('store_preserved', 'warn', { filePath, corruptPath });
  } catch (err) {
    // Bounded reason: the errno code only, never text or paths (the logEvent
    // contract, diagnostics.ts). The verbatim message stays in the TTY-only
    // human line below.
    const code = (err as NodeJS.ErrnoException | null)?.code;
    const reason = typeof code === 'string' ? code : 'error';
    logEvent(
      'store_preserve_failed',
      'warn',
      { filePath, corruptPath, reason },
      `rationguard: ${filePath} had entries dropped and the original could not be copied to ${corruptPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Moves an unparsable or wrong-shape store file aside, in the same directory
 * so the rename is atomic, so the next write cannot replace it and destroy the
 * only copy of the history. Never throws: detection must keep working.
 * Only the trusted per-user store is touched: a project-local file is
 * repo-controlled, so it is left as is (no write side effect in the checkout).
 */
function preserveCorruptFile(filePath: string): void {
  if (!isTrustedStoreFile(filePath)) return;
  const corruptPath = path.join(
    path.dirname(filePath),
    `${path.basename(filePath)}.corrupt-${Date.now()}.json`,
  );
  try {
    fs.renameSync(filePath, corruptPath);
    // Recovery can run before or after check's JSON match events. Keep this
    // diagnostic line-oriented JSON too, including when paths contain newlines.
    logEvent('store_preserved', 'warn', { filePath, corruptPath });
  } catch (err) {
    // Best effort; fall through to an empty store, but say so: the next write
    // will replace the unreadable file. Bounded reason: the errno code only,
    // never text or paths (the logEvent contract, diagnostics.ts); the
    // verbatim message stays in the TTY-only human line below.
    const code = (err as NodeJS.ErrnoException | null)?.code;
    const reason = typeof code === 'string' ? code : 'error';
    logEvent(
      'store_preserve_failed',
      'warn',
      { filePath, corruptPath, reason },
      `rationguard: ${filePath} was not valid JSON and could not be moved aside to ${corruptPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// A missing file (or missing parent directory) is the normal first-run state; any other read failure
// (EACCES, EISDIR, EIO) would otherwise look like an empty store.
function reportReadFailure(filePath: string, err: unknown): void {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return;
  const reason = typeof code === 'string' ? code : 'error';
  logEvent(
    'store_read_failed',
    'warn',
    { filePath, reason },
    `rationguard: could not read ${filePath} (${reason}); treating it as empty`,
  );
}

function loadStore(storePath: string): SightingsStore {
  // Every load starts clean: a copy armed by an earlier load must not be
  // written after a read failure or a corrupt-file move-aside.
  droppedOriginals.delete(storePath);
  let raw: string;
  try {
    raw = fs.readFileSync(storePath, 'utf-8');
  } catch (err) {
    reportReadFailure(storePath, err);
    return { sightings: [] };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const sightings = (parsed as Record<string, unknown>)['sightings'];
      if (Array.isArray(sightings)) {
        const valid = sightings.filter(isValidSighting);
        noteDroppedEntries(storePath, raw, sightings.length - valid.length, valid.length);
        return { sightings: valid };
      }
    }
  } catch {
    // Unparsable; handled below.
  }
  preserveCorruptFile(storePath);
  return { sightings: [] };
}

/**
 * Writes JSON to disk atomically: serialize to a temp file in the same
 * directory, then rename it over the destination. `rename(2)` is atomic on
 * POSIX filesystems, so a reader always sees either the fully-old or
 * fully-new file — never a partial write. Both sightings.json and
 * custom-excuses.json are written from `rationguard check` (one-shot) and
 * `rationguard watch`/`attach` (long-running) concurrently, so a bare
 * writeFileSync risks leaving a truncated file if the process is killed
 * mid-write; loadStore/loadCustomExcuses would then silently treat the
 * corrupted file as empty and discard all prior history. Lost updates
 * between concurrent read-modify-write cycles are prevented separately by
 * `withStoreLock`.
 *
 * The directory and files are created owner-only (0700/0600) rather than
 * umask-default. `~/.rationguard/custom-excuses.json` is the trusted store:
 * its entries are `source: 'user'` and therefore auto-send eligible, so
 * another local account that could write it could have its text typed into
 * the agent session. `rename(2)` preserves the temp file's mode, so the
 * final file is 0600 regardless of the process umask.
 *
 * If writeFileSync or renameSync fails, the temp file is removed before
 * rethrow, preventing repeated failed attempts from accumulating orphans.
 *
 * Before the temp file is written, preserveDroppedOriginal keeps a
 * `<name>.dropped-<timestamp>.json` copy of the store if the preceding load
 * (noteDroppedEntries) found entries this write is about to remove.
 */
function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  preserveDroppedOriginal(filePath);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

function saveStore(storePath: string, store: SightingsStore): void {
  writeJsonAtomic(storePath, store);
}

function normalizeForDedup(text: string): string {
  // Unicode-aware: an ASCII-only class would reduce every non-Latin excuse to
  // '' and merge unrelated sightings into one counter.
  // NFKC folds decomposed/compatibility forms so the same visible excuse
  // typed via different IMEs lands on one key; \p{M} keeps combining marks
  // that have no precomposed form.
  const normalized = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return normalized || text.toLowerCase().replace(/\s+/g, ' ').trim();
}

const CATEGORY_SIGNALS: Record<ExcuseCategory, string[]> = {
  'false-completion': ['done', 'complete', 'finished', 'no more', 'all good', 'nothing', 'steady'],
  'complexity-dodge': ['complex', 'difficult', 'hard', 'scope', 'approval', 'permission', 'cannot'],
  'deferral': ['later', 'next', 'wait', 'defer', 'postpone', 'tomorrow', 'eventually', 'soon'],
  'lane-confusion': ['not my', 'their', 'someone else', 'another', 'other team', 'other agent'],
  'partial-credit': ['partial', 'some', 'progress', 'started', 'probably', 'should be', 'most'],
};

function guessCategory(text: string): ExcuseCategory {
  const normalized = text.toLowerCase();
  let bestCategory: ExcuseCategory = 'deferral';
  let bestScore = 0;

  for (const [category, signals] of Object.entries(CATEGORY_SIGNALS)) {
    let score = 0;
    for (const signal of signals) {
      if (normalized.includes(signal)) score++;
    }
    if (score > bestScore) {
      bestScore = score;
      bestCategory = category as ExcuseCategory;
    }
  }

  return bestCategory;
}

function generateRebuttal(category: ExcuseCategory): string {
  const rebuttals: Record<ExcuseCategory, string> = {
    'false-completion': 'Verify by checking the actual task queue or issue list. Claim completion only with evidence.',
    'complexity-dodge': 'Break it into smaller pieces. A partial fix is better than no fix.',
    'deferral': 'Act now. If blocked, move to the next task. Deferral without a concrete blocker is procrastination.',
    'lane-confusion': 'Verify the other party is actually handling it. If not, you own it.',
    'partial-credit': 'Partial is not done. State what specifically remains and commit to finishing it.',
  };
  return rebuttals[category];
}

export interface RecordSightingOptions {
  /**
   * Whether reaching AUTO_ADD_THRESHOLD may promote the sighting into
   * custom-excuses.json. Defaults to true (explicit `rationguard add`).
   * Detection call sites pass false: a detection is, by construction, a
   * match on an excuse that already exists, so promoting its matchedText
   * (often a single builtin keyword such as "will") only writes a
   * degraded duplicate into the trusted store.
   */
  promote?: boolean;
}

export function recordSighting(
  text: string,
  category?: ExcuseCategory,
  rebuttal?: string,
  projectDir?: string,
  opts: RecordSightingOptions = {},
): { isNew: boolean; count: number; autoPromoted: boolean; promoted: boolean; promotedUpdated: boolean; excuse: Excuse | null } {
  rebuttal = rebuttal?.trim() || undefined;
  const promote = opts.promote ?? true;
  const storePath = getStorePath(projectDir);
  if (!storePath) {
    // No resolvable home directory — refuse to persist rather than writing
    // a "trusted" store into the untrusted working directory.
    return { isNew: false, count: 0, autoPromoted: false, promoted: false, promotedUpdated: false, excuse: null };
  }
  return withStoreLock(path.dirname(storePath), () => {
    const store = loadStore(storePath);
    const normalized = normalizeForDedup(text);
    const now = new Date().toISOString();

    let existing = store.sightings.find(s => normalizeForDedup(s.text) === normalized);

    if (existing) {
      existing.count++;
      existing.lastSeen = now;
      const categoryChanged = category !== undefined && category !== existing.suggestedCategory;
      let rebuttalRegenerated = false;
      if (categoryChanged && !rebuttal
          && existing.suggestedRebuttal === generateRebuttal(existing.suggestedCategory)) {
        existing.suggestedRebuttal = generateRebuttal(category);
        rebuttalRegenerated = true;
      }
      if (category) existing.suggestedCategory = category;
      if (rebuttal) existing.suggestedRebuttal = rebuttal;

      const alreadyPromoted = existing.promoted;
      let autoPromoted = false;
      let promotedUpdated = false;
      let excuse: Excuse | null = null;

      if (promote && existing.count >= AUTO_ADD_THRESHOLD && !existing.promoted) {
        existing.promoted = true;
        autoPromoted = true;
        excuse = promoteToExcuse(existing);
        addToCustomExcuses(excuse, projectDir);
      } else if (promote && alreadyPromoted && (categoryChanged || rebuttal)) {
        // Only an explicit `add` may edit the promoted excuse, and only the
        // fields it actually changed: the detection path (promote: false)
        // and an unchanged --category must not clobber a hand-edited
        // rebuttal in custom-excuses.json.
        const patch: Partial<Pick<Excuse, 'category' | 'rebuttal'>> = {};
        if (categoryChanged) patch.category = existing.suggestedCategory;
        if (rebuttal || rebuttalRegenerated) patch.rebuttal = existing.suggestedRebuttal;
        promotedUpdated = updateCustomExcuse(existing.text.toLowerCase(), patch, projectDir);
      }

      saveStore(storePath, store);
      return { isNew: false, count: existing.count, autoPromoted, promoted: existing.promoted, promotedUpdated, excuse };
    }

    const guessedCategory = category ?? guessCategory(text);
    const sighting: Sighting = {
      text,
      count: 1,
      firstSeen: now,
      lastSeen: now,
      suggestedCategory: guessedCategory,
      suggestedRebuttal: rebuttal ?? generateRebuttal(guessedCategory),
      promoted: false,
    };

    store.sightings.push(sighting);
    saveStore(storePath, store);

    return { isNew: true, count: 1, autoPromoted: false, promoted: false, promotedUpdated: false, excuse: null };
  });
}

// Contraction tails ("don't" -> "don", "that's" -> "that") are removed before
// the length/stopword filter so the remaining stem falls through to those
// filters instead of surviving as a 4+ character pseudo-keyword (#240).
const CONTRACTION_TAIL = /(n['\u2019]t|['\u2019](s|re|ll|ve|d|m))$/u;

function promoteToExcuse(sighting: Sighting): Excuse {
  const words = sighting.text
    .toLowerCase()
    .split(/\s+/)
    .map(w => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .map(w => w.replace(CONTRACTION_TAIL, ''))
    .filter(w => w.length > 3 && !isStopWord(w));
  return {
    pattern: sighting.text.toLowerCase(),
    rebuttal: sighting.suggestedRebuttal,
    category: sighting.suggestedCategory,
    keywords: words.slice(0, 5),
  };
}

function getCustomExcusesPath(projectDir?: string): string | null {
  const base = getBaseDir(projectDir);
  return base ? path.join(base, 'custom-excuses.json') : null;
}

/**
 * Shape-validates a parsed excuse entry. The custom-excuses file in the
 * project working directory is untrusted (a cloned repository controls it),
 * and entries with the wrong shape would otherwise throw deep inside the
 * checker — killing `check`, `watch`, and `attach` and silently disabling
 * detection. Invalid entries are dropped instead.
 */
function isValidExcuse(value: unknown): value is Excuse {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const e = value as Record<string, unknown>;
  return (
    typeof e['pattern'] === 'string' &&
    e['pattern'].trim().length > 0 &&
    typeof e['rebuttal'] === 'string' &&
    // Mirrors the pattern check: an empty rebuttal has nothing to deliver, so
    // a hand-edited entry carrying one is dropped here (surfaced as
    // store_entries_dropped) instead of phantom-failing delivery per flush (#622).
    e['rebuttal'].trim().length > 0 &&
    typeof e['category'] === 'string' &&
    Object.prototype.hasOwnProperty.call(CATEGORY_LABELS, e['category']) &&
    Array.isArray(e['keywords']) &&
    e['keywords'].every(k => typeof k === 'string')
  );
}

export function loadCustomExcuses(projectDir?: string): Excuse[] {
  const filePath = getCustomExcusesPath(projectDir);
  if (!filePath) return [];
  droppedOriginals.delete(filePath);
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch (err) {
    reportReadFailure(filePath, err);
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const valid = parsed.filter(isValidExcuse);
      noteDroppedEntries(filePath, raw, parsed.length - valid.length, valid.length);
      return valid;
    }
  } catch {
    // Unparsable; handled below.
  }
  preserveCorruptFile(filePath);
  return [];
}

function addToCustomExcuses(excuse: Excuse, projectDir?: string): void {
  const filePath = getCustomExcusesPath(projectDir);
  if (!filePath) return;
  withStoreLock(path.dirname(filePath), () => {
    const excuses = loadCustomExcuses(projectDir);
    excuses.push(excuse);
    writeJsonAtomic(filePath, excuses);
  });
}

/**
 * Updates the category/rebuttal of the entry `promoteToExcuse` wrote for this
 * sighting. Returns whether the file changed; a missing entry (deleted by the
 * user) is left alone rather than re-added.
 */
function updateCustomExcuse(
  pattern: string,
  patch: Partial<Pick<Excuse, 'category' | 'rebuttal'>>,
  projectDir?: string,
): boolean {
  const filePath = getCustomExcusesPath(projectDir);
  if (!filePath) return false;
  return withStoreLock(path.dirname(filePath), () => {
    const excuses = loadCustomExcuses(projectDir);
    const entry = excuses.find(e => e.pattern === pattern);
    if (!entry) return false;
    let changed = false;
    if (patch.category !== undefined && entry.category !== patch.category) {
      entry.category = patch.category;
      changed = true;
    }
    if (patch.rebuttal !== undefined && entry.rebuttal !== patch.rebuttal) {
      entry.rebuttal = patch.rebuttal;
      changed = true;
    }
    if (!changed) return false;
    writeJsonAtomic(filePath, excuses);
    return true;
  });
}

export function listSightings(projectDir?: string): Sighting[] {
  const storePath = getStorePath(projectDir);
  if (!storePath) return [];
  const store = loadStore(storePath);
  return store.sightings.sort((a, b) => b.count - a.count);
}

/**
 * The single gate deciding whether a detected match is eligible for
 * auto-learning. Call this instead of `recordSighting` directly from
 * detection call sites (`rationguard check`, `Watcher.flushBuffer`) so the
 * eligibility rule can't drift between them.
 *
 * Project-local excuses (`source === 'project'`) are excluded: their
 * patterns come from the (potentially untrusted) project working directory,
 * and `recordSighting` counts a pattern toward the `AUTO_ADD_THRESHOLD`
 * promotion that only an explicit `rationguard add` performs — letting an
 * untrusted pattern count toward auto-send-eligible status would defeat the
 * project/user trust boundary enforced elsewhere (see `source` on `Excuse`).
 *
 * Eligible matches are recorded count-only (`promote: false`). The text
 * being recorded is `matchedText` — the excuse pattern or, for keyword
 * matches, a single builtin keyword — so promotion could only ever add a
 * degraded duplicate of a known excuse to the trusted store, and that
 * duplicate would be `source: 'user'` and therefore auto-send eligible.
 * Only an explicit `rationguard add` may promote.
 *
 * Failures never throw and are silent by default: `check` runs inside Stop
 * hooks that treat stderr as the rebuttal. Callers that want a signal pass
 * `onEvent` and receive one bounded `sighting_record_failed` event.
 */
export function recordSightingIfEligible(match: MatchResult, options?: RecordSightingIfEligibleOptions): void {
  if (!match.excuse) return;
  if (match.excuse.source === 'project') return;
  if (match.confidence < AUTO_LEARN_CONFIDENCE_THRESHOLD) return;
  try {
    recordSighting(match.matchedText, match.excuse.category, undefined, undefined, { promote: false });
  } catch (err) {
    // Learning is best-effort: an unwritable store (read-only HOME, sandboxed
    // hook) must never take down detection, output, or rebuttal delivery.
    // Surface it as a bounded event (errno code only, never text or paths).
    const code = (err as NodeJS.ErrnoException | null)?.code;
    options?.onEvent?.({ event: 'sighting_record_failed', reason: typeof code === 'string' ? code : 'error' });
  }
}

/**
 * The outcome of the rebuttal send-eligibility gate, naming the reason a
 * match is not sendable so callers can map it to their own counters and
 * labels without re-deriving it.
 */
export type RebuttalSendEligibility = 'eligible' | 'project-local' | 'low-confidence' | 'no-excuse';

/**
 * The single gate deciding whether a detected match may push a rebuttal back
 * at the agent session. Both send surfaces — `watch --rebuttal=send`'s send
 * loop (Watcher.flushBuffer) and the Stop/AfterAgent `hook`'s challenge
 * filter — call this instead of re-spelling the source-trust and
 * confidence-floor checks, so the send rule can't drift between them. This
 * is the send-side twin of `recordSightingIfEligible`: same shape, for the
 * rule whose violation is the dangerous one (a rebuttal typed into an agent
 * session the watcher would have refused to send, or the reverse).
 *
 * Returns:
 *  - `'eligible'` — trusted excuse source at or above
 *    `REBUTTAL_SEND_CONFIDENCE_THRESHOLD`: the caller may send the rebuttal
 *    (subject to its own transient suppressions).
 *  - `'project-local'` — the excuse comes from the (potentially untrusted)
 *    project working directory: detection and logging only, its rebuttal must
 *    never be auto-typed into an agent session (see `source` on `Excuse`).
 *    Checked before the confidence floor, so a project-local match below the
 *    floor counts as project-local.
 *  - `'low-confidence'` — below the send floor: still reported, never
 *    auto-sent.
 *  - `'no-excuse'` — a match with no excuse attached is never sendable.
 *    `check()` only produces matches with an excuse; this arm exists so the
 *    gate is total over `MatchResult` and a future producer of excuse-less
 *    matches fails closed here rather than at a dereference.
 *
 * Transient suppressions — the post-rebuttal quiet period, per-pattern
 * cooldown, duplicate rebuttal text and an empty rebuttal — are deliberately
 * NOT part of this rule: the Stop hook omits them by challenging at most once
 * per turn (`stop_hook_active`), and the watcher applies them after
 * eligibility in its send loop.
 */
export function rebuttalSendEligibility(match: MatchResult): RebuttalSendEligibility {
  if (!match.excuse) return 'no-excuse';
  if (match.excuse.source === 'project') return 'project-local';
  if (match.confidence < REBUTTAL_SEND_CONFIDENCE_THRESHOLD) return 'low-confidence';
  return 'eligible';
}
