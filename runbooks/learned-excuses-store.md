# Runbook: learned excuses or sightings disappeared

Use this when `rationguard sightings` or `rationguard list` suddenly shows far
fewer entries than before, or excuses you added no longer match. The store is
read leniently: an unreadable, truncated or wrong-shape file is treated as
empty and the command carries on, so the loss is easy to miss (stderr carries
a `store_read_failed`, `store_preserved`, `store_preserve_failed` or
`store_entries_dropped` event).

Related runbooks: `watch-session-degraded.md`, `postmortem-template.md`.

## Impact

Learned patterns stop matching and sighting counts restart from zero. Built-in
excuses are unaffected. The next recorded sighting rewrites the file from the
empty state, which makes the loss permanent unless a copy was kept.

## Detect

- `rationguard sightings --json` prints `[]` although sightings were recorded.
- Stderr carries a `store_read_failed` event
  (`{"rationguard_event":1,"event":"store_read_failed","level":"warn","filePath":...,"reason":"EACCES"}`;
  `grep store_read_failed` in logs). The file exists but could not be read
  (`EACCES`, `EISDIR`, `EIO`, or `error`) and was treated as empty. A missing
  file stays silent: that is the normal first-run state.
- Stderr carries a `store_entries_dropped` event
  (`{"rationguard_event":1,"event":"store_entries_dropped","level":"warn","filePath":...,"dropped":1,"kept":4}`;
  `grep store_entries_dropped` in logs). Some entries had an unexpected shape
  and were ignored; the next write removes them from the file, but first
  copies the original to `<name>.dropped-<timestamp>.json` next to the store
  (reported as a `store_preserved` event). Read-only commands such as `list`
  and `sightings` write nothing.
- `rationguard list` no longer includes entries you added.
- The files are `~/.rationguard/sightings.json` and
  `~/.rationguard/custom-excuses.json`. When no absolute home directory can be
  resolved, rationguard refuses to persist anything instead of falling back to
  the working directory, so `add` records nothing.
- Sighting counts stop growing although `check`/`watch` keep reporting
  detections, or although the `hook` subcommand keeps challenging responses.
  Auto-learning is best-effort: when the process cannot write to
  `~/.rationguard/` (permission denied, read-only filesystem, or the path is a
  file rather than a directory) `check`, `hook` and `watch` skip recording the
  sighting silently and continue. Only `add` reports a write error.

## Diagnose

1. Stop long-running watchers for the affected user first. A running
   `watch`/`attach` can rewrite the file from its empty view.
2. Check the file exists and is valid JSON:

   ```sh
   ls -l ~/.rationguard/
   node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' ~/.rationguard/sightings.json
   ```

3. Confirm the shape: a top-level object with a `sightings` array. Entries
   missing a required field, with an empty `pattern` or `rebuttal`
   (whitespace-only counts as empty), or with an unknown category, are
   dropped on load.
4. Confirm `HOME` is the expected absolute path in the process that runs
   rationguard (a different `HOME` in cron, a service unit or a container means
   a different, empty store).
5. Look for leftover `.<name>.<pid>.<timestamp>.tmp` files in the directory;
   they indicate a process was killed during a write. A
   `<name>.corrupt-<timestamp>.json` file is a store that could not be parsed
   and was moved aside. A `<name>.dropped-<timestamp>.json` file is the copy
   of the store taken before the write that removed entries reported by
   `store_entries_dropped`.
6. If detections are reported but sightings stop accumulating, confirm the
   store is a directory the running user can write to:

   ```sh
   ls -ld ~/.rationguard
   test -d ~/.rationguard && test -w ~/.rationguard && echo writable || echo NOT writable
   ```

   A read-only HOME (e.g. a sandboxed hook or container), an `EACCES` from
   wrong ownership, or a plain file named `.rationguard` all make `check`,
   `hook` and `watch` skip recording. `watch` logs a `sighting_record_failed` event
   (`grep sighting_record_failed`) and `rationguard check --log-format=json`
   prints the same event on stderr; its `reason` is the errno code (`EACCES`,
   `EROFS`, `ENOSPC`) or `error`. Plain `check` stays silent because Stop hooks
   read stderr as the rebuttal. (A corrupt store that cannot be moved aside
   emits a `store_preserve_failed` event on stderr.)

   `rationguard hook` never prints `sighting_record_failed`, with any flag,
   because its stderr is the agent's next prompt. The same contract covers
   the store-degradation events: `hook` never prints `store_read_failed`,
   `store_preserved`, `store_preserve_failed`, `store_entries_dropped` or
   `store_lock_timeout` either. The store is still preserved or treated as
   empty exactly as described above — only the event line is suppressed, so
   the rebuttal stays the only thing on the hook's stderr (which also means
   grepping a hook deployment's output finds none of these lines). To get
   the reason for a hook — a failed sighting write or store degradation —
   run `check` as the same user, with the same `HOME` and in the same
   sandbox or container as the hook:

   ```sh
   rationguard check --log-format=json 'This is too complex to fix right now'
   ```

   Every detection also prints a `match` event on stderr at `level` `info`
   with `category`, `confidence` and `matched` fields (`grep '"event":"match"'`
   in logs). These lines are the bulk of the output and are not a failure;
   look for `sighting_record_failed` and the store-degradation events
   (`store_read_failed`, `store_preserved`, `store_preserve_failed`,
   `store_entries_dropped`, `store_lock_timeout`) among them.

   The sample text matches a built-in excuse, so `check` tries to record it
   and prints the event if that fails. If the store is writable, this adds a
   real sighting.

## Recover

1. Restore the file from backup or snapshot if one exists, then restart the
   watchers.
2. If the file was invalid JSON or had the wrong shape, it is preserved
   automatically as `<name>.corrupt-<timestamp>.json` next to the store and
   detection continues with an empty store. Stderr gets one JSON line,
   `{"rationguard_event":1,"event":"store_preserved","level":"warn","filePath":...,"corruptPath":...}`, naming both
   paths; filter for it in logs with `grep store_preserved`.
   Repair or merge from that copy. Entries dropped for an unexpected shape
   (`store_entries_dropped`) are kept the same way, as
   `<name>.dropped-<timestamp>.json` holding the file as it was before the
   write that removed them; it is created once per load, with the same
   `store_preserved` event. If the store directory is not writable the
   rename fails and stderr instead emits
   `{"rationguard_event":1,"event":"store_preserve_failed","level":"warn","filePath":...,"corruptPath":...,"reason":"<errno>"}`
   (`grep store_preserve_failed` in logs; `reason` is the errno code only —
   `EACCES`, `ENOSPC`, …, or `error` when the failure carries no code — so it
   stays safe to aggregate on; when stderr is a TTY the same
   failure prints as a prose `... could not be moved aside to <path>: <error>`
   line with the verbatim message); the unparsable file is left in place, so
   copy it elsewhere before
   the next write replaces it, then fix permissions (step 5).
   A failed `.dropped-` copy emits the same `store_preserve_failed` event
   (TTY prose: `... had entries dropped and the original could not be copied
   to <path>: <error>`), but the write proceeds regardless, so by the time
   the event is visible the original has already been replaced and cannot be
   copied: restore from backup or re-add the entries (step 3), then fix
   permissions (step 5) so later copies succeed.
3. If no copy exists, re-add the important excuses with `rationguard add`.
   Sighting counts cannot be reconstructed.
4. If `HOME` was the cause, correct the environment of the service and restart.
5. If the store was not writable, fix ownership/permissions (or replace the
   stray file with a directory: `rm ~/.rationguard && mkdir ~/.rationguard`)
   and restart the watchers. Sightings skipped in the meantime are not
   recoverable.

## Store lock residue

Writers serialize through `~/.rationguard/.sightings.lock` (created
exclusively, one lock for both store files). It is best-effort: a lock still
held after about 2 seconds, or one that cannot be created (read-only or
unwritable directory), is skipped and the write runs unlocked, so concurrent
writers can then drop each other's update. A lock still held after the wait
budget emits a `store_lock_timeout` event on stderr (`grep store_lock_timeout`).
A lock older than 10 seconds is treated as abandoned by a crashed holder and reclaimed
automatically by the next writer.

- A `.sightings.lock` that persists while no rationguard process runs is
  harmless: the next writer reclaims it after 10 seconds. Delete it by hand
  only after stopping every watcher.
- Leftover `.sightings.lock.reclaim.<pid>` or `.sightings.lock.release.<pid>`
  files mean a process died mid-reclaim or mid-release; they are safe to
  remove once no watcher is running.
- If sighting counts are consistently lower than expected under many
  parallel `check` hooks, suspect lock contention and stagger the hooks.

## Clean up residue from the empty-key merge bug

Before #327 (commit `ecb2016`, 2026-10-22) the dedup key stripped every
character outside `a-z0-9` and whitespace, so any non-Latin or
punctuation-only excuse normalized to an empty key. Every such text therefore
matched the *first* entry of that kind ever recorded and bumped its counter
instead of getting its own entry. A store written by an earlier build may
still carry that one merged entry.

**Recognise the residue:**

- In `~/.rationguard/sightings.json`, the residue is a *single* entry whose
  `text` is non-Latin or punctuation-only (e.g. `'明天再做'` or `'!!!'`) with
  an implausibly high `count` for its `firstSeen`/`lastSeen` window and a
  `firstSeen` that predates the upgrade. Other non-Latin entries are
  legitimate: since the fix, each distinct excuse is stored under its own raw
  `text`, so they are expected to appear and must be kept.
- Detections have been count-only since #162 (`3d7cd7f`): they never set
  `promoted: true` or write to `custom-excuses.json`; only `rationguard add`
  promotes. The merged entry can be `promoted: true` only if the store
  predates #162, or if `rationguard add` was run three times
  (`AUTO_ADD_THRESHOLD`) with distinct empty-key texts. Otherwise skip the
  `custom-excuses.json` step below.

**Clean it up:**

1. Stop long-running watchers (same as "Diagnose" step 1) and back up
   `~/.rationguard/`.
2. Open `~/.rationguard/sightings.json` and delete only the one merged entry
   identified above. Do not delete other non-Latin or punctuation-only
   entries.
3. If that entry had `promoted: true`, open
   `~/.rationguard/custom-excuses.json` and delete the entry whose `pattern`
   matches its lowercased `text`. Leave every other entry in place.
4. Restart the watchers. Stored entries are never rewritten; from now on the
   lookup matches each excuse to its own entry, so new sightings accumulate
   correctly.

## Prevent

Back up `~/.rationguard/` with the rest of the user's configuration. If the
cause was a code defect rather than an environment problem, file an issue with
the steps and use `postmortem-template.md` if users were affected.
