/**
 * srv-36 Option-B audition centroid (Task 10, redesigned per
 * docs/superpowers/specs/2026-07-07-srv36-audition-centroid-reference-design.md).
 *
 * When a character has too few in-book anchor vectors (too-thin) or a
 * bimodal distribution, we fall back to a blended reference: real anchor
 * embeddings (when trustworthy) topped up with new audition renders under
 * distinct evidence-quote text, embedded with ECAPA. Total render attempts
 * for a character — across the initial pool-fill AND the bimodal-safety
 * top-up below — never exceed AUDITION_POOL_TARGET_N + AUDITION_POOL_MARGIN.
 *
 * Injected `synthFn`/`embedFn` default to the real providers so the function
 * is unit-testable without a sidecar.
 */

import { selectTtsProvider, type TtsModelKey, type SynthesizeOutput } from '../../tts/index.js';
import { embedSegment } from '../../tts/embed-client.js';
import { SYNTH_CALL_TIMEOUT_MS } from '../../tts/synthesise-chapter.js';
import { buildSampleText, stripQuoteMarks } from '../../tts/voice-sample-cache.js';
import { buildCentroid } from './centroid.js';
import { MIN_DURATION_SEC } from './constants.js';
import { pcmDurationSec } from '../../tts/pcm.js';
import type { VoiceLike, CharacterHint } from '../../tts/voice-mapping.js';

// ── Exported constants ─────────────────────────────────────────────────────────

/** Target combined pool size (anchors + new audition renders) for the
 *  Option-B fallback. Decoupled from CENTROID_MIN_N (10, centroid.ts), which
 *  governs the in-book path — this pool is deliberately smaller since it's a
 *  synthetic backup, not a statistically rigorous sample. */
export const AUDITION_POOL_TARGET_N = 6;
/** Extra render attempts allowed above the bare deficit, to absorb
 *  duration-floor failures — restores the margin the old fixed K=12 provided. */
export const AUDITION_POOL_MARGIN = 2;
/** Per-render evidence-quote cap. Matches voice-sample-cache.ts's MAX_CHARS
 *  but is an intentionally separate constant — that module is untouched. */
const AUDITION_QUOTE_MAX_CHARS = 320;

/** #3711 — the per-call bound on a scoring sidecar call; `undefined` when the
 *  operator disabled the ceiling (`SIDECAR_CALL_TIMEOUT_MS=0`, which `AbortSignal.timeout`
 *  would otherwise turn into an immediate abort). */
function scoringCallSignal(): AbortSignal | undefined {
  return SYNTH_CALL_TIMEOUT_MS > 0 ? AbortSignal.timeout(SYNTH_CALL_TIMEOUT_MS) : undefined;
}

// ── Parameter types ───────────────────────────────────────────────────────────

/** Minimal voice info needed to render a character's audition sample. */
export interface AuditionCharacter {
  /** The voice name (resolved at render time, e.g. `qwen-<uuid>` or `af_sarah`). */
  voiceName: string;
  /** The TTS model key that drove this character's renders. */
  modelKey: TtsModelKey;
  /** A minimal VoiceLike so `buildSampleText` can construct the fallback text. */
  voice: VoiceLike;
  /** Optional hint carrying evidence quotes; absent = canned fallback text. */
  hint?: CharacterHint;
  /** #1951 — the BOOK's BCP-47 language, i.e. the language the chapter audio
   *  this reference is compared against was rendered in. Threaded for the same
   *  reason `modelKey` is (see the caller's renderKey comment in aggregate.ts):
   *  an audition rendered under different synth parameters than the chapter
   *  produces embeddings that aren't comparable to the in-book anchors. Absent
   *  when the book's language is genuinely unknown — that degrades to the
   *  voice's own manifest language, never to a guessed English. */
  language?: string;
  /** #1951 — true when this character's voice on the rendering engine is
   *  CLONED (`hasClonedProvenance`). Qwen-only in effect: a clone's manifest
   *  permanently says "English", so without this its audition renders English
   *  while the chapter renders German — a new source of false drift flags.
   *  See `SynthesizeInput.cloned`; `resolveWireLanguage` owns the per-engine
   *  decision, this only reports the fact. */
  cloned?: boolean;
}

/** Injection seams for unit tests (default to the real implementations). */
export interface AuditionCentroidOpts {
  /** Override the TTS synthesize fn (default: selectTtsProvider(modelKey).synthesize). */
  synthFn?: (input: {
    text: string;
    voiceName: string;
    modelKey: TtsModelKey;
    language?: string;
    cloned?: boolean;
  }) => Promise<SynthesizeOutput>;
  /** Override the embed fn (default: embedSegment). */
  embedFn?: (pcm: Buffer, sampleRate: number) => Promise<Float32Array>;
  /** Override the target pool size (default: AUDITION_POOL_TARGET_N). */
  targetN?: number;
  /** Override the render margin (default: AUDITION_POOL_MARGIN). */
  margin?: number;
  /** Real in-book anchor embeddings to blend into the pool before topping up
   *  with new renders. Callers pass these ONLY for a too-thin-origin
   *  fallback — a bimodal-origin fallback must pass `[]` (or omit), since
   *  the anchors are exactly the untrustworthy data causing the split. */
  existingAnchors?: Float32Array[];
}

// ── Duration helper ───────────────────────────────────────────────────────────

/** True when the PCM buffer is long enough to produce a reliable embedding. */
function isAboveFloor(pcm: Buffer, sampleRate: number): boolean {
  return pcmDurationSec(pcm.length, sampleRate) >= MIN_DURATION_SEC;
}

// ── Text pool ────────────────────────────────────────────────────────────────

/** Evidence quotes stripped, filtered, sorted longest-first, capped. Shared
 *  by the text-pool builder (below) and the per-slot retry (needs the same
 *  ordered list to pick "the next quote"). */
function cleanEvidenceQuotes(hint: CharacterHint | undefined): string[] {
  return (hint?.evidence ?? [])
    .map(stripQuoteMarks)
    .filter((s) => s.length > 0)
    .sort((a, b) => b.length - a.length)
    .map((s) => s.slice(0, AUDITION_QUOTE_MAX_CHARS));
}

/** Build a pool of up to `count` audition texts: distinct evidence quotes,
 *  cycling through them to fill `count` slots when there are fewer than
 *  `count` distinct quotes. Falls back to the canned buildSampleText line
 *  (repeated) only when there's no evidence at all. */
function buildAuditionTexts(
  voice: VoiceLike,
  hint: CharacterHint | undefined,
  cleaned: string[],
  count: number,
): string[] {
  if (cleaned.length === 0) {
    const canned = buildSampleText(voice, hint); // unchanged fallback
    return Array(count).fill(canned);
  }
  return Array.from({ length: count }, (_, i) => cleaned[i % cleaned.length]);
}

// ── Main function ────────────────────────────────────────────────────────────

/**
 * Build an Option-B centroid from a blended pool: real anchor embeddings
 * (when passed via `opts.existingAnchors`) topped up with new audition
 * renders, embedded, and combined via the trimmed-mean/bimodal-check
 * `buildCentroid`.
 *
 * Phase A: top up `existingAnchors` to `targetN` using up to `deficit +
 * margin` new renders (deficit = max(0, targetN - existingAnchors.length)),
 * stopping as soon as the pool reaches `targetN`.
 *
 * Phase B (only when anchors were blended AND the result comes back
 * bimodal): drop the anchors and top up the ALREADY-RENDERED synthetic set
 * to `targetN`, reusing the SAME shared render budget — never a second,
 * independent budget. The resulting synthetic-only pool is not itself
 * re-checked for bimodality (pre-existing limitation — see the design
 * spec's "Accepted limitation").
 *
 * Duration-floor handling (bounded, at-most-once retry per slot): if a
 * slot's PCM is under MIN_DURATION_SEC, retry once by appending the next
 * distinct evidence quote in the cycle; still under-floor (or no next
 * quote available) → the slot is skipped, not counted as a success.
 *
 * Returns null if synthesis or embedding throws (sidecar unavailable).
 *
 * @param character  Voice info for the character.
 * @param opts       Optional injection seams + pool-size overrides + anchors.
 */
export async function auditionCentroid(
  character: AuditionCharacter,
  opts?: AuditionCentroidOpts,
): Promise<{
  centroid: Float32Array;
  embeddings: Float32Array[];
  kind: 'audition' | 'too-short';
  /** A36 — true when the returned pool contains NO real in-book anchors:
   *  either Phase B ran (anchors dropped for a bimodal split) or Phase A
   *  started with zero anchors to begin with. The caller (aggregate.ts) uses
   *  this as the structural signal to apply the wider, synthetic-only-pool
   *  severity band (score.ts's SYNTHETIC_ONLY_CUTOFFS) instead of the normal
   *  percentile cutoffs. False when real anchors are blended into the pool. */
  syntheticOnly: boolean;
} | null> {
  const { voiceName, modelKey, voice, hint, language, cloned } = character;
  const targetN = opts?.targetN ?? AUDITION_POOL_TARGET_N;
  const margin = opts?.margin ?? AUDITION_POOL_MARGIN;
  const existingAnchors = opts?.existingAnchors ?? [];

  const synth =
    opts?.synthFn ??
    ((input: {
      text: string;
      voiceName: string;
      modelKey: TtsModelKey;
      language?: string;
      cloned?: boolean;
    }) =>
      /* #3711 — the scoring pass is a registered `scoring` job (a folder move is refused
         while it runs), so this sidecar call must be bounded: the same per-call ceiling
         a render uses. A timeout rejects, which the pool loops below already treat as
         "sidecar unavailable" (return null -- the existing non-terminal transient). */
      selectTtsProvider(input.modelKey).synthesize({
        ...input,
        signal: scoringCallSignal(),
      }));

  /* #1951 — every audition render carries the SAME language/cloned pair, so
     build it once. Spread (rather than passing `undefined`) so an absent book
     language stays an absent key on the wire: `resolveWireLanguage` short-
     circuits on `language == null`, which is exactly today's behaviour. */
  const langArgs = {
    ...(language != null ? { language } : {}),
    ...(cloned != null ? { cloned } : {}),
  };
  const embed =
    opts?.embedFn ??
    ((pcm: Buffer, sampleRate: number) =>
      /* #3711 — bounded like the synth call above; render's own embed calls are unchanged. */
      embedSegment(pcm, sampleRate, { signal: scoringCallSignal() }));

  /** One render+floor-retry+embed attempt. Returns the embedding on
   *  success, or `null` if the render never clears the floor. A throw from
   *  either the primary synth call or the embed call propagates (signals
   *  "sidecar unavailable, bail entirely"); a throw from the RETRY synth
   *  call is swallowed (keeps the original under-floor render). */
  async function renderAndEmbed(text: string, retryText: string | null): Promise<Float32Array | null> {
    const primary = await synth({ text, voiceName, modelKey, ...langArgs });
    let { pcm, sampleRate } = primary;

    if (!isAboveFloor(pcm, sampleRate) && retryText !== null) {
      try {
        const extended = await synth({ text: `${text} ${retryText}`, voiceName, modelKey, ...langArgs });
        pcm = extended.pcm;
        sampleRate = extended.sampleRate;
      } catch {
        // Retry failed — keep the original under-floor render.
      }
    }

    if (!isAboveFloor(pcm, sampleRate)) return null;
    return embed(pcm, sampleRate);
  }

  const cleaned = cleanEvidenceQuotes(hint);
  const globalBudget = targetN + margin;
  // Precomputed once so phase A and the phase B top-up draw from the SAME
  // cycle position rather than restarting it.
  const texts = buildAuditionTexts(voice, hint, cleaned, globalBudget);

  /** With a second quote to extend with, each under-floor clip costs a second
   *  `/synthesize` call (renderAndEmbed's retry), so an operator matching this
   *  line to the sidecar's own lines needs the call bound, not just the clips. */
  const retryNote = (clips: number): string =>
    cleaned.length > 1
      ? `; each under-length clip is retried once with a longer line, so up to ${2 * clips} /synthesize calls`
      : '';

  const newEmbeddings: Float32Array[] = [];
  let attemptsUsed = 0;

  // ── Phase A: top up existing anchors to the target pool size ───────────
  const deficit = Math.max(0, targetN - existingAnchors.length);
  const phaseAEnd = deficit + margin;
  if (existingAnchors.length < targetN) {
    const splitNote =
      existingAnchors.length > 0 ? `; ${globalBudget} in total if the blend with the book's lines splits` : '';
    console.log(
      `[render-integrity] speaker-check reference: rendering up to ${phaseAEnd} audition clip(s) of voice ${voiceName} on ${modelKey} (${existingAnchors.length} real anchor(s) from the book used${splitNote})${retryNote(existingAnchors.length > 0 ? globalBudget : phaseAEnd)}. This is the speaker check's own reference, not a repair.`,
    );
  }
  try {
    while (attemptsUsed < phaseAEnd && existingAnchors.length + newEmbeddings.length < targetN) {
      const i = attemptsUsed;
      const retryText = cleaned.length > 1 ? cleaned[(i + 1) % cleaned.length] : null;
      const vec = await renderAndEmbed(texts[i], retryText);
      attemptsUsed++;
      if (vec) newEmbeddings.push(vec);
    }
  } catch {
    return null; // sidecar unavailable
  }

  const combinedPool = [...existingAnchors, ...newEmbeddings];
  const result = buildCentroid(combinedPool, { minN: targetN });

  if (result.kind === 'too-thin') {
    return { centroid: result.centroid, embeddings: combinedPool, kind: 'too-short', syntheticOnly: existingAnchors.length === 0 };
  }

  if (!(result.bimodal && existingAnchors.length > 0)) {
    return { centroid: result.centroid, embeddings: combinedPool, kind: 'audition', syntheticOnly: existingAnchors.length === 0 };
  }

  // ── Phase B: bimodal safety check on the blended pool ──────────────────
  // Anchors are the untrustworthy data causing the split — drop them and
  // top up the ALREADY-RENDERED synthetic set, within the SAME shared
  // render budget (attemptsUsed carries over; never a second, independent
  // budget stacked on top of phase A's).
  if (existingAnchors.length >= targetN) {
    console.log(
      `[render-integrity] speaker-check reference: rendering up to ${globalBudget} audition clip(s) of voice ${voiceName} on ${modelKey} (the ${existingAnchors.length} real anchor(s) in the book split two ways)${retryNote(globalBudget)}. This is the speaker check's own reference, not a repair.`,
    );
  }
  try {
    while (attemptsUsed < globalBudget && newEmbeddings.length < targetN) {
      const i = attemptsUsed;
      const retryText = cleaned.length > 1 ? cleaned[(i + 1) % cleaned.length] : null;
      const vec = await renderAndEmbed(texts[i], retryText);
      attemptsUsed++;
      if (vec) newEmbeddings.push(vec);
    }
  } catch {
    return null;
  }

  // The synthetic-only pool is used as-is — not re-checked for its own
  // bimodality (pre-existing limitation; this check exists only for the
  // anchors+synthetic mixing failure mode this redesign introduces).
  const fallback = buildCentroid(newEmbeddings, { minN: targetN });
  if (fallback.kind === 'too-thin') {
    return { centroid: fallback.centroid, embeddings: newEmbeddings, kind: 'too-short', syntheticOnly: true };
  }
  return { centroid: fallback.centroid, embeddings: newEmbeddings, kind: 'audition', syntheticOnly: true };
}
