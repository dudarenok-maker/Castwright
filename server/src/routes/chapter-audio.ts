/* Per-chapter audio access for the playback slice.

   GET /api/books/:bookId/chapters/:chapterId/audio
     → JSON { url, durationSec, peaks, sampleRate, segments }
   GET /api/books/:bookId/chapters/:chapterId/audio.mp3
     → the MP3 file, with range-request support.

   GET /api/books/:bookId/chapters/:chapterId/audio/previous
     → JSON pointing at the PRESERVED prior render. Available only after
       a regen has happened and before the user accepts/rejects. 404
       when no preserved pair exists (first renders, or chapters that
       predate the rollback-preservation feature).
   GET /api/books/:bookId/chapters/:chapterId/audio/previous.mp3
   GET /api/books/:bookId/chapters/:chapterId/audio/previous.m4a
   GET /api/books/:bookId/chapters/:chapterId/audio/previous.ogg
     → binary preview of the preserved file with range-support.
   DELETE /api/books/:bookId/chapters/:chapterId/audio/previous
     → Plan 286 — moved to POST …/revisions/{id}/accept. Answers 410.
   POST   /api/books/:bookId/chapters/:chapterId/audio/previous/restore
     → Plan 286 — moved to POST …/revisions/{id}/reject. Answers 410.
   POST   /api/books/:bookId/chapters/:chapterId/audio/previous/restore-unrecorded
     → Plan 286 — restore `.previous` for a preview whose A/B review was
       never recorded (finalize answered reviewOutcome:'failed'). 409
       has_revision when revisions.json holds a pending entry for the
       chapter (checked after the entry settling, whose journal replay may
       record an owed entry). The route itself never writes revisions.json.

   Express's `sendFile` sets Accept-Ranges + handles 206 partials natively,
   which is what <audio> seeking relies on.

   Why this route exists rather than reusing the /workspace static mount: the
   workspace directory tree uses display strings (`<Author>/<Series>/<Title>/
   audio/<slug>.mp3`) with spaces and possibly diacritics. A bookId-keyed
   route is opaque, survives renames, and doesn't depend on URL-encoding
   every path segment correctly. */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { existsSync } from 'node:fs';
import { audioDir } from '../workspace/paths.js';
import { readJson } from '../workspace/state-io.js';
import { findBookByBookId } from '../workspace/scan.js';
import { BOOK_GONE, bookJobKinds, withBookOp } from '../workspace/book-op-lock.js';
import { busySentence } from '../workspace/busy-sentence.js';
import {
  findChapterAudio,
  findPreviousAudio,
  restoreTake,
  livePartPath,
  previousPartPath,
  type ChapterAudioFile,
  type PreviousAudioFile,
} from '../workspace/chapter-take.js';
import { isGenerationActive } from './generation.js';
import { TakeEntryRefusal, reconcileBookForEntry, reconcileSlugForEntry } from './take-entry-refusal.js';
import { isLockAcquisitionTimeout, LOCK_CONTENTION_REQUEST_ERROR } from '../workspace/file-lock.js';
import { hasPendingForChapter } from '../workspace/revisions-store.js';
import { answerSendFailure, isClientAbort } from './send-file-abort.js';
import type { LoudnormSidecarJson } from '../tts/loudnorm.js';
import { bookInUseHandler } from './book-in-use.js';

/** Disk shape mirror of `ChapterPeaksFile` in `server/src/tts/mp3.ts`.
 *  Kept narrow + local so this route doesn't reach across the TTS module
 *  boundary just to import a type. */
interface ChapterPeaksFile {
  peaks: number[];
}

/** Read `<bookDir>/audio/<slug>.peaks.json` (or `.previous.peaks.json`)
 *  when present, returning the 240-bin envelope. Missing file → empty
 *  array; this is the graceful fallback contract that lets chapters
 *  generated before plan 56 keep loading. A corrupt / malformed file is
 *  also treated as missing (logged then absorbed) so a one-off bad write
 *  doesn't 500 the whole meta endpoint. */
async function readPeaksOrEmpty(peaksPath: string): Promise<number[]> {
  if (!existsSync(peaksPath)) return [];
  try {
    const file = await readJson<ChapterPeaksFile>(peaksPath);
    if (!file || !Array.isArray(file.peaks)) return [];
    return file.peaks;
  } catch (err) {
    console.warn(
      `[chapter-audio] failed to read peaks file at ${peaksPath}: ${(err as Error).message}`,
    );
    return [];
  }
}

/** Read `<bookDir>/audio/<slug>.lufs.json` when present, returning the
 *  loudness sidecar payload. Missing file → `null`; this is the graceful
 *  fallback contract for chapters generated before plan 71 / with
 *  `AUDIO_LOUDNORM_ENABLED=false` / silent-source fallthrough. Plan 77
 *  (LUFS report card) reads this off the wire and renders a "no data"
 *  badge when null. A corrupt / malformed file is treated as missing
 *  (logged then absorbed) so a one-off bad write doesn't 500 the meta
 *  endpoint. */
async function readLufsOrNull(lufsPath: string): Promise<LoudnormSidecarJson | null> {
  if (!existsSync(lufsPath)) return null;
  try {
    const file = await readJson<LoudnormSidecarJson>(lufsPath);
    if (!file || typeof file.i !== 'number' || typeof file.target !== 'number') return null;
    return file;
  } catch (err) {
    console.warn(
      `[chapter-audio] failed to read lufs file at ${lufsPath}: ${(err as Error).message}`,
    );
    return null;
  }
}

interface ChapterSegmentsFile {
  bookId: string;
  chapterId: number;
  chapterTitle: string;
  durationSec: number;
  sampleRate: number;
  modelKey: string;
  synthesizedAt: string;
  segments: Array<{
    groupIndex: number;
    characterId: string;
    sentenceIds: number[];
    startSec: number;
    endSec: number;
    /** `'title'` on the synthetic narrator-voiced chapter-title segment
        (see `synthesise-chapter.ts`). Published verbatim to the
        `ChapterAudio` API segments[] since fs-10 (#412) — the Listen
        mini-player paints it as a band and the Generation "Narrative
        order" strip fills it neutrally. Carries an empty sentenceIds[],
        so its published `sentenceId` is undefined. */
    kind?: 'title';
    // issue-waveform: per-segment QA, present when the gates ran
    suspect?: boolean;
    asrSuspect?: boolean;
    qa?: { reasons?: string[] };
    asr?: { reasons?: string[] };
    /** #2023 Piece 1 — the cast character id that ACTUALLY spoke this segment
        when `characterId` above is an orphaned id substituted for the
        narrator. See `ChapterSegment.renderedFallbackCharacterId`'s doc
        comment in tts/synthesise-chapter.ts. */
    renderedFallbackCharacterId?: string;
  }>;
  /** Per-character voice snapshot captured at synthesis time. Read by the
      revisions route to surface drift. Older segments files (pre-snapshot
      field) omit this; the chapter-audio route ignores it either way. */
  characterSnapshots?: Record<
    string,
    {
      tone?: { warmth?: number; pace?: number; authority?: number; emotion?: number };
      gender?: 'male' | 'female' | 'neutral';
      ageRange?: 'child' | 'teen' | 'adult' | 'elderly';
      voiceId?: string;
      voiceEngine?: string;
      attributes?: string[];
    }
  >;
}

/** issue-waveform: map an on-disk segment to its wire shape, surfacing
    per-segment QA flags when present. `suspect` is true when either the
    pre-assembly segment-QA gate (`seg.suspect`) or the ASR content-QA gate
    (`seg.asrSuspect`) fired. `reasons` includes segment-QA reasons whenever
    `seg.suspect`; ASR reasons only when `seg.asrSuspect === true` (never
    for an inconclusive ASR verdict where `asrSuspect` is false/absent). */
function publishSegment(s: ChapterSegmentsFile['segments'][number]) {
  const suspect = Boolean(s.suspect || s.asrSuspect);
  const reasons = suspect
    ? [
        ...(s.suspect ? (s.qa?.reasons ?? []) : []),
        ...(s.asrSuspect ? (s.asr?.reasons ?? []) : []),
      ]
    : undefined;
  return {
    start: s.startSec,
    end: s.endSec,
    characterId: s.characterId,
    sentenceId: s.sentenceIds[0],
    ...(s.kind === 'title' ? { kind: 'title' as const } : {}),
    ...(suspect ? { suspect: true } : {}),
    ...(reasons && reasons.length ? { reasons } : {}),
    /* #2023 Piece 1 — publish the orphaned-characterId substitution alongside
       `characterId` (left as the manuscript's own, orphaned attribution) so a
       consumer can tell this segment didn't actually render as the id it's
       attributed to. */
    ...(s.renderedFallbackCharacterId
      ? { renderedFallbackCharacterId: s.renderedFallbackCharacterId }
      : {}),
  };
}

export const chapterAudioRouter = Router();

type AudioVariant = 'current' | 'previous';

/** Look up the live (`<slug>.<ext>`) or preserved (`<slug>.previous.<ext>`)
    audio pair, whatever its container (mp3, m4a or ogg). */
async function locateChapterAudio(
  bookId: string,
  chapterIdRaw: string,
  variant: AudioVariant = 'current',
): Promise<{
  audio: ChapterAudioFile | PreviousAudioFile;
  segPath: string;
  /** Sibling `<slug>.peaks.json` (current) or `<slug>.previous.peaks.json`
   *  (preserved) location. The file is optional — `readPeaksOrEmpty`
   *  treats absence as `peaks: []`. Plan 56's render path emits the
   *  current variant; `commitTake` moves every live sidecar aside to
   *  `.previous.*` (#4320), so the preserved variant carries the previous
   *  take's real peaks. Absence (a take rendered before peaks existed, or
   *  one the commit never preserved) still degrades to `[]`. */
  peaksPath: string;
  /** Sibling `<slug>.lufs.json` (plan 71 loudnorm sidecar). Missing →
   *  `readLufsOrNull` returns `null` so the meta endpoint degrades to
   *  `lufs: null` and the LUFS report card UI (plan 77) renders a
   *  neutral "no data" state. `commitTake` moves the live loudnorm sidecar
   *  to `.previous.lufs.json` with the rest of the take (#4320), so the
   *  preserved variant reports the previous take's real LUFS; only a take
   *  with no sidecar returns null. */
  lufsPath: string;
  chapterId: number;
  chapterTitle: string;
} | null> {
  const chapterId = Number.parseInt(chapterIdRaw, 10);
  if (!Number.isInteger(chapterId)) return null;
  const located = await findBookByBookId(bookId);
  if (!located) return null;
  const chapter = located.state.chapters.find((c) => c.id === chapterId);
  if (!chapter) return null;
  const root = audioDir(located.bookDir);
  const audio =
    variant === 'current'
      ? findChapterAudio(root, chapter.slug)
      : findPreviousAudio(root, chapter.slug);
  if (!audio) return null;
  const segPath =
    variant === 'current'
      ? livePartPath(root, chapter.slug, 'segments')
      : previousPartPath(root, chapter.slug, 'segments');
  const peaksPath =
    variant === 'current'
      ? livePartPath(root, chapter.slug, 'peaks')
      : previousPartPath(root, chapter.slug, 'peaks');
  const lufsPath =
    variant === 'current'
      ? livePartPath(root, chapter.slug, 'lufs')
      : previousPartPath(root, chapter.slug, 'lufs');
  return { audio, segPath, peaksPath, lufsPath, chapterId, chapterTitle: chapter.title };
}

chapterAudioRouter.get(
  '/:bookId/chapters/:chapterId/audio',
  async (req: Request, res: Response) => {
    const found = await locateChapterAudio(req.params.bookId, req.params.chapterId, 'current');
    if (!found) return res.status(404).json({ message: 'Chapter audio not found.' });
    const meta = await readJson<ChapterSegmentsFile>(found.segPath);
    /* On-disk segments use `startSec/endSec/sentenceIds[]` (per-group). The
     ChapterAudio contract publishes `start/end/sentenceId` (singular) — map
     each group to one outward segment, using the group's first sentence id
     as the representative. fs-10 (#412): this map is deliberately UNFILTERED,
     so `segments[k]` on the wire is `segments[k]` on disk for every k. The
     splice route resolves `segmentIndices` against the on-disk array, and the
     Listen-view resolver derives those indices from this one — filtering here
     silently shifts them apart. */
    const segments = (meta?.segments ?? []).map(publishSegment);
    /* Plan 56: surface the real 240-bin RMS peaks emitted at encode time.
       Missing file → `[]`, preserving the pre-plan-56 contract so chapters
       generated before this plan keep loading and the Listen view falls
       back gracefully. */
    const peaks = await readPeaksOrEmpty(found.peaksPath);
    /* Plan 77: surface the EBU R128 loudness sidecar (plan 71) so the
       LUFS report card and per-chapter drift badge can compute drift
       from the target. Missing file → `null` — the chapter wasn't
       loudnormed (legacy chapter / AUDIO_LOUDNORM_ENABLED=false /
       silent-source fallthrough). Plan 274: the frontend gates any
       drift-vs-ground-truth comparison on `lufs.measurementSource`
       (`'ebur128'` = real measurement; `'loudnorm'` = the re-measurement
       failed and the figures are loudnorm's self-reports, not real —
       render neutral), falling back to the legacy `twoPass === true`
       rule only when `measurementSource` itself is absent (a sidecar
       written before this field existed). */
    const lufs = await readLufsOrNull(found.lufsPath);
    res.json({
      url: `/api/books/${encodeURIComponent(req.params.bookId)}/chapters/${found.chapterId}/${found.audio.urlSuffix}`,
      durationSec: meta?.durationSec ?? 0,
      peaks,
      sampleRate: meta?.sampleRate ?? 24000,
      segments,
      lufs,
    });
  },
);

/* The preserved variant: same JSON shape as current, URL points at the
   `previous.<ext>` binary endpoint below (the one named by this JSON's url). The revision-diff a/b player
   fetches BOTH this and the live `/audio` endpoint and renders one A
   audio element + one B audio element. */
chapterAudioRouter.get(
  '/:bookId/chapters/:chapterId/audio/previous',
  async (req: Request, res: Response) => {
    const found = await locateChapterAudio(req.params.bookId, req.params.chapterId, 'previous');
    if (!found) return res.status(404).json({ message: 'No preserved previous audio.' });
    const meta = await readJson<ChapterSegmentsFile>(found.segPath);
    const segments = (meta?.segments ?? []).map(publishSegment);
    /* Plan 56: the preserved audition variant has no peaks writer today
       (rollback preservation does not move peaks alongside the audio +
       segments pair). `readPeaksOrEmpty` therefore typically returns `[]`
       for this path, which the Listen / revision-diff player handles
       gracefully. Wiring is symmetrical with /audio so a future preserve
       extension can light up the A/B waveform without a route change. */
    const peaks = await readPeaksOrEmpty(found.peaksPath);
    /* Plan 77: same fall-through as peaks — no .previous.lufs.json writer
       today (rollback preservation does not move loudnorm sidecars).
       Returns `null` so the wire shape stays uniform with the /audio
       endpoint. */
    const lufs = await readLufsOrNull(found.lufsPath);
    res.json({
      url: `/api/books/${encodeURIComponent(req.params.bookId)}/chapters/${found.chapterId}/${found.audio.urlSuffix}`,
      durationSec: meta?.durationSec ?? 0,
      peaks,
      sampleRate: meta?.sampleRate ?? 24000,
      segments,
      lufs,
    });
  },
);

function makeFileHandler(variant: AudioVariant = 'current', onlyExt?: string) {
  return async (req: Request, res: Response) => {
    const chapterId = Number.parseInt(req.params.chapterId, 10);
    if (!Number.isInteger(chapterId))
      return res.status(404).json({ message: 'Chapter audio not found.' });
    const located = await findBookByBookId(req.params.bookId);
    if (!located) return res.status(404).json({ message: 'Chapter audio not found.' });
    const chapter = located.state.chapters.find((c) => c.id === chapterId);
    if (!chapter) return res.status(404).json({ message: 'Chapter audio not found.' });
    const audioRoot = audioDir(located.bookDir);
    const audio =
      variant === 'current'
        ? findChapterAudio(audioRoot, chapter.slug)
        : findPreviousAudio(audioRoot, chapter.slug);
    if (!audio) return res.status(404).json({ message: 'Chapter audio not found.' });
    /* A previous-take route serves only a take of its own file type. */
    if (onlyExt && audio.ext !== onlyExt)
      return res.status(404).json({ message: 'Chapter audio not found.' });
    res.sendFile(
      audio.path,
      {
        /* `audio.path` is fully server-computed from a validated bookId/
           chapterId lookup, never client input — so `send`'s dotfile guard
           (any ancestor path segment starting with `.`, e.g. a workspace
           nested under a `.claude/worktrees/...` checkout) is a false
           positive here, not a real security boundary. Without this, the
           guard silently turns a perfectly valid request into a 404-shaped
           internal error that the catch-all below then flattens into an
           opaque, unlogged 500 (bug #1290). */
        dotfiles: 'allow',
        headers: { 'Content-Type': audio.mime, 'Cache-Control': 'no-cache' },
      },
      (err) => {
        if (!err) return;
        /* A paused / seeked / closed player drops the socket: a normal end,
           not a failure. The socket is gone, so write nothing. */
        if (isClientAbort(err, req, res)) {
          console.debug(`[chapter-audio] client aborted stream of ${audio.path}`);
          return;
        }
        /* `send`'s own errors (dotfile-deny, malformed path, a genuine
           ENOENT if the file is deleted between the existence check above
           and this call) carry a real `.status`; log unconditionally —
           including the mid-stream case where headers are already sent and
           only the connection can be closed — so a future failure is never
           silent again. */
        const status = (err as { status?: number }).status ?? 500;
        console.error(
          `[chapter-audio] sendFile failed for ${audio.path}${
            res.headersSent ? ' (after headers sent)' : ''
          }: ${err.message}`,
          { status },
        );
        answerSendFailure(err, res, 'message', 'Chapter audio not found.', 'Could not send the audio file.');
      },
    );
  };
}

chapterAudioRouter.get('/:bookId/chapters/:chapterId/audio.mp3', makeFileHandler('current'));
chapterAudioRouter.get('/:bookId/chapters/:chapterId/audio.m4a', makeFileHandler('current'));
chapterAudioRouter.get('/:bookId/chapters/:chapterId/audio.ogg', makeFileHandler('current'));
chapterAudioRouter.get(
  '/:bookId/chapters/:chapterId/audio/previous.mp3',
  makeFileHandler('previous', 'mp3'),
);
chapterAudioRouter.get(
  '/:bookId/chapters/:chapterId/audio/previous.m4a',
  makeFileHandler('previous', 'm4a'),
);
chapterAudioRouter.get(
  '/:bookId/chapters/:chapterId/audio/previous.ogg',
  makeFileHandler('previous', 'ogg'),
);

/* Plan 286 Task 29 — these two routes moved to the server-owned revision
   operations (POST …/revisions/{id}/accept|reject). Answer 410, never 404:
   the old client's accept treats 404 as success, so a 404 here would read
   as a silent accept of audio this route never touched. No file is read or
   written. */
chapterAudioRouter.delete(
  '/:bookId/chapters/:chapterId/audio/previous',
  (_req: Request, res: Response) => {
    res.status(410).json({
      error: 'moved',
      message: 'This operation moved to POST /api/books/{bookId}/revisions/{revisionId}/accept or /reject.',
    });
  },
);

chapterAudioRouter.post(
  '/:bookId/chapters/:chapterId/audio/previous/restore',
  (_req: Request, res: Response) => {
    res.status(410).json({
      error: 'moved',
      message: 'This operation moved to POST /api/books/{bookId}/revisions/{revisionId}/accept or /reject.',
    });
  },
);

/* Plan 286 (#3400 PR 2) — restore `.previous` for a preview whose A/B review
   was never recorded (finalize answered reviewOutcome:'failed'). Keeps the
   restore route's order: busy 409 first, then the chapter parse and lookups.
   Under book-op the order is: settle the chapter's take journals, THEN check
   for a pending entry, then restore — the replay can record an owed entry
   (#5034). Refuses with has_revision when a pending entry exists for the
   chapter (that one must go through the recorded reject). Never writes
   revisions.json itself.
   Holds book-op across the check and the restore: it runs restoreTake, so it
   shares accept/reject's race (PR #3504 review pass 1). */
chapterAudioRouter.post(
  '/:bookId/chapters/:chapterId/audio/previous/restore-unrecorded',
  async (req: Request, res: Response) => {
    if (isGenerationActive(req.params.bookId)) {
      return res.status(409).json({ error: 'chapter_busy', message: 'This chapter is busy — try again when it finishes.' });
    }
    const chapterId = Number.parseInt(req.params.chapterId, 10);
    if (!Number.isInteger(chapterId)) return res.status(404).json({ error: 'not_found', message: 'Chapter audio not found.' });
    /* #3711 — lock order: book-op -> revisions. The pending check and the audio
       step run in the folder resolved under the lock, even with a rename queued
       behind. */
    let outcome: 'restored' | 'none' | 'not-found' | 'has-revision' | 'revisions-unreadable' | 'exporting';
    try {
      const done = await withBookOp(req.params.bookId, async (located) => {
        /* OD7 (#4324) — an export reads the live audio this restore replaces.
           Export jobs register under book-op, held here, so none can slip in. */
        if (bookJobKinds(req.params.bookId).includes('export')) return 'exporting' as const;
        const chapter = located.state.chapters.find((c) => c.id === chapterId);
        if (!chapter) return 'not-found' as const;
        /* §6.1 lazy migration before the pending check, which it can change:
           the replay of a take journal may record the A/B review entry a
           `take_details_pending` render still owed (#5034). A failure answers
           `TakeEntryRefusal`'s fixed text, never its own message. The book
           journals that name the slug go first, as for Accept and Reject: a
           relabel stuck on a move step still owns it. */
        await reconcileBookForEntry(located, chapter.slug);
        const settled = await reconcileSlugForEntry(located, chapter.slug, { restamp: false });
        try {
          if (await hasPendingForChapter(located.bookDir, located.state.chapters, chapter.id)) {
            return 'has-revision' as const;
          }
        } catch (e) {
          console.error('[chapter-audio] restore-unrecorded: revisions.json unreadable', e);
          return 'revisions-unreadable' as const;
        }
        const restored = await restoreTake(located, chapter.slug, { promotion: false });
        /* The settling at entry already restored it (a promotion, or a restore
           journal it rolled forward): nothing was left for this restore. */
        return restored === 'none' && settled.restored ? ('restored' as const) : restored;
      });
      outcome = done === BOOK_GONE ? 'not-found' : done;
    } catch (e) {
      console.error('[chapter-audio] restore-unrecorded failed', e);
      if (e instanceof TakeEntryRefusal) {
        return res.status(e.status).json({
          error: e.status === 409 ? 'take_repair_pending' : 'restore_failed',
          message: e.sentence,
        });
      }
      if (isLockAcquisitionTimeout(e)) {
        return res.status(500).json({ error: 'lock_contention', message: LOCK_CONTENTION_REQUEST_ERROR });
      }
      return res.status(500).json({ error: 'restore_failed', message: "Couldn't restore the earlier take — try Reject again." });
    }
    if (outcome === 'exporting') {
      return res.status(409).json({ error: 'book_busy', code: 'book_busy', message: busySentence(['export'], 'restore-take') });
    }
    if (outcome === 'not-found') return res.status(404).json({ error: 'not_found', message: 'Chapter audio not found.' });
    if (outcome === 'has-revision') {
      return res.status(409).json({
        error: 'has_revision',
        message: "This chapter has an older pending review — resolve it from the chapter's review first.",
      });
    }
    if (outcome === 'revisions-unreadable') return res.status(500).json({ error: "Couldn't read this chapter's review state." });
    if (outcome === 'none') return res.status(404).json({ error: 'no_previous_audio', message: 'No preserved previous audio.' });
    return res.status(204).end();
  },
);

/* #6919 -- last: a handler with no catch of its own answers a held book here. */
chapterAudioRouter.use(bookInUseHandler('message'));
