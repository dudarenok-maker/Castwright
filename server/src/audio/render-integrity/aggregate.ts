/**
 * srv-36 Aggregate orchestrator — builds per-character centroids and scores
 * every chapter's embeddings against them.
 *
 * Algorithm:
 *   1. For each chapter: read its embeddings sibling (skip if null) + segments file.
 *   2. Across all chapters, gather per-character anchor-eligible vectors
 *      (gate-passing AND per-segment renderedFallbackEngine unset AND
 *       stochastic-configured — qwen or coqui AND, for a character with a
 *       current cast.json voice, the line was rendered in that voice — #3524).
 *   3. buildCentroid per character; compute clean cosine spread; persist via writeCentroids.
 *   4. Score every embedding row for every chapter; write one
 *      `<slug>.render-integrity.json` per chapter. A row rendered under a voice
 *      the character no longer has is `inconclusive`, not scored against the
 *      current-voice reference, and a character with no line in its current
 *      voice yet gets no reference at all — a marked `noCurrentVoiceReference`
 *      row, every line inconclusive (#3524). A character with no measured line
 *      at all gets neither a reference nor a marker (#6716).
 *
 * Idempotent: safe to re-run; verdict + centroid files are overwritten each call.
 * Skips Kokoro-configured characters entirely (deterministic engine, no drift risk).
 *
 * Task 10 seam: the `resolveCharacterReference` function's too-thin/bimodal branch
 * currently returns `referenceKind: 'too-short'` (placeholder). Task 10 replaces
 * this branch with the audition-centroid Option-B path. The function signature and
 * return type are stable; Task 10 only changes the branch body.
 */

import { readFile } from 'node:fs/promises';
import { audioDir, castJsonPath, stateJsonPath } from '../../workspace/paths.js';
import { livePartPath } from '../../workspace/take-fields.js';
import { readJson } from '../../workspace/state-io.js';
import { bookStateLanguage } from '../../workspace/scan.js';
import { readEarlierNames } from '../../workspace/variant-base-rev.js';
import { readStateJsonWithRecovery } from '../../workspace/state-migrate.js';
import { isAdmittedSegmentsFile, listSegmentsFileNames } from '../segments-io.js';
import type { EmbeddingRow } from './embeddings-io.js';
import type { VerdictRow } from './verdicts-io.js';
import { BOOK_GONE, withBookOpAtDir, type AnyBookHandle } from '../../workspace/book-op-lock.js';
import {
  commitScoring,
  ensureScoringIdentity,
  readScoringEmbeddings,
  type ScoringWrite,
} from '../../workspace/chapter-take.js';
import {
  readCentroids,
  writeCentroids,
  IN_BOOK_MIXED_TIER,
  AUDITION_NO_ANCHORS,
  auditionAnchorsMatchTier,
  type CharacterCentroid,
  type AuditionVoiceRef,
} from './centroids-io.js';
import { CENTROID_MIN_N, buildCentroid } from './centroid.js';
import {
  cosineToCentroid,
  percentile,
  scoreSegment,
  syntheticOnlySpread,
  CUTOFFS,
} from './score.js';
import { auditionCentroid, type AuditionCharacter, type AuditionCentroidOpts } from './audition-centroid.js';
import { readPendingAttempts, writePendingAttempts } from './pending-attempts-io.js';
import { canonicalModelKeyForEngine, engineForModelKey, type TtsEngine, type TtsModelKey } from '../../tts/model-keys.js';
import { buildHintFromCast, type CastCharacter } from '../../tts/synthesise-chapter.js';
import { currentCastModelKey, currentCastVoiceName, currentCharacterEngine } from './current-voice.js';
import { hasClonedProvenance } from '../../tts/clone-engines.js';
import { markLinkedCloneSlots } from '../../tts/mark-linked-clone-slots.js';
import { buildCastResolver } from '../../store/cast-resolve.js';
import { loadCastIdHistory } from '../../store/cast-id-history.js';

// Duration proxy for embedding rows: every row passed Task 6's MIN_DURATION_SEC
// gate at embed time, so the duration guard inside scoreSegment never fires here.
// 10.0 s is a safe ≥-floor proxy; embedding rows don't carry duration.
const ASSUMED_DURATION_SEC = 10.0;

// ── Type for the segments file read-view (local, minimal) ─────────────────

/** Minimal segments-file read view for the aggregate. Only fields we need. */
interface SegmentsEntry {
  characterId?: string;
  sentenceIds?: number[];
  /** Per-SEGMENT fallback engine — the field we extend in segments-io.ts.
   *  Null / absent = rendered in the configured engine (anchor-eligible). */
  renderedFallbackEngine?: string | null;
  /** #3524 — the voice this line was rendered in: `baseVoiceName` is the
   *  pre-emotion-variant stamp and wins over `voiceName` (precedent:
   *  `renderedSegmentVoices` in segments-io.ts). Both absent on a legacy
   *  segment, which falls back to its chapter snapshot's `resolvedVoiceName`. */
  voiceName?: string;
  baseVoiceName?: string;
  /** #3362 pass-4 fix (🟠D) — the canonical id THIS render resolved
   *  `characterId` to, stamped by finalize-chapter-write.ts. See
   *  `resolveRowCharId`'s own doc comment just below for how this is used
   *  to join a row to its chapter's `characterSnapshots`. */
  resolvedCharacterId?: string;
  /** #4225 — the model key this segment's audio was rendered under. Absent on a
   *  legacy or fallback-engine segment: the tier is unknown. */
  renderedModelKey?: TtsModelKey;
}

interface SegmentsFileView {
  /** Take identity (spec 2026-11-13 §4.1); the pass's compare-and-swap token. */
  takeId?: string;
  chapterId?: number;
  /** Render tier stamped by finalize-chapter-write (ChapterSegmentsFile.modelKey)
   *  — the model this chapter's audio was ACTUALLY rendered under. The Option-B
   *  audition centroid renders under this SAME tier (see Phase 2 below) so its
   *  embeddings are comparable to the in-book anchors AND it never pulls a 0.6B
   *  base in co-resident with a 1.7B render. Absent on legacy pre-stamp files. */
  modelKey?: TtsModelKey;
  segments?: SegmentsEntry[];
  characterSnapshots?: Record<string, {
    voiceEngine?: string;
    renderedFallbackEngine?: string;
    /** Per-character render tier (see CharacterSnapshot.modelKey). The audition
     *  renders under THIS (falls back to the chapter-level modelKey, then 0.6B). */
    modelKey?: TtsModelKey;
    /** Resolved voice name at render time (e.g. `qwen-<uuid>` or `af_sarah`). */
    resolvedVoiceName?: string;
    voiceId?: string;
    attributes?: string[];
    /** ISO time this character was last fully rendered (see CharacterSnapshot.renderedAt). */
    renderedAt?: string;
    /** Engine / tier of that same full render, frozen with `renderedAt` (see CharacterSnapshot.renderedEngine). */
    renderedEngine?: string;
    renderedModelKey?: TtsModelKey;
  }>;
}

/** Stochastic engines (Kokoro-configured characters are skipped). */
export const STOCHASTIC_ENGINES = new Set(['qwen', 'coqui']);

/** Minimal per-chapter view needed to classify each character's book-wide
 *  configured engine — just enough structural shape for `characterSnapshots`
 *  readers across the codebase (both `scoreBook`'s internal `ChapterData`
 *  and `qa-report.ts`'s `SegmentsFile`) to satisfy it without adapting. */
export interface EngineClassificationSource {
  characterSnapshots?: Record<string, { voiceEngine?: string; renderedEngine?: string }>;
}

/**
 * Resolve each character's book-wide configured TTS engine from an ORDERED
 * list of per-chapter segments-file views — first chapter's snapshot wins.
 *
 * A mid-book engine re-cast (character starts on Kokoro, switches to Qwen
 * partway through) is classified by its FIRST rendered chapter's snapshot;
 * later chapters' snapshots for that character are ignored for this
 * book-wide classification. This is a deliberate simplification (a re-cast
 * forces new embeddings on re-render anyway), but it MUST be applied
 * identically everywhere a caller needs to know "is this character
 * stochastic, book-wide" — `scoreBook`'s Phase 2 anchor/scoring population
 * AND `qa-report.ts`'s eligibility computation both call this single
 * implementation so they can never disagree on which characters/chapters
 * are in scope (see the fs-51 PR #1433 review finding: a per-chapter
 * re-derivation in qa-report.ts could disagree with scoreBook's book-wide
 * verdict, producing a false "embed failed" count).
 *
 * Round-2 correctness note: sharing the FUNCTION isn't sufficient — both
 * callers must also feed it the identically-filtered chapter POPULATION, or
 * "first chapter wins" can still disagree. `qa-report.ts` calls this with
 * `loadSegmentsFiles`'s output: every chapter with a segments.json, full
 * stop. `scoreBook` used to call this with its own `chapterData` (chapters
 * that ALSO passed its Phase-1 embeddings-sibling check) — a character whose
 * first-ever rendered chapter is missing its embeddings sibling would then
 * be classified from a DIFFERENT "first" chapter by the two call sites. A
 * character's configured engine is a rendering-configuration fact, not an
 * embeddings-availability fact, so `scoreBook` feeds this classifier every
 * chapter whose segments file passes `loadSegmentsFiles`' own admission rule
 * (`isAdmittedSegmentsFile`, over the one segments read per chapter), and
 * applies its embeddings-sibling skip separately, as a per-chapter
 * scoring-eligibility check — never conflating the two.
 *
 * @param orderedSources Segments-file-like views, in the SAME chapter order
 *   the caller wants "first" to mean.
 */
export function resolveConfiguredEngineByChar(
  orderedSources: EngineClassificationSource[],
): Map<string, string> {
  const configuredEngineByChar = new Map<string, string>();
  for (const source of orderedSources) {
    for (const [charId, snap] of Object.entries(source.characterSnapshots ?? {})) {
      /* #3524 — the FROZEN engine of the last full render: a partial write rebuilds `voiceEngine`
         from its own engine, so a Fix on Kokoro in the first chapter would otherwise reclassify
         the character as `kokoro` and drop it from scoring (and from the QA card's roster). */
      const engine = snap.renderedEngine ?? snap.voiceEngine;
      if (!configuredEngineByChar.has(charId) && engine) {
        configuredEngineByChar.set(charId, engine);
      }
    }
  }
  return configuredEngineByChar;
}

/**
 * Resolve an embedding/segment row's raw `characterId` to the identity it
 * should be scored/joined under: the render-time stamp
 * `finalize-chapter-write.ts` wrote onto the MATCHING segment
 * (`seg.resolvedCharacterId`), when one exists — else the raw id, but only
 * when it is a key of this chapter's own snapshot (else `undefined`).
 *
 * #3362 pass-4 fix (🟠D) — this replaces `buildSnapshotIdResolver` (review
 * pass 3), which paired a FROZEN render-time candidate set (this chapter's
 * own snapshot keys) with the LIVE, mutable `cast-id-history.json`. A
 * retirement, reject, or bridge recorded AFTER this chapter rendered
 * changed what a row resolved to on every LATER `scoreBook`/qa-report run,
 * even though the render itself never changed — pass-4's repros:
 *   - S4/S5: a rename or reject recorded after render reopened review pass
 *     3's 🟠C phantom-audition symptom (`retireCharacterId` path-compresses
 *     the very history entry that bridged the render; `forgetSupersededId`
 *     deletes it outright) — the row fell back to raw and missed, or
 *     resolved onto a key it was never rendered under.
 *   - S6/S8: a bridge that did not exist at render time let a resolver
 *     rebuilt from CURRENT history pool an orphaned/narrator-substituted
 *     row into a character's centroid it was never actually recorded as.
 *   - S7: re-scoring an already-scored chapter after such a change left the
 *     OLD key's verdict rows stale forever — `mergeVerdictRows` only
 *     replaces rows under the id it's WRITING, so a row that resolves
 *     differently on this run than the last leaves the previous run's rows
 *     behind as orphaned data.
 *
 * Persisting the render-time resolution — instead of re-deriving it every
 * call from whatever `cast-id-history.json` currently says — closes all of
 * these at once: `finalize-chapter-write.ts` already computes
 * `resolveSpeakingId(rawId)` per segment (the same `castResolver` this
 * function used to rebuild here), and stamps it onto the segment only when
 * it names a real key in THIS chapter's own `characterSnapshots`. Joining a
 * row through that per-SEGMENT stamp makes every downstream consumer's join
 * invariant to anything written to `cast-id-history.json` after this
 * chapter rendered, and STABLE across repeat `scoreBook` runs WHEN THE
 * CHAPTER ITSELF IS NOT RE-FINALIZED BETWEEN THEM — a plain re-score (no
 * splice, no qa-repair) can never resolve a chapter's own rows under a
 * different key than the last run did, so S7's staleness is structurally
 * moot for that case.
 *
 * A re-finalize in between is a different story (pass-5, 🟠E): it freezes
 * identity for every segment it did not itself re-synthesise, but a segment
 * it DID re-synthesise is resolved fresh against whatever the cast/history
 * says NOW — by design, since that segment's audio genuinely changed. A
 * rename recorded between two scores, followed by a re-finalize that only
 * touches SOME of a character's segments, can therefore leave a chapter's
 * rows split across the old and new key: the untouched segments' rows stay
 * under the old key (frozen, still accurate for audio that never changed),
 * the resynthesised ones land under the new one (also accurate — that audio
 * really is the renamed character now). Two real, live rosters for one
 * chapter, not a staleness bug.
 *
 * A segment with no stamp — a legacy pre-#3362/pass-4 render, or a raw id
 * that never resolved into this chapter's own snapshot AT RENDER TIME (an
 * orphaned/narrator-substituted line, or a link added only after this
 * chapter rendered — S8) — falls through with the raw id UNCHANGED, but ONLY
 * if that raw id is a key of THIS chapter's own snapshot (`ownSnapshots`);
 * otherwise it returns `undefined` and joins nothing. Like `main`, there is
 * no resolver and no history consultation at scoring time at all — an exact
 * string match — but `main` matched against the BOOK-wide roster, which is
 * the bug this scoping fixes (#3362 review 🟠A): the callers' rosters
 * (`stochasticChars`/`configuredEngineByChar`) are BOOK-wide, so an orphaned
 * id that a LATER analysis re-mints as a real cast id would otherwise pool
 * this chapter's narrator-voiced rows into that character's centroid.
 */
export function resolveRowCharId(
  seg: { resolvedCharacterId?: string } | undefined,
  rawId: string,
  ownSnapshots: Record<string, unknown>,
): string | undefined {
  if (seg?.resolvedCharacterId) return seg.resolvedCharacterId;
  return Object.prototype.hasOwnProperty.call(ownSnapshots, rawId) ? rawId : undefined;
}

// ── Reference resolution (Task 10 seam) ───────────────────────────────────

interface CharacterReference {
  centroid: number[];
  cleanMean: number;
  pSevere: number;
  pBand: number;
  referenceKind: 'in-book' | 'audition' | 'too-short';
  /** #1969 — the voice an 'audition' reference was built from. Unset for
   *  'in-book'/'too-short' rows (both are rebuilt fresh every pass from the
   *  current chapter audio). Carried on the persisted row so a match-checked
   *  reuse rewrites the same identity back instead of silently dropping it. */
  auditionVoice?: AuditionVoiceRef;
  /** #3524 — the cast.json voice an 'in-book' reference's anchors were filtered
   *  to. Set only when the character had a current voice; see CharacterCentroid. */
  inBookVoiceName?: string;
  /** #3518 — the tier an 'in-book' reference's pooled anchors were rendered at; see CharacterCentroid. */
  inBookModelKey?: string;
  /** #3518 — the tier of the real anchors blended into an 'audition' reference (or none); see CharacterCentroid. */
  auditionAnchorModelKey?: string;
  /** A36 fix — band-computation method used ('synthetic-sigma' = post-fix,
   *  or 'percentile' = original/pre-fix). Carried on persisted 'audition' rows
   *  so pre-fix rows can be detected and rebuilt with the new logic. */
  bandMethod?: 'percentile' | 'synthetic-sigma';
}

/** Discriminates the three things that can happen when a character's
 *  in-book anchors alone aren't enough (srv-36 hardening, spec §2):
 *  - 'resolved': a usable reference — either real in-book anchors, or a
 *    successful (or reused-from-a-prior-run) audition centroid.
 *  - 'too-short': a CONCLUSIVE negative result — no voice info to attempt
 *    audition at all, or auditionCentroid completed its full render budget
 *    and the pool is still too thin/bimodal. Terminal: never retried.
 *  - 'transient-failure': auditionCentroid's synth/embed call itself threw
 *    (sidecar unreachable, timeout). NOT terminal — the caller tracks a
 *    bounded retry count (pending-attempts-io.ts) and only degrades to
 *    'too-short' after the cap is spent. Nothing is written for this
 *    outcome — the character stays genuinely unresolved this run. */
type ReferenceOutcome =
  | { status: 'resolved' | 'too-short'; ref: CharacterReference }
  | { status: 'transient-failure' };

const TOO_SHORT_REF: CharacterReference = { centroid: [], cleanMean: 0, pSevere: 0, pBand: 0, referenceKind: 'too-short' };

/** #3676 — a 'too-short' ref that records the voice it was computed under, so the persisted
 *  row can be told apart from one computed under a since-reassigned voice. With no voice info
 *  it stays voiceless (TOO_SHORT_REF). */
function tooShortRefFor(voiceInfo: AuditionCharacter | undefined): CharacterReference {
  return voiceInfo ? { ...TOO_SHORT_REF, auditionVoice: auditionVoiceOf(voiceInfo) } : TOO_SHORT_REF;
}

function auditionVoiceOf(voiceInfo: AuditionCharacter): AuditionVoiceRef {
  return { voiceName: voiceInfo.voiceName, modelKey: voiceInfo.modelKey, ...(voiceInfo.language != null ? { language: voiceInfo.language } : {}), cloned: voiceInfo.cloned };
}

/** Whether a recorded voice identity equals the character's CURRENT render identity
 *  (voiceName / modelKey / cloned / strict language). Shared by the audition and too-short
 *  reuse gates. language is compared STRICTLY: a recorded language — or the absence of one —
 *  must equal the current voice's language. */
function sameVoiceIdentity(recorded: AuditionVoiceRef | undefined, voiceInfo: AuditionCharacter): boolean {
  return recorded != null && recorded.voiceName === voiceInfo.voiceName && recorded.modelKey === voiceInfo.modelKey && recorded.cloned === voiceInfo.cloned && recorded.language === voiceInfo.language;
}

/** #3518 — the `inBookModelKey` stamp for a pool of anchors: the one tier they all share,
 *  `IN_BOOK_MIXED_TIER` when they span several, `undefined` when any anchor's tier is unknown
 *  (fail closed — qa-repair drops a row with no concrete key). */
function inBookModelKeyOf(tiers: ReadonlySet<string | undefined>): string | undefined {
  if (tiers.has(undefined) || tiers.size === 0) return undefined;
  return tiers.size === 1 ? [...tiers][0] : IN_BOOK_MIXED_TIER;
}

function persistedAsRef(row: CharacterCentroid): CharacterReference {
  return { centroid: row.centroid, cleanMean: row.cleanMean, pSevere: row.pSevere, pBand: row.pBand, referenceKind: row.referenceKind, auditionVoice: row.auditionVoice, inBookVoiceName: row.inBookVoiceName, auditionAnchorModelKey: row.auditionAnchorModelKey, bandMethod: row.bandMethod };
}

/** #1969 / A36 — whether a persisted audition centroid's recorded voice identity still matches the
 *  character's CURRENT render identity, AND it was computed with the current band-derivation method.
 *  A mismatch — or no recorded identity at all (a legacy row written before #1969, or a character
 *  whose current voice info is absent) — or a missing bandMethod field (pre-fix row) — means the
 *  reference may describe a speaker the character no longer is, or it was computed with outdated
 *  band logic, so it must not be trusted as-is: the caller discards and rebuilds it. */
function matchesCurrentVoice(row: CharacterCentroid, voiceInfo: AuditionCharacter): boolean {
  const r = row.auditionVoice;
  if (row.referenceKind !== 'audition' || r == null) return false;
  // A36 fix: a persisted audition row without bandMethod field is a pre-fix row
  // (written before this fix). Such rows must be rebuilt to apply the current
  // band-computation logic, especially for synthetic-only pools which changed from
  // percentile-derived to sigma-derived bands. Once rebuilt, rows carry bandMethod
  // and can be reused on subsequent passes.
  if (row.bandMethod === undefined) return false;
  // #3518: a row blended from real anchors of another tier (or of unknown/mixed tier, or a legacy
  // row with no record) is rebuilt, never reused.
  // Recurring cost: a row blending anchors of another tier never becomes usable (its stamp stays at the
  // anchors' tier), and a row with an anchor whose segment carries no `renderedModelKey` stamp (any chapter recorded before #4225) is never stamped at
  // all, so both are re-rendered on EVERY scoring pass until those chapters are regenerated. Each rebuild
  // renders max(0, 6 - anchors) clips plus up to 2 retries (audition-centroid.ts): none at 6-9 anchors, up
  // to 7 attempts. Not a one-time cost.
  if (!auditionAnchorsMatchTier(row)) return false;
  // A legacy row that recorded no language while the book now has one is a mismatch
  // -> rebuild once, then it records the language and stabilises.
  return sameVoiceIdentity(r, voiceInfo);
}

/**
 * Resolve the centroid reference for a character.
 *
 * In-book path: compute the character's centroid from anchor-eligible
 * vectors, derive the clean spread statistics. Always attempted fresh, every
 * call — cheap (pure local math, no TTS) — so a character can upgrade from
 * a prior audition/too-short result the moment enough real anchors exist
 * (srv-36 hardening, spec §2).
 *
 * Too-thin/bimodal path: if `persisted` is a `'too-short'` row computed under
 * the character's CURRENT voice (or there is no current voice info at all), it is
 * returned verbatim — `auditionCentroid` is not called again. A too-short row
 * recorded under a DIFFERENT voice, or a legacy one recording none while voice info
 * now exists, is re-auditioned (#3676). If `persisted` is a successful `'audition'` row
 * whose recorded identity still matches the character's current voice, reuse
 * it verbatim — no new renders; a recorded identity that DIFFERS means the
 * voice (or language/clone context) was reassigned and the stale reference
 * must be discarded and rebuilt. Otherwise (no persisted state, a stale
 * 'in-book' row that no longer qualifies, an audition row we cannot trust
 * because its identity is unknown, or a voice reassignment), attempt the
 * Option-B audition centroid; its three possible outcomes map onto this
 * function's three outcomes 1:1 (see `ReferenceOutcome`'s doc comment).
 *
 * @param anchorVecs  Anchor-eligible embedding vectors collected from the book.
 * @param inBookVoiceName  #3524 — the current cast voice `anchorVecs` were filtered to
 *                    (undefined = no current voice, unfiltered); recorded on an in-book ref.
 * @param inBookModelKey  #3518 — the tier `anchorVecs` were rendered at (see `inBookModelKeyOf`); recorded on an in-book ref.
 * @param voiceInfo   Optional voice info for Option-B (absent when no snapshot).
 * @param persisted   This character's prior-run row from centroids.json, if any.
 * @param auditionOpts  Test-only synth/embed fn overrides, forwarded to auditionCentroid.
 */
async function resolveCharacterReference(
  anchorVecs: Float32Array[],
  voiceInfo: AuditionCharacter | undefined,
  persisted: CharacterCentroid | undefined,
  inBookVoiceName: string | undefined,
  inBookModelKey: string | undefined,
  auditionOpts?: Pick<AuditionCentroidOpts, 'synthFn' | 'embedFn'>,
): Promise<ReferenceOutcome> {
  const result = buildCentroid(anchorVecs);

  if (result.kind === 'in-book' && !result.bimodal) {
    const centroidArr = Array.from(result.centroid);
    const cosines = anchorVecs
      .map((v) => cosineToCentroid(Array.from(v), centroidArr))
      .sort((a, b) => a - b);
    const cleanMean = cosines.reduce((s, c) => s + c, 0) / cosines.length;
    const pSevere = percentile(cosines, CUTOFFS.severeEdgePctl);
    const pBand = percentile(cosines, CUTOFFS.bandUpperPctl);
    return { status: 'resolved', ref: { centroid: centroidArr, cleanMean, pSevere, pBand, referenceKind: 'in-book', ...(inBookVoiceName !== undefined ? { inBookVoiceName } : {}), ...(inBookModelKey !== undefined ? { inBookModelKey } : {}) } };
  }

  if (persisted?.referenceKind === 'too-short' && !persisted.noCurrentVoiceReference && (!voiceInfo || sameVoiceIdentity(persisted.auditionVoice, voiceInfo))) {
    return { status: 'too-short', ref: persistedAsRef(persisted) };
  }
  if (
    persisted?.referenceKind === 'audition' &&
    voiceInfo != null &&
    matchesCurrentVoice(persisted, voiceInfo)
  ) {
    return { status: 'resolved', ref: persistedAsRef(persisted) };
  }
  // A character with NO current voice info (no resolvedVoiceName in any snapshot →
  // voiceInfo undefined) is NOT trusted — neither a persisted audition row nor a
  // stale in-book reference is reused. It falls to too-short (inconclusive); that
  // voiceless row is reused until the in-book path supplies anchors or a reassignment
  // provides snapshot voice info, at which point the audition runs (#3676).
  if (!voiceInfo) {
    return { status: 'too-short', ref: TOO_SHORT_REF };
  }

  const audition = await auditionCentroid(voiceInfo, {
    existingAnchors: result.kind === 'too-thin' ? anchorVecs : [],
    synthFn: auditionOpts?.synthFn,
    embedFn: auditionOpts?.embedFn,
  });

  if (audition === null) return { status: 'transient-failure' };
  if (audition.kind === 'too-short') return { status: 'too-short', ref: tooShortRefFor(voiceInfo) };

  /* #3518 — the real anchors blended into this audition carry their own render tier, not the
     current voice's: record it (the same stamp an in-book row gets, from the same helper). A
     synthetic-only pool (no anchors, or the bimodal fallback that dropped them) has none. */
  const auditionAnchorModelKey = audition.syntheticOnly ? AUDITION_NO_ANCHORS : inBookModelKey;

  const centroidArr = Array.from(audition.centroid);
  const cosines = audition.embeddings
    .map((v) => cosineToCentroid(Array.from(v), centroidArr))
    .sort((a, b) => a - b);
  const cleanMean = cosines.reduce((s, c) => s + c, 0) / cosines.length;
  // A36 (discharged 2026-09-05) — a small, synthetic-only pool (no real anchors blended in; see
  // AuditionCentroidResult.syntheticOnly) clusters far tighter than real
  // render-to-render variance, so the normal percentile cutoffs over-flag a
  // correctly-cast voice on fresh text as 'voice-mismatch'/'severe' (srv-36
  // register row A36). For tight synthetic-only pools, use the separately-
  // calibrated sigma band; for loose/degenerate pools, fall back to the
  // percentile-of-pool computation the real-anchor path uses (safe, proven).
  let pSevere: number;
  let pBand: number;
  let bandMethod: 'percentile' | 'synthetic-sigma';

  if (audition.syntheticOnly) {
    const spread = syntheticOnlySpread(cosines);
    pSevere = spread.pSevere;
    pBand = spread.pBand;
    bandMethod = spread.usedSigmaBand ? 'synthetic-sigma' : 'percentile';
  } else {
    pSevere = percentile(cosines, CUTOFFS.severeEdgePctl);
    pBand = percentile(cosines, CUTOFFS.bandUpperPctl);
    bandMethod = 'percentile';
  }

  // A36 fix: tag the band method used (synthetic-sigma for post-fix synthetic-only
  // pools that matched the tight-pool condition, percentile for the fallback or
  // non-synthetic cases). Pre-fix rows lack this field entirely, allowing us to
  // detect and rebuild them with the current band-computation logic.
  return { status: 'resolved', ref: { centroid: centroidArr, cleanMean, pSevere, pBand, referenceKind: 'audition', bandMethod, auditionVoice: auditionVoiceOf(voiceInfo), ...(auditionAnchorModelKey !== undefined ? { auditionAnchorModelKey } : {}) } };
}

// ── Per-chapter segment lookup ─────────────────────────────────────────────

/** The scoring pass's one read of a segments file; null on missing/parse error.
 *  A leading BOM is stripped for the engine classifier (as `loadSegmentsFiles`'
 *  `readJson` does), but such a file is not `joinable`: the per-chapter join has
 *  never parsed one. */
async function readSegmentsFile(
  path: string,
): Promise<{ file: SegmentsFileView | null; joinable: boolean } | null> {
  try {
    const raw = await readFile(path, 'utf8');
    const hasBom = raw.startsWith('\ufeff');
    return { file: JSON.parse(hasBom ? raw.slice(1) : raw) as SegmentsFileView | null, joinable: !hasBom };
  } catch {
    return null;
  }
}

/** Read cast.json; returns null on missing/malformed (best-effort — mirrors
 *  readSegmentsFile's swallow-all contract just above). A missing or
 *  unparseable cast.json yields no hints for any character in this book —
 *  identical to this function's behavior before cast.json-sourced hints
 *  existed at all, not a new failure mode. */
async function readCastJson(bookDir: string): Promise<CastCharacter[] | null> {
  try {
    const cast = await readJson<{ characters: CastCharacter[] }>(castJsonPath(bookDir));
    return cast?.characters ?? null;
  } catch {
    return null;
  }
}

/** #1951 — the book's BCP-47 language, or undefined when it genuinely cannot
 *  be read (no/malformed state.json). Best-effort, exactly like `readCastJson`
 *  above: scoring is a non-fatal background pass and must never fail on it.
 *
 *  Returns `undefined` rather than `'en'` for an unreadable book, and that
 *  distinction is the point: an absent language means the audition sends none,
 *  so the voice's own manifest language stands (today's behaviour). Guessing
 *  English here is the exact defect #1951 exists to fix. A state.json that
 *  simply carries no `language` key is a DIFFERENT case — `bookStateLanguage`
 *  resolves it to `'en'`, the same value `synthesiseChapter` rendered the audio
 *  under, which is what keeps the audition comparable to the chapter. */
async function readBookLanguage(bookDir: string): Promise<string | undefined> {
  try {
    const state = await readStateJsonWithRecovery(stateJsonPath(bookDir));
    return state ? bookStateLanguage(state) : undefined;
  } catch {
    return undefined;
  }
}

/** The cast resolver over the live cast.json rows. */
export type CastResolver = ReturnType<typeof buildCastResolver<CastCharacter>>;

/** #2040 — the cast resolver (live cast.json + the book's retired-id history) and
 *  the book language, read once. Shared by `scoreBook` and the QA report so both
 *  resolve a frozen-render id and a character's current voice the same way. */
export async function loadCastContext(bookDir: string): Promise<{
  castResolver: CastResolver;
  bookLanguage: string | undefined;
}> {
  const castChars = await readCastJson(bookDir);
  /* #5766 — the audition must send the same `cloned` flag the render does, so
     a `designed` slot linked to a cloned library entry is relabelled in memory
     (never persisted) before `hasClonedProvenance` and `sameVoiceIdentity`
     read it. */
  if (castChars) await markLinkedCloneSlots(castChars);
  /* #2040 Task 17 fix round 1 — pass the whole loaded object (not just
     `.supersededBy`) so `buildCastResolver` also honours `rejected`. */
  const castIdHistory = await loadCastIdHistory(bookDir);
  return {
    castResolver: buildCastResolver(castChars ?? [], castIdHistory),
    // #1951 — the language the chapters were rendered in.
    bookLanguage: await readBookLanguage(bookDir),
  };
}

/** Minimal per-snapshot view the current-voice helpers read. */
export type CurrentVoiceSnapshot = {
  voiceEngine?: string;
  resolvedVoiceName?: string;
  voiceId?: string;
  attributes?: string[];
  /** Per-character render tier — the audition renders under this. */
  modelKey?: TtsModelKey;
  /** ISO time of this character's last fresh render (absent on legacy snapshots). */
  renderedAt?: string;
  /** Engine / tier of that same full render, frozen with `renderedAt`. */
  renderedEngine?: string;
  renderedModelKey?: TtsModelKey;
};

/** The per-chapter slice the current-voice helpers need (a subset of scoreBook's ChapterData). */
export type CurrentVoiceChapter = {
  slug: string;
  embRows: EmbeddingRow[];
  segsByKey: Map<string, SegmentsEntry>;
  snapshots: Record<string, CurrentVoiceSnapshot>;
};

/** #3524 — the voice a line was rendered in: `baseVoiceName ?? voiceName ??`
 *  the chapter snapshot's `resolvedVoiceName`; `undefined` when unknown. Shared
 *  by the anchor pool, the old-voice scoring rule and the no-current-line skip. */
export const lineVoiceOf = (
  seg: { baseVoiceName?: string | null; voiceName?: string | null } | undefined,
  snapshots: Record<string, { resolvedVoiceName?: string } | undefined>,
  charId: string,
): string | undefined => seg?.baseVoiceName ?? seg?.voiceName ?? snapshots[charId]?.resolvedVoiceName;

/** #3524 — how a character's CURRENT cast voice is derived: the engine its lines were
 *  actually rendered on (see the comment below), resolved through the live cast row.
 *  Shared by `scoreBook` and the QA report's stale-marker check (#3680), so the two can
 *  never disagree about which voice is "current". */
export async function createCurrentVoiceFacts(args: {
  chapterData: CurrentVoiceChapter[];
  configuredEngineByChar: Map<string, string>;
  castResolver: CastResolver;
  bookLanguage: string | undefined;
  justFinalized: Set<string>;
  runModelKey?: TtsModelKey;
}) {
  const { chapterData, configuredEngineByChar, castResolver, bookLanguage, justFinalized } = args;
  /* #3524 — "the engine actually rendered", the fallback engine for a character with no
     `ttsEngine` of its own: this pass's run model key when scoring follows a render (only for the characters that
     render produced lines for), else (Resume scoring) the engine stamped on the character's most recently rendered
     non-fallback lines (the snapshot's frozen `renderedEngine` / `renderedModelKey`, stamped with `renderedAt` by that
     full render, so a later partial write's own engine never replaces it). "Most recent" is the snapshot's own per-character `renderedAt` stamp,
     which only a FULL chapter render moves (a qa-repair/Fix-audio/refinalize/gain-remix/A-B
     reject keeps it, even for lines it re-records) —
     never the file's mtime, which any partial write refreshes; a legacy snapshot
     with no stamp sorts oldest and book order breaks ties (the later chapter wins), else, for
     a character rendered only on a fallback engine, its configured engine.
     The server's saved default plays no part: a session-picker run, a non-English retarget
     and a remote sidecar's boot-time install state all make it diverge from what rendered. */
  const runEngine: TtsEngine | undefined = args.runModelKey ? engineForModelKey(args.runModelKey) : undefined;
  const stampedByChar = new Map<string, { engine: TtsEngine; modelKey?: TtsModelKey; renderedAt: string }>();
  for (const cd of chapterData) {
    for (const row of cd.embRows) {
      const seg = cd.segsByKey.get(segKey(row.characterId, row.sentenceIds));
      if (seg?.renderedFallbackEngine != null && seg.renderedFallbackEngine !== '') continue;
      const id = resolveRowCharId(seg, row.characterId, cd.snapshots);
      const snap = id !== undefined ? cd.snapshots[id] : undefined;
      // The FROZEN engine / tier (a partial write rebuilds voiceEngine / modelKey from its own
      // engine); a legacy snapshot with no frozen fields falls back to them.
      const stampedEngine = snap?.renderedEngine ?? snap?.voiceEngine;
      if (id === undefined || !snap || !stampedEngine) continue;
      const renderedAt = snap.renderedAt ?? '';
      const prior = stampedByChar.get(id);
      if (!prior || renderedAt >= prior.renderedAt) {
        stampedByChar.set(id, { engine: stampedEngine as TtsEngine, modelKey: snap.renderedModelKey ?? snap.modelKey, renderedAt });
      }
    }
  }
  /* The run key speaks ONLY for characters with lines in the chapters this run just
     finalized — every other character resolves from its own stamped lines, so a one-chapter
     run on another engine cannot replace an un-rendered character's real reference. */
  const runRenderedChars = new Set<string>();
  for (const cd of chapterData) {
    if (!justFinalized.has(cd.slug)) continue;
    for (const row of cd.embRows) {
      const id = resolveRowCharId(cd.segsByKey.get(segKey(row.characterId, row.sentenceIds)), row.characterId, cd.snapshots);
      if (id !== undefined) runRenderedChars.add(id);
    }
  }
  const defaultEngineFor = (charId: string): TtsEngine | undefined =>
    (runRenderedChars.has(charId) ? runEngine : undefined) ?? stampedByChar.get(charId)?.engine ?? (configuredEngineByChar.get(charId) as TtsEngine | undefined);
  /* #3524 — the character's CURRENT cast.json voice for a snapshot key: the
     live row through castResolver, then the helper shared with
     chapter-qa-repair.ts (#3449). `undefined` = no current voice known (no live
     cast row, an undesigned voice → '', or no engine known), and that character
     keeps first-chapter-wins with no filtering. */
  const currentVoiceNameFor = (charId: string): string | undefined => {
    const current = castResolver.resolve(charId)?.character;
    if (!current) return undefined;
    return currentCastVoiceName(current, defaultEngineFor(charId), bookLanguage);
  };
  const currentVoiceByChar = new Map<string, string | undefined>();
  const currentVoiceFor = (charId: string): string | undefined => {
    if (!currentVoiceByChar.has(charId)) currentVoiceByChar.set(charId, currentVoiceNameFor(charId));
    return currentVoiceByChar.get(charId);
  };
  /* #6707 — the copy records of the current voices, read once for the book. */
  const earlierNamesByVoice = new Map<string, Awaited<ReturnType<typeof readEarlierNames>>>();
  for (const cd of chapterData) {
    for (const row of cd.embRows) {
      const id = resolveRowCharId(cd.segsByKey.get(segKey(row.characterId, row.sentenceIds)), row.characterId, cd.snapshots);
      const voice = id === undefined ? undefined : currentVoiceFor(id);
      if (id === undefined || voice === undefined) continue;
      // Only a Qwen voice has a copy record (another engine's name may not even be a file name).
      const engine = currentCharacterEngine(castResolver.resolve(id)!.character, defaultEngineFor(id), bookLanguage);
      if (engine === 'qwen' && !earlierNamesByVoice.has(voice)) {
        earlierNamesByVoice.set(voice, await readEarlierNames(voice));
      }
    }
  }
  /* #3524, #6707 — whether a line is in the character's current voice: rendered under that
     voice's name, or, before the voice was copied, under a name it was copied from. False when
     no current voice is known or the line's voice is unknown. */
  const isCurrentVoiceLine = (
    seg: Parameters<typeof lineVoiceOf>[0],
    snapshots: CurrentVoiceChapter['snapshots'],
    charId: string,
  ): boolean => {
    const current = currentVoiceFor(charId);
    const line = lineVoiceOf(seg, snapshots, charId);
    if (current === undefined || line === undefined) return false;
    return line === current || !!earlierNamesByVoice.get(current)?.(snapshots[charId]?.renderedAt).includes(line);
  };
  return { stampedByChar, runRenderedChars, defaultEngineFor, currentVoiceFor, isCurrentVoiceLine };
}

/** #3524 — characters with a current voice that have at least one rendered line in it
 *  (`stochasticChars` only). The no-current-voice marker is exactly: current voice
 *  known AND not in this set AND in `charsWithMeasuredLine` (#6716). */
export function charsWithCurrentVoiceLine(
  chapterData: CurrentVoiceChapter[],
  stochasticChars: Set<string>,
  isCurrentVoiceLine: Awaited<ReturnType<typeof createCurrentVoiceFacts>>['isCurrentVoiceLine'],
): Set<string> {
  const out = new Set<string>();
  for (const cd of chapterData) {
    for (const row of cd.embRows) {
      const seg = cd.segsByKey.get(segKey(row.characterId, row.sentenceIds));
      const rowCharId = resolveRowCharId(seg, row.characterId, cd.snapshots);
      if (rowCharId === undefined || !stochasticChars.has(rowCharId)) continue;
      if (isCurrentVoiceLine(seg, cd.snapshots, rowCharId)) {
        out.add(rowCharId);
      }
    }
  }
  return out;
}

/** #6716 — characters with at least one measured line: an embedding row in any chapter.
 *  A backup carries no embeddings, so a restored chapter's lines are unmeasured until it
 *  is rendered again. Shared by `scoreBook` and the QA report. */
export function charsWithMeasuredLine(chapterData: CurrentVoiceChapter[]): Set<string> {
  const out = new Set<string>();
  for (const cd of chapterData) {
    for (const row of cd.embRows) {
      const seg = cd.segsByKey.get(segKey(row.characterId, row.sentenceIds));
      const rowCharId = resolveRowCharId(seg, row.characterId, cd.snapshots);
      if (rowCharId !== undefined) out.add(rowCharId);
    }
  }
  return out;
}

// ── Key for joining embedding rows to segment rows ─────────────────────────

/** Exported so qa-report.ts's own roster join (the same embeddings-row →
 *  segment lookup, for eligibility rather than scoring) can't drift from
 *  this module's own key shape. */
export function segKey(characterId: string, sentenceIds: number[]): string {
  return `${characterId}:${sentenceIds.join(',')}`;
}

// ── scoreBook ─────────────────────────────────────────────────────────────

/**
 * Score all rendered chapters in a book for render integrity.
 *
 * For each chapter: reads `<slug>.embeddings.json` (skip if null) and
 * `<slug>.segments.json`. Builds per-character centroids across the book,
 * persists them, then scores every embedding row per chapter and writes
 * `<slug>.render-integrity.json`.
 *
 * Idempotent — safe to re-run; files are overwritten each call. Per-character
 * resolution + persistence is interleaved (srv-36 hardening): each character's
 * centroid row and verdict rows land on disk as soon as THAT character
 * resolves, cheap-first ordered, instead of batching every character to a
 * single write at the end. A character whose audition-centroid synth/embed
 * call transiently fails is retried (bounded, see pending-attempts-io.ts) on
 * a later call rather than blocking this run's other characters.
 *
 * The caller's post-audition VRAM reconcile no longer derives its keep-flags
 * from this function's return: a finalized-chapters-only view can't see an
 * in-flight sibling chapter's tier (the Finding-2 race). It reconciles
 * against the run's FULL-cast tier set instead, computed once at run start.
 *
 * @param bookDir  The book's root directory on disk.
 * @param chapters Array of `{ id, slug }` identifying the book's chapters.
 * @param justFinalizedSlugs GH #1436 fix — slugs of the chapter(s) whose OWN
 *   finalize-chapter-write just completed and triggered THIS call, as opposed
 *   to `chapters` (the full book list, read here for cross-chapter centroid
 *   purposes only). Only these chapters — plus any chapter whose embeddings
 *   sibling is independently confirmed present on disk (see the per-chapter
 *   loop below) — get the "attempted" sentinel written on this pass. Omit to
 *   treat every chapter in `chapters` as just-finalized (back-compat default
 *   for direct callers/tests that don't care about the concurrent-render race).
 * @param opts Optional progress callbacks + test-only synth/embed overrides.
 * @returns The Qwen tiers actually seen this run, the total number of
 *   `voice-mismatch` verdict rows written, and (only when there are any) the
 *   chapters whose take changed mid-pass, whose writes were dropped.
 */
export async function scoreBook(
  bookDir: string,
  chapters: { id: number; slug: string }[],
  justFinalizedSlugs?: Iterable<string>,
  opts?: {
    /** Fires at most once (not at all when there is nobody to score), before
        the per-character loop starts, with the final roster size — independent
        of whether any character actually resolves this run (round-2 plan-review fix: firing "started" lazily
        inside the first onCharacterScored callback meant a run where every
        character hit a transient failure — the exact "book is stuck, please
        resume" scenario this feature targets — never announced itself as
        started at all). */
    onRosterKnown?: (total: number) => void;
    onCharacterScored?: (characterId: string, index: number, total: number) => void;
    /** Test-only — forwarded to every auditionCentroid call this run. */
    __testSynthFn?: AuditionCentroidOpts['synthFn'];
    __testEmbedFn?: AuditionCentroidOpts['embedFn'];
    /** #3524 — the model key of the render run this pass follows. Its engine is the
        default engine for a character with no `ttsEngine` of its own. Omitted by Resume
        scoring (no run): the engine then comes from the character's most recently
        rendered lines. */
    runModelKey?: TtsModelKey;
    /** Test-only — replaces the one listing of `audio/` the engine classifier admits
        file names against, so a case-only mismatch needs no case-insensitive disk. */
    __testListSegmentsNames?: (audioRoot: string) => ReadonlySet<string>;
    /** #4321 — opens one short book-op span; every take mint and scoring write of the
        pass runs in one. Omitted by direct callers: a span on `bookDir` itself. */
    commit?: <T>(fn: (handle: AnyBookHandle) => Promise<T>) => Promise<T | typeof BOOK_GONE>;
  },
): Promise<{
  usedQwenTiers: { keep06: boolean; keep17: boolean };
  mismatchCount: number;
  casMismatchedSlugs?: string[];
}> {
  const NO_TIERS = { usedQwenTiers: { keep06: false, keep17: false }, mismatchCount: 0 };
  const root = audioDir(bookDir);
  const justFinalized = new Set(justFinalizedSlugs ?? chapters.map((c) => c.slug));
  /* Lock order in each commit span: book-op -> book -> state-json (the pre-read span's id mirror); spans are never nested. */
  const commit = opts?.commit ?? ((fn) => withBookOpAtDir(bookDir, fn));
  /* #4321 — chapters a commit span refused because their take changed mid-pass. */
  const casMismatched = new Set<string>();
  /** One `commitScoring` span; answers the slugs it wrote. */
  async function commitWrites(writes: ScoringWrite[]): Promise<ReadonlySet<string>> {
    if (writes.length === 0) return new Set();
    const result = await commit((handle) => commitScoring(handle, writes));
    if (result === BOOK_GONE) {
      console.warn('[render-integrity] the book is gone; its scores were not written');
      return new Set();
    }
    for (const slug of result.mismatched) casMismatched.add(slug);
    // A take that mismatched stays mismatched for the rest of the pass: stop scoring/offering it (#5667).
    for (let i = chapterData.length - 1; i >= 0; i--) {
      if (casMismatched.has(chapterData[i].slug)) chapterData.splice(i, 1);
    }
    return new Set(result.written);
  }
  const mismatchedSlugs = () =>
    casMismatched.size > 0 ? { casMismatchedSlugs: [...casMismatched] } : {};

  /* The pre-read span: ids exist before the pass reads anything, so a legacy
     book's first pass reads embeddings and segments that already carry them. */
  const minted = await commit((handle) => ensureScoringIdentity(handle, chapters.map((c) => c.slug)));
  if (minted === BOOK_GONE) return NO_TIERS;

  // ── Phase 1: Collect per-chapter embeddings + segments ─────────────────

  type SnapshotView = CurrentVoiceSnapshot;

  type ChapterData = {
    id: number;
    slug: string;
    /** The take both its embeddings and its segments came from. */
    scoredTakeId: string | null;
    embRows: EmbeddingRow[];
    segsByKey: Map<string, SegmentsEntry>;
    snapshots: Record<string, SnapshotView>;
    /** Render tier this chapter's audio was synthesised under (segments.json
     *  `modelKey`), used to render the Option-B audition on the SAME tier. */
    modelKey?: TtsModelKey;
  };

  const chapterData: ChapterData[] = [];
  /* #4321 B7 — every chapter's segments, read ONCE and filtered twice: the
     per-chapter join below, and the engine classifier in Phase 2. */
  const segmentsReads: { segPath: string; file: SegmentsFileView | null }[] = [];
  const attemptedWrites: ScoringWrite[] = [];

  for (const ch of chapters) {
    const embPath = livePartPath(root, ch.slug, 'embeddings');
    const segPath = livePartPath(root, ch.slug, 'segments');

    const embResult = await readScoringEmbeddings(embPath);
    const segRead = await readSegmentsFile(segPath);
    const segTakeId = typeof segRead?.file?.takeId === 'string' ? segRead.file.takeId : null;

    /* GH #1436 fix: the attempted sentinel is evidence that scoreBook began
       THIS CHAPTER'S OWN per-chapter processing — it must never be stamped
       for a chapter that hasn't reached that point in its own lifecycle yet.
       scoreBook re-scores the WHOLE book on every chapter-done event (so
       centroids incorporate all rendered audio), and sibling chapters of the
       same book can render concurrently — so a naive "stamp every chapter in
       `chapters`, every call" (the pre-fix behaviour) stamped chapters that
       were still mid-finalize: finalize-chapter-write.ts writes
       `<slug>.segments.json` BEFORE `<slug>.embeddings.json`, so a sibling
       chapter can look "eligible" (segments.json present, has a
       stochastic-voiced character) while its embeddings write genuinely
       hasn't landed yet — indistinguishable, at that instant, from a real
       embed failure.

       Stamp "attempted" iff EITHER:
       (a) this chapter is one of THIS call's justFinalized chapter(s) — the
           caller (generation.ts) only passes a chapter here once ITS OWN
           finalize-chapter-write has fully returned (segments AND, if
           applicable, embeddings already written or genuinely failed), so
           this is unambiguous positive evidence regardless of embed outcome;
       (b) this chapter's embeddings sibling is independently present on disk
           right now — a positive, unambiguous "this chapter's embed step
           succeeded" signal, true regardless of which chapter triggered this
           particular run. This is what lets a chapter whose OWN triggering
           call was coalesced away by a concurrently in-flight sibling run
           (see generation.ts's single-flight `scoringInFlight`) still pick
           up its attempted stamp on a LATER run, once its embeddings land.

       A chapter satisfying neither — segments.json present, embeddings.json
       absent, AND not this call's trigger — is still genuinely mid-finalize
       from this call's point of view, so it is correctly left unstamped;
       its own eventual finalize (or a later run observing its embeddings)
       will stamp it. */
    if (justFinalized.has(ch.slug) || embResult) {
      attemptedWrites.push({ slug: ch.slug, scoredTakeId: segTakeId, attempted: true });
    }

    if (segRead) segmentsReads.push({ segPath, file: segRead.file });

    if (!embResult) continue; // no embeddings sibling → skip this chapter

    const segFile = segRead?.joinable ? segRead.file : null;
    if (!segFile) continue;

    /* #4321 A6 — rows are scored only against the segments of their own take. A
       mismatch (stale or legacy embeddings, or a commit between the two reads) asks
       for no re-run: a persistent one would re-arm every pass. */
    if (embResult.takeId !== segTakeId) {
      console.warn(`[render-integrity] ${ch.slug}: embeddings and segments are of different takes; not scored`);
      continue;
    }

    // Build a lookup: segKey(characterId, sentenceIds) → SegmentsEntry
    const segsByKey = new Map<string, SegmentsEntry>();
    for (const seg of segFile.segments ?? []) {
      if (seg.characterId && Array.isArray(seg.sentenceIds)) {
        segsByKey.set(segKey(seg.characterId, seg.sentenceIds), seg);
      }
    }

    chapterData.push({
      id: ch.id,
      slug: ch.slug,
      scoredTakeId: segTakeId,
      embRows: embResult.rows,
      segsByKey,
      snapshots: segFile.characterSnapshots ?? {},
      modelKey: segFile.modelKey,
    });
  }

  await commitWrites(attemptedWrites);

  // No chapter data → nothing to do
  if (chapterData.length === 0) return { ...NO_TIERS, ...mismatchedSlugs() };

  // ── Phase 2: Gather anchor-eligible vectors per character ───────────────

  // Collect all character IDs and their configured engines (from characterSnapshots),
  // book-wide, first-chapter-wins — via the single shared implementation also used
  // by qa-report.ts (resolveConfiguredEngineByChar). Crucially, this is fed the
  // SAME chapter population qa-report.ts uses (every chapter loadSegmentsFiles
  // admits, regardless of embeddings availability; here the shared
  // isAdmittedSegmentsFile over Phase 1's own reads, so both filters see the
  // same bytes) — NOT this function's own `chapterData` (which Phase 1 already
  // filtered down to chapters with a READABLE embeddings sibling). A character's
  // configured engine is a rendering-configuration fact (what characterSnapshots
  // says), not an embeddings-availability fact; feeding the classifier a
  // differently-filtered list than qa-report.ts's would let "first chapter wins"
  // disagree between the two call sites whenever a character's first-ever
  // rendered chapter is missing its embeddings sibling (fs-51 PR #1433 round-2
  // review finding — see resolveConfiguredEngineByChar's own doc comment).
  const segmentsNames = (opts?.__testListSegmentsNames ?? listSegmentsFileNames)(root);
  const classificationSources = segmentsReads.flatMap(({ segPath, file }) =>
    file && isAdmittedSegmentsFile(segPath, segmentsNames, file) ? [file] : [],
  );
  const configuredEngineByChar = resolveConfiguredEngineByChar(classificationSources);
  // srv-36 audition-centroid redesign: cast.json is the only place evidence
  // quotes live, so it's read once here (best-effort — see readCastJson) and
  // threaded onto each character's Option-B voice info as `hint`, letting
  // auditionCentroid build a per-render pool of distinct evidence quotes
  // instead of one repeated canned line.
  /* #2040 — resolve a snapshot's characterId through the cast + the book's
     retired-id history (see `loadCastContext`), so a since-renamed character still gets its evidence
     quote (`hint`) and cloned-provenance check below instead of silently
     falling back to an undefined hint / `cloned: false` for a character that
     really does have both, just under its OLD id. */
  const { castResolver, bookLanguage } = await loadCastContext(bookDir);
  /* #3362 pass-4 fix (🟠D) — embedding rows carry the RAW segment
     characterId their synth request was made under (frozen at render time,
     see synthesise-chapter.ts); `stochasticChars`/`orderedChars`/
     `voiceInfoByChar` are keyed by whatever snapshot key that chapter's own
     `characterSnapshots` used (canonical AT THAT RENDER, since
     finalize-chapter-write #3370 — but never rewritten by a LATER
     retirement/merge). Earlier review passes resolved a row through a
     resolver rebuilt from the book's cast + cast-id-history — first the
     CURRENT state (pass 1: wrong once a character retires after rendering),
     then a per-chapter resolver still keyed off the CURRENT (mutable, live)
     history (pass 3: wrong again once that history changes after render —
     see pass-4's S4/S5/S6/S7/S8). Neither survives a later retirement,
     reject, or bridge, because neither is a record of what THIS render
     actually resolved. `resolveRowCharId` (above) instead reads the render's
     OWN resolution back off each row's matching segment — stamped once, at
     render time, by finalize-chapter-write.ts — so no per-chapter resolver
     is built here at all; the anchor-gathering loop and
     `scoreAndMergeCharacter` below both call `resolveRowCharId(seg, rawId,
     ownSnapshots)` directly against `cd.segsByKey`. */
  // Voice info for Option-B audition centroid (Task 10): voiceName + modelKey per char.
  const voiceInfoByChar = new Map<string, AuditionCharacter>();
  const { stampedByChar, runRenderedChars, defaultEngineFor, currentVoiceFor, isCurrentVoiceLine } =
    await createCurrentVoiceFacts({
      chapterData,
      configuredEngineByChar,
      castResolver,
      bookLanguage,
      justFinalized,
      runModelKey: opts?.runModelKey,
    });
  const matchedCurrentVoice = new Set<string>();
  for (const cd of chapterData) {
    for (const [charId, snap] of Object.entries(cd.snapshots)) {
      /* Collect voice info for Option-B. #3524: for a character with a current
         cast voice, the FIRST chapter (book order) whose snapshot
         `resolvedVoiceName` equals that voice wins, so a partial re-render
         after a voice change builds/keeps the audition from the new voice, not
         ch1's stale one. First-chapter-wins remains for (a) a character with no
         current voice known, and (b) a character whose lines are stamped in the
         current voice while no chapter snapshot names it. A character with a
         current voice and NO line in it never reaches the audition (see the
         character loop). */
      const currentVoice = currentVoiceFor(charId);
      const isCurrentVoiceMatch =
        currentVoice !== undefined && !matchedCurrentVoice.has(charId) && snap.resolvedVoiceName === currentVoice;
      if (
        (!voiceInfoByChar.has(charId) || isCurrentVoiceMatch) &&
        (snap.renderedEngine ?? snap.voiceEngine) &&
        snap.resolvedVoiceName &&
        STOCHASTIC_ENGINES.has((snap.renderedEngine ?? snap.voiceEngine)!)
      ) {
        if (isCurrentVoiceMatch) matchedCurrentVoice.add(charId);
        const engine = (snap.renderedEngine ?? snap.voiceEngine) as import('../../tts/model-keys.js').TtsEngine;
        // Render the Option-B audition under the SAME tier this character ACTUALLY
        // rendered in — NOT a hardcoded 0.6B. canonicalModelKeyForEngine returns a
        // Qwen request key VERBATIM, so the old 'qwen3-tts-0.6b' placeholder forced
        // EVERY too-thin/bimodal Qwen character's audition (K=12 full synths) onto the
        // 0.6B base: co-resident with a 1.7B render (8GB-card OOM), and embedded under
        // a model whose speaker space isn't comparable to the 1.7B-rendered anchors (a
        // corrupt centroid). Prefer the PER-CHARACTER stamp (elevate-only tier from
        // buildCharacterSnapshots) so an elevated Qwen char in a non-Qwen-default book
        // isn't under-tiered by the chapter run-default; fall back to the chapter-level
        // modelKey, then 0.6B for legacy segments with neither stamp.
        const renderKey: TtsModelKey = snap.renderedModelKey ?? snap.modelKey ?? cd.modelKey ?? 'qwen3-tts-0.6b';
        const modelKey = canonicalModelKeyForEngine(engine, renderKey);
        const castChar = castResolver.resolve(charId)?.character;
        voiceInfoByChar.set(charId, {
          voiceName: snap.resolvedVoiceName,
          modelKey,
          voice: {
            id: charId,
            // attributes may not be in the snapshot; fall back to empty
            attributes: snap.attributes,
          },
          hint: castChar ? buildHintFromCast(castChar) : undefined,
          /* #1951 — render the audition in the SAME language the chapter was
             rendered in. Spread so an unknown book language stays an absent
             key (no wire field → the voice's manifest language), never a
             guessed English. */
          ...(bookLanguage != null ? { language: bookLanguage } : {}),
          /* Tested against THIS character's rendering engine, not a hardcoded
             'qwen': provenance lives per-engine slot, and `resolveWireLanguage`
             only consults the flag for qwen anyway (coqui takes a BCP-47 code
             for every voice). FAIL-SAFE `hasClonedProvenance`, matching
             synthesise-chapter.ts's own `cloned` resolution — a malformed-but-
             real cloned slot must still read as cloned. Missing cast.json →
             false, i.e. today's behaviour. */
          cloned: castChar ? hasClonedProvenance(castChar, engine) : false,
        });
      }
    }
  }

  // Filter to stochastic characters only
  const stochasticChars = new Set<string>();
  for (const [charId, engine] of configuredEngineByChar) {
    if (STOCHASTIC_ENGINES.has(engine)) stochasticChars.add(charId);
  }

  // No stochastic characters → nothing to score
  if (stochasticChars.size === 0) return { ...NO_TIERS, ...mismatchedSlugs() };

  // Gather anchor-eligible vectors per character:
  // eligible iff: stochastic-configured AND per-segment renderedFallbackEngine unset/null
  // AND (#3524) for a character with a current cast.json voice, the line was
  // rendered in that voice — `baseVoiceName ?? voiceName ?? the chapter
  // snapshot's resolvedVoiceName`; a line whose voice is unknown is not an
  // anchor. A character with no current voice keeps today's unfiltered pool.
  const anchorVecsByChar = new Map<string, Float32Array[]>();
  // #3524 — characters with a current voice that have at least one rendered line in it.
  const hasCurrentVoiceLine = charsWithCurrentVoiceLine(chapterData, stochasticChars, isCurrentVoiceLine);
  // #3518 — the distinct render tiers of the anchors pooled above (`undefined` = an anchor of unknown tier).
  const anchorTiersByChar = new Map<string, Set<string | undefined>>();
  for (const charId of stochasticChars) {
    anchorVecsByChar.set(charId, []);
    anchorTiersByChar.set(charId, new Set());
  }

  for (const cd of chapterData) {
    for (const row of cd.embRows) {
      // #3362 pass-4 fix — look up the row's matching segment FIRST, then
      // resolve through its render-time stamp (falling back to the raw id —
      // see `resolveRowCharId`'s doc comment) before the
      // stochasticChars/anchorVecsByChar joins.
      const key = segKey(row.characterId, row.sentenceIds);
      const seg = cd.segsByKey.get(key);
      const rowCharId = resolveRowCharId(seg, row.characterId, cd.snapshots);
      if (rowCharId === undefined || !stochasticChars.has(rowCharId)) continue;

      // Anchor-eligible: no per-segment fallback (use the per-segment field,
      // NOT characterSnapshots.renderedFallbackEngine which over-excludes)
      const hasFallback = seg?.renderedFallbackEngine != null && seg.renderedFallbackEngine !== '';
      if (!hasFallback) {
        if (currentVoiceFor(rowCharId) !== undefined && !isCurrentVoiceLine(seg, cd.snapshots, rowCharId)) continue;
        anchorVecsByChar.get(rowCharId)!.push(row.vec);
        /* #3518, #4225 — an anchor's tier is its own segment's stamp: the tier that very line was
           synthesised at. An unstamped (legacy) segment is unknown and fails closed (no in-book
           stamp). Never inferred from the snapshot's or the chapter's keys. */
        anchorTiersByChar.get(rowCharId)!.add(seg?.renderedModelKey);
      }
    }
  }

  /* #3524 — the audition's voice comes from the cast, not from a chapter snapshot:
     a partial re-record leaves its chapter's last-wins snapshot on the OLD voice
     while the re-recorded lines are stamped NEW, so when any rendered line carries
     the current voice, the audition (and the #3676 re-audition's identity match)
     is built for it — in the current voice's engine and tier (the engine actually
     rendered, and the character's elevate-only Qwen tier), not the old snapshot's. */
  for (const charId of hasCurrentVoiceLine) {
    const info = voiceInfoByChar.get(charId);
    const currentVoice = currentVoiceFor(charId);
    const castChar = castResolver.resolve(charId)?.character;
    if (!info || currentVoice === undefined || !castChar) continue;
    const engine = currentCharacterEngine(castChar, defaultEngineFor(charId), bookLanguage);
    if (!engine) continue;
    /* Tier: a Qwen audition renders at the tier the render itself stamps — the
       character's elevate-only pin over the run key (for a character the run rendered),
       else the key of the snapshot that supplied the stamped engine, else the old snapshot's —
       via currentCastModelKey (the same formula buildCharacterSnapshots stamps), so a 1.7B
       pin is never auditioned on the 0.6B base (8 GB OOM; non-comparable speaker space). */
    const modelKey = currentCastModelKey(
      castChar,
      defaultEngineFor(charId),
      (runRenderedChars.has(charId) ? opts?.runModelKey : undefined) ?? stampedByChar.get(charId)?.modelKey ?? info.modelKey,
      bookLanguage,
    );
    if (!modelKey) continue;
    if (info.voiceName !== currentVoice || info.modelKey !== modelKey) {
      voiceInfoByChar.set(charId, {
        ...info,
        voiceName: currentVoice,
        modelKey,
        cloned: hasClonedProvenance(castChar, engine),
      });
    }
  }

  // ── Phase 3+4: resolve, persist, and score each character as it resolves ──
  // srv-36 hardening: interleaved instead of two separate batch phases, so
  // a cheap character's result is visible on disk immediately instead of
  // waiting for every character (including expensive too-thin ones) to
  // finish first. Cheap-first ordered so that's ALSO true in practice, not
  // just in theory (an expensive character sorting first in the old
  // first-chapter-appearance order would otherwise still delay the first
  // write for no reason).

  const centroidsMap: Record<string, CharacterCentroid> = (await readCentroids(bookDir)) ?? {};
  const pendingMap: Record<string, number> = (await readPendingAttempts(bookDir)) ?? {};
  const MAX_PENDING_ATTEMPTS = 3;

  /* #6716 — with no measured line there is nothing to compare: no reference, no audition
     and no marker. A marker an earlier pass saved for such a character is removed. */
  const measured = charsWithMeasuredLine(chapterData);
  const unfoundedMarkers = Object.values(centroidsMap).filter(
    (row) => row.noCurrentVoiceReference && !measured.has(row.characterId),
  );
  if (unfoundedMarkers.length > 0) {
    for (const row of unfoundedMarkers) delete centroidsMap[row.characterId];
    await writeCentroids(bookDir, Object.values(centroidsMap));
  }

  const orderedChars = Array.from(stochasticChars).filter((id) => measured.has(id)).sort((a, b) => {
    const aReady = (anchorVecsByChar.get(a)?.length ?? 0) >= CENTROID_MIN_N ? 0 : 1;
    const bReady = (anchorVecsByChar.get(b)?.length ?? 0) >= CENTROID_MIN_N ? 0 : 1;
    return aReady - bReady;
  });
  if (orderedChars.length === 0) return { ...NO_TIERS, ...mismatchedSlugs() };
  opts?.onRosterKnown?.(orderedChars.length);

  /** #3524 — for a character with a current cast voice, a row whose line voice is
   *  not that voice (unknown included) is written `inconclusive`, never scored
   *  against `ref` and not counted below.
   *
   *  Returns the number of `voice-mismatch` rows written for this character
   *  this call — accumulated by the caller into a run-total mismatch count
   *  (round-2 plan-review fix: `scoring_complete`'s `mismatchCount` must be
   *  a real count, not the hardcoded 0 an earlier draft shipped, which
   *  would have permanently logged a false "0 mismatches found" into the
   *  Activity feed via buildScoringCompleteEvent regardless of the actual
   *  result). */
  async function scoreAndMergeCharacter(charId: string, ref: CharacterReference): Promise<number> {
    const configuredEngine = configuredEngineByChar.get(charId) ?? '';
    const currentVoice = currentVoiceFor(charId);
    const writes: ScoringWrite[] = [];
    const mismatchesBySlug = new Map<string, number>();
    for (const cd of chapterData) {
      let mismatchCount = 0;
      const rowsForChar: VerdictRow[] = [];
      for (const row of cd.embRows) {
        // #3362 pass-4 fix — same segment-stamp identity resolution as the
        // anchor-gathering loop above; `charId` here is the snapshot key
        // `orderedChars` was built from (a chapter's own characterSnapshots
        // key at the time it rendered), not necessarily the character's
        // CURRENT cast id. The persisted row's own `characterId` is stamped
        // as this same `charId` — `deriveBookOutline`/qa-report.ts read this
        // field back to build their own roster/eligibility sets using the
        // identical per-segment stamp, so a differently-resolved id written
        // here would silently fail that later join.
        const key = segKey(row.characterId, row.sentenceIds);
        const seg = cd.segsByKey.get(key);
        if (resolveRowCharId(seg, row.characterId, cd.snapshots) !== charId) continue;
        const renderedFallback = seg?.renderedFallbackEngine ?? null;
        const renderedEngine = (renderedFallback != null && renderedFallback !== '') ? renderedFallback : configuredEngine;

        if (ref.referenceKind === 'too-short') {
          rowsForChar.push({
            characterId: charId, sentenceIds: row.sentenceIds, verdict: 'inconclusive',
            cosine: 0, severity: 'inconclusive', fixable: false,
            expectedEngine: configuredEngine, renderedEngine, referenceKind: 'too-short', windowed: false, chapterId: cd.id,
          });
          continue;
        }
        // #3524 — a line rendered under a voice the character no longer has is not
        // scored against the current-voice reference (unknown voice counts as old).
        // A fallback-engine line is stamped with the FALLBACK engine's voice — not a
        // voice choice (as in renderedSegmentVoices) — so it keeps scoring acoustically.
        if (
          currentVoice !== undefined &&
          (renderedFallback == null || renderedFallback === '') &&
          !isCurrentVoiceLine(seg, cd.snapshots, charId)
        ) {
          rowsForChar.push({
            characterId: charId, sentenceIds: row.sentenceIds, verdict: 'inconclusive',
            cosine: 0, severity: 'inconclusive', fixable: false,
            expectedEngine: configuredEngine, renderedEngine, referenceKind: ref.referenceKind, windowed: false, chapterId: cd.id,
          });
          continue;
        }
        const cosine = cosineToCentroid(Array.from(row.vec), ref.centroid);
        const { verdict, severity } = scoreSegment(cosine, ref, ASSUMED_DURATION_SEC);
        const fixable = verdict === 'voice-mismatch' && severity === 'severe' && STOCHASTIC_ENGINES.has(configuredEngine);
        if (verdict === 'voice-mismatch') mismatchCount++;
        rowsForChar.push({
          characterId: charId, sentenceIds: row.sentenceIds, verdict, cosine, severity, fixable,
          expectedEngine: configuredEngine, renderedEngine, referenceKind: ref.referenceKind, windowed: false, chapterId: cd.id,
        });
      }
      if (rowsForChar.length === 0) continue;
      writes.push({ slug: cd.slug, scoredTakeId: cd.scoredTakeId, verdicts: { characterId: charId, rows: rowsForChar } });
      mismatchesBySlug.set(cd.slug, mismatchCount);
    }
    // One short span per character, over that character's affected chapters (srv-36).
    const written = await commitWrites(writes);
    return [...written].reduce((total, slug) => total + (mismatchesBySlug.get(slug) ?? 0), 0);
  }

  let scoredCount = 0;
  let totalMismatches = 0;
  for (const charId of orderedChars) {
    const anchorVecs = anchorVecsByChar.get(charId)!;
    const persisted = centroidsMap[charId];

    /* #3524 — a character with a current voice but no line rendered in it yet
       gets no new reference (resolveCharacterReference would audition from, or
       persist an absorbing too-short row for, a voice it no longer has): it gets a
       `noCurrentVoiceReference` marker row instead (so it leaves `charactersPending`
       and is never reused as a reference), its pending entry is cleared, and every
       row is inconclusive. The next pass with a current-voice line rebuilds it. */
    if (currentVoiceFor(charId) !== undefined && !hasCurrentVoiceLine.has(charId)) {
      delete pendingMap[charId];
      centroidsMap[charId] = { characterId: charId, ...TOO_SHORT_REF, noCurrentVoiceReference: true };
      await writeCentroids(bookDir, Object.values(centroidsMap));
      totalMismatches += await scoreAndMergeCharacter(charId, TOO_SHORT_REF);
      scoredCount++;
      opts?.onCharacterScored?.(charId, scoredCount, orderedChars.length);
      continue;
    }

    const outcome = await resolveCharacterReference(
      anchorVecs,
      voiceInfoByChar.get(charId),
      persisted,
      currentVoiceFor(charId),
      inBookModelKeyOf(anchorTiersByChar.get(charId)!),
      { synthFn: opts?.__testSynthFn, embedFn: opts?.__testEmbedFn },
    );

    if (outcome.status === 'transient-failure') {
      const prior = pendingMap[charId] ?? 0;
      if (prior + 1 < MAX_PENDING_ATTEMPTS) {
        pendingMap[charId] = prior + 1;
        /* #3524 — a no-current-voice marker row would hide this mid-retry character
           from `charactersPending` (and the Resume affordance); the retry is not over. */
        if (persisted?.noCurrentVoiceReference) {
          delete centroidsMap[charId];
          await writeCentroids(bookDir, Object.values(centroidsMap));
        }
        continue; // genuinely unresolved this run — nothing written, retried next trigger
      }
      delete pendingMap[charId];
      const cappedRef = tooShortRefFor(voiceInfoByChar.get(charId));
      centroidsMap[charId] = { characterId: charId, ...cappedRef };
      await writeCentroids(bookDir, Object.values(centroidsMap));
      totalMismatches += await scoreAndMergeCharacter(charId, cappedRef);
      scoredCount++;
      opts?.onCharacterScored?.(charId, scoredCount, orderedChars.length);
      continue;
    }

    delete pendingMap[charId];
    centroidsMap[charId] = { characterId: charId, ...outcome.ref };
    await writeCentroids(bookDir, Object.values(centroidsMap));
    totalMismatches += await scoreAndMergeCharacter(charId, outcome.ref);
    scoredCount++;
    opts?.onCharacterScored?.(charId, scoredCount, orderedChars.length);
  }

  await writePendingAttempts(bookDir, pendingMap);

  const usedQwenTiers = { keep06: false, keep17: false };
  for (const info of voiceInfoByChar.values()) {
    if (info.modelKey === 'qwen3-tts-0.6b') usedQwenTiers.keep06 = true;
    if (info.modelKey === 'qwen3-tts-1.7b') usedQwenTiers.keep17 = true;
  }
  return { usedQwenTiers, mismatchCount: totalMismatches, ...mismatchedSlugs() };
}

