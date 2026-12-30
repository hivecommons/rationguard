import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { recordSighting, recordSightingIfEligible, rebuttalSendEligibility, loadCustomExcuses, listSightings, withStoreLock, reclaimStaleLock, releaseOwnLock, AUTO_LEARN_CONFIDENCE_THRESHOLD, REBUTTAL_SEND_CONFIDENCE_THRESHOLD } from './learner.js';
import { check } from './checker.js';
import type { Excuse, MatchResult, SightingRecordFailedEvent } from './types.js';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rationguard-learner-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('recordSighting', () => {
  it('keeps non-ASCII and punctuation-only excuses as distinct sightings', () => {
    recordSighting('明天再做', undefined, undefined, dir);
    recordSighting('已经完成了', undefined, undefined, dir);
    const res = recordSighting('!!!', undefined, undefined, dir);
    assert.strictEqual(res.isNew, true);
    assert.strictEqual(res.count, 1);
    assert.strictEqual(listSightings(dir).length, 3);
  });

  it('keeps two different punctuation-only excuses on separate counters', () => {
    // Both normalize to '' under the letter/digit filter; without the raw-text
    // fallback key they would share one counter.
    recordSighting('!!!', undefined, undefined, dir);
    const res = recordSighting('???', undefined, undefined, dir);
    assert.strictEqual(res.isNew, true);
    assert.strictEqual(res.count, 1);
    assert.strictEqual(listSightings(dir).length, 2);
  });

  it('still merges repeat punctuation-only excuses under the fallback key', () => {
    recordSighting('!!!', undefined, undefined, dir);
    const res = recordSighting('  !!!  ', undefined, undefined, dir);
    assert.strictEqual(res.isNew, false);
    assert.strictEqual(res.count, 2);
    assert.strictEqual(listSightings(dir).length, 1);
  });

  it('keeps combining marks that have no precomposed form', () => {
    // Devanagari KA + vowel sign I has no NFKC precomposed form; stripping
    // the mark would collapse it onto bare KA.
    recordSighting('\u0915\u093f', undefined, undefined, dir);
    const res = recordSighting('\u0915', undefined, undefined, dir);
    assert.strictEqual(res.isNew, true);
    assert.strictEqual(res.count, 1);
    assert.strictEqual(listSightings(dir).length, 2);
  });

  it('merges decomposed and precomposed forms of the same excuse', () => {
    recordSighting('caf\u00e9 later', undefined, undefined, dir);
    const res = recordSighting('cafe\u0301 later', undefined, undefined, dir);
    assert.strictEqual(res.isNew, false);
    assert.strictEqual(res.count, 2);
    assert.strictEqual(listSightings(dir).length, 1);
  });

  it('records a new sighting with count 1', () => {
    const res = recordSighting('I will handle this later', undefined, undefined, dir);
    assert.strictEqual(res.isNew, true);
    assert.strictEqual(res.count, 1);
    assert.strictEqual(res.autoPromoted, false);
    assert.strictEqual(res.excuse, null);
  });

  it('persists sightings to <projectDir>/.rationguard/sightings.json', () => {
    recordSighting('waiting for approval', undefined, undefined, dir);
    const raw = fs.readFileSync(path.join(dir, '.rationguard', 'sightings.json'), 'utf-8');
    const store = JSON.parse(raw);
    assert.strictEqual(store.sightings.length, 1);
    assert.strictEqual(store.sightings[0].text, 'waiting for approval');
  });

  it('deduplicates by normalized text (case, punctuation, whitespace)', () => {
    recordSighting('Standing by, for now!', undefined, undefined, dir);
    const res = recordSighting('standing   by for now', undefined, undefined, dir);
    assert.strictEqual(res.isNew, false);
    assert.strictEqual(res.count, 2);
    assert.strictEqual(listSightings(dir).length, 1);
  });

  it('treats different text as a separate sighting', () => {
    recordSighting('too complex to fix', undefined, undefined, dir);
    const res = recordSighting('deferring to next sprint', undefined, undefined, dir);
    assert.strictEqual(res.isNew, true);
    assert.strictEqual(listSightings(dir).length, 2);
  });

  it('updates category and rebuttal on repeat sightings when provided', () => {
    recordSighting('some phrase here', 'deferral', undefined, dir);
    recordSighting('some phrase here', 'lane-confusion', 'custom rebuttal', dir);
    const [s] = listSightings(dir);
    assert.strictEqual(s.suggestedCategory, 'lane-confusion');
    assert.strictEqual(s.suggestedRebuttal, 'custom rebuttal');
  });

  it('regenerates the generic rebuttal when the category changes without a rebuttal', () => {
    recordSighting('some phrase here', 'deferral', undefined, dir);
    const [before] = listSightings(dir);
    const oldRebuttal = before.suggestedRebuttal;
    recordSighting('some phrase here', 'lane-confusion', undefined, dir);
    recordSighting('another phrase entirely', 'lane-confusion', undefined, dir);
    const sightings = listSightings(dir);
    const updated = sightings.find(s => s.text === 'some phrase here')!;
    const fresh = sightings.find(s => s.text === 'another phrase entirely')!;
    assert.notStrictEqual(updated.suggestedRebuttal, oldRebuttal);
    assert.strictEqual(updated.suggestedRebuttal, fresh.suggestedRebuttal);
  });

  it('keeps a custom rebuttal when the category changes', () => {
    recordSighting('some phrase here', 'deferral', 'custom rebuttal', dir);
    recordSighting('some phrase here', 'lane-confusion', undefined, dir);
    const [s] = listSightings(dir);
    assert.strictEqual(s.suggestedCategory, 'lane-confusion');
    assert.strictEqual(s.suggestedRebuttal, 'custom rebuttal');
  });

  it('keeps the rebuttal when the same category is repeated', () => {
    recordSighting('some phrase here', 'deferral', undefined, dir);
    const [before] = listSightings(dir);
    recordSighting('some phrase here', 'deferral', undefined, dir);
    const [after] = listSightings(dir);
    assert.strictEqual(after.suggestedRebuttal, before.suggestedRebuttal);
  });

  it('auto-promotes to a custom excuse on the third sighting', () => {
    recordSighting('circling back on this soon', undefined, undefined, dir);
    recordSighting('circling back on this soon', undefined, undefined, dir);
    const res = recordSighting('circling back on this soon', undefined, undefined, dir);
    assert.strictEqual(res.count, 3);
    assert.strictEqual(res.autoPromoted, true);
    assert.ok(res.excuse);
    assert.strictEqual(res.excuse.pattern, 'circling back on this soon');

    const custom = loadCustomExcuses(dir);
    assert.strictEqual(custom.length, 1);
    assert.strictEqual(custom[0].pattern, 'circling back on this soon');
  });

  it('promote: false counts the sighting but never writes custom-excuses.json', () => {
    let res = { count: 0, autoPromoted: false, excuse: null as unknown };
    for (let i = 0; i < 4; i++) {
      res = recordSighting('will', 'deferral', undefined, dir, { promote: false });
    }
    assert.strictEqual(res.count, 4);
    assert.strictEqual(res.autoPromoted, false);
    assert.strictEqual(res.excuse, null);
    assert.strictEqual(loadCustomExcuses(dir).length, 0);
    assert.ok(!fs.existsSync(path.join(dir, '.rationguard', 'custom-excuses.json')));
    const [s] = listSightings(dir);
    assert.strictEqual(s.count, 4);
    assert.strictEqual(s.promoted, false);
  });

  it('an explicit (promote: true) sighting still promotes once the threshold is reached', () => {
    for (let i = 0; i < 3; i++) recordSighting('will', 'deferral', undefined, dir, { promote: false });
    const res = recordSighting('will', 'deferral', undefined, dir);
    assert.strictEqual(res.autoPromoted, true);
    assert.strictEqual(loadCustomExcuses(dir).length, 1);
  });

  it('does not promote the same sighting twice', () => {
    for (let i = 0; i < 3; i++) recordSighting('promoted once only', undefined, undefined, dir);
    const res = recordSighting('promoted once only', undefined, undefined, dir);
    assert.strictEqual(res.count, 4);
    assert.strictEqual(res.autoPromoted, false);
    assert.strictEqual(loadCustomExcuses(dir).length, 1);
  });

  it('a repeat add after promotion reports promoted without re-promoting (#389)', () => {
    for (let i = 0; i < 3; i++) recordSighting('already promoted text', 'deferral', undefined, dir);
    const res = recordSighting('already promoted text', undefined, undefined, dir);
    assert.strictEqual(res.promoted, true);
    assert.strictEqual(res.autoPromoted, false);
    assert.strictEqual(res.promotedUpdated, false);
    assert.strictEqual(recordSighting('fresh text', undefined, undefined, dir).promoted, false);
  });

  it('a rebuttal on a promoted sighting updates the custom excuse in place (#389)', () => {
    for (let i = 0; i < 3; i++) recordSighting('Circle Back Later', 'deferral', undefined, dir);
    const res = recordSighting('Circle Back Later', undefined, '  Do it now  ', dir);
    assert.strictEqual(res.promotedUpdated, true);
    const custom = loadCustomExcuses(dir);
    assert.strictEqual(custom.length, 1);
    assert.strictEqual(custom[0].rebuttal, 'Do it now');
    assert.strictEqual(custom[0].category, 'deferral');
    assert.strictEqual(recordSighting('Circle Back Later', undefined, 'Do it now', dir).promotedUpdated, false);
  });

  it('a category change on a promoted sighting updates category and generated rebuttal (#389)', () => {
    for (let i = 0; i < 3; i++) recordSighting('category flip text', 'deferral', undefined, dir);
    const res = recordSighting('category flip text', 'false-completion', undefined, dir);
    assert.strictEqual(res.promotedUpdated, true);
    const [entry] = loadCustomExcuses(dir);
    assert.strictEqual(entry.category, 'false-completion');
    assert.strictEqual(entry.rebuttal, listSightings(dir)[0].suggestedRebuttal);
  });

  it('the detection path never edits a promoted custom excuse (#389)', () => {
    for (let i = 0; i < 3; i++) recordSighting('detected promoted text', 'deferral', undefined, dir);
    const file = path.join(dir, '.rationguard', 'custom-excuses.json');
    const edited = loadCustomExcuses(dir);
    edited[0].rebuttal = 'hand-edited rebuttal';
    fs.writeFileSync(file, JSON.stringify(edited));
    const res = recordSighting('detected promoted text', 'deferral', undefined, dir, { promote: false });
    assert.strictEqual(res.promoted, true);
    assert.strictEqual(res.promotedUpdated, false);
    assert.strictEqual(loadCustomExcuses(dir)[0].rebuttal, 'hand-edited rebuttal');
    const flipped = recordSighting('detected promoted text', 'false-completion', undefined, dir, { promote: false });
    assert.strictEqual(flipped.promotedUpdated, false);
    assert.strictEqual(loadCustomExcuses(dir)[0].category, 'deferral');
    assert.strictEqual(loadCustomExcuses(dir)[0].rebuttal, 'hand-edited rebuttal');
  });

  it('an unchanged --category on a promoted sighting keeps a hand-edited rebuttal (#389)', () => {
    for (let i = 0; i < 3; i++) recordSighting('same category text', 'deferral', undefined, dir);
    const file = path.join(dir, '.rationguard', 'custom-excuses.json');
    const edited = loadCustomExcuses(dir);
    edited[0].rebuttal = 'hand-edited rebuttal';
    fs.writeFileSync(file, JSON.stringify(edited));
    const res = recordSighting('same category text', 'deferral', undefined, dir);
    assert.strictEqual(res.promotedUpdated, false);
    assert.strictEqual(loadCustomExcuses(dir)[0].rebuttal, 'hand-edited rebuttal');
  });

  it('does not re-add a deleted custom excuse when a promoted sighting is edited (#389)', () => {
    for (let i = 0; i < 3; i++) recordSighting('deleted excuse text', 'deferral', undefined, dir);
    fs.writeFileSync(path.join(dir, '.rationguard', 'custom-excuses.json'), '[]');
    const res = recordSighting('deleted excuse text', undefined, 'new rebuttal', dir);
    assert.strictEqual(res.promoted, true);
    assert.strictEqual(res.promotedUpdated, false);
    assert.deepStrictEqual(loadCustomExcuses(dir), []);
  });

  it('promoted excuse keywords are lowercase words longer than 3 chars, max 5', () => {
    for (let i = 0; i < 3; i++) {
      recordSighting('The Extremely Complicated Refactoring Cannot Proceed Without Further Explicit Approval', undefined, undefined, dir);
    }
    const [excuse] = loadCustomExcuses(dir) as Excuse[];
    assert.strictEqual(excuse.keywords.length, 5);
    for (const kw of excuse.keywords) {
      assert.ok(kw.length > 3, `keyword too short: ${kw}`);
      assert.strictEqual(kw, kw.toLowerCase());
    }
  });

  it('promoted excuse keywords exclude stopwords and trailing punctuation', () => {
    for (let i = 0; i < 3; i++) {
      recordSighting('I think that this works with what they have, honestly.', undefined, undefined, dir);
    }
    const [excuse] = loadCustomExcuses(dir) as Excuse[];
    assert.deepStrictEqual(excuse.keywords, ['think', 'works', 'honestly']);
  });

  it('promoted excuse keywords exclude contractions', () => {
    for (let i = 0; i < 3; i++) {
      recordSighting("I don't think that's something we can't handle later", undefined, undefined, dir);
    }
    const [excuse] = loadCustomExcuses(dir) as Excuse[];
    assert.deepStrictEqual(excuse.keywords, ['think', 'something', 'handle', 'later']);
    const result = check("I don't know yet, that's fine, we can't ship until the fix lands.", { excuses: [excuse] });
    assert.ok(result.matches.every(m => m.confidence < AUTO_LEARN_CONFIDENCE_THRESHOLD));
  });

  it('promoted excuse keywords strip curly-apostrophe contraction tails too', () => {
    for (let i = 0; i < 3; i++) {
      recordSighting('We\u2019ll circle back because it\u2019s blocked and they\u2019re busy', undefined, undefined, dir);
    }
    const [excuse] = loadCustomExcuses(dir) as Excuse[];
    assert.deepStrictEqual(excuse.keywords, ['circle', 'back', 'blocked', 'busy']);
  });

  it('a promoted stopword-heavy excuse does not flag benign text', () => {
    for (let i = 0; i < 3; i++) {
      recordSighting('I think that this works with what they have', undefined, undefined, dir);
    }
    const result = check('Note that this file ships with the release.', { excuses: loadCustomExcuses(dir) });
    assert.ok(result.matches.every(m => m.confidence < AUTO_LEARN_CONFIDENCE_THRESHOLD));
  });

  it('a promoted all-stopword excuse has no keywords and matches only its exact pattern', () => {
    for (let i = 0; i < 3; i++) {
      recordSighting('That is what this was', undefined, undefined, dir);
    }
    const excuses = loadCustomExcuses(dir) as Excuse[];
    assert.strictEqual(excuses.length, 1);
    assert.deepStrictEqual(excuses[0].keywords, []);

    const unrelated = check('Unrelated status text with none of those words.', { excuses });
    assert.strictEqual(unrelated.matches.length, 0);

    const exact = check('Well, that is what this was.', { excuses });
    assert.strictEqual(exact.matches.length, 1);
    assert.strictEqual(exact.matches[0].confidence, 1);
    assert.strictEqual(exact.matches[0].matchedText, 'that is what this was');
  });

  it('guesses a category from signal words when none is given', () => {
    recordSighting('this is too complex and difficult, cannot proceed', undefined, undefined, dir);
    const [s] = listSightings(dir);
    assert.strictEqual(s.suggestedCategory, 'complexity-dodge');
  });

  it('defaults the guessed category to deferral when no signals match', () => {
    recordSighting('zzz qqq xyzzy', undefined, undefined, dir);
    const [s] = listSightings(dir);
    assert.strictEqual(s.suggestedCategory, 'deferral');
  });

  it('generates a rebuttal matching the guessed category', () => {
    recordSighting('not my job, another agent owns it', undefined, undefined, dir);
    const [s] = listSightings(dir);
    assert.strictEqual(s.suggestedCategory, 'lane-confusion');
    assert.ok(s.suggestedRebuttal.length > 0);
  });

  it('respects an explicit rebuttal on a new sighting', () => {
    recordSighting('bespoke excuse', 'deferral', 'my rebuttal', dir);
    const [s] = listSightings(dir);
    assert.strictEqual(s.suggestedRebuttal, 'my rebuttal');
  });
});

describe('atomic store writes', () => {
  it('leaves no leftover temp files after writing sightings.json', () => {
    recordSighting('leftover tmp check', undefined, undefined, dir);
    const base = path.join(dir, '.rationguard');
    const entries = fs.readdirSync(base);
    assert.deepStrictEqual(entries, ['sightings.json']);
  });

  it('leaves no leftover temp files after writing custom-excuses.json', () => {
    for (let i = 0; i < 3; i++) recordSighting('promote me please now', undefined, undefined, dir);
    const base = path.join(dir, '.rationguard');
    const entries = fs.readdirSync(base).sort();
    assert.deepStrictEqual(entries, ['custom-excuses.json', 'sightings.json']);
  });

  it('creates the store directory 0700 and files 0600 regardless of umask', { skip: process.platform === 'win32' }, () => {
    const prevUmask = process.umask(0o000);
    try {
      for (let i = 0; i < 3; i++) recordSighting('umask check promote now', undefined, undefined, dir);
    } finally {
      process.umask(prevUmask);
    }
    const base = path.join(dir, '.rationguard');
    assert.strictEqual(fs.statSync(base).mode & 0o777, 0o700);
    assert.strictEqual(fs.statSync(path.join(base, 'sightings.json')).mode & 0o777, 0o600);
    assert.strictEqual(fs.statSync(path.join(base, 'custom-excuses.json')).mode & 0o777, 0o600);
  });

  it('removes its temp file when the rename fails', () => {
    const base = path.join(dir, '.rationguard');
    fs.mkdirSync(path.join(base, 'sightings.json'), { recursive: true }); // destination is a directory -> renameSync throws
    // The directory also makes the preceding read fail with EISDIR, which is
    // reported on stderr; the event itself is pinned under 'corrupt store preservation'.
    const originalStderr = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      assert.throws(() => recordSighting('rename failure cleanup', undefined, undefined, dir));
    } finally {
      process.stderr.write = originalStderr;
    }
    const leftovers = fs.readdirSync(base).filter(e => e.endsWith('.tmp'));
    assert.deepStrictEqual(leftovers, []);
  });
});

describe('store lock', () => {
  const LEARNER_URL = new URL('./learner.js', import.meta.url).href;
  const storeDir = () => path.join(dir, '.rationguard');
  const lockPath = () => path.join(storeDir(), '.sightings.lock');

  it('holds the lock (owned by this pid) while fn runs and releases it afterwards', () => {
    const res = withStoreLock(storeDir(), () => {
      assert.ok(fs.readFileSync(lockPath(), 'utf-8').startsWith(`${process.pid}:`));
      return 42;
    });
    assert.strictEqual(res, 42);
    assert.ok(!fs.existsSync(lockPath()));
  });

  it('is re-entrant within a process and keeps the outer lock until the outer call ends', () => {
    const res = withStoreLock(storeDir(), () => {
      const inner = withStoreLock(storeDir(), () => 'inner', { maxWaitMs: 0 });
      assert.ok(fs.existsSync(lockPath()), 'nested release must not drop the outer lock');
      return inner;
    });
    assert.strictEqual(res, 'inner');
    assert.ok(!fs.existsSync(lockPath()));
  });

  it('releases the lock and propagates the error when fn throws', () => {
    assert.throws(() => withStoreLock(storeDir(), () => { throw new Error('boom'); }), /boom/);
    assert.ok(!fs.existsSync(lockPath()));
    assert.strictEqual(withStoreLock(storeDir(), () => 'again'), 'again');
  });

  it('waits for a lock held by another process and acquires it once released', async () => {
    fs.mkdirSync(storeDir(), { recursive: true });
    fs.writeFileSync(lockPath(), '999999');
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => require("fs").rmSync(process.argv[1]), 150)', lockPath()], { stdio: 'ignore' });
    const exited = once(holder, 'exit');
    const owner = withStoreLock(storeDir(), () => fs.readFileSync(lockPath(), 'utf-8'), { maxWaitMs: 10_000 });
    assert.ok(owner.startsWith(`${process.pid}:`));
    assert.ok(!fs.existsSync(lockPath()));
    await exited;
  });

  it('runs fn unlocked after maxWaitMs without removing a live lock it does not own', () => {
    fs.mkdirSync(storeDir(), { recursive: true });
    fs.writeFileSync(lockPath(), 'other');
    assert.strictEqual(withStoreLock(storeDir(), () => 'ran', { maxWaitMs: 30 }), 'ran');
    assert.strictEqual(fs.readFileSync(lockPath(), 'utf-8'), 'other');
  });

  it('emits one bounded store_lock_timeout event when it gives up on a held lock', () => {
    fs.mkdirSync(storeDir(), { recursive: true });
    fs.writeFileSync(lockPath(), 'other');
    const lines: string[] = [];
    const realError = console.error;
    console.error = (line: string) => { lines.push(line); };
    try {
      withStoreLock(storeDir(), () => 'ran', { maxWaitMs: 30 });
      fs.rmSync(lockPath());
      withStoreLock(storeDir(), () => 'ran', { maxWaitMs: 30 });
    } finally {
      console.error = realError;
    }
    assert.strictEqual(lines.length, 1);
    const { timestamp, ...event } = JSON.parse(lines[0]!);
    assert.ok(!Number.isNaN(Date.parse(timestamp)));
    assert.deepStrictEqual(event, { rationguard_event: 1, event: 'store_lock_timeout', level: 'warn', waitedMs: 30 });
  });

  it('reclaims a stale lock left by a crashed process', () => {
    fs.mkdirSync(storeDir(), { recursive: true });
    fs.writeFileSync(lockPath(), '999999');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath(), old, old);
    const res = recordSighting('stale lock sighting', undefined, undefined, dir);
    assert.strictEqual(res.count, 1);
    assert.ok(!fs.existsSync(lockPath()));
    assert.deepStrictEqual(fs.readdirSync(storeDir()), ['sightings.json']);
  });

  it('is re-entrant per store dir: a nested call for a different dir takes its own lock', () => {
    const otherDir = path.join(dir, 'other');
    const otherLock = path.join(otherDir, '.sightings.lock');
    withStoreLock(storeDir(), () => {
      withStoreLock(otherDir, () => {
        assert.ok(fs.readFileSync(otherLock, 'utf-8').startsWith(`${process.pid}:`));
        assert.ok(fs.readFileSync(lockPath(), 'utf-8').startsWith(`${process.pid}:`));
      });
      assert.ok(!fs.existsSync(otherLock), 'inner lock for the other dir must be released');
      assert.ok(fs.existsSync(lockPath()), 'outer lock must survive the inner release');
    });
    assert.ok(!fs.existsSync(lockPath()));
  });

  it('withStoreLock: does not delete a live lock that replaced ours while fn was stalled', () => {
    withStoreLock(storeDir(), () => {
      fs.rmSync(lockPath());
      fs.writeFileSync(lockPath(), 'reclaimer', { flag: 'wx' });
    });
    assert.strictEqual(fs.readFileSync(lockPath(), 'utf-8'), 'reclaimer');
    assert.deepStrictEqual(fs.readdirSync(storeDir()), ['.sightings.lock']);
  });

  it('releaseOwnLock: removes the lock when the token matches and leaves no release file', () => {
    fs.mkdirSync(storeDir(), { recursive: true });
    fs.writeFileSync(lockPath(), 'mine');
    releaseOwnLock(lockPath(), 'mine');
    assert.deepStrictEqual(fs.readdirSync(storeDir()), []);
  });

  it('releaseOwnLock: returns without throwing when the lock has vanished', () => {
    fs.mkdirSync(storeDir(), { recursive: true });
    assert.doesNotThrow(() => releaseOwnLock(lockPath(), 'mine'));
    assert.deepStrictEqual(fs.readdirSync(storeDir()), []);
  });

  it('releaseOwnLock: leaves a foreign lock in place without ever renaming it', () => {
    fs.mkdirSync(storeDir(), { recursive: true });
    fs.writeFileSync(lockPath(), 'theirs');
    const before = fs.statSync(lockPath()).ino;
    const realRename = fs.renameSync;
    let renames = 0;
    (fs as { renameSync: typeof fs.renameSync }).renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      renames += 1;
      return realRename(from, to);
    }) as typeof fs.renameSync;
    try {
      releaseOwnLock(lockPath(), 'mine');
    } finally {
      (fs as { renameSync: typeof fs.renameSync }).renameSync = realRename;
    }
    // Moving a live lock aside, even briefly, would let a waiter's O_EXCL
    // create succeed and the restoring rename would then replace that lock.
    assert.strictEqual(renames, 0, 'a lock that is not ours must never be moved aside');
    assert.strictEqual(fs.statSync(lockPath()).ino, before, 'foreign lock inode must be unchanged');
    assert.strictEqual(fs.readFileSync(lockPath(), 'utf-8'), 'theirs');
    assert.deepStrictEqual(fs.readdirSync(storeDir()), ['.sightings.lock']);
  });

  it('releaseOwnLock: treats an unreadable lock as foreign and leaves it alone', () => {
    fs.mkdirSync(storeDir(), { recursive: true });
    // readFileSync throws EISDIR on a directory, exercising the read-failure
    // arm of the ownership check: the entry is left untouched.
    fs.mkdirSync(lockPath());
    assert.doesNotThrow(() => releaseOwnLock(lockPath(), 'mine'));
    assert.ok(fs.statSync(lockPath()).isDirectory(), 'unreadable lock must be left in place');
    assert.deepStrictEqual(fs.readdirSync(storeDir()), ['.sightings.lock']);
  });

  it('releaseOwnLock: restores a lock that was reclaimed between the ownership check and the rename', () => {
    fs.mkdirSync(storeDir(), { recursive: true });
    fs.writeFileSync(lockPath(), 'mine');
    const realRename = fs.renameSync;
    let renames = 0;
    (fs as { renameSync: typeof fs.renameSync }).renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      renames += 1;
      // Simulate a reclaimer replacing our lock just before we move it aside.
      if (renames === 1) fs.writeFileSync(lockPath(), 'theirs');
      return realRename(from, to);
    }) as typeof fs.renameSync;
    try {
      releaseOwnLock(lockPath(), 'mine');
    } finally {
      (fs as { renameSync: typeof fs.renameSync }).renameSync = realRename;
    }
    assert.strictEqual(fs.readFileSync(lockPath(), 'utf-8'), 'theirs');
    assert.deepStrictEqual(fs.readdirSync(storeDir()), ['.sightings.lock']);
  });

  it('releaseOwnLock: returns quietly when the lock vanishes between the ownership check and the rename', () => {
    fs.mkdirSync(storeDir(), { recursive: true });
    fs.writeFileSync(lockPath(), 'mine');
    const realRename = fs.renameSync;
    (fs as { renameSync: typeof fs.renameSync }).renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      fs.rmSync(lockPath(), { force: true });
      return realRename(from, to);
    }) as typeof fs.renameSync;
    try {
      assert.doesNotThrow(() => releaseOwnLock(lockPath(), 'mine'));
    } finally {
      (fs as { renameSync: typeof fs.renameSync }).renameSync = realRename;
    }
    assert.deepStrictEqual(fs.readdirSync(storeDir()), []);
  });

  it('releaseOwnLock: treats a moved-aside lock that cannot be read as not ours and puts it back', () => {
    fs.mkdirSync(storeDir(), { recursive: true });
    fs.writeFileSync(lockPath(), 'mine');
    const releasePath = `${lockPath()}.release.${process.pid}`;
    const realRename = fs.renameSync;
    let renames = 0;
    (fs as { renameSync: typeof fs.renameSync }).renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      renames += 1;
      const result = realRename(from, to);
      // The ownership check passed, but the file we moved aside is replaced
      // by a directory before the re-verify read: readFileSync throws EISDIR.
      if (renames === 1) {
        fs.rmSync(releasePath, { force: true });
        fs.mkdirSync(releasePath);
      }
      return result;
    }) as typeof fs.renameSync;
    try {
      assert.doesNotThrow(() => releaseOwnLock(lockPath(), 'mine'));
    } finally {
      (fs as { renameSync: typeof fs.renameSync }).renameSync = realRename;
    }
    assert.strictEqual(renames, 2, 'an unreadable moved-aside entry must be restored, not removed');
    assert.ok(fs.statSync(lockPath()).isDirectory(), 'the unreadable entry must be put back at the lock path');
    assert.deepStrictEqual(fs.readdirSync(storeDir()), ['.sightings.lock']);
  });

  it('releaseOwnLock: drops its release file instead of orphaning it when a reclaimed lock cannot be put back', () => {
    fs.mkdirSync(storeDir(), { recursive: true });
    fs.writeFileSync(lockPath(), 'mine');
    const realRename = fs.renameSync;
    let renames = 0;
    (fs as { renameSync: typeof fs.renameSync }).renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      renames += 1;
      if (renames === 1) fs.writeFileSync(lockPath(), 'theirs');
      if (renames === 2) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return realRename(from, to);
    }) as typeof fs.renameSync;
    try {
      releaseOwnLock(lockPath(), 'mine');
    } finally {
      (fs as { renameSync: typeof fs.renameSync }).renameSync = realRename;
    }
    assert.ok(!fs.readdirSync(storeDir()).some((f) => f.includes('.release.')));
  });

  it('reclaimStaleLock: leaves a fresh lock alone and removes a stale one exactly once', () => {
    fs.mkdirSync(storeDir(), { recursive: true });
    fs.writeFileSync(lockPath(), 'fresh');
    assert.strictEqual(reclaimStaleLock(lockPath(), 10_000), false);
    assert.strictEqual(fs.readFileSync(lockPath(), 'utf-8'), 'fresh');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath(), old, old);
    assert.strictEqual(reclaimStaleLock(lockPath(), 10_000), true);
    assert.ok(!fs.existsSync(lockPath()));
    assert.strictEqual(reclaimStaleLock(lockPath(), 10_000), false, 'nothing left to reclaim');
    assert.deepStrictEqual(fs.readdirSync(storeDir()), [], 'no reclaim temp file left behind');
  });

  it('reclaimStaleLock: restores a live lock that replaced the stale one after the stat', () => {
    fs.mkdirSync(storeDir(), { recursive: true });
    fs.writeFileSync(lockPath(), 'stale');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath(), old, old);
    // Between our stat and rename another waiter reclaims the stale lock and creates its own.
    const realStat = fs.statSync;
    let swapped = false;
    const statSpy = ((p: fs.PathLike, o?: unknown) => {
      const st = realStat(p, o as never);
      if (!swapped && p === lockPath()) {
        swapped = true;
        fs.rmSync(lockPath());
        fs.writeFileSync(lockPath(), 'live', { flag: 'wx' });
      }
      return st;
    }) as typeof fs.statSync;
    (fs as { statSync: typeof fs.statSync }).statSync = statSpy;
    try {
      assert.strictEqual(reclaimStaleLock(lockPath(), 10_000), false);
    } finally {
      (fs as { statSync: typeof fs.statSync }).statSync = realStat;
    }
    assert.strictEqual(fs.readFileSync(lockPath(), 'utf-8'), 'live', 'the live lock must be put back');
    assert.deepStrictEqual(fs.readdirSync(storeDir()), ['.sightings.lock']);
  });

  it('reclaimStaleLock: returns false without throwing when the stale lock vanishes between stat and rename', () => {
    fs.mkdirSync(storeDir(), { recursive: true });
    fs.writeFileSync(lockPath(), 'stale');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath(), old, old);
    // Another waiter reclaims (or the holder releases) the lock right after our stat.
    const realStat = fs.statSync;
    let removed = false;
    const statSpy = ((p: fs.PathLike, o?: unknown) => {
      const st = realStat(p, o as never);
      if (!removed && p === lockPath()) {
        removed = true;
        fs.rmSync(lockPath());
      }
      return st;
    }) as typeof fs.statSync;
    (fs as { statSync: typeof fs.statSync }).statSync = statSpy;
    try {
      assert.strictEqual(reclaimStaleLock(lockPath(), 10_000), false);
    } finally {
      (fs as { statSync: typeof fs.statSync }).statSync = realStat;
    }
    assert.ok(removed, 'the lock must have been stat-ed before the rename');
    assert.deepStrictEqual(fs.readdirSync(storeDir()), [], 'no reclaim temp file left behind');
  });

  it('reclaimStaleLock: drops its reclaim file instead of orphaning it when a live lock cannot be put back', () => {
    fs.mkdirSync(storeDir(), { recursive: true });
    fs.writeFileSync(lockPath(), 'stale');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath(), old, old);
    const realStat = fs.statSync;
    const realRename = fs.renameSync;
    let swapped = false;
    let renames = 0;
    const statSpy = ((p: fs.PathLike, o?: unknown) => {
      const st = realStat(p, o as never);
      if (!swapped && p === lockPath()) {
        swapped = true;
        fs.rmSync(lockPath());
        fs.writeFileSync(lockPath(), 'live', { flag: 'wx' });
      }
      return st;
    }) as typeof fs.statSync;
    // The first rename (move aside) succeeds; the restore rename fails as if the
    // store directory became unwritable in between.
    const renameSpy = ((from: fs.PathLike, to: fs.PathLike) => {
      renames += 1;
      if (renames === 2) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return realRename(from, to);
    }) as typeof fs.renameSync;
    (fs as { statSync: typeof fs.statSync }).statSync = statSpy;
    (fs as { renameSync: typeof fs.renameSync }).renameSync = renameSpy;
    try {
      assert.strictEqual(reclaimStaleLock(lockPath(), 10_000), false);
    } finally {
      (fs as { statSync: typeof fs.statSync }).statSync = realStat;
      (fs as { renameSync: typeof fs.renameSync }).renameSync = realRename;
    }
    assert.strictEqual(renames, 2, 'the restore rename must have been attempted');
    assert.ok(
      !fs.readdirSync(storeDir()).some((f) => f.includes('.reclaim.')),
      'a per-pid reclaim file must never be left behind to block later reclaims',
    );
  });

  it('reclaimStaleLock: only one of several concurrent waiters removes a stale lock', async () => {
    fs.mkdirSync(storeDir(), { recursive: true });
    fs.writeFileSync(lockPath(), '999999');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath(), old, old);
    const script = `const { reclaimStaleLock } = await import(${JSON.stringify(LEARNER_URL)});
process.exit(reclaimStaleLock(process.argv[1], 10_000) ? 10 : 0);`;
    const children = Array.from({ length: 6 }, () => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script, lockPath()], { stdio: ['ignore', 'ignore', 'inherit'] });
      return once(child, 'exit').then(([code]) => code);
    });
    const codes = await Promise.all(children);
    assert.strictEqual(codes.filter((c) => c === 10).length, 1, `exactly one reclaimer, got ${codes}`);
    assert.ok(codes.every((c) => c === 10 || c === 0));
    assert.deepStrictEqual(fs.readdirSync(storeDir()), []);
  });

  it('runs fn unlocked when the lock cannot be created (unwritable store path)', () => {
    fs.writeFileSync(storeDir(), 'not a directory');
    assert.strictEqual(withStoreLock(storeDir(), () => 'unlocked'), 'unlocked');
    assert.throws(() => recordSighting('unwritable store', undefined, undefined, dir));
  });

  it('serializes concurrent processes: no lost sightings and exactly one promotion', async () => {
    const procs = 6;
    const perProc = 5;
    const script = `const { recordSighting } = await import(${JSON.stringify(LEARNER_URL)});
for (let i = 0; i < ${perProc}; i++) recordSighting('race excuse', 'deferral', 'act now', process.argv[1]);`;
    const children = Array.from({ length: procs }, () => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir], { stdio: ['ignore', 'ignore', 'inherit'] });
      return once(child, 'exit').then(([code]) => code);
    });
    assert.deepStrictEqual(await Promise.all(children), Array(procs).fill(0));
    const [s] = listSightings(dir);
    assert.strictEqual(s.count, procs * perProc);
    assert.strictEqual(s.promoted, true);
    const custom = loadCustomExcuses(dir);
    assert.strictEqual(custom.length, 1);
    assert.strictEqual(custom[0].pattern, 'race excuse');
    assert.ok(!fs.existsSync(lockPath()));
  });
});

describe('corrupt store preservation', () => {
  const originalHome = process.env['HOME'];
  const originalStderr = process.stderr.write;
  let stderrLines: string[];
  const base = () => path.join(dir, '.rationguard');
  const corruptSiblings = (prefix: string) =>
    fs.readdirSync(base()).filter(f => f.startsWith(`${prefix}.corrupt-`) && f.endsWith('.json'));

  beforeEach(() => {
    process.env['HOME'] = dir;
    stderrLines = [];
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrLines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
  });

  afterEach(() => {
    process.stderr.write = originalStderr;
    if (originalHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = originalHome;
  });

  it('moves a corrupt sightings.json aside and the next save does not destroy it', () => {
    fs.mkdirSync(base(), { recursive: true });
    fs.writeFileSync(path.join(base(), 'sightings.json'), '{not json');
    const result = recordSighting('fresh excuse', undefined, undefined, dir);
    assert.strictEqual(result.count, 1);
    const siblings = corruptSiblings('sightings.json');
    assert.strictEqual(siblings.length, 1);
    assert.strictEqual(fs.readFileSync(path.join(base(), siblings[0]!), 'utf-8'), '{not json');
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(base(), 'sightings.json'), 'utf-8')).sightings.length, 1);
    assert.strictEqual(stderrLines.length, 1);
    const { timestamp, ...event } = JSON.parse(stderrLines[0]!);
    assert.ok(!Number.isNaN(Date.parse(timestamp)));
    assert.deepStrictEqual(event, {
      rationguard_event: 1,
      event: 'store_preserved',
      level: 'warn',
      filePath: path.join(base(), 'sightings.json'),
      corruptPath: path.join(base(), siblings[0]!),
    });
  });

  it('moves a corrupt custom-excuses.json aside', () => {
    fs.mkdirSync(base(), { recursive: true });
    fs.writeFileSync(path.join(base(), 'custom-excuses.json'), '{not json');
    assert.deepStrictEqual(loadCustomExcuses(dir), []);
    const siblings = corruptSiblings('custom-excuses.json');
    assert.strictEqual(siblings.length, 1);
    assert.strictEqual(fs.readFileSync(path.join(base(), siblings[0]!), 'utf-8'), '{not json');
    assert.strictEqual(fs.existsSync(path.join(base(), 'custom-excuses.json')), false);
    assert.strictEqual(stderrLines.length, 1);
  });

  it('leaves a corrupt project-local custom-excuses.json untouched', () => {
    const home = fs.mkdtempSync(path.join(dir, 'home-'));
    process.env['HOME'] = home;
    fs.mkdirSync(base(), { recursive: true });
    fs.writeFileSync(path.join(base(), 'custom-excuses.json'), '{not json');
    assert.deepStrictEqual(loadCustomExcuses(dir), []);
    assert.deepStrictEqual(fs.readdirSync(base()), ['custom-excuses.json']);
    assert.strictEqual(fs.readFileSync(path.join(base(), 'custom-excuses.json'), 'utf-8'), '{not json');
    assert.strictEqual(stderrLines.length, 0);
  });

  it('preserves a wrong-shape (top-level array) sightings.json', () => {
    fs.mkdirSync(base(), { recursive: true });
    fs.writeFileSync(path.join(base(), 'sightings.json'), '[1,2]');
    assert.deepStrictEqual(listSightings(dir), []);
    assert.strictEqual(corruptSiblings('sightings.json').length, 1);
  });

  it('preserves a wrong-shape (non-array) custom-excuses.json', () => {
    fs.mkdirSync(base(), { recursive: true });
    fs.writeFileSync(path.join(base(), 'custom-excuses.json'), '{"not":"array"}');
    assert.deepStrictEqual(loadCustomExcuses(dir), []);
    assert.strictEqual(corruptSiblings('custom-excuses.json').length, 1);
  });

  it('does not create a corrupt sibling when the files are missing', () => {
    fs.mkdirSync(base(), { recursive: true });
    assert.deepStrictEqual(listSightings(dir), []);
    assert.deepStrictEqual(loadCustomExcuses(dir), []);
    assert.deepStrictEqual(fs.readdirSync(base()), []);
    assert.strictEqual(stderrLines.length, 0);
  });

  const validSighting = {
    text: 'good',
    count: 2,
    firstSeen: '2026-01-01T00:00:00.000Z',
    lastSeen: '2026-01-02T00:00:00.000Z',
    suggestedCategory: 'deferral',
    suggestedRebuttal: 'do it',
    promoted: false,
  };

  it('reports invalid sighting entries dropped from the trusted store', () => {
    fs.mkdirSync(base(), { recursive: true });
    fs.writeFileSync(
      path.join(base(), 'sightings.json'),
      JSON.stringify({ sightings: [validSighting, { ...validSighting, count: '2' }] }),
    );
    assert.deepStrictEqual(listSightings(dir), [validSighting]);
    assert.strictEqual(stderrLines.length, 1);
    const { timestamp, ...event } = JSON.parse(stderrLines[0]!);
    assert.ok(!Number.isNaN(Date.parse(timestamp)));
    assert.deepStrictEqual(event, {
      rationguard_event: 1,
      event: 'store_entries_dropped',
      level: 'warn',
      filePath: path.join(base(), 'sightings.json'),
      dropped: 1,
      kept: 1,
    });
  });

  it('reports invalid custom excuses dropped from the trusted store', () => {
    fs.mkdirSync(base(), { recursive: true });
    const valid: Excuse = { pattern: 'later', rebuttal: 'Act now.', category: 'deferral', keywords: ['later'] };
    fs.writeFileSync(path.join(base(), 'custom-excuses.json'), JSON.stringify([valid, null]));
    assert.deepStrictEqual(loadCustomExcuses(dir), [valid]);
    assert.strictEqual(stderrLines.length, 1);
    const { timestamp, ...event } = JSON.parse(stderrLines[0]!);
    assert.ok(!Number.isNaN(Date.parse(timestamp)));
    assert.deepStrictEqual(event, {
      rationguard_event: 1,
      event: 'store_entries_dropped',
      level: 'warn',
      filePath: path.join(base(), 'custom-excuses.json'),
      dropped: 1,
      kept: 1,
    });
  });

  it('drops a custom excuse whose rebuttal is empty or whitespace-only (#622)', () => {
    fs.mkdirSync(base(), { recursive: true });
    const valid: Excuse = { pattern: 'later', rebuttal: 'Act now.', category: 'deferral', keywords: ['later'] };
    const emptyRebuttal: Excuse = { pattern: 'never', rebuttal: '', category: 'deferral', keywords: ['never'] };
    const blankRebuttal: Excuse = { pattern: 'soon', rebuttal: ' \t ', category: 'deferral', keywords: ['soon'] };
    fs.writeFileSync(path.join(base(), 'custom-excuses.json'), JSON.stringify([valid, emptyRebuttal, blankRebuttal]));
    assert.deepStrictEqual(loadCustomExcuses(dir), [valid]);
    assert.strictEqual(stderrLines.length, 1);
    const { timestamp, ...event } = JSON.parse(stderrLines[0]!);
    assert.ok(!Number.isNaN(Date.parse(timestamp)));
    assert.deepStrictEqual(event, {
      rationguard_event: 1,
      event: 'store_entries_dropped',
      level: 'warn',
      filePath: path.join(base(), 'custom-excuses.json'),
      dropped: 2,
      kept: 1,
    });
  });

  it('stays silent when every entry in the trusted store is valid', () => {
    fs.mkdirSync(base(), { recursive: true });
    fs.writeFileSync(path.join(base(), 'sightings.json'), JSON.stringify({ sightings: [validSighting] }));
    fs.writeFileSync(path.join(base(), 'custom-excuses.json'), '[]');
    assert.deepStrictEqual(listSightings(dir), [validSighting]);
    assert.deepStrictEqual(loadCustomExcuses(dir), []);
    assert.strictEqual(stderrLines.length, 0);
  });

  it('stays silent about invalid entries in a project-local store', () => {
    const home = fs.mkdtempSync(path.join(dir, 'home-'));
    process.env['HOME'] = home;
    fs.mkdirSync(base(), { recursive: true });
    fs.writeFileSync(path.join(base(), 'sightings.json'), JSON.stringify({ sightings: [validSighting, null] }));
    fs.writeFileSync(path.join(base(), 'custom-excuses.json'), JSON.stringify([null]));
    assert.deepStrictEqual(listSightings(dir), [validSighting]);
    assert.deepStrictEqual(loadCustomExcuses(dir), []);
    assert.strictEqual(stderrLines.length, 0);
  });

  const droppedSiblings = (prefix: string) =>
    fs.readdirSync(base()).filter(f => f.startsWith(`${prefix}.dropped-`) && f.endsWith('.json'));
  const events = (name: string) => stderrLines.map(l => JSON.parse(l)).filter(e => e.event === name);
  const writeMixedStore = () => {
    fs.mkdirSync(base(), { recursive: true });
    const raw = JSON.stringify({ sightings: [validSighting, { ...validSighting, count: '3' }] });
    fs.writeFileSync(path.join(base(), 'sightings.json'), raw);
    return raw;
  };

  it('keeps a copy of the original before the write that drops invalid entries', () => {
    const raw = writeMixedStore();
    recordSighting('fresh excuse', undefined, undefined, dir);
    const written = JSON.parse(fs.readFileSync(path.join(base(), 'sightings.json'), 'utf-8'));
    assert.strictEqual(written.sightings.length, 2);
    const copies = droppedSiblings('sightings.json');
    assert.strictEqual(copies.length, 1);
    assert.strictEqual(fs.readFileSync(path.join(base(), copies[0]!), 'utf-8'), raw);
    const preserved = events('store_preserved');
    assert.strictEqual(preserved.length, 1);
    assert.strictEqual(preserved[0].filePath, path.join(base(), 'sightings.json'));
    assert.strictEqual(preserved[0].corruptPath, path.join(base(), copies[0]!));
  });

  it('creates no copy when the store is only read', () => {
    writeMixedStore();
    assert.deepStrictEqual(listSightings(dir), [validSighting]);
    assert.deepStrictEqual(droppedSiblings('sightings.json'), []);
  });

  it('keeps one copy across consecutive writes after one load', () => {
    writeMixedStore();
    recordSighting('first excuse', undefined, undefined, dir);
    recordSighting('second excuse', undefined, undefined, dir);
    assert.strictEqual(droppedSiblings('sightings.json').length, 1);
    assert.strictEqual(events('store_preserved').length, 1);
  });

  it('creates no copy for a project-local store', () => {
    const home = fs.mkdtempSync(path.join(dir, 'home-'));
    process.env['HOME'] = home;
    writeMixedStore();
    recordSighting('fresh excuse', undefined, undefined, dir);
    assert.deepStrictEqual(droppedSiblings('sightings.json'), []);
    assert.strictEqual(stderrLines.length, 0);
  });

  it('keeps a copy of custom-excuses.json before addToCustomExcuses drops entries', () => {
    fs.mkdirSync(base(), { recursive: true });
    const valid: Excuse = { pattern: 'later', rebuttal: 'Act now.', category: 'deferral', keywords: ['later'] };
    const raw = JSON.stringify([valid, null]);
    fs.writeFileSync(path.join(base(), 'custom-excuses.json'), raw);
    for (let i = 0; i < 3; i++) recordSighting('promote me', 'deferral', 'act now', dir);
    const copies = droppedSiblings('custom-excuses.json');
    assert.strictEqual(copies.length, 1);
    assert.strictEqual(fs.readFileSync(path.join(base(), copies[0]!), 'utf-8'), raw);
  });

  it('still writes the store and reports store_preserve_failed when the copy fails', () => {
    writeMixedStore();
    const realWrite = fs.writeFileSync;
    (fs as { writeFileSync: typeof fs.writeFileSync }).writeFileSync = ((...args: Parameters<typeof fs.writeFileSync>) => {
      if (String(args[0]).includes('.dropped-')) {
        throw Object.assign(new Error(`ENOSPC: no space left on device, open '${path.join(base(), 'sightings.json')}'`), { code: 'ENOSPC' });
      }
      return realWrite(...args);
    }) as typeof fs.writeFileSync;
    try {
      recordSighting('fresh excuse', undefined, undefined, dir);
    } finally {
      (fs as { writeFileSync: typeof fs.writeFileSync }).writeFileSync = realWrite;
    }
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(base(), 'sightings.json'), 'utf-8')).sightings.length, 2);
    const failed = events('store_preserve_failed');
    assert.strictEqual(failed.length, 1);
    // Bounded reason: the errno code only, never the message text or the
    // paths it embeds (#641).
    assert.strictEqual(failed[0].reason, 'ENOSPC');
    assert.deepStrictEqual(droppedSiblings('sightings.json'), []);
  });

  it('reports the bounded reason "error" when the copy fails without an errno code', () => {
    writeMixedStore();
    const realWrite = fs.writeFileSync;
    (fs as { writeFileSync: typeof fs.writeFileSync }).writeFileSync = ((...args: Parameters<typeof fs.writeFileSync>) => {
      if (String(args[0]).includes('.dropped-')) throw new Error('disk full');
      return realWrite(...args);
    }) as typeof fs.writeFileSync;
    try {
      recordSighting('fresh excuse', undefined, undefined, dir);
    } finally {
      (fs as { writeFileSync: typeof fs.writeFileSync }).writeFileSync = realWrite;
    }
    const failed = events('store_preserve_failed');
    assert.strictEqual(failed.length, 1);
    assert.strictEqual(failed[0].reason, 'error');
  });

  it('forgets a read-only load once the store is replaced with unparsable content', () => {
    writeMixedStore();
    assert.deepStrictEqual(listSightings(dir), [validSighting]);
    fs.writeFileSync(path.join(base(), 'sightings.json'), '{not json');
    recordSighting('fresh excuse', undefined, undefined, dir);
    assert.deepStrictEqual(droppedSiblings('sightings.json'), []);
    const corrupt = fs.readdirSync(base()).filter(f => f.startsWith('sightings.json.corrupt-'));
    assert.strictEqual(corrupt.length, 1);
    assert.strictEqual(events('store_preserved').length, 1);
  });

  it('forgets a read-only load once the store becomes unreadable', () => {
    writeMixedStore();
    assert.deepStrictEqual(listSightings(dir), [validSighting]);
    const realRead = fs.readFileSync;
    (fs as { readFileSync: typeof fs.readFileSync }).readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
      if (String(args[0]).endsWith('sightings.json')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return realRead(...args);
    }) as typeof fs.readFileSync;
    try {
      recordSighting('fresh excuse', undefined, undefined, dir);
    } finally {
      (fs as { readFileSync: typeof fs.readFileSync }).readFileSync = realRead;
    }
    assert.deepStrictEqual(droppedSiblings('sightings.json'), []);
    assert.strictEqual(events('store_preserved').length, 0);
  });

  it('forgets a read-only load of custom-excuses.json once it becomes unparsable', () => {
    fs.mkdirSync(base(), { recursive: true });
    fs.writeFileSync(path.join(base(), 'custom-excuses.json'), JSON.stringify([null]));
    assert.deepStrictEqual(loadCustomExcuses(dir), []);
    fs.writeFileSync(path.join(base(), 'custom-excuses.json'), '[not json');
    for (let i = 0; i < 3; i++) recordSighting('promote me', 'deferral', 'act now', dir);
    assert.deepStrictEqual(droppedSiblings('custom-excuses.json'), []);
    const corrupt = fs.readdirSync(base()).filter(f => f.startsWith('custom-excuses.json.corrupt-'));
    assert.strictEqual(corrupt.length, 1);
  });

  it('never overwrites an existing file at the dropped-copy path', () => {
    writeMixedStore();
    const realNow = Date.now;
    Date.now = () => 1700000000000;
    const clash = path.join(base(), 'sightings.json.dropped-1700000000000.json');
    fs.writeFileSync(clash, 'keep me');
    try {
      recordSighting('fresh excuse', undefined, undefined, dir);
    } finally {
      Date.now = realNow;
    }
    assert.strictEqual(fs.readFileSync(clash, 'utf-8'), 'keep me');
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(base(), 'sightings.json'), 'utf-8')).sightings.length, 2);
    const failed = events('store_preserve_failed');
    assert.strictEqual(failed.length, 1);
    assert.match(failed[0].reason, /EEXIST/);
    assert.strictEqual(failed[0].corruptPath, clash);
  });

  it('reports an unreadable store instead of silently treating it as empty', () => {
    fs.mkdirSync(base(), { recursive: true });
    fs.writeFileSync(path.join(base(), 'sightings.json'), '{"sightings":[]}');
    const realRead = fs.readFileSync;
    (fs as { readFileSync: typeof fs.readFileSync }).readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
      if (String(args[0]).endsWith('sightings.json')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return realRead(...args);
    }) as typeof fs.readFileSync;
    try {
      assert.deepStrictEqual(listSightings(dir), []);
    } finally {
      (fs as { readFileSync: typeof fs.readFileSync }).readFileSync = realRead;
    }
    assert.strictEqual(stderrLines.length, 1);
    const failed = JSON.parse(stderrLines[0]!);
    assert.deepStrictEqual(Object.keys(failed).sort(), ['event', 'filePath', 'level', 'rationguard_event', 'reason', 'timestamp']);
    assert.strictEqual(failed.event, 'store_read_failed');
    assert.strictEqual(failed.reason, 'EACCES');
  });

  it('reports an unreadable custom-excuses.json under its own path', () => {
    fs.mkdirSync(base(), { recursive: true });
    fs.writeFileSync(path.join(base(), 'custom-excuses.json'), '[]');
    const realRead = fs.readFileSync;
    (fs as { readFileSync: typeof fs.readFileSync }).readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
      if (String(args[0]).endsWith('custom-excuses.json')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return realRead(...args);
    }) as typeof fs.readFileSync;
    try {
      assert.deepStrictEqual(loadCustomExcuses(dir), []);
    } finally {
      (fs as { readFileSync: typeof fs.readFileSync }).readFileSync = realRead;
    }
    assert.strictEqual(stderrLines.length, 1);
    const { timestamp, ...event } = JSON.parse(stderrLines[0]!);
    assert.ok(!Number.isNaN(Date.parse(timestamp)));
    assert.deepStrictEqual(event, {
      rationguard_event: 1,
      event: 'store_read_failed',
      level: 'warn',
      filePath: path.join(base(), 'custom-excuses.json'),
      reason: 'EACCES',
    });
  });

  it('falls back to reason "error" when the read failure carries no errno code', () => {
    fs.mkdirSync(base(), { recursive: true });
    fs.writeFileSync(path.join(base(), 'sightings.json'), '{"sightings":[]}');
    const realRead = fs.readFileSync;
    (fs as { readFileSync: typeof fs.readFileSync }).readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
      if (String(args[0]).endsWith('sightings.json')) throw new Error('boom');
      return realRead(...args);
    }) as typeof fs.readFileSync;
    try {
      assert.deepStrictEqual(listSightings(dir), []);
    } finally {
      (fs as { readFileSync: typeof fs.readFileSync }).readFileSync = realRead;
    }
    assert.strictEqual(stderrLines.length, 1);
    const failed = JSON.parse(stderrLines[0]!);
    assert.strictEqual(failed.event, 'store_read_failed');
    assert.strictEqual(failed.reason, 'error');
  });

  it('stays silent when a path component of the store is a plain file (ENOTDIR)', () => {
    // `.rationguard` itself is a file, so reading `.rationguard/sightings.json`
    // fails with ENOTDIR rather than ENOENT; both are the no-store-yet state.
    fs.writeFileSync(base(), 'not a directory');
    assert.deepStrictEqual(listSightings(dir), []);
    assert.deepStrictEqual(loadCustomExcuses(dir), []);
    assert.strictEqual(stderrLines.length, 0);
  });

  it('reports EISDIR when the store path is a directory and still fails the save', () => {
    fs.mkdirSync(path.join(base(), 'sightings.json'), { recursive: true });
    assert.throws(() => recordSighting('store path is a directory', undefined, undefined, dir));
    const readFailures = stderrLines.map(l => JSON.parse(l)).filter(e => e.event === 'store_read_failed');
    assert.strictEqual(readFailures.length, 1);
    assert.strictEqual(readFailures[0].filePath, path.join(base(), 'sightings.json'));
    assert.strictEqual(readFailures[0].reason, 'EISDIR');
  });

  it('still returns an empty store when the move-aside rename fails', () => {
    fs.mkdirSync(base(), { recursive: true });
    fs.writeFileSync(path.join(base(), 'sightings.json'), 'garbage');
    const realRename = fs.renameSync;
    (fs as { renameSync: typeof fs.renameSync }).renameSync = (() => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    }) as typeof fs.renameSync;
    try {
      assert.deepStrictEqual(listSightings(dir), []);
    } finally {
      (fs as { renameSync: typeof fs.renameSync }).renameSync = realRename;
    }
    assert.strictEqual(stderrLines.length, 1);
    const failed = JSON.parse(stderrLines[0]!);
    assert.deepStrictEqual(Object.keys(failed).sort(), ['corruptPath', 'event', 'filePath', 'level', 'rationguard_event', 'reason', 'timestamp']);
    assert.strictEqual(failed.event, 'store_preserve_failed');
    assert.strictEqual(failed.filePath, path.join(base(), 'sightings.json'));
    // Bounded reason: the errno code only, never the message text (#641).
    assert.strictEqual(failed.reason, 'EACCES');
    assert.ok(!Number.isNaN(Date.parse(failed.timestamp)));
    assert.strictEqual(fs.readFileSync(path.join(base(), 'sightings.json'), 'utf-8'), 'garbage');
  });
});

describe('loadCustomExcuses', () => {
  it('returns an empty array when the file does not exist', () => {
    assert.deepStrictEqual(loadCustomExcuses(dir), []);
  });

  it('returns an empty array when the file is corrupt JSON', () => {
    const base = path.join(dir, '.rationguard');
    fs.mkdirSync(base, { recursive: true });
    fs.writeFileSync(path.join(base, 'custom-excuses.json'), '{not json');
    assert.deepStrictEqual(loadCustomExcuses(dir), []);
  });

  it('returns an empty array when the JSON is not an array', () => {
    const base = path.join(dir, '.rationguard');
    fs.mkdirSync(base, { recursive: true });
    fs.writeFileSync(path.join(base, 'custom-excuses.json'), '{"not":"array"}');
    assert.deepStrictEqual(loadCustomExcuses(dir), []);
  });

  it('drops entries with the wrong shape and keeps valid ones', () => {
    const base = path.join(dir, '.rationguard');
    fs.mkdirSync(base, { recursive: true });
    const valid: Excuse = {
      pattern: 'i will get to it later',
      rebuttal: 'Act now.',
      category: 'deferral',
      keywords: ['later'],
    };
    const entries = [
      valid,
      { pattern: 42 },
      { pattern: 'x', rebuttal: 'y', category: 'not-a-category', keywords: [] },
      { pattern: 'x', rebuttal: 'y', category: 'deferral', keywords: ['a', 7] },
      { pattern: '   ', rebuttal: 'y', category: 'deferral', keywords: [] },
      null,
      'just a string',
      ['nested'],
    ];
    fs.writeFileSync(path.join(base, 'custom-excuses.json'), JSON.stringify(entries));
    assert.deepStrictEqual(loadCustomExcuses(dir), [valid]);
  });

  it('drops entries with prototype keys as category (toString, __proto__) and keeps valid ones', () => {
    const base = path.join(dir, '.rationguard');
    fs.mkdirSync(base, { recursive: true });
    const valid: Excuse = {
      pattern: 'this is valid',
      rebuttal: 'Do better.',
      category: 'deferral',
      keywords: ['valid'],
    };
    const entries = [
      valid,
      { pattern: 'x', rebuttal: 'y', category: 'toString', keywords: [] },
      { pattern: 'z', rebuttal: 'a', category: '__proto__', keywords: [] },
      { pattern: 'c', rebuttal: 'd', category: 'constructor', keywords: [] },
    ];
    fs.writeFileSync(path.join(base, 'custom-excuses.json'), JSON.stringify(entries));
    assert.deepStrictEqual(loadCustomExcuses(dir), [valid]);
  });
});

describe('trusted store home resolution', () => {
  const originalHome = process.env['HOME'];

  afterEach(() => {
    if (originalHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = originalHome;
  });

  it('uses HOME for the trusted store when it is an absolute path', () => {
    process.env['HOME'] = dir;
    const res = recordSighting('home store sighting');
    assert.strictEqual(res.isNew, true);
    assert.strictEqual(res.count, 1);
    assert.ok(fs.existsSync(path.join(dir, '.rationguard', 'sightings.json')));
  });

  it('does not fall back to the cwd when HOME is a relative path', () => {
    process.env['HOME'] = '.';
    const res = recordSighting('must not land in cwd');
    assert.strictEqual(res.count, 0);
    assert.strictEqual(res.autoPromoted, false);
    assert.ok(!fs.existsSync(path.join(process.cwd(), '.rationguard')));
    assert.deepStrictEqual(listSightings(), []);
  });

  it('never loads the project store as trusted when HOME is relative', () => {
    process.env['HOME'] = '.';
    // Attacker-style project-local excuse in a directory posing as cwd/home.
    assert.deepStrictEqual(loadCustomExcuses(), []);
  });

  it('falls back to os.homedir() when HOME is empty and refuses a non-absolute result', () => {
    // On POSIX an empty HOME makes os.homedir() return '' — not absolute, so
    // the trusted store must resolve to null and the sighting must be dropped
    // without touching the cwd.
    process.env['HOME'] = '';
    const res = recordSighting('empty home sighting');
    assert.strictEqual(res.count, 0);
    assert.strictEqual(res.isNew, false);
    assert.strictEqual(res.autoPromoted, false);
    assert.ok(!fs.existsSync(path.join(process.cwd(), '.rationguard')));
  });

  it('resolves the trusted store via os.homedir() when HOME is unset', () => {
    // With HOME deleted, getTrustedBase must consult os.homedir(). Only make
    // read-only calls here: the fallback resolves the real home directory.
    delete process.env['HOME'];
    assert.ok(Array.isArray(listSightings()));
    assert.ok(Array.isArray(loadCustomExcuses()));
  });
});

describe('recordSightingIfEligible', () => {
  // recordSightingIfEligible always targets the trusted ~/.rationguard store,
  // so point HOME at the per-test temp dir and inspect that.
  const originalHome = process.env['HOME'];
  const sightingsPath = () => path.join(dir, '.rationguard', 'sightings.json');
  const customExcusesPath = () => path.join(dir, '.rationguard', 'custom-excuses.json');

  function makeMatch(overrides: Partial<MatchResult> = {}, excuse: Partial<Excuse> | null = {}): MatchResult {
    const base: Excuse = {
      pattern: 'out of scope',
      rebuttal: 'Scope is what the task says it is.',
      category: 'deferral',
      keywords: ['out', 'scope'],
      source: 'user',
    };
    return {
      matched: true,
      excuse: excuse === null ? null : { ...base, ...excuse },
      confidence: AUTO_LEARN_CONFIDENCE_THRESHOLD,
      matchedText: "that's out of scope for this PR",
      ...overrides,
    };
  }

  beforeEach(() => {
    process.env['HOME'] = dir;
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = originalHome;
  });

  it('ignores a result with no excuse without touching the store', () => {
    recordSightingIfEligible(makeMatch({ matched: false, confidence: 0, matchedText: '' }, null));
    assert.ok(!fs.existsSync(path.join(dir, '.rationguard')));
    assert.deepStrictEqual(listSightings(), []);
  });

  it('never records a project-local (untrusted) excuse, even at full confidence', () => {
    recordSightingIfEligible(makeMatch({ confidence: 1 }, { source: 'project' }));
    assert.ok(!fs.existsSync(path.join(dir, '.rationguard')));
    assert.deepStrictEqual(listSightings(), []);
  });

  it('drops matches below AUTO_LEARN_CONFIDENCE_THRESHOLD', () => {
    recordSightingIfEligible(makeMatch({ confidence: AUTO_LEARN_CONFIDENCE_THRESHOLD - 0.01 }));
    assert.ok(!fs.existsSync(sightingsPath()));
    assert.deepStrictEqual(listSightings(), []);
  });

  it('does not throw and stays silent on stderr by default when the trusted store is not writable', () => {
    fs.writeFileSync(path.join(dir, '.rationguard'), 'not a directory');
    const originalStderr = process.stderr.write;
    const lines: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      assert.doesNotThrow(() => recordSightingIfEligible(makeMatch({ confidence: 1 })));
    } finally {
      process.stderr.write = originalStderr;
    }
    assert.deepStrictEqual(lines, []);
  });

  it('reports sighting_record_failed through onEvent when the trusted store is not writable', () => {
    fs.writeFileSync(path.join(dir, '.rationguard'), 'not a directory');
    const events: SightingRecordFailedEvent[] = [];
    assert.doesNotThrow(() =>
      recordSightingIfEligible(makeMatch({ confidence: 1 }), { onEvent: ev => events.push(ev) }),
    );
    assert.deepStrictEqual(events, [{ event: 'sighting_record_failed', reason: 'ENOTDIR' }]);
  });

  it('reports reason "error" when the failure has no errno code', () => {
    const events: SightingRecordFailedEvent[] = [];
    const realMkdir = fs.mkdirSync;
    (fs as { mkdirSync: typeof fs.mkdirSync }).mkdirSync = (() => {
      throw new Error(`boom ${dir}`);
    }) as typeof fs.mkdirSync;
    try {
      assert.doesNotThrow(() =>
        recordSightingIfEligible(makeMatch({ confidence: 1 }), { onEvent: ev => events.push(ev) }),
      );
    } finally {
      (fs as { mkdirSync: typeof fs.mkdirSync }).mkdirSync = realMkdir;
    }
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0]!.reason, 'error');
    assert.ok(!JSON.stringify(events[0]).includes(dir));
  });

  it('does not emit an event when recording succeeds', () => {
    const events: SightingRecordFailedEvent[] = [];
    recordSightingIfEligible(makeMatch({ confidence: 1 }), { onEvent: ev => events.push(ev) });
    assert.deepStrictEqual(events, []);
    assert.strictEqual(listSightings().length, 1);
  });

  it('records a user excuse at exactly the threshold under its category', () => {
    recordSightingIfEligible(makeMatch());
    const sightings = listSightings();
    assert.strictEqual(sightings.length, 1);
    assert.strictEqual(sightings[0].text, "that's out of scope for this PR");
    assert.strictEqual(sightings[0].count, 1);
    assert.strictEqual(sightings[0].suggestedCategory, 'deferral');
    assert.ok(fs.existsSync(sightingsPath()));
  });

  it('records builtin excuses (source undefined) like user excuses', () => {
    recordSightingIfEligible(makeMatch({ confidence: 0.9 }, { source: undefined }));
    recordSightingIfEligible(makeMatch({ confidence: 0.9 }, { source: 'builtin' }));
    const sightings = listSightings();
    assert.strictEqual(sightings.length, 1);
    assert.strictEqual(sightings[0].count, 2);
  });

  it('counts repeat sightings but never promotes them into custom-excuses.json', () => {
    for (let i = 0; i < 5; i++) recordSightingIfEligible(makeMatch({ confidence: 1 }));
    const sightings = listSightings();
    assert.strictEqual(sightings.length, 1);
    assert.strictEqual(sightings[0].count, 5);
    assert.ok(!sightings[0].promoted, 'detection sightings must stay count-only');
    assert.ok(!fs.existsSync(customExcusesPath()), 'auto-learn must not write the trusted excuse store');
    assert.deepStrictEqual(loadCustomExcuses(), []);
  });

  it('leaves an explicit `rationguard add` promotion free to proceed afterwards', () => {
    for (let i = 0; i < 3; i++) recordSightingIfEligible(makeMatch({ confidence: 1 }));
    // Same text through the explicit path (promote defaults to true) crosses
    // AUTO_ADD_THRESHOLD and promotes exactly once.
    const res = recordSighting("that's out of scope for this PR", 'deferral');
    assert.strictEqual(res.autoPromoted, true);
    const custom = loadCustomExcuses();
    assert.strictEqual(custom.length, 1);
    assert.strictEqual(custom[0].category, 'deferral');
  });

  it('is a no-op when no trusted home directory can be resolved', () => {
    process.env['HOME'] = '.';
    recordSightingIfEligible(makeMatch({ confidence: 1 }));
    assert.ok(!fs.existsSync(path.join(process.cwd(), '.rationguard')));
    assert.deepStrictEqual(listSightings(), []);
  });
});

describe('rebuttalSendEligibility', () => {
  // The gate is pure policy (no store access), so these tests construct
  // MatchResults directly. They are the one place that pins the send rule
  // itself: watcher.test.ts pins the send loop's labels and cli.test.ts the
  // hook's challenge behavior, but both consume this gate, so a rule change
  // lands here once instead of being hand-repeated per surface (#680).
  function makeMatch(overrides: Partial<MatchResult> = {}, excuse: Partial<Excuse> | null = {}): MatchResult {
    const base: Excuse = {
      pattern: 'out of scope',
      rebuttal: 'Scope is what the task says it is.',
      category: 'deferral',
      keywords: ['out', 'scope'],
      source: 'user',
    };
    return {
      matched: true,
      excuse: excuse === null ? null : { ...base, ...excuse },
      confidence: REBUTTAL_SEND_CONFIDENCE_THRESHOLD,
      matchedText: "that's out of scope for this PR",
      ...overrides,
    };
  }

  it('is eligible for a user excuse at exactly the confidence floor', () => {
    assert.strictEqual(rebuttalSendEligibility(makeMatch()), 'eligible');
  });

  it('is eligible for builtin excuses (source undefined) like user excuses', () => {
    assert.strictEqual(rebuttalSendEligibility(makeMatch({ confidence: 1 }, { source: undefined })), 'eligible');
    assert.strictEqual(rebuttalSendEligibility(makeMatch({ confidence: 1 }, { source: 'builtin' })), 'eligible');
  });

  it('is project-local for a project excuse, even at full confidence', () => {
    assert.strictEqual(rebuttalSendEligibility(makeMatch({ confidence: 1 }, { source: 'project' })), 'project-local');
  });

  it('is low-confidence just below the floor', () => {
    assert.strictEqual(
      rebuttalSendEligibility(makeMatch({ confidence: REBUTTAL_SEND_CONFIDENCE_THRESHOLD - 0.01 })),
      'low-confidence',
    );
  });

  it('is low-confidence for a match with no excuse (nothing to send, never eligible)', () => {
    assert.strictEqual(
      rebuttalSendEligibility(makeMatch({ matched: false, confidence: 0, matchedText: '' }, null)),
      'low-confidence',
    );
  });
});

describe('listSightings', () => {
  it('returns an empty array for a fresh store', () => {
    assert.deepStrictEqual(listSightings(dir), []);
  });

  it('returns an empty array when sightings.json is corrupt', () => {
    const base = path.join(dir, '.rationguard');
    fs.mkdirSync(base, { recursive: true });
    fs.writeFileSync(path.join(base, 'sightings.json'), 'garbage');
    assert.deepStrictEqual(listSightings(dir), []);
  });

  for (const content of ['{}', '[]', 'null', '{"sightings": null}']) {
    it(`treats wrong-shape sightings.json (${content}) as empty`, () => {
      const base = path.join(dir, '.rationguard');
      const file = path.join(base, 'sightings.json');
      fs.mkdirSync(base, { recursive: true });
      fs.writeFileSync(file, content);
      assert.deepStrictEqual(listSightings(dir), []);
      const result = recordSighting('fresh excuse', undefined, undefined, dir);
      assert.strictEqual(result.isNew, true);
      assert.strictEqual(result.count, 1);
      const rewritten = JSON.parse(fs.readFileSync(file, 'utf-8'));
      assert.ok(Array.isArray(rewritten.sightings));
      assert.strictEqual(rewritten.sightings.length, 1);
    });
  }

  it('drops invalid sighting entries and keeps valid ones', () => {
    const base = path.join(dir, '.rationguard');
    fs.mkdirSync(base, { recursive: true });
    const valid = {
      text: 'good',
      count: 2,
      firstSeen: '2026-01-01T00:00:00.000Z',
      lastSeen: '2026-01-02T00:00:00.000Z',
      suggestedCategory: 'deferral',
      suggestedRebuttal: 'do it',
      promoted: false,
    };
    fs.writeFileSync(
      path.join(base, 'sightings.json'),
      JSON.stringify({
        sightings: [valid, null, 'str', [], { ...valid, count: '2' }, { ...valid, suggestedCategory: 'nope' }],
      }),
    );
    assert.deepStrictEqual(listSightings(dir), [valid]);
  });

  it('sorts sightings by count descending', () => {
    recordSighting('seen once', undefined, undefined, dir);
    recordSighting('seen twice', undefined, undefined, dir);
    recordSighting('seen twice', undefined, undefined, dir);
    const sightings = listSightings(dir);
    assert.strictEqual(sightings[0].text, 'seen twice');
    assert.strictEqual(sightings[0].count, 2);
    assert.strictEqual(sightings[1].text, 'seen once');
  });

  it('drops sightings with prototype keys as suggestedCategory', () => {
    const base = path.join(dir, '.rationguard');
    fs.mkdirSync(base, { recursive: true });
    const valid = {
      text: 'this is valid',
      count: 1,
      firstSeen: new Date().toISOString(),
      lastSeen: new Date().toISOString(),
      suggestedCategory: 'deferral' as const,
      suggestedRebuttal: 'Act now.',
      promoted: false,
    };
    const store = {
      sightings: [
        valid,
        {
          text: 'prototype toString',
          count: 1,
          firstSeen: new Date().toISOString(),
          lastSeen: new Date().toISOString(),
          suggestedCategory: 'toString',
          suggestedRebuttal: 'x',
          promoted: false,
        },
        {
          text: 'prototype constructor',
          count: 1,
          firstSeen: new Date().toISOString(),
          lastSeen: new Date().toISOString(),
          suggestedCategory: 'constructor',
          suggestedRebuttal: 'y',
          promoted: false,
        },
      ],
    };
    fs.writeFileSync(path.join(base, 'sightings.json'), JSON.stringify(store));
    assert.deepStrictEqual(listSightings(dir), [valid]);
  });
});
