/* Audio-QA repair — scan an ALREADY-rendered chapter for bad sentences and
   re-record just those, in place.

   The pre-assembly gate (segment-qa.ts in synthesise-chapter.ts) protects new
   generations, but chapters rendered before it landed (or before their bad
   sentences were caught) are already on disk. This route runs the SAME
   per-sentence QA — dead/near-silence, a long internal silence run, duration
   drift — over each segment's decoded PCM, then:

     - dry-run  → returns the scan (which sentences would be re-recorded), no
                  GPU, no new take. Lets the user see what a chapter would
                  repair before spending synth time.
     - repair   → re-synthesises the flagged sentences (best-of-N, re-QA'd),
                  splices them back with `spliceChapterSegments`, stages the new
                  take with `prepareChapterAudio` (same encode + loudnorm as
                  generation and fs-26 splice; no lock) and commits it against
                  the base take's id (`commitTake`, #4320), which preserves the
                  previous take and applies the staged embeddings and verdict
                  patches.

   Both read the base take in one book-op span right after job registration
   (journal replay, lazy id mint, segments, audio and take id).

   Reuses the fs-26 splice machinery end to end — this is effectively the
   `rerecord` splice with its target sentences chosen by QA instead of by hand. */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { bookStateAudioFormat, requireBookStateLanguage, bookStateLanguageOrNull, type BookStateJson } from '../workspace/scan.js';
import { BOOK_GONE, peekBook } from '../workspace/book-op-lock.js';
import { runBookJob } from '../workspace/book-jobs.js';
import {
  LOCK_CONTENTION_REQUEST_ERROR,
  isLockAcquisitionTimeout,
  requestFailureMessageFs,
} from '../workspace/file-lock.js';
import { castJsonPath, audioDir, manuscriptEditsJsonPath } from '../workspace/paths.js';
import { readJson } from '../workspace/state-io.js';
import {
  TAKE_JOURNAL_CONFLICT_ERROR,
  TakeJournalConflictError,
  livePartPath,
  type VerdictPatch,
} from '../workspace/chapter-take.js';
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
import { hydrateCastReusedVoices } from '../tts/hydrate-reused-voice-workspace.js';
import { markLinkedCloneSlots } from '../tts/mark-linked-clone-slots.js';
import {
  synthesiseChapter,
  type CastCharacter,
  type ChapterSegment,
} from '../tts/synthesise-chapter.js';
import { currentCastModelKey, currentCastVoiceName } from '../audio/render-integrity/current-voice.js';
import { DECODE_CAP_REASON, evaluateSegmentPcm, type SegmentQaVerdict } from '../tts/segment-qa.js';
import {
  verifySegmentTranscript,
  asrEnabled,
  buildCastNameAllowlist,
  type AsrClassification,
} from '../tts/segment-asr-qa.js';
import { resolveCharacterEngine } from '../tts/per-character-engine.js';
import { hasClonedProvenance, nonEnglishEngineFor } from '../tts/clone-engines.js';
import { isNonEnglish, sidecarLanguageName, resolveEligibleEngines } from '../tts/language.js';
import { clearMismatchedDesignedVoices } from '../tts/verify-designed-voice-language.js';
import { ALL_TTS_ENGINES } from '../tts/model-keys.js';
import { readSameVoiceNames } from '../workspace/variant-base-rev.js';
import { getLastKnownQwenInstallState } from '../workspace/user-settings.js';
import { loadAnalysisCache } from '../store/analysis-cache.js';
import { refreshCacheFromEdits } from '../store/analysis-cache-rebuild.js';
import { loadCastIdHistory } from '../store/cast-id-history.js';
import { buildCastResolver } from '../store/cast-resolve.js';
import { assertDecodedBaseMatchesSegments, spliceChapterSegments, secToByteOffset, type SegmentReplacement } from '../audio/splice-chapter.js';
import {
  buildSynthReplacements,
  isRerecordableSegment,
  findDivergentSentences,
} from '../audio/build-synth-replacement.js';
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
import { abortInFlightChapterJob, triggerScoring } from './generation.js';
import { busySentence } from './book-state.js';
import { registerSplice } from './chapter-job-coordination.js';
import { configValue } from '../config/resolver.js';
import { readVerdicts } from '../audio/render-integrity/verdicts-io.js';
import { readCentroids, auditionCentroidUsableForCurrent, type CharacterCentroid } from '../audio/render-integrity/centroids-io.js';
import { cosineToCentroid, scoreSegment } from '../audio/render-integrity/score.js';
import { embedSegment } from '../tts/embed-client.js';
import type { EmbeddingRow } from '../audio/render-integrity/embeddings-io.js';

export const chapterQaRepairRouter = Router();

const REPAIR_DISPLACED_ERROR = 'Repair was displaced by another job for this chapter.';

interface QaRepairRequestBody {
  dryRun?: unknown;
  modelKey?: unknown;
  maxRerecords?: unknown;
}

/** `ok` beats `suspect`; among two suspects, fewer reasons is less-bad. */
function isBetter(a: SegmentQaVerdict, b: SegmentQaVerdict): boolean {
  if (a.status !== b.status) return a.status === 'ok';
  return a.reasons.length < b.reasons.length;
}

function resolveMaxRerecords(raw: unknown): number {
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 1) return Math.floor(n);
  const env = Number(process.env.SEG_QA_MAX_RERECORDS);
  return Number.isFinite(env) && env >= 1 ? Math.floor(env) : 2;
}

chapterQaRepairRouter.post(
  '/:bookId/chapters/:chapterId/audio-qa-repair',
  async (req: Request, res: Response) => {
    const { bookId } = req.params;
    const chapterId = Number(req.params.chapterId);
    const body = (req.body ?? {}) as QaRepairRequestBody;
    const dryRun = body.dryRun !== false; // default to the safe read-only scan

    /* Task 6 pre-flight — resolve the book and its language BEFORE the SSE
       stream opens, so an unset language answers a real HTTP `409
       { error: 'language_unset' }` instead of a streamed 200. The book lookup
       is hoisted above the header setup (the not-found branch below reuses it).
       #3711 — this resolve is `peekBook`: advisory only (no lock, nothing it
       returns feeds a write); the registered job below re-resolves from its lease. */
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

    if (!Number.isInteger(chapterId)) return fail('chapterId must be an integer.');

    if (!located) return fail(`No book found for id "${bookId}".`);

    /* #3711 — the repair is a registered job (it re-records and rewrites the
       chapter audio): a folder move/delete is refused while it runs. #3436: a repair that writes
       registers as `render` (an analysis start is refused meanwhile); a dry-run scan registers as
       `audio-fix`, which an analysis start ignores. The book and its
       CURRENT folder come from the lease, resolved under book-op. Headers are already
       flushed, so a registration failure is the route's own `chapter_failed` frame. */
    /* Aborted when a newer splice or a render reaches this chapter. A writing
       repair takes the slot inside the job, before the base read, and releases it
       on every exit; a dry run writes nothing and displaces nobody. */
    const controller = new AbortController();
    let releaseSlot: () => void = () => {};
    let registered;
    try {
      registered = await runBookJob(bookId, dryRun ? 'audio-fix' : 'render', async (lease) => {
    res.flushHeaders();
    const { bookDir, state } = lease;

    const chapter = state.chapters.find((c) => c.id === chapterId);
    if (!chapter) return fail(`No chapter ${chapterId} in book "${bookId}".`);

    /* #4320 (H7) — register first: a render reaching the chapter from here on
       displaces this repair instead of running unseen under its scan. */
    if (!dryRun) releaseSlot = registerSplice(bookId, chapterId, controller);

    /* #4320 — the base take: replayed, given an id and read in one book-op span
       right after registration. The commit refuses to land on any other take. */
    const baseRead = await openBaseReadSpan({
      bookId,
      bookDir,
      slug: chapter.slug,
      noAudioError: 'Chapter has no rendered audio to repair — generate it first.',
    });
    if (!baseRead.ready) return fail(baseRead.errorReason, baseRead.code);
    const { base, segFile } = baseRead;

    const attempt: CommitAttempt = { committed: 'no' };
    /* Set once the new take is known to be live, whatever fails after that. */
    let takeLanded = false;
    let repairRunKey: TtsModelKey | undefined;
    try {
      const sampleRate = segFile.sampleRate;
      const decodedPcm = await decodeAudioToPcm(baseRead.audio, sampleRate);
      assertDecodedBaseMatchesSegments(decodedPcm.length, sampleRate, segFile.segments, segFile.durationSec);

      /* Sentence text per id (best-effort) — drives the duration-drift check.
         Absent cache only weakens that one signal; the silence/RMS checks still
         flag dead segments. */
      const idToText = new Map<number, string>();
      try {
        const analysis = await loadAnalysisCache(state.manuscriptId);
        for (const s of analysis.chapters?.[chapterId] ?? []) idToText.set(s.id, s.text);
      } catch {
        /* no cache — duration check degrades gracefully */
      }
      const segText = (seg: ChapterSegment): string =>
        seg.sentenceIds.map((id) => idToText.get(id) ?? '').join(' ').trim();

      /* ASR content-QA setup (srv-31) — OFF unless SEG_ASR_ENABLED. The scan
         adds a transcript word-error-rate check on top of the signal scan so a
         "fluent but wrong words" segment (which the signal checks can't see) is
         also flagged for re-record. Cast names form the proper-noun allowlist;
         a non-English book passes its language hint. */
      const asrOn = asrEnabled();
      const repairLanguage = requireBookStateLanguage(state);
      const asrLanguage = isNonEnglish(repairLanguage) ? repairLanguage : undefined;
      let asrAllowlist: string[] = [];
      if (asrOn) {
        const castNames = await readJson<{ characters?: { name?: string; aliases?: string[] }[] }>(
          castJsonPath(bookDir),
        ).catch(() => null);
        asrAllowlist = buildCastNameAllowlist(castNames?.characters ?? []);
      }
      const verifyAsr = (pcm: Buffer, text: string): Promise<AsrClassification> =>
        verifySegmentTranscript(pcm, sampleRate, text, {
          language: asrLanguage,
          nameAllowlist: asrAllowlist,
          signal: controller.signal,
        });

      /* Scan every sentence-backed segment (skip the title beat). */
      const flagged: Array<{
        segmentIndex: number;
        characterId: string;
        sentenceIds: number[];
        reasons: string[];
        acoustic?: boolean;
        /** True only when this candidate originated EXCLUSIVELY from the acoustic
         *  verdict file (no pre-existing signal/ASR entry). When a verdict-file row
         *  is unioned into an existing signal/ASR candidate (existing.acoustic = true),
         *  acousticOnly is NOT set — the candidate remains signal-backed and must not
         *  be dropped by the centroid pre-filter. */
        acousticOnly?: boolean;
        /** #3362 pass-4 fix (🟠D / owner design b) — the render-integrity
         *  VERDICT ROW's own `characterId` (the key `scoreBook` wrote this
         *  row under), set whenever this candidate is backed by a verdict
         *  row (`acoustic === true`, both acoustic-only and unioned signal/
         *  acoustic candidates). Every centroid lookup for an acoustic
         *  candidate keys off THIS field, never a re-derived resolution of
         *  `seg.characterId` — consistent with the pre-filter below, which
         *  already looks centroids up by the verdict row's own key. */
        verdictCharacterId?: string;
      }> = [];
      for (let i = 0; i < segFile.segments.length; i += 1) {
        const seg = segFile.segments[i];
        if (!isRerecordableSegment(seg)) continue;
        const start = secToByteOffset(seg.startSec, sampleRate, decodedPcm.length);
        const end = secToByteOffset(seg.endSec, sampleRate, decodedPcm.length);
        const pcmSeg = decodedPcm.subarray(start, end);
        const text = segText(seg);
        const verdict = evaluateSegmentPcm(pcmSeg, sampleRate, text);
        /* #5578 — a decode-cap hit is the engine's signal and cannot be seen in the
           PCM; generation saved it as a reason on the segment's `qa`. Carry it. */
        const savedCapHit = seg.qa?.reasons?.includes(DECODE_CAP_REASON) === true;
        if (savedCapHit && !verdict.reasons.includes(DECODE_CAP_REASON)) {
          verdict.reasons.push(DECODE_CAP_REASON);
        }
        if (verdict.status === 'suspect' || savedCapHit) {
          flagged.push({
            segmentIndex: i,
            characterId: seg.characterId,
            sentenceIds: seg.sentenceIds.slice(),
            reasons: verdict.reasons,
          });
          continue; // already flagged by the cheap signal scan — skip ASR
        }
        /* Signal-clean → check content (the fluent-but-wrong case). */
        if (asrOn && text) {
          const a = await verifyAsr(pcmSeg, text);
          if (a.verdict === 'drift') {
            flagged.push({
              segmentIndex: i,
              characterId: seg.characterId,
              sentenceIds: seg.sentenceIds.slice(),
              reasons: a.reasons,
            });
          }
        }
      }

      /* Edit 1 (srv-36): merge acoustic candidates from the sibling render-integrity
         verdict file. Gate on qa.speaker.autoRepair — detection surfacing comes from
         Task 11 (deriveBookOutline), not this route; this gate only covers the FIX path.
         Dedupes by segmentIndex: if the signal/ASR scan already flagged a segment,
         UNION (set acoustic: true on the existing entry) rather than adding a duplicate. */
      if (configValue('qa.speaker.autoRepair')) {
        const verdictPath = livePartPath(audioDir(bookDir), chapter.slug, 'verdicts');
        const verdictRows = await readVerdicts(verdictPath).catch(() => null);
        if (verdictRows) {
          for (const row of verdictRows) {
            if (row.verdict !== 'voice-mismatch' || !row.fixable) continue;
            // segmentIndex may live on the verdict row (added by aggregate/repair); fall
            // back to matching by sentenceIds against the segments file.
            const segIdx =
              (row as { segmentIndex?: number }).segmentIndex ??
              segFile.segments.findIndex(
                (s) => s.sentenceIds.length > 0 && row.sentenceIds.every((id) => s.sentenceIds.includes(id)),
              );
            if (segIdx < 0) continue;
            const existing = flagged.find((f) => f.segmentIndex === segIdx);
            if (existing) {
              // Union: the signal/ASR scan already covers this segment; mark it acoustic too.
              // acousticOnly is NOT set — the candidate is still signal-backed.
              existing.acoustic = true;
              // #3362 pass-4 fix — stamp the verdict row's OWN key even on a
              // union candidate, so every downstream centroid lookup for
              // this segment keys off it too (design b), not just the
              // acoustic-only branch below.
              existing.verdictCharacterId = row.characterId;
            } else {
              flagged.push({
                segmentIndex: segIdx,
                characterId: row.characterId,
                sentenceIds: row.sentenceIds.slice(),
                verdictCharacterId: row.characterId,
                reasons: [`voice-mismatch cosine ${row.cosine.toFixed(3)} < E (fixable)`],
                acoustic: true,
                acousticOnly: true,
              });
            }
          }
        }
      }

      send({ type: 'qa_scan', chapterId, flaggedCount: flagged.length, flagged });

      if (dryRun || flagged.length === 0) {
        send({ type: 'qa_repair_complete', chapterId, dryRun, flagged, repaired: [] });
        return res.end();
      }

      /* --- Repair path (GPU): re-record the flagged sentences. --- */
      const modelKey: TtsModelKey | null = isTtsModelKey(body.modelKey)
        ? body.modelKey
        : isTtsModelKey(segFile.modelKey)
          ? (segFile.modelKey as TtsModelKey)
          : null;
      if (!modelKey) return fail('modelKey must be a supported voice-engine model id to repair.');
      repairRunKey = modelKey;
      const maxRerecords = resolveMaxRerecords(body.maxRerecords);

      const cast = await readJson<{ characters: CastCharacter[] }>(castJsonPath(bookDir));
      if (!cast?.characters?.length) return fail('Cast not confirmed yet — open the cast view first.');
      cast.characters = await hydrateCastReusedVoices(cast.characters);
      await markLinkedCloneSlots(cast.characters); // #5766

      /* #2040 — resolve a characterId through the book's retired-id history
         before treating it as orphaned, and honour a "not the same
         character" rejection (#2040 Task 17). Loaded once for this repair
         pass — reused below both by `findDivergentSentences` and by the
         resolver lookup that replaces the acoustic pre-filter's raw cast
         `.find` — and by every `synthesiseChapter` call inside the synth
         loop further down. Never throws (see loadCastIdHistory's own doc
         comment). Passed through WHOLE (fix round 1), not just
         `.supersededBy`. */
      const castIdHistory = await loadCastIdHistory(bookDir);
      const castResolver = buildCastResolver(cast.characters, castIdHistory);

      /* Displace any in-flight regen of this chapter, only now that the repair
         has work to do. One that a newer render has already reached ends here and
         leaves it running. */
      if (controller.signal.aborted) return fail(REPAIR_DISPLACED_ERROR);
      abortInFlightChapterJob(bookId, chapterId);

      send({ type: 'splice_start', chapterId, mode: 'qa-repair' });

      const engine = engineForModelKey(modelKey);
      const provider = selectTtsProvider(modelKey);

      /* Per-character engine routing (plan 108), mirrored from the splice route. */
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

      const bookLanguage = requireBookStateLanguage(state);
      const nonEnglishBook = isNonEnglish(bookLanguage);
      const eligibleEngines = resolveEligibleEngines(bookLanguage, ALL_TTS_ENGINES);
      const coquiEligible = eligibleEngines.includes('coqui');
      if (nonEnglishBook) {
        for (const c of cast.characters) {
          /* fs-38 Wave 3c — mirror generation/splice: retarget a cloned
             character to whichever eligible clone-capable engine actually
             carries its cloned slot (preferring the current default `engine`
             when both qualify), instead of blindly forcing 'qwen' where it
             has no voice at all. */
          c.ttsEngine = nonEnglishEngineFor(c, eligibleEngines, engine);
        }
        /* [#1889] — closes the splice/repair asymmetry this comment used to
           merely record. generation.ts and chapter-splice.ts both re-check a
           reused designed Qwen voice's BAKED manifest language against the
           book's here; QA-repair did not, so a line whose voice was
           mis-detected once got faithfully re-synthesised in the wrong
           language on every repair pass — the one path that exists
           specifically to FIX bad audio was the one path that could not see
           this class of badness.

           Same call shape as chapter-splice.ts (whole cast, gated on
           `nonEnglishBook`), deliberately not narrowed to the flagged
           characters: `clearMismatchedDesignedVoices` mutates the in-memory
           cast that `synthesiseChapter` then routes EVERY re-record through,
           and a repair round can re-render a group whose characterId isn't
           in `flagged` (the acoustic UNION candidates below). A per-character
           scope would leave those on the mismatched voice. Cost is one
           manifest read per designed qwen character, plus one library-entry read
           per qwen slot with a `libraryUuid` (`markLinkedCloneSlots`), per repair
           request — accepted, and identical to what the other two routes already pay.

           The SSE `warning` frame is emitted here too, byte-identical in
           shape and copy to generation.ts's and chapter-splice.ts's — the
           clearing is a silent cast mutation otherwise, and the user whose
           line just got re-recorded would never learn their voice was
           re-detected and dropped. `clearMismatchedDesignedVoices` also
           console.warns per cleared voice, but a server log is not a user
           notification. `warning` is now in this stream's openapi enum
           (`qa_scan | splice_start | progress | chapter_assembling |
           warning | qa_repair_complete | chapter_failed`) alongside the
           `code`/`message` fields it carries. */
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

      /* Sentences from the same source generation uses; rebuild from edits first
         so a re-record matches the last rendered text. */
      const editsPath = manuscriptEditsJsonPath(bookDir);
      const editsSnapshot = await readJson<{ sentences?: unknown[] }>(editsPath).catch(() => null);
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

      const stillSuspect: number[] = [];
      const repaired: number[] = [];

      /* Edit 3 (srv-36): load per-character centroids once for the acoustic
         accept-check inside the synth callback. Null when no centroid file exists
         yet (scoredBook hasn't run) — the acoustic gate then applies no cosine
         constraint (safe: a centroid-less character can't have a fixable verdict). */
      const readCentroidsMap: Record<string, CharacterCentroid> | null = await readCentroids(bookDir).catch(() => null);
      /* #3449 — this route is a SECOND consumer of the persisted `audition`
         centroids alongside aggregate.ts's gate. An 'audition' row is usable to
         score a re-render ONLY when it recorded the voice identity the character
         NOW resolves to. Derive that CURRENT voice from the cast the SAME way
         `synthesiseChapter` routes a character (the centroid key, a render-time
         id, is resolved through `castResolver` — #2040 — never a raw cast-id
         lookup) —
         currentCastVoiceName(c, engine) (render-integrity/current-voice.ts, the same
         helper scoreBook uses) — NOT from the previous render's snapshot. The
         snapshot's `resolvedVoiceName` is deliberately the voice ACTUALLY SENT on
         the last render (#1972 — not re-derived from the cast), so after a voice
         reassignment with no re-render in between it still names the OLD voice and
         would wrongly keep a centroid that no longer matches the voice this repair
         is about to re-render under (#3449). A character retired/renamed between
         scoring and this repair resolves through cast-id history to its live row
         and is judged on that row's current voice; only an id with NO live row at
         all has no current voice → auditionCentroidUsableForCurrent returns false
         (conservative drop). The model key is derived from the current cast plus
         the run key, the same way the voice is — currentCastModelKey(c, engine,
         modelKey), never the snapshot — so a Qwen tier change (per-character
         elevation or a repair at another tier) drops the old tier's audition
         centroid (#3518). An in-book row is pooled from anchors in EVERY chapter, so
         it carries the tier scoreBook stamped on it (`inBookModelKey`: the one
         key all its anchors share, or "mixed"); it is kept only when that
         equals the current key, and a mixed, absent (a row from before the
         stamp) or unknown-tier row is dropped — never inferred from this
         chapter's snapshot. After this filter a
         filtered-out character behaves exactly like "no
         centroid" at every downstream `centroids?.[charId]` site. An in-book row is
         kept only when it recorded no `inBookVoiceName` (legacy) or that name
         equals the current cast voice; one built from an older voice is dropped
         (#3524, settles #3517's in-book half). */
      let centroids: Record<string, CharacterCentroid> | null = null;
      if (readCentroidsMap) {
        const usable: Array<[string, CharacterCentroid]> = [];
        for (const [charId, row] of Object.entries(readCentroidsMap)) {
          const current = castResolver.resolve(charId)?.character;
          const currentVoiceName = current ? currentCastVoiceName(current, engine, bookLanguage) : undefined;
          const currentModelKey = current ? currentCastModelKey(current, engine, modelKey, bookLanguage) : undefined;
          // #6707 — only a Qwen voice has a copy record.
          const sameNames =
            currentVoiceName && currentModelKey && engineForModelKey(currentModelKey) === 'qwen'
              ? await readSameVoiceNames(currentVoiceName)
              : [];
          const wire = current ? { cloned: hasClonedProvenance(current, engine), language: bookLanguage } : undefined;
          if (auditionCentroidUsableForCurrent(row, currentVoiceName, currentModelKey, wire, sameNames)) {
            usable.push([charId, row]);
          }
        }
        centroids = Object.fromEntries(usable);
      }
      /* #3362 pass-4 fix (🟠D / owner design b) — centroids/verdict rows are
         keyed by whatever id `scoreBook` resolved a chapter's rows under at
         SCORING time (see aggregate.ts's `resolveRowCharId` doc comment),
         which can differ from `seg.characterId` (the raw segment id) by
         spelling, or by a retirement/reject/bridge recorded between scoring
         and this repair pass. Re-deriving that resolution here via a
         resolver rebuilt from the CURRENT cast + cast-id-history (as this
         route used to) can disagree with what `scoreBook` actually wrote the
         row under the moment history changes in between (pass-4 Q2/Q3) —
         the acoustic gate then silently misses the centroid/verdict row
         entirely. Every centroid lookup below instead keys off the
         CANDIDATE's own `verdictCharacterId` — the verdict row's `characterId`
         as `scoreBook` wrote it, threaded onto `flagged` above — consistent
         with the pre-filter just above, which already does this. */

      /* Edit 6 (srv-36): capture accepted re-render embeddings by segment index.
         Populated inside the synth callback; staged with the new take. */
      const newEmbeddingsByIndex = new Map<number, Float32Array>();

      /* Edit 2 pre-filter (srv-36): for acoustic-ONLY candidates (no signal/ASR
         backing), skip ones whose engine is unavailable or whose character has no
         usable centroid. Mark them inconclusive up front so they don't reach the
         re-render path.
         UNION candidates (acoustic flag set on an existing signal/ASR entry,
         acousticOnly === undefined/false) are NEVER filtered here — they must
         still be re-rendered on signal grounds even when there is no centroid.
         The conditional accept gate (Edit 5) already correctly skips the cosine
         check when no centroid is present, so union candidates are safe. */
      const targetIndices: number[] = [];
      for (const f of flagged) {
        if (f.acousticOnly) {
          const charCentroid = centroids?.[f.characterId];
          if (!charCentroid || charCentroid.referenceKind === 'too-short') {
            // No usable centroid — acoustic-only candidate cannot be scored; skip.
            stillSuspect.push(f.segmentIndex);
            continue;
          }
          const seg = segFile.segments[f.segmentIndex];
          /* #2040 — resolve through the cast + retired-id history instead of
             an exact-id `.find`, so a segment stamped with a since-renamed
             characterId still finds its cast row (and its real per-character
             `ttsEngine` override) instead of silently falling through to the
             `{}` default. `{}` has no `ttsEngine` of its own, so
             `resolveCharacterEngine` falls back to the route's default
             `engine` regardless of what the actual (unresolved) character's
             override says — masking a real per-character engine mismatch in
             either direction (reading an actually-qwen character as the
             route's non-qwen default, or vice versa) rather than reliably
             reading as non-qwen. `?? {}` stays for a TRUE miss (the id
             doesn't resolve at all). */
          const charEngine = seg
            ? resolveCharacterEngine(castResolver.resolve(seg.characterId)?.character ?? {}, engine)
            : engine;
          const engineUnavailable = charEngine === 'qwen' ? qwenUnavailable : false;
          if (engineUnavailable) {
            stillSuspect.push(f.segmentIndex);
            continue;
          }
        }
        targetIndices.push(f.segmentIndex);
      }

      /* C2 (#1972 follow-up) — this route has the SAME two-source-mix defect
         chapter-splice.ts had: `targetIndices` above selects segments by
         their segFile.segments[i].characterId (the chapter's LAST RENDER),
         while the synth callback below resolves each one's sentences (and
         therefore its VOICE) from `sentences`, the CURRENT analysis cache.
         When the two disagree, re-recording a flagged segment renders a
         DIFFERENT character's line in the flagged character's voice — the
         exact #1972 defect, reached here via the repair path instead of a
         manual re-record.

         Unlike chapter-splice.ts (one character, one explicit user action —
         refusing the WHOLE thing is the right call), this route repairs many
         segments across possibly many characters in a single automated pass.
         Refusing the entire repair over one diverged segment would block
         fixing every genuinely bad segment alongside it, for no benefit to
         the user. So: drop just the diverged indices into `stillSuspect`
         (the route's existing "flagged but not fixed" bucket) and repair
         everything else. The diverged segment's PRIOR audio is left
         untouched — never re-recorded under a voice this pass can't
         verify — and it surfaces to the user the same way any other
         still-suspect segment does. */
      const divergent = findDivergentSentences(
        segFile.segments,
        targetIndices,
        sentences,
        cast.characters,
        castIdHistory,
      );
      const divergentSegmentIndices = new Set(divergent.map((d) => d.segmentIndex));
      const safeTargetIndices = targetIndices.filter((i) => !divergentSegmentIndices.has(i));
      for (const i of divergentSegmentIndices) {
        if (!stillSuspect.includes(i)) stillSuspect.push(i);
      }

      // #2040 — castIdHistory is loaded once above (right after cast), reused
      // here so every synthesiseChapter call inside the synth loop below
      // resolves orphaned ids through the same history map.

      /* #3362 pass-7 🟠H — embedding rows for each re-synthesised take that
         ends up SPLICED (accepted or not), taken from synthesiseChapter's
         own embed pass (`qa.speaker.enabled`), staged so the commit can
         replace the stale rows it drops for `resynthesizedIndices`. Empty
         when the gate is off or an embed failed (that line is unembedded). */
      const reembeddedRows: EmbeddingRow[] = [];
      const replacements: SegmentReplacement[] = await buildSynthReplacements({
        segments: segFile.segments,
        targetIndices: safeTargetIndices,
        chapterSampleRate: sampleRate,
        synth: async (seg) => {
          const segIndex = segFile.segments.indexOf(seg);
          const candidate = flagged.find((f) => f.segmentIndex === segIndex);

          const ids = new Set(seg.sentenceIds);
          const subset = sentences.filter((s) => ids.has(s.id));
          const text = segText(seg);
          let best: {
            pcm: Buffer;
            sampleRate: number;
            voiceName?: string;
            baseVoiceName?: string;
            voiceSubstitutedFrom?: string;
            renderedFallbackEngine?: ChapterSegment['renderedFallbackEngine'];
            renderedFallbackCharacterId?: string;
            embeddings?: EmbeddingRow[];
          } | null = null;
          let bestVerdict: SegmentQaVerdict | null = null;
          let bestAsr: AsrClassification | null = null;
          /* Edit 3b (srv-36): extend running best-state with bestCosine. */
          let bestCosine: number | null = null;
          /* fs-51 — count this segment's own re-record attempts so the
             accepted (or still-suspect) take's retry count can be returned
             alongside its verdict, instead of always reporting undefined. */
          let retryCount = 0;
          /* fs-51 follow-up — unlike `retryCount` above (total attempts in this
             route's SINGLE combined signal-QA/ASR loop), `asrRetryCount` counts
             only the attempts the ASR check itself flagged (`a.verdict ===
             'drift'`) — mirroring synthesise-chapter.ts's independent
             `asrRetryCountByIndex`, which increments only on ASR-driven
             re-records from its own separate ASR loop. A segment that needs 3
             attempts purely on signal-QA (ASR verdict `ok`/absent throughout)
             must report `asrRetries: undefined`, not 3. */
          let asrRetryCount = 0;

          /* Edit 5 (srv-36): extend isAcceptable with the conditional acoustic term.
             The acoustic gate ONLY applies when candidate.acoustic === true AND a
             centroid exists for the character. For signal/ASR-only candidates the
             predicate is UNCHANGED — a pure signal repair must not be rejected
             because its cosine is low, and a character without a centroid must not
             be gated at all. */
          const isAcceptable = (
            v: SegmentQaVerdict | null,
            a: AsrClassification | null,
            cos: number | null,
            cand: typeof candidate,
          ): boolean => {
            const signalAndAsrOk =
              v != null && v.status === 'ok' && (!asrOn || a == null || a.verdict !== 'drift');
            if (!signalAndAsrOk) return false;
            // Apply acoustic term only when the candidate originated from the verdict file
            // AND a centroid is available for this character.
            const centroidCharId = cand?.verdictCharacterId;
            if (cand?.acoustic && cos !== null && centroidCharId && centroids?.[centroidCharId]) {
              const charCentroid = centroids[centroidCharId];
              return cos >= charCentroid.cleanMean;
            }
            return true;
          };

          for (let attempt = 1; attempt <= maxRerecords; attempt++) {
            if (controller.signal.aborted) break;
            retryCount += 1;
            send({ type: 'progress', chapterId, segmentIndex: segIndex, attempt, progress: 0.5 });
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
            });
            /* #5578 — the engine's own decode-cap signal, from the same flag
               generation's segment QA reads (synthesise-chapter.ts GroupResult). */
            const v = evaluateSegmentPcm(r.pcm, r.sampleRate, text, undefined, {
              decodeCapHit: r.segments?.[0]?.decodeCapHit,
            });
            const a = asrOn && text ? await verifyAsr(r.pcm, text) : null;
            if (a?.verdict === 'drift') asrRetryCount += 1;
            /* Edit 4 (srv-36): embed the pre-resample/pre-loudnorm PCM for the
               acoustic accept-check. Only embed when the candidate is acoustic AND a
               centroid exists for this character — avoid the sidecar round-trip for
               pure signal/ASR repairs. */
            let cos: number | null = null;
            if (candidate?.acoustic && candidate.verdictCharacterId && centroids?.[candidate.verdictCharacterId]) {
              const vec = Array.from(await embedSegment(r.pcm, r.sampleRate));
              cos = cosineToCentroid(vec, centroids[candidate.verdictCharacterId].centroid);
            }
            const better =
              !best ||
              bestVerdict == null ||
              (isAcceptable(v, a, cos, candidate) && !isAcceptable(bestVerdict, bestAsr, bestCosine, candidate)) ||
              (isAcceptable(v, a, cos, candidate) === isAcceptable(bestVerdict, bestAsr, bestCosine, candidate) &&
                isBetter(v, bestVerdict));
            if (better) {
              const bestSeg = r.segments?.[0];
              best = {
                pcm: r.pcm,
                sampleRate: r.sampleRate,
                voiceName: bestSeg?.voiceName,
                baseVoiceName: bestSeg?.baseVoiceName,
                voiceSubstitutedFrom: bestSeg?.voiceSubstitutedFrom,
                renderedFallbackEngine: bestSeg?.renderedFallbackEngine,
                renderedFallbackCharacterId: bestSeg?.renderedFallbackCharacterId,
                embeddings: r.embeddings,
              };
              bestVerdict = v;
              bestAsr = a;
              bestCosine = cos;
            }
            if (isAcceptable(bestVerdict, bestAsr, bestCosine, candidate)) break;
          }
          if (!best) throw new Error('Re-record produced no audio.');
          if (best.embeddings) reembeddedRows.push(...best.embeddings);
          const accepted = isAcceptable(bestVerdict, bestAsr, bestCosine, candidate);
          /* Same signal/ASR-only predicate isAcceptable gates on before it ever
             applies the conditional acoustic term (see isAcceptable above) —
             true whenever the take's OWN signal-QA + ASR verdicts are clean,
             independent of whether the acoustic/voice-drift cosine check also
             passed. Used below to tell "genuinely bad take" apart from
             "acoustically drifted but otherwise clean take" so the two don't
             share one generic `suspect` flag. */
          const signalAndAsrOk =
            bestVerdict != null && bestVerdict.status === 'ok' && (!asrOn || bestAsr == null || bestAsr.verdict !== 'drift');
          if (!accepted) {
            stillSuspect.push(segIndex);
          } else {
            repaired.push(segIndex);
            /* Edit 6a (srv-36): capture the accepted take's embedding for Edit 6b. */
            if (bestCosine !== null && candidate?.acoustic && candidate.verdictCharacterId && centroids?.[candidate.verdictCharacterId]) {
              // We already have the last-computed embedding via embedSegment — but to avoid
              // storing a reference to the Float32Array from the last loop iteration (which
              // may be the best or the last non-best), recompute from `best.pcm`.
              try {
                const vec = await embedSegment(best.pcm, best.sampleRate);
                newEmbeddingsByIndex.set(segIndex, vec);
              } catch {
                /* non-fatal — the repair succeeded; the sibling update is best-effort */
              }
            }
          }
          /* fs-51 — return the accepted (or still-suspect) take's own verdict so
             buildSynthReplacements's freshVerdict reflects the actual outcome of
             THIS repair, instead of leaving every field undefined (which used to
             silently clear a pre-existing `suspect: true` to `undefined` even
             when the repair failed to fix the sentence).

             `suspect` is stamped ONLY for a genuine signal-QA/ASR problem
             (`!signalAndAsrOk`) — NOT merely for `!accepted`. A repair rejected
             purely by the acoustic/voice-drift cosine gate (signal-QA and ASR
             both clean; `accepted` is false only because of the conditional
             acoustic term in isAcceptable) must not feed the generic `suspect`
             flag: that flag rolls into qa-report.ts's `acoustic.chaptersFlagged`
             count and finalize-chapter-write.ts's suspect-reason fallback, both
             of which are meant to represent signal-QA/ASR problems. The
             voice-drift signal for that case already has its own dedicated
             home — the "Voice match" row, driven by render-integrity.json
             (written by srv-36's scoreBook independently of this route) — so
             leaving `suspect` undefined here doesn't drop the signal, it just
             stops double-counting/mislabeling it on the acoustic side. */
          return {
            pcm: best.pcm,
            sampleRate: best.sampleRate,
            qa: bestVerdict ?? undefined,
            suspect: signalAndAsrOk ? undefined : true,
            asr: bestAsr ?? undefined,
            asrSuspect: accepted || !asrOn ? undefined : bestAsr?.verdict === 'drift' ? true : undefined,
            qaRetries: retryCount || undefined,
            asrRetries: asrOn ? asrRetryCount || undefined : undefined,
            // C1/M1 (#1972 follow-up) — the voice actually sent to the
            // provider for the ACCEPTED take, so the character snapshot
            // records it instead of re-deriving (same wiring chapter-splice.ts
            // already had; this route was missing it entirely).
            voiceName: best.voiceName,
            baseVoiceName: best.baseVoiceName,
            // #1888 — the voice the ACCEPTED take requested, when the sidecar
            // substituted a fallback for it. synthesiseChapter always computes
            // this per-segment; threading it through here is what lets the
            // diagnostic survive a repair instead of going stale.
            voiceSubstitutedFrom: best.voiceSubstitutedFrom,
            // #3362 — the ACCEPTED take's own fallback stamps (replace/clear).
            renderedFallbackEngine: best.renderedFallbackEngine,
            renderedFallbackCharacterId: best.renderedFallbackCharacterId,
            /* fs-51 follow-up — unlike the splice route, THIS route's whole job
               is signal-QA repair: `bestVerdict` above is always populated by
               `evaluateSegmentPcm` regardless of any config gate, so the
               signal-QA "gate" always ran for this call. ASR ran iff this
               route's own `asrOn` flag is set. */
            signalQaRan: true,
            asrRan: asrOn,
          };
        },
      });

      if (controller.signal.aborted) {
        return fail(REPAIR_DISPLACED_ERROR);
      }

      const spliced = spliceChapterSegments({
        decodedPcm,
        sampleRate,
        segments: segFile.segments,
        replacements,
      });

      /* Edit 6b (srv-36; #4320 OD4): each accepted acoustic take's embedding
         row, and a patch for the verdict row it answers. Both are inputs of the
         new take: the commit applies them, and nothing writes the live
         embeddings or verdicts afterwards. A re-recorded segment with no patch
         loses its verdict row until the chapter is scored again. */
      const acousticRows: EmbeddingRow[] = [];
      const verdictPatches: VerdictPatch[] = [];
      for (const [segIdx, vec] of newEmbeddingsByIndex) {
        const seg = segFile.segments[segIdx];
        if (!seg) continue;
        acousticRows.push({ characterId: seg.characterId, sentenceIds: seg.sentenceIds.slice(), vec });
        // #3362 pass-4 fix (design b) — same verdict-row-keyed lookup as the
        // synth callback above; find this segment's own flagged candidate to
        // read its `verdictCharacterId` back.
        const centroidCharId = flagged.find((f) => f.segmentIndex === segIdx)?.verdictCharacterId;
        const centroid = centroidCharId ? centroids?.[centroidCharId] : undefined;
        if (!centroid) continue;
        const cosine = cosineToCentroid(Array.from(vec), centroid.centroid);
        const durationSec = (seg.endSec ?? 0) - (seg.startSec ?? 0);
        const { verdict, severity } = scoreSegment(
          cosine,
          { pSevere: centroid.pSevere, pBand: centroid.pBand },
          durationSec,
        );
        verdictPatches.push({
          sentenceIds: seg.sentenceIds.slice(),
          cosine,
          verdict,
          severity,
          fixable: verdict === 'voice-mismatch',
        });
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
        defaultEngine: engine,
        modelKey,
        audioFormat: bookStateAudioFormat(state as BookStateJson),
        expectedSec: segFile.durationSec,
        /* #3362 pass-5 fix (🟠E) — the exact segment indices this repair
           actually resynthesised (every entry `buildSynthReplacements`
           attempted, accepted or not — see its own doc), so the new take freezes
           identity for every other segment instead of re-deriving it from
           the current cast/history. `spliced.segments` preserves
           `segFile.segments`'s order/length 1:1, so these indices still
           line up. */
        resynthesizedIndices: safeTargetIndices,
        /* The first row of a segment wins, so Edit 6b's goes ahead of the
           embed pass's own row for the same take. */
        reembeddedRows: [...acousticRows, ...reembeddedRows],
        verdictPatches,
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
          // Plan 286 — QA repair never reviews a take (not a user-triggered A/B choice).
          review: null,
        },
        attempt,
        /* A repair has no watchdog: the same ceiling bounds its commit waits. */
        waitLimitMs: chapterNoProgressMs(),
      });
      /* `null` is a watchdog's answer, and a repair passes none. */
      if (!committed) return fail(REPAIR_DISPLACED_ERROR);
      takeLanded = true;

      send({
        type: 'qa_repair_complete',
        chapterId,
        dryRun: false,
        flagged,
        repaired,
        stillSuspect,
        durationSec: committed.durationSec,
        segmentCount: committed.segmentCount,
        hasPreviousAudio: committed.hasPreviousAudio,
        /* Plan 285/286 — present only when the commit was asked to record review state. */
        ...(committed.reviewOutcome === undefined ? {} : { reviewOutcome: committed.reviewOutcome }),
      });
      res.end();
    } catch (err) {
      console.error('[qa-repair] failed', err);
      /* #4320 (D2) — a take that committed is never reported as a failed repair:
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
        return fail(REPAIR_DISPLACED_ERROR);
      }
      /* #4233 -- as the splice route: no absolute path in the SSE frame. */
      fail(requestFailureMessageFs(err, `Audio-QA repair failed: ${(err as Error).message}`));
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
          runModelKey: repairRunKey,
        });
      }
    }
      }, { refuseIfLive: dryRun ? undefined : 'analysis' });
    } catch (e) {
      console.error('[qa-repair] job registration failed', e);
      return fail(isLockAcquisitionTimeout(e) ? LOCK_CONTENTION_REQUEST_ERROR : 'Could not start the audio-QA repair.');
    }
    if (registered === BOOK_GONE) return fail('Book not found.');
    /* #3436 -- see the splice route: a repair that writes (`!dryRun`, the only one that rebuilds the
       analysis cache) is refused (409 JSON) while an analysis is registered. */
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
