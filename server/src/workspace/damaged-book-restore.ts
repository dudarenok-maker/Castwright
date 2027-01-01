/* #7012 — which automatic snapshots belong to a damaged book: one whose state.json
   and rolling copies are all there and none parses. The key is the manuscriptId,
   never a title, a folder name or a date, and nothing is said when it is not
   certain: a wrong answer puts one book's chapters into another. */

import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { listBackups, type BackupSnapshot } from './auto-backup.js';
import { bookDirsInWalkOrder } from './book-op-lock.js';
import { BookLookupHeldError } from './book-state-unreadable.js';
import {
  analysisLastOutcomeJsonPath,
  analysisStateJsonPath,
  bookBackupsDir,
  droppedQuotesJsonPath,
  manuscriptHintsJsonPath,
  scriptReviewLedgerJsonPath,
  stateJsonPath,
  WORKSPACE_ROOT,
} from './paths.js';
import { findDirsByFolderId } from './scan.js';
import { readStateJsonWithRecovery, STATE_BACKUP_KEEP } from './state-migrate.js';

const SNAPSHOT_RE = /^\d{8}-\d{6}\.json$/;
/* A closed string only: a value cut off half way is not an id. */
const MANUSCRIPT_ID_RE = /"manuscriptId"\s*:\s*"([^"\\\r\n]+)"/g;
const READS = 32;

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
  try {
    const state = await readStateJsonWithRecovery(stateJsonPath(dir));
    return { damaged: false, bookId: state?.bookId, manuscriptId: state?.manuscriptId };
  } catch (err) {
    if (err instanceof SyntaxError) return { damaged: true };
    console.warn('[damaged-book] state.json read failed', err);
    throw new BookLookupHeldError();
  }
}

/** Every manuscriptId the folder's files still name, damaged or not. */
async function manuscriptIdsIn(dir: string): Promise<string[]> {
  const state = stateJsonPath(dir);
  /* Raw text on purpose: the recovering read has nothing to give for these. */
  const files = [
    state,
    ...Array.from({ length: STATE_BACKUP_KEEP }, (_, i) => `${state}.bak.${i + 1}`),
    analysisLastOutcomeJsonPath(dir),
    analysisStateJsonPath(dir),
    droppedQuotesJsonPath(dir),
    manuscriptHintsJsonPath(dir),
    scriptReviewLedgerJsonPath(dir),
  ];
  const texts = await Promise.all(files.map(readOrNull));
  return texts.flatMap((t) => [...(t ?? '').matchAll(MANUSCRIPT_ID_RE)].map((m) => m[1]));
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

/** Every snapshot, in any book's folder, that names one of `ids`. */
async function snapshotsNaming(ids: Set<string>): Promise<Array<{ bookId: string; file: string }>> {
  const root = join(WORKSPACE_ROOT, '.backups');
  const folders = await namesIn(root);
  const files = (
    await inParallel(folders, async (folder) =>
      (await namesIn(join(root, folder)))
        .filter((file) => SNAPSHOT_RE.test(file))
        .map((file) => ({ folder, file })),
    )
  ).flat();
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

/** The real bookId of the damaged book in `dir` and its snapshots, newest first;
    null when there is none or it is not certain whose they are. Throws
    `BookLookupHeldError` when a file that could settle it cannot be read. */
export async function findSnapshotsOfDamagedBook(
  dir: string,
): Promise<{ bookId: string; snapshots: BackupSnapshot[] } | null> {
  const ids = new Set(await manuscriptIdsIn(dir));
  if (ids.size === 0) return null;
  const matches = await snapshotsNaming(ids);
  const bookIds = new Set(matches.map((m) => m.bookId));
  if (bookIds.size !== 1) return null;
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
  if (claimed.includes(true)) return null;

  const files = new Set(matches.map((m) => m.file));
  const snapshots = (await listBackups(bookId)).filter((s) => files.has(s.file));
  return { bookId, snapshots };
}
