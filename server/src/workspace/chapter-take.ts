/* The chapter take module (spec 2026-11-13-chapter-take-lifecycle-design.md,
   §4 "Take identity and fields" and §5.A "Ownership", OD1 Option A).

   One module owns every take path, every take mutation and every take field in
   `state.json`. Phase 1 (#4319) lands its first part: the sniffer, the stamp, the
   lazy identity, the Phase 1 forms of the A/B take functions that finalize and
   the Accept / Reject / restore-unrecorded routes call, and the lazy migration
   (`reconcileSlug`) that the boot fsck and those routes run.

   R10-2 LEAF RULE: `scan.ts` and every module it reaches import take names
   from `take-fields.ts` ONLY, never from this file. This file may import
   `scan.ts` types, `book-state-update.ts`, `audio/segments-io.ts`,
   `audio/render-integrity/embeddings-io.ts` and `verdicts-io.ts`,
   `book-op-lock.ts`, `revisions-store.ts` (which therefore takes take names
   from the leaf), `file-lock.ts` (its curated sentences), and the leaves
   `book-lock.ts` and `book-dir-key.ts`.

   LOCKS (§5.A "Fence and lock placement"): entry points never lock
   `book-op` themselves. Each takes a live `BookHandle` from the caller's
   `withBookOp` and refuses a stale or hand-built one (`assertHeld`, as
   `moveBookFolder` does). The only locks taken here are `updateStateAtDir`'s
   `book` -> `state-json` pair, whose mutate callback takes no other lock, the
   `book` lock around a journal unlink or quarantine (R7-1), under which nothing
   else is taken, and the `revisions` leaf lock the review record takes through
   `revisions-store.ts`. */

import { spawn } from 'node:child_process';
import { mkdir, open, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import {
  engineBreakdownFromSnapshots,
  effectiveAudioModelKey,
  type AudioEngineBreakdown,
} from '../audio/engine-breakdown.js';
import { getManuscript, putManuscript, removeManuscript } from '../store/manuscripts.js';
import { formatDuration } from '../audio/format-duration.js';
import { readEmbeddings, type EmbeddingRow } from '../audio/render-integrity/embeddings-io.js';
import {
  attemptedPath,
  mergeVerdictRows,
  readVerdicts,
  writeAttempted,
  type VerdictRow,
} from '../audio/render-integrity/verdicts-io.js';
import type { TtsModelKey } from '../tts/model-keys.js';
import { RENAME_RETRY_DELAYS_MS, jitteredDelayMs, renameWithRetry, RETRYABLE_CODES } from './atomic-rename.js';
import { canonicalDirKey } from './book-dir-key.js';
import { withBookLock } from './book-lock.js';
import {
  assertHeld,
  BookBusyError,
  BookStateUnreadableError,
  readBookStateOrThrow,
  type AnyBookHandle,
  type BookHandle,
} from './book-op-lock.js';
import { updateStateAtDir } from './book-state-update.js';
import { FS_FAILURE_REQUEST_ERROR, requestFailureMessageFs } from './file-lock.js';
import { removeManuscriptHints } from './manuscript-hints.js';
import { audioDir, manuscriptHintsJsonPath } from './paths.js';
import {
  commitRevisionOp,
  dropPendingForChapter,
  readRevisions,
  recordPending,
  type ChapterRef,
  type RevisionsFile,
  type Selection,
  type StoredRevision,
} from './revisions-store.js';
import type { BookStateJson } from './scan.js';
import { readJson, writeJsonAtomic } from './state-io.js';
import {
  CHAPTER_AUDIO_EXTS,
  TAKE_SIDECAR_SUFFIXES,
  TAKE_STATE_FIELDS,
  TAKE_SUFFIXES,
  bookJournalPath,
  chapterAudioExists,
  deriveTakeFields,
  findChapterAudio,
  findPreviousAudio,
  healTakeFields,
  isTakeId,
  liveAudioFiles,
  liveAudioPath,
  livePartPath,
  liveTakeParts,
  mintJournalId,
  mintTakeId,
  parseBookJournalName,
  parseStagedName,
  parseTakeJournalName,
  previousAudioPath,
  previousPartPath,
  relabelNamedSlugs,
  stagedPartPath,
  takeJournalPath,
  takeSuffixPath,
  type ChapterAudioExt,
  type JournalId,
  type StagedSuffix,
  type TakeFields,
  type TakeId,
  type TakeSegmentsView,
  type TakeSidecarPart,
  type TakeSuffix,
} from './take-fields.js';

export * from './take-fields.js';

/* ------------------------------------------------------------------ *
 * The sniffer (§6.1 step 1)
 * ------------------------------------------------------------------ */

/** Identify an audio file's container by its magic bytes. An `ID3` tag or an
    MPEG frame sync (byte 0 `0xFF`, top three bits of byte 1 set) is mp3;
    `ftyp` at offset 4 is m4a; `OggS` at offset 0 is ogg. Anything else
    (including an empty or short file) is `null`. A missing file is `null`. */
export async function sniffAudioFormat(path: string): Promise<ChapterAudioExt | null> {
  let head: Buffer;
  let fh;
  try {
    fh = await open(path, 'r');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const buf = Buffer.alloc(12);
    const { bytesRead } = await fh.read(buf, 0, 12, 0);
    head = buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
  if (head.length >= 3 && head.toString('latin1', 0, 3) === 'ID3') return 'mp3';
  if (head.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return 'mp3';
  if (head.length >= 8 && head.toString('latin1', 4, 8) === 'ftyp') return 'm4a';
  if (head.length >= 4 && head.toString('latin1', 0, 4) === 'OggS') return 'ogg';
  return null;
}

/* `readJson`, except an unparseable file answers `null` (absent) with a log,
   where `readJson` throws. The reconcile entry points (Accept, Reject,
   restore-unrecorded, the boot fsck) read segments and embeddings that main
   never parsed on those routes, so a corrupt file there must not block them.
   Every caller treats `null` as "no such file": nothing is minted into it,
   stamped from it or matched against it, and it is never rewritten. Any other
   read error (EBUSY, EPERM, ...) still throws. */
async function readJsonTolerant<T>(path: string): Promise<T | null> {
  try {
    return await readJson<T>(path);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    console.warn(`[take] ignoring unparseable ${basename(path)}: ${err.message}`);
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * The state stamp (§4.4)
 * ------------------------------------------------------------------ */

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Stamp a chapter's take-derived `state.json` members from its LIVE segments
    file, written through `updateStateAtDir` (`book` -> `state-json`). The
    segments are read INSIDE the callback, so the decision is made from the
    post-wait disk. Never decodes audio.

    `takeChanged: false` (the same take): set every member the segments derive
    and leave every other member as it is. `takeChanged: true` (a different
    take): set every derived member and CLEAR each member the segments lack.
    A live take with no segments file (an unindexed take) clears every member
    except `duration`. A lock timeout propagates; the caller curates it.

    `clearGenerationState: true` (a commit) also removes the chapter's
    `generationState*` members, in the SAME write, and moves `updatedAt`.

    `unindexedDuration` (a `replace` journal's `newDuration`, R7-7) is the
    `duration` of a take with no segments file, decoded before its first
    rename: it is written then, and `''` (a failed decode) clears the member. */
export async function stampStateFromLiveTake(
  handle: AnyBookHandle,
  slug: string,
  opts: { takeChanged: boolean; clearGenerationState?: boolean; unindexedDuration?: string },
): Promise<void> {
  assertHeld(handle, 'stampStateFromLiveTake');
  const root = audioDir(handle.bookDir);
  await updateHandleState(handle, async (state) => {
    /* Tolerant: an unparseable segments file is an unindexed take, never a
       throw a retry cannot clear (it would wedge the journal that stamps). */
    const segments = await readJsonTolerant<TakeSegmentsView>(livePartPath(root, slug, 'segments'));
    const stamped = stampedState(state, slug, segments, opts.takeChanged, opts.unindexedDuration);
    return opts.clearGenerationState ? withoutGenerationState(state, stamped, slug) : stamped;
  });
}

/* `updateStateAtDir` for a take handle. An unaddressed handle takes `book`
   under its canonical directory key for its whole life (R8-4), even after the
   bundle overwrite's swap gives the book an id, the key `updateStateAtDir`
   would then take on its own. */
function updateHandleState(
  handle: AnyBookHandle,
  mutate: Parameters<typeof updateStateAtDir>[1],
): Promise<boolean> {
  const write = () => updateStateAtDir(handle.bookDir, mutate);
  return 'kind' in handle ? withBookLock(bookLockKeyFor(handle), write) : write();
}

const GENERATION_STATE_FIELDS = [
  'generationState',
  'generationError',
  'generationErrorCode',
  'generationRemediation',
] as const;

/* `stamped` (or `state`, when the stamp changed nothing) without chapter
   `slug`'s `generationState*` members; `null` when there is nothing to write. */
function withoutGenerationState(
  state: BookStateJson,
  stamped: BookStateJson | null,
  slug: string,
): BookStateJson | null {
  const base = stamped ?? state;
  const idx = base.chapters.findIndex((c) => c.slug === slug);
  if (idx < 0) return null;
  const chapter: Record<string, unknown> = { ...base.chapters[idx] };
  if (!stamped && !GENERATION_STATE_FIELDS.some((f) => f in chapter)) return null;
  for (const field of GENERATION_STATE_FIELDS) delete chapter[field];
  const chapters = base.chapters.slice();
  chapters[idx] = chapter as unknown as (typeof chapters)[number];
  return { ...base, chapters, updatedAt: new Date().toISOString() };
}

/* The pure half of the stamp: `state` with chapter `slug`'s take members set
   from `segments`, or `null` when nothing changes. Shared by
   `stampStateFromLiveTake` and `reconcileSlug`, which both run it INSIDE an
   `updateStateAtDir` callback (a nested `updateStateAtDir` would deadlock). */
function stampedState(
  state: BookStateJson,
  slug: string,
  segments: TakeSegmentsView | null,
  takeChanged: boolean,
  unindexedDuration?: string,
): BookStateJson | null {
  const idx = state.chapters.findIndex((c) => c.slug === slug);
  if (idx < 0) return null;
  const derived: TakeFields = segments
    ? deriveTakeFields(segments)
    : unindexedDuration
      ? { duration: unindexedDuration }
      : {};
  /* An unindexed take keeps `duration` unless the caller measured it. */
  const keepsDuration = !segments && unindexedDuration === undefined;
  const before = state.chapters[idx] as Record<string, unknown>;
  const next: Record<string, unknown> = { ...before };
  for (const field of TAKE_STATE_FIELDS) {
    const value = derived[field];
    if (value !== undefined) {
      next[field] = value;
    } else if (takeChanged && !(field === 'duration' && keepsDuration)) {
      delete next[field];
    }
  }
  if (TAKE_STATE_FIELDS.every((f) => sameValue(before[f], next[f]))) return null;
  const chapters = state.chapters.slice();
  chapters[idx] = next as unknown as (typeof chapters)[number];
  return { ...state, chapters };
}

/* ------------------------------------------------------------------ *
 * Take identity (§4.1)
 * ------------------------------------------------------------------ */

/* Add `takeId` to a JSON sidecar, leaving every other member untouched
   (embeddings: `{ version, rows }` -> `rows` is not re-derived). Missing file
   is a no-op. */
async function stampIdIntoJson(path: string, takeId: string): Promise<void> {
  if (!existsSync(path)) return;
  const raw = await readJsonTolerant<Record<string, unknown>>(path);
  if (!raw || typeof raw !== 'object') return;
  await writeJsonAtomic(path, { ...raw, takeId });
}

/* The identity mirror: ONLY `audioTakeId` is written. Every other member (a raw
   `audioModelKey` from the old heal included) is left as it is, so a healthy
   legacy chapter is not rewritten by its first boot (§4.4: a stamp of the same
   take leaves such a field alone). The live segments are re-read inside the lock
   and nothing is written unless they still carry `takeId`: a finalize's segments
   write landing after the mint would otherwise leave state naming an id no file
   carries. */
async function mirrorTakeIdIntoState(
  handle: AnyBookHandle,
  slug: string,
  takeId: string,
  liveSegPath: string,
): Promise<void> {
  await updateHandleState(handle, async (state) => {
    const idx = state.chapters.findIndex((c) => c.slug === slug);
    if (idx < 0) return null;
    const live = await readJsonTolerant<Record<string, unknown>>(liveSegPath);
    if (live?.takeId !== takeId) return null;
    if ((state.chapters[idx] as Record<string, unknown>).audioTakeId === takeId) return null;
    const chapters = state.chapters.slice();
    chapters[idx] = { ...chapters[idx], audioTakeId: takeId } as (typeof chapters)[number];
    return { ...state, chapters };
  });
}

/** Lazily mint a take id for a take that lacks one. Idempotent: a take whose
    segments already carry a valid `takeId` is not rewritten.

    A LIVE take (`chapterAudioExists`) whose live segments lack a valid id gets
    one minted into the segments (a write failure throws) and the live
    embeddings if present. The live segments' id is then mirrored into
    `state.json` (`audioTakeId` only) whenever `state.json` lacks it or
    disagrees, minted now or not. A failure of THAT mirror is logged and
    swallowed: the segments carry the id, and the next reconcile repeats the
    mirror. A PREVIOUS take whose `.previous.segments.json` lacks
    an id gets its own id (and its embeddings), with no live file touched.

    `mirrorState: false` skips the `state.json` mirror, for a caller about to
    replace the live take (Reject, restore-unrecorded).

    `onlyIfIdentity` is the identity `reconcileSlug`'s gate verified the live
    audio against; when the live segments read here no longer carry it (a
    finalize wrote new segments after the gate's decode), nothing is minted or
    mirrored. */
export async function ensureTakeIdentity(
  handle: AnyBookHandle,
  slug: string,
  opts: { mirrorState?: boolean; onlyIfIdentity?: string } = {},
): Promise<void> {
  assertHeld(handle, 'ensureTakeIdentity');
  const root = audioDir(handle.bookDir);

  if (chapterAudioExists(root, slug)) {
    const segPath = livePartPath(root, slug, 'segments');
    const segments = await readJsonTolerant<Record<string, unknown>>(segPath);
    if (opts.onlyIfIdentity !== undefined && segmentsIdentity(segments) !== opts.onlyIfIdentity) return;
    let takeId: string | null = null;
    if (segments && !isTakeId(segments.takeId)) {
      takeId = mintTakeId();
      await writeJsonAtomic(segPath, { ...segments, takeId });
      await stampIdIntoJson(livePartPath(root, slug, 'embeddings'), takeId);
    } else if (segments) {
      takeId = segments.takeId as string;
    }
    /* Mirror on every reconcile, not only on a mint: a take that already carries
       an id (an orphan-promote, a Reject, a swallowed mirror failure) otherwise
       keeps a `state.json` that lacks or disagrees with it for good. A no-op when
       they already agree. */
    if (takeId && opts.mirrorState !== false) {
      try {
        await mirrorTakeIdIntoState(handle, slug, takeId, segPath);
      } catch (err) {
        console.warn(`[take] state.json identity mirror failed for ${slug}:`, err);
      }
    }
  }

  const prevSegPath = previousPartPath(root, slug, 'segments');
  const prevSegments = await readJsonTolerant<Record<string, unknown>>(prevSegPath);
  if (prevSegments && !isTakeId(prevSegments.takeId)) {
    const takeId = mintTakeId();
    await writeJsonAtomic(prevSegPath, { ...prevSegments, takeId });
    await stampIdIntoJson(previousPartPath(root, slug, 'embeddings'), takeId);
  }
}

/* ------------------------------------------------------------------ *
 * The A/B take functions
 *
 * A previous take keeps its REAL extension (`.previous.m4a`, `.previous.ogg`),
 * where it used to be forced to `.mp3` (H12, H13). Reject and Accept are
 * `rejectTake` and `acceptTake` (below). The preserve half of the A/B pair is
 * `commitTake`, which moves every live part aside to `.previous.*`.
 * ------------------------------------------------------------------ */

/** `unlink` on the `renameWithRetry` backoff: the same transient Windows /
    OneDrive holds that delay a rename delay an unlink. A non-retryable code
    throws at once; ENOENT is the goal state of an unlink (the file is already
    gone), so it returns at once. */
async function unlinkWithRetry(path: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await unlink(path);
      return;
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === 'ENOENT') return;
      if (!code || !RETRYABLE_CODES.has(code) || attempt === RENAME_RETRY_DELAYS_MS.length) throw e;
      await new Promise((r) => setTimeout(r, jitteredDelayMs(RENAME_RETRY_DELAYS_MS[attempt])));
    }
  }
}

/** Whether a preserved (`.previous.<ext>`) take's audio exists for the chapter.
    Phase 1 form. The revisions detector sets `hasPreviousAudio` from it. */
export function hasPreviousAudio(audioRoot: string, slug: string): boolean {
  return findPreviousAudio(audioRoot, slug) !== null;
}

/* ------------------------------------------------------------------ *
 * Lazy migration, steps 1-3 (§6.1) and the quarantine (OD8)
 *
 * `reconcileSlug` (below) calls `migrateSlugFiles`, then runs the identity
 * (step 4) and the re-stamp (step 5), or, with no live audio, step 6
 * (`settleNoLiveTake`).
 *
 * NO DECODE UNDER `book` (§4.4, R8-3): `decodeDurationSec` runs under the
 * caller's book-op only, never inside `updateStateAtDir` or `withBookLock`.
 * This code takes no lock of its own.
 * ------------------------------------------------------------------ */

/** `YYYY-MM-DD` in UTC. */
function isoDateUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

/* `audio/.orphaned/<eventFolder>`, created if absent. Non-recursive on purpose:
   a missing `audio/` is ENOENT, not a recreated book folder. One level at a time:
   a drop's `<eventFolder>/foreign` (R11-3) is nested. */
async function makeEventDir(root: string, eventFolder: string): Promise<void> {
  let dir = root;
  for (const segment of ['.orphaned', ...eventFolder.split('/')]) {
    dir = join(dir, segment);
    try {
      await mkdir(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
    }
  }
}

/** OD8: move files to `audio/.orphaned/<iso-date>-<jid>/<name>`. Never deletes
    and never overwrites: every target is checked absent BEFORE any file moves,
    and a present target throws with nothing moved. Directories are created
    only under an EXISTING `audio/` (non-recursive), so a vanished `audio/`
    throws ENOENT and the book folder is never recreated (N15). Without an
    `eventFolder`, each call is one event with its own subfolder (jid =
    `mintTakeId()`); a journal's replay passes its own folder name, which may
    already exist. Returns the event folder. */
export async function quarantineToOrphaned(
  handle: AnyBookHandle,
  files: string[],
  reason: string,
  eventFolder: string = `${isoDateUtc()}-${mintTakeId()}`,
): Promise<string> {
  assertHeld(handle, 'quarantineToOrphaned');
  const root = audioDir(handle.bookDir);
  const eventDir = join(root, '.orphaned', eventFolder);

  const targets = files.map((f) => ({ from: f, to: join(eventDir, basename(f)) }));
  const seen = new Set<string>();
  for (const t of targets) {
    if (seen.has(t.to) || existsSync(t.to)) {
      throw new Error(`[take] quarantine target already exists, refusing to overwrite: ${t.to}`);
    }
    seen.add(t.to);
  }

  await makeEventDir(root, eventFolder);
  for (const t of targets) {
    await renameWithRetry(t.from, t.to);
  }
  console.warn(
    `[take] quarantined ${files.map((f) => basename(f)).join(', ')} -> ${eventDir} (${reason})`,
  );
  return eventDir;
}

const DECODE_TIMEOUT_MS = 120_000;

/** The duration of a FULL decode of `path` (ffmpeg's last `time=` progress
    line), never a header estimate: a VBR mp3 without a Xing header reports a
    wrong length to ffprobe. Resolves null on any failure, including a timeout
    and a file with no audio. */
export function decodeDurationSec(path: string): Promise<number | null> {
  return new Promise<number | null>((resolve) => {
    const child = spawn('ffmpeg', ['-hide_banner', '-i', path, '-vn', '-f', 'null', '-'], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let settled = false;
    const settle = (value: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      settle(null);
    }, DECODE_TIMEOUT_MS);
    const chunks: Buffer[] = [];
    child.stderr.on('data', (c) => chunks.push(c));
    child.on('error', () => settle(null));
    child.on('close', (code) => {
      if (code !== 0) return settle(null);
      const text = Buffer.concat(chunks).toString('utf8');
      const all = [...text.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
      const last = all[all.length - 1];
      if (!last) return settle(null);
      settle(Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]));
    });
  });
}

export interface MigrationReport {
  /** Live files a step-2 decision kept live. Empty when nothing was ambiguous. */
  kept: string[];
  /** Step 3: wrong-name files renamed to their real extension. */
  renamed: Array<{ from: string; to: string }>;
  /** Step 2: a non-matching live file that became the previous take. */
  madePrevious: Array<{ from: string; to: string }>;
  /** Files moved to `audio/.orphaned/`, with the event folder name. */
  quarantined: Array<{ file: string; event: string }>;
}

/** A decoded duration within this of the segments' `durationSec` "matches". */
const DURATION_MATCH_TOLERANCE_SEC = 0.5;

/** Newest by mtime; ties fall to the earlier entry. */
async function newestByMtime(paths: string[]): Promise<string> {
  let best = paths[0];
  let bestM = (await stat(best)).mtimeMs;
  for (const p of paths.slice(1)) {
    const m = (await stat(p)).mtimeMs;
    if (m > bestM) {
      best = p;
      bestM = m;
    }
  }
  return best;
}

function previousAudioFiles(root: string, slug: string): Array<{ path: string; ext: ChapterAudioExt }> {
  return CHAPTER_AUDIO_EXTS.map((ext) => ({ path: previousAudioPath(root, slug, ext), ext })).filter((f) =>
    existsSync(f.path),
  );
}

/** §6.1 steps 1-3 for one slug, under the caller's book-op (the handle is
    asserted first). Idempotent: every step checks before it renames, and a
    target that already exists means the source is quarantined instead, so a
    second call on a clean slug changes nothing and returns an empty report.

    1. Inventory every live and previous audio file and sniff each (nothing is
       renamed here).
    2. Two or more live files: exactly one whose full-decode duration is within
       ±0.5 s of the live `segments.json` `durationSec` stays live; with no
       previous take, one non-match (the newest) becomes the previous take
       under its real extension, the rest are quarantined. Zero or several
       matches (or no numeric `durationSec`): keep the newest by mtime,
       quarantine the rest, and log the case.
    3. A live or previous file whose bytes disagree with its extension is
       renamed to the right extension if that target is absent, else
       quarantined. A file whose bytes are unrecognised is left alone. */
export async function migrateSlugFiles(handle: AnyBookHandle, slug: string): Promise<MigrationReport> {
  assertHeld(handle, 'migrateSlugFiles');
  const root = audioDir(handle.bookDir);
  const report: MigrationReport = { kept: [], renamed: [], madePrevious: [], quarantined: [] };

  const quarantine = async (files: string[], reason: string): Promise<void> => {
    if (files.length === 0) return;
    const eventDir = await quarantineToOrphaned(handle, files, reason);
    for (const f of files) report.quarantined.push({ file: basename(f), event: basename(eventDir) });
  };

  /* Step 1: inventory + sniff. Nothing is renamed here. */
  const live = liveAudioFiles(root, slug);
  const realExt = new Map<string, ChapterAudioExt>();
  for (const f of live) {
    const sniffed = await sniffAudioFormat(f.path);
    if (sniffed) realExt.set(f.path, sniffed);
  }

  /* Step 2: resolve two or more live files. */
  if (live.length >= 2) {
    const segments = await readJsonTolerant<{ durationSec?: unknown }>(livePartPath(root, slug, 'segments'));
    const expected =
      typeof segments?.durationSec === 'number' && Number.isFinite(segments.durationSec)
        ? segments.durationSec
        : null;
    const matches: string[] = [];
    if (expected !== null) {
      for (const f of live) {
        const dur = await decodeDurationSec(f.path);
        if (dur !== null && Math.abs(dur - expected) <= DURATION_MATCH_TOLERANCE_SEC) matches.push(f.path);
      }
    }
    const allPaths = live.map((f) => f.path);

    let keep: string;
    let rest: string[];
    if (matches.length === 1) {
      keep = matches[0];
      rest = allPaths.filter((p) => p !== keep);
      if (findPreviousAudio(root, slug) === null && rest.length > 0) {
        const demote = await newestByMtime(rest);
        const demoteExt = realExt.get(demote) ?? live.find((f) => f.path === demote)!.ext;
        const target = previousAudioPath(root, slug, demoteExt);
        if (!existsSync(target)) {
          await renameWithRetry(demote, target);
          report.madePrevious.push({ from: basename(demote), to: basename(target) });
          rest = rest.filter((p) => p !== demote);
        }
      }
      await quarantine(rest, `step 2: ${live.length} live audio files for ${slug}, one matches segments`);
    } else {
      keep = await newestByMtime(allPaths);
      rest = allPaths.filter((p) => p !== keep);
      console.warn(
        `[take] ${slug}: ${live.length} live audio files, ${matches.length} match segments durationSec ` +
          `${expected ?? 'none'}; keeping the newest (${basename(keep)})`,
      );
      await quarantine(rest, `step 2: ${live.length} live audio files for ${slug}, ${matches.length} matches`);
    }
    report.kept.push(basename(keep));
  }

  /* Step 3: a file whose bytes disagree with its extension. */
  const candidates: Array<{ path: string; ext: ChapterAudioExt; previous: boolean }> = [
    ...liveAudioFiles(root, slug).map((f) => ({ path: f.path, ext: f.ext, previous: false })),
    ...previousAudioFiles(root, slug).map((f) => ({ path: f.path, ext: f.ext, previous: true })),
  ];
  for (const c of candidates) {
    const sniffed = await sniffAudioFormat(c.path);
    if (!sniffed || sniffed === c.ext) continue;
    const target = c.previous ? previousAudioPath(root, slug, sniffed) : liveAudioPath(root, slug, sniffed);
    if (existsSync(target)) {
      await quarantine([c.path], `step 3: ${basename(c.path)} holds ${sniffed} bytes and ${basename(target)} exists`);
    } else {
      await renameWithRetry(c.path, target);
      report.renamed.push({ from: basename(c.path), to: basename(target) });
    }
  }
  return report;
}

/* ------------------------------------------------------------------ *
 * The per-slug take journal: the file layer (§5.A "Commit" step 3,
 * "Journal rules")
 *
 * `<slug>.take-journal.<jid>.json` in `audio/`. The per-slug journals are
 * `commit`, `replace` (the bundle overwrite: the commit's shape with both
 * local takes discarded), `restore` (Reject, restore-unrecorded and R3-5's
 * promotion), `accept` and `drop` (excluding a chapter). Any other `op` fails
 * the schema, as does a phase of another op.
 * ------------------------------------------------------------------ */

const TAKE_JOURNAL_OPS = ['commit', 'replace'] as const;

const TAKE_JOURNAL_PHASES = [
  'discard',
  'preserve',
  'discard-live',
  'install',
  'installed',
  'cleanup',
] as const;

/** A commit or `replace` journal's phases. */
export type TakeJournalPhase = (typeof TAKE_JOURNAL_PHASES)[number];

const RESTORE_JOURNAL_PHASES = ['discard-live', 'promote', 'stamp', 'cleanup'] as const;

export type RestoreTakeJournalPhase = (typeof RESTORE_JOURNAL_PHASES)[number];

const ACCEPT_JOURNAL_PHASES = ['discard-prev', 'installed', 'record', 'cleanup'] as const;

export type AcceptTakeJournalPhase = (typeof ACCEPT_JOURNAL_PHASES)[number];

const DROP_JOURNAL_PHASES = ['discard', 'installed', 'state', 'dropEntry', 'cleanup'] as const;

export type DropTakeJournalPhase = (typeof DROP_JOURNAL_PHASES)[number];

const TAKE_JOURNAL_ROLES = ['live', 'previous', 'staged'] as const;

/** Which of the three takes a journalled part belongs to. */
export type TakeJournalRole = (typeof TAKE_JOURNAL_ROLES)[number];

/** One part of a take. Audio carries its real extension. */
export type TakePartRef = { part: 'audio'; ext: ChapterAudioExt } | { part: TakeSidecarPart };

/** A part that was PRESENT when the journal was written, with its byte size
    from the same probe that listed it (E15). */
export type TakeJournalPart = TakePartRef & { size: number };

/** A part replay recorded as lost (R8-1, E15), with the file names it was
    looked for or quarantined under. */
export type TakeJournalLostPart = TakePartRef & {
  take: TakeJournalRole;
  basenames: string[];
  /** E15: two copies nothing told apart. Recorded before either is moved, so
      replay never renames a copy that is still there. */
  undecided?: true;
};

/** The undo steps of a rollback replay that have finished (rework 2, #5005):
 *  `uninstall` unwound install and step 6's leftover audio, `preserve` brought
 *  every live part back (renamed, already there, quarantined, or recorded
 *  lost), `discard` took the old previous take back under `.previous.*`. */
export type TakeJournalUndoStep = 'uninstall' | 'preserve' | 'discard';

const TAKE_JOURNAL_UNDO_STEPS = ['uninstall', 'preserve', 'discard'] as const;

/** A leftover journal this one superseded (E10): the discard names it still
    owed unlinking, and whether it still owed an entry drop or review record. */
export interface TakeJournalSuperseded {
  jid: JournalId;
  discards: string[];
  dropEntry: boolean;
}

export interface TakeJournal {
  op: (typeof TAKE_JOURNAL_OPS)[number];
  /** The id in the journal's file name. */
  jid: JournalId;
  phase: TakeJournalPhase;
  newTakeId: TakeId;
  liveTakeId: TakeId | null;
  prevTakeId: TakeId | null;
  keepPrevious: boolean;
  parts: Record<TakeJournalRole, TakeJournalPart[]>;
  chapter: { id: number; slug: string; uuid?: string };
  clearGenerationState: true;
  /** Finalize's review input (A3). Absent: leave the review state alone.
      `null`: drop the pending entry. */
  review?: { characterId: string; triggeredBy: string } | null;
  preserved: boolean;
  oldDuration: string;
  newDuration: string;
  /** The review entry's identity stamps (E6); `null` when nothing becomes previous. */
  entry: {
    takeId: TakeId;
    renderedAt: string;
    previousTakeId: TakeId | null;
    previousRenderedAt: string | null;
  } | null;
  /** Oldest first (R9-3). */
  supersedes: TakeJournalSuperseded[];
  lost: TakeJournalLostPart[];
  /** Rollback progress (rework 2, #5005): the undo steps a replay already
   *  finished, oldest first. Absent until a rollback finishes its first undo
   *  step; each is appended the moment that step returns. */
  undoDone?: TakeJournalUndoStep[];
}

/** Reject's and restore-unrecorded's journal, and R3-5's promotion's (§5.A
    "Reject"): the previous take becomes the live one. */
export interface RestoreTakeJournal {
  op: 'restore';
  /** The id in the journal's file name. */
  jid: JournalId;
  phase: RestoreTakeJournalPhase;
  /** R3-5: there is no live take to discard, so no `discard-live` phase, and the
      chapter's pending entry drop is owed. */
  promotion: boolean;
  chapter: { id: number; slug: string; uuid?: string };
  liveTakeId: TakeId | null;
  prevTakeId: TakeId | null;
  parts: Record<'live' | 'previous', TakeJournalPart[]>;
  /** The restored take's `synthesizedAt`. */
  previousRenderedAt: string | null;
  /** The decoded length of an unindexed previous take, so a replay stamps from
      it and never decodes again. */
  restoredDurationSec: number | null;
  /** The previous take had no parseable segments file when the journal was
      written (absent or unparseable): its stamp takes `duration` from
      `restoredDurationSec`, and clears it when that is `null`. */
  previousUnindexed?: true;
  lost: TakeJournalLostPart[];
  undoDone?: TakeJournalUndoStep[];
}

/** Accept's journal (§5.A "Accept"; E18): the previous take is discarded. */
export interface AcceptTakeJournal {
  op: 'accept';
  /** The id in the journal's file name. */
  jid: JournalId;
  phase: AcceptTakeJournalPhase;
  chapter: { id: number; slug: string; uuid?: string };
  liveTakeId: TakeId | null;
  prevTakeId: TakeId | null;
  parts: Record<'previous', TakeJournalPart[]>;
  /** The review entry being accepted, and the user's per-segment choice. */
  revisionId: string;
  selection: Record<string, 'A' | 'B'>;
  lost: TakeJournalLostPart[];
  undoDone?: TakeJournalUndoStep[];
}

/** The journal of excluding a chapter (§5.A "Exclude"; OD6, F16, E18): both
    takes are discarded, except an only copy, which is quarantined. `phase`
    names the next step owed: `discard` (moves owed), `installed` (every move
    landed: the commit point, R11-1), `state` (the one `state.json` write),
    `dropEntry` (the pending entry drop), `cleanup`. */
export interface DropTakeJournal {
  op: 'drop';
  /** The id in the journal's file name. */
  jid: JournalId;
  phase: DropTakeJournalPhase;
  chapter: { id: number; slug: string; uuid?: string };
  /** `<iso-date>-<jid>`, recorded when the journal is written (R11-2): the
      folder under `audio/.orphaned/` that replay uses, whatever the date then. */
  eventFolder: string;
  /** The slug had no live audio and a previous take: the previous parts go to
      the event folder, not to the discard set (F16). */
  onlyCopy: boolean;
  parts: Record<'live' | 'previous', TakeJournalPart[]>;
  lost: TakeJournalLostPart[];
  undoDone?: TakeJournalUndoStep[];
}

/** Every per-slug journal, discriminated on `op`. `TakeJournal` is the
    `commit` and `replace` member. */
export type AnyTakeJournal = TakeJournal | RestoreTakeJournal | AcceptTakeJournal | DropTakeJournal;

/* Whether `journal` has the commit's shape. Exhaustive: a new `op` does not
   compile until it is placed here. */
function isCommitShaped(journal: AnyTakeJournal): journal is TakeJournal {
  switch (journal.op) {
    case 'commit':
    case 'replace':
      return true;
    case 'restore':
    case 'accept':
    case 'drop':
      return false;
  }
}

type Check = (value: unknown) => boolean;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isString: Check = (v) => typeof v === 'string';
const isStringOrNull: Check = (v) => v === null || typeof v === 'string';
const isBoolean: Check = (v) => typeof v === 'boolean';
/* A file name inside `audio/`: replay renames and unlinks by it, so it can
   never name a path. */
const isFileName: Check = (v) =>
  typeof v === 'string' && v !== '' && v !== '.' && v !== '..' && !/[\\/]/.test(v);
const isOneOf =
  (allowed: readonly string[]): Check =>
  (v) =>
    typeof v === 'string' && allowed.includes(v);
const isListOf =
  (item: Check): Check =>
  (v) =>
    Array.isArray(v) && v.every(item);
/* Every named member passes its check; unnamed members are ignored. */
const hasShape =
  (shape: Record<string, Check>): Check =>
  (v) =>
    isObject(v) && Object.entries(shape).every(([key, check]) => check(v[key]));

const isPartRef: Check = (v) => {
  if (!isObject(v)) return false;
  if (v.part === 'audio') return isOneOf(CHAPTER_AUDIO_EXTS)(v.ext);
  return isOneOf(Object.keys(TAKE_SIDECAR_SUFFIXES))(v.part);
};
const isJournalPart: Check = (v) =>
  isPartRef(v) && hasShape({ size: (n) => Number.isInteger(n) && (n as number) >= 0 })(v);
const isLostPart: Check = (v) =>
  isPartRef(v) &&
  hasShape({
    take: isOneOf(TAKE_JOURNAL_ROLES),
    basenames: isListOf(isFileName),
    undecided: (u) => u === undefined || u === true,
  })(v);

const isJournalChapter: Check = hasShape({
  id: Number.isInteger,
  slug: isFileName,
  uuid: (v) => v === undefined || typeof v === 'string',
});
const isUndoDone: Check = (v) => v === undefined || isListOf(isOneOf(TAKE_JOURNAL_UNDO_STEPS))(v);
const isDurationOrNull: Check = (v) => v === null || (Number.isFinite(v) && (v as number) >= 0);
const isSelection: Check = (v) => isObject(v) && Object.values(v).every(isOneOf(['A', 'B']));

const COMMIT_JOURNAL_SCHEMA: Record<keyof TakeJournal, Check> = {
  op: isOneOf(TAKE_JOURNAL_OPS),
  jid: isTakeId,
  phase: isOneOf(TAKE_JOURNAL_PHASES),
  newTakeId: isTakeId,
  liveTakeId: isStringOrNull,
  prevTakeId: isStringOrNull,
  keepPrevious: isBoolean,
  parts: hasShape({
    live: isListOf(isJournalPart),
    previous: isListOf(isJournalPart),
    staged: isListOf(isJournalPart),
  }),
  chapter: isJournalChapter,
  clearGenerationState: (v) => v === true,
  review: (v) =>
    v === undefined || v === null || hasShape({ characterId: isString, triggeredBy: isString })(v),
  preserved: isBoolean,
  oldDuration: isString,
  newDuration: isString,
  entry: (v) =>
    v === null ||
    hasShape({
      takeId: isString,
      renderedAt: isString,
      previousTakeId: isStringOrNull,
      previousRenderedAt: isStringOrNull,
    })(v),
  supersedes: isListOf(
    hasShape({ jid: isTakeId, discards: isListOf(isFileName), dropEntry: isBoolean }),
  ),
  lost: isListOf(isLostPart),
  undoDone: isUndoDone,
};

const RESTORE_JOURNAL_SCHEMA: Record<keyof RestoreTakeJournal, Check> = {
  op: isOneOf(['restore']),
  jid: isTakeId,
  phase: isOneOf(RESTORE_JOURNAL_PHASES),
  promotion: isBoolean,
  chapter: isJournalChapter,
  liveTakeId: isStringOrNull,
  prevTakeId: isStringOrNull,
  parts: hasShape({ live: isListOf(isJournalPart), previous: isListOf(isJournalPart) }),
  previousRenderedAt: isStringOrNull,
  restoredDurationSec: isDurationOrNull,
  previousUnindexed: (v) => v === undefined || v === true,
  lost: isListOf(isLostPart),
  undoDone: isUndoDone,
};

const ACCEPT_JOURNAL_SCHEMA: Record<keyof AcceptTakeJournal, Check> = {
  op: isOneOf(['accept']),
  jid: isTakeId,
  phase: isOneOf(ACCEPT_JOURNAL_PHASES),
  chapter: isJournalChapter,
  liveTakeId: isStringOrNull,
  prevTakeId: isStringOrNull,
  parts: hasShape({ previous: isListOf(isJournalPart) }),
  revisionId: isString,
  selection: isSelection,
  lost: isListOf(isLostPart),
  undoDone: isUndoDone,
};

/* `<iso-date>-<jid>` (R11-2): the date half here; that the id is the journal's
   own is checked across members in `takeJournalSchemaError`. */
const isDropEventFolder: Check = (v) => isFileName(v) && /^\d{4}-\d{2}-\d{2}-/.test(v as string);

const DROP_JOURNAL_SCHEMA: Record<keyof DropTakeJournal, Check> = {
  op: isOneOf(['drop']),
  jid: isTakeId,
  phase: isOneOf(DROP_JOURNAL_PHASES),
  chapter: isJournalChapter,
  eventFolder: isDropEventFolder,
  onlyCopy: isBoolean,
  parts: hasShape({ live: isListOf(isJournalPart), previous: isListOf(isJournalPart) }),
  lost: isListOf(isLostPart),
  undoDone: isUndoDone,
};

const TAKE_JOURNAL_SCHEMAS: Record<AnyTakeJournal['op'], Record<string, Check>> = {
  commit: COMMIT_JOURNAL_SCHEMA,
  replace: COMMIT_JOURNAL_SCHEMA,
  restore: RESTORE_JOURNAL_SCHEMA,
  accept: ACCEPT_JOURNAL_SCHEMA,
  drop: DROP_JOURNAL_SCHEMA,
};

/* Why `value` is not a take journal, or `null` when it is one. */
function takeJournalSchemaError(value: unknown): string | null {
  if (!isObject(value)) return 'not a JSON object';
  const { op } = value;
  if (typeof op !== 'string' || !Object.hasOwn(TAKE_JOURNAL_SCHEMAS, op)) return 'invalid or missing "op"';
  const schema = TAKE_JOURNAL_SCHEMAS[op as AnyTakeJournal['op']];
  const bad = Object.entries(schema).find(([key, check]) => !check(value[key]));
  if (bad) return `invalid or missing "${bad[0]}"`;
  if (op === 'drop' && (value.eventFolder as string).slice('YYYY-MM-DD-'.length) !== value.jid) {
    return 'invalid or missing "eventFolder"';
  }
  return null;
}

/** Atomically write (or rewrite, at each phase) `slug`'s journal
    `journal.jid`, under the caller's book-op. A journal that would read back as
    unparseable, or that names another slug's chapter, is refused with nothing
    written. Returns the journal's path. */
export async function writeTakeJournal(
  handle: AnyBookHandle,
  slug: string,
  journal: AnyTakeJournal,
): Promise<string> {
  assertHeld(handle, 'writeTakeJournal');
  const invalid =
    takeJournalSchemaError(journal) ??
    (journal.chapter.slug === slug ? null : '"chapter.slug" is not the journal\'s slug');
  if (invalid) throw new Error(`[take] refusing to write a take journal for ${slug}: ${invalid}`);
  const path = takeJournalPath(audioDir(handle.bookDir), slug, journal.jid);
  await writeJsonAtomic(path, journal);
  return path;
}

export type TakeJournalRead =
  | { kind: 'ok'; journal: AnyTakeJournal }
  | { kind: 'unparseable'; reason: string };

/** Read one journal, keeping "unreadable" apart from "unparseable" (R6-3,
    R7-4). `unparseable` (the sweep quarantines it) means the bytes do not
    parse, or they parse and fail the schema, a name that disagrees with the
    content included. EVERY error from the read itself (EBUSY, EPERM, ENOENT,
    any other) propagates: it is a record-step failure, and such a journal is
    never quarantined. */
export async function readTakeJournal(path: string): Promise<TakeJournalRead> {
  /* The read sits OUTSIDE the try: only a parse failure is `unparseable`. */
  const raw = await readFile(path, 'utf8');
  let value: unknown;
  try {
    value = JSON.parse(raw.startsWith('﻿') ? raw.slice(1) : raw);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    return { kind: 'unparseable', reason: err.message };
  }
  const invalid = takeJournalSchemaError(value);
  if (invalid) return { kind: 'unparseable', reason: invalid };
  const journal = value as AnyTakeJournal;
  const named = parseTakeJournalName(basename(path));
  if (named && (named.jid !== journal.jid || named.slug !== journal.chapter.slug)) {
    return { kind: 'unparseable', reason: 'the file name disagrees with "jid" or "chapter.slug"' };
  }
  return { kind: 'ok', journal };
}

/** A per-slug journal as the directory listing names it. */
export interface TakeJournalRef {
  slug: string;
  jid: JournalId;
  path: string;
}

/** One `readdir` of a book's `audio/`: a span takes it once and shares it
    across its replay calls (R7-8). It is a snapshot of NAMES; no journal has
    been read. Every list holds file names inside `audioRoot`, sorted. */
export interface TakeJournalListing {
  audioRoot: string;
  /** Per-slug journals, grouped by the slug their names carry. */
  journals: ReadonlyMap<string, readonly TakeJournalRef[]>;
  /** Any other `.take-journal.` name: a book journal, or a name nothing parses. */
  otherJournals: readonly string[];
  /** `.next-*` staged parts. */
  next: readonly string[];
  /** `.discard-*` parts. */
  discard: readonly string[];
  /** `*.tmp-*` leftovers, a journal's own included. */
  tmp: readonly string[];
  /** `*.stale` names (a stale live file an earlier release could not remove; no current writer). */
  stale: readonly string[];
  /** `<slug>.relabel-<jid>-<k>.*` temp names. */
  relabelTemp: readonly string[];
}

/* A relabel temp name: its slug, then its book journal's id. */
const RELABEL_TEMP_NAME_RE = /^(.+)\.relabel-([a-z2-7]{16})-\d+\./;

/** List `audio/` under the caller's book-op. An absent `audio/` is an empty
    listing; any other `readdir` error propagates. */
export async function listTakeJournals(handle: AnyBookHandle): Promise<TakeJournalListing> {
  assertHeld(handle, 'listTakeJournals');
  const audioRoot = audioDir(handle.bookDir);
  let names: string[];
  try {
    names = await readdir(audioRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    names = [];
  }
  const journals = new Map<string, TakeJournalRef[]>();
  const otherJournals: string[] = [];
  const next: string[] = [];
  const discard: string[] = [];
  const tmp: string[] = [];
  const stale: string[] = [];
  const relabelTemp: string[] = [];
  for (const name of names.sort()) {
    const journal = parseTakeJournalName(name);
    /* `.tmp-` first: the leftover of a staged or discarded file's write is a
       temp file, whatever else its name holds. */
    if (name.includes('.tmp-')) tmp.push(name);
    else if (journal) {
      const ofSlug = journals.get(journal.slug) ?? [];
      ofSlug.push({ ...journal, path: join(audioRoot, name) });
      journals.set(journal.slug, ofSlug);
    } else if (name.includes('.take-journal.')) otherJournals.push(name);
    else if (name.endsWith('.stale')) stale.push(name);
    else if (name.includes('.next-')) next.push(name);
    else if (name.includes('.discard-')) discard.push(name);
    else if (RELABEL_TEMP_NAME_RE.test(name)) relabelTemp.push(name);
  }
  return { audioRoot, journals, otherJournals, next, discard, tmp, stale, relabelTemp };
}

/** The `book` lock key for a handle's book (R8-4): the `bookId`, or, for an
    unaddressed handle and for its whole life, the canonical directory key (the
    book may gain an id while the handle is held). */
export function bookLockKeyFor(handle: AnyBookHandle): string {
  return 'kind' in handle ? canonicalDirKey(handle.bookDir) : handle.bookId;
}

/** Remove a journal, ALWAYS under `book` (R7-1): the scan heal reads a slug's
    segments and then checks for its journal under that lock, so a journal can
    never vanish between the two. A missing file is success. */
export async function unlinkTakeJournal(handle: AnyBookHandle, path: string): Promise<void> {
  assertHeld(handle, 'unlinkTakeJournal');
  await withBookLock(bookLockKeyFor(handle), () => unlinkWithRetry(path));
}

/* ------------------------------------------------------------------ *
 * Prepare: staging a new take (§5.A "Prepare"; N14, N15)
 *
 * NO LOCK is held, and the caller may have outlived the job's lease, so
 * nothing here takes or asserts a `BookHandle`. Nothing live is touched. NO
 * DIRECTORY IS EVER CREATED: every part is opened `wx` in the existing
 * `audio/`, so a book that moved answers ENOENT and is never recreated.
 * ------------------------------------------------------------------ */

const staging = new Set<TakeId>();

/** The take ids this process has staged and not yet released: the sweep keeps
    their `.next-*` parts. Process-local (A10). */
export const liveStaging: ReadonlySet<TakeId> = staging;

/** Called by the commit, or by the job's exit: `takeId`'s staged parts are no
    longer this process's to keep. */
export function releaseStaging(takeId: TakeId): void {
  staging.delete(takeId);
}

/** A segments file as the writer hands it over: any `takeId` in it is replaced. */
export type PreparedSegments = TakeSegmentsView & { durationSec: number; synthesizedAt: string };

/** QA repair's change to an existing verdict row (OD4). Not a file: it stays in
    memory and the commit applies it. */
export type VerdictPatch = Pick<
  VerdictRow,
  'sentenceIds' | 'cosine' | 'verdict' | 'severity' | 'fixable'
>;

/** A new take's payloads, already encoded and measured. An absent optional part
    is not staged. */
export interface PrepareTakeInput {
  slug: string;
  ext: ChapterAudioExt;
  audio: Uint8Array;
  segments: PreparedSegments;
  peaks?: object;
  lufs?: object;
  /** Fresh rows only. */
  embeddings?: { version: string; rows: readonly EmbeddingRow[] };
  /** Fresh verdicts only. */
  verdicts?: readonly VerdictRow[];
  verdictPatches?: readonly VerdictPatch[];
  /** Indices into `segments.segments` this write actually re-synthesised. A
      PARTIAL write passes them (a remix passes none), and the commit carries
      the other segments' embeddings and verdict rows forward from the live take
      (OD4). A full render passes `'all'` or leaves it out. */
  resynthesizedIndices?: Iterable<number> | 'all';
}

export interface StagedTakePart {
  suffix: StagedSuffix;
  path: string;
  size: number;
}

export interface StagedTake {
  slug: string;
  takeId: TakeId;
  ext: ChapterAudioExt;
  parts: StagedTakePart[];
  verdictPatches?: readonly VerdictPatch[];
  resynthesizedIndices?: readonly number[] | 'all';
  durationSec: number;
  segments: PreparedSegments & { takeId: TakeId };
  synthesizedAt: string;
}

const jsonBytes = (value: unknown): Buffer => Buffer.from(JSON.stringify(value, null, 2), 'utf8');

/* The embeddings file's stored form (`embeddings-io.ts`: each vector is the
   base64 of its Float32 buffer). `writeEmbeddings` cannot stage it: it creates
   directories and renames over whatever holds the name. */
function storedEmbeddingRows(rows: readonly EmbeddingRow[]) {
  return rows.map((r) => ({
    characterId: r.characterId,
    sentenceIds: r.sentenceIds,
    vec: Buffer.from(r.vec.buffer, r.vec.byteOffset, r.vec.byteLength).toString('base64'),
  }));
}

/* Unlink every path, trying each even after a failure; returns the failures. */
async function unlinkEach(paths: readonly string[]): Promise<Error[]> {
  const failures: Error[] = [];
  for (const path of paths) {
    try {
      await unlinkWithRetry(path);
    } catch (err) {
      failures.push(err as Error);
    }
  }
  return failures;
}

/** Stage every part of a new take under `<slug>.next-<takeId>.<suffix>` and
    describe it for the commit. The signal is checked before each part. On any
    failure (an abort, a name already taken, `audio/` gone) the parts this call
    created are removed, the id is released and the error is thrown. */
export async function prepareTake(
  handle: AnyBookHandle | { bookDir: string },
  input: PrepareTakeInput,
  signal: AbortSignal,
): Promise<StagedTake> {
  const root = audioDir(handle.bookDir);
  const { slug, ext, verdictPatches } = input;
  /* Materialised once: a caller's iterable may only be walkable once, and a
     retried commit reads it again. */
  const given = input.resynthesizedIndices;
  const resynthesizedIndices = typeof given === 'object' ? [...given] : given;
  const takeId = mintTakeId();
  const segments = { ...input.segments, takeId };

  const payloads: Array<[StagedSuffix, Uint8Array]> = [
    [ext, input.audio],
    [TAKE_SIDECAR_SUFFIXES.segments, jsonBytes(segments)],
  ];
  if (input.peaks) payloads.push([TAKE_SIDECAR_SUFFIXES.peaks, jsonBytes(input.peaks)]);
  if (input.lufs) payloads.push([TAKE_SIDECAR_SUFFIXES.lufs, jsonBytes(input.lufs)]);
  if (input.embeddings) {
    const { version, rows } = input.embeddings;
    const stored = { version, rows: storedEmbeddingRows(rows), takeId };
    payloads.push([TAKE_SIDECAR_SUFFIXES.embeddings, jsonBytes(stored)]);
  }
  if (input.verdicts) payloads.push([TAKE_SIDECAR_SUFFIXES.verdicts, jsonBytes(input.verdicts)]);

  const parts: StagedTakePart[] = [];
  /* Only names this call's own `wx` open created: a file that was already
     there is not ours to remove. */
  const created: string[] = [];
  staging.add(takeId);
  try {
    for (const [suffix, data] of payloads) {
      if (signal.aborted) throw new DOMException('prepareTake aborted', 'AbortError');
      const path = stagedPartPath(root, slug, takeId, suffix);
      const fh = await open(path, 'wx');
      created.push(path);
      try {
        await fh.writeFile(data);
        await fh.sync();
      } finally {
        await fh.close();
      }
      parts.push({ suffix, path, size: data.byteLength });
    }
  } catch (err) {
    for (const failure of await unlinkEach(created)) {
      console.warn(`[take] staged part removal failed for ${slug}: ${failure.message}`);
    }
    releaseStaging(takeId);
    throw err;
  }

  return {
    slug,
    takeId,
    ext,
    parts,
    ...(verdictPatches ? { verdictPatches } : {}),
    ...(resynthesizedIndices === undefined ? {} : { resynthesizedIndices }),
    durationSec: segments.durationSec,
    segments,
    synthesizedAt: segments.synthesizedAt,
  };
}

/** Unlink every staged part (a missing one is fine), for every exit that does
    not commit. Every part is tried; the first failure is then thrown. The id
    stays in `liveStaging` until `releaseStaging`. */
export async function discardStaged(staged: StagedTake): Promise<void> {
  const [failure] = await unlinkEach(staged.parts.map((p) => p.path));
  if (failure) throw failure;
}

/* ------------------------------------------------------------------ *
 * reconcileSlug (journal replay, then §6.1 steps 1-5, lazy migration)
 * ------------------------------------------------------------------ */

/** The identity of a live segments file: its `[synthesizedAt, durationSec]`.
    Absent segments have an identity of their own (`'absent'`), so a caller that
    bound to "no segments" at the gate refuses segments that appear after it
    rather than treating the absence as nothing to check. */
function segmentsIdentity(segments: { synthesizedAt?: unknown; durationSec?: unknown } | null): string {
  if (!segments) return 'absent';
  return JSON.stringify([segments.synthesizedAt ?? null, segments.durationSec ?? null]);
}

/** `state.json` records an `audioRenderedAt` that is not the live segments'
    `synthesizedAt`. Step 4's mirror writes `audioTakeId` only, so it never
    erases this mismatch. */
function isLegacyRejectShape(recorded: unknown, segments: TakeSegmentsView): boolean {
  return typeof recorded === 'string' && recorded.length > 0 && recorded !== segments.synthesizedAt;
}

/** H6 (spec W1): the legacy-reject shape also arises when a re-render's
    preserve and install renames both failed, leaving the NEW segments beside
    the OLD live audio with `state.json` still describing that audio. So before
    step 4 mints an id or step 5 stamps, a chapter in that shape has its live
    audio FULL-DECODED and compared with the segments' `durationSec` (the
    multi-live rule's tolerance). `null` means the caller touches nothing: the
    segments do not describe this audio (a mismatch, or no way to tell), or
    `state.json` could not be read (a read that fails is no verdict). Otherwise
    the answer carries the identity of the segments it read and whether they
    were a legacy-reject shape verified by a decode (`legacy`; any other chapter
    answers without a decode). The locked callers act only on segments that
    still carry that identity, and stamp the legacy shape only if `legacy`
    (the read here is lock-free). The decode
    runs under the caller's book-op only, never inside `book` (R8-3). */
async function segmentsDescribeLiveAudio(
  handle: AnyBookHandle,
  root: string,
  slug: string,
): Promise<{ identity: string; legacy: boolean } | null> {
  const segments = await readJsonTolerant<TakeSegmentsView>(livePartPath(root, slug, 'segments'));
  if (!segments) return { identity: segmentsIdentity(null), legacy: false };
  let recorded: unknown;
  try {
    const state = await readBookStateOrThrow(handle.bookDir);
    recorded = (state?.chapters.find((c) => c.slug === slug) as Record<string, unknown> | undefined)?.audioRenderedAt;
  } catch (err) {
    console.warn(`[take] ${slug}: state.json unreadable while checking the live audio; left as is:`, err);
    return null;
  }
  if (!isLegacyRejectShape(recorded, segments)) return { identity: segmentsIdentity(segments), legacy: false };
  const expected = segments.durationSec;
  let decoded: number | null = null;
  if (typeof expected === 'number' && Number.isFinite(expected)) {
    const audio = liveAudioFiles(root, slug)[0];
    decoded = audio ? await decodeDurationSec(audio.path) : null;
    if (decoded !== null && Math.abs(decoded - expected) <= DURATION_MATCH_TOLERANCE_SEC) {
      return { identity: segmentsIdentity(segments), legacy: true };
    }
  }
  console.warn(
    `[take] ${slug}: live segments (durationSec ${String(expected)}) do not describe the live audio ` +
      `(decoded ${decoded === null ? 'unreadable' : decoded.toFixed(2)} s); state.json and take ids left as they are`,
  );
  return null;
}

/** Bring one chapter slug's take up to the current model, under the caller's
    book-op (the handle is asserted first): `replaySlugJournals` first, then
    `sweepSlug`, `migrateSlugFiles` (steps 1-3), `ensureTakeIdentity` (step 4),
    then the `state.json` re-stamp (step 5) or, with no live audio, step 6
    (`settleNoLiveTake`: R3-5's promotion). `promote: false` skips step 6 and
    leaves that shape as it is; `dropAllTakes` passes it, every other entry point
    takes the default. The sweep runs before the migration,
    so an orphan previous segments file is gone before a live file can be made
    previous beside it.

    The replay reads `listing` (the span's shared one), or one this call lists
    itself, and lists again after each roll-back until the slug settles; the sweep
    reads the last of them. An error the replay parked is thrown, and nothing below
    runs: the journal's entry point fails loud. `migrate: false` replays and
    stops there, for a slug whose take is about to be replaced whole (R8-5).

    The re-stamp is decided from a read INSIDE the `updateStateAtDir` lock. A
    LEGACY REJECT (`state.json`'s `audioRenderedAt` differs from the live
    segments' `synthesizedAt`: a reject restored a take the state never
    learned of) is a full `stampedState(.., takeChanged: true)`, so a pending
    entry that named the rejected take stops matching. Any other chapter gets a
    FILL-ONLY pass (`healTakeFields`): absent members are filled, existing
    values are never rewritten, so a healthy chapter is a no-op.

    SEGMENTS DO NOT MAKE A TAKE LIVE (§4.2): with no live audio file the
    re-stamp is skipped, so `state.json` keeps describing the take that is on
    disk (finalize can die between writing its segments and its audio rename).
    A caller about to REPLACE the live take (Reject, restore-unrecorded) passes
    `restamp: false`: `restoreTake` stamps the restored take, and a stamp from
    the take that request discards is wasted work. Step 6 is
    not a re-stamp: its promotion stamps the take it restores either way.

    A failed step-5 `state.json` write is logged and swallowed (spec State-write
    table); every other error propagates: the route entry points curate them,
    the fsck logs them.

    Answers `{ promoted, restored }`. `promoted`: step 6's promotion restored the
    previous take. `restored`: that, or the replay rolled a restore journal
    forward (a Reject whose stamp parked, retried). An entry point that was about
    to restore the previous take itself (Reject, restore-unrecorded) then has
    nothing left to restore, and reports the restore that happened. */
export async function reconcileSlug(
  handle: AnyBookHandle,
  slug: string,
  opts: { restamp?: boolean; migrate?: boolean; promote?: boolean; listing?: TakeJournalListing } = {},
): Promise<{ promoted: boolean; restored: boolean }> {
  assertHeld(handle, 'reconcileSlug');
  let listing = opts.listing ?? (await listTakeJournals(handle));
  let replayed = await replaySlugJournals(handle, slug, listing);
  /* A rolled-back journal leaves the ones it named in charge (R10-3): decide
     them too, each from a fresh listing, so no caller goes on past a pending one. */
  while (replayed.result === 'rolled-back') {
    listing = await listTakeJournals(handle);
    replayed = await replaySlugJournals(handle, slug, listing);
  }
  if (replayed.result === 'parked') throw replayed.error;
  const replayedRestore = replayed.result === 'rolled-forward' && replayed.restored === true;
  if (opts.migrate === false) return { promoted: false, restored: replayedRestore };
  await sweepSlug(handle, slug, listing);
  const promoted = await migrateAndRestamp(
    handle,
    slug,
    opts.restamp !== false,
    ensureTakeIdentity,
    opts.promote !== false,
  );
  return { promoted, restored: promoted || replayedRestore };
}

/* §6.1 step 6, R3-5's promotion (§4.2), for a slug with no live audio and a
   previous take: the orphan live sidecars are quarantined, never renamed onto,
   and then the previous take, the only copy, is promoted by a journalled
   `restoreTake`. An excluded chapter's previous take is quarantined instead
   (OD6). A slug a journal names is left untouched. A slug `state.json` does not
   list keeps its previous take: nothing says whether it is excluded. With no
   previous take the orphan live sidecars are still quarantined (§4.2: the
   chapter reads unrendered), and nothing else moves. `true` when the previous
   take was promoted. */
async function settleNoLiveTake(handle: AnyBookHandle, slug: string): Promise<boolean> {
  const root = audioDir(handle.bookDir);
  /* A book with no audio folder has no takes, and no journal, to settle. */
  if (!existsSync(root)) return false;
  /* On disk: commit step 0 gets here past a journal it is about to supersede. */
  if ((await readdir(root)).some((name) => namesSlugJournal(name, slug))) return false;
  const pathsOf = async (role: 'live' | 'previous') =>
    (await probeSlugParts(root, slug, role)).map((ref) => slugPartPath(root, slug, role, ref));
  if (findPreviousAudio(root, slug) === null) {
    const stray = await pathsOf('live');
    if (stray.length > 0) {
      await quarantineToOrphaned(handle, stray, `step 6: ${slug} has live sidecars and no live audio`);
    }
    return false;
  }
  /* Read before anything moves: an unreadable state moves nothing. */
  const state = await readBookStateOrThrow(handle.bookDir);
  const chapter = state?.chapters.find((c) => c.slug === slug);
  const orphans = await pathsOf('live');
  if (orphans.length > 0) {
    await quarantineToOrphaned(handle, orphans, `step 6: ${slug} has live sidecars and no live audio`);
  }
  if (!chapter) return false;
  if (chapter.excluded) {
    await quarantineToOrphaned(handle, await pathsOf('previous'), `step 6: ${slug} is excluded`);
    return false;
  }
  return (await restoreTake(handle, slug, { promotion: true })) === 'restored';
}

/* `reconcileSlug` after its replay: §6.1 steps 1-6. `identity` is step 4,
   which commit step 0 runs without letting it fail the commit. `true` when
   step 6 promoted the previous take. */
async function migrateAndRestamp(
  handle: AnyBookHandle,
  slug: string,
  restamp: boolean,
  identity: typeof ensureTakeIdentity,
  promote = true,
): Promise<boolean> {
  await migrateSlugFiles(handle, slug);
  const root = audioDir(handle.bookDir);
  let verified: { identity: string; legacy: boolean } | null = null;
  if (restamp && chapterAudioExists(root, slug)) {
    verified = await segmentsDescribeLiveAudio(handle, root, slug);
    if (!verified) return false;
  }
  await identity(handle, slug, {
    mirrorState: restamp,
    ...(verified ? { onlyIfIdentity: verified.identity } : {}),
  });
  if (!chapterAudioExists(root, slug)) return promote ? settleNoLiveTake(handle, slug) : false;
  if (!restamp) return false;
  try {
    await updateHandleState(handle, async (state) => {
      const idx = state.chapters.findIndex((c) => c.slug === slug);
      if (idx < 0) return null;
      const segments = await readJsonTolerant<TakeSegmentsView>(livePartPath(root, slug, 'segments'));
      if (!segments) return null;
      /* Segments written after the gate's read were never checked against the audio. */
      if (verified && segmentsIdentity(segments) !== verified.identity) return null;
      const before = state.chapters[idx] as Record<string, unknown>;
      const recorded = before.audioRenderedAt;
      /* A LEGACY REJECT: `state.json` records an `audioRenderedAt` that is not the
         live segments' `synthesizedAt`. Step 4's mirror writes `audioTakeId` only,
         so it never erases this mismatch. */
      if (isLegacyRejectShape(recorded, segments)) {
        /* Stamp only a shape the gate verified by decode (a legacy shape that
           appeared after the gate's read was not). */
        return verified?.legacy ? stampedState(state, slug, segments, true) : null;
      }
      const healed = healTakeFields(
        before as { slug?: string } & TakeFields,
        deriveTakeFields(segments),
        new Set<string>(),
      ) as Record<string, unknown>;
      if (TAKE_STATE_FIELDS.every((f) => sameValue(before[f], healed[f]))) return null;
      const chapters = state.chapters.slice();
      chapters[idx] = healed as unknown as (typeof chapters)[number];
      return { ...state, chapters };
    });
  } catch (err) {
    /* Swallow and log (spec State-write table): the re-stamp is a repair, not part of
       what the caller asked for, and the next reconcile repeats it. A migration
       failure above still throws. */
    console.warn(`[take] state.json re-stamp failed for ${slug}:`, err);
  }
  return false;
}

/* ------------------------------------------------------------------ *
 * The A/B review record (a take mutation; finalize and the commit share it)
 * ------------------------------------------------------------------ */

/** Plan 286 (OD29) — what a write did with A/B review state. */
export type ReviewOutcome = 'recorded' | 'none' | 'failed';

/** The A/B review intent: absent leaves the review state alone, `null` drops
    the chapter's pending entry, an object records one when a take became
    previous. */
export type TakeReviewRequest = { characterId: string; triggeredBy: string } | null | undefined;

/** Plan 285 — best-effort with respect to the render that has already
    landed, and a DELIBERATE swallow of LockAcquisitionTimeoutError
    (CLAUDE.md's swallow list): an error is logged in full and surfaces
    ONLY as `'failed'` — no store text (whose lock key embeds the absolute
    workspace path) may reach an SSE body. Plan 286 (OD29) — three outcomes,
    so a client can tell a recorded entry from "nothing to review". */
export async function applyReview(input: {
  bookDir: string;
  chapter: { id: number; slug: string; uuid?: string };
  review: TakeReviewRequest;
  /** `null`: nothing became previous, so there is nothing to review.
      `renderedAt` is what state.json's `audioRenderedAt` carries for the new
      take; the take ids and the previous take's time are the commit journal's
      (E6). */
  entry: {
    id: string;
    oldDuration: string;
    newDuration: string;
    renderedAt: string;
    takeId?: string;
    previousTakeId?: string | null;
    previousRenderedAt?: string | null;
  } | null;
  /** The store's chapter list, read inside the swallow. */
  chapters: () => readonly ChapterRef[] | Promise<readonly ChapterRef[]>;
}): Promise<ReviewOutcome | undefined> {
  const { bookDir, chapter, review, entry } = input;
  if (review === undefined) return undefined;
  try {
    const chapters = await input.chapters();
    if (review !== null && entry) {
      await recordPending(bookDir, chapters, {
        id: entry.id,
        chapterId: chapter.id,
        characterId: review.characterId,
        triggeredBy: review.triggeredBy,
        triggeredAgo: 'just now',
        oldDuration: entry.oldDuration,
        newDuration: entry.newDuration,
        confidence: 1,
        playable: true,
        hasPreviousAudio: true,
        segments: [],
        origin: 'server',
        /* Identity stamps (#3400): a restructure whose best-effort drop failed must not let this
           entry act on whichever chapter later inherits the id. */
        ...(chapter.uuid ? { chapterUuid: chapter.uuid } : {}),
        renderedAt: entry.renderedAt,
        takeId: entry.takeId,
        previousTakeId: entry.previousTakeId,
        previousRenderedAt: entry.previousRenderedAt,
      });
      return 'recorded';
    }
    await dropPendingForChapter(bookDir, chapters, chapter.id);
    return 'none';
  } catch (err) {
    console.error(
      `[take] could not record A/B review state for ${chapter.slug}; the new take is live without its review entry`,
      err,
    );
    return 'failed';
  }
}

/* ------------------------------------------------------------------ *
 * The OD4 carry-forward (§5.A OD4, Commit step 4)
 *
 * A partial write re-synthesises some segments. The others' embedding and
 * verdict rows are copied from the live take; a re-synthesised segment's live
 * rows describe audio that no longer exists, so they are dropped and replaced
 * where the job has something for them.
 * ------------------------------------------------------------------ */

interface SegmentRef {
  characterId: string;
  sentenceIds: number[];
}

const sentenceKey = (sentenceIds: readonly number[]): string => sentenceIds.join(',');

/* The embedding row's key: the shape of `aggregate.ts`'s `segKey`, which this
   module does not import (scoring is due to call into this module, #4321, and
   the edge back would then be a cycle). */
const embeddingKey = (r: SegmentRef): string => `${r.characterId}:${sentenceKey(r.sentenceIds)}`;

/** The embeddings half of the carry-forward: `liveRows` without the
    re-synthesised segments' rows, plus `freshRows` attached to them.
    `changed` is false when the result is `liveRows` itself.

    #3362 pass-6 (🟠G): without the drop, the next scoreBook run joins the OLD
    take's vector to the segment's new stamp, scoring a take it was never
    measured against. Pass-7 (🟠H): dropping without putting the fresh vectors
    back made a whole-character re-record read as embed-failed. */
export function carryForwardEmbeddingRows(
  liveRows: readonly EmbeddingRow[],
  segments: readonly SegmentRef[],
  resynthesized: ReadonlySet<number>,
  freshRows: readonly EmbeddingRow[],
): { rows: EmbeddingRow[]; changed: boolean } {
  const droppedKeys = new Set([...resynthesized].map((i) => embeddingKey(segments[i])));
  const kept = liveRows.filter((r) => !droppedKeys.has(embeddingKey(r)));
  /* #3362 pass-9 🟠I — the fresh rows come from the CURRENT analysis cache,
     so after a cast merge their characterId is the merge target while the
     segment (and the dropped row) still carry the render-time raw id. Attach
     each fresh row to the resynthesized segment it replaces by sentenceIds
     (one sentence per segment, unique in a chapter) and write it under that
     segment's OWN raw id, so the row key equals the key the drop removed.
     A row matching no resynthesized segment is ignored; a second row for a
     segment already filled is ignored too (first wins — no duplicate). */
  const segBySentenceIds = new Map<string, SegmentRef>();
  for (const i of resynthesized) segBySentenceIds.set(sentenceKey(segments[i].sentenceIds), segments[i]);
  const seen = new Set<string>();
  const added: EmbeddingRow[] = [];
  for (const r of freshRows) {
    const key = sentenceKey(r.sentenceIds);
    const seg = segBySentenceIds.get(key);
    if (!seg || seen.has(key)) continue;
    seen.add(key);
    added.push({ ...r, characterId: seg.characterId });
  }
  return { rows: [...kept, ...added], changed: kept.length !== liveRows.length || added.length > 0 };
}

/* The verdict half. A verdict row's `characterId` is the id scoring resolved,
   not necessarily the segment's raw one, so rows are matched by sentence ids.
   A patch (QA repair's Edit 6b) keeps the live row it names, patched; every
   other re-synthesised segment's row is dropped. `stagedRows` (fresh verdicts,
   or this function's own earlier output on a retried commit) add only
   re-synthesised segments the result does not already cover, so a second run
   over its own output changes nothing. */
function carryForwardVerdictRows(
  liveRows: readonly VerdictRow[],
  stagedRows: readonly VerdictRow[],
  segments: readonly SegmentRef[],
  resynthesized: ReadonlySet<number>,
  patches: readonly VerdictPatch[],
): VerdictRow[] {
  const resynthKeys = new Set([...resynthesized].map((i) => sentenceKey(segments[i].sentenceIds)));
  const patched = new Map<number, VerdictPatch>();
  for (const patch of patches) {
    if (patch.sentenceIds.length === 0) continue;
    const idx = liveRows.findIndex(
      (r) => r.sentenceIds.length > 0 && patch.sentenceIds.every((id) => r.sentenceIds.includes(id)),
    );
    if (idx >= 0) patched.set(idx, patch);
  }
  const rows = liveRows.flatMap((row, i) => {
    const patch = patched.get(i);
    if (patch) {
      const { cosine, verdict, severity, fixable } = patch;
      return [{ ...row, cosine, verdict, severity, fixable }];
    }
    return resynthKeys.has(sentenceKey(row.sentenceIds)) ? [] : [row];
  });
  const covered = new Set(rows.map((r) => sentenceKey(r.sentenceIds)));
  const added = stagedRows.filter((r) => {
    const key = sentenceKey(r.sentenceIds);
    return resynthKeys.has(key) && !covered.has(key);
  });
  return [...rows, ...added];
}

/* ------------------------------------------------------------------ *
 * Commit (§5.A "Commit" steps 1-8 and "Failure handling")
 *
 * All of it runs inside the caller's book-op span. Up to the `installed`
 * journal write any failure rolls back; from there the take is committed (D2),
 * every later step parks its error, and the first is rethrown after cleanup.
 * ------------------------------------------------------------------ */

export interface CommitTakeOptions {
  /** A partial writer's base: the live take id it was prepared against (OD2).
      A full render passes `undefined` and skips the compare-and-swap. */
  base: TakeId | undefined;
  /** The live take id when a full render started (R3-1), or `null`. */
  startTakeId: TakeId | null | undefined;
  signal: AbortSignal;
  review?: TakeReviewRequest;
  /** Accepted and not read: no rule of the Phase 2 commit uses it. */
  keepPreviousHint?: boolean;
  /** Called once the commit's journal is written, before any file moves: whether
      this take owes an A/B review entry (a review was asked for AND a take
      became previous, the same condition `applyReview` records on). */
  onEntryOwed?: (owed: boolean) => void;
}

export type CommitTakeResult =
  | {
      outcome: 'committed';
      newTakeId: TakeId;
      reviewOutcome?: ReviewOutcome;
      durationSec: number;
      audioQa?: TakeFields['audioQa'];
      audioModelKey: TtsModelKey;
      audioEngines: AudioEngineBreakdown;
      segmentCount: number;
    }
  /** A partial writer's base is no longer the live take; nothing was touched. */
  | { outcome: 'changed' }
  /** A live or staged file was held. Everything is back where it was and the
      staged set is kept: commit the same `StagedTake` again. */
  | { outcome: 'retry'; cause: 'held-file' }
  /** Step 0: a leftover journal's move step is refused. The staged set is swept;
      never retried. The sentence is `TAKE_REPAIR_PENDING_ERROR`. */
  | { outcome: 'repair-pending' }
  /** Step 0: a record step failed. Nothing of this commit has moved and the
      staged set is KEPT: run it again under `runWithRecordStepBudget`, and a
      caller that gives up removes it (`discardStaged`, `releaseStaging`). */
  | RecordStepFailed;

const SIDECAR_PARTS = Object.keys(TAKE_SIDECAR_SUFFIXES) as TakeSidecarPart[];

const takeIdOf = (segments: { takeId?: unknown } | null): string | null =>
  typeof segments?.takeId === 'string' ? segments.takeId : null;

function partSuffix(ref: TakePartRef): StagedSuffix {
  return ref.part === 'audio' ? ref.ext : TAKE_SIDECAR_SUFFIXES[ref.part];
}

function partOfSuffix(suffix: StagedSuffix): TakePartRef {
  const part = SIDECAR_PARTS.find((p) => TAKE_SIDECAR_SUFFIXES[p] === suffix);
  return part ? { part } : { part: 'audio', ext: suffix as ChapterAudioExt };
}

/* Where a part of the live or the previous take sits. */
function slugPartPath(root: string, slug: string, role: 'live' | 'previous', ref: TakePartRef): string {
  if (ref.part === 'audio') {
    return role === 'live' ? liveAudioPath(root, slug, ref.ext) : previousAudioPath(root, slug, ref.ext);
  }
  return role === 'live' ? livePartPath(root, slug, ref.part) : previousPartPath(root, slug, ref.part);
}

/** Why a part was discarded: the old previous take, a live take that is not
    becoming previous, a leftover live audio of another extension, or (a relabel
    journal's groups) a dropped chapter's part, or a stale previous part. */
type DiscardRole = 'prev' | 'live' | 'stale' | 'drop';

const discardPrefix = (slug: string, jid: JournalId): string => `${slug}.discard-${jid}.`;
/* A discard of an old previous part: `discardPath` with the `prev` role. */
const DISCARDED_PREVIOUS_RE = /\.discard-[a-z2-7]{16}\.prev\./;

function discardPath(
  root: string,
  slug: string,
  jid: JournalId,
  role: DiscardRole,
  suffix: StagedSuffix | TakeSuffix,
): string {
  return join(root, `${discardPrefix(slug, jid)}${role}.${suffix}`);
}

async function sizedPart(ref: TakePartRef, path: string): Promise<TakeJournalPart> {
  return { ...ref, size: (await stat(path)).size };
}

/* The PRESENT parts of the live or the previous take, audio first. The live
   take's audio is the one a probe serves (a second live file is step 6's
   leftover); every previous audio file belongs to the old previous take. A
   `replace` runs no migration, so it lists `everyLiveAudio`: a second live
   file may hold the very name the new audio installs under. */
async function probeSlugParts(
  root: string,
  slug: string,
  role: 'live' | 'previous',
  opts: { everyLiveAudio?: boolean } = {},
): Promise<TakeJournalPart[]> {
  const live = () => liveAudioFiles(root, slug).slice(0, opts.everyLiveAudio ? undefined : 1);
  const audio = role === 'live' ? live() : previousAudioFiles(root, slug);
  const refs: TakePartRef[] = [
    ...audio.map((f) => ({ part: 'audio' as const, ext: f.ext })),
    ...SIDECAR_PARTS.map((part) => ({ part })),
  ];
  return Promise.all(
    refs
      .map((ref) => ({ ref, path: slugPartPath(root, slug, role, ref) }))
      .filter(({ path }) => existsSync(path))
      .map(({ ref, path }) => sizedPart(ref, path)),
  );
}

/* Every staged part; one that is gone throws ENOENT. */
function probeStagedParts(staged: StagedTake): Promise<TakeJournalPart[]> {
  return Promise.all(staged.parts.map((p) => sizedPart(partOfSuffix(p.suffix), p.path)));
}

function resynthesizedSet(staged: StagedTake, segmentCount: number): Set<number> {
  const indices = staged.resynthesizedIndices;
  if (indices === undefined) {
    throw new Error(`[take] a partial write of ${staged.slug} must pass resynthesizedIndices`);
  }
  if (indices === 'all') return new Set(Array.from({ length: segmentCount }, (_, i) => i));
  if (indices.some((i) => !Number.isInteger(i) || i < 0 || i >= segmentCount)) {
    throw new Error(`[take] resynthesizedIndices of ${staged.slug} names a segment the staged file lacks`);
  }
  return new Set(indices);
}

const stagedSegmentList = (staged: StagedTake): SegmentRef[] =>
  (staged.segments as { segments?: SegmentRef[] }).segments ?? [];

interface OpenedCommit {
  journal: TakeJournal;
  journalPath: string;
  /** The re-synthesised segments of a partial write; `null` for a full render. */
  resynthesized: Set<number> | null;
}

/* Steps 1-3: refuse an abort, compare-and-swap, and write the journal, which
   names what step 0 superseded. Step 4's CHOICE of what becomes previous is
   made here, because the journal records it. `null`: the base is no longer the
   live take. Nothing of either take has moved when this returns or throws. */
async function openCommit(
  handle: AnyBookHandle,
  staged: StagedTake,
  opts: CommitTakeOptions,
  supersedes: TakeJournalSuperseded[],
): Promise<OpenedCommit | null> {
  const { slug } = staged;
  const root = audioDir(handle.bookDir);
  const partial =
    opts.base !== undefined ||
    (staged.resynthesizedIndices !== undefined && staged.resynthesizedIndices !== 'all');

  /* Step 1 (H8). */
  if (opts.signal.aborted) throw new DOMException('commitTake aborted', 'AbortError');
  /* Step 2 (OD2). */
  const liveSegments = await readJsonTolerant<TakeSegmentsView>(livePartPath(root, slug, 'segments'));
  /* Segments do not make a take live (§4.2): a base with no live audio has gone,
     whatever segments a superseded journal kept step 0 from quarantining. */
  if (opts.base !== undefined && (!chapterAudioExists(root, slug) || takeIdOf(liveSegments) !== opts.base)) return null;
  const resynthesized = partial ? resynthesizedSet(staged, stagedSegmentList(staged).length) : null;

  /* Step 3. `state.json` is read before the stamp: `oldDuration` is the take's
     that is about to be replaced. */
  const state = await readBookStateOrThrow(handle.bookDir);
  const chapter = state?.chapters.find((c) => c.slug === slug) as
    | { id: number; uuid?: string; duration?: string }
    | undefined;
  if (!chapter) throw new Error(`[take] state.json names no chapter for ${slug}`);

  const previousSegments = await readJsonTolerant<TakeSegmentsView>(previousPartPath(root, slug, 'segments'));
  const hasLive = chapterAudioExists(root, slug);
  const hasPrevious = findPreviousAudio(root, slug) !== null;
  const liveTakeId = hasLive ? takeIdOf(liveSegments) : null;
  const prevTakeId = hasPrevious ? takeIdOf(previousSegments) : null;
  /* R3-1, a full render only: another render committed meanwhile, and the
     previous take is the user's pre-render audio. */
  /* The only copy (owner decision 2026-12-05, PR #5220): with no live audio, a
     previous take is the chapter's only audio and is never discarded. Step 0's
     promotion normally moves it live first; it does not while a superseded
     journal still names the slug. The new take then lands beside it. */
  const onlyCopy = !hasLive && hasPrevious;
  const keepPrevious =
    onlyCopy ||
    (!partial &&
      hasPrevious &&
      isTakeId(opts.startTakeId) &&
      liveTakeId !== opts.startTakeId &&
      prevTakeId === opts.startTakeId);
  const preserved = hasLive && !keepPrevious;
  /* E6: the entry's stamps describe whichever take ends up previous. */
  const becomesPrevious = preserved
    ? { takeId: liveTakeId, segments: liveSegments }
    : keepPrevious
      ? { takeId: prevTakeId, segments: previousSegments }
      : null;

  const journal: TakeJournal = {
    op: 'commit',
    jid: mintJournalId(),
    phase: 'discard',
    newTakeId: staged.takeId,
    liveTakeId,
    prevTakeId,
    keepPrevious,
    parts: {
      live: await probeSlugParts(root, slug, 'live'),
      previous: await probeSlugParts(root, slug, 'previous'),
      staged: await probeStagedParts(staged),
    },
    chapter: { id: chapter.id, slug, ...(chapter.uuid ? { uuid: chapter.uuid } : {}) },
    clearGenerationState: true,
    ...(opts.review === undefined ? {} : { review: opts.review }),
    preserved,
    oldDuration: chapter.duration ?? '',
    newDuration: formatDuration(staged.durationSec),
    entry: becomesPrevious
      ? {
          takeId: staged.takeId,
          renderedAt: staged.synthesizedAt,
          previousTakeId: becomesPrevious.takeId,
          previousRenderedAt: becomesPrevious.segments?.synthesizedAt ?? null,
        }
      : null,
    supersedes,
    lost: [],
  };
  const journalPath = await writeTakeJournal(handle, slug, journal);
  return { journal, journalPath, resynthesized };
}

interface Move {
  from: string;
  to: string;
}

/* Every commit and rollback rename: a target that is present is a fault, never
   something to overwrite. Each completed move is logged for the rollback. */
async function moveRefusing(from: string, to: string, done: Move[]): Promise<void> {
  if (existsSync(to)) throw new Error(`[take] rename target already exists: ${basename(to)}`);
  await renameWithRetry(from, to);
  done.push({ from, to });
}

/* A forward rename of a restore or an accept: the OS refusing it is a move-step
   failure (`take_repair_pending`), not a record step to retry. */
async function moveStep(slug: string, from: string, to: string, done: Move[]): Promise<void> {
  try {
    await moveRefusing(from, to, done);
  } catch (err) {
    throw new TakeMoveStepError(slug, err);
  }
}

interface CommitMoves {
  done: Move[];
  /** A step-5 or step-6 rename met a held file, which is retryable. */
  heldFile: boolean;
}

/* A step-5 or step-6 rename. */
async function moveOrNoteHeld(from: string, to: string, moves: CommitMoves): Promise<void> {
  try {
    await moveRefusing(from, to, moves.done);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EBUSY' || code === 'EPERM') moves.heldFile = true;
    throw err;
  }
}

/* Step 4: the old previous take, all parts, is renamed away (F9: never
   unlinked before cleanup). */
async function discardOldPrevious(root: string, journal: TakeJournal, moves: CommitMoves): Promise<void> {
  if (journal.keepPrevious) return;
  const { slug } = journal.chapter;
  for (const ref of journal.parts.previous) {
    await moveRefusing(
      slugPartPath(root, slug, 'previous', ref),
      discardPath(root, slug, journal.jid, 'prev', partSuffix(ref)),
      moves.done,
    );
  }
}

/* Replace (or add) one staged part with `value`, keeping the descriptor true so
   the install, the sweep of a failed commit and a retry all see it. */
async function writeStagedJson(
  root: string,
  staged: StagedTake,
  suffix: StagedSuffix,
  value: unknown,
): Promise<void> {
  const path = stagedPartPath(root, staged.slug, staged.takeId, suffix);
  await writeJsonAtomic(path, value);
  const { size } = await stat(path);
  const part = staged.parts.find((p) => p.suffix === suffix);
  if (part) part.size = size;
  else staged.parts.push({ suffix, path, size });
}

/* An unparseable sidecar has nothing to carry. Any other read error fails the
   commit: committing past it would drop the untouched segments' rows. */
async function readRows<T>(path: string, read: (path: string) => Promise<T | null>): Promise<T | null> {
  try {
    return await read(path);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    console.warn(`[take] ignoring unparseable ${basename(path)}: ${err.message}`);
    return null;
  }
}

/* Step 4, a partial writer: copy from the live take, inside the span, and write
   the result over the staged files. */
async function carryForwardSidecars(
  root: string,
  staged: StagedTake,
  resynthesized: ReadonlySet<number>,
): Promise<void> {
  const segments = stagedSegmentList(staged);
  const stagedPathOf = (suffix: StagedSuffix) => staged.parts.find((p) => p.suffix === suffix)?.path;

  const embSuffix = TAKE_SIDECAR_SUFFIXES.embeddings;
  const liveEmb = await readRows(livePartPath(root, staged.slug, 'embeddings'), readEmbeddings);
  const stagedEmbPath = stagedPathOf(embSuffix);
  const freshEmb = stagedEmbPath ? await readEmbeddings(stagedEmbPath) : null;
  const version = liveEmb?.version ?? freshEmb?.version;
  if (version !== undefined) {
    const { rows } = carryForwardEmbeddingRows(
      liveEmb?.rows ?? [],
      segments,
      resynthesized,
      freshEmb?.rows ?? [],
    );
    await writeStagedJson(root, staged, embSuffix, {
      version,
      rows: storedEmbeddingRows(rows),
      takeId: staged.takeId,
    });
  }

  const verdictSuffix = TAKE_SIDECAR_SUFFIXES.verdicts;
  const liveVerdicts = await readRows(livePartPath(root, staged.slug, 'verdicts'), readVerdicts);
  const stagedVerdictPath = stagedPathOf(verdictSuffix);
  const stagedVerdicts = stagedVerdictPath ? await readVerdicts(stagedVerdictPath) : null;
  const rows = carryForwardVerdictRows(
    liveVerdicts ?? [],
    stagedVerdicts ?? [],
    segments,
    resynthesized,
    staged.verdictPatches ?? [],
  );
  /* No file at all when no row survives: a verdict file marks a chapter scored. */
  if (rows.length > 0 || stagedVerdictPath) await writeStagedJson(root, staged, verdictSuffix, rows);
}

/* Where step 5 puts a part of the live take: its previous name, or a discard
   name when the live take does not become previous. */
function asidePath(root: string, journal: TakeJournal, ref: TakePartRef): string {
  const { slug } = journal.chapter;
  return journal.preserved
    ? slugPartPath(root, slug, 'previous', ref)
    : discardPath(root, slug, journal.jid, 'live', partSuffix(ref));
}

/* Step 5: the LIVE AUDIO MOVES FIRST (D4: it is the only file ffmpeg can hold,
   so a held file fails before anything else of the live take has moved), then
   each other live part. They become the previous take, or are discarded. */
async function moveLiveAside(
  handle: AnyBookHandle,
  journal: TakeJournal,
  moves: CommitMoves,
): Promise<void> {
  const root = audioDir(handle.bookDir);
  const { slug } = journal.chapter;
  journal.phase = journal.keepPrevious ? 'discard-live' : 'preserve';
  await writeTakeJournal(handle, slug, journal);
  /* `parts.live` lists the audio first. */
  for (const ref of journal.parts.live) {
    await moveOrNoteHeld(slugPartPath(root, slug, 'live', ref), asidePath(root, journal, ref), moves);
  }
}

/* Step 6: every staged part onto its (now free) live name. The segments go last,
   so live segments carrying the new id mean the other parts are in. A live audio
   of another extension left over (N4) is moved out of the probe's way. */
async function installStaged(
  handle: AnyBookHandle,
  journal: TakeJournal,
  ext: ChapterAudioExt,
  moves: CommitMoves,
): Promise<void> {
  const root = audioDir(handle.bookDir);
  const { slug } = journal.chapter;
  journal.phase = 'install';
  await writeTakeJournal(handle, slug, journal);
  const ordered = [...journal.parts.staged].sort(
    (a, b) => Number(a.part === 'segments') - Number(b.part === 'segments'),
  );
  for (const ref of ordered) {
    await moveOrNoteHeld(
      stagedPartPath(root, slug, journal.newTakeId, partSuffix(ref)),
      slugPartPath(root, slug, 'live', ref),
      moves,
    );
  }
  for (const f of liveAudioFiles(root, slug)) {
    if (f.ext === ext) continue;
    await moveOrNoteHeld(f.path, discardPath(root, slug, journal.jid, 'stale', f.ext), moves);
  }
}

/* Before the commit's own rollback puts the old previous take back: record in
   the journal that the later steps are undone, as `rollBackJournal` does. The
   phase is read from disk, since the one in memory may be ahead of it. */
async function markCommitRollback(handle: AnyBookHandle, journalPath: string): Promise<void> {
  const read = await readTakeJournal(journalPath);
  if (read.kind !== 'ok') throw new Error(`[take] unreadable take journal in a rollback: ${read.reason}`);
  const { journal } = read;
  if (journal.phase !== 'preserve' && journal.phase !== 'install') return;
  journal.undoDone = journal.phase === 'install' ? ['uninstall', 'preserve'] : ['preserve'];
  await writeTakeJournal(handle, journal.chapter.slug, journal);
}

/* Failure handling before `installed`: undo this span's renames in reverse
   (installed parts back to `.next-*`, `.previous.*` back to live, discards back
   to previous), then unlink the journal, under `book`. The old previous take
   goes back only once `markCommitRollback` has recorded the rest, so a replay
   of a journal that stays on disk never takes it for the live take's aside
   (rework 2, #5005). */
async function rollBackCommit(
  handle: AnyBookHandle,
  journalPath: string,
  done: readonly Move[],
): Promise<void> {
  let marked = false;
  for (const { from, to } of [...done].reverse()) {
    if (!marked && DISCARDED_PREVIOUS_RE.test(basename(to))) {
      await markCommitRollback(handle, journalPath);
      marked = true;
    }
    await moveRefusing(to, from, []);
  }
  await unlinkTakeJournal(handle, journalPath);
}

/* The chapter list a review write is checked against, as `state.json` is now. */
async function chapterRefs(bookDir: string, chapter: TakeJournal['chapter']): Promise<readonly ChapterRef[]> {
  const state = await readBookStateOrThrow(bookDir);
  return state?.chapters ?? [{ id: chapter.id, slug: chapter.slug }];
}

/* The id of the A/B review entry a take records (#5034: the `take_details_pending`
   frame names it, so a client waits for exactly that entry). */
export function takeRevisionId(chapterId: number, takeId: string): string {
  return `revision:${chapterId}:${takeId}`;
}

/* Step 7, after the `installed` write: the stamp, then (only if it succeeded,
   E6) the superseded entry drop and this commit's own review record. A failed
   stamp is PARKED; the old entry no longer describes the live and previous
   pair, so it is still dropped. A `replace` journal's own step is `dropEntry`
   (R6-8): it fails loud, and `recorded: false` keeps the journal. */
async function recordInstalledTake(
  handle: AnyBookHandle,
  journal: TakeJournal,
  park: (err: unknown) => void,
): Promise<{ recorded: boolean; reviewOutcome?: ReviewOutcome }> {
  const { bookDir } = handle;
  const { chapter, entry } = journal;
  const chapters = () => chapterRefs(bookDir, chapter);
  const dropEntry = () => applyReview({ bookDir, chapter, review: null, entry: null, chapters });
  try {
    await stampStateFromLiveTake(handle, chapter.slug, {
      takeChanged: true,
      clearGenerationState: true,
      ...(journal.op === 'replace' ? { unindexedDuration: journal.newDuration } : {}),
    });
  } catch (err) {
    park(err);
    await dropEntry();
    return { recorded: false, reviewOutcome: 'none' };
  }
  if (journal.op === 'replace') {
    try {
      await dropPendingForChapter(bookDir, await chapters(), chapter.id);
    } catch (err) {
      park(err);
      return { recorded: false, reviewOutcome: 'none' };
    }
    return { recorded: true, reviewOutcome: 'none' };
  }
  if (journal.supersedes.some((s) => s.dropEntry)) await dropEntry();
  const reviewOutcome = await applyReview({
    bookDir,
    chapter,
    review: journal.review,
    entry: entry
      ? {
          id: takeRevisionId(chapter.id, journal.newTakeId),
          oldDuration: journal.oldDuration,
          newDuration: journal.newDuration,
          ...entry,
        }
      : null,
    chapters,
  });
  return { recorded: true, reviewOutcome };
}

/* The files in `audio/` whose names start with `prefix`, as full paths. */
async function pathsStartingWith(root: string, prefix: string): Promise<string[]> {
  return (await readdir(root)).filter((name) => name.startsWith(prefix)).map((name) => join(root, name));
}

/* Step 8, and the `cleanup` phase of a restore or accept replay. The journal goes
   LAST: only after the record step (step 7; a restore's stamp, and a promotion's
   entry drop) succeeded, with its own discards and every superseded journal gone.
   `true` when it is gone. */
async function cleanUpJournal(
  handle: AnyBookHandle,
  journal: AnyTakeJournal,
  journalPath: string,
  recorded: boolean,
  park: (err: unknown) => void,
): Promise<boolean> {
  const root = audioDir(handle.bookDir);
  const { slug } = journal.chapter;
  /* A parked record step leaves the journal at `installed`, so replay runs it again. */
  if (recorded) {
    journal.phase = 'cleanup';
    await writeTakeJournal(handle, slug, journal).catch(park);
  }

  let discardsGone = false;
  try {
    const own = await pathsStartingWith(root, discardPrefix(slug, journal.jid));
    const failures = await unlinkEach(own);
    failures.forEach(park);
    discardsGone = failures.length === 0;
  } catch (err) {
    park(err);
  }

  /* Oldest first, stopping at the first failure (R10-3): no journal is unlinked
     while it names one that is still present. */
  let chainGone = true;
  for (const old of isCommitShaped(journal) ? journal.supersedes : []) {
    try {
      const [failure] = await unlinkEach(old.discards.map((name) => join(root, name)));
      if (failure) throw failure;
      await unlinkTakeJournal(handle, takeJournalPath(root, slug, old.jid));
    } catch (err) {
      park(err);
      chainGone = false;
      break;
    }
  }

  if (!recorded || !discardsGone || !chainGone) return false;
  try {
    await unlinkTakeJournal(handle, journalPath);
    return true;
  } catch (err) {
    park(err);
    return false;
  }
}

/* Steps 7 and 8 of a take that is committed (D2), for the commit and for a
   replay from `installed` on: every step runs, and what failed is returned,
   first first, for the caller to raise last. */
async function finishInstalledTake(
  handle: AnyBookHandle,
  journal: TakeJournal,
  journalPath: string,
): Promise<{ reviewOutcome?: ReviewOutcome; gone: boolean; parked: unknown[] }> {
  const parked: unknown[] = [];
  const park = (err: unknown): void => {
    console.warn(`[take] ${journal.chapter.slug}: the take is committed; a later step failed:`, err);
    parked.push(err);
  };
  const { recorded, reviewOutcome } = await recordInstalledTake(handle, journal, park);
  const gone = await cleanUpJournal(handle, journal, journalPath, recorded, park);
  return { reviewOutcome, gone, parked };
}

/* The exit of a commit that will not be retried and left no journal. */
async function abandonStaged(staged: StagedTake): Promise<void> {
  try {
    await discardStaged(staged);
  } catch (err) {
    console.warn(`[take] staged part removal failed for ${staged.slug}:`, err);
  }
  releaseStaging(staged.takeId);
}

/** Commit a prepared take (§5.A "Commit"), inside the caller's `withBookOp`
    span. No lock is taken here beyond the stamp's `book` -> `state-json`, the
    review record's `revisions` and the journal unlink's `book`.

    - `repair-pending`, `record-step-failed`: step 0 could not settle the slug's
      leftover journals (`CommitTakeResult`). A journal conflict throws.
    - `changed`: a partial writer's `base` is not the live take.
    - `retry`: a file was held at step 5 or 6; everything is rolled back and the
      staged set is KEPT, still in `liveStaging`.
    - `committed`: the take is live and recorded.

    Any other failure before `installed` rolls back, removes the staged set and
    throws. A rollback that cannot finish leaves the journal (and what it names)
    for the next reconcile and throws the original error. At or after
    `installed` the take is committed (D2): the remaining steps run, then the
    first parked error is thrown; ask `takeCommitted`. */
export async function commitTake(
  handle: AnyBookHandle,
  staged: StagedTake,
  opts: CommitTakeOptions,
): Promise<CommitTakeResult> {
  assertHeld(handle, 'commitTake');
  const { slug } = staged;

  let supersedes: TakeJournalSuperseded[];
  try {
    supersedes = await commitStep0(handle, slug);
  } catch (err) {
    const failure = classifyReplayFailure(err);
    if (failure === 'record') {
      console.warn(`[take] ${slug}: a record step failed before the commit:`, err);
      return { outcome: 'record-step-failed', err };
    }
    await abandonStaged(staged);
    if (failure === 'conflict') throw err;
    console.warn(`[take] ${slug}: the commit is blocked by a take part that cannot be moved:`, err);
    return { outcome: 'repair-pending' };
  }
  try {
    return await commitSettled(handle, staged, opts, supersedes);
  } catch (err) {
    if (typeof err === 'object' && err !== null) pastStep0.add(err);
    throw err;
  }
}

/* Errors `commitTake` threw after step 0. None is a record step to run again (a
   parked one means the take is committed), so `runWithRecordStepBudget` throws
   them straight on. */
const pastStep0 = new WeakSet<object>();

/* Steps 1-8, over the slug step 0 settled. */
async function commitSettled(
  handle: AnyBookHandle,
  staged: StagedTake,
  opts: CommitTakeOptions,
  supersedes: TakeJournalSuperseded[],
): Promise<CommitTakeResult> {
  const root = audioDir(handle.bookDir);
  const { slug } = staged;

  let opened: OpenedCommit | null;
  try {
    opened = await openCommit(handle, staged, opts, supersedes);
  } catch (err) {
    await abandonStaged(staged);
    throw err;
  }
  if (!opened) {
    await abandonStaged(staged);
    return { outcome: 'changed' };
  }
  const { journal, journalPath, resynthesized } = opened;
  opts.onEntryOwed?.(journal.review != null && journal.entry != null);

  const moves: CommitMoves = { done: [], heldFile: false };
  try {
    await discardOldPrevious(root, journal, moves);
    if (resynthesized) {
      await carryForwardSidecars(root, staged, resynthesized);
      /* Journalled with the next phase write, before any staged part moves. */
      journal.parts.staged = await probeStagedParts(staged);
    }
    await moveLiveAside(handle, journal, moves);
    await installStaged(handle, journal, staged.ext, moves);
    /* From this write on the take is committed (D2). */
    journal.phase = 'installed';
    await writeTakeJournal(handle, slug, journal);
  } catch (err) {
    try {
      await rollBackCommit(handle, journalPath, moves.done);
    } catch (rollbackErr) {
      console.error(`[take] ${slug}: rollback failed; the journal is left for the next reconcile:`, rollbackErr);
      releaseStaging(staged.takeId);
      throw err;
    }
    if (moves.heldFile) {
      console.warn(`[take] ${slug}: commit rolled back on a held file:`, err);
      return { outcome: 'retry', cause: 'held-file' };
    }
    await abandonStaged(staged);
    throw err;
  }

  try {
    const { reviewOutcome, parked } = await finishInstalledTake(handle, journal, journalPath);
    /* Last of all, the parked error. */
    if (parked.length > 0) throw parked[0];
    const audioEngines = engineBreakdownFromSnapshots(staged.segments.characterSnapshots ?? {});
    return {
      outcome: 'committed',
      newTakeId: staged.takeId,
      ...(reviewOutcome === undefined ? {} : { reviewOutcome }),
      durationSec: staged.durationSec,
      audioQa: staged.segments.qa,
      audioModelKey: effectiveAudioModelKey(audioEngines, staged.segments.modelKey as TtsModelKey),
      audioEngines,
      segmentCount: stagedSegmentList(staged).length,
    };
  } finally {
    releaseStaging(staged.takeId);
  }
}

/* From the `installed` write on, a journal's take is committed (D2). */
const isCommittedPhase = (phase: TakeJournalPhase): boolean =>
  phase === 'installed' || phase === 'cleanup';

/** Whether the take `newTakeId` is committed for `slug` (D2): the live segments
    carry its id, or a journal for it sits at `installed` or later. Never decided
    from `state.json`, whose stamp may be the step that failed. */
export async function takeCommitted(
  handle: AnyBookHandle,
  slug: string,
  newTakeId: TakeId,
): Promise<boolean> {
  assertHeld(handle, 'takeCommitted');
  const root = audioDir(handle.bookDir);
  const live = await readJsonTolerant<{ takeId?: unknown }>(livePartPath(root, slug, 'segments'));
  if (takeIdOf(live) === newTakeId) return true;
  const { journals } = await listTakeJournals(handle);
  for (const { path } of journals.get(slug) ?? []) {
    const read = await readTakeJournal(path);
    if (read.kind !== 'ok' || !isCommitShaped(read.journal)) continue;
    if (read.journal.newTakeId === newTakeId && isCommittedPhase(read.journal.phase)) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ *
 * Scoring (§5.A "Scoring"; F23, R3-3, R4-6, R5-3): the score pass's reads of a
 * take's identity and its writes. A scoring job holds no book-op; its caller
 * opens one short span per call here.
 * ------------------------------------------------------------------ */

/** A chapter's live embeddings with the take id stored beside them, from ONE read:
    a second read for the id could come from another take. Null when absent. */
export async function readScoringEmbeddings(
  path: string,
): Promise<{ takeId: string | null; rows: EmbeddingRow[] } | null> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
  const stored = JSON.parse(raw) as {
    takeId?: unknown;
    rows: Array<Omit<EmbeddingRow, 'vec'> & { vec: string }>;
  };
  return {
    takeId: takeIdOf(stored),
    rows: stored.rows.map((r) => {
      const buf = Buffer.from(r.vec, 'base64');
      return {
        characterId: r.characterId,
        sentenceIds: r.sentenceIds,
        vec: new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4),
      };
    }),
  };
}

/* The slugs a journal names in this span's listing (R5-3): scoring leaves them
   alone, and logs each once per span. */
async function journalledSlugs(handle: AnyBookHandle, slugs: readonly string[]): Promise<Set<string>> {
  const { journals } = await listTakeJournals(handle);
  const named = new Set(slugs.filter((slug) => journals.has(slug)));
  for (const slug of named) console.warn(`[take] ${slug}: a take journal names it; scoring skips it`);
  return named;
}

/** The score pass's pre-read step: mint the identity of every chapter's takes, so the
    pass reads embeddings and segments that already carry ids. A slug a journal
    names is skipped. A chapter whose mint fails is logged and left, like commit
    step 0's (R8-2): the pass then scores it with null ids, and one chapter never
    fails the whole book's pass. */
export async function ensureScoringIdentity(
  handle: AnyBookHandle,
  slugs: readonly string[],
): Promise<void> {
  assertHeld(handle, 'ensureScoringIdentity');
  const named = await journalledSlugs(handle, slugs);
  for (const slug of slugs) {
    if (named.has(slug)) continue;
    try {
      await ensureTakeIdentity(handle, slug);
    } catch (err) {
      console.warn(`[take] ${slug}: take id not minted before scoring:`, err);
    }
  }
}

export interface ScoringWrite {
  slug: string;
  /** The id of the take the write describes; null for segments that carried none. */
  scoredTakeId: string | null;
  /** One character's rows for the chapter, replacing that character's earlier ones. */
  verdicts?: { characterId: string; rows: VerdictRow[] };
  /** Stamp the chapter's "attempted" marker (#1436). */
  attempted?: true;
}

export interface ScoringCommitResult {
  written: string[];
  /** The live take is no longer the scored one; nothing was written. */
  mismatched: string[];
  /** A journal names the slug; nothing was written, and no re-run is asked for. */
  skippedJournal: string[];
}

/** The one writer of scoring's verdict rows and attempted markers. A chapter is
    written only while its live segments still carry `scoredTakeId`. The verdict
    file stays a bare array (R4-6). */
export async function commitScoring(
  handle: AnyBookHandle,
  writes: readonly ScoringWrite[],
): Promise<ScoringCommitResult> {
  assertHeld(handle, 'commitScoring');
  const named = await journalledSlugs(handle, writes.map((w) => w.slug));
  const root = audioDir(handle.bookDir);
  const result: ScoringCommitResult = { written: [], mismatched: [], skippedJournal: [] };
  for (const { slug, scoredTakeId, verdicts, attempted } of writes) {
    if (named.has(slug)) {
      result.skippedJournal.push(slug);
      continue;
    }
    const live = await readJsonTolerant<{ takeId?: unknown }>(livePartPath(root, slug, 'segments'));
    if (takeIdOf(live) !== scoredTakeId) {
      console.warn(`[take] ${slug}: the take changed while it was being scored; nothing written`);
      result.mismatched.push(slug);
      continue;
    }
    if (attempted) await writeAttempted(attemptedPath(root, slug));
    if (verdicts) {
      await mergeVerdictRows(livePartPath(root, slug, 'verdicts'), verdicts.characterId, verdicts.rows);
    }
    result.written.push(slug);
  }
  return result;
}

/* ------------------------------------------------------------------ *
 * Reject (§5.A "Reject"): the previous take becomes the live one
 * ------------------------------------------------------------------ */

/* The decoded length of a previous take that has no segments file, for the
   journal (R7-7): the stamp of such a take has nothing else to take `duration`
   from. `null` for an indexed take, which is not decoded, and for a failed
   decode, which clears `duration`. Never called while `book` is held (R8-3). */
async function unindexedPreviousSec(
  slug: string,
  audioPath: string,
  previousSegments: TakeSegmentsView | null,
): Promise<number | null> {
  /* An unparseable segments file leaves `previousSegments` null: unindexed too. */
  if (previousSegments) return null;
  const seconds = await decodeDurationSec(audioPath);
  if (seconds === null) {
    console.warn(`[take] ${slug}: the previous take could not be decoded; its duration will be cleared`);
  }
  return seconds;
}

/* A restore that failed before `promote` finished: undo this span's renames,
   then unlink the journal. The promoted parts go back first, with the journal
   still at `promote`, so one that cannot leaves the live take wholly discarded
   and a replay finishes the restore. Only then is `discard-live` journalled
   again, so a live part that cannot come back leaves a journal a replay rolls
   back. */
async function rollBackRestore(
  handle: AnyBookHandle,
  journal: RestoreTakeJournal,
  journalPath: string,
  discarded: readonly Move[],
  promoted: readonly Move[],
): Promise<void> {
  for (const { from, to } of [...promoted].reverse()) await moveRefusing(to, from, []);
  if (discarded.length > 0 && journal.phase !== 'discard-live') {
    journal.phase = 'discard-live';
    await writeTakeJournal(handle, journal.chapter.slug, journal);
  }
  for (const { from, to } of [...discarded].reverse()) await moveRefusing(to, from, []);
  await unlinkTakeJournal(handle, journalPath);
}

/** REJECT — the previous take wins (§5.A "Reject"), inside the caller's
    `withBookOp` span, over a slug the caller has settled (`reconcileSlug`).
    Journalled: `discard-live` -> `promote` -> `stamp` -> `cleanup`. `state.json`
    is stamped from the restored take. A previous take with no segments file is
    full-decoded first, under no `book` lock.

    `promotion: true` (R3-5): the chapter has no live audio, so there is no
    `discard-live` phase and no live part is moved; live audio is refused. After
    the stamp the chapter's pending A/B entry is dropped (`dropEntry`, R6-8).

    'none' when there is no previous take. A failure before `promote` has
    finished rolls back and throws; a rollback that cannot finish leaves the
    journal for the next `reconcileSlug` and throws the original error. From
    then on the take is restored (`onRestored` is called): a failed stamp, drop
    or unlink is parked, the remaining steps run, and the first parked error is
    thrown. A failed stamp or drop keeps the journal at `stamp`. */
/* Lock order: book-op -> book -> state-json (the stamp), then book-op -> revisions (a promotion's dropEntry); never nested. */
export async function restoreTake(
  handle: AnyBookHandle,
  slug: string,
  { promotion, onRestored }: { promotion: boolean; onRestored?: () => void },
): Promise<'restored' | 'none'> {
  assertHeld(handle, 'restoreTake');
  const root = audioDir(handle.bookDir);
  const previous = findPreviousAudio(root, slug);
  if (!previous) return 'none';
  const hasLive = chapterAudioExists(root, slug);
  if (promotion && hasLive) throw new Error(`[take] ${slug}: a promotion over live audio is refused`);

  const state = await readBookStateOrThrow(handle.bookDir);
  const chapter = state?.chapters.find((c) => c.slug === slug) as { id: number; uuid?: string } | undefined;
  if (!chapter) throw new Error(`[take] state.json names no chapter for ${slug}`);
  const liveSegments = await readJsonTolerant<TakeSegmentsView>(livePartPath(root, slug, 'segments'));
  const previousSegments = await readJsonTolerant<TakeSegmentsView>(previousPartPath(root, slug, 'segments'));

  const journal: RestoreTakeJournal = {
    op: 'restore',
    jid: mintJournalId(),
    phase: promotion ? 'promote' : 'discard-live',
    promotion,
    chapter: { id: chapter.id, slug, ...(chapter.uuid ? { uuid: chapter.uuid } : {}) },
    liveTakeId: hasLive ? takeIdOf(liveSegments) : null,
    prevTakeId: takeIdOf(previousSegments),
    parts: {
      /* Every live audio file: a second one would stay live beside the restored take. */
      live: promotion ? [] : await probeSlugParts(root, slug, 'live', { everyLiveAudio: true }),
      previous: await probeSlugParts(root, slug, 'previous'),
    },
    previousRenderedAt: previousSegments?.synthesizedAt ?? null,
    restoredDurationSec: await unindexedPreviousSec(slug, previous.path, previousSegments),
    ...(previousSegments ? {} : { previousUnindexed: true as const }),
    lost: [],
  };
  const journalPath = await writeTakeJournal(handle, slug, journal);

  const discarded: Move[] = [];
  const promoted: Move[] = [];
  try {
    /* `parts.live` and `parts.previous` list the audio first (E15). */
    for (const ref of journal.parts.live) {
      await moveStep(
        slug,
        slugPartPath(root, slug, 'live', ref),
        discardPath(root, slug, journal.jid, 'live', partSuffix(ref)),
        discarded,
      );
    }
    if (!promotion) {
      journal.phase = 'promote';
      await writeTakeJournal(handle, slug, journal);
    }
    for (const ref of journal.parts.previous) {
      await moveStep(
        slug,
        slugPartPath(root, slug, 'previous', ref),
        slugPartPath(root, slug, 'live', ref),
        promoted,
      );
    }
    journal.phase = 'stamp';
    await writeTakeJournal(handle, slug, journal);
  } catch (err) {
    /* The phase in memory may be ahead of the one on disk. */
    if (journal.phase === 'stamp') journal.phase = 'promote';
    try {
      await rollBackRestore(handle, journal, journalPath, discarded, promoted);
    } catch (rollbackErr) {
      console.error(`[take] ${slug}: rollback failed; the journal is left for the next reconcile:`, rollbackErr);
    }
    throw err;
  }

  onRestored?.();
  const { parked } = await finishRestoredTake(handle, journal, journalPath);
  if (parked.length > 0) throw parked[0];
  return 'restored';
}

/* ------------------------------------------------------------------ *
 * Accept and Reject (§5.A): the live-token tables and the accept journal
 * ------------------------------------------------------------------ */

/* Which of the entry's two takes is live, by the LIVE SEGMENTS, never by
   `state.json`'s `audioTakeId` mirror (E6). Owner decision 2026-12-04 (#4321):
   an entry with no `takeId` is matched by time, and one with no stamps at all is
   the B row. A time matches only when both sides are present (R9-4, R10-4). */
function liveRowOf(entry: StoredRevision, live: TakeSegmentsView | null): 'B' | 'A' | 'other' {
  const liveTakeId = takeIdOf(live);
  const isLiveTime = (time: string | null | undefined): boolean =>
    typeof time === 'string' && live?.synthesizedAt === time;
  if (entry.takeId === undefined) {
    if (entry.renderedAt === undefined || isLiveTime(entry.renderedAt)) return 'B';
  } else if (liveTakeId === entry.takeId) {
    return 'B';
  }
  const isA =
    typeof entry.previousTakeId === 'string'
      ? liveTakeId === entry.previousTakeId
      : isLiveTime(entry.previousRenderedAt);
  return isA ? 'A' : 'other';
}

/* The chapter `slug` names, and which of the entry's takes it has live. */
async function liveTakeOfEntry(handle: AnyBookHandle, slug: string, entry: StoredRevision) {
  const { bookDir } = handle;
  const root = audioDir(bookDir);
  const state = await readBookStateOrThrow(bookDir);
  const found = state?.chapters.find((c) => c.slug === slug) as { id: number; uuid?: string } | undefined;
  if (!found) throw new Error(`[take] state.json names no chapter for ${slug}`);
  const chapter = { id: found.id, slug, ...(found.uuid ? { uuid: found.uuid } : {}) };
  /* Segments do not make a take live (§4.2). */
  const liveSegments = chapterAudioExists(root, slug)
    ? await readJsonTolerant<TakeSegmentsView>(livePartPath(root, slug, 'segments'))
    : null;
  return {
    chapter,
    chapters: () => chapterRefs(bookDir, chapter),
    liveSegments,
    row: liveRowOf(entry, liveSegments),
  };
}

/** `rejected`: recorded. `none`: there is no previous take to restore.
    `gone`: the entry names neither the live take nor anything still pending.
    `restore-failed`: the audio step threw before the previous take was live.
    `file` is `revisions.json` after. */
export type RejectTakeResult =
  | { kind: 'rejected' | 'none' | 'gone'; file: RevisionsFile }
  | { kind: 'restore-failed'; error: unknown };

/** REJECT — the previous take wins (§5.A "Reject", "Retry recognition"), inside
    the caller's `withBookOp` span, over a slug the caller has settled
    (`reconcileSlug`). `entry` is the pending entry as read BEFORE that.
    `restored`: that settling restored the previous take (step 6's promotion, or
    a restore journal its replay rolled forward), so the B row has nothing left to
    restore and records `rejected` for the restore that happened. The B
    row runs `restoreTake` and then records `rejected`; the A row only records,
    its audio step having run already (H17); any other live take moves and
    records nothing. A restore that failed after the previous take became live
    (a parked stamp error) and a failed record both throw with nothing recorded:
    the retry takes the A row. */
export async function rejectTake(
  handle: AnyBookHandle,
  slug: string,
  entry: StoredRevision,
  { restored: restoredAtEntry = false }: { restored?: boolean } = {},
): Promise<RejectTakeResult> {
  assertHeld(handle, 'rejectTake');
  const { bookDir } = handle;
  const { chapters, row } = await liveTakeOfEntry(handle, slug, entry);
  const unrecorded = async (kind: 'none' | 'gone'): Promise<RejectTakeResult> => ({
    kind,
    file: await readRevisions(bookDir, await chapters()),
  });
  if (row === 'other') return unrecorded('gone');
  if (row === 'B') {
    let restored = false;
    try {
      const outcome = await restoreTake(handle, slug, { promotion: false, onRestored: () => (restored = true) });
      if (outcome === 'none' && !restoredAtEntry) return unrecorded('none');
    } catch (error) {
      if (restored) throw error;
      return { kind: 'restore-failed', error };
    }
  }
  const commit = await commitRevisionOp(bookDir, await chapters(), 'reject', entry.id);
  if (commit.kind === 'gone') {
    console.warn(`[take] ${slug}: reject ${entry.id} was not recorded; the entry is gone`);
  }
  return { kind: commit.kind === 'gone' ? 'gone' : 'rejected', file: commit.file };
}

/** `accepted`: recorded. `converged`: a reject's audio step had already run, so
    `rejected` is recorded instead. `gone`: the entry names neither the live take
    (it is kept) nor anything still pending. `file` is `revisions.json` after. */
export type AcceptTakeResult = { kind: 'accepted' | 'converged' | 'gone'; file: RevisionsFile };

/** ACCEPT — the new take wins (§5.A "Accept"), inside the caller's `withBookOp`
    span, over a slug the caller has settled (`reconcileSlug`). `entry` is the
    pending entry as read BEFORE that: a promotion at entry hides a
    client-written one, and it is still accepted (owner decision 2026-12-04).

    The B row is journalled, also with no previous part to discard:
    `discard-prev` -> `installed` -> the `accepted` record, which is the only
    accept write -> `cleanup`. No take field changes (D1). A failure before
    `installed` moves the parts back and throws; a rollback that cannot finish
    leaves the journal for the next `reconcileSlug`. A failed record throws with
    nothing unlinked, and the replay records it (E12). A failed cleanup is thrown
    after the record, with the journal kept. */
/* Lock order: book-op -> revisions (the record); no state.json write; revisions is never nested with book or state-json. */
export async function acceptTake(
  handle: AnyBookHandle,
  slug: string,
  entry: StoredRevision,
  { revisionId, selection }: { revisionId: string; selection: Selection },
): Promise<AcceptTakeResult> {
  assertHeld(handle, 'acceptTake');
  const { bookDir } = handle;
  const root = audioDir(bookDir);
  const { chapter, chapters, liveSegments, row } = await liveTakeOfEntry(handle, slug, entry);
  if (row === 'other') return { kind: 'gone', file: await readRevisions(bookDir, await chapters()) };
  if (row === 'A') {
    const commit = await commitRevisionOp(bookDir, await chapters(), 'reject', revisionId);
    return { kind: commit.kind === 'gone' ? 'gone' : 'converged', file: commit.file };
  }

  const previousSegments = await readJsonTolerant<TakeSegmentsView>(previousPartPath(root, slug, 'segments'));
  const journal: AcceptTakeJournal = {
    op: 'accept',
    jid: mintJournalId(),
    phase: 'discard-prev',
    chapter,
    liveTakeId: takeIdOf(liveSegments),
    prevTakeId: takeIdOf(previousSegments),
    /* Audio first (E18). */
    parts: { previous: await probeSlugParts(root, slug, 'previous') },
    revisionId,
    selection,
    lost: [],
  };
  const journalPath = await writeTakeJournal(handle, slug, journal);

  const discarded: Move[] = [];
  try {
    for (const ref of journal.parts.previous) {
      await moveStep(
        slug,
        slugPartPath(root, slug, 'previous', ref),
        discardPath(root, slug, journal.jid, 'prev', partSuffix(ref)),
        discarded,
      );
    }
    journal.phase = 'installed';
    await writeTakeJournal(handle, slug, journal);
  } catch (err) {
    try {
      for (const { from, to } of [...discarded].reverse()) await moveRefusing(to, from, []);
      await unlinkTakeJournal(handle, journalPath);
    } catch (rollbackErr) {
      console.error(`[take] ${slug}: rollback failed; the journal is left for the next reconcile:`, rollbackErr);
    }
    throw err;
  }

  const commit = await commitRevisionOp(bookDir, await chapters(), 'accept', revisionId, selection);
  const parked: unknown[] = [];
  await cleanUpJournal(handle, journal, journalPath, true, (err) => {
    console.warn(`[take] ${slug}: the take is accepted; a later step failed:`, err);
    parked.push(err);
  });
  if (parked.length > 0) throw parked[0];
  return { kind: commit.kind === 'gone' ? 'gone' : 'accepted', file: commit.file };
}

/* ------------------------------------------------------------------ *
 * Replay: the per-part decider (§5.A "Journal rules": the idempotence table,
 * R8-1, R9-1, R9-2, E15)
 *
 * One step of a per-slug journal is a list of renames, forward or in a
 * rollback. Every part is probed and decided from what is on disk BEFORE any
 * part is renamed, so a step stops between two parts only on a rename the OS
 * refuses. Nothing is unlinked or overwritten: a copy the journal cannot claim
 * moves to the journal's event folder under `.orphaned/`.
 * ------------------------------------------------------------------ */

/** One part of a step: move it `from` -> `to` (full paths). `size` and `takeId`
    are what the journal recorded for that part of the take the step moves. */
export type PartMove = TakeJournalPart & {
  take: TakeJournalRole;
  takeId: TakeId | null;
  from: string;
  to: string;
  /** The slug a relabel group's part belongs to (a relabel journal has no one
      slug); a per-slug journal's moves leave it out. */
  slug?: string;
};

/** A part replay gave up on. The caller records it in the journal's `lost`. */
export type LostPart = TakeJournalLostPart;

/** A rename of a take part (a quarantine is one too) that the OS refused: a
    move-step failure. */
export class TakeMoveStepError extends Error {
  readonly slug: string;

  constructor(slug: string, cause: unknown) {
    super(`[take] ${slug}: a take part could not be moved: ${(cause as Error).message}`, { cause });
    this.name = 'TakeMoveStepError';
    this.slug = slug;
  }
}

/** Whether each of a move's two names is on disk. */
export interface PartProbe {
  source: boolean;
  target: boolean;
}

/** A part's row in the idempotence table. */
export type PartRow =
  | 'rename'
  | 'done'
  /** Both present, the target journal-unique: the source copy is foreign. */
  | 'foreign-source'
  /** Both present, the source journal-unique: the slug name was refilled. */
  | 'foreign-target'
  /** Both present, both slug names: E15 decides. */
  | 'two-slug-names'
  /** Absent under both names: lost, once the re-probe schedule agrees. */
  | 'absent';

/* R9-1: a name only this journal creates. Every other name is a slug name, which
   a sync client or Explorer can refill. A drop journal adds its only-copy
   target, a file directly in its recorded event folder under `.orphaned/`. */
function isJournalUnique(path: string, journal: AnyTakeJournal | RelabelJournal): boolean {
  const name = basename(path);
  if (journal.op === 'relabel') {
    /* Its temp names, its `drop` and `stale` discards, and the files directly in
       its recorded event folder (foreign copies go to `foreign/` beneath it). */
    const { jid } = journal;
    return (
      RELABEL_TEMP_NAME_RE.exec(name)?.[2] === jid ||
      name.includes(`.discard-${jid}.`) ||
      (journal.eventFolder !== undefined &&
        basename(dirname(path)) === journal.eventFolder &&
        basename(dirname(dirname(path))) === '.orphaned')
    );
  }
  const { slug } = journal.chapter;
  return (
    name.startsWith(discardPrefix(slug, journal.jid)) ||
    (isCommitShaped(journal) && name.startsWith(`${slug}.next-${journal.newTakeId}.`)) ||
    (journal.op === 'drop' &&
      basename(dirname(path)) === journal.eventFolder &&
      basename(dirname(dirname(path))) === '.orphaned')
  );
}

/** The row `probe` puts `move` in. Pure: reads no disk. */
export function decidePartRow(
  probe: PartProbe,
  move: PartMove,
  journal: AnyTakeJournal | RelabelJournal,
): PartRow {
  if (!probe.source) return probe.target ? 'done' : 'absent';
  if (!probe.target) return 'rename';
  if (isJournalUnique(move.to, journal)) return 'foreign-source';
  if (isJournalUnique(move.from, journal)) return 'foreign-target';
  return 'two-slug-names';
}

const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException)?.code === 'ENOENT';

/* Only ENOENT is "absent". Any other error propagates, so a held file is never
   taken for a lost one (`existsSync` would answer false). */
async function isPresent(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    if (!isMissing(err)) throw err;
    return false;
  }
}

async function probePart(move: PartMove): Promise<PartProbe> {
  const [source, target] = await Promise.all([isPresent(move.from), isPresent(move.to)]);
  return { source, target };
}

/* Probe every part, then re-probe the ones absent under both names after each
   delay of the rename backoff, ALL ON ONE SCHEDULE (R9-2): OneDrive can move a
   just written file into its staging and drop it back. */
async function probeParts(
  moves: readonly PartMove[],
  sleep: (ms: number) => Promise<void>,
): Promise<PartProbe[]> {
  const probes = await Promise.all(moves.map(probePart));
  for (const delay of RENAME_RETRY_DELAYS_MS) {
    const absent = [...probes.keys()].filter((i) => !probes[i].source && !probes[i].target);
    if (absent.length === 0) break;
    await sleep(jitteredDelayMs(delay));
    await Promise.all(
      absent.map(async (i) => {
        probes[i] = await probePart(moves[i]);
      }),
    );
  }
  return probes;
}

/* E15: which of two copies at two slug names is the protocol's. `null`: nothing
   tells them apart. */
async function decideTwoSlugNames(move: PartMove): Promise<'source' | 'target' | null> {
  if (move.takeId && (move.part === 'segments' || move.part === 'embeddings')) {
    const carries = async (path: string) =>
      takeIdOf(await readJsonTolerant<{ takeId?: unknown }>(path)) === move.takeId;
    const [source, target] = [await carries(move.from), await carries(move.to)];
    if (source !== target) return source ? 'source' : 'target';
  }
  const sized = async (path: string) => (await stat(path)).size === move.size;
  const [source, target] = [await sized(move.from), await sized(move.to)];
  if (source !== target) return source ? 'source' : 'target';
  if (!source) return null;
  /* Identical copies are either one right: the one at the target counts. */
  return (await readFile(move.from)).equals(await readFile(move.to)) ? 'target' : null;
}

interface PartRun {
  handle: AnyBookHandle;
  journal: AnyTakeJournal | RelabelJournal;
  sleep: (ms: number) => Promise<void>;
  /** Where this step quarantines: `<iso-date>-<jid>`, one per step; for a drop
      journal, `foreign/` inside its recorded folder (R11-3). */
  eventFolder: string;
  lost: LostPart[];
  quarantined: string[];
}

/* `eventFolder`, or a numbered sibling of it when that already holds one of the
   names (a slug name refilled twice), so an earlier quarantine never blocks a
   later one. */
function freeEventFolder(root: string, eventFolder: string, files: readonly string[]): string {
  const taken = (folder: string) => files.some((f) => existsSync(join(root, '.orphaned', folder, basename(f))));
  let folder = eventFolder;
  for (let n = 2; taken(folder); n++) folder = `${eventFolder}-${n}`;
  return folder;
}

/* The slug a move's errors and log lines name. */
function slugOfMove(run: PartRun, move: PartMove): string {
  return run.journal.op === 'relabel' ? (move.slug as string) : run.journal.chapter.slug;
}

/* One copy into the journal's event folder. */
async function quarantineCopy(run: PartRun, move: PartMove, path: string, reason: string): Promise<void> {
  const folder = freeEventFolder(audioDir(run.handle.bookDir), run.eventFolder, [path]);
  try {
    const dir = await quarantineToOrphaned(run.handle, [path], reason, folder);
    run.quarantined.push(join(dir, basename(path)));
  } catch (err) {
    /* A vanished file is not a refusal: `settlePart` re-probes it. */
    if (isMissing(err)) throw err;
    throw new TakeMoveStepError(slugOfMove(run, move), err);
  }
}

function lostPartOf(move: PartMove): LostPart {
  const ref: TakePartRef =
    move.part === 'audio' ? { part: move.part, ext: move.ext } : { part: move.part };
  return { ...ref, take: move.take, basenames: [basename(move.from), basename(move.to)] };
}

function recordLost(run: PartRun, move: PartMove, why: string): void {
  const lost = lostPartOf(move);
  run.lost.push(lost);
  console.warn(`[take] ${slugOfMove(run, move)}: lost ${lost.basenames.join(' / ')} (${why})`);
}

/* Whether the journal already holds the "neither copy" decision for this move. */
function isUndecided(journal: AnyTakeJournal | RelabelJournal, move: PartMove): boolean {
  if (journal.op === 'relabel') return false;
  const names = lostPartOf(move).basenames.join('/');
  return journal.lost.some(
    (l) => l.undecided && l.take === move.take && l.basenames.join('/') === names,
  );
}

/* E15: neither copy may stay live, so the take is never mixed. The decision is
   written to the journal BEFORE the first move: after one quarantine the other
   copy looks like an ordinary part still to be renamed. The target goes first:
   in a rollback it is the live name, the one a player or ffmpeg holds. */
async function dropUndecided(run: PartRun, move: PartMove): Promise<void> {
  /* Every relabel move has a journal-unique side, so it never meets two copies it
     cannot tell apart. */
  if (run.journal.op === 'relabel') throw new Error('[take] a relabel part cannot be undecided');
  const why = 'two copies the journal cannot tell apart';
  if (!isUndecided(run.journal, move)) {
    run.journal.lost.push({ ...lostPartOf(move), undecided: true });
    await writeTakeJournal(run.handle, run.journal.chapter.slug, run.journal);
  }
  for (const path of [move.to, move.from]) {
    if (await isPresent(path)) await quarantineCopy(run, move, path, `replay: ${why}`);
  }
  recordLost(run, move, why);
}

/* Act on a part's row short of the rename itself; `true` when it is still to be
   renamed. */
async function takeRow(run: PartRun, move: PartMove, probe: PartProbe): Promise<boolean> {
  if (isUndecided(run.journal, move)) {
    await dropUndecided(run, move);
    return false;
  }
  switch (decidePartRow(probe, move, run.journal)) {
    case 'rename':
      return true;
    case 'done':
      return false;
    case 'absent':
      recordLost(run, move, 'absent under both names at every probe');
      return false;
    case 'foreign-source':
      await quarantineCopy(run, move, move.from, 'replay: the part had already moved');
      return false;
    case 'foreign-target':
      await quarantineCopy(run, move, move.to, 'replay: the slug name was refilled');
      return true;
    case 'two-slug-names': {
      const ours = await decideTwoSlugNames(move);
      if (ours) {
        const foreign = ours === 'source' ? move.to : move.from;
        await quarantineCopy(run, move, foreign, 'replay: not the copy the journal moves');
        return ours === 'source';
      }
      await dropUndecided(run, move);
      return false;
    }
  }
}

/* `takeRow`, where a file that vanishes under the decision (ENOENT) is re-probed
   on the schedule and takes the row it then has. */
async function settlePart(run: PartRun, move: PartMove, probe: PartProbe): Promise<boolean> {
  try {
    return await takeRow(run, move, probe);
  } catch (err) {
    if (!isMissing(err)) throw err;
  }
  const [again] = await probeParts([move], run.sleep);
  try {
    return await takeRow(run, move, again);
  } catch (err) {
    if (!isMissing(err)) throw err;
    throw new TakeMoveStepError(slugOfMove(run, move), err);
  }
}

/* Rename one decided part. A target refilled since the decision is decided again,
   never overwritten. ENOENT never blocks a slug: both names are re-probed on the
   schedule and the part takes the matching row. A part that is still to be
   renamed and answers ENOENT a second time is a refused rename. */
async function renamePart(run: PartRun, move: PartMove): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    const now = await probePart(move);
    if (now.target && !(await settlePart(run, move, now))) return;
    try {
      await renameWithRetry(move.from, move.to);
      return;
    } catch (err) {
      if (!isMissing(err) || attempt > 0) {
        throw new TakeMoveStepError(slugOfMove(run, move), err);
      }
    }
    const [again] = await probeParts([move], run.sleep);
    if (!(await settlePart(run, move, again))) return;
  }
}

/** Run one step of `journal`: decide every part of `moves` (quarantining any
    foreign copy), then rename the ones still to move, in the order given (audio
    first), under the caller's book-op.

    Returns the parts lost, for the caller to record in the journal, and where
    each quarantined copy now is. Throws `TakeMoveStepError` when the OS refuses
    a rename; a probe or a comparison read that fails throws its own error. */
export async function applyPartMoves(
  handle: AnyBookHandle,
  journal: AnyTakeJournal | RelabelJournal,
  moves: PartMove[],
  opts: { sleep?: (ms: number) => Promise<void> } = {},
): Promise<{ lost: LostPart[]; quarantined: string[] }> {
  assertHeld(handle, 'applyPartMoves');
  return runPartMoves(newPartRun(handle, journal, opts), moves);
}

/* Where a step quarantines: a drop or relabel journal's `foreign/` inside the
   folder it recorded (R11-3), a relabel journal without one in today's folder. */
function newPartRun(
  handle: AnyBookHandle,
  journal: AnyTakeJournal | RelabelJournal,
  opts: { sleep?: (ms: number) => Promise<void> },
): PartRun {
  const recorded = journal.op === 'drop' || journal.op === 'relabel' ? journal.eventFolder : undefined;
  return {
    handle,
    journal,
    sleep: opts.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
    eventFolder: recorded ? `${recorded}/foreign` : `${isoDateUtc()}-${journal.jid}`,
    lost: [],
    quarantined: [],
  };
}

async function runPartMoves(
  run: PartRun,
  moves: PartMove[],
): Promise<{ lost: LostPart[]; quarantined: string[] }> {
  const probes = await probeParts(moves, run.sleep);
  const toRename: PartMove[] = [];
  for (const [i, move] of moves.entries()) {
    if (await settlePart(run, move, probes[i])) toRename.push(move);
  }
  for (const move of toRename) await renamePart(run, move);
  return { lost: run.lost, quarantined: run.quarantined };
}

/* ------------------------------------------------------------------ *
 * Replay: a slug's journals (§5.A "Journal rules": direction, chains;
 * Ownership's unparseable rule, R6-3)
 *
 * A commit or `replace` journal before `installed` rolls back; from
 * `installed` on it rolls forward. No replay installs forward (R10-1). A
 * restore (and promotion) journal rolls back at `discard-live` and forward from
 * `promote`; an accept journal rolls back at `discard-prev` and forward from
 * `installed`, and a drop journal at `discard` and from `installed` (E18).
 * ------------------------------------------------------------------ */

/** What one replay of a slug did. `gone`: no file of the journal that was in
    charge is left in `audio/`. A superseding journal that rolled back leaves the
    journals it named as leftovers: the next replay takes the one then in charge.
    `restored`: a restore journal rolled forward, so the previous take it names is
    live now. `parked`: the replay rolled forward but a later step failed (`error`, the
    first); the caller raises it. */
export type ReplayOutcome =
  | { result: 'none' | 'rolled-back' | 'rolled-forward'; gone: true; restored?: true }
  | { result: 'parked'; gone: boolean; error: unknown };

/** More than one journal claims a slug (E10), which book-op should make
    impossible. No journal in charge was replayed;
    `quarantineConflictingJournals` clears it. */
export class TakeJournalConflictError extends Error {
  readonly slug: string;

  constructor(slug: string, count: number) {
    super(`[take] ${slug}: ${count} take journals claim this chapter`);
    this.name = 'TakeJournalConflictError';
    this.slug = slug;
  }
}

interface FoundJournal {
  path: string;
  journal: AnyTakeJournal;
}

/* Read EVERY journal of a slug before any is acted on (R9-3): which one is in
   charge depends on what the others name, so a read that fails throws here. */
async function readSlugJournals(
  refs: readonly TakeJournalRef[],
): Promise<{ found: FoundJournal[]; unparseable: Array<TakeJournalRef & { reason: string }> }> {
  const found: FoundJournal[] = [];
  const unparseable: Array<TakeJournalRef & { reason: string }> = [];
  for (const ref of refs) {
    const read = await readTakeJournal(ref.path);
    if (read.kind === 'ok') found.push({ path: ref.path, journal: read.journal });
    else unparseable.push({ ...ref, reason: read.reason });
  }
  return { found, unparseable };
}

/* The journals no other one names. Journals that only name each other all claim
   the slug. */
function journalsInCharge(found: readonly FoundJournal[]): readonly FoundJournal[] {
  const named = new Set(
    found.flatMap(({ journal }) => (isCommitShaped(journal) ? journal.supersedes.map((s) => s.jid) : [])),
  );
  const free = found.filter(({ journal }) => !named.has(journal.jid));
  return free.length > 0 ? free : found;
}

/* Move `files`, then the journals that name them, into one event folder. The
   journals go LAST, so a refused move leaves them to be found again, and under
   `book`, as every removal of a journal does (R7-1). */
async function quarantineJournals(
  handle: AnyBookHandle,
  slug: string,
  journalPaths: string[],
  files: string[],
  eventFolder: string,
  reason: string,
): Promise<string> {
  const folder = freeEventFolder(audioDir(handle.bookDir), eventFolder, [...files, ...journalPaths]);
  try {
    if (files.length > 0) await quarantineToOrphaned(handle, files, reason, folder);
    return await withBookLock(bookLockKeyFor(handle), () =>
      quarantineToOrphaned(handle, journalPaths, reason, folder),
    );
  } catch (err) {
    if (isMissing(err)) throw err;
    throw new TakeMoveStepError(slug, err);
  }
}

/* Whether the file at `path` is the copy the journal recorded as `part` of the
   take `takeId`: by the id it carries, then by size (E15). A missing file is
   not. */
async function isRecordedCopy(path: string, part: TakeJournalPart, takeId: string | null): Promise<boolean> {
  if (!(await isPresent(path))) return false;
  if (takeId && (part.part === 'segments' || part.part === 'embeddings')) {
    const carried = takeIdOf(await readJsonTolerant<{ takeId?: unknown }>(path));
    if (carried !== null && carried !== takeId) return false;
  }
  return (await stat(path)).size === part.size;
}

/* The live parts that are back at their live names already: the commit's own
   rollback, or an earlier replay, got that far before it stopped, and the
   journal's phase does not say so. They must not be rolled back again: what now
   sits at `.previous.*` is the old previous take, and the live copy is not an
   install to undo.

   A part is back when its live name holds the recorded copy and its aside name
   is empty, or holds the old previous part again (that part's discard name is
   empty). A copy that could also be the installed new part (its `.next-*` name
   is empty and it matches the staged record too) does not count as back. */
async function restoredLiveParts(root: string, journal: TakeJournal): Promise<Set<StagedSuffix>> {
  const { slug } = journal.chapter;
  const restored = new Set<StagedSuffix>();
  for (const part of journal.parts.live) {
    const suffix = partSuffix(part);
    const live = slugPartPath(root, slug, 'live', part);
    if (!(await isRecordedCopy(live, part, journal.liveTakeId))) continue;
    const previousIsBack =
      journal.preserved &&
      journal.parts.previous.some((p) => partSuffix(p) === suffix) &&
      !(await isPresent(discardPath(root, slug, journal.jid, 'prev', suffix)));
    if (!previousIsBack && (await isPresent(asidePath(root, journal, part)))) continue;
    const staged = journal.parts.staged.find((p) => partSuffix(p) === suffix);
    const mayBeInstalled =
      staged !== undefined &&
      !(await isPresent(stagedPartPath(root, slug, journal.newTakeId, suffix))) &&
      (await isRecordedCopy(live, staged, journal.newTakeId));
    if (!mayBeInstalled) restored.add(suffix);
  }
  return restored;
}

/* The undo of step 6's leftover-audio move: back from `.discard-<jid>.stale.*`.
   The journal lists no such part, so its size is the file's own. */
async function staleAudioMoves(root: string, journal: TakeJournal): Promise<PartMove[]> {
  const { slug } = journal.chapter;
  const moves: PartMove[] = [];
  for (const ext of CHAPTER_AUDIO_EXTS) {
    const from = discardPath(root, slug, journal.jid, 'stale', ext);
    if (!(await isPresent(from))) continue;
    const part = await sizedPart({ part: 'audio', ext }, from);
    const to = liveAudioPath(root, slug, ext);
    moves.push({ ...part, take: 'live', takeId: journal.liveTakeId, from, to });
  }
  return moves;
}

/* One step of renames (an undo step, or a restore's `promote`), its lost parts
   recorded in the journal (R8-1), each once. */
async function undoStep(handle: AnyBookHandle, journal: AnyTakeJournal, moves: PartMove[]): Promise<void> {
  const { lost } = await applyPartMoves(handle, journal, moves);
  const key = (l: LostPart) => `${l.take}:${partSuffix(l)}`;
  const known = new Set(journal.lost.map(key));
  const fresh = lost.filter((l) => !known.has(key(l)));
  if (fresh.length === 0) return;
  journal.lost.push(...fresh);
  await writeTakeJournal(handle, journal.chapter.slug, journal);
}

/* Record that undo step `step` finished (rework 2, #5005), in the journal and
   before the next step starts. `discard`'s takeBack refills `.previous.*` with
   the old previous take again; a later replay that re-ran `preserve` would take
   that copy for the live part's aside and rename or quarantine it. A step that
   was interrupted part-way records nothing: its rows are safe to take again,
   because only the completion of that step itself refills those names. */
async function markUndoDone(
  handle: AnyBookHandle,
  journal: TakeJournal,
  step: TakeJournalUndoStep,
): Promise<void> {
  journal.undoDone = [...(journal.undoDone ?? []), step];
  await writeTakeJournal(handle, journal.chapter.slug, journal);
}

/* Before `installed`: undo the commit's steps in reverse (6: installed parts
   back to `.next-*`; 5: the live take back to live; 4: the old previous take
   back to previous), as far as the journal's phase says each may have started.
   Each undo step is recorded in the journal the moment it returns (`undoDone`,
   rework 2, #5005): a later replay skips the finished steps instead of
   re-deciding a name a later step of the same journal refilled. Then unlink the
   journal, under `book`, and sweep the staged set. */
async function rollBackJournal(handle: AnyBookHandle, journalPath: string, journal: TakeJournal): Promise<void> {
  const root = audioDir(handle.bookDir);
  const { slug } = journal.chapter;
  const { phase, parts, newTakeId } = journal;
  const restored = phase === 'discard' ? new Set<StagedSuffix>() : await restoredLiveParts(root, journal);
  const notRestored = (part: TakePartRef) => !restored.has(partSuffix(part));
  const undone = new Set(journal.undoDone ?? []);

  if (phase === 'install' && !undone.has('uninstall')) {
    const uninstall = parts.staged.filter(notRestored).map(
      (part): PartMove => ({
        ...part,
        take: 'staged',
        takeId: newTakeId,
        from: slugPartPath(root, slug, 'live', part),
        to: stagedPartPath(root, slug, newTakeId, partSuffix(part)),
      }),
    );
    await undoStep(handle, journal, [...(await staleAudioMoves(root, journal)), ...uninstall]);
    await markUndoDone(handle, journal, 'uninstall');
  }
  if (phase !== 'discard' && !undone.has('preserve')) {
    const bringBack = parts.live.filter(notRestored).map(
      (part): PartMove => ({
        ...part,
        take: 'live',
        takeId: journal.liveTakeId,
        from: asidePath(root, journal, part),
        to: slugPartPath(root, slug, 'live', part),
      }),
    );
    await undoStep(handle, journal, bringBack);
    await markUndoDone(handle, journal, 'preserve');
  }
  if (!journal.keepPrevious && !undone.has('discard')) {
    const takeBack = parts.previous.map(
      (part): PartMove => ({
        ...part,
        take: 'previous',
        takeId: journal.prevTakeId,
        from: discardPath(root, slug, journal.jid, 'prev', partSuffix(part)),
        to: slugPartPath(root, slug, 'previous', part),
      }),
    );
    await undoStep(handle, journal, takeBack);
    await markUndoDone(handle, journal, 'discard');
  }
  await unlinkTakeJournal(handle, journalPath);
  /* No journal names the staged set now: what cannot be removed here is the
     sweep's. */
  try {
    const left = await unlinkEach(await pathsStartingWith(root, `${slug}.next-${newTakeId}.`));
    for (const failure of left) console.warn(`[take] staged part removal failed for ${slug}: ${failure.message}`);
  } catch (err) {
    console.warn(`[take] staged part removal failed for ${slug}:`, err);
  }
}

const audioLast = (list: readonly TakeJournalPart[]): TakeJournalPart[] =>
  [...list].sort((a, b) => Number(a.part === 'audio') - Number(b.part === 'audio'));

const audioFirst = (list: readonly TakeJournalPart[]): TakeJournalPart[] =>
  [...list].sort((a, b) => Number(b.part === 'audio') - Number(a.part === 'audio'));

/* The rollback of a restore's `discard-live` or an accept's `discard-prev`: every
   part moves from its discard name back to its slug name, the audio last, so the
   take reads as present only once it is whole. Then the journal goes. */
async function rollBackDiscard(
  handle: AnyBookHandle,
  journal: RestoreTakeJournal | AcceptTakeJournal,
  journalPath: string,
): Promise<ReplayOutcome> {
  const root = audioDir(handle.bookDir);
  const { slug } = journal.chapter;
  const [take, takeId, role, list] =
    journal.op === 'restore'
      ? (['live', journal.liveTakeId, 'live', journal.parts.live] as const)
      : (['previous', journal.prevTakeId, 'prev', journal.parts.previous] as const);
  await undoStep(
    handle,
    journal,
    audioLast(list).map(
      (part): PartMove => ({
        ...part,
        take,
        takeId,
        from: discardPath(root, slug, journal.jid, role, partSuffix(part)),
        to: slugPartPath(root, slug, take, part),
      }),
    ),
  );
  await unlinkTakeJournal(handle, journalPath);
  return { result: 'rolled-back', gone: true };
}

const forwardOutcome = (gone: boolean, parked: readonly unknown[], restored = false): ReplayOutcome =>
  parked.length > 0
    ? { result: 'parked', gone, error: parked[0] }
    : { result: 'rolled-forward', gone: true, ...(restored ? { restored: true as const } : {}) };

const parker = (slug: string, parked: unknown[]) => (err: unknown): void => {
  console.warn(`[take] ${slug}: the replay rolled forward; a later step failed:`, err);
  parked.push(err);
};

/* A restore or promotion journal (§5.A "Reject"). Back at `discard-live`; from
   `promote` on, forward: finish the promote renames (audio first; a part at both
   slug names by E15), stamp the restored take, drop a promotion's pending entry,
   then clean up. A failed stamp or drop is parked: the discard set still goes,
   and the journal stays at `stamp`. */
async function replayRestore(
  handle: AnyBookHandle,
  journal: RestoreTakeJournal,
  journalPath: string,
): Promise<ReplayOutcome> {
  if (journal.phase === 'discard-live') return rollBackDiscard(handle, journal, journalPath);
  const root = audioDir(handle.bookDir);
  const { slug } = journal.chapter;
  if (journal.phase === 'promote') {
    await undoStep(
      handle,
      journal,
      audioFirst(journal.parts.previous).map(
        (part): PartMove => ({
          ...part,
          take: 'previous',
          takeId: journal.prevTakeId,
          from: slugPartPath(root, slug, 'previous', part),
          to: slugPartPath(root, slug, 'live', part),
        }),
      ),
    );
    journal.phase = 'stamp';
    await writeTakeJournal(handle, slug, journal);
  }
  const { gone, parked } = await finishRestoredTake(handle, journal, journalPath);
  return forwardOutcome(gone, parked, true);
}

/* The `stamp` (for a promotion, with its `dropEntry`) and `cleanup` of a
   restore whose previous take is live, for `restoreTake` and for its replay:
   every step runs, and what failed is returned, first first, for the caller to
   raise last. */
async function finishRestoredTake(
  handle: AnyBookHandle,
  journal: RestoreTakeJournal,
  journalPath: string,
): Promise<{ gone: boolean; parked: unknown[] }> {
  const { slug } = journal.chapter;
  const parked: unknown[] = [];
  const park = (err: unknown): void => {
    console.warn(`[take] ${slug}: the previous take is restored; a later step failed:`, err);
    parked.push(err);
  };
  let recorded = true;
  if (journal.phase === 'stamp') {
    /* Never a new decode (R7-7). A previous take with no segments takes the
       journalled length, and a failed decode clears `duration`; one whose
       segments have since been lost keeps `duration`. A segments file that
       was unparseable when the journal was written is no index (an older
       journal without the mark falls back to its listed parts). */
    const indexed = !journal.previousUnindexed && journal.parts.previous.some((p) => p.part === 'segments');
    const unindexedDuration =
      journal.restoredDurationSec !== null
        ? formatDuration(journal.restoredDurationSec)
        : indexed
          ? undefined
          : '';
    try {
      await stampStateFromLiveTake(handle, slug, { takeChanged: true, unindexedDuration });
    } catch (err) {
      park(err);
      recorded = false;
    }
    /* `dropEntry` (R6-8): a promotion changed which take is live, so the pending
       entry no longer pairs the live and previous takes, except one with no stamps
       at all (it pairs nothing; Accept records it, owner decision 2026-12-05). It
       is dropped even when the stamp failed. A failed drop keeps the journal at `stamp`, so the next
       replay drops it. Reject's own restore keeps the entry: its `rejected`
       record removes it. */
    if (journal.promotion) {
      try {
        const chapters = await chapterRefs(handle.bookDir, journal.chapter);
        await dropPendingForChapter(handle.bookDir, chapters, journal.chapter.id, { keepUnstamped: true });
      } catch (err) {
        park(err);
        recorded = false;
      }
    }
  }
  const gone = await cleanUpJournal(handle, journal, journalPath, recorded, park);
  return { gone, parked };
}

/* An accept journal (§5.A "Accept"; E18, R11-1). Back at `discard-prev`; from
   `installed` on, forward: record `accepted`, then clean up. A failed record
   throws with nothing unlinked (E12: block and retry). */
async function replayAccept(
  handle: AnyBookHandle,
  journal: AcceptTakeJournal,
  journalPath: string,
): Promise<ReplayOutcome> {
  if (journal.phase === 'discard-prev') return rollBackDiscard(handle, journal, journalPath);
  if (journal.phase !== 'cleanup') {
    const { bookDir } = handle;
    const chapters = await chapterRefs(bookDir, journal.chapter);
    await commitRevisionOp(bookDir, chapters, 'accept', journal.revisionId, journal.selection);
  }
  const parked: unknown[] = [];
  const gone = await cleanUpJournal(handle, journal, journalPath, true, parker(journal.chapter.slug, parked));
  return forwardOutcome(gone, parked);
}

/* Where a drop moves `part` (§5.A "Exclude", the `discard` row): the discard
   set, or, for the previous take when it is the only copy (OD6, F16), the event
   folder the journal RECORDED, never one dated today (R11-2). */
function dropTargetPath(
  root: string,
  journal: DropTakeJournal,
  take: 'live' | 'previous',
  part: TakePartRef,
): string {
  const { slug } = journal.chapter;
  if (take === 'previous' && journal.onlyCopy) {
    return join(root, '.orphaned', journal.eventFolder, basename(slugPartPath(root, slug, take, part)));
  }
  return discardPath(root, slug, journal.jid, take === 'live' ? 'live' : 'prev', partSuffix(part));
}

/* The drop journal's `discard` row of the phase table (E18): every part moves
   back to its slug name, each take's audio last, and a foreign copy found there
   goes to `<eventFolder>/foreign/` (R11-3). Then the journal goes, under `book`
   (R7-1). The chapter is not excluded and its take fields are unchanged. */
async function rollBackDrop(
  handle: AnyBookHandle,
  journal: DropTakeJournal,
  journalPath: string,
): Promise<ReplayOutcome> {
  const root = audioDir(handle.bookDir);
  const { slug } = journal.chapter;
  const moves = (['live', 'previous'] as const).flatMap((take) =>
    audioLast(journal.parts[take]).map(
      (part): PartMove => ({
        ...part,
        take,
        /* One side of every move is journal-unique, so no id is ever compared. */
        takeId: null,
        from: dropTargetPath(root, journal, take, part),
        to: slugPartPath(root, slug, take, part),
      }),
    ),
  );
  await undoStep(handle, journal, moves);
  await unlinkTakeJournal(handle, journalPath);
  return { result: 'rolled-back', gone: true };
}

/* The chapter a drop journal is about. A restructure reissues slugs and ids (a
   reorder, a rename, the prune), so a journal that recorded the chapter's
   `uuid` finds it by that alone: another chapter that now holds the slug or id
   is not it. An older journal with no uuid falls back to its slug. A merge or a
   split is NOT covered: the survivor keeps the first member's uuid, so its
   restructure settles the members' drop journals first (`settleRestructureSlugs`). */
function isDroppedChapter(chapter: DropTakeJournal['chapter'], c: { slug: string; uuid?: string }): boolean {
  return chapter.uuid ? c.uuid === chapter.uuid : c.slug === chapter.slug;
}

/* The drop journal's `state` row: "the one `state.json` write that sets
   `excluded: true` and clears `TAKE_STATE_FIELDS`". A chapter the state no
   longer holds (by `isDroppedChapter`) has nothing to write. */
async function excludeDroppedChapter(handle: AnyBookHandle, dropped: DropTakeJournal['chapter']): Promise<void> {
  let written: { manuscriptId?: string; chapterId: number } | null = null;
  await updateHandleState(handle, (state) => {
    const idx = state.chapters.findIndex((c) => isDroppedChapter(dropped, c as { slug: string; uuid?: string }));
    if (idx < 0) return null;
    const chapter: Record<string, unknown> = { ...state.chapters[idx], excluded: true };
    for (const field of TAKE_STATE_FIELDS) delete chapter[field];
    const chapters = state.chapters.slice();
    chapters[idx] = chapter as unknown as (typeof chapters)[number];
    written = { manuscriptId: state.manuscriptId, chapterId: state.chapters[idx].id };
    return { ...state, chapters, updatedAt: new Date().toISOString() };
  });
  /* The exclude route's `propagate()`: analysis reads `chapterHints[].excluded` from the live
     record, and a restructure builds its hints from it, so the record follows the write.
     Replaced, never mutated in place (only `putManuscript` and `removeManuscript` move the
     version, #3703). A cold record is evicted instead, so a hydrate that read state.json
     before this write re-reads rather than caching the old `excluded` (#5439). */
  const w = written as { manuscriptId?: string; chapterId: number } | null;
  const rec = w?.manuscriptId ? getManuscript(w.manuscriptId) : undefined;
  if (w && rec) {
    putManuscript({
      ...rec,
      chapterHints: rec.chapterHints.map((h) => (h.id === w.chapterId ? { ...h, excluded: true } : h)),
    });
  } else if (w?.manuscriptId) {
    removeManuscript(w.manuscriptId);
  }
}

/* The drop's pending entry drop, whatever the entry's stamps (OD6). The list
   leaves this chapter out, so the store does not screen its entry against the
   chapter's stamps: the state write has just cleared `audioRenderedAt`, and a
   stamped entry screened against that reads as stale, is left out of the loaded
   file and so is never removed. */
async function dropChapterEntry(handle: AnyBookHandle, chapter: DropTakeJournal['chapter']): Promise<void> {
  const chapters = await chapterRefs(handle.bookDir, chapter);
  /* The id the chapter holds NOW: a reorder may have given its old id to another
     chapter, whose entry is not this drop's to remove. */
  const held = chapter.uuid ? chapters.find((c) => c.uuid === chapter.uuid) : undefined;
  if (chapter.uuid && !held) return;
  const id = held ? held.id : chapter.id;
  const others = chapters.filter((c) => c.id !== id);
  await dropPendingForChapter(handle.bookDir, others, id);
}

/* A drop whose moves have all landed, from the first step its journal owes, for
   `dropAllTakes` and for its replay: the `state.json` write, the pending entry
   drop, then clean up, which leaves the only copy in `.orphaned/`. Every step
   runs and what failed is returned, first first, for the caller to raise last:
   the discard set still goes, and the journal stays at the first step owed. */
async function finishDroppedTake(
  handle: AnyBookHandle,
  journal: DropTakeJournal,
  journalPath: string,
): Promise<{ gone: boolean; parked: unknown[] }> {
  const { slug } = journal.chapter;
  const parked: unknown[] = [];
  const park = (err: unknown): void => {
    console.warn(`[take] ${slug}: the takes are dropped; a later step failed:`, err);
    parked.push(err);
  };
  let recorded = true;
  if (journal.phase === 'installed' || journal.phase === 'state') {
    try {
      await excludeDroppedChapter(handle, journal.chapter);
      journal.phase = 'dropEntry';
      await writeTakeJournal(handle, slug, journal);
    } catch (err) {
      park(err);
      recorded = false;
    }
  }
  if (journal.phase !== 'cleanup') {
    try {
      await dropChapterEntry(handle, journal.chapter);
    } catch (err) {
      park(err);
      recorded = false;
    }
  }
  const gone = await cleanUpJournal(handle, journal, journalPath, recorded, park);
  return { gone, parked };
}

/* A drop journal (§5.A "Exclude"; E18, R11-1). Back at `discard`; from
   `installed` on, forward (`finishDroppedTake`). */
/* Lock order: book-op -> book -> state-json (the state write); book-op -> revisions (the entry drop); never nested. */
async function replayDrop(
  handle: AnyBookHandle,
  journal: DropTakeJournal,
  journalPath: string,
): Promise<ReplayOutcome> {
  if (journal.phase === 'discard') return rollBackDrop(handle, journal, journalPath);
  const { gone, parked } = await finishDroppedTake(handle, journal, journalPath);
  return forwardOutcome(gone, parked);
}

/** EXCLUDE - both takes go (§5.A "Exclude"; OD6, F16), inside the caller's
    `withBookOp` span. It settles the slug itself and NEVER promotes (§4.2), so a
    previous take that is the only copy is quarantined, not restored and not
    deleted. Every other part is discarded, live sidecars with no live audio
    included: the `promote: false` settle skips the step that would quarantine
    them. Journalled: `discard` -> `installed` -> `state` -> `dropEntry` ->
    `cleanup`; with no take part on disk there is no journal.

    'gone' when `state.json` holds no chapter with this id and slug; nothing is
    then written for it. A settle's error propagates unchanged. A failure before
    `installed` moves the parts back and throws; a rollback that cannot finish
    leaves the journal for the next `reconcileSlug`. From then on every step
    runs, and the first parked error is thrown with the journal kept. */
/* Lock order: book-op -> book -> state-json (the state write); book-op -> revisions (the entry drop); book (the journal unlink, R7-1); never nested. */
export async function dropAllTakes(
  handle: AnyBookHandle,
  slug: string,
  chapterId: number,
): Promise<'dropped' | 'gone'> {
  assertHeld(handle, 'dropAllTakes');
  await reconcileBook(handle, await listTakeJournals(handle), { touches: [slug] });
  await reconcileSlug(handle, slug, { promote: false, listing: await listTakeJournals(handle) });

  const state = await readBookStateOrThrow(handle.bookDir);
  const found = state?.chapters.find((c) => c.id === chapterId && c.slug === slug) as
    | { uuid?: string }
    | undefined;
  if (!found) return 'gone';
  const chapter = { id: chapterId, slug, ...(found.uuid ? { uuid: found.uuid } : {}) };

  const root = audioDir(handle.bookDir);
  const parts = {
    live: await probeSlugParts(root, slug, 'live', { everyLiveAudio: true }),
    previous: await probeSlugParts(root, slug, 'previous'),
  };

  if (parts.live.length === 0 && parts.previous.length === 0) {
    const parked: unknown[] = [];
    const park = (err: unknown): void => {
      console.warn(`[take] ${slug}: excluding a chapter with no take; a step failed:`, err);
      parked.push(err);
    };
    await excludeDroppedChapter(handle, chapter).catch(park);
    await dropChapterEntry(handle, chapter).catch(park);
    if (parked.length > 0) throw parked[0];
    return 'dropped';
  }

  const jid = mintJournalId();
  const journal: DropTakeJournal = {
    op: 'drop',
    jid,
    phase: 'discard',
    chapter,
    eventFolder: `${isoDateUtc()}-${jid}`,
    onlyCopy: !chapterAudioExists(root, slug) && hasPreviousAudio(root, slug),
    parts,
    lost: [],
  };
  const journalPath = await writeTakeJournal(handle, slug, journal);

  const done: Move[] = [];
  try {
    if (journal.onlyCopy) await makeEventDir(root, journal.eventFolder);
    for (const role of ['live', 'previous'] as const) {
      /* Each list has the audio first (E18). */
      for (const ref of journal.parts[role]) {
        await moveStep(slug, slugPartPath(root, slug, role, ref), dropTargetPath(root, journal, role, ref), done);
      }
    }
    journal.phase = 'installed';
    await writeTakeJournal(handle, slug, journal);
  } catch (err) {
    try {
      for (const { from, to } of [...done].reverse()) await moveRefusing(to, from, []);
      await unlinkTakeJournal(handle, journalPath);
    } catch (rollbackErr) {
      console.error(`[take] ${slug}: rollback failed; the journal is left for the next reconcile:`, rollbackErr);
    }
    throw err;
  }

  const { parked } = await finishDroppedTake(handle, journal, journalPath);
  if (parked.length > 0) throw parked[0];
  return 'dropped';
}

/* A commit or `replace` journal: back before `installed`, forward from it. */
async function replayCommit(
  handle: AnyBookHandle,
  journal: TakeJournal,
  journalPath: string,
): Promise<ReplayOutcome> {
  if (!isCommittedPhase(journal.phase)) {
    await rollBackJournal(handle, journalPath, journal);
    return { result: 'rolled-back', gone: true };
  }
  const { gone, parked } = await finishInstalledTake(handle, journal, journalPath);
  return forwardOutcome(gone, parked);
}

/** Replay `slug`'s leftover journals from `listing`, under the caller's book-op.
    Every journal is read first; an unparseable one is quarantined with its
    discards and then counts as absent (R6-3). The one no other names is in
    charge, and only it is replayed, in its `op`'s direction (the section note
    above). Decodes nothing.

    Throws, with the journal in charge kept: a journal read's own error;
    `TakeJournalConflictError`; `TakeMoveStepError` for a rename the OS refused;
    any other error of a rollback or promote step, or of an accept's record. */
export async function replaySlugJournals(
  handle: AnyBookHandle,
  slug: string,
  listing: TakeJournalListing,
): Promise<ReplayOutcome> {
  assertHeld(handle, 'replaySlugJournals');
  const root = audioDir(handle.bookDir);
  const { found, unparseable } = await readSlugJournals(listing.journals.get(slug) ?? []);
  for (const { jid, path, reason } of unparseable) {
    /* Its `.next-*` set cannot be known from the file: the sweep's. */
    await quarantineJournals(
      handle,
      slug,
      [path],
      await pathsStartingWith(root, discardPrefix(slug, jid)),
      `${isoDateUtc()}-${jid}`,
      `replay: unparseable take journal (${reason})`,
    );
  }
  if (found.length === 0) return { result: 'none', gone: true };
  const claiming = journalsInCharge(found);
  if (claiming.length > 1) throw new TakeJournalConflictError(slug, claiming.length);
  const [{ path, journal }] = claiming;
  switch (journal.op) {
    case 'commit':
    case 'replace':
      return replayCommit(handle, journal, path);
    case 'restore':
      return replayRestore(handle, journal, path);
    case 'accept':
      return replayAccept(handle, journal, path);
    case 'drop':
      return replayDrop(handle, journal, path);
  }
}

/** The fsck's way out of a `TakeJournalConflictError`: move every journal that
    claims `slug`, with the discards and staged parts it names, into ONE
    `.orphaned/` event folder (no jid orders them, so none is preferred). The
    live take stays where it is. Returns the folder, or `null` when fewer than
    two journals claim the slug, and then nothing moves. */
export async function quarantineConflictingJournals(
  handle: AnyBookHandle,
  slug: string,
): Promise<string | null> {
  assertHeld(handle, 'quarantineConflictingJournals');
  const root = audioDir(handle.bookDir);
  const { journals } = await listTakeJournals(handle);
  const { found } = await readSlugJournals(journals.get(slug) ?? []);
  const claiming = journalsInCharge(found);
  if (claiming.length < 2) return null;
  const files = new Set<string>();
  for (const { journal } of claiming) {
    const staged = isCommitShaped(journal) ? [`${slug}.next-${journal.newTakeId}.`] : [];
    for (const prefix of [discardPrefix(slug, journal.jid), ...staged]) {
      for (const path of await pathsStartingWith(root, prefix)) files.add(path);
    }
  }
  return quarantineJournals(
    handle,
    slug,
    claiming.map((j) => j.path),
    [...files],
    `${isoDateUtc()}-${mintTakeId()}`,
    `${claiming.length} take journals claim ${slug}`,
  );
}

/* ------------------------------------------------------------------ *
 * The sweep (§5.A "Sweep (D4)"; owner scope addition of 2026-11-19)
 *
 * What a crash, or a hand outside the protocol, leaves in `audio/`. A temp file
 * and a staged part are never the user's audio and are unlinked. Everything else
 * moves to `.orphaned/` and is never unlinked.
 * ------------------------------------------------------------------ */

/* `*.tmp-<pid>-<ts>` (#4167), with `writeJsonAtomic`'s counter and random tail. */
const TMP_LEFTOVER_RE = /\.tmp-\d+-\d+(?:-\d+-[0-9a-f]+)?$/;
const DISCARD_NAME_RE = /^(.+)\.discard-[a-z2-7]{16}\./;
/* Longest first, so `.previous.mp3` is not read as `.mp3` of `<slug>.previous`. */
const SUFFIXES_LONGEST_FIRST = [...TAKE_SUFFIXES].sort((a, b) => b.length - a.length);

/* The slug a leftover name belongs to, or `null` for a name no take writer
   leaves. The whole slug is matched, so `ch-1` never claims `ch-10`'s files. */
function leftoverSlug(name: string): string | null {
  const tagged =
    parseStagedName(name)?.slug ??
    DISCARD_NAME_RE.exec(name)?.[1] ??
    RELABEL_TEMP_NAME_RE.exec(name)?.[1];
  if (tagged !== undefined) return tagged;
  const base = name.replace(TMP_LEFTOVER_RE, '').replace(/\.stale$/, '');
  const journal = parseTakeJournalName(base);
  if (journal) return journal.slug;
  const suffix = SUFFIXES_LONGEST_FIRST.find((s) => base.endsWith(`.${s}`));
  return suffix ? base.slice(0, -(suffix.length + 1)) : null;
}

const isLiveStaged = (name: string): boolean => {
  const staged = parseStagedName(name);
  return staged !== null && liveStaging.has(staged.takeId);
};

/** Every slug that may have something to sweep in `audio/`, whether or not
    `state.json` still lists it, under the caller's book-op. */
export async function listSweepSlugs(handle: AnyBookHandle): Promise<string[]> {
  assertHeld(handle, 'listSweepSlugs');
  let names: string[];
  try {
    names = await readdir(audioDir(handle.bookDir));
  } catch (err) {
    if (!isMissing(err)) throw err;
    return [];
  }
  const orphanSegments = `.previous.${TAKE_SIDECAR_SUFFIXES.segments}`;
  const markers = ['.tmp-', '.next-', '.discard-', '.relabel-'];
  const slugs = new Set<string>();
  for (const name of names) {
    const candidate =
      name.endsWith('.stale') || name.endsWith(orphanSegments) || markers.some((m) => name.includes(m));
    const slug = candidate ? leftoverSlug(name) : null;
    if (slug) slugs.add(slug);
  }
  return [...slugs].sort();
}

/* The names the sweep unlinks for `slug`: temp files, and staged parts, except
   those of a take this process is still staging or committing. */
function unlinkableLeftovers(slug: string, listing: TakeJournalListing): string[] {
  return [
    ...listing.tmp.filter((n) => TMP_LEFTOVER_RE.test(n)),
    ...listing.next.filter((n) => parseStagedName(n) !== null),
  ].filter((n) => leftoverSlug(n) === slug && !isLiveStaged(n));
}

/* What the present book journals keep out of the sweep: the ids of the valid
   relabel journals (and of any that cannot be read, which names nothing the
   sweep can know), whose `.discard-<jid>.*` files are theirs, and the slugs whose
   `previous.segments.json` a valid one still has to move. A journal that does
   not parse is `reconcileBook`'s to quarantine and keeps nothing. A read error
   keeps the discards and every previous segments file, and never stops the
   sweep. */
async function relabelHeld(
  root: string,
  listing: TakeJournalListing,
): Promise<{ jids: Set<string>; previousSegments: Set<string> | 'any' }> {
  const jids = new Set<string>();
  const previousSegments = new Set<string>();
  let unknown = false;
  for (const name of listing.otherJournals) {
    const jid = parseBookJournalName(name);
    if (!jid) continue;
    try {
      const read = await readRelabelJournal(join(root, name));
      if (read.kind !== 'ok') continue;
      jids.add(jid);
      const listed = [
        ...read.journal.stage.map((s) => ({ slug: s.from, parts: s.parts })),
        ...read.journal.drop,
      ];
      for (const { slug, parts } of listed) {
        if (parts.includes('previous.segments.json')) previousSegments.add(slug);
      }
    } catch (err) {
      console.warn(`[take] sweep could not read book journal ${name}; keeping what it may name:`, err);
      jids.add(jid);
      unknown = true;
    }
  }
  return { jids, previousSegments: unknown ? 'any' : previousSegments };
}

/* The paths the sweep quarantines for `slug`. A discard here has no journal (the
   caller checked that none names the slug, and no present relabel journal owns
   it); a relabel temp name is replay's while its book journal is present. An
   orphan previous segments file (no previous audio of any extension) is probed
   on disk: only ENOENT is "absent", so a held previous take is never taken for
   a missing one; one a relabel journal's `stage` or `drop` still lists is its
   own, whose audio has gone ahead of it. */
async function quarantinableLeftovers(
  root: string,
  slug: string,
  listing: TakeJournalListing,
): Promise<string[]> {
  const held = await relabelHeld(root, listing);
  const paths = [...listing.discard.filter((n) => DISCARD_NAME_RE.test(n)), ...listing.stale]
    .filter((n) => leftoverSlug(n) === slug)
    .filter((n) => !held.jids.has(/\.discard-([a-z2-7]{16})\./.exec(n)?.[1] ?? ''))
    .map((n) => join(root, n));
  for (const name of listing.relabelTemp) {
    const [, owner, jid] = RELABEL_TEMP_NAME_RE.exec(name) ?? [];
    if (owner === slug && !(await isPresent(bookJournalPath(root, jid)))) {
      paths.push(join(root, name));
    }
  }
  const segments = previousPartPath(root, slug, 'segments');
  const heldSegments = held.previousSegments === 'any' || held.previousSegments.has(slug);
  if (!heldSegments && (await isPresent(segments))) {
    const audio = await Promise.all(
      CHAPTER_AUDIO_EXTS.map((ext) => isPresent(previousAudioPath(root, slug, ext))),
    );
    if (!audio.includes(true)) paths.push(segments);
  }
  return paths;
}

/** Whether `name` is a take journal of `slug`, parseable or not. */
export function namesSlugJournal(name: string, slug: string): boolean {
  return name.startsWith(`${slug}.take-journal.`);
}

/** Sweep one slug's leftovers (D4), under the caller's book-op, after its
    replay.

    NOTHING is touched while a journal names the slug: a journal whose replay has
    not finished, or that cannot be read, still needs its parts. Otherwise:
    - `*.tmp-<pid>-<ts>`: unlinked.
    - `.next-<id>.*`: unlinked, unless `id` is in `liveStaging`.
    - `.discard-<jid>.*` (journal-less by now): quarantined, unless a present,
      valid relabel journal `jid` owns it (its `drop` and `stale` discards).
    - a relabel temp name with no book journal: quarantined.
    - `<name>.stale` (a stale live file an earlier release could not remove; no current writer): quarantined.
    - `<slug>.previous.segments.json` with no previous audio: quarantined, unless
      a present relabel journal still has it to move.

    Names come from `listing`; one that has gone since is skipped. One event
    folder per call. The sweep is housekeeping: a probe, unlink or move that
    fails is logged and left for the next sweep, never thrown. */
export async function sweepSlug(
  handle: AnyBookHandle,
  slug: string,
  listing: TakeJournalListing,
): Promise<void> {
  assertHeld(handle, 'sweepSlug');
  const root = audioDir(handle.bookDir);
  const naming = [
    ...(listing.journals.get(slug) ?? []).map((j) => j.path),
    ...listing.otherJournals
      .filter((n) => namesSlugJournal(n, slug))
      .map((n) => join(root, n)),
  ];
  let quarantine: string[];
  try {
    /* On disk, not in the listing: the replay since may have removed it. */
    for (const path of naming) if (await isPresent(path)) return;
    quarantine = await quarantinableLeftovers(root, slug, listing);
  } catch (err) {
    console.warn(`[take] ${slug}: sweep skipped, a file could not be probed:`, err);
    return;
  }
  for (const name of unlinkableLeftovers(slug, listing)) {
    try {
      await unlinkWithRetry(join(root, name));
    } catch (err) {
      console.warn(`[take] sweep could not remove ${name}; left for the next sweep:`, err);
    }
  }
  const eventFolder = `${isoDateUtc()}-${mintTakeId()}`;
  for (const path of quarantine) {
    try {
      if (!(await isPresent(path))) continue;
      await quarantineToOrphaned(handle, [path], 'sweep: no journal names it', eventFolder);
    } catch (err) {
      console.warn(`[take] sweep could not move ${basename(path)}; left for the next sweep:`, err);
    }
  }
}

/* ------------------------------------------------------------------ *
 * The relabel book journal: the file layer (§5.A "Restructure")
 *
 * `.take-journal.relabel.<jid>.json` in `audio/`: the restructure's journalled
 * slug relabel. Nothing writes or replays one yet; `runRelabelGroup` (below)
 * runs its groups and `runRelabelForward` drives them by the cursor.
 * ------------------------------------------------------------------ */

/* In group order; the cursor names the LAST COMPLETED one. */
const RELABEL_CURSORS = [
  'planned',
  'state-landed',
  'stage',
  'drop',
  'clear-stale-previous',
  'land',
  'metadata',
  'cleanup',
] as const;

export type RelabelCursor = (typeof RELABEL_CURSORS)[number];

/** One take moving from `from`, through `temp`, to `to`. `takeId` and
    `prevTakeId` are `null` for a take with no segments. */
export interface RelabelStage {
  from: string;
  to: string;
  /** `<from>.relabel-<jid>-<k>`, `k` this entry's index in `stage`. */
  temp: string;
  takeId: TakeId | null;
  prevTakeId: TakeId | null;
  /** The parts on disk at `from` when the journal is written. */
  parts: TakeSuffix[];
  newChapterId: number;
  newChapterTitle: string;
}

export interface RelabelDrop {
  slug: string;
  parts: TakeSuffix[];
  /** The slug had a previous take and no live one when the journal was written. */
  onlyCopy: boolean;
}

export interface RelabelPartRef {
  slug: string;
  part: TakeSuffix;
}

export interface RelabelJournal {
  op: 'relabel';
  jid: JournalId;
  cursor: RelabelCursor;
  /** `manuscript-hints.json` as it was, its text verbatim; the rollback window's
      only artifact, `null` once dropped. */
  hintsPrior: { existed: true; content: string } | { existed: false; content: null } | null;
  stage: RelabelStage[];
  drop: RelabelDrop[];
  clearStalePrevious: string[];
  /** Indexes into `stage` that `land` has begun (R7-2). */
  landing: number[];
  lost: RelabelPartRef[];
  unreadable: RelabelPartRef[];
  /** `<iso-date>-<jid>`, fixed when the journal is written (R11-2): a replay on
      another day moves a dropped only copy into it, and quarantines foreign
      copies under its `foreign/`. Required once a `drop` entry is an only copy. */
  eventFolder?: string;
}

const isTakeSuffixList = isListOf(isOneOf(TAKE_SUFFIXES));
const isRelabelPartRef = hasShape({ slug: isFileName, part: isOneOf(TAKE_SUFFIXES) });

const RELABEL_JOURNAL_SCHEMA: Record<keyof RelabelJournal, Check> = {
  op: isOneOf(['relabel']),
  jid: isTakeId,
  cursor: isOneOf(RELABEL_CURSORS),
  hintsPrior: (v) =>
    v === null ||
    (isObject(v) &&
      ((v.existed === true && isString(v.content)) || (v.existed === false && v.content === null))),
  stage: isListOf(
    hasShape({
      from: isFileName,
      to: isFileName,
      temp: isFileName,
      takeId: isStringOrNull,
      prevTakeId: isStringOrNull,
      parts: isTakeSuffixList,
      newChapterId: Number.isInteger,
      newChapterTitle: isString,
    }),
  ),
  drop: isListOf(hasShape({ slug: isFileName, parts: isTakeSuffixList, onlyCopy: isBoolean })),
  clearStalePrevious: isListOf(isFileName),
  landing: isListOf((k) => Number.isInteger(k) && (k as number) >= 0),
  lost: isListOf(isRelabelPartRef),
  unreadable: isListOf(isRelabelPartRef),
  eventFolder: (v) => v === undefined || isDropEventFolder(v),
};

/* Why `value` is not a relabel journal, or `null` when it is one. */
function relabelJournalSchemaError(value: unknown): string | null {
  if (!isObject(value)) return 'not a JSON object';
  const bad = Object.entries(RELABEL_JOURNAL_SCHEMA).find(([key, check]) => !check(value[key]));
  if (bad) return `invalid or missing "${bad[0]}"`;
  const { jid, stage, landing, drop, eventFolder } = value as unknown as RelabelJournal;
  if (eventFolder === undefined ? drop.some((d) => d.onlyCopy) : eventFolder.slice('YYYY-MM-DD-'.length) !== jid) {
    return 'invalid or missing "eventFolder"';
  }
  if (stage.some((s, k) => s.temp !== `${s.from}.relabel-${jid}-${k}`)) return 'invalid "temp" in "stage"';
  if (new Set(stage.map((s) => s.to)).size !== stage.length) return 'duplicate "to" in "stage"';
  if (landing.some((k) => k >= stage.length)) return 'invalid "landing": no such "stage" index';
  return null;
}

/** Atomically write (or rewrite, as each group completes) the book journal
    `journal.jid` into `audioRoot`. It takes no lock: the restructure writes it
    inside its state-json span. A journal that would read back as unparseable is
    refused with nothing written. Returns the journal's path. */
export async function writeRelabelJournal(audioRoot: string, journal: RelabelJournal): Promise<string> {
  const invalid = relabelJournalSchemaError(journal);
  if (invalid) throw new Error(`[take] refusing to write a relabel journal: ${invalid}`);
  const path = bookJournalPath(audioRoot, journal.jid);
  await writeJsonAtomic(path, journal);
  return path;
}

export type RelabelJournalRead =
  | { kind: 'ok'; journal: RelabelJournal }
  | { kind: 'unparseable'; reason: string }
  | { kind: 'missing' };

/** Read one book journal. `unparseable` means the bytes do not parse, or they
    parse and fail the schema, a file name that disagrees with `jid` included.
    Every read error but "absent" propagates: such a journal is never
    quarantined. */
export async function readRelabelJournal(path: string): Promise<RelabelJournalRead> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err) {
    if (!isMissing(err)) throw err;
    return { kind: 'missing' };
  }
  let value: unknown;
  try {
    value = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    return { kind: 'unparseable', reason: err.message };
  }
  const invalid = relabelJournalSchemaError(value);
  if (invalid) return { kind: 'unparseable', reason: invalid };
  const journal = value as RelabelJournal;
  const named = parseBookJournalName(basename(path));
  if (named && named !== journal.jid) {
    return { kind: 'unparseable', reason: 'the file name disagrees with "jid"' };
  }
  return { kind: 'ok', journal };
}

/* ------------------------------------------------------------------ *
 * The relabel journal's groups (§5.A "Restructure": "Replay runs the group
 * after the cursor", R5-1, R6-2, R6-3, R7-1, R7-2, R9-2, R11-2)
 *
 * `stage` (from -> temp), `drop` (slug -> `.discard-<jid>.drop.*`, or the event
 * folder for an only copy), `clear-stale-previous` (each listed slug's
 * `.previous.*`, probed now, -> `.discard-<jid>.stale.*`), `land` (temp ->
 * target, keyed on `landing`), `metadata` (the landed takes' chapter id and
 * title) and `cleanup` (the discards, then the journal). The move groups decide
 * every part by themselves with the per-part decider above, so a re-run after a
 * stop inside a group finishes it. `runRelabelForward` drives them by the
 * cursor.
 * ------------------------------------------------------------------ */

export type RelabelGroup = 'stage' | 'drop' | 'clear-stale-previous' | 'land' | 'metadata' | 'cleanup';

/* A move of one journal part, and the suffix it names. */
type GroupMove = PartMove & { slug: string; suffix: TakeSuffix };

const PREVIOUS_SUFFIXES = TAKE_SUFFIXES.filter((suffix) => suffix.startsWith('previous.'));

function groupMove(slug: string, suffix: TakeSuffix, from: string, to: string): GroupMove {
  const previous = suffix.startsWith('previous.');
  const ref = partOfSuffix((previous ? suffix.slice('previous.'.length) : suffix) as StagedSuffix);
  /* No id and no size: every relabel move has a journal-unique side, so neither
     is ever compared. */
  return { ...ref, size: 0, take: previous ? 'previous' : 'live', takeId: null, from, to, slug, suffix };
}

/* The take at `entry.from` whose segments carry another id than the one the
   journal planned, read at the temp name once they have moved: every part of
   the source (`all`, the live take's), or the previous take's only. A `null` id
   skips the check. */
async function takeIdMismatch(root: string, entry: RelabelStage): Promise<'none' | 'previous' | 'all'> {
  const carriesOther = async (suffix: TakeSuffix, id: TakeId | null): Promise<boolean> => {
    if (id === null || (await isPresent(takeSuffixPath(root, entry.temp, suffix)))) return false;
    const carried = takeIdOf(
      await readJsonTolerant<{ takeId?: unknown }>(takeSuffixPath(root, entry.from, suffix)),
    );
    return carried !== null && carried !== id;
  };
  if (await carriesOther('segments.json', entry.takeId)) return 'all';
  return (await carriesOther('previous.segments.json', entry.prevTakeId)) ? 'previous' : 'none';
}

/* The `takeId` check of one source: the copy at `from` is not the planned
   take, so what is still at `from` is quarantined, and lost unless its temp copy
   exists. The offending segments file goes LAST, so a re-run after a stop
   between two parts still sees it. Returns the moves left to decide. */
async function quarantineUnplanned(
  run: PartRun,
  root: string,
  entry: RelabelStage,
  moves: GroupMove[],
): Promise<GroupMove[]> {
  const scope = await takeIdMismatch(root, entry);
  if (scope === 'none') return moves;
  const rank = (m: GroupMove): number =>
    m.part === 'segments' ? (m.take === 'live' ? 2 : 1) : 0;
  const scoped = moves
    .filter((m) => scope === 'all' || m.take === 'previous')
    .sort((a, b) => rank(a) - rank(b));
  const handled = new Set<GroupMove>();
  for (const move of scoped) {
    if (!(await isPresent(move.from))) continue;
    const atTemp = await isPresent(move.to);
    try {
      await quarantineCopy(run, move, move.from, 'replay: the take at the source name is not the planned one');
    } catch (err) {
      if (isMissing(err)) continue;
      throw err;
    }
    if (!atTemp) {
      recordLost(run, move, 'the take at the source name is not the planned one');
      handled.add(move);
    }
  }
  return moves.filter((m) => !handled.has(m));
}

/* `planned` collects every move the group plans, for the lost parts to name. */
async function stageMoves(
  run: PartRun,
  root: string,
  journal: RelabelJournal,
  planned: GroupMove[],
): Promise<GroupMove[]> {
  const all: GroupMove[] = [];
  for (const entry of journal.stage) {
    const moves = entry.parts.map((suffix) =>
      groupMove(
        entry.from,
        suffix,
        takeSuffixPath(root, entry.from, suffix),
        takeSuffixPath(root, entry.temp, suffix),
      ),
    );
    planned.push(...moves);
    all.push(...(await quarantineUnplanned(run, root, entry, moves)));
  }
  return all;
}

/* A dropped chapter's only copy keeps its name in the event folder the journal
   RECORDED, never one dated today (R11-2); every other part is discarded. */
async function dropMoves(root: string, journal: RelabelJournal): Promise<GroupMove[]> {
  const moves: GroupMove[] = [];
  for (const { slug, parts, onlyCopy } of journal.drop) {
    for (const suffix of parts) {
      const from = takeSuffixPath(root, slug, suffix);
      const keep = onlyCopy && suffix.startsWith('previous.');
      if (keep && journal.eventFolder === undefined) {
        throw new Error(`[take] relabel journal ${journal.jid} records no event folder for ${slug}'s only copy`);
      }
      const to = keep
        ? join(root, '.orphaned', journal.eventFolder as string, basename(from))
        : discardPath(root, slug, journal.jid, 'drop', suffix);
      moves.push(groupMove(slug, suffix, from, to));
    }
  }
  const first = moves.find((m) => m.to.startsWith(join(root, '.orphaned')));
  if (first) {
    try {
      await makeEventDir(root, journal.eventFolder as string);
    } catch (err) {
      throw new TakeMoveStepError(first.slug, err);
    }
  }
  return moves;
}

/* Each listed slug's previous parts that are on disk NOW (R6-2): `stage` has
   already moved every source's previous take to its temp name. */
async function clearStaleMoves(root: string, journal: RelabelJournal): Promise<GroupMove[]> {
  const moves: GroupMove[] = [];
  for (const slug of journal.clearStalePrevious) {
    for (const suffix of PREVIOUS_SUFFIXES) {
      const from = takeSuffixPath(root, slug, suffix);
      if (await isPresent(from)) {
        moves.push(groupMove(slug, suffix, from, discardPath(root, slug, journal.jid, 'stale', suffix)));
      }
    }
  }
  return moves;
}

/* The parts a group lost, appended to the journal's `lost` once each. `moves`
   name the slug and suffix of a lost part by its source basename. */
function withLost(journal: RelabelJournal, lost: readonly LostPart[], moves: readonly GroupMove[]): RelabelJournal {
  const bySource = new Map(moves.map((m) => [basename(m.from), m]));
  const recorded = [...journal.lost];
  for (const part of lost) {
    const move = bySource.get(part.basenames[0]);
    if (!move || recorded.some((l) => l.slug === move.slug && l.part === move.suffix)) continue;
    recorded.push({ slug: move.slug, part: move.suffix });
  }
  return { ...journal, lost: recorded };
}

/* `land`'s step 1 (R7-2): nothing of this source has moved yet, so every take
   part under the target slug's names, live and previous, is outside the plan
   and goes to `.orphaned/`. */
async function quarantineTargetSlug(run: PartRun, root: string, entry: RelabelStage): Promise<void> {
  for (const suffix of TAKE_SUFFIXES) {
    const path = takeSuffixPath(root, entry.to, suffix);
    if (!(await isPresent(path))) continue;
    try {
      await quarantineCopy(run, groupMove(entry.to, suffix, path, path), path, 'replay: outside the relabel plan');
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
  }
}

/* For each source `k`, in order: clear its target slug if `k` is not in
   `landing` yet, append `k` to `landing` (an atomic journal rewrite, the cursor
   as it was), then rename each of its parts from temp to target. Whether `k`
   landed is what `landing` says, never what the target holds. */
async function landGroup(run: PartRun, root: string, journal: RelabelJournal): Promise<RelabelJournal> {
  let current = journal;
  const planned: GroupMove[] = [];
  for (const [k, entry] of journal.stage.entries()) {
    if (!current.landing.includes(k)) {
      await quarantineTargetSlug(run, root, entry);
      current = { ...current, landing: [...current.landing, k] };
      await writeRelabelJournal(root, current);
    }
    const moves = entry.parts.map((suffix) =>
      groupMove(
        entry.to,
        suffix,
        takeSuffixPath(root, entry.temp, suffix),
        takeSuffixPath(root, entry.to, suffix),
      ),
    );
    planned.push(...moves);
    await runPartMoves(run, moves);
  }
  return withLost(current, run.lost, planned);
}

type JsonRead = { kind: 'absent' } | { kind: 'unparseable' } | { kind: 'ok'; value: unknown };

/* Unlike `readJsonTolerant`, an unparseable file is told apart from an absent
   one. Any other read error propagates. */
async function readJsonOutcome(path: string): Promise<JsonRead> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err) {
    if (!isMissing(err)) throw err;
    return { kind: 'absent' };
  }
  try {
    return { kind: 'ok', value: JSON.parse(raw.replace(/^\uFEFF/, '')) };
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    return { kind: 'unparseable' };
  }
}

/* `metadata` (R6-3): on the target of each source in `landing`, rewrite the
   live and previous segments' `chapterId`/`chapterTitle`, and the verdict rows'
   `chapterId` (the set the relabel groups stamp). A segments file is
   rewritten only while it still carries the `takeId` the journal recorded; the
   verdict file only when the live take is that one. A file that does not parse
   is left alone and recorded under `unreadable`; the group never throws on one. */
async function metadataGroup(root: string, journal: RelabelJournal): Promise<RelabelJournal> {
  const unreadable = [...journal.unreadable];
  const note = (slug: string, part: TakeSuffix): void => {
    if (!unreadable.some((u) => u.slug === slug && u.part === part)) unreadable.push({ slug, part });
  };
  for (const [k, entry] of journal.stage.entries()) {
    if (!journal.landing.includes(k)) continue;
    let liveIsPlanned = entry.takeId === null;
    for (const [suffix, planned] of [
      ['segments.json', entry.takeId],
      ['previous.segments.json', entry.prevTakeId],
    ] as const) {
      const path = takeSuffixPath(root, entry.to, suffix);
      const read = await readJsonOutcome(path);
      if (read.kind === 'absent') continue;
      const seg = read.kind === 'ok' && isObject(read.value) ? read.value : null;
      if (seg === null) {
        note(entry.to, suffix);
        continue;
      }
      if (planned !== null && takeIdOf(seg) !== planned) continue;
      if (suffix === 'segments.json') liveIsPlanned = true;
      await writeJsonAtomic(path, { ...seg, chapterId: entry.newChapterId, chapterTitle: entry.newChapterTitle });
    }
    if (!liveIsPlanned) continue;
    const verdictPath = takeSuffixPath(root, entry.to, 'render-integrity.json');
    const verdict = await readJsonOutcome(verdictPath);
    if (verdict.kind === 'absent') continue;
    if (verdict.kind !== 'ok' || !Array.isArray(verdict.value)) {
      note(entry.to, 'render-integrity.json');
      continue;
    }
    /* Only rows that carry a `chapterId`: a legacy row stays unattributed. */
    await writeJsonAtomic(
      verdictPath,
      verdict.value.map((row: unknown) =>
        isObject(row) && 'chapterId' in row ? { ...row, chapterId: entry.newChapterId } : row,
      ),
    );
  }
  return { ...journal, unreadable };
}

/* `cleanup` (R7-1): the discard set, then the journal, which goes LAST and
   under `book`. A discard that will not unlink leaves the journal. The parts
   lost are logged here. */
async function cleanUpRelabel(handle: AnyBookHandle, root: string, journal: RelabelJournal): Promise<RelabelJournal> {
  for (const { slug, part } of journal.lost) {
    console.warn(`[take] relabel ${journal.jid}: ${slug}.${part} was lost`);
  }
  const marker = `.discard-${journal.jid}.`;
  const discards = (await readdir(root)).filter((name) => name.includes(marker));
  const [failure] = await unlinkEach(discards.map((name) => join(root, name)));
  if (failure) throw failure;
  await unlinkTakeJournal(handle, bookJournalPath(root, journal.jid));
  return journal;
}

/** Run one of the relabel journal's groups, under the caller's book-op. The move
    groups (`stage`, `drop`, `clear-stale-previous`, `land`) decide every part of
    the group (quarantining any foreign copy under the journal's event folder),
    then rename the ones still to move, audio first.

    Idempotent per part, so a re-run after a stop inside the group finishes it
    (R5-1). Returns the journal with the parts lost appended to `lost` (and,
    from `metadata`, the files it could not parse to `unreadable`). It writes no
    cursor; `land` rewrites the journal for its `landing`, and `cleanup` removes
    it. Throws `TakeMoveStepError` when the OS refuses a rename, the group
    stopped mid-way; a probe or read that fails throws its own error.
    `clear-stale-previous` acts only on the parts it finds, so it records
    nothing as lost. */
export async function runRelabelGroup(
  handle: AnyBookHandle,
  journal: RelabelJournal,
  group: RelabelGroup,
  opts: { sleep?: (ms: number) => Promise<void> } = {},
): Promise<RelabelJournal> {
  assertHeld(handle, 'runRelabelGroup');
  const root = audioDir(handle.bookDir);
  if (group === 'metadata') return metadataGroup(root, journal);
  if (group === 'cleanup') return cleanUpRelabel(handle, root, journal);
  const run = newPartRun(handle, journal, opts);
  if (group === 'land') return landGroup(run, root, journal);
  const planned: GroupMove[] = [];
  const moves =
    group === 'stage'
      ? await stageMoves(run, root, journal, planned)
      : group === 'drop'
        ? await dropMoves(root, journal)
        : await clearStaleMoves(root, journal);
  const { lost } = await runPartMoves(run, moves);
  if (group === 'clear-stale-previous') return journal;
  return withLost(journal, lost, [...planned, ...moves]);
}

/** Run every group after the journal's cursor, under the caller's book-op, in
    order, rewriting the cursor atomically as each completes; the first rewrite
    drops `hintsPrior`. The precondition is a cursor of `state-landed` or later.
    A group that throws (a refused rename) leaves the journal at the last
    completed group and rethrows; call again with the journal as it is on disk.
    `cleanup` removes the journal, so no cursor follows it. Returns the parts
    lost and the files that did not parse. */
export async function runRelabelForward(
  handle: AnyBookHandle,
  journal: RelabelJournal,
  opts: { sleep?: (ms: number) => Promise<void> } = {},
): Promise<{ lost: RelabelPartRef[]; unreadable: RelabelPartRef[] }> {
  assertHeld(handle, 'runRelabelForward');
  const done = RELABEL_CURSORS.indexOf(journal.cursor);
  if (done < RELABEL_CURSORS.indexOf('state-landed')) {
    throw new Error(`[take] relabel journal ${journal.jid} is at "${journal.cursor}", before its state landed`);
  }
  const root = audioDir(handle.bookDir);
  let current = journal;
  for (const group of RELABEL_CURSORS.slice(done + 1) as RelabelGroup[]) {
    current = await runRelabelGroup(handle, current, group, opts);
    if (group === 'cleanup') break;
    current = { ...current, cursor: group, hintsPrior: null };
    await writeRelabelJournal(root, current);
  }
  return { lost: current.lost, unreadable: current.unreadable };
}

/* ------------------------------------------------------------------ *
 * reconcileBook: the book journals (§5.A "Ownership", R5-3, R6-3)
 * ------------------------------------------------------------------ */

/** What an entry point touches: the slugs it names, or the whole book (a
    restructure, backup restore, the bundle overwrite, a PUT that sends
    `chapters`, the boot fsck). */
export type BookTouches = readonly string[] | 'book-wide';

/** R5-3: whether an entry point attempts a book journal that names `named`. */
export function bookJournalInScope(named: readonly string[], touches: BookTouches): boolean {
  return touches === 'book-wide' || named.some((slug) => touches.includes(slug));
}

interface BookJournal {
  jid: JournalId;
  journal: RelabelJournal;
  /** Every slug it lists. */
  slugs: readonly string[];
}

/* The listing's book journals to replay. One that does not parse, or fails the
   schema, is quarantined here with the temp names it was moving, whatever the
   entry point touches: it names nothing and blocks nothing. A read that fails
   throws, and such a journal is never quarantined. */
async function readBookJournals(
  handle: AnyBookHandle,
  listing: TakeJournalListing,
): Promise<BookJournal[]> {
  const root = audioDir(handle.bookDir);
  const found: BookJournal[] = [];
  for (const name of listing.otherJournals) {
    const jid = parseBookJournalName(name);
    if (!jid) continue;
    const path = join(root, name);
    const read = await readRelabelJournal(path);
    if (read.kind === 'missing') continue;
    if (read.kind === 'ok') {
      /* A journal that passed the schema has every slug readable. */
      found.push({ jid, journal: read.journal, slugs: relabelNamedSlugs(read.journal)! });
      continue;
    }
    const moving: string[] = [];
    for (const temp of listing.relabelTemp) {
      if (RELABEL_TEMP_NAME_RE.exec(temp)?.[2] !== jid) continue;
      if (await isPresent(join(root, temp))) moving.push(join(root, temp));
    }
    await quarantineJournals(
      handle,
      `book journal ${jid}`,
      [path],
      moving,
      `${isoDateUtc()}-${jid}`,
      `reconcile: invalid book journal (${read.reason})`,
    );
  }
  return found;
}

/** The book journals' step of an entry point, before any `reconcileSlug`, under
    the caller's book-op (`listing` is the span's shared one). A journal is
    attempted only when it is in scope (`bookJournalInScope`).

    Throws a journal read's own error, and `TakeMoveStepError` when an
    unparseable or invalid journal's files cannot be moved. */
export async function reconcileBook(
  handle: AnyBookHandle,
  listing: TakeJournalListing,
  opts: { touches: BookTouches },
): Promise<void> {
  assertHeld(handle, 'reconcileBook');
  const attempted = (await readBookJournals(handle, listing)).filter((journal) =>
    bookJournalInScope(journal.slugs, opts.touches),
  );
  for (const { journal } of attempted) await replayRelabel(handle, journal);
}

/* Put `manuscript-hints.json` back to what the journal recorded: the prior text
   verbatim (tmp + rename, so a crash leaves the old or the new file whole), or
   no file when none existed. Idempotent. No lock of its own: the restructure's
   own hints write takes none either, and this is the same write. */
export async function restoreHintsPrior(bookDir: string, prior: NonNullable<RelabelJournal['hintsPrior']>): Promise<void> {
  if (!prior.existed) return removeManuscriptHints(bookDir);
  const path = manuscriptHintsJsonPath(bookDir);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.rollback-${process.pid}-${Date.now()}`;
  try {
    await writeFile(tmp, prior.content, { encoding: 'utf8', flush: true });
    await renameWithRetry(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

/* One attempted relabel journal. Did `state.json` land? A cursor past `planned`
   says yes. At `planned` (a crash between the state write and the cursor write)
   it landed exactly when `state.json`'s `relabelJid` is this journal's `jid`
   (R6-5): never a chapter-map comparison, which a later writer can change. If it
   did not land, the window held only the journal and the hints: restore the
   hints, then unlink the journal (last, so a crash re-runs the rollback).
   Otherwise advance `planned` to `state-landed` and roll forward. Errors
   propagate, and a move step stays a move step (`classifyReplayFailure`). */
async function replayRelabel(handle: AnyBookHandle, journal: RelabelJournal): Promise<void> {
  const root = audioDir(handle.bookDir);
  let current = journal;
  if (current.cursor === 'planned') {
    const state = await readBookStateOrThrow(handle.bookDir);
    if (state?.relabelJid !== current.jid) {
      if (current.hintsPrior) await restoreHintsPrior(handle.bookDir, current.hintsPrior);
      await unlinkTakeJournal(handle, bookJournalPath(root, current.jid));
      return;
    }
    current = { ...current, cursor: 'state-landed' };
    await writeRelabelJournal(root, current);
  }
  const { unreadable } = await runRelabelForward(handle, current);
  /* `lost` is logged by `cleanup`. */
  for (const { slug, part } of unreadable) {
    console.warn(`[take] relabel ${current.jid}: ${slug}.${part} could not be read`);
  }
}

/* ------------------------------------------------------------------ *
 * Failure classes and Commit step 0 (§5.A "Commit" step 0, "Ownership",
 * "Retries"; R7-4, R8-2, E10, R9-3, R10-3)
 *
 * The class of a failed replay is a property of the protocol STEP that threw,
 * never of the error's `code` or `syscall`: a held `state.json` throws exactly
 * what a held take part throws. No sentence here carries an error's own message
 * or a path; the raw error goes to the log.
 * ------------------------------------------------------------------ */

/** The one sentence for a refused move step, whatever its code (R9-8). */
export const TAKE_REPAIR_PENDING_ERROR =
  "Some of this chapter's audio files could not be moved into place. Close any other program using the book's folder, and check free disk space and the folder's permissions, then try again.";

/** `TAKE_REPAIR_PENDING_ERROR` for a book-wide operation that refuses. */
export const TAKE_REPAIR_PENDING_BOOK_ERROR =
  "Some of this book's audio files could not be moved into place. Close any other program using the book's folder, and check free disk space and the folder's permissions, then try again.";

/** The fixed 500 an entry point answers for a `TakeJournalConflictError`. */
export const TAKE_JOURNAL_CONFLICT_ERROR =
  "This chapter's audio has conflicting recovery records, so nothing was changed. Restart Castwright to repair them, then try again.";

/** A slug blocked on a move step. */
export class TakeRepairPendingError extends Error {
  readonly code = 'take_repair_pending';

  constructor(opts: { bookWide?: boolean; cause?: unknown } = {}) {
    super(opts.bookWide ? TAKE_REPAIR_PENDING_BOOK_ERROR : TAKE_REPAIR_PENDING_ERROR, {
      cause: opts.cause,
    });
    this.name = 'TakeRepairPendingError';
  }
}

export type ReplayFailureClass = 'move' | 'record' | 'conflict';

/** Which class a failure out of replay is. A move step throws its own type;
    everything else is a record step. */
export function classifyReplayFailure(err: unknown): ReplayFailureClass {
  if (err instanceof TakeMoveStepError || err instanceof TakeRepairPendingError) return 'move';
  if (err instanceof TakeJournalConflictError) return 'conflict';
  return 'record';
}

/** A book-wide operation's take work failed, other than on a move step. The
    message is a fixed sentence, fit for a 500 body. */
export class BookTakesError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = 'BookTakesError';
  }
}

/** What a book-wide operation throws for a failure of its take work: a move
    step is `TakeRepairPendingError` with the book-wide sentence, anything else
    a curated `BookTakesError`. The raw error goes to the log. A busy book and
    an unreadable `state.json` already say their own. */
export function bookTakeFailure(err: unknown): Error {
  if (err instanceof BookBusyError || err instanceof BookStateUnreadableError) return err;
  console.warn('[take] a book-wide operation could not finish its take work:', err);
  const failure = classifyReplayFailure(err);
  if (failure === 'move') return new TakeRepairPendingError({ bookWide: true, cause: err });
  return new BookTakesError(
    failure === 'conflict'
      ? TAKE_JOURNAL_CONFLICT_ERROR
      : requestFailureMessageFs(err, FS_FAILURE_REQUEST_ERROR),
    err,
  );
}

export interface RecordStepFailed {
  outcome: 'record-step-failed';
  /** The raw error, for the log and for the sentence's choice. Never sent. */
  err: unknown;
}

/** A record step that failed every attempt of its budget. */
export type RecordStepExhausted = RecordStepFailed & {
  /** The curated client-facing sentence for the last error. */
  message: string;
};

const RECORD_STEP_RETRY_DELAYS_MS = [1000, 2000];

const isRecordStepFailed = (value: unknown): value is RecordStepFailed =>
  isObject(value) && value.outcome === 'record-step-failed';

/** A job's record-step budget: `fn` in a span, then twice more in FRESH spans
    after 1 s and 2 s. `openSpan` opens one of the caller's spans around what it
    is given (`(run) => withBookOp(bookId, run)`), once per attempt, so no span
    is ever nested and the waits sit between spans.

    An attempt fails when `fn` answers `record-step-failed` or throws a record
    step. Everything else ends the budget at once: any other answer; a move step,
    a conflict or an abort; an error `commitTake` threw after step 0; and
    whatever `openSpan` answers or throws without running `fn` (`BOOK_GONE`, a
    book-op acquisition timeout).

    After the third failure the answer carries the curated sentence, which the
    last error's `code` chooses and nothing else. */
export async function runWithRecordStepBudget<T, S, H extends AnyBookHandle = BookHandle>(
  openSpan: (run: (handle: H) => Promise<void>) => Promise<S>,
  fn: (handle: H) => Promise<T>,
  opts: { sleep?: (ms: number) => Promise<void> } = {},
): Promise<T | RecordStepExhausted | Exclude<S, void>> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt++) {
    let ran: { value: T } | { failed: unknown } | undefined;
    const answer = await openSpan(async (handle) => {
      try {
        const value = await fn(handle);
        ran = isRecordStepFailed(value) ? { failed: value.err } : { value };
      } catch (err) {
        const final =
          classifyReplayFailure(err) !== 'record' ||
          (err as Error | null)?.name === 'AbortError' ||
          pastStep0.has(err as object);
        if (final) throw err;
        ran = { failed: err };
      }
    });
    if (!ran) return answer as Exclude<S, void>;
    if ('value' in ran) return ran.value;
    console.warn(`[take] record step failed, attempt ${attempt + 1}:`, ran.failed);
    if (attempt === RECORD_STEP_RETRY_DELAYS_MS.length) {
      return {
        outcome: 'record-step-failed',
        err: ran.failed,
        message: requestFailureMessageFs(ran.failed, FS_FAILURE_REQUEST_ERROR),
      };
    }
    await sleep(RECORD_STEP_RETRY_DELAYS_MS[attempt]);
  }
}

/** E12's list as widened by E14: past every move, so the next commit's own
    stamp, record and cleanup dominate what the journal still owes. A commit or
    `replace` journal at `installed` or later, a restore or promotion journal at
    `stamp` or later, and nothing else. A drop journal never is: the next commit
    does not exclude the chapter, so it dominates nothing the drop owes. */
export function isSupersedable(journal: AnyTakeJournal): journal is TakeJournal | RestoreTakeJournal {
  switch (journal.op) {
    case 'commit':
    case 'replace':
      return isCommittedPhase(journal.phase);
    case 'restore':
      return journal.phase === 'stamp' || journal.phase === 'cleanup';
    case 'accept':
    case 'drop':
      return false;
  }
}

/* E14: a drop journal past its moves, which a bundle overwrite, and nothing
   else, may supersede. Its swap of `state.json` decides `excluded`, and its
   `replace` journal owes the entry drop. */
function isSupersedableDrop(journal: AnyTakeJournal): journal is DropTakeJournal {
  return journal.op === 'drop' && journal.phase !== 'discard';
}

/* What the superseding journal records for `journal`: the chain it had itself
   superseded, oldest first (R9-3), then `journal` with the discards it still
   owes. A commit or `replace` journal still at `installed` owes its entry drop,
   as does a promotion still at `stamp` (R6-8) and a drop before `cleanup`. A
   drop's only copy in `.orphaned/` is not a discard and stays. */
async function absorbJournal(
  root: string,
  journal: TakeJournal | RestoreTakeJournal | DropTakeJournal,
): Promise<TakeJournalSuperseded[]> {
  const owed = await pathsStartingWith(root, discardPrefix(journal.chapter.slug, journal.jid));
  const chain = isCommitShaped(journal) ? journal.supersedes : [];
  const dropEntry =
    journal.op === 'restore'
      ? journal.promotion && journal.phase === 'stamp'
      : journal.op === 'drop'
        ? journal.phase !== 'cleanup'
        : journal.phase === 'installed';
  return [...chain, { jid: journal.jid, discards: owed.map((p) => basename(p)), dropEntry }];
}

/* The journal in charge of `slug` as it is on disk; `null` for none, or for a
   conflict. */
async function journalInCharge(handle: AnyBookHandle, slug: string): Promise<AnyTakeJournal | null> {
  const left = (await listTakeJournals(handle)).journals.get(slug) ?? [];
  const claiming = journalsInCharge((await readSlugJournals(left)).found);
  return claiming.length === 1 ? claiming[0].journal : null;
}

/* Replay `slug`'s leftover journals until the slug settles (R10-3): a rolled-back
   superseding journal makes the ones it named leftovers again, so each replay is
   followed by a fresh listing. Answers what the caller's journal supersedes:
   nothing, or the journal in charge whose replay failed on a record step, with
   its chain. Throws what blocks the slug. `supersedeDrop` is the bundle
   overwrite's (E14): a drop journal past its moves may then be answered too. */
async function settleSlugJournals(
  handle: AnyBookHandle,
  slug: string,
  opts: { supersedeDrop?: boolean } = {},
): Promise<TakeJournalSuperseded[]> {
  for (;;) {
    const listing = await listTakeJournals(handle);
    if (!listing.journals.has(slug)) return [];
    const replayed = await replaySlugJournals(handle, slug, listing);
    if (replayed.result !== 'parked' || replayed.gone) continue;
    /* From disk: the replay may have moved the journal on to `cleanup`. */
    const journal = await journalInCharge(handle, slug);
    /* None, or a conflict: the next replay settles or throws it. */
    if (!journal) continue;
    const supersedable =
      isSupersedable(journal) || (opts.supersedeDrop === true && isSupersedableDrop(journal));
    if (classifyReplayFailure(replayed.error) !== 'record' || !supersedable) throw replayed.error;
    console.warn(`[take] ${slug}: superseding take journal ${journal.jid}, whose replay failed:`, replayed.error);
    return absorbJournal(audioDir(handle.bookDir), journal);
  }
}

/* A failed mint never stops a commit (R8-2): a partial writer's id was minted in
   its base-read span, and a full render commits without one. */
async function ensureIdentityForCommit(
  handle: AnyBookHandle,
  slug: string,
  opts: Parameters<typeof ensureTakeIdentity>[2] = {},
): Promise<void> {
  try {
    await ensureTakeIdentity(handle, slug, opts);
  } catch (err) {
    console.warn(`[take] ${slug}: take id not minted before the commit:`, err);
  }
}

/* Commit step 0: attempt the book journals, settle the slug's, sweep its orphans,
   resolve its file shape and give its takes an id. The sweep leaves a slug a
   superseded journal still names alone, and keeps this commit's staged set (it is
   in `liveStaging`). A superseded journal still owes its stamp, which this
   commit's step 7 makes, so nothing here then writes a take member of
   `state.json`. */
async function commitStep0(handle: AnyBookHandle, slug: string): Promise<TakeJournalSuperseded[]> {
  await reconcileBook(handle, await listTakeJournals(handle), { touches: [slug] });
  const supersedes = await settleSlugJournals(handle, slug);
  /* Before the migration, which would make an orphan previous segments file part
     of a take. Listed again: the replay above moves files. */
  await sweepSlug(handle, slug, await listTakeJournals(handle));
  const stamp = supersedes.length === 0;
  await migrateAndRestamp(handle, slug, stamp, ensureIdentityForCommit);
  await ensureIdentityForCommit(handle, slug, { mirrorState: stamp });
  return supersedes;
}

/* ------------------------------------------------------------------ *
 * The bundle overwrite (§5.A "Ownership": R3-8, A14, R8-5, E14)
 *
 * The commit protocol with both local takes discarded (journal `op:'replace'`).
 * The caller holds book-op (or an unaddressed handle) across both calls.
 * ------------------------------------------------------------------ */

/** One chapter's take as a bundle ships it, still in the import's staging
    folder. */
export interface BundleTake {
  chapter: { id: number; slug: string; uuid?: string };
  parts: Array<{ suffix: StagedSuffix; path: string }>;
}

/** The takes under `stagedAudioRoot`: one per bundle chapter that ships live
    audio, made of that audio and the live sidecars beside it. Anything else
    there (a name no chapter has, a previous take, a second audio file, sidecars
    with no audio) is not part of a take and is not installed. */
export function listBundleTakes(
  stagedAudioRoot: string,
  chapters: readonly BundleTake['chapter'][],
): BundleTake[] {
  const bySlug = new Map(chapters.map((c) => [c.slug, c]));
  return [...bySlug.values()].flatMap(({ id, slug, uuid }) => {
    /* The slug is the bundle's own text. */
    if (!isFileName(slug)) return [];
    const audio = findChapterAudio(stagedAudioRoot, slug);
    if (!audio) return [];
    const parts = liveTakeParts(stagedAudioRoot, slug).map(({ part, path }) => ({
      suffix: part === 'audio' ? audio.ext : TAKE_SIDECAR_SUFFIXES[part],
      path,
    }));
    return [{ chapter: { id, slug, ...(uuid ? { uuid } : {}) }, parts }];
  });
}

/** The pre-claim replay of a slug the bundle carries (R8-5): its journals only,
    with no lazy migration, so nothing is decoded. Returns when the slug has no
    journal left, or when the one in charge failed on a record step only and
    `replaceTakesFromBundle` may supersede it (E14). Throws what blocks the
    slug. */
export async function settleCarriedSlug(handle: AnyBookHandle, slug: string): Promise<void> {
  assertHeld(handle, 'settleCarriedSlug');
  await settleSlugJournals(handle, slug, { supersedeDrop: true });
}

/* Install one bundle take as the slug's whole take. */
async function replaceTake(handle: AnyBookHandle, bundle: BundleTake): Promise<void> {
  const { chapter } = bundle;
  const { slug } = chapter;
  const root = audioDir(handle.bookDir);
  /* A drop journal still here outlived the swap (E14) and is not replayed: its
     write would exclude the bundle's chapter. Anything else as commit step 0
     does: a leftover that still fails on a record step is superseded by this
     journal. */
  const carried = await journalInCharge(handle, slug);
  const supersedes =
    carried && isSupersedableDrop(carried)
      ? await absorbJournal(root, carried)
      : await settleSlugJournals(handle, slug);

  const partOf = (suffix: StagedSuffix) => bundle.parts.find((p) => p.suffix === suffix);
  const segmentsPart = partOf(TAKE_SIDECAR_SUFFIXES.segments);
  const read = segmentsPart ? await readJsonTolerant<unknown>(segmentsPart.path) : null;
  const segments = isObject(read) ? read : null;
  /* A segments file that holds no segments would fail every stamp: the take is
     installed unindexed instead. */
  const parts = bundle.parts.filter((p) => p !== segmentsPart || segments !== null);
  const audio = parts.find((p) => (CHAPTER_AUDIO_EXTS as readonly string[]).includes(p.suffix));
  if (!audio) throw new Error(`[take] ${slug}: the bundle take has no audio`);

  const takeId: TakeId = isTakeId(segments?.takeId) ? (segments?.takeId as TakeId) : mintTakeId();
  if (segmentsPart && segments && segments.takeId !== takeId) {
    await writeJsonAtomic(segmentsPart.path, { ...segments, takeId });
    const embeddings = partOf(TAKE_SIDECAR_SUFFIXES.embeddings);
    if (embeddings) await stampIdIntoJson(embeddings.path, takeId);
  }
  /* An unindexed take is decoded here: before the first rename, and never while
     `book` is held (R7-7, R8-3). */
  const durationSec = segments ? segments.durationSec : await decodeDurationSec(audio.path);
  const newDuration =
    typeof durationSec === 'number' && Number.isFinite(durationSec) ? formatDuration(durationSec) : '';
  if (!newDuration) console.warn(`[take] ${slug}: no duration for the bundle take`);

  const takeIdAt = async (path: string) =>
    takeIdOf(await readJsonTolerant<{ takeId?: unknown }>(path));
  const liveTakeId = chapterAudioExists(root, slug)
    ? await takeIdAt(livePartPath(root, slug, 'segments'))
    : null;
  const prevTakeId =
    findPreviousAudio(root, slug) !== null
      ? await takeIdAt(previousPartPath(root, slug, 'segments'))
      : null;

  const staged: string[] = [];
  const abandon = async (): Promise<void> => {
    for (const failure of await unlinkEach(staged)) {
      console.warn(`[take] staged part removal failed for ${slug}: ${failure.message}`);
    }
  };
  /* The sweep keeps a `.next-*` part whose id is here. */
  staging.add(takeId);
  try {
    let journal: TakeJournal;
    let journalPath: string;
    try {
      await mkdir(root, { recursive: true });
      for (const part of parts) {
        const path = stagedPartPath(root, slug, takeId, part.suffix);
        await renameWithRetry(part.path, path);
        staged.push(path);
      }
      journal = {
        op: 'replace',
        jid: mintJournalId(),
        phase: 'discard',
        newTakeId: takeId,
        liveTakeId,
        prevTakeId,
        keepPrevious: false,
        parts: {
          live: await probeSlugParts(root, slug, 'live', { everyLiveAudio: true }),
          previous: await probeSlugParts(root, slug, 'previous'),
          staged: await Promise.all(parts.map((p, i) => sizedPart(partOfSuffix(p.suffix), staged[i]))),
        },
        chapter,
        clearGenerationState: true,
        preserved: false,
        oldDuration: '',
        newDuration,
        entry: null,
        supersedes,
        lost: [],
      };
      journalPath = await writeTakeJournal(handle, slug, journal);
    } catch (err) {
      await abandon();
      throw err;
    }

    const moves: CommitMoves = { done: [], heldFile: false };
    try {
      await discardOldPrevious(root, journal, moves);
      await moveLiveAside(handle, journal, moves);
      await installStaged(handle, journal, audio.suffix as ChapterAudioExt, moves);
      /* From this write on the bundle's take is committed (D2). */
      journal.phase = 'installed';
      await writeTakeJournal(handle, slug, journal);
    } catch (err) {
      try {
        await rollBackCommit(handle, journalPath, moves.done);
        await abandon();
      } catch (rollbackErr) {
        console.error(`[take] ${slug}: rollback failed; the journal is left for the next reconcile:`, rollbackErr);
      }
      throw err;
    }
    const { parked } = await finishInstalledTake(handle, journal, journalPath);
    if (parked.length > 0) throw parked[0];
  } finally {
    releaseStaging(takeId);
  }
}

/** Replace each chapter's local live and previous takes with the bundle's take
    (R3-8), after the overwrite has swapped `state.json` and OUTSIDE its
    `state-json` lock (A14: the stamp takes `book` -> `state-json`, which is not
    re-entrant). A failure is PARKED: the other chapters are still installed,
    then the first error is thrown. */
export async function replaceTakesFromBundle(
  handle: AnyBookHandle,
  takes: readonly BundleTake[],
): Promise<void> {
  assertHeld(handle, 'replaceTakesFromBundle');
  const parked: unknown[] = [];
  for (const take of takes) {
    try {
      await replaceTake(handle, take);
    } catch (err) {
      console.warn(`[take] ${take.chapter.slug}: the bundle take was not fully installed:`, err);
      parked.push(err);
    }
  }
  if (parked.length > 0) throw parked[0];
}

/* ------------------------------------------------------------------ *
 * Backup restore (§4.4 R8-3, §5.A "Ownership": R3-9, R6-6)
 * ------------------------------------------------------------------ */

/* One restored chapter's stamp. A restore changes no audio, so the `state.json`
   it replaced described what is on disk: an unindexed take gets the duration of
   the same chapter there (`id` and `slug`, as `sameChapter` in chapter-uuid.ts
   matches), and is decoded only without one. The decode runs before the write
   takes `book` (R8-3). With no live audio there is no take, whatever segments
   are left (§4.2): every take member but `duration` is cleared. */
async function restampRestoredChapter(
  handle: AnyBookHandle,
  chapter: BookStateJson['chapters'][number],
  preRestore: BookStateJson | null,
): Promise<void> {
  const { id, slug } = chapter;
  const root = audioDir(handle.bookDir);
  const audio = findChapterAudio(root, slug);
  const readLiveSegments = () => readJson<TakeSegmentsView>(livePartPath(root, slug, 'segments'));
  let unindexedDuration: string | undefined;
  if (audio && !(await readLiveSegments())) {
    unindexedDuration = preRestore?.chapters?.find((c) => c.id === id && c.slug === slug)?.duration;
    if (!unindexedDuration) {
      const seconds = await decodeDurationSec(audio.path);
      if (seconds === null) console.warn(`[take] ${slug}: no duration for the restored chapter's take`);
      unindexedDuration = seconds === null ? '' : formatDuration(seconds);
    }
  }
  await updateHandleState(handle, async (state) =>
    stampedState(state, slug, audio ? await readLiveSegments() : null, true, unindexedDuration),
  );
}

/** After a backup restore has swapped `state.json`, under the caller's book-op
    and holding no `book` lock: re-derive every chapter's take members from its
    live take. `preRestore` is the state the swap replaced (`null` when it could
    not be read). Each stamp is a take change, so a member the live segments lack
    is cleared. A failure is PARKED: the other chapters are still stamped, then
    the first error is thrown. */
export async function reconcileBookTakes(
  handle: AnyBookHandle,
  preRestore: BookStateJson | null,
): Promise<void> {
  assertHeld(handle, 'reconcileBookTakes');
  const restored = await readBookStateOrThrow(handle.bookDir);
  const parked: unknown[] = [];
  for (const chapter of restored?.chapters ?? []) {
    if (!chapter.slug) continue;
    try {
      await restampRestoredChapter(handle, chapter, preRestore);
    } catch (err) {
      console.warn(`[take] ${chapter.slug}: the restored chapter was not re-stamped:`, err);
      parked.push(err);
    }
  }
  if (parked.length > 0) throw parked[0];
}
