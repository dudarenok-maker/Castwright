/* srv-32 (plan 191) — GET /api/library/sync-manifest.
 *
 * The companion's delta-sync contract. Two modes on one route:
 *   - no query        → INDEX: one lightweight row per book + the full
 *                        activeBookIds set. `?since=<iso>` trims the rows.
 *   - ?bookId=<id>     → DETAIL: that book's chapters keyed by the stable
 *                        srv-35 uuid, with per-chapter fingerprint +
 *                        actual urlSuffix/audioUrl + duration/lufs.
 *
 * Pure shaping lives in workspace/sync-manifest.ts; this file is the I/O
 * wrapper (book walk, file stat, format probe) + manual gzip. See plan 191. */

import { Router } from 'express';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import type { Request, Response } from '../http.js';
import { collectBooks, findBookByBookId } from '../workspace/scan.js';
import { ensureChapterUuids } from '../workspace/chapter-uuid.js';
import { updateStateJsonLocked } from '../workspace/state-migrate.js';
import { withLocatedBook } from '../workspace/book-state-update.js';
import { audioDir, coverImagePath, listenProgressJsonPath, stateJsonPath } from '../workspace/paths.js';
import { findChapterAudio, livePartPath } from '../workspace/chapter-take.js';
import {
  buildSyncManifestIndex,
  buildSyncManifestBookDetail,
  type ChapterAudioFact,
} from '../workspace/sync-manifest.js';
import { requestFailureMessageFs } from '../workspace/file-lock.js';
import { coverImageUrlFor } from '../cover/cover-url.js';
import { answerBookInUse, bookInUseHandler } from './book-in-use.js';

export const syncManifestRouter = Router();

/** Serialize + gzip when the client advertises it. Manual (rather than a
 *  global compression middleware) so only this large response pays the
 *  CPU and every other route stays byte-for-byte unchanged. */
function sendMaybeGzip(req: Request, res: Response, payload: unknown): void {
  const json = JSON.stringify(payload);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Vary', 'Accept-Encoding');
  const accept = req.headers['accept-encoding'];
  if (typeof accept === 'string' && /\bgzip\b/.test(accept)) {
    res.setHeader('Content-Encoding', 'gzip');
    res.end(gzipSync(json));
  } else {
    res.end(json);
  }
}

syncManifestRouter.get('/sync-manifest', async (req: Request, res: Response) => {
  try {
    const bookId = typeof req.query.bookId === 'string' ? req.query.bookId : undefined;

    if (bookId) {
      let located = await findBookByBookId(bookId);
      if (!located) return res.status(404).json({ error: 'Book not found.' });
      /* srv-35 — guarantee a stable uuid on every chapter (and persist the
         migration) so the manifest keys are durable. Idempotent. #3400: the
         mint writes the whole state.json, so it re-locates and runs under the
         book lock (a restructure landing meanwhile keeps its chapter list).
         #3700: the write itself is a fresh read-modify-write inside the
         state-json leaf lock, and the uuids that reached disk are adopted. */
      if (located.state.chapters.some((c) => !c.uuid)) {
        const minted = await withLocatedBook(bookId, async (fresh) => {
          if (ensureChapterUuids(fresh.state)) {
            await updateStateJsonLocked(stateJsonPath(fresh.bookDir), (onDisk) =>
              ensureChapterUuids(onDisk) ? onDisk : null,
            )
              .then((persisted) => {
                for (const ch of fresh.state.chapters) {
                  const d = persisted?.chapters.find((c) => c.id === ch.id);
                  if (d?.uuid) ch.uuid = d.uuid;
                }
              })
              .catch(() => {
                /* best-effort migration write; the in-memory state already has
                   the uuids for this response. */
              });
          }
          return fresh;
        });
        if (!minted) return res.status(404).json({ error: 'Book not found.' });
        located = minted.value;
      }
      const { bookDir, state } = located;
      const audioRoot = audioDir(bookDir);
      const audioByChapterId = new Map<number, ChapterAudioFact>();
      for (const c of state.chapters) {
        if (c.excluded) continue;
        const found = findChapterAudio(audioRoot, c.slug);
        if (!found) continue;
        let fileSize: number | undefined;
        try {
          fileSize = statSync(found.path).size;
        } catch {
          fileSize = undefined;
        }
        if (fileSize !== undefined) {
          /* Real PCM-measured length lives in the per-chapter segments file
             (state.json's audioQa.durationSec is often absent on older
             books). Read it so the companion can show total + per-chapter
             durations + listener progress. Best-effort: omit on any miss. */
          let durationSec: number | undefined;
          try {
            const seg = JSON.parse(
              readFileSync(livePartPath(audioRoot, c.slug, 'segments'), 'utf8'),
            ) as { durationSec?: number };
            if (typeof seg.durationSec === 'number' && Number.isFinite(seg.durationSec)) {
              durationSec = seg.durationSec;
            }
          } catch {
            /* no segments file / unreadable → omit duration */
          }
          audioByChapterId.set(c.id, {
            fileSize,
            urlSuffix: found.urlSuffix,
            ...(durationSec !== undefined ? { durationSec } : {}),
          });
        }
      }
      return sendMaybeGzip(req, res, buildSyncManifestBookDetail(bookId, state, audioByChapterId));
    }

    const since = typeof req.query.since === 'string' ? req.query.since : undefined;
    const books = await collectBooks();
    const rows = books.map(({ bookDir, state }) => {
      let finished = false;
      let hidden = false;
      try {
        const lp = JSON.parse(readFileSync(listenProgressJsonPath(bookDir), 'utf8')) as {
          finished?: boolean; hidden?: boolean;
        };
        finished = lp.finished === true;
        hidden = lp.hidden === true;
      } catch {
        /* no listen-progress.json yet → both false */
      }
      return {
        bookId: state.bookId,
        state,
        coverUrl:
          state.coverImage && existsSync(coverImagePath(bookDir))
            ? coverImageUrlFor(state.bookId, state.coverImage)
            : undefined,
        ...(finished ? { finished: true } : {}),
        ...(hidden ? { hidden: true } : {}),
      };
    });
    return sendMaybeGzip(req, res, buildSyncManifestIndex(rows, since));
  } catch (e) {
    if (answerBookInUse(res, e)) return;
    console.error('[sync-manifest] failed', e);
    res
      .status(500)
      .json({ error: requestFailureMessageFs(e, (e as Error).message || 'Failed to build sync manifest.') });
  }
});

/* #6919 -- last: a handler with no catch of its own answers a held book here. */
syncManifestRouter.use(bookInUseHandler());
