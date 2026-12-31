import type { SentenceOutput } from '../../handoff/schemas.js';
import type { AlignedSentence, AlignmentResult } from './aligner.js';
import type { DecisionBucket, EngineReport, LanguageConventions, SpanEvidence } from './types.js';
import {
  isPunctuatedCloser,
  opensStraightSingle,
  usesStraightSingleQuotes,
} from './straight-single.js';
import { NARRATOR_CHARACTER_IDS } from '../narrator-identity.js';
import { stripAudioTagsKeepingLines } from '../../parsers/audio-tags.js';

/* Task 7 (spec §5.3). The cross-examiner: replays the model's per-sentence
   attribution against the structural evidence Tasks 4-6 derived (tag-name /
   tag-pronoun / alternation / unanchored speech, plus tag/narration spans),
   and replaces the model's self-reported confidence with a DERIVED one on
   EVERY sentence. Pure: no I/O, no model calls.

   Two hard invariants (spec §5.3): a speaker the model picked from the cast is
   never replaced by a speech tag (#6492) — on disagreement it is kept and
   flagged; the tag fills the speaker only when the model named the narrator, an
   unknown bucket or nobody in the cast. And a continuation sentence inside a
   speech span (no leading dash/quote of its own) is classified as speech, not
   narration, because it inherits the SPAN's evidence rather than being
   re-classified from its own bare text (the old `isSpokenLine` trap this
   replaces).

   All confidence values are derived; the ordering below (not the exact
   numbers) is the contract — tunable in this one block. */
export const CONFIDENCE = {
  TAG_CONFIRM: 0.95,
  TAG_CORRECT: 0.9,
  TAG_SPAN: 0.9,
  PRONOUN_CONFIRM: 0.85,
  PRONOUN_CORRECT: 0.8,
  PRONOUN_KEEP_FLAG: 0.6,
  TAG_KEEP_FLAG: 0.6,
  TAG_WEAK_KEEP_FLAG: 0.6,
  ALT_CONFIRM: 0.8,
  ALT_CORRECT_FLAG: 0.7,
  ALT_KEEP_FLAG: 0.6,
  UNANCH_NAMED_FLAG: 0.65,
  UNANCH_NARR_FLAG: 0.5,
  LUMPED_FLAG: 0.65,
  NARRATION_CONFIRM: 0.95,
  NARRATION_DEMOTE: 0.9,
  UNALIGNED_CAP: 0.74,
} as const;

const NARRATOR_ID = 'narrator';

export interface CrossExamineResult {
  /** new array, corrected ids + derived confidence */
  sentences: SentenceOutput[];
  /** indexes into sentences[] */
  flags: Array<{ index: number; reason: string }>;
  /** one entry per output sentence, index-aligned to sentences[] */
  reasons: Array<{ index: number; reason: string; bucket: DecisionBucket }>;
  report: EngineReport;
}

export interface CrossExamineOpts {
  rosterIds: Set<string>;
  /** MALE_BUCKET_ID / FEMALE_BUCKET_ID from fold-minor-cast.ts */
  unknownBucketIds: Set<string>;
  /** default 80: below → flagOnly (no corrections) */
  alignmentFloorPct: number;
  /** #2253 — the language's paragraph-start dialogue marker, threaded from the
      `LanguageConventions` the caller already resolved. `null`/absent for
      quote-only languages (en/de/ja/zh) and disables the convention invariant
      entirely. MUST NOT carry the `g` flag: `.test()` on a global regex is
      stateful via `lastIndex` and would alternate true/false across calls. */
  dialogueOpen?: RegExp | null;
  /** #6303 — set when lines still break inside this chapter's paragraphs. */
  wrapped?: WrappedLines;
}

/** #6303 — what `provesNarrator` needs in a chapter whose lines break inside
    paragraphs: the text the spans were cut from, and its quotation marks. */
export interface WrappedLines {
  body: string;
  conventions: LanguageConventions;
}

type Bucket = 'confirmed' | 'corrected' | 'flagged' | 'unresolved' | 'lumped';

interface Decision {
  characterId: string;
  confidence: number;
  reason: string;
  bucket: Bucket;
  flagged: boolean;
}

function modelConfidence(s: SentenceOutput): number {
  return s.confidence ?? 1;
}

function isNarratorOrUnknown(id: string, opts: CrossExamineOpts): boolean {
  return NARRATOR_CHARACTER_IDS.includes(id) || opts.unknownBucketIds.has(id);
}

/** The chapter-wide flag-only fallback (§5.2): below the alignment floor,
    NOTHING is corrected — every sentence passes through with its model id
    unchanged, confidence capped like an unaligned sentence would be. */
function flagOnlyDecision(as: AlignedSentence): Decision {
  return {
    characterId: as.sentence.characterId,
    confidence: Math.min(modelConfidence(as.sentence), CONFIDENCE.UNALIGNED_CAP),
    reason: 'flag-only-floor',
    bucket: 'unresolved',
    flagged: true,
  };
}

/** `unanchored` speech (no `speaker` on the span — windows.ts never stamps
    `source: 'unanchored'`, it just leaves `speaker` undefined). */
function decideUnanchoredSpeech(modelId: string, opts: CrossExamineOpts): Decision {
  const named = opts.rosterIds.has(modelId) && !isNarratorOrUnknown(modelId, opts);
  return named
    ? {
        characterId: modelId,
        confidence: CONFIDENCE.UNANCH_NAMED_FLAG,
        reason: `unanchored-named:${modelId}`,
        bucket: 'unresolved',
        flagged: true,
      }
    : {
        characterId: modelId,
        confidence: CONFIDENCE.UNANCH_NARR_FLAG,
        reason: 'unanchored-narrator',
        bucket: 'unresolved',
        flagged: true,
      };
}

/** A speech span WITH speaker evidence — the `tag-name` / `tag-pronoun` /
    `alternation` rows. On disagreement a `tag-name` only fills a missing
    speaker (#6492): a cast member the model named is kept and flagged, because
    a tag can be read as naming somebody else ("said Tom's sister Mara"). A WEAK
    `tag-name` (Wave 3 A2) does not even fill. */
function decideAnchoredSpeech(modelId: string, span: SpanEvidence, opts: CrossExamineOpts): Decision {
  const { characterId: x, source } = span.speaker!;

  switch (source) {
    case 'tag-name':
      if (modelId === x) {
        return { characterId: x, confidence: CONFIDENCE.TAG_CONFIRM, reason: `tag-confirm:${x}`, bucket: 'confirmed', flagged: false };
      }
      // A WEAK tag (beat-only quote-gap, Wave 3) is contestable: on model
      // disagreement keep the model id and flag, mirroring pronoun-keep-flag —
      // do NOT force-correct to a plausible-but-unauthoritative beat attribution.
      if (span.speaker!.strength === 'weak') {
        return {
          characterId: modelId,
          confidence: CONFIDENCE.TAG_WEAK_KEEP_FLAG,
          reason: `tag-weak-keep-flag:${modelId}-vs-${x}`,
          bucket: 'flagged',
          flagged: true,
        };
      }
      if (opts.rosterIds.has(modelId) && !isNarratorOrUnknown(modelId, opts)) {
        return {
          characterId: modelId,
          confidence: CONFIDENCE.TAG_KEEP_FLAG,
          reason: `tag-keep-flag:${modelId}-vs-${x}`,
          bucket: 'flagged',
          flagged: true,
        };
      }
      return { characterId: x, confidence: CONFIDENCE.TAG_CORRECT, reason: `tag-correct:${x}`, bucket: 'corrected', flagged: false };

    case 'tag-pronoun':
      if (modelId === x) {
        return { characterId: x, confidence: CONFIDENCE.PRONOUN_CONFIRM, reason: `pronoun-confirm:${x}`, bucket: 'confirmed', flagged: false };
      }
      if (isNarratorOrUnknown(modelId, opts)) {
        return { characterId: x, confidence: CONFIDENCE.PRONOUN_CORRECT, reason: `pronoun-correct:${x}`, bucket: 'corrected', flagged: false };
      }
      return {
        characterId: modelId,
        confidence: CONFIDENCE.PRONOUN_KEEP_FLAG,
        reason: `pronoun-keep-flag:${modelId}-vs-${x}`,
        bucket: 'flagged',
        flagged: true,
      };

    case 'alternation':
      if (modelId === x) {
        return { characterId: x, confidence: CONFIDENCE.ALT_CONFIRM, reason: `alt-confirm:${x}`, bucket: 'confirmed', flagged: false };
      }
      if (isNarratorOrUnknown(modelId, opts)) {
        return { characterId: x, confidence: CONFIDENCE.ALT_CORRECT_FLAG, reason: `alt-correct-flag:${x}`, bucket: 'corrected', flagged: true };
      }
      return {
        characterId: modelId,
        confidence: CONFIDENCE.ALT_KEEP_FLAG,
        reason: `alt-keep-flag:${modelId}-vs-${x}`,
        bucket: 'flagged',
        flagged: true,
      };

    case 'unanchored':
      // Defensive: `unanchored` IS a real EvidenceSource member, but windows.ts
      // never actually stamps it when `speaker` is set (it just leaves
      // `speaker` undefined instead — see decideUnanchoredSpeech above). That
      // invariant is enforced two files away with no local guard here. Never
      // auto-correct on evidence this function doesn't recognise: keep the
      // model's id and flag it, so a future regression surfaces as a review
      // stop instead of a silently fabricated correction.
      return {
        characterId: modelId,
        confidence: CONFIDENCE.ALT_KEEP_FLAG,
        reason: 'unexpected-source:unanchored',
        bucket: 'flagged',
        flagged: true,
      };

    default: {
      // Compile-time tripwire: EvidenceSource has exactly 4 members, all
      // cased above, so `source` is `never` here. If the union ever grows a
      // 5th member without a matching `case`, this line fails to compile —
      // forcing a conscious decision instead of a silent fallthrough — while
      // still returning the same safe keep+flag default at runtime.
      const _exhaustive: never = source;
      return {
        characterId: modelId,
        confidence: CONFIDENCE.ALT_KEEP_FLAG,
        reason: `unexpected-source:${String(_exhaustive)}`,
        bucket: 'flagged',
        flagged: true,
      };
    }
  }
}

/** #2253 — the dialogue-convention invariant.

    A sentence that OPENS with the language's dialogue marker is speech by that
    language's own convention. Structural evidence to the contrary means the
    parser failed to segment a merged paragraph (#2254) — not that the line is
    narration. The engine must not assert a speaker it cannot support, but it
    must also not assert `narrator`, which is exactly as strong a claim.

    Deliberately NOT a length heuristic: tag-span size predicts nothing (three
    chapters of the reference book carry 4,767-6,968-char tag spans and produce
    ZERO mis-voiced lines). This asks whether the text declares its own type.

    Limit worth knowing: this reads the MODEL's sentence text. A victim whose
    model output dropped the leading dash is not recovered. */
function isConventionDialogue(as: AlignedSentence, opts: CrossExamineOpts): boolean {
  const text = stripAudioTagsKeepingLines(as.sentence.text ?? '');
  return opts.dialogueOpen != null && opts.dialogueOpen.test(text);
}

/** #2253 — the convention rescue applies only when there is a real speaker to
    KEEP. `narrator` and the unknown-gender buckets are not speakers, and an id
    absent from the roster is one `reconcileSentenceCharacterIds` will demote
    downstream anyway — keeping it rescues nothing and inflates `demotedCount`
    toward the hard attribution-drift abort. Mirrors `decideUnanchoredSpeech`'s
    test at :101. BOTH call sites must ask this same question: asking it
    differently made the same input decide differently either side of the
    alignment floor. */
function isConventionRescue(as: AlignedSentence, opts: CrossExamineOpts): boolean {
  if (as.cutNarration) return false;
  const id = as.sentence.characterId;
  return isConventionDialogue(as, opts) && opts.rosterIds.has(id) && !isNarratorOrUnknown(id, opts);
}

/** Keep the model's speaker and flag it below the review UI's 0.75 highlight
    threshold. This FLAGS, it does not ATTRIBUTE — the kept speaker may still be
    wrong, and is surfaced as uncertain rather than asserted. */
function decideConventionDialogue(modelId: string): Decision {
  return {
    characterId: modelId,
    confidence: CONFIDENCE.TAG_WEAK_KEEP_FLAG,
    reason: `dash-line-keep-flag:${modelId}`,
    bucket: 'flagged',
    flagged: true,
  };
}

/* #6321 — one look per chapter: the object is shared by all its sentences. */
const straightSingleChapters = new WeakMap<WrappedLines, boolean>();
function printsStraightSingle(wrapped: WrappedLines): boolean {
  let known = straightSingleChapters.get(wrapped);
  if (known === undefined) {
    known = wrapped.conventions.language === 'en' && usesStraightSingleQuotes(wrapped.body);
    straightSingleChapters.set(wrapped, known);
  }
  return known;
}

/* A straight `'` that opens a quotation or closes one behind punctuation. */
function holdsStraightSingleMark(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (opensStraightSingle(text, i) || isPunctuatedCloser(text, i)) return true;
  }
  return false;
}

/* An apostrophe is no quotation mark: `’` counts only where no letter follows. */
function holdsQuoteMark(text: string, conv: LanguageConventions): boolean {
  const marks = [...conv.quotePairs, ...conv.secondaryQuotePairs].flat();
  return marks.some((mark) => {
    for (let at = text.indexOf(mark); at >= 0; at = text.indexOf(mark, at + 1)) {
      if (mark !== '’' || !/\p{L}/u.test(text[at + 1] ?? '')) return true;
    }
    return false;
  });
}

/** Whether a sentence without a speech span is the narrator's by the structure.

    #6303 — in a chapter with wrapped lines it is not by default: a quotation that runs
    over a line end never closes on its line, so its text reads as narration, or joins
    the tag beside it (`was quite dark,” said Marlow.`). There only a tag that holds no
    stray quotation mark still proves it, because it stands beside a closed quotation.

    #6321 — nor on a line whose straight single quotation was not read. */
export function provesNarrator(as: AlignedSentence, wrapped: WrappedLines | undefined): boolean {
  if (as.spans.some((s) => s.maybeSpeech)) return false;
  if (!wrapped) return true;
  const straightSingle = printsStraightSingle(wrapped);
  return as.spans.some((s) => {
    if (s.kind !== 'tag') return false;
    const text = wrapped.body.slice(s.start, s.end);
    return (
      !holdsQuoteMark(text, wrapped.conventions) &&
      !(straightSingle && holdsStraightSingleMark(text))
    );
  });
}

/** #6303, #6321 — unproven, and there is a speaker to keep. An id outside the roster is
    demoted downstream anyway (see `isConventionRescue`). */
function isUnproven(as: AlignedSentence, opts: CrossExamineOpts): boolean {
  const id = as.sentence.characterId;
  return (
    !provesNarrator(as, opts.wrapped) &&
    !NARRATOR_CHARACTER_IDS.includes(id) &&
    (opts.rosterIds.has(id) || opts.unknownBucketIds.has(id))
  );
}

/** Same standing as unanchored speech: the model named someone, nothing confirms it. */
function decideUnproven(modelId: string, opts: CrossExamineOpts): Decision {
  const why = opts.wrapped ? 'wrapped-unproven' : 'single-unproven';
  return {
    characterId: modelId,
    confidence: CONFIDENCE.UNANCH_NAMED_FLAG,
    reason: `${why}:${modelId}`,
    bucket: 'unresolved',
    flagged: true,
  };
}

/** A sentence whose only aligned spans are `tag` (a beat/tag clause itself,
    e.g. "сказал Антон") — never `speech`. The tag/beat text is narrator
    voice, not the character's: demote (Wave A rule, kept), no block-clamp
    (that footnote is scoped to the pure-narration row below). Spec §5.3 row 3
    is a single unconditional line — tag/beat span -> narrator @ TAG_SPAN —
    with no separate confirm sub-case for a model that already said narrator. */
function decideTagSpanOnly(): Decision {
  return { characterId: NARRATOR_ID, confidence: CONFIDENCE.TAG_SPAN, reason: 'tag-span-narrator', bucket: 'corrected', flagged: false };
}

/** A sentence whose only aligned spans are pure `narration` (no `speech`,
    no `tag`). Demote-only, Wave A rule — but the FIRST sentence of a
    contiguous demoted run is clamped to <=0.5 and flagged so the low-
    confidence navigator still gets one review stop per block (mirrors
    `applyNarratorDefault`'s `clampedThisRun`, replicated here via
    structural evidence instead of the old `isSpokenLine` text heuristic).
    An already-narrator sentence neither breaks nor extends the run,
    matching the old code's exact behaviour. */
function decideNarrationOnly(modelId: string, block: { active: boolean }): Decision {
  if (NARRATOR_CHARACTER_IDS.includes(modelId)) {
    return { characterId: NARRATOR_ID, confidence: CONFIDENCE.NARRATION_CONFIRM, reason: 'narration-confirm', bucket: 'confirmed', flagged: false };
  }
  if (!block.active) {
    block.active = true;
    return {
      characterId: NARRATOR_ID,
      confidence: Math.min(CONFIDENCE.NARRATION_DEMOTE, 0.5),
      reason: 'narration-demote:first',
      bucket: 'corrected',
      flagged: true,
    };
  }
  return { characterId: NARRATOR_ID, confidence: CONFIDENCE.NARRATION_DEMOTE, reason: 'narration-demote', bucket: 'corrected', flagged: false };
}

/** Resolve exactly one §5.3 matrix row for a single aligned sentence.
    `block` tracks the pure-narration demote run across the whole chapter;
    every other path (speech of any kind, tag-span, lumped, unaligned)
    resets it — only two consecutive narration-only sentences are ever "the
    same block". */
function decideSentence(as: AlignedSentence, opts: CrossExamineOpts, block: { active: boolean }): Decision {
  const modelId = as.sentence.characterId;

  if (as.spans.length === 0) {
    block.active = false;
    return {
      characterId: modelId,
      confidence: Math.min(modelConfidence(as.sentence), CONFIDENCE.UNALIGNED_CAP),
      reason: 'unaligned',
      bucket: 'unresolved',
      flagged: true,
    };
  }

  if (as.lumped) {
    block.active = false;
    // A reattribute-only engine cannot un-lump; retagging the whole entry
    // to the speaker would voice the tag words. Keep the model id, flag.
    return { characterId: modelId, confidence: CONFIDENCE.LUMPED_FLAG, reason: 'lumped', bucket: 'lumped', flagged: true };
  }

  const speechSpan = as.spans.find((s) => s.kind === 'speech');
  if (speechSpan) {
    block.active = false;
    return speechSpan.speaker ? decideAnchoredSpeech(modelId, speechSpan, opts) : decideUnanchoredSpeech(modelId, opts);
  }

  /* #2253 — before EITHER demote route. Placed above the tag branch (not
     inside decideTagSpanOnly) so it also covers decideNarrationOnly below:
     "no speech span => narrator" has two producers, and guarding only one
     reroutes traffic instead of fixing the outcome. */
  if (isConventionRescue(as, opts)) {
    block.active = false;
    return decideConventionDialogue(modelId);
  }

  if (isUnproven(as, opts)) {
    block.active = false;
    return decideUnproven(modelId, opts);
  }

  if (as.spans.some((s) => s.kind === 'tag')) {
    block.active = false;
    return decideTagSpanOnly();
  }

  return decideNarrationOnly(modelId, block);
}

/** A pure-narration aligned sentence (spans present, no speech, not lumped) is
    narrator voice on its own structural evidence — so this ONE demote is safe
    to apply even below the alignment floor, where every other correction is
    suppressed as unreliable. */
function isPureNarrationAligned(as: AlignedSentence): boolean {
  return as.spans.length > 0 && !as.lumped && !as.spans.some((s) => s.kind === 'speech');
}

/** Cross-examine every aligned sentence against its structural evidence.
    Below the alignment floor, correction is disabled chapter-wide (§5.2) —
    every sentence gets the flag-only pass-through, never a correction. */
export function crossExamine(alignment: AlignmentResult, opts: CrossExamineOpts): CrossExamineResult {
  const flagOnly = alignment.alignedPct < opts.alignmentFloorPct;
  const report: EngineReport = {
    language: null,
    alignedPct: alignment.alignedPct,
    confirmed: 0,
    corrected: 0,
    flagged: 0,
    unresolved: 0,
    lumped: 0,
    escalated: 0,
    escalationAccepted: 0,
    flagOnly,
  };

  const sentences: SentenceOutput[] = [];
  const flags: Array<{ index: number; reason: string }> = [];
  const reasons: CrossExamineResult['reasons'] = [];
  const block = { active: false };

  alignment.aligned.forEach((as, index) => {
    let decision: Decision;
    if (flagOnly) {
      // Suppress corrections below the floor EXCEPT the high-precision
      // pure-narration demote, which doesn't depend on the (unreliable)
      // window/alternation picture.
      /* #2253 — the third conjunct. Without it the defect survives intact
         below the floor, and no chapter of the reference corpus is below the
         floor, so no corpus measurement would ever show it. */
      if (
        isPureNarrationAligned(as) &&
        as.sentence.characterId !== NARRATOR_ID &&
        !isConventionRescue(as, opts) &&
        !isUnproven(as, opts)
      ) {
        decision = decideNarrationOnly(as.sentence.characterId, block);
      } else {
        block.active = false;
        decision = flagOnlyDecision(as);
      }
    } else {
      decision = decideSentence(as, opts, block);
    }
    report[decision.bucket] += 1;
    if (decision.flagged) flags.push({ index, reason: decision.reason });
    // #1984 D18 — the question is whether this decision OVERWROTE the id, not
    // whether the bucket is 'corrected': decideNarrationOnly can re-affirm a
    // sentence already narrator (a 'corrected' verdict with no actual change),
    // and a non-'corrected' bucket is not a guarantee the id is unchanged.
    const overwritten = decision.characterId !== as.sentence.characterId;
    const { priorCharacterId: _stalePrior, ...base } = as.sentence;
    sentences.push({
      ...base,
      characterId: decision.characterId,
      confidence: decision.confidence,
      ...(overwritten ? { priorCharacterId: as.sentence.characterId } : {}),
    });
    reasons.push({ index: reasons.length, reason: decision.reason, bucket: decision.bucket });
  });

  return { sentences, flags, reasons, report };
}
