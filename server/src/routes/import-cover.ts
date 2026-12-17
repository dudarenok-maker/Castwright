/* /api/import/:tempId/cover/{candidates,preview/:choiceKey,designed-preview,upload}

   #4013 (plan 302) — the cover choices of a book that does not exist yet. All
   four work on the in-memory staging entry and write nothing to disk; an expired
   or unknown tempId answers 410. A preview is only ever downloaded from a URL
   the candidates call stored on the entry, never one the client sent. */

import { Router } from 'express';
import multer from 'multer';
import type { Request, Response } from '../http.js';
import { getStaging, type StagedImport } from '../store/import-staging.js';
import { requestFailureMessageFs } from '../workspace/file-lock.js';
import { aggregateCovers } from '../cover/search.js';
import { CoverDownloadError, fetchCoverJpeg } from '../cover/store.js';
import { renderDesignedCover } from '../cover/designed.js';
import { DesignedCoverError } from '../cover/fonts.js';
import { deterministicGradient } from '../cover/gradient.js';
import {
  designedInputFromFields,
  getPreview,
  mergeCandidates,
  putPreview,
  type ChoiceKey,
  type StagedCoverCandidate,
} from '../cover/staging-previews.js';
import {
  MAX_UPLOAD_BYTES,
  UploadError,
  encodeUploadedCover,
  uploadErrorStatus,
  validateUpload,
  type UploadMimeType,
} from '../cover/upload.js';

export const importCoverRouter = Router();

const uploadMw = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES },
});

/** The staged entry, or undefined once the 410 has been sent. */
function stagedOr410(req: Request, res: Response): StagedImport | undefined {
  const entry = getStaging(req.params.tempId);
  if (!entry) {
    res.status(410).json({
      error: 'Import expired or already consumed. Please re-upload.',
      code: 'staging_expired',
    });
  }
  return entry;
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const searchKey = (title: string, author: string): string =>
  JSON.stringify(
    [title, author].map((s) => s.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase()),
  );

/** One provider fan-out per title and author for the life of the entry, unless
    every provider failed. */
function searchOnce(
  entry: StagedImport,
  title: string,
  author: string,
): Promise<StagedCoverCandidate[]> {
  const searches = (entry.coverSearches ??= new Map());
  const key = searchKey(title, author);
  let pending = searches.get(key);
  if (!pending) {
    pending = aggregateCovers(title, author, () => searches.delete(key));
    searches.set(key, pending);
    pending.catch(() => searches.delete(key));
  }
  return pending;
}

function sendJpeg(res: Response, bytes: Buffer): void {
  res.setHeader('Cache-Control', 'no-store');
  res.type('image/jpeg').send(bytes);
}

importCoverRouter.get('/:tempId/cover/candidates', async (req: Request, res: Response) => {
  try {
    const entry = stagedOr410(req, res);
    if (!entry) return;
    const title = text(req.query.title);
    const found = title ? await searchOnce(entry, title, text(req.query.author)) : [];
    mergeCandidates(entry, found);
    const embedded: StagedCoverCandidate[] = entry.embeddedCover
      ? [
          {
            id: 'embedded',
            source: 'epub',
            coverUrl: `/api/import/${encodeURIComponent(entry.tempId)}/cover/preview/embedded`,
          },
        ]
      : [];
    res.json({ candidates: [...embedded, ...found] });
  } catch (e) {
    console.error('[import-cover] candidates failed', e);
    res.status(500).json({ error: requestFailureMessageFs(e, 'Cover lookup failed.') });
  }
});

importCoverRouter.get('/:tempId/cover/preview/:choiceKey', async (req: Request, res: Response) => {
  try {
    const entry = stagedOr410(req, res);
    if (!entry) return;
    const key = req.params.choiceKey as ChoiceKey;
    let bytes = getPreview(entry, key);
    if (!bytes && key.startsWith('candidate:')) {
      const candidate = entry.coverCandidates?.get(key.slice('candidate:'.length));
      if (candidate) {
        bytes = await fetchCoverJpeg(candidate.coverUrl);
        putPreview(entry, key, bytes);
      }
    }
    if (!bytes) return res.status(404).json({ error: 'No cover to preview for that choice.' });
    sendJpeg(res, bytes);
  } catch (e) {
    if (e instanceof CoverDownloadError) {
      console.warn('[import-cover] preview download failed', e);
      return res.status(502).json({ error: requestFailureMessageFs(e, e.message), kind: e.kind });
    }
    console.error('[import-cover] preview failed', e);
    res.status(500).json({ error: requestFailureMessageFs(e, 'Cover preview failed.') });
  }
});

importCoverRouter.get('/:tempId/cover/designed-preview', async (req: Request, res: Response) => {
  try {
    const entry = stagedOr410(req, res);
    if (!entry) return;
    const position = text(req.query.seriesPosition);
    const input = designedInputFromFields(
      {
        title: text(req.query.title),
        author: text(req.query.author),
        series: text(req.query.series),
        seriesPosition: position && Number.isFinite(Number(position)) ? Number(position) : null,
        isStandalone: text(req.query.isStandalone) === '1',
        language: text(req.query.language) || null,
      },
      deterministicGradient(entry.tempId),
    );
    sendJpeg(res, await renderDesignedCover(input));
  } catch (e) {
    if (e instanceof DesignedCoverError) {
      const code = e.kind === 'fonts-pending' ? 'cover_fonts_pending' : 'designed_unavailable';
      return res.status(422).json({
        error: code,
        code,
        ...(e.kind === 'fonts-pending' ? { script: e.script } : {}),
      });
    }
    console.error('[import-cover] designed preview failed', e);
    res.status(500).json({ error: requestFailureMessageFs(e, 'Designed cover preview failed.') });
  }
});

importCoverRouter.post(
  '/:tempId/cover/upload',
  (req: Request, res: Response, next: (err?: unknown) => void) => {
    uploadMw.single('image')(req, res, (err: unknown) => {
      if (!err) return next();
      const status = uploadErrorStatus(err);
      if (status === 413) {
        return res
          .status(413)
          .json({ error: `Cover must be under ${MAX_UPLOAD_BYTES} bytes.`, kind: 'oversize' });
      }
      console.warn('[import-cover] upload rejected', err);
      return res.status(400).json({ error: requestFailureMessageFs(err, 'Upload error.') });
    });
  },
  async (req: Request, res: Response) => {
    try {
      const entry = stagedOr410(req, res);
      if (!entry) return;
      const file = req.file;
      let mime: UploadMimeType;
      try {
        mime = validateUpload(file?.buffer, file?.mimetype);
      } catch (e) {
        if (e instanceof UploadError) {
          const status = uploadErrorStatus(e);
          return res.status(status).json({ error: e.message, kind: e.kind });
        }
        throw e;
      }
      let jpeg: Buffer;
      try {
        jpeg = await encodeUploadedCover(file!.buffer, mime);
      } catch (e) {
        if (e instanceof UploadError && e.kind === 'transcode_failed') {
          return res
            .status(502)
            .json({ error: requestFailureMessageFs(e, e.message), kind: e.kind });
        }
        throw e;
      }
      putPreview(entry, 'upload', jpeg);
      res.json({ choiceKey: 'upload' });
    } catch (e) {
      console.error('[import-cover] upload failed', e);
      res.status(500).json({ error: requestFailureMessageFs(e, 'Cover upload failed.') });
    }
  },
);
