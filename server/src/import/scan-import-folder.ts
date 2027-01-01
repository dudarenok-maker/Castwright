/* Portable book bundle reader — inverse of server/src/export/build-portable-book.ts.

   Accepts a zip produced by `buildPortableBundle` -- as a Buffer, or as a file
   on disk (#6462, plan 316 §6) -- validates its
   MANIFEST.json schema version, and lays the entries down under the
   workspace's books/<Author>/<Series>/<Book>/ tree. Returns the new bookId
   + the on-disk target path.

   Conflict handling (when the target dir already exists):

     - 'rename'   (default) — append ` (imported)`, ` (imported 2)`, … to
                              the book title until the slug-based target
                              dir is free. Also adjusts state.json's
                              `title` + `bookId` to match the rewritten
                              dir.
     - 'overwrite'           — write into the existing dir, replacing files
                              by the same path (a chapter take the bundle
                              carries is replaced whole). Files that exist on disk
                              but not in the bundle are LEFT IN PLACE
                              (e.g. user's listen-progress.json which was
                              intentionally excluded from the bundle), except
                              the ones plan 316 §5 removes (below). The
                              existing book KEEPS its bookId, and the
                              overwrite is refused (BookBusyError) while a
                              long job is registered for it.
     - 'fail'                — throws BundleConflictError and imports
                              nothing. The route's upload and the staged
                              entries are on disk before the refusal; the
                              existing book is not changed.

   #6396 (plan 316 §3) — a fresh/`rename` import restores the cast files and
   manuscript-edits.json byte for byte, and `restored` says how complete the
   restore is.
   §4: an imported book that keeps an id other than the bundle's, while another
   book here has the bundle's, gets its own Qwen voice files, so its cast is then
   rewritten.
   §5: an 'overwrite' of a bundle with edits, cast.json or the carryover replaces
   the edits and the cast files as a set, and removes the local pending script
   review. A stop at any point leaves `sentencesPredateChapters` set where it was
   needed, and importing again repairs the book. A bundle with none of the three
   touches no cast file and no edits.

   #3711 — bookIds are unique: a bundle's own id is kept only when nothing in
   the workspace carries it; otherwise a fresh one is minted (`mintBookId`).

   Memory: `audio/` entries are streamed into the staging folder; every other
   entry the importer uses is read into memory and may not exceed 100 MB, and
   one it does not use is never read. The zip is closed before
   the staging folder is removed.

   Staging + atomicity: every entry is first written under
   `<workspace>/.staging/<nonce>/` (outside `books/`, same volume), with no lock
   held. A fresh/`rename` import then takes the path claim only for the
   collision check, the bookId, and ONE directory rename into place — atomic. An
   'overwrite' takes book-op(existing id), or for a target with no bookId an
   unaddressed handle (#4320), replays the book's pending take journals, then
   takes the claim, re-checks the target still carries that id (else
   BundleConflictError), renames the staged files outside `audio/` over the live
   ones (per-file atomic, not bundle-atomic — a crash after the first rename but
   before the last leaves a half-imported book, which importing again repairs),
   and installs each chapter's take
   through the take module (`replaceTakesFromBundle`), which replaces that
   chapter's local live and previous takes whole. A crash leaves an orphan
   `.staging/<nonce>` which the startup sweep removes after an hour. */

import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { nanoid } from 'nanoid';
import { dirname, join, relative, sep } from 'node:path';
import type { Entry } from 'yauzl';
import {
  STANDALONES_SERIES,
  audioDir,
  bookDirByDisplay,
  castJsonPath,
  dotAudiobook,
  ensureWorkspace,
  manuscriptEditsJsonPath,
  manuscriptHintsJsonPath,
  scriptReviewLedgerJsonPath,
  stateJsonPath,
} from '../workspace/paths.js';
import { reencodeToJpeg } from '../cover/reencode.js';
import {
  FS_FAILURE_REQUEST_ERROR,
  requestFailureMessageFs,
  withStateJsonLock,
} from '../workspace/file-lock.js';
import { canonicalDirKey } from '../workspace/book-dir-key.js';
import {
  TAKE_JOURNAL_CONFLICT_ERROR,
  TakeRepairPendingError,
  BookTakesError,
  classifyReplayFailure,
  listBundleTakes,
  listTakeJournals,
  reconcileBook,
  reconcileSlug,
  replaceTakesFromBundle,
  settleCarriedSlug,
} from '../workspace/chapter-take.js';
import { mintEditEpoch } from '../workspace/slice-revision.js';
import { readEditsForHintsCheck } from '../workspace/hints-proof-io.js';
import { editsMayHoldSentences, swapLeavesStaleEvidence } from '../workspace/stale-evidence.js';
import { removeManuscript } from '../store/manuscripts.js';
import { withCastIdHistoryLock } from '../store/cast-id-history.js';
import { withCastLock } from '../workspace/cast-lock.js';
import {
  SavedVoicesDamagedError,
  readSavedVoices,
  savedVoicesTextDamaged,
  setAsideDamagedSavedVoices,
} from '../workspace/saved-voices.js';
import { hasCastRows, noteAfterSwap } from '../workspace/voices-waiting.js';
import { onRecheck } from '../workspace/rename-optional.js';
import { readJson } from '../workspace/state-io.js';
import { updateStateAtDir } from '../workspace/book-state-update.js';
import { clearAnalysisCacheWithRetry } from '../store/analysis-cache.js';
import {
  BOOK_GONE,
  BookBusyError,
  BookStateUnreadableError,
  bookJobKinds,
  bookIdTakenIn,
  manuscriptIdTakenIn,
  mintBookIdFrom,
  takenBookIds,
  type TakenIds,
  readBookStateOrThrow,
  withBookOp,
  withBookOpAtDir,
  withBookPathClaim,
  type AnyBookHandle,
} from '../workspace/book-op-lock.js';
import { assertContained } from '../util/safe-path.js';
import { makeStagingDir } from '../workspace/portable-staging.js';
import { renameWithRetry } from '../workspace/atomic-rename.js';
import type { BookStateJson } from '../workspace/scan.js';
import {
  PORTABLE_SCHEMA_VERSION,
  type PortableBundleManifest,
} from '../export/build-portable-book.js';
import {
  PORTABLE_CAST_FILES,
  PORTABLE_EDITS_FILE,
  checkPortableCast,
  checkPortableEdits,
  isPortableJson,
  readPortableCast,
} from '../workspace/portable-files.js';
import {
  forEachEntry,
  openBundleZip,
  readEntryBuffer,
  writeEntryToFile,
  type BundleSource,
} from './portable-zip.js';
import { RetryableForkError } from '../workspace/voice-uuid-fork.js';
import { mintVoicesForBookCopy } from '../routes/qwen-voice.js';

/* Whether an analysis of the book in `bookDir` would find voices: rows in cast.json, or else in a
   good carryover. Throws when a file that decides cannot be read. CALLER HOLDS THE CAST LOCK. */
async function hasLocalVoices(bookDir: string): Promise<boolean> {
  const cast = await onRecheck(() => readJson<{ characters?: unknown }>(castJsonPath(bookDir))).catch((e) => {
    if ((e as Error)?.name === 'SyntaxError') return null; // damaged: a re-parse goes to the carryover
    throw e;
  });
  if (Array.isArray(cast?.characters) && cast.characters.length > 0) return true;
  try {
    return !!(await readSavedVoices(bookDir))?.characters?.length;
  } catch (e) {
    if (e instanceof SavedVoicesDamagedError) return false;
    throw e;
  }
}

export type ConflictStrategy = 'rename' | 'overwrite' | 'fail';

export interface ImportPortableBundleOptions {
  onConflict?: ConflictStrategy;
  /** The largest a non-audio entry may be, in bytes. Audio is streamed and has
      no such limit. */
  maxEntryBytes?: number;
}

const MAX_ENTRY_BYTES = 100 * 1024 * 1024;

/* For the overwrite's removals: a file held for a moment (antivirus, a reader)
   is tried again, as `renameWithRetry` does for its renames. Node documents `maxRetries` as
   needing `recursive`, but its code honours it without (checked in Node 24.16 to 27). */
const RM_LOCKED = { force: true, maxRetries: 5, retryDelay: 100 };

export interface ImportPortableBundleResult {
  bookId: string;
  targetPath: string;
  importedFiles: number;
  conflict?: { strategy: ConflictStrategy; renamedTo?: string };
  restored: RestoredLevel;
}

/** How complete the restore is: `no-cast` = a confirmed book whose bundle has no
    cast.json, or one without characters; `not-confirmed` = the cast was never confirmed. */
export type RestoredLevel = 'complete' | 'no-cast' | 'not-confirmed';

const LIBRARY_CHANGED = 'The library changed while this book was being imported; try again.';

export class BundleConflictError extends Error {
  readonly existingPath: string;
  constructor(existingPath: string) {
    super(`bundle_conflict: a book already exists at ${existingPath}`);
    this.name = 'BundleConflictError';
    this.existingPath = existingPath;
  }
}

export class InvalidBundleError extends Error {
  readonly reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.name = 'InvalidBundleError';
    this.reason = reason;
  }
}

/* What a failed pre-claim replay refuses the overwrite with. No message here
   carries a path; the raw error goes to the log. */
function replayRefusal(err: unknown): unknown {
  if (err instanceof BookBusyError || err instanceof BookStateUnreadableError) return err;
  console.warn('[portable-import] a pending take journal refused the overwrite', err);
  const failure = classifyReplayFailure(err);
  if (failure === 'move') return new TakeRepairPendingError({ bookWide: true, cause: err });
  const message =
    failure === 'conflict'
      ? TAKE_JOURNAL_CONFLICT_ERROR
      : requestFailureMessageFs(err, FS_FAILURE_REQUEST_ERROR);
  return new BookTakesError(message, err);
}

/* #4320 (R5-5, R6-7, R8-5) -- finish the target's pending take journals before
   the overwrite swaps `state.json`, and BEFORE it takes the workspace-wide path
   claim (a replay can decode and can wait out held files). Chapters the bundle
   carries are replayed without lazy migration; the others are reconciled whole.
   A failure refuses the import with nothing swapped.
   Lock order here: `book-op` → `book` → `state-json`, and `book-op` → `revisions`; never nested. */
async function replayBeforeOverwrite(
  handle: AnyBookHandle,
  carried: ReadonlySet<string>,
): Promise<void> {
  try {
    const listing = await listTakeJournals(handle);
    await reconcileBook(handle, listing, { touches: 'book-wide' });
    const local = await readBookStateOrThrow(handle.bookDir);
    for (const { slug } of local?.chapters ?? []) {
      if (!carried.has(slug)) await reconcileSlug(handle, slug, { listing });
    }
    for (const slug of carried) {
      if (listing.journals.has(slug)) await settleCarriedSlug(handle, slug);
    }
  } catch (err) {
    throw replayRefusal(err);
  }
}

/** An opened bundle: what is not audio in memory, the audio still in the zip. */
interface OpenBundle {
  entries: Map<string, Buffer>;
  /** The `cover.*` entries in zip order, each read only when asked for. */
  covers: Map<string, () => Promise<Buffer>>;
  audio: Map<string, Entry>;
  writeAudio: (entry: Entry, dest: string) => Promise<void>;
  /** Resolves once the source file is closed. */
  close: () => Promise<void>;
}

/* What reading the zip threw, as the importer reports it. A file system error
   (it has a `syscall`, and its message a path) is not the bundle's fault. */
function zipFailure(err: unknown): unknown {
  if (err instanceof InvalidBundleError || (err as NodeJS.ErrnoException).syscall) return err;
  return new InvalidBundleError(
    'malformed_zip',
    `Bundle could not be read as a zip archive: ${(err as Error).message}`,
  );
}

/* The non-audio names the importer uses, apart from `cover.*` and the manuscript
   state.json names. An entry under any other name is never read, and of the
   covers only those tried for the one cover. */
const USED_NAMES: readonly string[] = [
  'MANIFEST.json',
  'state.json',
  'change-log.json',
  'manuscript-hints.json',
  ...PORTABLE_CAST_FILES,
  PORTABLE_EDITS_FILE,
];

/* An unreadable state.json is refused by the importer, not here. */
function manuscriptNameOf(state: Buffer | undefined): string | undefined {
  try {
    return (JSON.parse(state!.toString('utf8')) as { manuscriptFile?: string }).manuscriptFile;
  } catch {
    return undefined;
  }
}

async function openBundle(source: BundleSource, maxEntryBytes: number): Promise<OpenBundle> {
  const { zip, close } = await openBundleZip(source).catch((e: unknown) => {
    throw zipFailure(e);
  });
  const entries = new Map<string, Buffer>();
  const audio = new Map<string, Entry>();
  const others = new Map<string, Entry>();
  const covers = new Map<string, () => Promise<Buffer>>();
  const read = async (entry: Entry): Promise<Buffer> => {
    /* The declared size is enforced by yauzl while the entry is read. */
    if (entry.uncompressedSize > maxEntryBytes) {
      throw new InvalidBundleError(
        'entry_too_large',
        `Bundle entry "${entry.fileName}" is too large to import.`,
      );
    }
    return readEntryBuffer(zip, entry);
  };
  const keep = async (entry: Entry): Promise<void> => {
    entries.set(entry.fileName, await read(entry));
  };
  try {
    await forEachEntry(zip, async (entry) => {
      (entry.fileName.startsWith('audio/') ? audio : others).set(entry.fileName, entry);
    });
    /* state.json first: it names the manuscript. */
    const stateEntry = others.get('state.json');
    if (stateEntry) await keep(stateEntry);
    const manuscript = manuscriptNameOf(entries.get('state.json'));
    for (const [name, entry] of others) {
      if (name === 'state.json') continue;
      if (USED_NAMES.includes(name) || name === manuscript) await keep(entry);
      else if (name.startsWith('cover.')) {
        covers.set(name, () =>
          read(entry).catch((e: unknown) => {
            throw zipFailure(e);
          }),
        );
      }
    }
  } catch (e) {
    await close();
    throw zipFailure(e);
  }
  return {
    entries,
    covers,
    audio,
    writeAudio: (entry, dest) =>
      writeEntryToFile(zip, entry, dest).catch((e: unknown) => {
        throw zipFailure(e);
      }),
    close,
  };
}

/** Append " (imported)" / " (imported 2)" / … to the title until the
    resulting bookDir doesn't exist. Returns the resolved bookDir path,
    and the adjusted title.

    The first-collision suffix is " (imported)" rather than " (imported 1)"
    because a single re-import (the common case) should produce a clean
    label; numeric suffixes only appear when the user is importing the same
    bundle multiple times.

    `attempts` is capped at 100 to keep a runaway-loop bug visible — a
    workspace with 100 colliding imports is almost certainly a script gone
    wrong. */
function resolveRenamedTarget(
  author: string,
  series: string,
  baseTitle: string,
): { bookDir: string; title: string } {
  for (let i = 0; i < 100; i += 1) {
    const suffix = i === 0 ? ' (imported)' : ` (imported ${i + 1})`;
    const title = `${baseTitle}${suffix}`;
    const bookDir = bookDirByDisplay(author, series, title);
    if (!existsSync(bookDir)) {
      return { bookDir, title };
    }
  }
  throw new Error('bundle_conflict: too many colliding imports; aborting after 100 attempts');
}

export async function importPortableBundle(
  source: BundleSource,
  opts: ImportPortableBundleOptions = {},
): Promise<ImportPortableBundleResult> {
  ensureWorkspace();
  const bundle = await openBundle(source, opts.maxEntryBytes ?? MAX_ENTRY_BYTES);
  try {
    return await importOpenBundle(bundle, opts.onConflict ?? 'rename');
  } finally {
    await bundle.close();
  }
}

async function importOpenBundle(
  bundle: OpenBundle,
  strategy: ConflictStrategy,
): Promise<ImportPortableBundleResult> {
  const { entries } = bundle;
  /* MANIFEST + state.json are mandatory. Missing either → InvalidBundleError
     with a precise reason so the route can return a 400 with copy that
     doesn't say "something went wrong". */
  const manifestRaw = entries.get('MANIFEST.json');
  if (!manifestRaw) {
    throw new InvalidBundleError('missing_manifest', 'Bundle is missing MANIFEST.json.');
  }
  let manifest: PortableBundleManifest;
  try {
    manifest = JSON.parse(manifestRaw.toString('utf8')) as PortableBundleManifest;
  } catch (e) {
    throw new InvalidBundleError(
      'malformed_manifest',
      `MANIFEST.json is not valid JSON: ${(e as Error).message}`,
    );
  }
  if (typeof manifest.schemaVersion !== 'number') {
    throw new InvalidBundleError(
      'unknown_schema',
      `MANIFEST.json has no schemaVersion. Expected ${PORTABLE_SCHEMA_VERSION}.`,
    );
  }
  if (manifest.schemaVersion > PORTABLE_SCHEMA_VERSION) {
    throw new InvalidBundleError(
      'unsupported_schema',
      `Bundle MANIFEST.schemaVersion=${manifest.schemaVersion} but this server only understands up to ${PORTABLE_SCHEMA_VERSION}.`,
    );
  }

  const stateRaw = entries.get('state.json');
  if (!stateRaw) {
    throw new InvalidBundleError('missing_state', 'Bundle is missing state.json.');
  }
  let state: BookStateJson;
  try {
    state = JSON.parse(stateRaw.toString('utf8')) as BookStateJson;
  } catch (e) {
    throw new InvalidBundleError(
      'malformed_state',
      `state.json is not valid JSON: ${(e as Error).message}`,
    );
  }
  if (!state.title || !state.author || !state.manuscriptFile) {
    throw new InvalidBundleError(
      'incomplete_state',
      'state.json is missing one of: title, author, manuscriptFile.',
    );
  }

  /* #6396 -- checked on the entries, so a refused bundle writes nothing. */
  const cast = entries.get('cast.json');
  const castProblem = cast && checkPortableCast(cast);
  if (castProblem) {
    throw new InvalidBundleError('malformed_cast', `cast.json ${castProblem}.`);
  }
  const edits = entries.get(PORTABLE_EDITS_FILE);
  const editsProblem = edits && checkPortableEdits(edits);
  if (editsProblem) {
    throw new InvalidBundleError('malformed_edits', `${PORTABLE_EDITS_FILE} ${editsProblem}.`);
  }
  const castHasRows = !!(cast && readPortableCast(cast)?.characters.length);
  const restored: RestoredLevel =
    state.castConfirmed !== true ? 'not-confirmed' : castHasRows ? 'complete' : 'no-cast';

  const author = state.author;
  const series = state.series || STANDALONES_SERIES;
  const baseTitle = state.title;

  /* #3711 -- stage EVERY entry into `<workspace>/.staging/<nonce>/` first. That
     is outside `books/` and on the same volume, with no lock and no write under
     `books/`: a slow bundle never holds the path claim, and a half-written book
     is never visible to a scan or a resolve. The tree mirrors the final book
     folder, so a fresh/`rename` import is placed by ONE directory rename. */
  const stage = await makeStagingDir();
  try {
    /* Staged files, relative to the book folder (state.json first, as before: the
       overwrite path renames them over live files in this order). */
    const stagedRel: string[] = [];
    /* A bundle-supplied name (state.manuscriptFile, an audio/ entry) must land
       inside `root`. yauzl already refuses `..` entry names, but that is a
       dependency default this write must not lean on. */
    const stagedDest = async (rel: string, root: string = stage): Promise<string> => {
      const dest = join(stage, rel);
      try {
        assertContained(root, dest);
      } catch {
        throw new InvalidBundleError(
          'unsafe_path',
          `Bundle entry "${rel}" escapes the book folder.`,
        );
      }
      await mkdir(dirname(dest), { recursive: true });
      return dest;
    };
    const stageFile = async (rel: string, buf: Buffer): Promise<void> => {
      await writeFile(await stagedDest(rel), buf);
      stagedRel.push(rel);
    };
    const stateRel = relative(stage, stateJsonPath(stage));
    /* The final state.json is written once the bookId and title are decided under
       the claim; reserve its slot (and the directory skeleton) now. */
    stagedRel.push(stateRel);
    await mkdir(dotAudiobook(stage), { recursive: true });
    await mkdir(audioDir(stage), { recursive: true });

    const manuscriptBuf = entries.get(state.manuscriptFile);
    if (!manuscriptBuf) {
      throw new InvalidBundleError(
        'missing_manuscript',
        `Bundle references manuscript ${state.manuscriptFile} but the file is absent.`,
      );
    }
    await stageFile(state.manuscriptFile, manuscriptBuf);

    /* Optional top-level entries: cover.{jpg,png,…}, change-log.json,
       manuscript-hints.json, the cast files and manuscript-edits.json. */
    const castAndEditsNames: readonly string[] = [...PORTABLE_CAST_FILES, PORTABLE_EDITS_FILE];
    /* Their staged paths: the overwrite places them in its own steps. */
    const castAndEditsRel = new Set<string>();
    for (const [name, buf] of entries.entries()) {
      if (name === 'MANIFEST.json' || name === 'state.json') continue;
      if (name === state.manuscriptFile) continue;
      /* Cover, change-log, manuscript-hints, the cast files and the edits land
         in .audiobook/. A name outside `USED_NAMES` was never read, so a
         forward-compat writer adding fields doesn't break older importers. */
      if (name === 'change-log.json') {
        await stageFile(relative(stage, join(dotAudiobook(stage), 'change-log.json')), buf);
        continue;
      }
      if (name === 'manuscript-hints.json') {
        await stageFile(
          relative(stage, join(dotAudiobook(stage), 'manuscript-hints.json')),
          buf,
        );
        continue;
      }
      if (castAndEditsNames.includes(name)) {
        /* cast.json and the edits passed their check above. A damaged carryover is staged as it
           is (#6868): its voices are still in it, and the book's next analysis asks. */
        if (name !== 'cast-reuse-carryover.json' && !isPortableJson(buf)) {
          console.warn(`[import] skipping ${name}: not valid JSON`);
          continue;
        }
        const rel = relative(stage, join(dotAudiobook(stage), name));
        await stageFile(rel, buf);
        castAndEditsRel.add(rel);
        continue;
      }
    }

    /* #3535: re-encode the cover to a clean JPEG like every other cover path,
       and store it as cover.jpg whatever the entry's extension. Every cover.*
       entry shares that one destination, so stage at most one: an exact
       cover.jpg first, else the first that decodes. An undecodable entry is
       skipped (the book still imports), like an unknown entry, and one after the
       cover is not read. */
    const covers = [...bundle.covers].sort(
      ([a], [b]) => Number(b === 'cover.jpg') - Number(a === 'cover.jpg'),
    );
    let coverStaged = false;
    for (const [name, readCover] of covers) {
      if (coverStaged) {
        console.warn(`[import] skipping extra cover entry ${name}: one cover per bundle`);
        continue;
      }
      const buf = await readCover();
      try {
        const jpeg = await reencodeToJpeg(buf, { tolerant: true });
        await stageFile(relative(stage, join(dotAudiobook(stage), 'cover.jpg')), jpeg);
        coverStaged = true;
      } catch (e) {
        console.warn(`[import] skipping undecodable cover entry ${name}: ${(e as Error).message}`);
      }
    }

    /* Audio entries — audio/<slug>.<ext>. Restored into <bookDir>/audio/. */
    const audioRoot = audioDir(stage);
    for (const [name, entry] of bundle.audio) {
      const relPath = name.slice('audio/'.length);
      if (!relPath) continue;
      const rel = relative(stage, join(audioRoot, relPath));
      await bundle.writeAudio(entry, await stagedDest(rel, audioRoot));
      stagedRel.push(rel);
    }

    /* #4320 -- the overwrite installs these through the take module, never
       through its rename loop. Listed now, while the staged tree is whole. */
    const bundleChapters = Array.isArray(state.chapters) ? state.chapters.filter(Boolean) : [];
    const bundleTakes = listBundleTakes(audioRoot, bundleChapters);
    const carriedSlugs = new Set(bundleTakes.map((t) => t.chapter.slug));
    const stagedAudioPrefix = `${relative(stage, audioRoot)}${sep}`;

    /* Re-serialise state.json from the in-memory shape instead of writing
       stateRaw verbatim, so the decided bookId / title actually land on disk. A
       bundle state.json with no `language` lands as an explicit `language: null`
       (key present); a bundle that carries a language round-trips unchanged. */
    const writeStagedState = (
      bookId: string,
      title: string,
      manuscriptId: string | undefined = state.manuscriptId,
      /* Plan 290 -- the overwrite leaves a local manuscript-edits.json beside the
         bundle's chapter list, and a fresh import keeps the bundle's own marker
         when it carries the edits the marker describes (#6396). */
      sentencesPredateChapters = false,
      /* #7007 -- as with the marker above, only the caller decides. */
      voicesWaiting?: true,
    ): Promise<void> =>
      writeFile(
        stateJsonPath(stage),
        JSON.stringify(
          /* Plan 289 — the bundle's own editEpoch is overwritten, never kept: an
             export/delete/re-import of the same book must move every revision
             token, even when the bundle's manuscriptId is kept. */
          {
            ...state,
            title,
            bookId,
            manuscriptId,
            language: state.language ?? null,
            editEpoch: mintEditEpoch(),
            /* Plan 290 -- server-only like editEpoch: only the caller decides
               (undefined is not serialised), whatever the bundle's state.json
               carries. */
            sentencesPredateChapters: sentencesPredateChapters ? (true as const) : undefined,
            voicesWaiting,
          },
          null,
          2,
        ),
        'utf8',
      );

    /* #3823 -- a book whose manuscriptId ANOTHER book already carries (a renamed
       copy, an id-taken re-import into a free folder, an overwrite of a different
       book) gets its own: one in-memory ManuscriptRecord per id, so a shared id
       lets restructuring one twin rewrite the hints the other reads. An unused id
       is kept. The staged hints entries are keyed by the id they were written
       under, so re-key them to the fresh one or the copy's own hints stop
       validating (`manuscriptId` mismatch -> re-parse). A hints file the reader
       would reject anyway (unparseable, no `entries` array) is dropped instead:
       the copy re-parses, as it would have; a non-object entry is left alone.
       Analysis state and the analyzer cache are not in a bundle; the edits are
       (#6396) and are not keyed by the id. */
    const freshManuscriptId = async (
      ids: TakenIds,
    ): Promise<string | undefined> => {
      if (!state.manuscriptId || !manuscriptIdTakenIn(ids, state.manuscriptId)) {
        return state.manuscriptId;
      }
      const manuscriptId = 'mns_' + nanoid(10);
      const hintsPath = manuscriptHintsJsonPath(stage);
      if (existsSync(hintsPath)) {
        let file: { entries?: unknown } | null = null;
        try {
          file = JSON.parse(await readFile(hintsPath, 'utf8')) as { entries?: unknown } | null;
        } catch {
          /* unparseable: dropped below */
        }
        if (file && typeof file === 'object' && Array.isArray(file.entries)) {
          for (const entry of file.entries) {
            if (entry && typeof entry === 'object') {
              (entry as { manuscriptId?: string }).manuscriptId = manuscriptId;
            }
          }
          await writeFile(hintsPath, JSON.stringify(file, null, 2), 'utf8');
        } else {
          await rm(hintsPath, { force: true });
          const rel = relative(stage, hintsPath);
          const at = stagedRel.indexOf(rel);
          if (at >= 0) stagedRel.splice(at, 1);
        }
      }
      return manuscriptId;
    };

    /* The id a NEW book gets: the bundle's own when nothing in the workspace
       carries it, else a minted one (never two books with one id). Called under
       the claim. */
    const idForNewBook = (ids: TakenIds, title: string, keepBundleId: boolean): string =>
      keepBundleId && state.bookId && !bookIdTakenIn(ids, state.bookId)
        ? state.bookId
        : mintBookIdFrom(ids, author, series, title);

    /* #6396 (plan 316 §4) -- the rows a copy needs voices of its own for: those
       of cast.json, or of the carryover when cast.json is absent or empty. A damaged
       carryover (#6868) gives none. */
    const carryover = entries.get('cast-reuse-carryover.json');
    const carryoverDamaged = carryover !== undefined && savedVoicesTextDamaged(carryover.toString('utf8'));
    const voiceRows = (['cast.json', 'cast-reuse-carryover.json'] as const)
      .map((name) => {
        const bytes = entries.get(name);
        const usable = name === 'cast.json' || !carryoverDamaged;
        return { name, bytes, file: usable && bytes && readPortableCast(bytes) };
      })
      .find((candidate) => candidate.file && candidate.file.characters.length > 0);
    /* Another book here has the bundle's id, so this one is a copy beside it. */
    const isCopy = (ids: TakenIds): boolean =>
      !!state.bookId && bookIdTakenIn(ids, state.bookId);
    /* Stages those rows: on voices of their own for a copy, else byte for byte.
       Returns what removes the voices again. */
    const stageVoiceRows = async (copy: boolean): Promise<() => Promise<void>> => {
      if (!voiceRows?.file || !voiceRows.bytes) return async () => {};
      const dest = join(dotAudiobook(stage), voiceRows.name);
      if (!copy) {
        await writeFile(dest, voiceRows.bytes);
        return async () => {};
      }
      const made = await mintVoicesForBookCopy(voiceRows.file.characters, state.bookId);
      const undo = (): Promise<void> =>
        made.undo().catch((e) => console.warn('[portable-import] could not remove copied voices', e));
      try {
        await writeFile(
          dest,
          JSON.stringify({ ...voiceRows.file, characters: made.rows }, null, 2),
          'utf8',
        );
      } catch (e) {
        await undo();
        throw e;
      }
      return undo;
    };

    /* Fresh / `rename` import. Under the claim ONLY: collision check -> bookId ->
       mkdir the parents -> one directory rename of the staged tree into place.
       null = `copy`, decided before the claim, no longer holds: nothing placed. */
    const placeStaged = (copy: boolean): Promise<ImportPortableBundleResult | null> =>
      withBookPathClaim(async () => {
        let bookDir = bookDirByDisplay(author, series, baseTitle);
        let title = baseTitle;
        let renamedTo: string | undefined;
        if (existsSync(bookDir)) {
          /* 'fail' -- or an 'overwrite' whose target is not a book we can lock. */
          if (strategy !== 'rename') throw new BundleConflictError(bookDir);
          const renamed = resolveRenamedTarget(author, series, baseTitle);
          bookDir = renamed.bookDir;
          title = renamed.title;
          renamedTo = bookDir;
        }
        /* ONE walk under the claim answers the bookId and manuscriptId decisions. */
        const ids = await takenBookIds();
        if (voiceRows && isCopy(ids) !== copy) return null;
        const bookId = idForNewBook(ids, title, renamedTo === undefined);
        const manuscriptId = await freshManuscriptId(ids);
        await writeStagedState(
          bookId,
          title,
          manuscriptId,
          edits !== undefined && state.sentencesPredateChapters === true,
          bundleWaits || (!voiceRows && carryoverDamaged) ? true : undefined,
        );
        await mkdir(dirname(bookDir), { recursive: true });
        /* Placed under the target's state-json lock too (#3625: every bundle
           promotion holds it), so no state.json writer of that path interleaves. */
        await withStateJsonLock(stateJsonPath(bookDir), () => renameWithRetry(stage, bookDir));
        return {
          bookId,
          targetPath: bookDir,
          importedFiles: stagedRel.length,
          restored,
          ...(renamedTo ? { conflict: { strategy: 'rename' as const, renamedTo } } : {}),
        };
      });

    /* #6396 -- the voices of a copy are made before the claim, on an unlocked
       look at the library, and removed unless the book was placed. A library that
       changed by the time of the claim starts this over once. */
    const placeFresh = async (): Promise<ImportPortableBundleResult> => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const copy = voiceRows !== undefined && isCopy(await takenBookIds());
        const undo = await stageVoiceRows(copy);
        let placed: ImportPortableBundleResult | null = null;
        try {
          placed = await placeStaged(copy);
        } finally {
          if (!placed) await undo();
        }
        if (placed) return placed;
      }
      throw new RetryableForkError(LIBRARY_CHANGED);
    };

    /* #6396 (plan 316 §5) -- what an overwrite replaces beyond the plain files. */
    const stagedSidecar = (name: string): string | undefined => {
      const rel = relative(stage, join(dotAudiobook(stage), name));
      return castAndEditsRel.has(rel) ? rel : undefined;
    };
    const editsRel = stagedSidecar(PORTABLE_EDITS_FILE);
    /* A cast with no characters is no cast to replace the local one with (#6940), and neither is
       a damaged carryover (#6868). */
    const bundleHasCast = voiceRows !== undefined;
    /* #7007 -- the bundle's own voices are the waiting ones: rows in its carryover, none in
       its cast.json. */
    const bundleWaits = voiceRows?.name === 'cast-reuse-carryover.json';
    const restores = bundleHasCast || editsRel !== undefined;

    /* 'overwrite' into an existing folder, under the claim: re-check the target
       still carries `expectedId` (null = it carried none), else it is a conflict.
       null = `copy`, decided before the claim, no longer holds: nothing written.
       Then, in this order (plan 316 §5):
         1. rename the staged files over the live ones, state.json first, holding
            state-json(target);
         2. under the cast lock and then the history lock, replace the cast files
            as a set;
         3. clear the analysis cache (in the `finally`);
         4. take the stale-sentences marker off;
         5. install each chapter take, through `handle` (#4320, A14).
       `audio/` is in no rename loop. Files only on disk are LEFT IN PLACE, except
       the local manuscript-hints.json, edits, script review and cast files that
       the bundle replaces. */
    const commitOverwrite = (
      targetDir: string,
      expectedId: string | null,
      handle: AnyBookHandle,
      copy: boolean,
      onVoicesPlaced: () => void,
    ): Promise<ImportPortableBundleResult | null> =>
      withBookPathClaim(async () => {
        /* A read error is the curated refusal, never "carries no id" (review pass 4). */
        const live = await readBookStateOrThrow(targetDir);
        if (!existsSync(targetDir) || (live?.bookId ?? null) !== expectedId) {
          throw new BundleConflictError(targetDir);
        }
        /* #3823 -- mint a fresh manuscriptId only when this write would ADD a
           carrier of an id another book holds. A target that already carries the
           bundle's id keeps it, whatever twins or unreadable siblings exist (it
           adds no carrier, and its id-keyed ledger / analyzer cache stay attached,
           unless the overwrite marks the saved sentences stale -- then the
           analyzer cache is cleared below, owner round 11); pre-existing twins
           are not repaired here. */
        const ids = await takenBookIds();
        if (voiceRows && (expectedId !== state.bookId && isCopy(ids)) !== copy) return null;
        const bookId = expectedId ?? idForNewBook(ids, baseTitle, true);
        const manuscriptId =
          state.manuscriptId && live?.manuscriptId === state.manuscriptId
            ? state.manuscriptId
            : await freshManuscriptId(ids);
        /* Plan 290 (#3837, round 10) -- a bundle with no cast and no edits leaves
           the local manuscript-edits.json in place. Its saved sentences are
           stale only if the bundle's chapter list or extractor stamp (#4217) differs
           from the one they are keyed to (the target's current state, `live`, read
           above under this same hold), or the target is already marked. Read under this hold
           (book-op for an existing id -> the claim); unknown edits content
           (corrupt / unreadable) counts as sentences.
           #6396 -- a bundle that replaces them is marked whenever there is anything
           to be half replaced, so a stop before step 4 leaves the safe answer. */
        const localEdits = await readEditsForHintsCheck(targetDir);
        const editsPredate = restores
          ? editsRel !== undefined || editsMayHoldSentences(localEdits)
          : swapLeavesStaleEvidence(localEdits, state, live);
        /* #7007 -- a bundle with a cast replaces the local cast files, so the note is
           settled after step 2; until then either side keeps it. Without one the local
           files stay (or a damaged carryover joins them), and they decide. */
        const noted = live?.voicesWaiting === true;
        let voicesWaiting: true | undefined;
        if (bundleHasCast) {
          voicesWaiting = noted || bundleWaits ? true : undefined;
        } else if (carryoverDamaged) {
          /* Step 2 places it in a book with no voices of its own. A local file that cannot
             be read stops the import here, before anything is written. */
          await hasLocalVoices(targetDir);
          voicesWaiting = (await hasCastRows(targetDir)) ? undefined : true;
        } else {
          voicesWaiting = await noteAfterSwap(targetDir, noted);
        }
        await writeStagedState(bookId, baseTitle, manuscriptId, editsPredate, voicesWaiting);
        /* #3703 -- the manuscript on disk is becoming the bundle's, so a local
           restructure's hints describe another book's bodies and can still
           validate (same uuid sequence, same manuscript bytes). The hints file
           is therefore settled the moment the bundle's state.json is live -- the
           bundle's own renamed in right behind it, or, when the bundle carries
           none, the local one removed -- NOT after the loop: a later rename
           failing (EBUSY on the manuscript or an audio file) would otherwise
           leave the restored state beside the stale local file. */
        const hintsRel = relative(stage, manuscriptHintsJsonPath(stage));
        const bundleHasHints = stagedRel.includes(hintsRel);
        const order = [
          stateRel,
          ...(bundleHasHints ? [hintsRel] : []),
          ...(editsRel !== undefined ? [editsRel] : []),
          ...stagedRel.filter(
            (rel) =>
              rel !== stateRel &&
              rel !== hintsRel &&
              !castAndEditsRel.has(rel) &&
              !rel.startsWith(stagedAudioPrefix),
          ),
        ];
        const takeFiles = bundleTakes.reduce((n, t) => n + t.parts.length, 0);
        const skipped =
          stagedRel.filter((rel) => rel.startsWith(stagedAudioPrefix)).length - takeFiles;
        if (skipped > 0) {
          console.warn(`[import] ${skipped} audio entries are not part of a chapter take; not installed`);
        }
        /* Whether the bundle's state.json (the first rename) landed. */
        let stateLanded = false;
        let castPlaced = 0;
        try {
          await withStateJsonLock(stateJsonPath(targetDir), async () => {
            for (const [i, rel] of order.entries()) {
              const dest = join(targetDir, rel);
              await mkdir(dirname(dest), { recursive: true });
              await renameWithRetry(join(stage, rel), dest);
              if (i === 0) stateLanded = true;
              if (i === 0 && !bundleHasHints) {
                await rm(manuscriptHintsJsonPath(targetDir), RM_LOCKED);
              }
              if (i === 0 && restores) {
                /* Both name characters of the cast being replaced. */
                if (editsRel === undefined) {
                  await rm(manuscriptEditsJsonPath(targetDir), RM_LOCKED);
                }
                await rm(scriptReviewLedgerJsonPath(targetDir), RM_LOCKED);
              }
            }
          });
          if (bundleHasCast) {
            /* After state-json is released: `cast` is never taken under it. */
            await withCastLock(targetDir, () =>
              withCastIdHistoryLock(targetDir, async () => {
                for (const name of PORTABLE_CAST_FILES) {
                  const rel = stagedSidecar(name);
                  const dest = join(dotAudiobook(targetDir), name);
                  /* #6868 -- a damaged local one still holds voices: kept under another name. */
                  if (name === 'cast-reuse-carryover.json') {
                    await setAsideDamagedSavedVoices(targetDir, { orUnreadable: true });
                  }
                  if (rel === undefined) {
                    await rm(dest, RM_LOCKED);
                    continue;
                  }
                  await renameWithRetry(join(stage, rel), dest);
                  castPlaced += 1;
                  if (name === voiceRows?.name) onVoicesPlaced();
                }
              }),
            );
          } else if (carryoverDamaged) {
            /* #6868 -- placed as it is, so that the next analysis asks, but only in a book with no
               voices of its own to lose. */
            await withCastLock(targetDir, async () => {
              if (await hasLocalVoices(targetDir)) {
                console.warn(
                  "[import] the bundle's cast-reuse-carryover.json is damaged; the local cast files are kept",
                );
                return;
              }
              await setAsideDamagedSavedVoices(targetDir);
              const dest = join(dotAudiobook(targetDir), 'cast-reuse-carryover.json');
              await renameWithRetry(join(dotAudiobook(stage), 'cast-reuse-carryover.json'), dest);
              castPlaced += 1;
            });
          }
          /* #4320 (A14) -- after the loop, never inside it: the stamp takes
             `book` -> `state-json`, which is not re-entrant. A failed chapter is
             parked until the others are in, then thrown. */
          if (!restores) await replaceTakesFromBundle(handle, bundleTakes);
        } finally {
          /* PR #3714 review pass 5 -- the manuscript on disk was replaced, so a
             warm ManuscriptRecord for the old id or the id now written is stale: drop
             both (a minted id's other carrier is untouched), and the next reader
             (a restructure, an analysis start) re-hydrates from disk. In a `finally`: an overwrite that fails part-way
             has still replaced some files, so the warm record is stale either way. */
          if (live?.manuscriptId) removeManuscript(live.manuscriptId);
          if (manuscriptId) removeManuscript(manuscriptId);
          /* Plan 290 (#3837, owner round 11) -- a state.json that landed with the
             marker means the analysis cache of the id the book keeps holds takes
             keyed to the chapter list just replaced; a main run would replay them
             as current and clear the marker over them. Clear it, as a restructure
             does while the marker is set (refreshCacheFromEdits). The cache file
             is not under the state-json lock, so this runs after it, still under
             the claim. In the `finally` for the same reason as above: a later
             rename failing does not undo the state.json that landed. Last, so
             a failure here cannot skip the record drops. */
          /* #6396 -- replaced cast or edits make the cache stale either way. */
          if ((restores || editsPredate) && stateLanded && manuscriptId) {
            await clearAnalysisCacheWithRetry(manuscriptId);
          }
        }
        if (restores) {
          /* The bundle's own marker describes the edits it carries, so it stays. */
          const staleMarker = editsRel === undefined || state.sentencesPredateChapters !== true;
          await updateStateAtDir(targetDir, (fresh) => {
            const unmark = staleMarker && !!fresh.sentencesPredateChapters;
            /* #7007 -- the bundle's cast is in place, so nothing waits. */
            const unnote = bundleHasCast && !bundleWaits && !!fresh.voicesWaiting;
            if (!unmark && !unnote) return null;
            return {
              ...fresh,
              ...(unmark ? { sentencesPredateChapters: undefined } : {}),
              ...(unnote ? { voicesWaiting: undefined } : {}),
            };
          });
          await replaceTakesFromBundle(handle, bundleTakes);
        }
        return {
          bookId,
          targetPath: targetDir,
          importedFiles: order.length + castPlaced + takeFiles,
          restored,
        };
      });

    /* #6396 (plan 316 §4, §5) -- the overwritten book keeps its own id. When that
       is not the bundle's and another book has the bundle's, its rows need voices
       of their own, made before the claim as for a fresh copy. They stay once the
       cast naming them is on disk. */
    const overwriteWithVoices = async (
      targetDir: string,
      expectedId: string | null,
      handle: AnyBookHandle,
    ): Promise<ImportPortableBundleResult> => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const copy =
          voiceRows !== undefined && expectedId !== state.bookId && isCopy(await takenBookIds());
        const undo = await stageVoiceRows(copy);
        let voicesPlaced = false;
        let written: ImportPortableBundleResult | null = null;
        try {
          written = await commitOverwrite(targetDir, expectedId, handle, copy, () => {
            voicesPlaced = true;
          });
        } finally {
          if (!voicesPlaced) await undo();
        }
        if (written) return written;
      }
      throw new RetryableForkError(LIBRARY_CHANGED);
    };

    const targetDir = bookDirByDisplay(author, series, baseTitle);
    if (strategy === 'overwrite' && existsSync(targetDir)) {
      /* Read the existing id UNLOCKED, take that book's book-op, then the claim
         (lock order: book-op -> book-path-claim). The overwrite KEEPS the existing
         bookId and is refused while a long job is registered for it. */
      /* PR #3714 review pass 4 -- a state that does not parse carries no id
         (null), but a READ failure is not "no id": treating it so skipped book-op
         and the busy refusal and re-id'd a book a render was still writing. It
         is the curated `BookStateUnreadableError`, and nothing is replaced. */
      const existing = await readBookStateOrThrow(targetDir);
      const existingId = existing?.bookId;
      if (!existingId) {
        /* #4320 (R5-7, R6-6) -- no route can reach a book with no id, so there is
           no book-op to take. The unaddressed handle is minted BEFORE the claim
           and held until the overwrite returns: the bundle's state.json gives
           the book an id, and the registered folder refuses take writes to it. */
        const unaddressed = await withBookOpAtDir(targetDir, async (handle) => {
          await replayBeforeOverwrite(handle, carriedSlugs);
          return overwriteWithVoices(targetDir, null, handle);
        });
        if (unaddressed !== BOOK_GONE) return unaddressed;
        /* Skipped: its state cannot be read (that error is thrown here), or the
           folder has another unaddressed holder. */
        await readBookStateOrThrow(targetDir);
        throw new BookBusyError(['unaddressed-sweep']);
      }
      const overwritten = await withBookOp(
        existingId,
        async (book) => {
          const kinds = bookJobKinds(existingId);
          if (kinds.length > 0) throw new BookBusyError(kinds);
          /* The takes are written where the handle says: it must be the target. */
          if (canonicalDirKey(book.bookDir) !== canonicalDirKey(targetDir)) {
            throw new BundleConflictError(targetDir);
          }
          await replayBeforeOverwrite(book, carriedSlugs);
          return overwriteWithVoices(targetDir, existingId, book);
        },
        { hintDir: targetDir },
      );
      if (overwritten !== BOOK_GONE) return overwritten;
      /* The book left the library while we queued: import it as a fresh one. */
    }
    return await placeFresh();
  } finally {
    /* Before the removal: Windows keeps an open file. */
    await bundle.close();
    await rm(stage, { recursive: true, force: true }).catch(() => undefined);
  }
}
