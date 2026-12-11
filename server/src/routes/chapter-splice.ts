/* fs-26 — per-character re-record / splice.

   Re-renders or re-mixes ONE character's segments in an already-rendered
   chapter and splices the result back into the chapter audio, instead of
   regenerating the whole chapter. Two modes share one engine:

     - `remix`    — apply a dB gain to the character's existing segments
                    (ffmpeg `volume`, no GPU). The fix for "too quiet": a
                    relative boost survives the whole-chapter loudnorm re-pass.
     - `rerecord` — re-synthesise the character's sentences (GPU) and splice.

   Flow: read the base take in one book-op span (#4320) → decode its audio →
   build a per-run replacement PCM → `spliceChapterSegments` (byte-range surgery +
   retiming) → `prepareChapterAudio` (encode + loudnorm + staging, no lock) →
   `commitTake` against the base take's id (the previous take is preserved,
   state.json stamped). SSE response mirrors the generation route so the frontend
   reuses its stream client. */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { bookStateAudioFormat, type BookStateJson } from '../workspace/scan.js';
import { BOOK_GONE, peekBook } from '../workspace/book-op-lock.js';
import { runBookJob } from '../workspace/book-jobs.js';
import {
  LOCK_CONTENTION_REQUEST_ERROR,
  isLockAcquisitionTimeout,
  requestFailureMessageFs,
} from '../workspace/file-lock.js';
import { castJsonPath } from '../workspace/paths.js';
import { readJson } from '../workspace/state-io.js';
import { TAKE_JOURNAL_CONFLICT_ERROR, TakeJournalConflictError } from '../workspace/chapter-take.js';
import {
  canonicalModelKeyForEngine,
  engineForModelKey,
  isTtsModelKey,
  selectTtsProvider,
  type TtsEngine,
  type TtsModelKey,
  type TtsProvider,
} from '../tts/index.js';
import { decodeAudioToPcm } from '../tts/mp3.js';
import { pcmDurationSec } from '../tts/pcm.js';
import { applyGainToPcm } from '../tts/gain-pcm.js';
import { hydrateCastReusedVoices } from '../tts/hydrate-reused-voice-workspace.js';
import { synthesiseChapter, type CastCharacter } from '../tts/synthesise-chapter.js';
import { loadCastIdHistory } from '../store/cast-id-history.js';
import { buildCastResolver } from '../store/cast-resolve.js';
import { resolveCharacterEngine } from '../tts/per-character-engine.js';
import { nonEnglishEngineFor } from '../tts/clone-engines.js';
import { isNonEnglish, sidecarLanguageName, resolveEligibleEngines } from '../tts/language.js';
import { ALL_TTS_ENGINES } from '../tts/model-keys.js';
import { clearMismatchedDesignedVoices } from '../tts/verify-designed-voice-language.js';
import { getLastKnownQwenInstallState } from '../workspace/user-settings.js';
import { loadAnalysisCache } from '../store/analysis-cache.js';
import { refreshCacheFromEdits } from '../store/analysis-cache-rebuild.js';
import { manuscriptEditsJsonPath } from '../workspace/paths.js';
import { bookStateLanguage, bookStateLanguageOrNull } from '../workspace/scan.js';
import {
  spliceChapterSegments,
  secToByteOffset,
  type SegmentReplacement,
} from '../audio/splice-chapter.js';
import {
  buildSynthReplacements,
  isRerecordableSegment,
  findDivergentSentences,
} from '../audio/build-synth-replacement.js';
import type { SentenceOutput } from '../handoff/schemas.js';
import { prepareChapterAudio } from '../audio/finalize-chapter-write.js';
import {
  TakeNotCommittedError,
  chapterNoProgressMs,
  commitRenderedTake,
  openBaseReadSpan,
  replayCommittedTake,
  owedRevisionIdField,
  takeDetailsPendingSentence,
  takeLandedDespiteFailure,
  type CommitAttempt,
} from './take-commit.js';
import type { EmbeddingRow } from '../audio/render-integrity/embeddings-io.js';
import { abortInFlightChapterJob, triggerScoring } from './generation.js';
import { busySentence } from './book-state.js';
import { registerSplice } from './chapter-job-coordination.js';
import { configValue } from '../config/resolver.js';
import {
  asrEnabled,
  resolveAsrRerecords,
  resolveAsrSampleEvery,
  buildCastNameAllowlist,
} from '../tts/segment-asr-qa.js';

export const chapterSpliceRouter = Router();

/** Clamp range for a per-character gain (dB). Generous enough to rescue a very
    quiet voice, bounded so a fat-fingered value can't blow out the chapter. */
const GAIN_DB_MIN = -24;
const GAIN_DB_MAX = 24;

const SPLICE_DISPLACED_ERROR = 'Splice was displaced by another job for this chapter.';

/** How far the decoded take may fall short of the last segment's end before the
    splice treats the audio as damaged (#5593). */
const DECODE_SHORTFALL_TOLERANCE_SEC = 0.5;

interface SpliceRequestBody {
  mode?: unknown;
  characterId?: unknown;
  gainDb?: unknown;
  segmentIndices?: unknown;
  modelKey?: unknown;
}

/** Plan 286 (OD13) — the A/B review `triggeredBy` label for a splice,
    keyed by the first name of the character the user acted on. */
export function spliceTriggeredBy(mode: 'remix' | 'rerecord', name: string): string {
  return `${mode === 'remix' ? 'Loudness fix' : 'Re-record'} (${name.split(' ')[0] || name})`;
}

/** Collapse a sorted list of segment indices into contiguous runs. */
function toRuns(indices: number[]): Array<{ start: number; end: number }> {
  const runs: Array<{ start: number; end: number }> = [];
  for (const i of indices) {
    const last = runs[runs.length - 1];
    if (last && i === last.end + 1) last.end = i;
    else runs.push({ start: i, end: i });
  }
  return runs;
}

chapterSpliceRouter.post(
  '/:bookId/chapters/:chapterId/splice',
  async (req: Request, res: Response) => {
    const { bookId } = req.params;
    const chapterId = Number(req.params.chapterId);
    const body = (req.body ?? {}) as SpliceRequestBody;

    /* Task 6 pre-flight — resolve the book and its language BEFORE the SSE
       stream opens, so an unset language answers a real HTTP `409
       { error: 'language_unset' }` instead of a streamed 200. `fail()` below
       is SSE-framed; a 409 needs a clean JSON response, so the book lookup is
       hoisted above the header setup and reused by the not-found branch. #3711 —
       this resolve is `peekBook`: advisory only (no lock, nothing it returns feeds
       a write); the registered job below re-resolves the book from its lease. */
    const located = await peekBook(bookId);
    if (located && bookStateLanguageOrNull(located.state) === null) {
      return res.status(409).json({ error: 'language_unset' });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    const send = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
    const fail = (
      errorReason: string,
      code?: 'take_repair_pending' | 'take_details_pending',
      extra: { revisionId?: string; reviewOutcome?: 'none' } = {},
    ) => {
      send({ type: 'chapter_failed', chapterId, errorReason, ...(code ? { code } : {}), ...extra });
      res.end();
    };

    const mode = body.mode === 'rerecord' ? 'rerecord' : body.mode === 'remix' ? 'remix' : null;
    if (!mode) return fail("mode must be 'remix' or 'rerecord'.");
    if (typeof body.characterId !== 'string' || !body.characterId) {
      return fail('characterId is required.');
    }
    const characterId = body.characterId;
    if (!Number.isInteger(chapterId)) return fail('chapterId must be an integer.');

    // Mode-specific request validation.
    let gainDb = 0;
    let reqModelKey: TtsModelKey | null = null;
    if (mode === 'remix') {
      gainDb = Number(body.gainDb);
      if (!Number.isFinite(gainDb)) return fail('gainDb must be a finite number for a remix.');
      if (gainDb < GAIN_DB_MIN || gainDb > GAIN_DB_MAX) {
        return fail(`gainDb must be between ${GAIN_DB_MIN} and ${GAIN_DB_MAX} dB.`);
      }
    } else if (!isTtsModelKey(body.modelKey)) {
      return fail('modelKey must be a supported voice-engine model id for a re-record.');
    } else {
      reqModelKey = body.modelKey;
    }

    if (!located) return fail(`No book found for id "${bookId}".`);

    /* #3711 — the splice is a registered job (it re-renders audio and writes
       the chapter): a folder move/delete is refused while it runs. #3436: a re-record registers as
       `render` (it rebuilds the analysis cache, so an analysis start is refused meanwhile); a remix
       registers as `audio-fix`, which an analysis start ignores. The book and its
       CURRENT folder come from the lease, resolved under book-op. Headers are already
       flushed, so a registration failure is the route's own `chapter_failed` frame. */
    /* Aborted when a newer splice or a render reaches this chapter. The slot is
       taken inside the job, before the base read, and released on every exit. */
    const controller = new AbortController();
    let releaseSlot: () => void = () => {};
    let registered;
    try {
      registered = await runBookJob(bookId, mode === 'rerecord' ? 'render' : 'audio-fix', async (lease) => {
    res.flushHeaders();
    const { bookDir, state } = lease;

    const chapter = state.chapters.find((c) => c.id === chapterId);
    if (!chapter) return fail(`No chapter ${chapterId} in book "${bookId}".`);

    /* #4320 (H7) — register first: a render reaching the chapter from here on
       displaces this splice instead of running unseen under its reads. */
    releaseSlot = registerSplice(bookId, chapterId, controller);

    /* #4320 — the base take: replayed, given an id and read in one book-op span
       right after registration. The commit refuses to land on any other take. */
    const baseRead = await openBaseReadSpan({
      bookId,
      bookDir,
      slug: chapter.slug,
      noAudioError: 'Chapter has no rendered audio to splice — generate it first.',
    });
    if (!baseRead.ready) return fail(baseRead.errorReason, baseRead.code);
    const { base, segFile } = baseRead;

    /* #3362 🟠B — which segments belong to the requested character. The
       "Fix audio" button sends the CAST id, while the Listen per-line marker
       sends a line's RAW `characterId`; one cast character can be spelled two
       ways in one chapter (`the_torment` / `the-torment`). A segment is the
       character's when EITHER its render-time stamp (`resolvedCharacterId`,
       falling back to the raw id when unstamped) OR its raw `characterId`
       equals the request. STAMPED ONLY (owner decision): an unstamped legacy
       spelling is never resolved here, so no resolver join. */
    let targetIndices = segFile.segments
      .map((s, i) =>
        (s.resolvedCharacterId ?? s.characterId) === characterId || s.characterId === characterId ? i : -1,
      )
      .filter((i) => i >= 0);
    if (!targetIndices.length) {
      return fail(`Character "${characterId}" has no segments in this chapter.`);
    }
    /* rerecord may target a subset of the character's segments. Every requested
       index must belong to the character — never let a caller re-record a
       different speaker's line. */
    if (mode === 'rerecord' && Array.isArray(body.segmentIndices)) {
      const owned = new Set(targetIndices);
      const requested = body.segmentIndices.filter(
        (i): i is number => typeof i === 'number' && Number.isInteger(i),
      );
      if (requested.some((i) => !owned.has(i))) {
        return fail('segmentIndices must all belong to the character in this chapter.');
      }
      targetIndices = [...new Set(requested)].sort((a, b) => a - b);
      if (!targetIndices.length) return fail('segmentIndices selected no segments.');
    }
    /* Re-record only re-synthesises sentence-backed segments. Drop the title
       beat (narrator's characterId, empty sentenceIds) so re-recording the
       narrator can't splice silence over the chapter title. Remix (gain) keeps
       the title — boosting the narrator should boost the title beat too. */
    if (mode === 'rerecord') {
      targetIndices = targetIndices.filter((i) => isRerecordableSegment(segFile.segments[i]));
      if (!targetIndices.length) {
        return fail('No re-recordable lines for this character in this chapter (title-only).');
      }
    }

    /* Cast (hydrated like generation) so the rewritten segments file carries
       accurate drift snapshots. Loaded here — before the M2 divergence check
       below — rather than its old spot after it, because #2040's
       `findDivergentSentences` now needs the cast (+ history) too, to
       resolve a superseded characterId on either side of the comparison
       before treating it as a genuine reattribution. */
    const cast = await readJson<{ characters: CastCharacter[] }>(castJsonPath(bookDir));
    if (!cast?.characters?.length) return fail('Cast not confirmed yet — open the cast view first.');
    cast.characters = await hydrateCastReusedVoices(cast.characters);

    /* #2040 — resolve a sentence group's characterId through the book's
       retired-id history before treating it as orphaned, and honour a "not
       the same character" rejection (#2040 Task 17). Loaded once for this
       splice operation (reused below by `findDivergentSentences` AND, for a
       rerecord, by every `synthesiseChapter` call inside the synth loop
       further down) — not per segment. Never throws (see loadCastIdHistory's
       own doc comment). Passed through WHOLE (fix round 1), not just
       `.supersededBy`. */
    const castIdHistory = await loadCastIdHistory(bookDir);

    /* Plan 286 (OD13) — the A/B review's displayed name, resolved through
       the cast resolver so a superseded characterId still shows the live
       character's name; falls back to the raw id when unresolved. */
    const reviewName =
      buildCastResolver(cast.characters, castIdHistory).resolve(characterId)?.character.name ?? characterId;

    /* M2 (#1972 follow-up) — resolve + validate a re-record against the
       CURRENT analysis BEFORE any side effect: displacing a concurrent
       in-flight generation of this chapter (abortInFlightChapterJob,
       below), registering this splice as the chapter's job, or decoding the
       whole chapter's audio. This check used to run only after all three —
       so a refused splice still killed a real running render, and the
       refusal message's own advice ("run a full chapter generation") was
       actively self-defeating. It needs only `state.manuscriptId`,
       `bookDir`, `segFile`, and `targetIndices` — nothing computed below.
       Cached in `rerecordSentences` so the synth loop further down doesn't
       reload the analysis a second time. */
    let rerecordSentences: SentenceOutput[] = [];
    if (mode === 'rerecord') {
      /* Sentences come from the same analysis source generation uses; rebuild
         from edits first so a re-record matches the last rendered text. */
      const editsPath = manuscriptEditsJsonPath(bookDir);
      const editsSnapshot = await readJson<{ sentences?: unknown[] }>(editsPath);
      if (Array.isArray(editsSnapshot?.sentences) && editsSnapshot.sentences.length > 0) {
        /* Plan 290 — skipped while the edits predate the chapter list. */
        await refreshCacheFromEdits(state, editsPath, {
          excludedChapterIds: state.chapters.filter((c) => c.excluded).map((c) => c.id),
        }).catch(() => {});
      }
      const analysis = await loadAnalysisCache(state.manuscriptId);
      const sentences = analysis.chapters?.[chapterId] ?? [];
      if (!sentences.length) {
        return fail('No analysed sentences cached for this chapter — re-run analysis first.');
      }

      /* #1972 — splice must resolve "which segments belong to this
         character" and "who speaks (and would actually re-synthesise) each
         of those segments' sentences" from the SAME source. `targetIndices`
         (above) answers the first question from segments.json — the
         chapter's LAST RENDER. `sentences` (just loaded) answers the second
         from the CURRENT analysis cache. When they disagree, blindly
         re-recording under the segFile's characterId either renders another
         character's line in THIS character's voice (proven on a real book,
         issue #1972), or — for a sentence id that's absent, excluded, or
         empty post-normalisation — splices SILENCE over the segment's slot
         instead (buildSentenceGroups drops all three; see
         findDivergentSentences's doc).

         Refuse the WHOLE splice rather than silently reconciling: on the
         real repro the ANALYSIS was the damaged copy (a pre-fix analyzer
         had collapsed dialogue into the narrator), so trusting either side
         by default can just as easily destroy correct data. The user
         decides — by re-running analysis or doing a full chapter
         generation — instead of the splice guessing for them. */
      const divergent = findDivergentSentences(
        segFile.segments,
        targetIndices,
        sentences,
        cast.characters,
        castIdHistory,
      );
      if (divergent.length > 0) {
        const divergentSegmentCount = new Set(divergent.map((d) => d.segmentIndex)).size;
        // n1 — name a few of the actual sentenceId → newOwner pairs so the
        // on-box (or any manual) follow-up doesn't have to re-derive them.
        const examples = divergent
          .slice(0, 3)
          .map((d) => `${d.sentenceId} → ${d.newOwner ?? '(no longer synthesised)'}`)
          .join(', ');
        return fail(
          `This chapter was rendered before the current analysis: ${divergentSegmentCount} of ` +
            `${targetIndices.length} targeted segment(s) now belong to a different character (or would ` +
            `render as silence) per the latest analysis than "${characterId}", the character recorded in ` +
            `this chapter's last render (e.g. ${examples}). Re-recording would risk splicing another ` +
            `character's line — or silence — into "${characterId}"'s voice. Re-run analysis for this book, ` +
            `or run a full chapter generation to reconcile them, then retry.`,
        );
      }
      rerecordSentences = sentences;
    }

    /* Concurrency: displace any in-flight regen of this chapter — only now that
       the splice is validated (M2: a refused splice kills no render). A splice
       that a newer render has already reached ends here and leaves it running. */
    if (controller.signal.aborted) return fail(SPLICE_DISPLACED_ERROR);
    abortInFlightChapterJob(bookId, chapterId);
    const attempt: CommitAttempt = { committed: 'no' };
    /* Set once the new take is known to be live, whatever fails after that. */
    let takeLanded = false;
    // The finalize stamp matches what was rendered: remix keeps the chapter's
    // model/engine; rerecord adopts the requested one.
    let finalizeModelKey: TtsModelKey = segFile.modelKey as TtsModelKey;

    try {
      send({ type: 'splice_start', chapterId, mode, characterId });

      const sampleRate = segFile.sampleRate;
      const decodedPcm = await decodeAudioToPcm(baseRead.audio, sampleRate);
      /* #5593 -- every cut below is a byte offset into this PCM, clamped to its
         length. A short decode would collapse the kept segments to nothing and
         commit the replacement run as the whole chapter. */
      const decodedSec = pcmDurationSec(decodedPcm.length, sampleRate);
      const lastEndSec = segFile.segments[segFile.segments.length - 1].endSec;
      if (decodedSec < lastEndSec - DECODE_SHORTFALL_TOLERANCE_SEC) {
        throw new Error(
          `the chapter's audio decoded to ${decodedSec.toFixed(1)} s but its segments run to ` +
            `${lastEndSec.toFixed(1)} s. The audio file looks damaged, so nothing was changed. ` +
            'Regenerate the chapter, then try again.',
        );
      }

      let replacements: SegmentReplacement[];
      let defaultEngine: TtsEngine = engineForModelKey(finalizeModelKey);
      /* #3362 pass-5 fix (🟠E, owner design (i)) — the exact segment indices
         THIS splice re-synthesised, threaded to prepareChapterAudio as
         `resynthesizedIndices` so it freezes identity for every OTHER
         segment in the chapter instead of re-deriving it from the current
         cast/history. `remix` (gain) never calls synthesiseChapter — it's a
         volume change, not a re-synthesis — so its own targeted segments are
         frozen too, same as every untouched line; only `rerecord`'s
         `targetIndices` (exactly what feeds `buildSynthReplacements` below)
         counts as resynthesized. */
      let resynthesizedIndices: number[] = [];
      /* #3362 pass-7 🟠H — the embedding rows synthesiseChapter's own embed
         pass (`qa.speaker.enabled`) produced for each re-recorded take,
         staged so the commit can replace the stale rows it drops for
         `resynthesizedIndices` instead of leaving the character with no
         centroid. Empty when the gate is off or an embed failed (that line
         is then just unembedded). */
      const reembeddedRows: EmbeddingRow[] = [];

      if (mode === 'remix') {
        replacements = [];
        for (const run of toRuns(targetIndices)) {
          const spanStart = secToByteOffset(segFile.segments[run.start].startSec, sampleRate, decodedPcm.length);
          const spanEnd = secToByteOffset(segFile.segments[run.end].endSec, sampleRate, decodedPcm.length);
          const slice = decodedPcm.subarray(spanStart, spanEnd);
          const gained = await applyGainToPcm(slice, sampleRate, gainDb);
          replacements.push({ startSegmentIndex: run.start, endSegmentIndex: run.end, pcm: gained });
        }
      } else {
        resynthesizedIndices = targetIndices;
        const modelKey = reqModelKey!;
        const engine = engineForModelKey(modelKey);
        const provider = selectTtsProvider(modelKey);
        finalizeModelKey = modelKey;
        defaultEngine = engine;

        /* Per-character engine routing (plan 108), mirrored from generation. */
        const providerCache = new Map<TtsEngine, { provider: TtsProvider; modelKey: TtsModelKey }>();
        providerCache.set(engine, { provider, modelKey });
        const resolveForEngine = (e: TtsEngine): { provider: TtsProvider; modelKey: TtsModelKey } => {
          const cached = providerCache.get(e);
          if (cached) return cached;
          const mk = canonicalModelKeyForEngine(e, modelKey);
          const built = { provider: selectTtsProvider(mk), modelKey: mk };
          providerCache.set(e, built);
          return built;
        };

        /* fs-2/fs-60 — non-English book: force Qwen (unless a character is
           already on an eligible engine, e.g. a manually-cast Coqui voice) +
           forbid the English Kokoro fallback so an undesigned voice fails
           loudly rather than reading the wrong language. */
        const bookLanguage = bookStateLanguage(state);
        const nonEnglishBook = isNonEnglish(bookLanguage);
        const eligibleEngines = resolveEligibleEngines(bookLanguage, ALL_TTS_ENGINES);
        const coquiEligible = eligibleEngines.includes('coqui');
        if (nonEnglishBook) {
          for (const c of cast.characters) {
            /* fs-38 Wave 3c — mirror generation: retarget a cloned character
               to whichever eligible clone-capable engine actually carries its
               cloned slot (preferring the current default `engine` when both
               qualify), instead of blindly forcing 'qwen' where it has no
               voice at all. */
            c.ttsEngine = nonEnglishEngineFor(c, eligibleEngines, engine);
          }
          /* fs-32c — mirror generation: a reused designed Qwen voice whose
             baked manifest language ≠ this book's is cleared so the
             forbidKokoroFallback gate blocks it (undesigned) rather than
             re-recording the line in the wrong language. */
          const clearedVoices = await clearMismatchedDesignedVoices(
            cast.characters,
            sidecarLanguageName(bookLanguage),
            bookLanguage,
          );
          if (clearedVoices.length > 0) {
            const names = clearedVoices.map((c) => c.name).join(', ');
            send({
              type: 'warning',
              code: 'voice_language_mismatch',
              message:
                `${clearedVoices.length} designed voice(s) were cleared because they were designed for a ` +
                `different language than this book — re-design ${names} before generating.`,
            });
          }
        }
        const requiredEngines = new Set(cast.characters.map((c) => resolveCharacterEngine(c, engine)));
        const qwenInUse = requiredEngines.has('qwen');
        const qwenState = getLastKnownQwenInstallState();
        const qwenUnavailable = qwenInUse && qwenState !== 'ready' && qwenState !== 'loaded';

        // M2 (#1972 follow-up) — already loaded + validated above, before the
        // abort/register/decode side effects.
        const sentences = rerecordSentences;

        // #2040 — castIdHistory is loaded once above (before the M2
        // divergence check), reused here so the synth loop's
        // synthesiseChapter calls resolve orphaned ids through the same
        // history map.
        replacements = await buildSynthReplacements({
          segments: segFile.segments,
          targetIndices,
          chapterSampleRate: sampleRate,
          synth: async (seg) => {
            const ids = new Set(seg.sentenceIds);
            const subset = sentences.filter((s) => ids.has(s.id));
            send({ type: 'progress', chapterId, characterId, progress: 0.5 });
            const maxSegmentRerecords = configValue<number>('qa.seg.maxRerecords');
            const asrOn = asrEnabled();
            const r = await synthesiseChapter({
              sentences: subset,
              cast: cast.characters,
              castIdHistory,
              provider,
              modelKey,
              engine,
              resolveForEngine,
              qwenUnavailable,
              forbidKokoroFallback: nonEnglishBook,
              coquiEligible,
              bookLanguage,
              signal: controller.signal,
              chapterTitleNarration: undefined,
              /* fs-38 Wave 3c, Task 23 — no explicit narratorCharacterId
                 here: `synthesiseChapter`'s own default now resolves the
                 book's REAL narrator row ('narrator' OR 'char-narrator',
                 whichever the cast actually has). */
              maxSegmentRerecords,
              ...(asrOn
                ? {
                    asr: {
                      maxRerecords: resolveAsrRerecords(),
                      sampleEvery: resolveAsrSampleEvery(),
                      language: nonEnglishBook ? bookLanguage : undefined,
                      nameAllowlist: buildCastNameAllowlist(cast.characters),
                    },
                  }
                : {}),
            });
            if (r.embeddings) reembeddedRows.push(...r.embeddings);
            const s = r.segments[0];
            return {
              pcm: r.pcm,
              sampleRate: r.sampleRate,
              qa: s?.qa,
              suspect: s?.suspect,
              asr: s?.asr,
              asrSuspect: s?.asrSuspect,
              qaRetries: s?.qaRetries,
              asrRetries: s?.asrRetries,
              // #1972 — the voice actually sent to the provider for this
              // re-record; threaded onto the spliced segment so the snapshot
              // (character-snapshots.ts) records it instead of re-deriving.
              voiceName: s?.voiceName,
              // M1 — the same, minus any emotion-variant suffix.
              baseVoiceName: s?.baseVoiceName,
              // #1888 — the voice this re-record REQUESTED, when the sidecar
              // substituted a fallback for THIS take. synthesiseChapter always
              // computes this per-segment; threading it through here is what
              // lets the diagnostic survive a re-record instead of going stale.
              voiceSubstitutedFrom: s?.voiceSubstitutedFrom,
              // #3362 — the take's own fallback stamps, so a re-record
              // replaces (or clears) the prior render's instead of keeping it.
              renderedFallbackEngine: s?.renderedFallbackEngine,
              renderedFallbackCharacterId: s?.renderedFallbackCharacterId,
              /* fs-51 follow-up — the signal-QA gate only actually evaluates a
                 verdict when `maxSegmentRerecords > 0` (synthesiseChapter's own
                 gate); ASR only runs when `asrOn`. Without these flags,
                 buildSynthReplacements can't tell "gate ran clean" apart from
                 "gate never ran," and would wipe a segment's genuine prior
                 suspect/qa verdict whenever the gate is configured off. */
              signalQaRan: maxSegmentRerecords > 0,
              asrRan: asrOn,
            };
          },
        });
      }

      if (controller.signal.aborted) {
        return fail(SPLICE_DISPLACED_ERROR);
      }

      const spliced = spliceChapterSegments({
        decodedPcm,
        sampleRate,
        segments: segFile.segments,
        replacements,
      });

      /* fs-32a — QA expects the POST-splice duration, not the prior whole-chapter
         length. A legitimate re-record changes the replaced region's length, so
         comparing the new chapter against the OLD total false-flagged "suspect".
         Compute the expected new duration analytically: prior total minus each
         replaced span's original length plus its new (replacement PCM) length.
         The QA duration band then reads the chapter against its own predicted
         length (ratio ≈ 1.0 for a normal re-record) while still catching a gross
         truncation / runaway inside the re-recorded region. */
      let expectedSec = segFile.durationSec;
      for (const r of replacements) {
        const originalSpanSec =
          segFile.segments[r.endSegmentIndex].endSec - segFile.segments[r.startSegmentIndex].startSec;
        const newSpanSec = pcmDurationSec(r.pcm.length, sampleRate);
        expectedSec += newSpanSec - originalSpanSec;
      }

      send({ type: 'chapter_assembling', chapterId, progress: 0.99 });

      const { staged } = await prepareChapterAudio({
        /* #4320 -- carry forward from the base read, never from a later live file. */
        baseSegments: segFile,
        bookId,
        bookDir,
        chapter: { id: chapter.id, slug: chapter.slug, title: chapter.title },
        pcm: spliced.pcm,
        sampleRate: spliced.sampleRate,
        durationSec: spliced.durationSec,
        segments: spliced.segments,
        cast: cast.characters,
        /* #3362 finding 3 — the same `castIdHistory` loaded above (this
           render's own resolver input), not a fresh re-read — see
           FinalizeChapterAudioInput.castIdHistory's doc comment. */
        castIdHistory,
        defaultEngine,
        modelKey: finalizeModelKey,
        audioFormat: bookStateAudioFormat(state as BookStateJson),
        expectedSec,
        /* #3362 pass-5 fix (🟠E) — see the declaration above: empty for
           `remix` (a gain change, never a re-synthesis), `targetIndices`
           for `rerecord`. `spliced.segments` preserves `segFile.segments`'s
           order/length 1:1 (spliceChapterSegments never drops or reorders a
           segment), so these indices still line up. */
        resynthesizedIndices,
        reembeddedRows,
        /* #2128 — carried forward verbatim, never refreshed. This path
           re-synthesises SOME sentences against the current resolver, correctly,
           but leaves every other segment byte-identical; refreshing the stamp
           would clear the whole chapter's row on the strength of a one-sentence
           repair. Fail-closed and deliberate — see plan 280's known limit 1. */
        castHistorySeq: segFile.castHistorySeq,
      }, controller.signal);

      const committed = await commitRenderedTake({
        bookId,
        bookDir,
        staged,
        opts: {
          base,
          startTakeId: null,
          signal: controller.signal,
          // Plan 286 — every splice is an A/B review candidate (OD13).
          review: { characterId, triggeredBy: spliceTriggeredBy(mode, reviewName) },
        },
        attempt,
        /* A splice has no watchdog: the same ceiling bounds its commit waits. */
        waitLimitMs: chapterNoProgressMs(),
      });
      /* `null` is a watchdog's answer, and a splice passes none. */
      if (!committed) return fail(SPLICE_DISPLACED_ERROR);
      takeLanded = true;

      send({
        type: 'splice_complete',
        chapterId,
        characterId,
        mode,
        durationSec: committed.durationSec,
        segmentCount: committed.segmentCount,
        hasPreviousAudio: committed.hasPreviousAudio,
        /* Plan 285/286 — present only when the commit was asked to record review state. */
        ...(committed.reviewOutcome === undefined ? {} : { reviewOutcome: committed.reviewOutcome }),
      });
      res.end();
    } catch (err) {
      console.error('[splice] failed', err);
      /* #4320 (D2) — a take that committed is never reported as a failed splice:
         its journal gets one replay, and the frame says it was saved. */
      if (await takeLandedDespiteFailure(bookId, bookDir, chapter.slug, attempt)) {
        takeLanded = true;
        await replayCommittedTake(bookId, bookDir, chapter.slug);
        return fail(takeDetailsPendingSentence(err), 'take_details_pending', owedRevisionIdField(chapterId, attempt));
      }
      /* These carry their own curated sentence. */
      if (err instanceof TakeNotCommittedError) return fail(err.message, err.code);
      if (err instanceof TakeJournalConflictError) return fail(TAKE_JOURNAL_CONFLICT_ERROR);
      if (controller.signal.aborted && (err as Error).name === 'AbortError') {
        return fail(SPLICE_DISPLACED_ERROR);
      }
      /* #4233 -- a node fs error / lock timeout embeds the absolute workspace path;
         curate it out of the SSE frame, keep the raw error in the log. */
      fail(requestFailureMessageFs(err, `Splice failed: ${(err as Error).message}`));
    } finally {
      releaseSlot();
      /* #4320 (E5, E7) — score the new take: from the exit path, after deregistering and
         outside any book-op span (the scoring job's registration takes book-op). A
         partial pass never reconciles the Qwen tiers. */
      if (takeLanded) {
        await triggerScoring({
          source: 'partial',
          bookId,
          bookDir,
          chapters: state.chapters,
          justFinalizedSlugs: [chapter.slug],
          runModelKey: isTtsModelKey(finalizeModelKey) ? finalizeModelKey : undefined,
        });
      }
    }
      }, { refuseIfLive: mode === 'rerecord' ? 'analysis' : undefined });
    } catch (e) {
      console.error('[splice] job registration failed', e);
      return fail(isLockAcquisitionTimeout(e) ? LOCK_CONTENTION_REQUEST_ERROR : 'Could not start the splice.');
    }
    if (registered === BOOK_GONE) return fail('Book not found.');
    /* #3436 -- a re-record (the only mode that rebuilds the analysis cache) is refused while an
       analysis is registered; a remix never rebuilds it and is allowed. The registration check is atomic with the
       token add, and no header has been flushed yet (the job's first statement flushes), so this is
       a plain JSON 409. `Content-Type` was pre-set to SSE for the pre-registration `fail` frames. */
    if ('busy' in registered) {
      res.removeHeader('Content-Type');
      return res
        .status(409)
        .json({ error: busySentence(registered.busy, 'render'), code: 'book_busy' });
    }
    try {
      await registered.done;
    } finally {
      releaseSlot();
    }
  },
);
