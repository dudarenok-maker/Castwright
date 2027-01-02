/* srv-2 — per-book state.json backup API. Mounted at /api/books, so:
     GET  /:bookId/backups          → list snapshots (newest first)
     POST /:bookId/backups/now      → force a snapshot right now
     POST /:bookId/backups/restore  → swap a chosen snapshot back over state.json
   The scheduled sweep + the on-disk shape live in workspace/auto-backup.ts. */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { findBookByBookId } from '../workspace/scan.js';
import {
  BOOK_GONE,
  BookBusyError,
  BookStateUnreadableError,
  bookJobKinds,
  withBookOp,
} from '../workspace/book-op-lock.js';
import { StateFileHiddenError } from '../workspace/state-migrate.js';
import {
  listBackups,
  markOtherImports,
  backupBook,
  restoreBackup,
  BackupRestoreError,
} from '../workspace/auto-backup.js';
import {
  DamagedBookChangedError,
  DamagedCopyError,
  findDamagedBookDir,
  findSnapshotsOfDamagedBook,
  placeSnapshotOnDamagedBook,
  SnapshotsUncertainError,
} from '../workspace/damaged-book-restore.js';
import { isFsError, isPermanentFsError, requestFailureMessageFs } from '../workspace/file-lock.js';
import { getResolvedBackupConfig } from '../workspace/user-settings.js';
import { BookTakesError, TakeRepairPendingError } from '../workspace/chapter-take.js';
import { busySentence } from './book-state.js';
import { bookInUseHandler } from './book-in-use.js';

export const backupRouter = Router();

/* #7012 — `?idFromFolder=1&folder=...` names a damaged library row, as for DELETE:
   only damaged folders are looked at then. Answers 400 itself and returns null
   when the two parameters are malformed. */
function damagedRow(req: Request, res: Response): { damaged: boolean; folder?: string } | null {
  const target = req.query.idFromFolder;
  if (target !== undefined && target !== '0' && target !== '1') {
    res.status(400).json({ error: 'idFromFolder must be 0 or 1.' });
    return null;
  }
  const { folder } = req.query;
  if (folder !== undefined && (typeof folder !== 'string' || target !== '1')) {
    res.status(400).json({ error: 'folder must be one name, sent with idFromFolder=1.' });
    return null;
  }
  return { damaged: target === '1', folder };
}

backupRouter.get('/:bookId/backups', async (req: Request, res: Response) => {
  const { bookId } = req.params;
  const row = damagedRow(req, res);
  if (!row) return;
  const { folder } = row;
  if (row.damaged) {
    const dir = await findDamagedBookDir(bookId, folder);
    if (!dir) return res.status(404).json({ error: 'book not found' });
    try {
      const damaged = await findSnapshotsOfDamagedBook(dir);
      return res.json({ backups: damaged?.snapshots ?? [] });
    } catch (err) {
      if (!(err instanceof SnapshotsUncertainError)) throw err;
      return res.status(409).json({ error: err.message, code: 'snapshots_uncertain' });
    }
  }
  const found = await findBookByBookId(bookId);
  if (!found) return res.status(404).json({ error: 'book not found' });
  const snapshots = await listBackups(bookId);
  res.json({ backups: await markOtherImports(bookId, found.state.manuscriptId, snapshots) });
});

backupRouter.post('/:bookId/backups/now', async (req: Request, res: Response) => {
  const { bookId } = req.params;
  const { retention } = getResolvedBackupConfig();
  /* #3711 — under the book's `book-op` lock, resolved UNDER it, so the snapshot
     reads the folder the book is in NOW (a rename queued ahead of it has landed). */
  const taken = await withBookOp(bookId, async (found) => {
    /* No minIntervalMs → force a snapshot regardless of cadence. */
    let unread: string | undefined;
    const file = await backupBook(
      { bookId, bookDir: found.bookDir },
      { keep: retention, now: new Date(), onUnread: (sentence) => (unread = sentence) },
    );
    /* #6856 -- a file that is only hidden is not "no state.json". */
    return { file, unread };
  }).catch((err: unknown) => {
    /* #6928 -- thrown while the book is looked up; both sentences are path-free. */
    if (err instanceof StateFileHiddenError || err instanceof BookStateUnreadableError) {
      return { file: null, unread: err.message };
    }
    throw err;
  });
  if (taken === BOOK_GONE) return res.status(404).json({ error: 'book not found' });
  if (!taken.file) return res.status(409).json({ error: taken.unread ?? 'no state.json to back up' });
  res.json({ ok: true, file: taken.file });
});

backupRouter.post('/:bookId/backups/restore', async (req: Request, res: Response) => {
  const file = (req.body as { backupFile?: unknown })?.backupFile;
  if (typeof file !== 'string') return res.status(400).json({ error: 'backupFile required' });
  const row = damagedRow(req, res);
  if (!row) return;
  let { bookId } = req.params;
  try {
    /* #7012 — a damaged book first gets the snapshot put in place, which gives it
       its real id back; the restore below then runs as for any book. */
    if (row.damaged) bookId = await placeSnapshotOnDamagedBook(bookId, row.folder, file);
    /* #3711 — the restore overwrites state.json, so it runs under the book's
       `book-op` lock and a folder rename can't interleave; `restoreBackup`
       writes the folder of the handle that lock resolved (#4320, R6-6). */
    const outcome = await withBookOp(bookId, (book) => {
      /* PR #3966 review pass 2 -- refused while ANY long job is registered, as
         the bundle overwrite is (scan-import-folder.ts): a running analysis
         re-saves the cache this restore clears, rebuilds the chapters from the
         record it drops and deletes the marker it stamps. `runBookJob`
         registers inside `withBookOp`, so this check cannot race one. */
      const kinds = bookJobKinds(bookId);
      if (kinds.length > 0) throw new BookBusyError(kinds);
      return restoreBackup(book, file);
    });
    if (outcome === BOOK_GONE) return res.status(404).json({ error: 'book not found' });
    res.json(row.damaged ? { ok: true, bookId } : { ok: true });
  } catch (err) {
    if (err instanceof DamagedBookChangedError) {
      return res.status(409).json({ error: err.message, code: 'book_changed' });
    }
    if (err instanceof SnapshotsUncertainError) {
      return res.status(409).json({ error: err.message, code: 'snapshots_uncertain' });
    }
    if (err instanceof DamagedCopyError) {
      return res.status(500).json({ error: requestFailureMessageFs(err, err.message) });
    }
    if (err instanceof BookBusyError) {
      return res.status(409).json({ error: busySentence(err.kinds, 'restore'), code: 'book_busy' });
    }
    if (err instanceof BackupRestoreError) {
      const status =
        err.message === 'book not found' || err.message === 'backup not found'
          ? 404
          : err.message === 'backup is corrupt'
            ? 409
            : 400;
      return res.status(status).json({ error: err.message });
    }
    /* #4320 (R5-5) -- fixed, path-free sentences. A refused move step is the
       user's to clear. */
    if (err instanceof TakeRepairPendingError) {
      return res.status(409).json({ error: err.message, code: err.code });
    }
    if (err instanceof BookTakesError) return res.status(500).json({ error: err.message });
    /* A state file that another program keeps open cannot be moved aside. */
    if (isFsError(err)) {
      const sentence = requestFailureMessageFs(err, 'The snapshot could not be restored.');
      return res.status(isPermanentFsError(err) ? 500 : 503).json({ error: sentence });
    }
    throw err;
  }
});

/* #6919 -- last: a handler with no catch of its own answers a held book here. */
backupRouter.use(bookInUseHandler());
