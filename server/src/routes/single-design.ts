/* Single-character voice-design job — server-owned, SSE-streamed.

   POST /api/books/:bookId/cast/:characterId/design-voice/stream
        — start a background single design (body: persona, sampleVoiceId,
          modelKey, preview). One job per book.
   POST /api/books/:bookId/cast/design-single/subscribe
        — re-attach to an in-flight single design after a reload (bare body).
   GET  /api/books/:bookId/cast/design-single/status
        — is a single design live for this book? (cold-boot probe)

   Like the bulk job, it KEEPS RUNNING when its SSE subscriber disconnects, so
   closing the drawer / reloading the page never cancels it. The shared core
   `designQwenVoiceForCharacter` is reused (lock-guarded, GPU-fair). A FIRST
   design (preview=false) persists the override in-process exactly as the bulk
   job does; a RE-DESIGN (preview=true) stages a `-preview` sibling and emits
   `preview_ready` WITHOUT persisting — the drawer's A/B compare promotes it.

   Adds one single-design count to the shared `designBusy` registry, claimed before
   the start path's first await (#5154), so a bulk run or a re-analysis 409s while
   this prepares or runs. It releases only its own count (#5182); designs serialize
   on `withDesignLock` regardless. */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { requireBookStateLanguage, BookLanguageUnsetError } from '../workspace/scan.js';
import { designedKeyOf } from '../workspace/series-voice-group.js';
import { BOOK_GONE } from '../workspace/book-op-lock.js';
import { runBookJob } from '../workspace/book-jobs.js';
import { refuseGatedSeriesFanOut } from '../workspace/repaired-series-refusal.js';
import { sidecarLanguageName } from '../tts/language.js';
import { isTtsModelKey, TTS_MODEL_LABELS, type TtsModelKey } from '../tts/index.js';
import {
  designQwenVoiceForCharacter,
  CharacterGoneError,
  SeriesCloneRefusedError,
  hasDeclineMarker,
  nameUnreadableSeriesBook,
  readRowForDesign,
} from './qwen-voice.js';
import { applyOverrideToCastFiles, hasClonedSlotAmongMatches } from './voices.js';
import { followDesignSave } from './voices-auto.js';
import { castVoicesAfterWrite } from '../tts/cast-as-rendered.js';
import { isLockAcquisitionTimeout, requestFailureMessage, requestFailureMessageFs } from '../workspace/file-lock.js';
import { characterHasClonedSlot } from '../tts/clone-engines.js';
import { findAuthorSeriesForBookId } from '../workspace/series-cast-scan.js';
import { markDesignBusy, clearDesignBusy, designBusyKind, isAnalysisBusy } from '../tts/design-lock.js';
import { refuseIfScanBlind } from '../workspace/scan-blind.js';
import { RetryableForkError } from '../workspace/voice-uuid-fork.js';

export const singleDesignRouter = Router();

interface Subscriber {
  send: (payload: unknown) => void;
  res: Response;
  keepAlive: ReturnType<typeof setInterval>;
}

export interface SingleJob {
  bookId: string;
  bookDir: string;
  characterId: string;
  characterName: string;
  mode: 'first' | 'redesign';
  phase: 'freeing-vram' | 'loading-model' | 'designing' | 'anchoring' | 'performing' | 'distilling' | 'rendering';
  preview: boolean;
  subscribers: Set<Subscriber>;
  controller: AbortController;
}

const inFlightByBook = new Map<string, SingleJob>();
/* Book dirs whose one drawer design is claimed or in flight on this route. Separate from the shared
   busy flag, which other single designs also count into (#5182). */
const drawerClaims = new Set<string>();
const HEARTBEAT_MS = 6000;

/* Progress-token registry: the sidecar POSTs phase progress to the loopback
   relay carrying this token; the relay maps it back to the in-flight job. A
   token is valid only while its job runs (deleted in endJob). */
const tokenToJob = new Map<string, SingleJob>();
export function registerProgressToken(token: string, job: SingleJob): void {
  tokenToJob.set(token, job);
}
export function resolveProgressToken(token: string): SingleJob | undefined {
  return tokenToJob.get(token);
}
export function dropProgressToken(token: string): void {
  tokenToJob.delete(token);
}

export function broadcast(job: SingleJob, ev: unknown): void {
  for (const sub of job.subscribers) {
    try {
      sub.send(ev);
    } catch {
      /* dead socket */
    }
  }
}

function endJob(job: SingleJob, finalEv?: unknown): void {
  if (finalEv) broadcast(job, finalEv);
  for (const sub of job.subscribers) {
    clearInterval(sub.keepAlive);
    try {
      sub.res.end();
    } catch {
      /* gone */
    }
  }
  job.subscribers.clear();
  if (inFlightByBook.get(job.bookId) === job) inFlightByBook.delete(job.bookId);
  drawerClaims.delete(job.bookDir);
  clearDesignBusy(job.bookDir, 'single');
  for (const [tok, j] of tokenToJob) if (j === job) tokenToJob.delete(tok);
}

async function runSingleDesign(
  job: SingleJob,
  persona: string,
  sampleVoiceId: string,
  modelKey: TtsModelKey,
  language: string,
  seriesFilter: { author: string; series: string } | undefined,
): Promise<void> {
  const heartbeat = setInterval(
    () => broadcast(job, { type: 'heartbeat', characterId: job.characterId }),
    HEARTBEAT_MS,
  );
  try {
    /* #6392 -- a row on a shared voice keeps its borrowed link on disk until the design lands.
       Read it without the link: the persist below is keyed by this row's ids. */
    const character = await readRowForDesign(job.bookDir, job.characterId, false, true);
    if (!character) {
      endJob(job, { type: 'error', code: 'not_found', message: 'Character no longer exists.' });
      return;
    }
    /* Plan 317 -- her Qwen voice before this design, for the save below. */
    const qwenBefore = designedKeyOf(character);
    /* Plan 317 -- her followers are looked up while she is still on her old voice. */
    const following = job.preview
      ? undefined
      : await followDesignSave({ bookDir: job.bookDir, characterId: job.characterId, seriesFilter });
    /* srv-43 — the core mints/persists voiceUuid for the design, matching the
       bulk-job and REST-endpoint paths so every design entry point produces the
       same uuid-keyed cache key. #4028: it lands on the row's key as it stands
       when the render finishes (designQwenVoiceForCharacter). */

    /* Mint a progress token so the sidecar can POST real phase updates back via
       the loopback relay (Task 4). The token is registered before the design
       call and dropped in endJob. The sidecar drives every phase event — we no
       longer fake 'designing' or 'rendering' here. */
    const { randomUUID } = await import('node:crypto');
    const { serverLoopbackBaseUrl } = await import('../tts/loopback-url.js');
    const progressToken = randomUUID();
    registerProgressToken(progressToken, job);
    const progressUrl = `${serverLoopbackBaseUrl()}/api/internal/design-progress`;

    const { voiceId, url, voiceUuid, separated, seriesShared } = await designQwenVoiceForCharacter({
      bookId: job.bookId,
      bookDir: job.bookDir,
      seriesFilter,
      character,
      characterId: job.characterId,
      persona,
      sampleVoiceId,
      modelKey,
      language,
      preview: job.preview,
      persistSlot: !job.preview,
      refuseIfSeriesCloned: !job.preview && hasDeclineMarker(character),
      progressToken,
      progressUrl,
    });

    if (job.preview) {
      /* Re-design: hold the preview, do NOT persist. The drawer's A/B compare
         promotes (promote-voice) or discards (discard-voice).
         srv-43: include voiceUuid so the drawer can resolve the uuid-keyed cache
         entry immediately, without waiting for a cast refetch. */
      endJob(job, {
        type: 'preview_ready',
        characterId: job.characterId,
        name: job.characterName,
        previewVoiceId: voiceId,
        previewUrl: url,
        persona,
        voiceUuid,
        separated,
        /* #6867 — the row that moved keeps its emotions: only this says which. */
        ...(separated ? { castVoices: await castVoicesAfterWrite(job.bookDir) } : {}),
      });
      return;
    }

    /* First design: auto-persist exactly as the bulk job does. fs-61 —
       pass job.bookDir so a standalone (no seriesFilter) writes ONLY this
       book instead of sweeping every book in the workspace sharing the
       same bare character id (e.g. "narrator"). */
    const matchKey = character.voiceId ?? character.id;
    /* F8 — a design the core did not share with the series (its book's cast is not
       confirmed) persists its slot in this book only. */
    const { updated, skipped } = await applyOverrideToCastFiles(
      matchKey,
      { engine: 'qwen', name: voiceId },
      seriesShared ? seriesFilter : undefined,
      job.bookDir,
      undefined,
      { bookDir: job.bookDir, characterId: job.characterId, qwenBefore },
      undefined,
      undefined,
      await following!.mark(voiceId, qwenBefore, !!seriesShared),
    );
    if (updated === 0 && skipped.length > 0) {
      endJob(job, {
        type: 'error',
        code: 'clone_protected',
        message: `"${job.characterName}" has a consented cloned voice on this character, or a linked one elsewhere in the series — the design was not persisted.`,
      });
      return;
    }
    const followers = await following!.after();
    endJob(job, {
      type: 'designed',
      characterId: job.characterId,
      name: job.characterName,
      voiceId,
      url,
      voiceUuid,
      separated,
      /* #6429 — the design may have moved other rows of this book. */
      castVoices: await castVoicesAfterWrite(job.bookDir),
      ...(followers.moved.length + followers.kept.length + followers.failed.length ? { followers } : {}),
    });
  } catch (e) {
    /* #3992 — the character vanished between the read above and the fork/mint. */
    if (e instanceof CharacterGoneError) {
      endJob(job, { type: 'error', code: 'not_found', message: 'Character no longer exists.' });
      return;
    }
    /* #4074 -- the clone scan refused the design after its uuid step and before the
       landing: nothing of the design was written. */
    if (e instanceof SeriesCloneRefusedError) {
      /* The uuid step's separation persists, so the open tab is told like a `designed`. */
      endJob(job, {
        type: 'error',
        code: 'clone_protected',
        characterId: job.characterId,
        ...(e.separated && e.voiceUuid
          ? { voiceUuid: e.voiceUuid, separated: true, castVoices: await castVoicesAfterWrite(job.bookDir) }
          : {}),
        message: `"${job.characterName}" has a consented cloned voice on this character, or a linked one elsewhere in the series — the design was not persisted.`,
      });
      return;
    }
    /* #2260 FINAL ROUND (B2) — this try encloses `ensureCharacterVoiceUuid` and
       `applyOverrideToCastFiles`, both of which take cast locks, so the raw
       message here could be the absolute path of the book's cast.json, sent
       over SSE. Curated like every other whole-request site; a non-timeout
       failure keeps its own message. */
    /* #3171 — the raw error, unlike the curated client-facing message below,
       is safe to log in full (workspace paths and all): this is a server
       log, never sent over SSE. */
    console.error('[single-design] failed', {
      bookId: job.bookId,
      characterId: job.characterId,
      name: (e as Error)?.name,
      message: (e as Error)?.message,
    });
    /* A file that does not parse: the parser's own sentence says nothing to the user. */
    const own = e instanceof SyntaxError ? '' : (e as Error).message;
    const message = requestFailureMessageFs(e, own || 'Voice design failed.');
    /* #2260 FINAL ROUND (B2) nit — 'design_failed' left this event unable to
       reach the Help entry `helpHrefForFailureCode` (src/lib/router.ts) links
       for a lock-contention failure, same as the analysis path's own
       `classifyAnalysisFailure` (failure-taxonomy.ts) already does.
       Two literal branches, not a `code` variable — `openapi-design-parity.
       test.ts` extracts SingleDesignEvent's documented codes by regex-matching
       the literal `type: 'error', code: '<literal>'` pair, so a variable here
       would be invisible to that guard (its own header calls this out as a
       known blind spot, finding F6). */
    if (isLockAcquisitionTimeout(e)) {
      endJob(job, { type: 'error', code: 'lock-contention', message });
    } else {
      endJob(job, { type: 'error', code: 'design_failed', message });
    }
  } finally {
    clearInterval(heartbeat);
  }
}

/** #5154 — runs a design request with a slot for the claim it holds. A claim still in the slot when
    `fn` settles (an early return or a throw before the job took it over) is released. */
async function releasingDesignClaim<T>(
  fn: (claim: { bookDir: string | null }) => Promise<T>,
): Promise<T> {
  const claim: { bookDir: string | null } = { bookDir: null };
  try {
    return await fn(claim);
  } finally {
    if (claim.bookDir !== null) {
      drawerClaims.delete(claim.bookDir);
      clearDesignBusy(claim.bookDir, 'single');
    }
  }
}

singleDesignRouter.post(
  '/:bookId/cast/:characterId/design-voice/stream',
  async (req: Request, res: Response) => {
    const { bookId, characterId } = req.params;
    const body = (req.body ?? {}) as {
      persona?: unknown;
      sampleVoiceId?: unknown;
      modelKey?: unknown;
      preview?: unknown;
    };

    /* #3711 — the whole design is a registered `design` job: a folder move/delete is
       refused (409 book_busy) while it runs; it holds no book-op. Detached: `fn` runs the
       pre-start checks against the lease (the book as resolved under book-op), opens the
       SSE stream, then awaits the run; the handler awaits only the registration. A gone
       book / timed-out registration never reached `fn`, so no header is flushed yet and
       the failure is a plain JSON status. */
    let registered;
    try {
      registered = await runBookJob(bookId, 'design', (located) => releasingDesignClaim(async (claim) => {
    const { bookDir } = located;

    /* #5181 -- refuse while an analysis (main or subset) runs: both would write cast.json. The
       reverse direction of #5001, where an analysis start is refused while a design runs. Checked
       in the same synchronous span as the claim below, before any await and any stream. */
    if (isAnalysisBusy(bookDir)) {
      return res.status(409).json({
        error:
          'Analysis is running for this book. Wait for it to finish before designing a voice (re-analysis rewrites the cast).',
      });
    }
    /* Refuse while a bulk run owns the book, or while this route already has a drawer design for
       it. Another single design is not refused: they queue on `withDesignLock` (#5182). */
    if (designBusyKind(bookDir) === 'bulk') {
      return res.status(409).json({
        error:
          'A "Design full cast" run is in progress for this book. Wait for it to finish (or cancel it) before designing a single voice.',
      });
    }
    if (drawerClaims.has(bookDir)) {
      return res.status(409).json({
        error: 'A voice design is already in progress for this book.',
      });
    }
    /* #5154 -- claim before awaiting: no `await` between the checks above and this claim. The job's
       `endJob` releases it; until the job takes it over, `releasingDesignClaim` does. */
    markDesignBusy(bookDir, 'single');
    drawerClaims.add(bookDir);
    claim.bookDir = bookDir;

    const persona = typeof body.persona === 'string' ? body.persona.trim() : '';
    if (!persona) return res.status(400).json({ error: 'A persona is required to design a voice.' });
    const sampleVoiceId = typeof body.sampleVoiceId === 'string' ? body.sampleVoiceId.trim() : '';
    if (!sampleVoiceId) return res.status(400).json({ error: '`sampleVoiceId` is required.' });
    if (!isTtsModelKey(body.modelKey)) {
      return res
        .status(400)
        .json({ error: `modelKey must be one of: ${Object.keys(TTS_MODEL_LABELS).join(', ')}` });
    }
    const modelKey = body.modelKey;
    const preview = body.preview === true;

    /* #6243 -- before the clone check: a borrowed voice link would be checked, and designed, as
       the other character's voice. */
    const character = await readRowForDesign(bookDir, characterId, false, true);
    if (!character) return res.status(404).json({ error: `Character "${characterId}" not found.` });

    const isStandalone = located.state?.isStandalone === true;
    const seriesInfo = isStandalone ? null : await findAuthorSeriesForBookId(bookId);
    /* #3713 -- decided at START: a design that would write a repaired series-mate is refused (409, before
       the stream opens) unless the request carries the current repair epoch. */
    if (seriesInfo && (await refuseGatedSeriesFanOut(seriesInfo, req, res))) return;

    /* GATE 2 fix-lane-1b — a design sweep must not retarget a cloned
       character off its clone. The non-preview ("first design") branch of
       runSingleDesign below persists via applyOverrideToCastFiles, which
       pins ttsEngine = 'qwen' unconditionally; if this character already
       carries a cloned voice on coqui (the fail-safe, provenance-only
       characterHasClonedSlot test — the same guard I-B1 used at the
       voice-override route, not the uuid-validating resolution predicates
       in clone-engines.ts), that pin would silently retarget it off its
       clone while the marker stays intact. Unlike the bulk sweep, a single
       design has exactly one character to report on, so "skip and report"
       collapses to "refuse this one and say why" — refused HERE, before
       the SSE stream starts and before any GPU work runs, so the response
       is an honest 409 rather than a hollow "designed" event for a design
       that was never actually persisted. The preview ("redesign") branch
       never calls applyOverrideToCastFiles, so it is not gated here.
       #2006 series-wide veto: a clone anywhere in the linked series is as
       routine and deterministic a refusal as a clone on this exact book —
       checked here too, so the request 409s before any GPU round rather
       than failing at the write-time check below.
       #4074 exception: a row carrying a "Don't reuse" marker
       (`declinedVoiceFrom`) may be moved onto a new voice uuid by the design
       itself (the uuid step runs AFTER the GPU render), so a clone on the
       voice it is leaving — the declined book's — is not one this design
       could retarget. Only the row's own slots are checked here for such a
       row; the series scan runs in the design's landing (refuseIfSeriesCloned),
       after the uuid step and before anything is written, scoped to the rows
       on the new uuid (#4069). A refusal there answers `clone_protected` and
       writes nothing, at the cost of one GPU render; applyOverrideToCastFiles
       below stays as the residual-window backstop. */
    let cloned: boolean;
    try {
      cloned =
      !preview &&
      (characterHasClonedSlot(character) ||
        (!hasDeclineMarker(character) &&
          (await hasClonedSlotAmongMatches(
            character.voiceId ?? character.id,
            /* Review pass 5 (F8/C) -- an unconfirmed book shares nothing with the series: a clone
               (or an unreadable cast) on another book is not one this design could touch. */
            located.state?.castConfirmed === true ? (seriesInfo ?? undefined) : undefined,
            undefined,
            bookDir,
            undefined,
            { bookDir, characterId },
          ).catch((e) => nameUnreadableSeriesBook({ bookId, bookDir, characterId }, e)))));
    } catch (e) {
      if (e instanceof RetryableForkError) return res.status(500).json({ error: requestFailureMessageFs(e, e.message) });
      throw e;
    }
    if (cloned) {
      return res.status(409).json({
        error: `"${character.name ?? characterId}" has a consented cloned voice on this character, or a linked one elsewhere in the series, and cannot be designed on Qwen without silently retargeting it off that clone.`,
        code: 'clone_protected',
      });
    }

    /* SSE framing (mirror cast-design.ts). */
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    res.write(':ok\n\n');
    const keepAlive = setInterval(() => {
      try {
        res.write(':ka\n\n');
      } catch {
        /* gone */
      }
    }, 15_000);
    const send = (payload: unknown) => {
      try {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      } catch {
        /* gone */
      }
    };

    let language: string;
    try {
      language = sidecarLanguageName(requireBookStateLanguage(located.state));
    } catch (e) {
      /* Task 6 (#2246) — two distinct literal `code:` sends so the
         openapi-design-parity guard stays regex-visible: `language_unset`
         for a book that never stated a language, `unsupported_language` for
         a deprecated code the sidecar does not serve. */
      const unset = e instanceof BookLanguageUnsetError;
      if (unset) {
        send({ type: 'error', code: 'language_unset', message: (e as Error).message });
      } else {
        send({ type: 'error', code: 'unsupported_language', message: (e as Error).message });
      }
      clearInterval(keepAlive);
      return res.end();
    }

    const job: SingleJob = {
      bookId,
      bookDir,
      characterId,
      characterName: character.name ?? characterId,
      mode: preview ? 'redesign' : 'first',
      phase: 'freeing-vram',
      preview,
      subscribers: new Set(),
      controller: new AbortController(),
    };
    inFlightByBook.set(bookId, job);
    claim.bookDir = null; // the job owns the claim now
    const subscriber: Subscriber = { send, res, keepAlive };
    job.subscribers.add(subscriber);
    res.on('close', () => {
      if (res.writableEnded) return;
      job.subscribers.delete(subscriber);
      clearInterval(keepAlive);
      /* Sticky: keep running for a reload re-attach. */
    });

    await runSingleDesign(job, persona, sampleVoiceId, modelKey, language, seriesInfo ?? undefined);
      }));
    } catch (e) {
      console.error('[single-design] job registration failed', e);
      return res.status(500).json({ error: requestFailureMessage(e, 'Could not start the voice design.') });
    }
    if (registered === BOOK_GONE) return res.status(404).json({ error: 'Book not found.' });
    registered.done.catch((e) => {
      console.error('[single-design] design job failed', e);
      /* #5426 -- the series-wide clone gate could not list a library folder (before any stream
         opened): the owner's retryable 409 with the fixed, path-free message. `releasingDesignClaim`
         has already released the claim, so a retry is not refused as "already in progress". */
      if (!res.headersSent && refuseIfScanBlind(e, res)) return;
      /* A `fn` that threw before it answered: curated 500 (nothing else will respond). */
      if (!res.headersSent) res.status(500).json({ error: requestFailureMessage(e, 'Could not start the voice design.') });
    });
  },
);

singleDesignRouter.post(
  '/:bookId/cast/design-single/subscribe',
  (req: Request, res: Response) => {
    const { bookId } = req.params;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    res.write(':ok\n\n');
    const keepAlive = setInterval(() => {
      try {
        res.write(':ka\n\n');
      } catch {
        /* gone */
      }
    }, 15_000);
    const send = (payload: unknown) => {
      try {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      } catch {
        /* gone */
      }
    };

    const job = inFlightByBook.get(bookId);
    if (!job) {
      send({ type: 'idle' });
      clearInterval(keepAlive);
      return res.end();
    }
    const subscriber: Subscriber = { send, res, keepAlive };
    job.subscribers.add(subscriber);
    send({
      type: 'resume_from',
      characterId: job.characterId,
      name: job.characterName,
      mode: job.mode,
      phase: job.phase,
    });
    res.on('close', () => {
      if (res.writableEnded) return;
      job.subscribers.delete(subscriber);
      clearInterval(keepAlive);
    });
  },
);

singleDesignRouter.get('/:bookId/cast/design-single/status', (req: Request, res: Response) => {
  const job = inFlightByBook.get(req.params.bookId);
  if (!job) return res.status(200).json({ active: false });
  return res.status(200).json({
    active: true,
    characterId: job.characterId,
    name: job.characterName,
    mode: job.mode,
    phase: job.phase,
  });
});
