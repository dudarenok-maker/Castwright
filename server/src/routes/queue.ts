/* Workspace-level chapter-generation queue routes (plan 102).
 *
 * The queue is a single file at <workspace>/.queue.json that holds every
 * pending / in-flight / failed chapter-generation entry across every book.
 * The frontend's queue-slice middleware is the dispatcher — it POSTs
 * /api/books/{bookId}/generation with the next entry's chapterIds + the
 * entry's id (carried back via the resume_from ack) and watches the SSE
 * to decide when to pop the next entry.
 *
 * Routes:
 *   GET    /api/queue                  — read full queue + paused flag
 *   POST   /api/queue/enqueue          — append entries (forward expanded by client)
 *   POST   /api/queue/reorder          — set the order of non-pinned entries
 *   POST   /api/queue/pause            — toggle queue-global paused flag
 *   POST   /api/queue/clear            — bulk-clear (queued+failed; force = all)
 *   POST   /api/queue/:entryId/start   — mark an entry in_progress (no reorder)
 *   POST   /api/queue/:entryId/complete — drop a finished entry (done-prune)
 *   DELETE /api/queue/:entryId         — cancel a QUEUED entry (409 if in_progress)
 *
 * Queue-sole concurrency (plan-111 refactor): the dispatcher claims one entry
 * per worker and POSTs its render, which marks the entry in_progress when it is
 * accepted (`/start` confirms it on the first tick, #6598), then POSTs
 * `/complete` once that chapter's stream closes — multiple entries are
 * in_progress at once, so removal-on-completion can't go through the
 * user-facing DELETE (which still 409s on an in_progress entry so the modal's
 * cancel button keeps its "pause first" guard). updateProgress remains a
 * queue-io helper without a route. */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { queueJsonPath } from '../workspace/paths.js';
import { refuseGatedBooksNow, refuseUnreadRepairedBooks, retryUnreadableGate } from '../workspace/repaired-book-gate.js';
import { readQueueFile, writeQueueFile } from '../workspace/queue-migrate.js';
import { serializeQueueMutation } from '../workspace/queue-mutex.js';
import { isQueueEntryRendering } from '../workspace/rendering-queue-entry-gate.js';
import { getActiveSupervisor } from '../tts/sidecar-supervisor.js';
import { isTtsModelKey } from '../tts/model-keys.js';
import {
  cancel,
  clearQueue,
  completeEntry,
  confirmFallback,
  enqueue,
  markInProgress,
  reorder,
  retry,
  setPaused,
  skipFallback,
  type EnqueueInput,
  type QueueScope,
} from '../workspace/queue-io.js';
import { resolveChapterEngineStamp } from '../workspace/queue-engine-stamp.js';
import { BookLookupHeldError } from '../workspace/book-state-unreadable.js';
import { parseReviewRequest, INVALID_REVIEW } from './review-request.js';
import { requestFailureMessageFs } from '../workspace/file-lock.js';

export const queueRouter = Router();

const isString = (v: unknown): v is string => typeof v === 'string';
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const isScope = (v: unknown): v is QueueScope => v === 'this' || v === 'character';

queueRouter.get('/', async (_req: Request, res: Response) => {
  try {
    const file = await readQueueFile(queueJsonPath());
    const supervisor = getActiveSupervisor();
    const recycling = supervisor != null && supervisor.recycling() === true;
    res.json({ entries: file.entries, paused: file.paused, recycling });
  } catch (e) {
    console.error('[queue] GET failed', e);
    res.status(500).json({ error: requestFailureMessageFs(e, (e as Error).message) });
  }
});

interface EnqueueRequestBody {
  /* Frontend mints unique ids per entry; passing them in keeps tests
     deterministic and lets the broadcast layer correlate ticks to
     entries without a server-issued id round-trip. */
  entries?: unknown;
}

interface EnqueueRequestEntry {
  id?: unknown;
  bookId?: unknown;
  chapterId?: unknown;
  scope?: unknown;
  characterId?: unknown;
  modelKey?: unknown;
  addedAt?: unknown;
  fallbackConfirmed?: unknown;
  review?: unknown;
}

queueRouter.post('/enqueue', async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as EnqueueRequestBody;
  const raw = Array.isArray(body.entries) ? (body.entries as EnqueueRequestEntry[]) : null;
  if (!raw || raw.length === 0) {
    return res.status(400).json({ error: 'entries[] required and non-empty' });
  }
  const inputs: EnqueueInput[] = [];
  for (const r of raw) {
    if (!isString(r.id) || !isString(r.bookId) || !isInt(r.chapterId) || !isScope(r.scope)) {
      return res.status(400).json({
        error:
          'each entry needs string id + string bookId + integer chapterId + scope ("this" | "character")',
      });
    }
    if (r.scope === 'character' && !isString(r.characterId)) {
      return res.status(400).json({
        error: `entry "${r.id}": scope === "character" requires string characterId`,
      });
    }
    /* Plan 285 — a malformed review 400s the batch (unlike modelKey, which is
       silently dropped): dropping it would turn a review render into a plain
       one, which PR 2 treats as "drop the chapter's pending entry". */
    const review = parseReviewRequest(r.review);
    if (review === INVALID_REVIEW) {
      return res.status(400).json({ error: `entry "${r.id}": review must be { characterId, triggeredBy }` });
    }
    inputs.push({
      id: r.id,
      bookId: r.bookId,
      chapterId: r.chapterId,
      scope: r.scope,
      ...(isString(r.characterId) ? { characterId: r.characterId } : {}),
      /* Per-entry model override (regenerate at a chosen quality tier). Stored
         only when it's a recognised model key; an unknown value is dropped so
         the dispatcher falls back to the session default. */
      ...(isTtsModelKey(r.modelKey) ? { modelKey: r.modelKey } : {}),
      ...(isString(r.addedAt) ? { addedAt: r.addedAt } : {}),
      ...(r.fallbackConfirmed === true ? { fallbackConfirmed: true } : {}),
      ...(review ? { review } : {}),
    });
  }
  /* #3713 -- an entry for a repaired bookId from a page that predates the repair would later render the
     twin that kept the id: refused, whole batch, unless the request carries the current repair epoch. */
  if (await refuseUnreadRepairedBooks(inputs.map((i) => i.bookId), req, res)) return;
  /* Plan 108 Wave 3 — stamp each entry with the TTS engines its chapter needs
     (cast + analysis cache + book default), so the queue modal can name the
     engine(s) and warn on a multi-TTS chapter when dual-model mode is off.
     Best-effort: a resolver throw / missing cast leaves the fields off (legacy
     / unknown) rather than failing the enqueue. */
  const heldLogged = new Set<string>();
  await Promise.all(
    inputs.map(async (input) => {
      try {
        const stamp = await resolveChapterEngineStamp(input.bookId, input.chapterId);
        if (stamp) {
          input.requiredEngines = stamp.requiredEngines;
          input.multiTts = stamp.multiTts;
        }
      } catch (e) {
        /* #6919 -- one line per held book, not one per queued chapter. */
        if (e instanceof BookLookupHeldError) {
          if (heldLogged.has(input.bookId)) return;
          heldLogged.add(input.bookId);
        }
        console.warn(`[queue] engine-stamp failed for "${input.id}"`, e);
      }
    }),
  );
  await serializeQueueMutation(async () => {
    try {
      const before = await readQueueFile(queueJsonPath());
      const after = enqueue(before, inputs);
      await writeQueueFile(queueJsonPath(), after);
      res.json({ entries: after.entries, paused: after.paused });
    } catch (e) {
      /* Duplicate-id rejection from enqueue() lands here. The frontend
         should re-mint and retry; surface 409 so it knows the difference
         from a 500. */
      res.status(409).json({ error: requestFailureMessageFs(e, (e as Error).message) });
    }
  });
});

interface ReorderRequestBody {
  order?: unknown;
}

queueRouter.post('/reorder', async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as ReorderRequestBody;
  if (!Array.isArray(body.order) || !body.order.every(isString)) {
    return res.status(400).json({ error: 'order must be a string[] of entry ids' });
  }
  await serializeQueueMutation(async () => {
    try {
      const before = await readQueueFile(queueJsonPath());
      const after = reorder(before, body.order as string[]);
      await writeQueueFile(queueJsonPath(), after);
      res.json({ entries: after.entries, paused: after.paused });
    } catch (e) {
      /* Mismatch = client raced a concurrent enqueue. 409 so the
         frontend can refetch + retry without surfacing as a 500. */
      res.status(409).json({ error: requestFailureMessageFs(e, (e as Error).message) });
    }
  });
});

interface PauseRequestBody {
  paused?: unknown;
}

queueRouter.post('/pause', async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as PauseRequestBody;
  if (typeof body.paused !== 'boolean') {
    return res.status(400).json({ error: 'paused must be a boolean' });
  }
  const paused = body.paused;
  await serializeQueueMutation(async () => {
    try {
      const before = await readQueueFile(queueJsonPath());
      const after = setPaused(before, paused);
      await writeQueueFile(queueJsonPath(), after);
      res.json({ entries: after.entries, paused: after.paused });
    } catch (e) {
      res.status(500).json({ error: requestFailureMessageFs(e, (e as Error).message) });
    }
  });
});

interface ClearRequestBody {
  force?: unknown;
}

/* Bulk-clear the queue. `{ force: false }` (default) drops queued + failed
   entries but leaves in_progress ones running; `{ force: true }` drops
   everything (the frontend pairs force with a stream halt so the live SSE
   actually stops). Declared before `/:entryId` so the literal path wins. */
queueRouter.post('/clear', async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as ClearRequestBody;
  const force = body.force === true;
  await retryUnreadableGate();
  await serializeQueueMutation(async () => {
    try {
      const before = await readQueueFile(queueJsonPath());
      const after = clearQueue(before, { force });
      /* #4029 -- the bulk form of DELETE: gated by the bookIds of the entries it would drop. */
      const kept = new Set(after.entries.map((e) => e.id));
      const dropped = before.entries.filter((e) => !kept.has(e.id)).map((e) => e.bookId);
      if (refuseGatedBooksNow(dropped, req, res)) return;
      await writeQueueFile(queueJsonPath(), after);
      res.json({ entries: after.entries, paused: after.paused });
    } catch (e) {
      res.status(500).json({ error: requestFailureMessageFs(e, (e as Error).message) });
    }
  });
});

/* #4029 -- every route that carries only an entry id (start / retry / confirm-fallback, and the ones that remove or
   fail an entry: complete, DELETE, skip-fallback) keys the gate on the entry's OWN bookId (same rule as enqueue),
   so a page that predates a repair is refused whole. A stale tab's /start would strand a fresh page's entry for a
   repaired book in_progress; its fail+retry would requeue it. An id that names no entry stays an idempotent no-op.
   The gate-file retry settles BEFORE the serialised span (`await retryUnreadableGate()` in each handler); the check runs
   INSIDE it, synchronously, against the snapshot the write is made from, so a concurrent queue write cannot slip between
   the decision and the write (every handler's read -> write goes through `serializeQueueMutation`). */
function refuseRepairedEntry(
  entryId: string,
  file: { entries: Array<{ id: string; bookId: string }> },
  req: Request,
  res: Response,
): boolean {
  const entry = file.entries.find((e) => e.id === entryId);
  return entry !== undefined && refuseGatedBooksNow([entry.bookId], req, res);
}

/* Mark an entry in_progress — the dispatcher's page fires this when the chapter's
   stream has started. An accepted render has marked its own entry already, so
   this mostly answers the snapshot. It marks only an entry that is being rendered
   (#6598): one that lands late, or whose render never came, would otherwise leave
   the entry in_progress with no job, and no page claims it again. Status-only, no reorder: with N concurrent workers multiple
   entries are in_progress at once, so pinning to order 0 would be wrong.
   Idempotent (already-in_progress / missing id both succeed) so a retried
   claim or a stale snapshot can't 4xx. */
queueRouter.post('/:entryId/start', async (req: Request, res: Response) => {
  const { entryId } = req.params;
  await retryUnreadableGate();
  await serializeQueueMutation(async () => {
    try {
      const before = await readQueueFile(queueJsonPath());
      if (refuseRepairedEntry(entryId, before, req, res)) return;
      const after = isQueueEntryRendering(entryId) ? markInProgress(before, entryId) : before;
      if (after !== before) await writeQueueFile(queueJsonPath(), after);
      res.json({ entries: after.entries, paused: after.paused });
    } catch (e) {
      res.status(500).json({ error: requestFailureMessageFs(e, (e as Error).message) });
    }
  });
});

/* Drop a finished entry from the queue — the dispatcher's reconcile fires this
   once a chapter's stream closes. Unlike DELETE (user cancel, refuses an
   in_progress entry), completion removal is status-agnostic: the entry IS
   in_progress at this point. Done-prune so the modal shows only pending work.
   Idempotent for a missing id (the snapshot already caught up). */
queueRouter.post('/:entryId/complete', async (req: Request, res: Response) => {
  const { entryId } = req.params;
  /* Body `{ outcome: 'done' | 'failed' | 'requeued', errorReason? }`. Default `done` for
     back-compat (the dispatcher's success path sends no body). `failed` marks
     the entry `failed` (it LINGERS for retry) instead of done-pruning it.
     `requeued` (#3436) flips an in_progress entry straight back to `queued`, unless a job is
     rendering it (#6598: a stale tab was refused for a chapter another tab renders). */
  const body = (req.body ?? {}) as { outcome?: unknown; errorReason?: unknown };
  const outcome =
    body.outcome === 'failed' ? 'failed' : body.outcome === 'requeued' ? 'requeued' : 'done';
  const errorReason = typeof body.errorReason === 'string' ? body.errorReason : undefined;
  await retryUnreadableGate();
  await serializeQueueMutation(async () => {
    try {
      const before = await readQueueFile(queueJsonPath());
      if (refuseRepairedEntry(entryId, before, req, res)) return;
      const after =
        outcome === 'requeued' && isQueueEntryRendering(entryId)
          ? before
          : completeEntry(before, entryId, outcome, errorReason);
      await writeQueueFile(queueJsonPath(), after);
      res.json({ entries: after.entries, paused: after.paused });
    } catch (e) {
      res.status(500).json({ error: requestFailureMessageFs(e, (e as Error).message) });
    }
  });
});

/* POST /api/queue/:entryId/retry — re-queue a FAILED entry (status → queued,
   clears errorReason) so the dispatcher re-claims it. No-op for a missing or
   non-failed entry. */
queueRouter.post('/:entryId/retry', async (req: Request, res: Response) => {
  const { entryId } = req.params;
  await retryUnreadableGate();
  await serializeQueueMutation(async () => {
    try {
      const before = await readQueueFile(queueJsonPath());
      if (refuseRepairedEntry(entryId, before, req, res)) return;
      const after = retry(before, entryId);
      await writeQueueFile(queueJsonPath(), after);
      res.json({ entries: after.entries, paused: after.paused });
    } catch (e) {
      res.status(500).json({ error: requestFailureMessageFs(e, (e as Error).message) });
    }
  });
});

/* POST /api/queue/:entryId/confirm-fallback — the user confirms a parked
   chapter's Qwen→Kokoro fallback (status awaiting_confirm → queued,
   fallbackConfirmed=true) so the dispatcher re-claims it and the worker renders
   straight through. No-op (idempotent 200) unless the entry is awaiting_confirm
   — a double-click or stale id returns the current snapshot. */
queueRouter.post('/:entryId/confirm-fallback', async (req: Request, res: Response) => {
  const { entryId } = req.params;
  await retryUnreadableGate();
  await serializeQueueMutation(async () => {
    try {
      const before = await readQueueFile(queueJsonPath());
      if (refuseRepairedEntry(entryId, before, req, res)) return;
      const after = confirmFallback(before, entryId);
      await writeQueueFile(queueJsonPath(), after);
      res.json({ entries: after.entries, paused: after.paused });
    } catch (e) {
      res.status(500).json({ error: requestFailureMessageFs(e, (e as Error).message) });
    }
  });
});

/* POST /api/queue/:entryId/skip-fallback — the user skips a parked chapter
   rather than render it in Kokoro (status awaiting_confirm → removed). No-op
   (idempotent 200) unless the entry is awaiting_confirm. */
queueRouter.post('/:entryId/skip-fallback', async (req: Request, res: Response) => {
  const { entryId } = req.params;
  await retryUnreadableGate();
  await serializeQueueMutation(async () => {
    try {
      const before = await readQueueFile(queueJsonPath());
      if (refuseRepairedEntry(entryId, before, req, res)) return;
      const after = skipFallback(before, entryId);
      await writeQueueFile(queueJsonPath(), after);
      res.json({ entries: after.entries, paused: after.paused });
    } catch (e) {
      res.status(500).json({ error: requestFailureMessageFs(e, (e as Error).message) });
    }
  });
});

queueRouter.delete('/:entryId', async (req: Request, res: Response) => {
  const { entryId } = req.params;
  /* `?force=true` drops even an in_progress entry — the escape hatch for a
     stuck/orphaned in_progress row that the dispatcher won't reconcile or
     re-claim (so Pause-then-cancel can't reach it). Any still-live stream for
     the chapter just idles into a no-op reconcile against the now-gone id. */
  const force = req.query.force === 'true';
  await retryUnreadableGate();
  await serializeQueueMutation(async () => {
    try {
      const before = await readQueueFile(queueJsonPath());
      if (refuseRepairedEntry(entryId, before, req, res)) return;
      const after = cancel(before, entryId, { force });
      await writeQueueFile(queueJsonPath(), after);
      res.json({ entries: after.entries, paused: after.paused });
    } catch (e) {
      /* in_progress rejection from cancel() (force not set) — 409 because the
         user must Pause first for a normally-cancellable in-flight entry. */
      res.status(409).json({ error: requestFailureMessageFs(e, (e as Error).message) });
    }
  });
});
