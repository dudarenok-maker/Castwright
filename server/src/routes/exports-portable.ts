/* Routes for the portable-book bundle (plan 75).

   GET  /api/books/:bookId/export/portable
        → 200 application/zip with the bundle bytes.
        → Content-Disposition: attachment; filename="<book-title>.portable.zip"

   POST /api/import/portable
        → multipart/form-data with `file` carrying the bundle.
        → 201 { bookId, targetPath, importedFiles, restored } on success.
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

   The POST honours the same 50 MB multipart limit as /api/import (the
   manuscript-upload route) — see server/src/routes/import.ts:40. Bundles
   larger than 50 MB would be the audio-heavy case; the limit can be
   raised per-deployment via a future env knob. */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import multer from 'multer';
import { existsSync } from 'node:fs';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildPortableBundle, readPortableSnapshot } from '../export/build-portable-book.js';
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
  restructureEditsJournalPath,
  slug as slugify,
} from '../workspace/paths.js';
import { renameWithRetry } from '../workspace/atomic-rename.js';
import { pathForClient } from '../lan-paths.js';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

export const portableExportRouter = Router();

/** GET /api/books/:bookId/export/portable — stream the bundle. */
portableExportRouter.get('/:bookId/export/portable', async (req: Request, res: Response) => {
  /* #3711 — request-scoped `export` job (it zips the whole book, then stages a copy
     under <bookDir>/exports): a folder move/delete is refused (409 book_busy) while it
     runs. The book is resolved by the registration (under book-op), so `located` is
     its CURRENT folder.
     #6396 (plan 316 §2) -- the job then opens one short book-op span and reads
     everything that can be edited in it; audio, cover, manuscript and zip work
     stay outside. */
  let registered;
  try {
    registered = await runBookJob(req.params.bookId, 'export', async (located) => {
      try {
        const moment = await withBookOpRetry(located.bookId, async (book) => {
          /* Replaying under another job would rewrite the files that job uses.
             This export's own registration is one of the kinds. */
          if (
            existsSync(restructureEditsJournalPath(book.bookDir)) &&
            bookJobKinds(book.bookId).length > 1
          ) {
            throw new PendingRestructureJournalError();
          }
          await consumeRestructureEditsJournal(book);
          return {
            bookDir: book.bookDir,
            state: book.state,
            files: await readPortableSnapshot(book.bookDir),
          };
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
        await stagePortableLocally(moment.bookDir, downloadName, result.buffer).catch((err) => {
          console.warn('[portable-export] local copy failed (non-fatal)', err);
        });

        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
        res.setHeader('Content-Length', result.buffer.length.toString());
        res.setHeader('Cache-Control', 'no-cache');
        res.status(200).send(result.buffer);
      } catch (e) {
        if (e instanceof PendingRestructureJournalError) {
          /* Its sentence is fixed and path-free. */
          res.status(409).json({ error: 'restructure_pending', message: e.message });
          return;
        }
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
    return res.status(500).json({ error: requestFailureMessage(e, 'Could not start the export.') });
  }
  if (registered === BOOK_GONE) return res.status(404).json({ error: 'book_not_found' });
  await registered.done;
});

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

export const portableImportRouter = Router();

/** POST /api/import/portable — accept a multipart bundle and write it to the
    workspace. The conflict-strategy query/body param defaults to 'rename'. */
portableImportRouter.post(
  '/portable',
  upload.single('file'),
  async (req: Request, res: Response) => {
    if (!req.file) {
      return res
        .status(400)
        .json({ error: 'missing_file', message: 'multipart `file` is required.' });
    }
    /* onConflict is opt-in. Accept it from either the query string or the
       multipart body; default to 'rename' so a double-click on Import
       never silently overwrites. */
    const raw =
      (req.body?.onConflict as string | undefined) ?? (req.query?.onConflict as string | undefined);
    const onConflict: ConflictStrategy | undefined =
      raw === 'rename' || raw === 'overwrite' || raw === 'fail' ? raw : undefined;

    try {
      const result = await importPortableBundle(req.file.buffer, { onConflict });
      return res.status(201).json({ ...result, targetPath: pathForClient(req, result.targetPath) });
    } catch (e) {
      if (e instanceof BundleConflictError) {
        /* Fixed sentence: the error's own message and `existingPath` name the
           absolute workspace path, and this app is served over LAN HTTPS
           (#3714 review pass 1). The raw conflict is logged. */
        console.warn('[portable-import] conflict', e.message);
        return res.status(409).json({
          error: 'bundle_conflict',
          message: 'A book with this title already exists in the library.',
        });
      }
      if (e instanceof BookBusyError) {
        /* #3711 -- an overwrite of a book a long job is registered for. */
        return res.status(409).json({
          error: `This book is busy (${[...new Set(e.kinds)].join(', ')}). Wait for it to finish, then import again.`,
          code: 'book_busy',
        });
      }
      if (e instanceof RetryableForkError) {
        /* #6396 -- its sentence is fixed and path-free. */
        return res.status(409).json({ error: 'import_retry', message: e.message });
      }
      if (e instanceof InvalidBundleError) {
        return res
          .status(400)
          .json({ error: 'invalid_bundle', reason: e.reason, message: e.message });
      }
      /* #4320 (R5-5) -- a pending take journal refused the overwrite; nothing was
         swapped. Fixed, path-free sentences; a refused move step is the user's to
         clear. */
      if (e instanceof TakeRepairPendingError) {
        return res.status(409).json({ error: e.message, code: e.code });
      }
      console.error('[portable-import] failed', e);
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
    }
  },
);
