/* Routes for the portable-book bundle (plan 75).

   GET  /api/books/:bookId/export/portable
        → 200 application/zip with the bundle bytes.
        → Content-Disposition: attachment; filename="<book-title>.portable.zip"
          (a non-ASCII name also comes as filename*=UTF-8''…, RFC 6266).
        → X-Backup-Missing-Cast (#6714): only when the cast was confirmed but
          the bundle has no cast.json: `older-copy-kept` | `no-older-copy`.
        → 409 with { error: 'state_unreadable', message } when state.json is
          hidden, gone or locked and no chapter change is pending (#6928).

   POST /api/import/portable
        → multipart/form-data with `file` carrying the bundle.
        → 201 { bookId, targetPath, importedFiles, restored } on success.
        → 413 { error: 'bundle_too_large', message } over 4 GB.
        → 400 with { error, reason } on a malformed bundle.
        → 409 with { error: 'import_retry', message } when a voice the copy of a
              book needs is being saved, or the library changed twice under the
              import (#6396). Nothing is placed.
        → 409 with { error, code: 'take_repair_pending' } when a pending chapter
              take of the overwrite's target cannot be moved into place.
        → 409 with { error: 'bundle_conflict', message } when
              onConflict='fail' and the target already exists (or an
              overwrite's target stopped being the book it named). The body
              names no path; the raw conflict goes to the server log.

   The upload is written to a temporary file, not held in memory (#6462):
   a backup of a normal-length book is several hundred MB of audio. */

import { Router } from 'express';
import type { NextFunction, Request, Response } from '../http.js';
import multer from 'multer';
import { mkdir, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { buildPortableBundle, readPortableSnapshot } from '../export/build-portable-book.js';
import { PORTABLE_EDITS_FILE } from '../workspace/portable-files.js';
import {
  BundleConflictError,
  InvalidBundleError,
  importPortableBundle,
  type ConflictStrategy,
} from '../import/scan-import-folder.js';
import {
  BOOK_GONE,
  BookBusyError,
  BookStateUnreadableError,
  readBookStateOrThrow,
  withBookOpRetry,
} from '../workspace/book-op-lock.js';
import { RetryableForkError } from '../workspace/voice-uuid-fork.js';
import { bookJobKinds, runBookJob } from '../workspace/book-jobs.js';
import {
  PendingRestructureJournalError,
  consumeRestructureEditsJournal,
} from '../workspace/restructure-edits-journal.js';
import { requestFailureMessage } from '../workspace/file-lock.js';
import { BookTakesError, TakeRepairPendingError } from '../workspace/chapter-take.js';
import {
  bookExportsDir,
  slug as slugify,
} from '../workspace/paths.js';
import {
  readCurrentStateJson,
  StateFileHiddenError,
} from '../workspace/state-migrate.js';
import { existsOnRecheck } from '../workspace/rename-optional.js';
import { renameWithRetry } from '../workspace/atomic-rename.js';
import { makeStagingDir } from '../workspace/portable-staging.js';
import { pathForClient } from '../lan-paths.js';
import { attachmentDisposition } from '../util/content-disposition.js';

/** #6462: the largest backup the import accepts. */
export const MAX_BUNDLE_BYTES = 4 * 1024 ** 3;

export const portableExportRouter = Router();

/** #6928 -- a state.json that is hidden or locked: 409 with the error's own
 *  path-free sentence. False for any other error. */
function answerUnreadState(res: Response, e: unknown): boolean {
  if (!(e instanceof StateFileHiddenError || e instanceof BookStateUnreadableError)) return false;
  res.status(409).json({ error: 'state_unreadable', message: e.message });
  return true;
}

/** GET /api/books/:bookId/export/portable — stream the bundle. */
portableExportRouter.get('/:bookId/export/portable', async (req: Request, res: Response) => {
  /* #3711 — request-scoped `export` job (it zips the whole book, then stages a copy
     under <bookDir>/exports): a folder move/delete is refused (409 book_busy) while it
     runs. The book is resolved by the registration (under book-op), so `located` is
     its CURRENT folder.
     #6396 (plan 316 §2) -- the job then opens one short book-op span and reads
     everything that can be edited in it, plus the cover and the list of audio
     files (#6714); audio bytes, manuscript and zip work stay outside. */
  let registered;
  try {
    registered = await runBookJob(req.params.bookId, 'export', async (located) => {
      try {
        const moment = await withBookOpRetry(located.bookId, async (book) => {
          /* #6714 -- not `book.state` alone: the resolve answers a main it
             misses from the older `.bak.1`. #6928 -- a hidden main is refused
             below, unless a pending chapter change is finished first. */
          let hidden: StateFileHiddenError | undefined;
          const read = await readBookStateOrThrow(book.bookDir, readCurrentStateJson).catch(
            (err: unknown) => {
              if (!(err instanceof StateFileHiddenError)) throw err;
              hidden = err;
              return null;
            },
          );
          /* `null` without a refusal means no older copy either, so the state
             found a moment ago under this lock came from the main file. */
          let state = read ?? book.state;
          let files = await readPortableSnapshot(book.bookDir, state.chapters);
          /* Replaying under another job would rewrite the files that job uses.
             This export's own registration is one of the kinds. */
          if (files.pendingJournal) {
            if (bookJobKinds(book.bookId).length > 1) throw new PendingRestructureJournalError();
            await consumeRestructureEditsJournal(book);
            /* #6856 -- the state read above may be the older copy, and the bundle
               must not mix it with the replayed edits. */
            const current = await readBookStateOrThrow(book.bookDir, readCurrentStateJson).catch(
              (err: unknown) => {
                if (err instanceof StateFileHiddenError) throw new PendingRestructureJournalError(err.message);
                throw err;
              },
            );
            if (!current) throw new PendingRestructureJournalError();
            state = current;
            files = await readPortableSnapshot(book.bookDir, state.chapters);
            /* The replay missed the journal too: the edits are still the old ones. */
            if (files.pendingJournal) throw new PendingRestructureJournalError();
            /* A journal is only written when there were edits, so none means hidden. */
            if (!files.portableFiles.some((f) => f.name === PORTABLE_EDITS_FILE)) {
              throw new PendingRestructureJournalError();
            }
          } else if (hidden) {
            throw hidden;
          }
          return { bookDir: book.bookDir, state, files };
        });
        if (moment === BOOK_GONE) {
          res.status(404).json({ error: 'book_not_found' });
          return;
        }
        const result = await buildPortableBundle(moment.bookDir, moment.state, moment.files);
        const downloadName = `${slugify(moment.state.title)}.portable.zip`;

        /* Plan 79 — also write the bundle into <bookDir>/exports/ so the
           user can pick it up directly from File Explorer alongside the
           other artifacts. Best-effort: a local-save failure logs a warning
           but never blocks the HTTP response (the user still gets the
           streamed download). Atomic via tmp+rename so a partially-written
           portable.zip can't be picked up mid-write. */
        /* #6714 -- a confirmed cast with no cast file: the download still goes
           out, but writes no local copy, so an earlier complete one stays and
           this one never passes for it. */
        const missingCast =
          moment.state.castConfirmed === true &&
          !moment.files.portableFiles.some((f) => f.name === 'cast.json');
        if (missingCast) {
          const kept = await existsOnRecheck(join(bookExportsDir(moment.bookDir), downloadName));
          res.setHeader('X-Backup-Missing-Cast', kept ? 'older-copy-kept' : 'no-older-copy');
        } else {
          await stagePortableLocally(moment.bookDir, downloadName, result.buffer).catch((err) => {
            console.warn('[portable-export] local copy failed (non-fatal)', err);
          });
        }

        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', attachmentDisposition(downloadName));
        res.setHeader('Content-Length', result.buffer.length.toString());
        res.setHeader('Cache-Control', 'no-cache');
        res.status(200);
        /* Not awaited: the bytes are in memory, so the download does not keep the
           book's `export` job registered. */
        void sendInPieces(res, result.buffer);
      } catch (e) {
        if (e instanceof PendingRestructureJournalError) {
          /* Its sentence is fixed and path-free. */
          res.status(409).json({ error: 'restructure_pending', message: e.message });
          return;
        }
        if (answerUnreadState(res, e)) return;
        console.error('[portable-export] build failed', e);
        res.status(500).json({
          error: 'portable_export_failed',
          /* Fixed sentence: a raw error can name the absolute manuscript path, and
             this app is served over LAN HTTPS. The raw error is logged above. */
          message: 'Exporting the bundle failed. See the server log for details.',
        });
      }
    });
  } catch (e) {
    console.error('[portable-export] registration failed', e);
    if (answerUnreadState(res, e)) return;
    return res.status(500).json({ error: requestFailureMessage(e, 'Could not start the export.') });
  }
  if (registered === BOOK_GONE) return res.status(404).json({ error: 'book_not_found' });
  await registered.done;
});

const SEND_PIECE_BYTES = 8 * 1024 * 1024;

/* #6396: not `res.send`, which hashes the whole body for its ETag and throws over
   2 GB. A client that leaves part-way is logged. */
async function sendInPieces(res: Response, buf: Buffer): Promise<void> {
  const pieces = function* () {
    for (let at = 0; at < buf.length; at += SEND_PIECE_BYTES) {
      yield buf.subarray(at, at + SEND_PIECE_BYTES);
    }
  };
  await pipeline(Readable.from(pieces()), res).catch((e: unknown) =>
    console.warn('[portable-export] download not completed', (e as NodeJS.ErrnoException).code),
  );
}

async function stagePortableLocally(bookDir: string, filename: string, buf: Buffer): Promise<void> {
  const exportsRoot = bookExportsDir(bookDir);
  await mkdir(exportsRoot, { recursive: true });
  const finalPath = join(exportsRoot, filename);
  const tmpPath = `${finalPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    await writeFile(tmpPath, buf);
    await renameWithRetry(tmpPath, finalPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/** Write the multipart `file` of the request into `dir`. */
function receiveBundle(
  req: Request,
  res: Response,
  dir: string,
  maxUploadBytes: number,
): Promise<void> {
  const upload = multer({
    storage: multer.diskStorage({
      destination: dir,
      filename: (_req, _file, done) => done(null, 'upload.zip'),
    }),
    limits: { fileSize: maxUploadBytes },
  });
  return new Promise((resolve, reject) => {
    upload.single('file')(req, res, (e: unknown) => (e ? reject(e) : resolve()));
  });
}

/** POST /api/import/portable — accept a multipart bundle and write it to the
    workspace. The conflict-strategy query/body param defaults to 'rename'.
    Tests pass a small `maxUploadBytes`. */
export function createPortableImportRouter(maxUploadBytes: number = MAX_BUNDLE_BYTES): Router {
  const router = Router();
  router.post('/portable', async (req: Request, res: Response, next: NextFunction) => {
    /* #6462 -- the upload is written under `.staging/`, and removed on every
       exit: success, refusal, over the limit, or a client that breaks off.
       #6396 -- it is removed BEFORE the answer is sent, so a client holding the
       answer never finds it. */
    let uploadDir: string | undefined;
    const removeUpload = async (): Promise<void> => {
      const stagingDir = uploadDir;
      if (!stagingDir) return;
      uploadDir = undefined;
      await rm(stagingDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch((err) =>
        console.warn('[portable-import] could not remove the upload', err),
      );
    };
    try {
      uploadDir = await makeStagingDir();
      /* A client that left during that await: multer would never call back. */
      if (req.destroyed) return;
      try {
        await receiveBundle(req, res, uploadDir, maxUploadBytes);
      } catch (e) {
        if (e instanceof multer.MulterError && e.code === 'LIMIT_FILE_SIZE') {
          await removeUpload();
          return res.status(413).json({
            error: 'bundle_too_large',
            message: "This backup is larger than 4 GB, so it can't be imported here.",
          });
        }
        /* A file system error names the path: answer the fixed sentence below.
           The rest (a malformed multipart body) is the error handler's. */
        if ((e as NodeJS.ErrnoException).syscall) throw e;
        await removeUpload();
        return next(e);
      }
      if (!req.file) {
        await removeUpload();
        return res.status(400).json({
          error: 'missing_file',
          message: 'multipart `file` is required.',
        });
      }
      /* onConflict is opt-in. Accept it from either the query string or the
         multipart body; default to 'rename' so a double-click on Import
         never silently overwrites. */
      const raw =
        (req.body?.onConflict as string | undefined) ??
        (req.query?.onConflict as string | undefined);
      const onConflict: ConflictStrategy | undefined =
        raw === 'rename' || raw === 'overwrite' || raw === 'fail' ? raw : undefined;

      const result = await importPortableBundle({ path: req.file.path }, { onConflict });
      const renamedTo = result.conflict?.renamedTo;
      await removeUpload();
      return res.status(201).json({
        ...result,
        targetPath: pathForClient(req, result.targetPath),
        ...(renamedTo
          ? { conflict: { ...result.conflict, renamedTo: pathForClient(req, renamedTo) } }
          : {}),
      });
    } catch (e) {
      if (e instanceof BundleConflictError) {
        /* Fixed sentence: the error's own message and `existingPath` name the
           absolute workspace path, and this app is served over LAN HTTPS
           (#3714 review pass 1). The raw conflict is logged. */
        console.warn('[portable-import] conflict', e.message);
        await removeUpload();
        return res.status(409).json({
          error: 'bundle_conflict',
          message: 'A book with this title already exists in the library.',
        });
      }
      if (e instanceof BookBusyError) {
        /* #3711 -- an overwrite of a book a long job is registered for. */
        await removeUpload();
        return res.status(409).json({
          error: `This book is busy (${[...new Set(e.kinds)].join(', ')}). Wait for it to finish, then import again.`,
          code: 'book_busy',
        });
      }
      if (e instanceof RetryableForkError) {
        /* #6396 -- its sentence is fixed and path-free. */
        await removeUpload();
        return res.status(409).json({ error: 'import_retry', message: e.message });
      }
      if (e instanceof InvalidBundleError) {
        await removeUpload();
        return res.status(400).json({ error: 'invalid_bundle', reason: e.reason, message: e.message });
      }
      /* #4320 (R5-5) -- a pending take journal refused the overwrite; nothing was
         swapped. Fixed, path-free sentences; a refused move step is the user's to
         clear. */
      if (e instanceof TakeRepairPendingError) {
        await removeUpload();
        return res.status(409).json({ error: e.message, code: e.code });
      }
      console.error('[portable-import] failed', e);
      await removeUpload();
      return res.status(500).json({
        error: 'portable_import_failed',
        /* Fixed sentence: a raw fs error names the absolute workspace path,
           and this app is served over LAN HTTPS. The raw error is logged above.
           An overwrite target whose state.json could not be read (#3714 review
           pass 4) answers that error's own sentence, which is path-free, as does a
           take journal's record step or conflict (`BookTakesError`). */
        message:
          e instanceof BookStateUnreadableError || e instanceof BookTakesError
            ? e.message
            : 'Importing the bundle failed. See the server log for details.',
      });
    } finally {
      /* The exits that answer nothing: the client broke off. */
      await removeUpload();
    }
  });
  return router;
}

export const portableImportRouter = createPortableImportRouter();
