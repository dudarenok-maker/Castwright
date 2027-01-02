/* #7012 — which automatic snapshots belong to a damaged book (one with state
   files of which none parses, as the library scan judges it), and how one is put in place.
   The key is the manuscriptId,
   never a title, a folder name or a date, and nothing is said when it is not
   certain: a wrong answer puts one book's chapters into another. */

import { randomBytes } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { copyFile, readdir, readFile, rm } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { clearAnalysisCacheWithRetry } from '../store/analysis-cache.js';
import { parseManuscript } from '../parsers/index.js';
import { extractorVersionOf, MANUSCRIPT_EXTRACTOR_VERSION } from '../parsers/version.js';
import { buildManuscriptRecord, removeManuscript } from '../store/manuscripts.js';
import {
  BackupRestoreError,
  listBackups,
  markOtherImports,
  type BackupSnapshot,
} from './auto-backup.js';
import { BookBusyError, bookDirsInWalkOrder, bookJobKinds, withBookPathClaim } from './book-op-lock.js';
import { isUnaddressedDir } from './book-dir-key.js';
import { BookLookupHeldError } from './book-state-unreadable.js';
import { withStateJsonLock } from './file-lock.js';
import { judgeParsePairing } from './hints-mismatch.js';
import { normaliseForProof, normaliseSentenceForProof, PROOF_EVIDENCE_MIN_LEN } from './hints-proof.js';
import { readEditsForHintsCheck, sentencesOf, type EditsForCheck } from './hints-proof-io.js';
import { hintsFromPersisted, readManuscriptHints } from './manuscript-hints.js';
import {
  analysisLastOutcomeJsonPath,
  analysisStateJsonPath,
  bookBackupsDir,
  BOOKS_ROOT,
  droppedQuotesJsonPath,
  makeBookId,
  manuscriptHintsJsonPath,
  scriptReviewLedgerJsonPath,
  stateJsonPath,
  WORKSPACE_ROOT,
} from './paths.js';
import { assertHintsPairWithState } from './restructure.js';
import { findDirsByFolderId, type BookStateJson } from './scan.js';
import { mintEditEpoch } from './slice-revision.js';
import { editsMayHoldSentences } from './stale-evidence.js';
import {
  readStateJsonWithRecovery,
  STATE_BACKUP_KEEP,
  writeStateJsonAtomic,
} from './state-migrate.js';

const SNAPSHOT_RE = /^\d{8}-\d{6}\.json$/;
/* A closed string only: a value cut off half way is not an id.
   `\x22` is the quote: a bare one in a pattern hides the rest of this file from the
   state.json guards. */
const MANUSCRIPT_ID_RE = /\x22manuscriptId\x22\s*:\s*\x22([^\x22\\\r\n]+)\x22/g;
const EXTRACTOR_VERSION_RE = /\x22manuscriptExtractorVersion\x22\s*:\s*(\d+)\s*[,}]/;
const OUTDATED_RE = /\x22sentencesPredateChapters\x22\s*:\s*true\b/;
const READS = 32;

/* state.json and its rolling copies, newest first. */
const stateFilesOf = (dir: string): string[] => {
  const state = stateJsonPath(dir);
  return [state, ...Array.from({ length: STATE_BACKUP_KEEP }, (_, i) => `${state}.bak.${i + 1}`)];
};

const isAbsent = (err: unknown) => {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

/** `fn` over `items`, a few at a time, results in order. */
async function inParallel<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: READS }, worker));
  return out;
}

/* A file that is there and cannot be read might name another owner: "in use". */
async function readOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    if (isAbsent(err)) return null;
    console.warn('[damaged-book] read failed', err);
    throw new BookLookupHeldError();
  }
}

async function readState(
  dir: string,
): Promise<{ damaged: boolean; bookId?: string; manuscriptId?: string }> {
  const path = stateJsonPath(dir);
  try {
    const state = await readStateJsonWithRecovery(path);
    /* As scanBook: state files are there and none parsed, also when the main one is missing. */
    if (!state) return { damaged: existsSync(path) || existsSync(`${path}.bak.1`) };
    return { damaged: false, bookId: state.bookId, manuscriptId: state.manuscriptId };
  } catch (err) {
    if (err instanceof SyntaxError) return { damaged: true };
    console.warn('[damaged-book] state.json read failed', err);
    throw new BookLookupHeldError();
  }
}

const idsNamedIn = (text: string | null) =>
  [...(text ?? '').matchAll(MANUSCRIPT_ID_RE)].map((m) => m[1]);

/** Every manuscriptId the folder's files still name, damaged or not. */
async function manuscriptIdsIn(dir: string): Promise<string[]> {
  /* Raw text on purpose: the recovering read has nothing to give for these. */
  const files = [
    ...stateFilesOf(dir),
    analysisLastOutcomeJsonPath(dir),
    analysisStateJsonPath(dir),
    droppedQuotesJsonPath(dir),
    manuscriptHintsJsonPath(dir),
    scriptReviewLedgerJsonPath(dir),
  ];
  const texts = await Promise.all(files.map(readOrNull));
  return texts.flatMap(idsNamedIn);
}

/** The folder of the damaged library row `rowId`, or null when there is not exactly
    one. `folder` (`LibraryBook.folder`) is only compared with the folders the walk
    finds, never used as a path. */
export async function findDamagedBookDir(rowId: string, folder?: string): Promise<string | null> {
  const damaged: string[] = [];
  for (const row of await findDirsByFolderId(rowId)) {
    if (folder !== undefined && row.folder !== folder) continue;
    if ((await readState(row.dir)).damaged) damaged.push(row.dir);
  }
  return damaged.length === 1 ? damaged[0] : null;
}

/** The names in `dir`; none when it is not a folder that exists. */
async function namesIn(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (err) {
    if (isAbsent(err)) return [];
    console.warn('[damaged-book] folder read failed', err);
    throw new BookLookupHeldError();
  }
}

/* A snapshot counts only in the folder of the bookId it names. */
function isInOwnFolder(bookId: string, folderName: string): boolean {
  try {
    return basename(bookBackupsDir(bookId)) === folderName;
  } catch {
    return false;
  }
}

/** Every snapshot file of every book. */
async function allSnapshots(): Promise<Array<{ folder: string; file: string }>> {
  const root = join(WORKSPACE_ROOT, '.backups');
  const folders = await namesIn(root);
  return (
    await inParallel(folders, async (folder) =>
      (await namesIn(join(root, folder)))
        .filter((file) => SNAPSHOT_RE.test(file))
        .map((file) => ({ folder, file })),
    )
  ).flat();
}

/** Those of `files` that name one of `ids`. */
async function snapshotsNaming(
  files: Array<{ folder: string; file: string }>,
  ids: Set<string>,
): Promise<Array<{ bookId: string; file: string }>> {
  const root = join(WORKSPACE_ROOT, '.backups');
  const matches = await inParallel(files, async ({ folder, file }) => {
    const text = await readOrNull(join(root, folder, file));
    if (text === null) return null;
    let value: { bookId?: unknown; manuscriptId?: unknown } | null;
    try {
      value = JSON.parse(text) as typeof value;
    } catch {
      return null;
    }
    const { bookId, manuscriptId } = value ?? {};
    if (typeof manuscriptId !== 'string' || !ids.has(manuscriptId)) return null;
    if (typeof bookId !== 'string' || !isInOwnFolder(bookId, folder)) return null;
    return { bookId, file };
  });
  return matches.filter((m) => m !== null);
}

/** There may be snapshots of the book, but it is not certain whose they are. */
export class SnapshotsUncertainError extends Error {
  constructor() {
    super(
      "Castwright can't tell for certain which snapshots belong to this book, so it offers none. That happens when the book's folder was copied, when the same book was imported again, or when too little of the damaged files is left. If there is a second copy of this book in your library, delete the one you don't need, then try again. Otherwise import a full backup (.zip) or the manuscript, and keep the damaged book until you have what you need from it.",
    );
  }
}

/** The real bookId of the damaged book in `dir` and its snapshots, newest first, each
    of another import marked as in the normal list (#7018); null when there is none.
    Throws `SnapshotsUncertainError` when it is not certain whose they are, and
    `BookLookupHeldError` when a file that could settle it cannot be read. */
export async function findSnapshotsOfDamagedBook(
  dir: string,
): Promise<{ bookId: string; snapshots: BackupSnapshot[] } | null> {
  const named = await manuscriptIdsIn(dir);
  const all = await allSnapshots();
  if (all.length === 0) return null;
  if (named.length === 0) throw new SnapshotsUncertainError();
  const ids = new Set(named);
  const matches = await snapshotsNaming(all, ids);
  if (matches.length === 0) return null;
  const bookIds = new Set(matches.map((m) => m.bookId));
  if (bookIds.size > 1) throw new SnapshotsUncertainError();
  const [bookId] = bookIds;

  /* Could any other folder own them? */
  const others = bookDirsInWalkOrder().filter((other) => other !== dir);
  const claimed = await inParallel(others, async (other) => {
    const state = await readState(other);
    if (!state.damaged && (state.bookId !== undefined || state.manuscriptId !== undefined)) {
      return state.bookId === bookId || ids.has(state.manuscriptId ?? '');
    }
    return (await manuscriptIdsIn(other)).some((id) => ids.has(id));
  });
  if (claimed.includes(true)) throw new SnapshotsUncertainError();

  const files = new Set(matches.map((m) => m.file));
  const snapshots = (await listBackups(bookId)).filter((s) => files.has(s.file));
  /* Two imports named and none by state.json itself: neither is surely the book's own. */
  const [own] = idsNamedIn(await readOrNull(stateFilesOf(dir)[0]));
  if (!own && ids.size > 1) {
    return { bookId, snapshots: snapshots.map((s) => ({ ...s, otherImport: true })) };
  }
  return { bookId, snapshots: await markOtherImports(bookId, own ?? named[0], snapshots) };
}

/** The book is no longer the damaged one that was asked for. */
export class DamagedBookChangedError extends Error {
  constructor() {
    super('Nothing was restored: this book has changed. Reload your library and try again.');
  }
}

export class DamagedCopyError extends Error {
  constructor() {
    super(
      "Nothing was restored: Castwright could not keep a copy of the damaged files. Check free disk space and the book folder's permissions, then try again.",
    );
  }
}

/** Whether a folder behind `rowId` now has a state that names a book. */
async function readsAgain(rowId: string, folder?: string): Promise<boolean> {
  for (const dir of bookDirsInWalkOrder()) {
    const names = relative(BOOKS_ROOT, dir).split(sep);
    if (makeBookId(names[0], names[1], names[2]) !== rowId) continue;
    if (folder !== undefined && names.join('/') !== folder) continue;
    const state = await readState(dir);
    if (!state.damaged && state.bookId !== undefined) return true;
  }
  return false;
}

async function readSnapshot(bookId: string, file: string): Promise<BookStateJson> {
  const text = await readOrNull(join(bookBackupsDir(bookId), file));
  if (text === null) throw new BackupRestoreError('backup not found');
  const value = JSON.parse(text) as Partial<BookStateJson> | null;
  if (!value?.bookId || !value.manuscriptId || !Array.isArray(value.chapters)) {
    throw new BackupRestoreError('backup is corrupt');
  }
  return value as BookStateJson;
}

/* Whether the book's sentences come from the text extraction of `snapshot` (#4217), as
   far as the damaged files tell. When the newest one no longer says, the two extractions
   have to give the same chapters. */
async function sameExtraction(
  dir: string,
  snapshot: BookStateJson,
  stateTexts: Array<string | null>,
): Promise<boolean> {
  const version = extractorVersionOf(snapshot);
  const named = stateTexts.map((t) => EXTRACTOR_VERSION_RE.exec(t ?? '')?.[1]).map((v) => v && Number(v));
  if (named[0]) return named[0] === version;
  if (named.some((v) => v && v !== version)) return false;
  if (version === MANUSCRIPT_EXTRACTOR_VERSION) return true;
  const buffer = await readFile(join(dir, snapshot.manuscriptFile));
  const [then, now] = await Promise.all(
    [version, MANUSCRIPT_EXTRACTOR_VERSION].map(async (extractorVersion) => {
      const { chapters } = await parseManuscript({
        buffer,
        fileName: snapshot.manuscriptFile,
        extractorVersion,
      });
      return JSON.stringify(chapters.map((c) => [c.title, c.body]));
    }),
  );
  return then === now;
}

/* The chapters an analysis would read after this restore, in the snapshot's order, or null
   when they are not certain. A book whose chapters were ever changed has a hints file: its
   newest entry holds the chapters the sentences are keyed to, so the snapshot has to match
   that one. Without the file it is the manuscript as parsed, under the conditions of the
   analysis start check (`parseHintsStartCheck`), and the titles have to agree too: a
   re-parse deletes the file, and the snapshot can be from before it. */
async function chaptersAfterRestore(
  dir: string,
  snapshot: BookStateJson,
): Promise<Array<{ title: string | null; body: string }> | null> {
  const record = await buildManuscriptRecord(dir, snapshot);
  if (!record) return null;
  const file = await readManuscriptHints(dir);
  if (file !== null) {
    const entries = (file as { entries?: unknown[] }).entries?.slice(0, 1);
    const newest = hintsFromPersisted({ ...file, entries }, snapshot, record.sourceSha256!);
    return newest.ok ? newest.hints : null;
  }
  const { chapterHints, parseTitles } = record;
  assertHintsPairWithState(snapshot, chapterHints, parseTitles);
  const pure =
    parseTitles !== undefined &&
    chapterHints.length === parseTitles.length &&
    chapterHints.every((h, i) => h.parseIndex === i);
  const positional =
    snapshot.chapters.every((c, i) => c.id === i + 1) &&
    chapterHints.every((h, i) => h.id === i + 1);
  if (!pure || !positional) return null;
  return chapterHints.map((h, i) => ({ title: parseTitles[i] ?? null, body: h.body }));
}

/* At least this part of a chapter's lines has to be in it when all are too short for
   `judgeParsePairing`, which lets such a chapter pass. */
const SHORT_LINES_IN_CHAPTER = 0.8;

/* Whether the saved sentences are shown to fit the snapshot's chapters. Anything that
   cannot be judged does not fit: a wrong yes would mix chapters up. */
async function sentencesFit(
  dir: string,
  snapshot: BookStateJson,
  edits: EditsForCheck,
): Promise<boolean> {
  if (edits.kind !== 'ok') return false;
  try {
    const stateTexts = await Promise.all(stateFilesOf(dir).map(readOrNull));
    if (stateTexts.some((t) => OUTDATED_RE.test(t ?? ''))) return false;
    if (!(await sameExtraction(dir, snapshot, stateTexts))) return false;
    const parse = await chaptersAfterRestore(dir, snapshot);
    if (!parse) return false;
    const sentences = sentencesOf(edits.value);
    /* `judgeParsePairing` ignores a line of a chapter the snapshot does not have. */
    const known = new Set(snapshot.chapters.map((c) => c.id));
    if (sentences.some((s) => !known.has(s.chapterId))) return false;
    for (const [i, { id }] of snapshot.chapters.entries()) {
      const lines = sentences
        .filter((s) => s.chapterId === id && s.vocalization !== true)
        .map((s) => normaliseSentenceForProof(String(s.text ?? '')));
      if (lines.length === 0 || lines.some((l) => l.length >= PROOF_EVIDENCE_MIN_LEN)) continue;
      const text = normaliseForProof(`${parse[i].title ?? ''}\n${parse[i].body}`);
      if (lines.filter((l) => text.includes(l)).length < lines.length * SHORT_LINES_IN_CHAPTER) return false;
    }
    const verdict = judgeParsePairing({
      stateChapters: snapshot.chapters,
      sentences,
      parse,
      evidenceLess: 'count-id',
    });
    return verdict.kind === 'paired';
  } catch (err) {
    console.warn('[damaged-book] the saved sentences could not be judged', err);
    return false;
  }
}

/* All the copies or none. Without them the next saves push the damaged files out
   of the rolling copies for good. A file whose bytes an earlier try has already
   kept, under whatever name, is not copied again. */
async function keepDamagedFiles(dir: string): Promise<void> {
  const suffix = `.damaged-${new Date().toISOString().replace(/[-:]|\.\d+/g, '')}-${randomBytes(4).toString('hex')}`;
  const kept: string[] = [];
  try {
    const folder = dirname(stateJsonPath(dir));
    const earlier = await Promise.all(
      (await readdir(folder))
        .filter((name) => name.startsWith('state.json') && name.includes('.damaged-'))
        .map((name) => readFile(join(folder, name))),
    );
    for (const path of stateFilesOf(dir)) {
      if (earlier.length > 0) {
        const bytes = await readFile(path).catch((err: unknown) => {
          if (isAbsent(err)) return null;
          throw err;
        });
        if (bytes && earlier.some((e) => e.equals(bytes))) continue;
      }
      /* Listed first: a copy that fails half way leaves a part of a file. */
      kept.push(path + suffix);
      try {
        await copyFile(path, path + suffix, constants.COPYFILE_EXCL);
      } catch (err) {
        if (!isAbsent(err)) throw err;
      }
    }
  } catch (err) {
    console.warn('[damaged-book] copy failed', err);
    await Promise.all(kept.map((path) => rm(path, { force: true }).catch(() => {})));
    throw new DamagedCopyError();
  }
}

/** Put the snapshot `file` in place of the damaged state.json of the library row
    `rowId`, keeping the damaged files beside it, and return the book's real id.
    The caller then restores as for any book. No `book-op` can exist for a folder
    whose state names no book, so the path claim covers it, as for DELETE. Lock
    order: `book-path-claim`, then `state-json`. */
export function placeSnapshotOnDamagedBook(
  rowId: string,
  folder: string | undefined,
  file: string,
): Promise<string> {
  return withBookPathClaim(async () => {
    const dir = await findDamagedBookDir(rowId, folder);
    if (!dir) {
      if (await readsAgain(rowId, folder)) throw new DamagedBookChangedError();
      throw new BackupRestoreError('book not found');
    }
    /* Again, under the claim: the list the user chose from may be old. */
    const found = await findSnapshotsOfDamagedBook(dir);
    if (!found?.snapshots.some((s) => s.file === file)) {
      throw new BackupRestoreError('backup not found');
    }
    const { bookId } = found;
    const kinds = bookJobKinds(bookId);
    if (kinds.length > 0) throw new BookBusyError(kinds);
    /* The startup check may be working in this folder, as DELETE also asks. */
    if (isUnaddressedDir(dir)) throw new BookBusyError(['unaddressed-sweep']);
    const snapshot = await readSnapshot(bookId, file);
    /* Outside the leaf lock: parsing the manuscript takes a while. */
    const edits = await readEditsForHintsCheck(dir);
    const marked =
      snapshot.sentencesPredateChapters === true ||
      (editsMayHoldSentences(edits) && !(await sentencesFit(dir, snapshot, edits)));
    await withStateJsonLock(stateJsonPath(dir), async () => {
      if (!(await readState(dir)).damaged) throw new DamagedBookChangedError();
      await keepDamagedFiles(dir);
      await writeStateJsonAtomic(stateJsonPath(dir), {
        ...snapshot,
        sentencesPredateChapters: marked ? true : undefined,
        language: snapshot.language ?? null,
        editEpoch: mintEditEpoch(),
      });
    });
    removeManuscript(snapshot.manuscriptId);
    /* Here and not only in the restore that follows: if that one fails, a main
       run must not replay takes keyed to another chapter list. */
    if (marked) await clearAnalysisCacheWithRetry(snapshot.manuscriptId);
    return bookId;
  });
}
