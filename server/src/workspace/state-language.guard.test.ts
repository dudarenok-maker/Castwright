/* #2246 Task 7 — the static guard that stops a future writer bypassing the
   state.json write seam.

   The design ("The static guard", docs/superpowers/specs/2026-08-13-language-
   recurrence-and-prompt-design.md) starts from the failure that motivated it:
   types close the spreads and every future mint, but a spread of a JSON.parse
   `any` compiles clean against the write type — which is exactly how
   `samples.ts` slipped through. This guard is the complement: it enforces that
   NOTHING writes state.json outside the sanctioned seam
   (`writeStateJsonAtomic` in state-migrate.ts), the property that makes the
   type check total.

   BUILT IN THE cast-lock.guard.test.ts IDIOM, as #2246 requires: a scan over
   raw source text under `server/src`, using the shared token-family helpers
   (`computeTokenOpaqueRanges` / `isOpaqueInTokenRanges`, from
   `../test-utils/guard-scan.ts`, #3685) so a comment or string that
   happens to spell out one of these patterns verbatim is never a site. No
   parser, no import resolver, no call-graph — the same syntactic horizon
   cast-lock works inside, and the same zero-grammar scanner quirks come with
   it (a regex literal that contains a quote can swallow following lines as one
   opaque range — a known, accepted artifact of the idiom).

   THREE CHECKS:

   G1 — SEAM EXCLUSIVITY, FILE-scoped (deliberately, not adjacency-scoped).
     The dominant idiom here is the extracted path — `const p =
     stateJsonPath(bookDir); … later … writeJsonAtomic(p, …)` — which
     adjacency matching does not see at all. So in ANY non-test file under
     `server/src` that mentions `stateJsonPath(`, EVERY `writeJsonAtomic(`
     occurrence is a finding UNLESS the file is the seam itself
     (`state-migrate.ts`, G1's only file-level exemption) or a pinned allowlist
     entry. Files that legitimately write OTHER .json alongside state.json go on
     the allowlist with an exact count and a reason, asserted BOTH ways — a
     further unlocked write in an allowlisted file fails it just like any other.

   G2 — NO RAW SERIALISATION INTO THE STATE PATH. Catches the two mechanisms
     that bypass writeJsonAtomic entirely: (a) `planEntry`/`writeFile` writing
     a Buffer/JSON.stringify at `stateJsonPath(…)`, and (b) a hand-built
     `join(<any args>, 'state.json')` fed to a writer, in ANY arity (the
     two-arg-only first draft missed `samples.ts`'s three-arg join; a join is
     only a finding when it reaches a writer, never a read). One raw writer is
     pinned — the atomic bundle importer scan-import-folder — allowed ONLY
     while it keeps the seam's stated-absence contract
     (`language: state.language ?? null`); drop that marker and it reddens (M4).

   G3 — FAIL CLOSED ON ABSENT EVIDENCE. Floors of 35 sites across 19 files
     (re-measured this run: 45 across 23), PLUS a per-file expected-count map
     asserted BOTH ways, so aliasing a single file's import reddens that exact
     file (M5). A bare global floor is too slack for a realistic mutation to
     breach; the per-file map is the binding constraint.

   DECLARED BLIND SPOTS (from the design, verbatim):
     - aliased writer/path imports — the scan matches names, not bindings;
     - a path built by concatenation rather than join(..., 'state.json');
     - spread-of-`any` / `JSON.parse` results — the type's blind spot, and this
       guard's too, since the call looks correct at both layers;
     - call-graph indirection — deliberately syntactic and call-graph blind;
     - template-literal `${...}`, skipped whole as opaque;
     - scripts/*.mjs / *.mts writers outside server/src — the live one,
       `repair-missing-book-language.mts`, writes state.json and this guard
       cannot see it (out of scope, #2256, and off-limits here).

   MUTATION-PROOF — the task issue's table IS the acceptance; every row was run
   individually with the others reverted, and the red named the mutated file:
     M1  delete language from import.ts's mint literal             → typecheck
     M2  language: undefined at every corrected-list site          → typecheck
     M3  add a bare writeJsonAtomic(p, s) to a stateJsonPath file    → G1
     M4  revert scan-import-folder to stage the un-normalised buffer → G2
     M5  alias stateJsonPath in one file                              → G3
     M6  revert one migrated writer to writeJsonAtomic(statePath,…)  → G1
     M6b same, spelled writeJsonAtomicOrdered(statePath,…) (#3427)   → G1
     M7  writeJsonAtomicOrdered(join(dir,'state.json'),…) in a file
         that never mentions stateJsonPath (#3427)                   → G2
   Negative control (stays GREEN): a prose comment quoting
   `writeJsonAtomic(stateJsonPath(` and a string literal `join(dir,'state.json')`
   — both opaque, never sites. `git diff` empty of mutations before finalise. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collectSourceFiles,
  computeTokenOpaqueRanges,
  isOpaqueInTokenRanges,
} from '../test-utils/guard-scan.js';
import { STATE_LANGUAGE_GUARD_SCAN_GLOB } from './state-language.guard-targets.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = join(__dirname, '..'); // server/src
const REPO_ROOT = join(SRC_ROOT, '..', '..');
// The file walker and the token-skipping opaque-range scanner live in
// ../test-utils/guard-scan.ts (#3685); this guard no longer carries its own copy.
const SEAM_FILE = 'workspace/state-migrate.ts';

/** Count non-opaque (real-code) occurrences of `re` in `content`. `re` is
    shared global state so `lastIndex` is reset before scanning, exactly as
    WRITE_RE is handled in cast-lock.guard.test.ts. */
function countInCode(
  content: string,
  re: RegExp,
  opaque: Array<{ start: number; end: number }>,
): number {
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  let c = 0;
  while ((m = re.exec(content))) {
    if (!isOpaqueInTokenRanges(opaque, m.index)) c++;
  }
  return c;
}

// ---------------------------------------------------------------- G1

const STATE_PATH_RE = /\bstateJsonPath\(/g;
const WRITE_JSON_ATOMIC_RE = /\bwriteJsonAtomic(?:Ordered)?\(/g;

/* Files that mention stateJsonPath and legitimately call writeJsonAtomic for
   OTHER .json files, never for state.json. Keyed on RELATIVE PATH AND COUNT,
   never path alone; asserted BOTH ways. Every target was classified from
   current source, not assumed. */
const G1_ALLOWED = new Map<string, { writes: number; why: string }>([
  [
    'routes/book-state.ts',
    {
      writes: 8,
      why: 'writes cast.json, edits, change-log.json, carryover, log, listen-progress.json and listen-stats.json — all OTHER per-book .json, never state.json (its state writes route through writeStateJsonAtomic). One writeJsonAtomic( on :1188 is prose in a comment and is opaque, hence 8 not 9.',
    },
  ],
  [
    'routes/analysis.ts',
    {
      writes: 2,
      why: "writes cast.json (castJsonPath) and logPath — both OTHER .json. The two interim edits rolls moved to workspace/edits-roll.ts and both jobs' terminal manuscript-edits.json writes to workspace/analysis-cast-io.ts (plan 291: the main job's in Task 20, the subset's in Task 25), neither of which mentions stateJsonPath, hence 2.",
    },
  ],
  [
    'routes/voices-auto.ts',
    {
      writes: 2,
      why: 'writes cast.json (castJsonPath), never state.json.',
    },
  ],
  [
    'routes/voices.ts',
    {
      writes: 3,
      why: 'writes voices-meta.json and cast.json (castJsonPath) — never state.json.',
    },
  ],
  [
    'workspace/auto-backup.ts',
    {
      writes: 1,
      why: "writeJsonAtomic(snap, value) writes a COPY of state.json to the workspace .backups/<bookId> snapshot dir — deliberately OUTSIDE every book's state path. Its restore writes state.json back THROUGH writeStateJsonAtomic (:226).",
    },
  ],
  [
    'workspace/voice-library-usage.ts',
    {
      writes: 2,
      why: '#6610 — 2: clearLibraryVoiceReferences writes cast.json (castJsonPath), or cast-reuse-carryover.json (castReuseCarryoverJsonPath) for a book that waits for its analysis — neither is state.json.',
    },
  ],
  [
    'routes/chapters-restructure.ts',
    {
      writes: 1,
      why: 'writes edits.json (manuscript-edits) — not state.json.',
    },
  ],
  [
    'workspace/restructure-edits-journal.ts',
    {
      writes: 2,
      why: 'writes the restructure edits journal (restructureEditsJournalPath) and the replayed manuscript-edits.json — never state.json; its stateJsonPath( uses are the withStateJsonLock key, reads (an existence look, the refusal sentence) and the path of the matching .bak.1 copy (#6929); state.json is only read, never written.',
    },
  ],
  [
    'workspace/revisions-store.ts',
    {
      writes: 1,
      why: 'writeJsonAtomic targets revisions.json (revisionsJsonPath) — never state.json; its one stateJsonPath( use (readLiveChapters, #3400) is a read-only readJson, taking no lock and writing nothing.',
    },
  ],
]);

// ---------------------------------------------------------------- G2

const RAW_STATE_WRITE_RE = /\b(?:planEntry|writeFile)\(\s*stateJsonPath\(/g;
const JOIN_STATE_WRITE_RE = /\b(?:writeFile|writeJsonAtomic(?:Ordered)?|planEntry)\([^)]*state\.json'/g;

/* The one raw-to-state-path writer that exists today, pinned with its count AND
   a required normalisation marker: the bundle importer writes state.json through
   its own staged write+rename across the bundle, but a write that does NOT
   restate language is exactly the untyped bypass the seam forbids. Remove the
   marker or change the count and G2 reddens naming this file (M4). */
const G2_RAW_ALLOWED = new Map<string, { writes: number; marker: RegExp; why: string }>([
  [
    'import/scan-import-folder.ts',
    {
      writes: 1,
      marker: /\blanguage:\s*state\.language\s*\?\?\s*null/g,
      why: 'atomic portable-bundle importer: stages state.json via writeFile(stateJsonPath(stage), ...) into .staging/<nonce>, then renames the staged tree/files into the book folder; required to restate language (language: state.language ?? null) so a language-less bundle lands as explicit null, not an untyped write.',
    },
  ],
]);

/** Number of raw-serialisation-into-state-path findings in `content`. */
function countRawStateWrites(
  content: string,
  opaque: Array<{ start: number; end: number }>,
): number {
  return (
    countInCode(content, RAW_STATE_WRITE_RE, opaque) +
    countInCode(content, JOIN_STATE_WRITE_RE, opaque)
  );
}

// ---------------------------------------------------------------- G3

/* Per-file expected sites of `stateJsonPath(` — re-measured from current source
   at implementation time (NOT the plan's floor numbers, which have drifted once
   already): 47 sites across 23 non-test files (voices.ts gained a 4th site in
   #2006's series-wide clone-consent veto — a per-book state.json read added to
   the workspace scan; generation.ts dropped from 2 sites to 1 when #3059
   removed the unreachable `!coquiEligible` arm, which held one of the two —
   its `voice-not-designed` failure persist; analysis.ts went from 2 to 3
   when #3435's Start fresh began un-confirming the book, and to 4 when the
   subset route began reading castConfirmed at load for its result gate —
   a read, not a write; revisions-store.ts joined with 1 read-only site when
   #3400's readLiveChapters began re-checking an A/B entry against live state;
   cover/store.ts + cover/upload.ts dropped out and workspace/book-state-update.ts
   joined with 3 when #3400 moved the cover patches onto its locked
   `updateStateAtDir`; analysis.ts dropped from 4 to 1 when #3400 pass 8 moved
   its Start-fresh un-confirm and both terminal persists onto `updateStateAtDir`
   too, leaving only the castConfirmed read at load; #3700 wrapped each
   remaining state.json writer in withStateJsonLock, which re-spells
   `stateJsonPath(bookDir)` as the lock key -- book-state.ts, chapters-restructure.ts,
   import.ts, samples.ts and auto-backup.ts gained sites, and the pass-3 absent-state
   refusals (DELETE's lock key + presence check, restore's presence check) added
   more -- reads and lock keys, not new write sites; book-state-update.ts then
   dropped 3 -> 1 and scan.ts 4 -> 3 when the layered `updateStateAtDir` /
   `persistHealPatches` began reading and writing through `updateStateJsonLocked`
   rather than spelling the path themselves; book-state.ts then gained 2 for
   applyReparse's presence gate -- a lock key and an existence read, not a write;
   #3625 then added scan-import-folder.ts +1 (the in-lock claim keys the target's
   state.json) and book-state.ts +1 (DELETE's stateless-folder lock key);
   #3711 (PR #3714) then moved the folder rename/delete into
   workspace/book-op-lock.ts's movers, giving book-op-lock.ts its 10 (the
   resolver's and the id-minter's state reads, folded into one read helper by
   review pass 2; withBookOpAtDir's bookId read; the movers' lock keys and
   presence reads), and re-staged the bundle importer, scan-import-folder.ts
   2 to 6 (two staging-dir sites, three overwrite reads/lock keys, the fresh
   placement's target key); the reconciliation of #3711 with #3594 then took
   book-state.ts from 17 to 13 -- the PUT's folder rename (its two lock keys,
   its read and its new-path write) moved into moveBookFolder and the DELETE's
   removal into removeBookFolder, leaving DELETE's stateless-folder lock key --
   reads, lock keys and one relocated write, not new write sites); review pass 4
   then routed three in-lock reads through book-op-lock.ts's `readBookStateOrThrow`
   (which spells the path itself), taking book-state.ts 13 -> 11 (the non-moving
   PUT's re-read, applyReparse's presence read), chapters-restructure.ts 3 -> 2
   (its in-lock read) and scan-import-folder.ts 6 -> 4 (the overwrite's two id
   reads) -- reads only, no write site moved; the fs-error curation pass then
   routed the listen-progress GET/PUT's uuid reads through it too, taking
   book-state.ts 11 -> 9 -- reads only; #3829 added routes/analysis.ts's start-route
   refusal read of state.json (now `parseHintsStartCheck`'s no-bookId read), 1 -> 2 -- a read, not a write
   site; #3992 then joined workspace/voice-uuid-fork.ts with 1 -- the declined
   link's fresh-voice fork reads the book's own bookId to exclude itself from the
   shared-uuid holder scan -- a read, not a write site; #4227 then joined
   workspace/restructure-edits-journal.ts with 1 -- the replay's withStateJsonLock key,
   not a write site; #4319 Phase 1 then pinned workspace/fsck-orphan-audio.ts at 1
   (a read) -- not a write site (chapter-take.ts's isLegacyReject read joined and
   was removed within the same PR, so it carries no entry); #5426 then took
   routes/voices.ts 4 -> 5 (ee636870): forEachMatchingCastCharacter's re-list reads
   each folder's state.json through readStateJsonWithRecovery -- a read, not a
   write site; the re-list then moved out to workspace/move-relist.ts (shared with
   the DELETE walk, #5426 review pass 3), taking routes/voices.ts 5 -> 4 and
   joining move-relist.ts with 1 -- the same read, not a write site. #5552 then added a
   second `stateJsonPath` site in move-relist.ts (the duplicate-bookId holder count:
   a lock-free, write-free recovering read). #6714 then joined routes/exports-portable.ts
   with 1 -- the backup's second look at state.json, a read; #6928 removed it (the export
   reads through readBookStateOrThrow). #7017 then took scan.ts
   3 -> 4: findDirsByFolderId reads the state itself, not through scanBook. #6735 then
   joined tts/resolve-voice-for-copy.ts with 1 (does a stateless book's state file exist)
   and took routes/voices.ts 4 -> 5 (overrideOrigin asks whether a book with no
   cast was confirmed) -- reads, no write site. #7037 then took voice-library-usage.ts
   1 -> 2 (is a state file or backup there, for a folder that gives no state; a read).
   Asserted BOTH
   ways; aliasing one file's import reddens that exact file (M5). */
const G3_STATE_SITES: Record<string, number> = {
  'audio/render-integrity/aggregate.ts': 1,
  'import/scan-import-folder.ts': 4,
  'routes/analysis.ts': 2,
  'routes/book-state.ts': 9,
  /* 3rd (#6929): the path of the matching `.bak.1` copy after the state write.
     4th: the same path for its second try. */
  'routes/chapters-restructure.ts': 4,
  'routes/generation.ts': 1,
  'routes/import.ts': 2,
  'routes/library-sync-manifest.ts': 1,
  'routes/samples.ts': 3,
  /* #6391: the book's language, and its id, and the language of a row's book for its first link mark. Reads. */
  'routes/voices-auto.ts': 3,
  'routes/voices.ts': 5,
  'store/attribution-health-io.ts': 2,
  'tts/resolve-voice-for-copy.ts': 1,
  'workspace/active-analyses.ts': 1,
  /* 6th (#4320): replayBeforeRestore reads the current state through
     readStateJsonWithRecovery (the state-migrate.ts seam) to name the chapters
     whose take journals it replays -- a read, not a write site. */
  'workspace/auto-backup.ts': 6,
  'workspace/book-state-update.ts': 1,
  'workspace/book-dir-guard.ts': 1,
  'workspace/book-op-lock.ts': 10,
  /* #7012 -- a damaged book's restore: the paths read and copied aside, the read
     that says it is damaged, the folder of the copies, the lock key and the write
     (writeStateJsonAtomic). */
  'workspace/damaged-book-restore.ts': 5,
  'workspace/fsck-orphan-audio.ts': 1,
  'workspace/library-cast-scan.ts': 1,
  'workspace/move-relist.ts': 2,
  /* 2nd and 3rd (#6856): the replay's is-it-really-gone look and the kept
     journal's refusal sentence -- reads, not write sites. 4th (#6929): the replay's
     matching `.bak.1` copy of the state it just read -- never state.json itself.
     5th: the same path for its second try. */
  'workspace/restructure-edits-journal.ts': 5,
  'workspace/revisions-store.ts': 1,
  /* 5th and 6th (#6919): findBookByOnce's first and second look at each state.json -- reads, no
     write site. */
  'workspace/scan.ts': 6,
  'workspace/series-cast-scan.ts': 2,
  /* #4948 — 2: the Assign picker's strict series walk reads each book's state.json. A read. */
  'workspace/series-full-cast-scan.ts': 2,
  'workspace/series-reuse-link.ts': 1,
  'workspace/voice-library-usage.ts': 2,
  'workspace/voice-uuid-fork.ts': 1,
};
const G3_FLOOR_SITES = 35;
const G3_FLOOR_FILES = 19;

describe('state.json write seam — static guard (#2246 Task 7)', () => {
  it('scan scope matches the declared STATE_LANGUAGE_GUARD_SCAN_GLOB (#3085)', () => {
    // Ties this guard's ACTUAL scan target (SRC_ROOT, walked by
    // collectSourceFiles) to the scope it DECLARES via the sibling module —
    // the same constant force-rerun-triggers.test.ts checks its
    // forceRerunTriggers entry against — so the two statements of this
    // guard's scope can never independently drift.
    const declaredRoot = STATE_LANGUAGE_GUARD_SCAN_GLOB.replace(/\/\*\*$/, '');
    const actualRoot = relative(REPO_ROOT, SRC_ROOT).split(sep).join('/');
    expect(actualRoot).toBe(declaredRoot);
  });

  it('G1: no writeJsonAtomic in a stateJsonPath-mentioning file, except the seam and the pinned other-JSON allowlist', () => {
    const files = collectSourceFiles(SRC_ROOT);
    const problems: string[] = [];
    const matchedAllowlistKeys = new Set<string>();

    for (const file of files) {
      const rel = relative(SRC_ROOT, file).split(sep).join('/');
      if (rel === SEAM_FILE) continue;
      const content = readFileSync(file, 'utf8');
      const opaque = computeTokenOpaqueRanges(content);
      const mentions = countInCode(content, STATE_PATH_RE, opaque);
      if (mentions === 0) continue; // not a stateJsonPath-mentioning file → G1 silent
      const writes = countInCode(content, WRITE_JSON_ATOMIC_RE, opaque);
      if (writes === 0) continue;

      const allowed = G1_ALLOWED.get(rel);
      if (!allowed) {
        problems.push(
          `${rel}: ${writes} writeJsonAtomic(...) call(s) in a file that mentions stateJsonPath — state.json must go ` +
            `through writeStateJsonAtomic (state-migrate.ts), never a bare writeJsonAtomic. Not on the allowlist; do NOT ` +
            `allowlist a real state write away — report it.`,
        );
        continue;
      }
      matchedAllowlistKeys.add(rel);
      if (writes !== allowed.writes) {
        problems.push(
          `${rel}: allowlisted for exactly ${allowed.writes} non-state writeJsonAtomic call(s) (${allowed.why}), but the scan ` +
            `found ${writes}.`,
        );
      }
    }

    for (const [rel, allowed] of G1_ALLOWED) {
      if (!matchedAllowlistKeys.has(rel)) {
        problems.push(
          `${rel}: allowlisted for ${allowed.writes} non-state writeJsonAtomic call(s), but the scan now finds the file clean ` +
            `or no longer stateJsonPath-mentioning — update or remove this allowlist entry.`,
        );
      }
    }

    expect(problems, problems.join('\n\n')).toEqual([]);
  });

  it('G2: no raw serialisation into the state path, except the pinned, marker-conditioned scan-import-folder allowance', () => {
    const files = collectSourceFiles(SRC_ROOT);
    const problems: string[] = [];
    const matchedAllowlistKeys = new Set<string>();

    for (const file of files) {
      const rel = relative(SRC_ROOT, file).split(sep).join('/');
      const content = readFileSync(file, 'utf8');
      const opaque = computeTokenOpaqueRanges(content);
      const raw = countRawStateWrites(content, opaque);
      if (raw === 0) continue;

      const allowed = G2_RAW_ALLOWED.get(rel);
      if (!allowed) {
        problems.push(
          `${rel}: ${raw} raw serialisation(s) into the state path (planEntry/writeFile at stateJsonPath(...), or a writer fed a ` +
            `hand-built join(..., 'state.json')). Route through writeStateJsonAtomic instead.`,
        );
        continue;
      }
      matchedAllowlistKeys.add(rel);
      if (raw !== allowed.writes) {
        problems.push(
          `${rel}: allowlisted for exactly ${allowed.writes} raw state write(s), but the scan found ${raw}.`,
        );
      }
      if (countInCode(content, allowed.marker, opaque) === 0) {
        problems.push(
          `${rel}: allowlisted raw state write without its required normalisation marker (${String(allowed.marker)}) — an ` +
            `un-normalised, untyped state.json write is exactly what the seam forbids (${allowed.why}).`,
        );
      }
    }

    for (const [rel, allowed] of G2_RAW_ALLOWED) {
      if (!matchedAllowlistKeys.has(rel)) {
        problems.push(
          `${rel}: allowlisted for ${allowed.writes} raw state write(s), but the scan now finds none — update or remove this entry.`,
        );
      }
    }

    expect(problems, problems.join('\n\n')).toEqual([]);
  });

  /* M6 via the ordered spelling (#3427). The write-site regex once matched only
     the bare name, so reverting a migrated `writeStateJsonAtomic(statePath, …)`
     to `writeJsonAtomicOrdered(statePath, next)` was invisible to G1. Proves the
     regex counts both spellings and that a bare-name look-alike stays uncounted. */
  it('G1 counts writeJsonAtomicOrdered( as a write site (M6 via the ordered spelling)', () => {
    const src = [
      'await writeJsonAtomicOrdered(statePath, next);',
      'await writeJsonAtomic(statePath, next);',
    ].join('\n');
    expect(countInCode(src, WRITE_JSON_ATOMIC_RE, [])).toBe(2);
    expect(countInCode('await writeJsonAtomicXOrdered(statePath, next);', WRITE_JSON_ATOMIC_RE, [])).toBe(0);
  });

  /* M7 (#3427): G2's join regex once listed the bare `writeJsonAtomic` only, so a
     new file feeding a hand-built join(..., 'state.json') to the ordered writer
     was invisible to every guard. Same fixture, both spellings must count. */
  it("G2 counts a writeJsonAtomicOrdered(join(..., 'state.json')) bypass (M7)", () => {
    const ordered = "await writeJsonAtomicOrdered(join(dir, 'state.json'), { v: 1 });";
    const bare = "await writeJsonAtomic(join(dir, 'state.json'), { v: 1 });";
    expect(countRawStateWrites(ordered, [])).toBe(1);
    expect(countRawStateWrites(bare, [])).toBe(1);
    expect(countRawStateWrites("await writeJsonAtomicXOrdered(join(dir, 'state.json'), 1);", [])).toBe(0);
  });

  it('G3: fail closed — global floors plus the per-file expected-count map for stateJsonPath(', () => {
    const files = collectSourceFiles(SRC_ROOT);
    let totalSites = 0;
    const perFile: Record<string, number> = {};
    const observedKeys = new Set<string>();

    for (const file of files) {
      const rel = relative(SRC_ROOT, file).split(sep).join('/');
      const content = readFileSync(file, 'utf8');
      const opaque = computeTokenOpaqueRanges(content);
      const n = countInCode(content, STATE_PATH_RE, opaque);
      if (n === 0) continue;
      perFile[rel] = n;
      totalSites += n;
      observedKeys.add(rel);
    }

    const problems: string[] = [];
    if (totalSites < G3_FLOOR_SITES) {
      problems.push(
        `stateJsonPath( site count fell below the floor: ${totalSites} < ${G3_FLOOR_SITES}.`,
      );
    }
    if (observedKeys.size < G3_FLOOR_FILES) {
      problems.push(
        `stateJsonPath( file count fell below the floor: ${observedKeys.size} < ${G3_FLOOR_FILES}.`,
      );
    }

    for (const [rel, expected] of Object.entries(G3_STATE_SITES)) {
      if (perFile[rel] === undefined) {
        problems.push(
          `${rel}: expected ${expected} site(s) but the file now scans with none — update/remove the map entry.`,
        );
      } else if (perFile[rel] !== expected) {
        problems.push(
          `${rel}: expected exactly ${expected} site(s) but found ${perFile[rel]} — an aliased import would do this (M5).`,
        );
      }
    }
    for (const rel of Object.keys(perFile)) {
      if (G3_STATE_SITES[rel] === undefined) {
        problems.push(
          `${rel}: has ${perFile[rel]} site(s) but is not in the per-file map — add it or fold it out of state usage.`,
        );
      }
    }

    expect(problems, problems.join('\n\n')).toEqual([]);
  });
});
