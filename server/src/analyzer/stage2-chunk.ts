/* Stage-2 large-chapter chunking (#528).

   Stage-2 attribution emits one JSON entry per sentence, so its OUTPUT scales
   with chapter size. A very large chapter (The Drowning Bell ch19 = 507 sentences)
   needs ~15–20K output tokens — past the model's output cap — so the response
   is truncated mid-JSON, fails to parse, and the call throws. The engines now
   surface that as `AnalyzerTruncatedError` (see errors.ts); this module is the
   layer that ACTS on it: it splits an over-budget chapter into paragraph-bounded
   sub-bodies, attributes each under the cap, and stitches the result back into
   the single-call shape so everything downstream (fold / reconcile / persist) is
   unaffected.

   Two safety nets compose:
     - PRE-EMPTIVE split: bodies over `charBudget` are split up front, so the
       common over-size chapter never even attempts a doomed single call.
     - ADAPTIVE re-split: if a chunk STILL truncates (a dense chunk, or a model
       with a smaller cap than assumed), the offending span is split again —
       so it self-tunes to whatever the real cap is, regardless of engine.

   A chapter that already fits the budget runs the existing single guarded call
   unchanged (byte-identical behaviour — the overwhelming majority of chapters).

   Purity: no I/O, no model calls, no prompt building. The actual call is
   injected via `callForBody`, mirroring stage2-coverage.ts / roster-coverage.ts. */

import type { SentenceOutput } from '../handoff/schemas.js';
import type { EngineReport, LanguageConventions } from './dialogue-structure/types.js';
import {
  AnalysisAbortedError,
  AnalyzerTruncatedError,
  TargetInputOverBudgetError,
  targetInputTooLargeOr,
} from './errors.js';
import {
  isNarratedQuotesBreach,
  narratedQuotesShare,
  type NarratedQuotesShare,
} from './stage2-quoted-speech.js';
import { configValue } from '../config/resolver.js';
import { cloudBodyCharBudget, cloudBodyCharBudgetForCap, outputAwareBodyCharCap } from './token-budget.js';
import type { EngineCapacity } from './capacity.js';
import { SENTENCE_SPLIT_RE } from './sentence-split-re.js';
import {
  runStage2WithCoverageGuard,
  validateStage2Coverage,
  hasAttributableContent,
  attributableWordCount,
  STAGE2_MIN_EVALUABLE_WORDS,
  type Stage2CoverageThresholds,
  type Stage2CoverageVerdict,
} from './stage2-coverage.js';

/* Per-chunk character budget. Stage-2 output is roughly the chapter prose
   re-emitted as JSON (text copied verbatim) plus structural overhead, so the
   output tokens land in the same order of magnitude as the input chars. 9000
   chars keeps a chunk's expected output comfortably under the 8192-token
   default cap with headroom for the splitting overhead. Tunable via env. */
export const DEFAULT_STAGE2_CHUNK_CHAR_BUDGET = 9000;

/* Size the per-chunk input budget so the output has room inside the model's
   context window. Stage-2 output ≈ the chapter prose re-emitted as JSON, so
   input + output land in the same order of magnitude and SHARE the num_ctx
   window — a fat input chunk starves the output and truncates (the 2026-06-14
   qwen3.5:4b report: a 9000-char chunk overflowed because its real window is
   smaller than the requested num_ctx). For local engines, derive a budget from
   num_ctx (~2 chars/token, ~30% of the window reserved for input so most is
   left for output + prompt) and take the MIN with the configured value — this
   only ever LOWERS the budget, never raises it past the safe default. Cloud
   engines keep the configured budget unchanged. A residual truncation is still
   caught by the sentence-split fallback in runStage2ChapterChunked. */
export function stage2ChunkBudgetForEngine(
  configured: number,
  numCtxTokens: number,
  engine: 'gemini' | 'local',
  localInputFraction = 0.3, // OPTIONAL: existing 3-arg callers/tests keep the prior 0.3 behavior
): number {
  if (engine !== 'local') return configured;
  const numCtxDerived = Math.floor(numCtxTokens * 2 * localInputFraction);
  return Math.max(1000, Math.min(configured, numCtxDerived));
}

/* `reserveOutput` false: the escalation call keeps the plain budget (its answer is a few line assignments). */
export function resolveStage2ChunkCharBudget(capacity: EngineCapacity | undefined, body?: string, reserveOutput = true): number {
  const configured = configValue<number>('analyzer.stage2.chunkCharBudget');
  if (capacity?.family !== 'context') {
    // Request-cap family (and an omitted capacity): min(configured, token-cap-derived).
    return Math.min(configured, cloudBodyCharBudget(body ?? '', 0, 0, capacity?.perRequestInputCap));
  }
  const fractionBudget = stage2ChunkBudgetForEngine(
    configured,
    capacity.contextTokens,
    'local',
    configValue<number>('analyzer.stage2.localInputFraction'),
  );
  /* #5801 x #5625 — a clamped window is a known-small one: stage 2's answer (~3x its body's tokens) needs the
     same output reserve a small fallback target gets, so the primary sizes exactly as that target would. An
     unclamped primary is unreserved, as before. */
  const contextBudget = capacity.clampedFromNative && reserveOutput
    ? Math.min(fractionBudget, outputAwareBodyCharCap(capacity.contextTokens) ?? Number.MAX_SAFE_INTEGER)
    : fractionBudget;
  if (capacity.perRequestInputCap === undefined) return contextBudget;
  return Math.min(contextBudget, cloudBodyCharBudgetForCap(capacity.perRequestInputCap, body ?? ''));
}

/* A fragment must be short in CHARS too, not only in words: a chunk can be
   char-LARGE yet normalise to few words (a long run with no word breaks — e.g. a
   synthetic single-token blob, or an unusual glyph run). Merging such a chunk
   would bloat a neighbour and defeat chunking, so only a genuinely SHORT low-word
   span (a lone heading like "Глава 4" — 9 chars) qualifies. Real headings are far
   under this; real prose reaches STAGE2_MIN_EVALUABLE_WORDS words long before it. */
const STAGE2_TINY_FRAGMENT_MAX_CHARS = 200;

/** Fold a fragment-sized chunk — SHORT in both chars and attributable words
    (nonzero but sub-`STAGE2_MIN_EVALUABLE_WORDS`), e.g. a lone heading "Глава 4"
    — into an adjacent chunk so it is never attributed as its own model call.
    Such a fragment gets isolated when it sits between two over-budget paragraphs
    the packing loop can't co-locate it with; alone, its tiny word count makes
    the coverage guard un-evaluable and the model tends to loop on the near-empty
    span, sticking the chapter on every retry (the 2026-07-16 Ночной дозор ch6
    defect: 1405 output words vs ~2 source → ratio 702.50). Unlike a WORD-FREE
    separator ("***"), which has nothing to narrate and is skipped downstream, a
    fragment carries real words (a heading) and is PRESERVED — merged forward into
    the next chunk when there is one (a heading reads best leading its section),
    else back into the previous. Merging only concatenates adjacent chunks, so
    `chunks.join('')` still reproduces the body exactly; word-free chunks and
    large word-sparse chunks are left in place. */
function mergeTinyChunks(chunks: string[]): string[] {
  if (chunks.length <= 1) return chunks;
  const isTinyFragment = (c: string): boolean => {
    if (c.length >= STAGE2_TINY_FRAGMENT_MAX_CHARS) return false;
    const wc = attributableWordCount(c);
    return wc >= 1 && wc < STAGE2_MIN_EVALUABLE_WORDS;
  };
  const work = [...chunks];
  const out: string[] = [];
  for (let i = 0; i < work.length; i += 1) {
    if (isTinyFragment(work[i]) && i + 1 < work.length) {
      work[i + 1] = work[i] + work[i + 1]; // forward-merge into the next chunk
    } else {
      out.push(work[i]);
    }
  }
  // A fragment that was LAST had no following chunk to join — fold it (and any
  // fragment that merging left trailing) back into the previous chunk instead.
  while (out.length >= 2 && isTinyFragment(out[out.length - 1])) {
    out[out.length - 2] += out.pop()!;
  }
  return out;
}

/** Split `body` into chunks at blank-line (paragraph) boundaries, each ≤
    `charBudget` where possible. NEVER splits inside a paragraph (so a quote and
    its dialogue tag stay in the same call). A single paragraph longer than the
    budget becomes its own chunk — it can't be split without cutting a sentence.
    A fragment-sized chunk (a lone heading) is merged into a neighbour rather
    than left to stand alone (see {@link mergeTinyChunks}). Concatenating the
    returned chunks reproduces `body` exactly (the blank-line separators ride
    along with the paragraph before them), so no prose is dropped or duplicated
    across the seam. Returns `[body]` unchanged when it fits. */
export function splitBodyIntoChunks(body: string, charBudget: number): string[] {
  if (body.length <= charBudget) return [body];
  /* Capture the separators so reconstruction is lossless: split() with a
     capturing group yields [text, sep, text, sep, …, text]. Pair each text
     with its trailing separator into an indivisible "unit". */
  const parts = body.split(/(\n[ \t]*\n)/);
  const units: string[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    units.push(parts[i] + (parts[i + 1] ?? ''));
  }
  const isSceneSeparatorUnit = (u: string): boolean =>
    u.trim().length > 0 && attributableWordCount(u) === 0;
  const chunks: string[] = [];
  let cur = '';
  for (const u of units) {
    // A scene-separator paragraph forces a boundary BEFORE it, so the separator
    // (and the scene that follows) starts a fresh chunk — no chunk straddles a
    // scene break. Size overflow breaks too, as before.
    if (cur && (isSceneSeparatorUnit(u) || cur.length + u.length > charBudget)) {
      chunks.push(cur);
      cur = u;
    } else {
      cur += u;
    }
  }
  if (cur) chunks.push(cur);
  return mergeTinyChunks(chunks.length > 0 ? chunks : [body]);
}

/** Split a SINGLE paragraph (no blank-line boundaries) at sentence boundaries,
    greedily packing whole sentences up to `charBudget`. This is the last-resort
    fallback for an over-cap paragraph that `splitBodyIntoChunks` can't divide
    (it never cuts inside a paragraph): without it, a model whose output cap is
    smaller than one paragraph's attribution output truncates and fails the
    whole chapter (2026-06-14 qwen3.5:4b report).

    Boundary = sentence-ending punctuation (.!?) plus an optional closing quote
    or bracket, followed by whitespace. NOT byte-lossless (run-of-whitespace
    between sentences collapses to a single space on rejoin) — acceptable here
    because the stage-2 coverage guard is word-overlap based (whitespace-
    insensitive) and this path only fires as a recovery from a hard failure.
    Returns `[para]` unchanged when it fits, or when there is no sentence
    boundary to split on (a single huge sentence still surfaces the truncation
    loudly rather than being cut mid-sentence).

    CJK fallback (fs-59 W2): CJK prose has no inter-word whitespace, so the
    Latin regex above finds no boundary and returns `[para]` unsplit even
    though the paragraph is packed with sentence-ending 。！？ punctuation. If
    the paragraph contains Han/Kana AND the Latin split above yielded ≤1 unit,
    re-split using `Intl.Segmenter`'s sentence granularity (ICU-backed, no new
    dependency) — `'ja'` when Kana is present (mixed kanji+kana is Japanese),
    else `'zh'`. Repacked chunks are joined with an EMPTY string, not a space:
    injecting ASCII spaces into CJK prose is lossy prose corruption, unlike the
    Latin path where a space is the correct inter-sentence separator. */
export function splitParagraphIntoSentences(para: string, charBudget: number): string[] {
  if (para.length <= charBudget) return [para];
  const sentences = para.split(SENTENCE_SPLIT_RE).filter(Boolean);
  if (sentences.length <= 1) {
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(para)) {
      const lang = /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(para) ? 'ja' : 'zh';
      const segmenter = new Intl.Segmenter(lang, { granularity: 'sentence' });
      const cjkSentences = Array.from(segmenter.segment(para), (s) => s.segment).filter(Boolean);
      if (cjkSentences.length > 1) {
        const cjkChunks: string[] = [];
        let cjkCur = '';
        for (const s of cjkSentences) {
          if (cjkCur && cjkCur.length + s.length > charBudget) {
            cjkChunks.push(cjkCur);
            cjkCur = s;
          } else {
            cjkCur += s;
          }
        }
        if (cjkCur) cjkChunks.push(cjkCur);
        return cjkChunks.length > 0 ? cjkChunks : [para];
      }
    }
    return [para]; // no boundary — nothing to split
  }
  const chunks: string[] = [];
  let cur = '';
  for (const s of sentences) {
    if (cur && cur.length + s.length + 1 > charBudget) {
      chunks.push(cur);
      cur = s;
    } else {
      cur = cur ? `${cur} ${s}` : s;
    }
  }
  if (cur) chunks.push(cur);
  return chunks.length > 0 ? chunks : [para];
}

/** Last `n` paragraphs of `text`, trimmed and rejoined — used as the read-only
    "preceding context" preamble for the next chunk so a quote whose speaker was
    established earlier keeps its attribution across the seam. */
export function tailParagraphs(text: string, n: number): string {
  const paras = (text || '')
    .split(/\n[ \t]*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  return paras.slice(-Math.max(0, n)).join('\n\n');
}

/** #1758 — the last non-`narrator` speaker in a chunk's returned attributions,
    used to seed the next chunk's first untagged quote. Falls back to `incoming`
    when the chunk added no spoken line, so a speaker established earlier carries
    across an all-narration chunk. Reads the RAW model output (pre-crossExamine),
    where the only non-speaker id is the literal 'narrator'. */
export function lastSpokenSpeaker(
  sentences: SentenceOutput[],
  incoming: string | null,
): string | null {
  for (let i = sentences.length - 1; i >= 0; i -= 1) {
    if (sentences[i].characterId !== 'narrator') return sentences[i].characterId;
  }
  return incoming;
}

export interface Stage2ChunkRunResult {
  sentences: SentenceOutput[];
  /** Combined coverage verdict against the FULL chapter body. */
  coverage: Stage2CoverageVerdict;
  /** How many chunks the chapter was split into (1 = single-call path). */
  chunkCount: number;
  /** Dialogue-structure engine counters (srv-59) — set only when the engine
      ran (knob on + language supported); absent on the pre-engine path. */
  structureReport?: EngineReport;
}

/** #6494 — the one extra call for a section whose accepted reply gave (nearly)
    all of its clear dialogue to the narrator. The second reply is kept only if it
    passes the coverage check, gives more of the clear spoken lines to people in
    the cast than the first, places at least as many of those lines and is no
    further from the source in length (words given against words in the source,
    so a line given twice counts against it); else the first is. "One call" is one analyzer
    call: the transport may repeat its request once (schema retry). */
export interface Stage2SecondOpinion {
  conventions: LanguageConventions;
  /** Attribute the span again, in the full format. */
  call: (
    subBody: string,
    precedingContext: string | null,
    lastSpeakerId: string | null,
    callSeq: number,
  ) => Promise<{ sentences: SentenceOutput[] }>;
  /** `sentences` with the narrator on each one the run would later move there
      for naming no one in the cast. The others are returned as they are. */
  withoutOffCast: (sentences: SentenceOutput[]) => SentenceOutput[];
  onResult?: (result: {
    share: NarratedQuotesShare;
    kept: 'first' | 'second';
    reason:
      | 'more-cast-lines'
      | 'no-more-cast-lines'
      | 'fewer-lines'
      | 'further-from-source'
      | 'second-failed-coverage'
      | 'call-failed';
    /** Sentences of a kept second reply moved to the narrator. */
    offCast: number;
  }) => void;
  /** The stitched chapter failed its check with a second reply in it, and the
      first replies were put back. */
  onStitchedRevert?: () => void;
}

/** A section's sentences, and those its first reply gave (#6494). */
interface SectionTake {
  sentences: SentenceOutput[];
  first: SentenceOutput[];
}

export interface Stage2ChunkRunOptions {
  /** The full chapter prose. */
  body: string;
  /** Per-chunk char budget (resolveStage2ChunkCharBudget()). */
  charBudget: number;
  /** Per-chunk coverage-guard retries (resolveStage2CoverageRetries()). */
  coverageRetries: number;
  /** Build + run the stage-2 model call for a sub-body. `precedingContext` is
      null on the single-call path and the first chunk (preserves byte-identical
      prompts); non-null on later chunks (prepend it as read-only context).

      `callSeq` (#2324) is the 1-based sequence of this call within the chapter,
      or `undefined` for the FIRST attempt of the unchunked whole-body call. It
      exists only so the caller can key the handoff forensics per call — a
      chunked chapter used to write every section under the same `2-ch{n}`
      key, each write rm'ing the previous response, so only the last section
      survived (#2324, fixed for the chunked path); the single-call path had
      the same defect on its coverage retries, fixed by #2342 item 6.
      Attempt 1 of the single-call path stays `undefined` (byte-identical
      filenames for the overwhelmingly common no-retry case); a coverage
      retry of that SAME call gets its attempt number (2, 3, …) instead. */
  callForBody: (
    subBody: string,
    precedingContext: string | null,
    lastSpeakerId: string | null,
    callSeq: number | undefined,
  ) => Promise<{ sentences: SentenceOutput[] }>;
  /** Preceding-context paragraph count. Default 2. */
  contextParagraphs?: number;
  /** Adaptive re-split recursion bound. Default 3. A fallback target's input refusal (TargetInputOverBudgetError) splits past it, down to a single unit. */
  maxSplitDepth?: number;
  coverageThresholds?: Stage2CoverageThresholds;
  /** #2325 — the language's dialogue marker (conventionsFor(lang).dialogueOpen).
      Enables the dialogue-collapse check inside the coverage guard, so a section
      that hands every spoken line to the narrator is retried instead of
      persisted. Omitted for a language with no marker, leaving behaviour
      unchanged. */
  dialogueOpen?: RegExp;
  /** #5145 — the chapter's title; its presence turns on the grounding check
      (take text must be the chapter's own) at every level: the single-call
      guard, each section's guard and the stitched chapter validation. A section
      is judged against the WHOLE chapter's title + body (`body`), not its own
      span, since its sentences may carry the preceding context. */
  groundingTitle?: string;
  secondOpinion?: Stage2SecondOpinion;
  onRetry?: (attempt: number, verdict: Stage2CoverageVerdict) => void;
  /** Fired when a chunk's coverage retry stopped early because the failure
      reproduced exactly — deterministic, so the remaining budget cannot help. */
  onExhausted?: (attempts: number, verdict: Stage2CoverageVerdict) => void;
  /** Fired once per chunk before it runs (large-chapter progress). */
  onChunk?: (info: { index: number; total: number; chars: number }) => void;
  /** Fired AFTER a section's sentences are parsed, with the section index and
      its exact sentence count. The route accumulates these into the committed
      (exact) numerator; the streamed marker count only ever covers the
      in-flight section. */
  onSectionDone?: (index: number, sentenceCount: number) => void;
  /** #2304 — fired when a DETERMINISTIC coverage failure actually proceeds to a
      re-split, with the number of pieces the span was divided into.

      This exists because nothing else in the pipeline can see it. The
      deterministic re-split happens inside `attributeSpan`'s recursion, which
      fires neither `onChunk` nor `onSectionDone`; both of those are top-level
      counters, and `chunkCount` is `chunks.length`, fixed before any of this
      runs. So on a multi-chunk chapter — which the ch8 reproducer is, being far
      over the ~9,000-char local budget — those counters read identically
      whether the escalation fires or is reverted outright, and an on-box
      acceptance run reading them would record a PASS on a null observation.
      `onExhausted` proves only that the retry STOPPED, never that the split
      followed; the split declines for an indivisible span or at
      `maxSplitDepth`. */
  onDeterministicSplit?: (info: { parts: number; chars: number; depth: number }) => void;
}

/** Attribute a chapter's sentences, transparently chunking when the body is
    larger than `charBudget`. See the module header. */
export async function runStage2ChapterChunked(
  opts: Stage2ChunkRunOptions,
): Promise<Stage2ChunkRunResult> {
  const contextParagraphs = opts.contextParagraphs ?? 2;
  const maxSplitDepth = opts.maxSplitDepth ?? 3;

  /* #2324 — per-CHAPTER call counter for the handoff forensics. Incremented on
     every sectioned model call, including each coverage retry and each adaptive
     re-split, so the failing attempt is preserved next to the one that replaced
     it rather than deleted by it. Deliberately not the section index: two calls
     for the same section must not collide, which is the whole defect.

     SHARED with the single-call path's own retry numbering below (#2342
     follow-up, review round 3) — a chapter can retry on the unchunked path
     first and THEN fall into a forced re-split that runs through
     `callSectioned`; a second independent counter there would hand out
     numbers already used by the single-call retries and collide. One counter
     for the whole chapter, regardless of which path consumes it, is the only
     way a number is never reused. */
  let callSeq = 0;
  const callSectioned = (
    span: string,
    preceding: string | null,
    lastSpeakerId: string | null,
  ): Promise<{ sentences: SentenceOutput[] }> => {
    callSeq += 1;
    return opts.callForBody(span, preceding, lastSpeakerId, callSeq);
  };

  /* Split an over-cap span for a retry: paragraph boundaries first (lossless),
     then — when the span is a single paragraph that won't divide — sentence
     boundaries. Returns [span] only when neither can split it (a single huge
     sentence), which propagates the truncation loudly. */
  const splitSpanForRetry = (span: string): string[] => {
    const half = Math.max(1, Math.floor(span.length / 2));
    const byParagraph = splitBodyIntoChunks(span, half);
    if (byParagraph.length > 1) return byParagraph;
    return splitParagraphIntoSentences(span, half);
  };

  /* #6494 — asked only of a section its coverage check accepted: a take that
     fails it is that check's business, re-split included. */
  const withSecondOpinion = async (
    span: string,
    preceding: string | null,
    lastSpeakerId: string | null,
    first: SentenceOutput[],
    coverage: Stage2CoverageVerdict,
  ): Promise<{ sentences: SentenceOutput[]; coverage: Stage2CoverageVerdict }> => {
    const ask = opts.secondOpinion;
    const kept = { sentences: first, coverage };
    if (!ask || !coverage.ok) return kept;
    const share = narratedQuotesShare(span, first, ask.conventions);
    if (!isNarratedQuotesBreach(share)) return kept;
    const keepFirst = (
      reason: Exclude<Parameters<NonNullable<typeof ask.onResult>>[0]['reason'], 'more-cast-lines'>,
    ) => {
      ask.onResult?.({ share, kept: 'first', reason, offCast: 0 });
      return kept;
    };
    let second;
    try {
      second = await runStage2WithCoverageGuard({
        body: span,
        /* One extra call, and no "re-analysing" report for a take that stands. */
        maxRetries: 0,
        call: () => {
          callSeq += 1;
          return ask.call(span, preceding, lastSpeakerId, callSeq);
        },
        thresholds: opts.coverageThresholds,
        dialogueOpen: opts.dialogueOpen,
        groundingTitle: opts.groundingTitle,
        groundingBody: opts.body,
      });
    } catch (err) {
      if (err instanceof AnalysisAbortedError) throw err;
      return keepFirst('call-failed');
    }
    if (!second.coverage.ok) return keepFirst('second-failed-coverage');
    const sentences = ask.withoutOffCast(second.result.sentences);
    const before = narratedQuotesShare(span, ask.withoutOffCast(first), ask.conventions);
    const after = narratedQuotesShare(span, sentences, ask.conventions);
    if (after.spans - after.narrated <= before.spans - before.narrated) {
      return keepFirst('no-more-cast-lines');
    }
    if (after.spans < before.spans) return keepFirst('fewer-lines');
    /* Further from 1 either way: less of the text, or some of it given twice. */
    if (Math.abs(second.coverage.coverageRatio - 1) > Math.abs(coverage.coverageRatio - 1)) {
      return keepFirst('further-from-source');
    }
    ask.onResult?.({
      share,
      kept: 'second',
      reason: 'more-cast-lines',
      offCast: sentences.filter((x, i) => x !== second.result.sentences[i]).length,
    });
    return { sentences, coverage: second.coverage };
  };

  /* Attribute one span, splitting it further if the model truncates on it. */
  const attributeSpan = async (
    span: string,
    depth: number,
    preceding: string | null,
    lastSpeakerId: string | null,
  ): Promise<SectionTake> => {
    /* A span with no attributable words (a lone "***" scene break isolated
       between two over-budget paragraphs) has nothing to attribute. Skip it:
       no model call, no sentences. Otherwise the model attributes the preceding
       context instead and the guard's zero-word source loops forever (2026-06-19
       Ночной дозор ch7). */
    if (!hasAttributableContent(span)) return { sentences: [], first: [] };
    /* Re-attribute this span as two smaller ones. The ONLY lever that can move
       a deterministic model failure is a different prompt, and halving the span
       is exactly that. Returns null when the span cannot be divided further. */
    const splitAndRetry = async (): Promise<SectionTake | null> => {
      const sub = splitSpanForRetry(span);
      if (sub.length <= 1) return null;
      const out: SectionTake = { sentences: [], first: [] };
      let prev = preceding;
      let seed = lastSpeakerId;
      for (const piece of sub) {
        const part = await attributeSpan(piece, depth + 1, prev, seed);
        out.sentences.push(...part.sentences);
        out.first.push(...part.first);
        prev = tailParagraphs(piece, contextParagraphs);
        /* Seeded from the first replies, so that a second opinion changes no
           later call. */
        seed = lastSpokenSpeaker(part.first, seed);
      }
      return out;
    };

    /* The guarded call is the ONLY thing inside this try. The deterministic
       re-split below deliberately sits OUTSIDE it: a recursive `attributeSpan`
       throws `AnalyzerTruncatedError` whenever a leaf is irreducible or hits
       `maxSplitDepth`, and from inside the try that throw would land in this
       frame's own catch, which would match and run the identical sub-tree a
       SECOND time before rethrowing — up to ~14 futile model round trips per
       top-level chunk at branching 2. Outside the try it propagates to the
       caller's frame, which is where it belongs. */
    let guarded;
    try {
      guarded = await runStage2WithCoverageGuard({
        body: span,
        maxRetries: opts.coverageRetries,
        call: () => callSectioned(span, preceding, lastSpeakerId),
        thresholds: opts.coverageThresholds,
        dialogueOpen: opts.dialogueOpen,
        groundingTitle: opts.groundingTitle,
        groundingBody: opts.body,
        onRetry: opts.onRetry,
        onExhausted: opts.onExhausted,
      });
    } catch (err) {
      if (err instanceof AnalyzerTruncatedError && (depth < maxSplitDepth || err instanceof TargetInputOverBudgetError)) {
        const split = await splitAndRetry();
        if (split) return split;
      }
      throw targetInputTooLargeOr(err);
    }
    /* A coverage failure that reproduces EXACTLY is degeneration, the same
       family as the truncation handled above — and it had the same remedy
       available all along, just wired only to the throwing path. Retrying an
       identical prompt cannot clear it; re-attributing in smaller sections can.
       Without this the chapter keeps a known-bad take and is flagged "for
       retry", advice that is false for a deterministic failure: a user-triggered
       retry re-runs the same prompt and fails identically, so the book can never
       be generated correctly from that chapter. Depth-guarded, and falls back to
       the best take when the span will not divide — so a genuinely irreducible
       failure is still reported, never silently accepted. */
    if (guarded.deterministicFailure && depth < maxSplitDepth) {
      const sub = splitSpanForRetry(span);
      if (sub.length > 1) {
        opts.onDeterministicSplit?.({ parts: sub.length, chars: span.length, depth });
        const split = await splitAndRetry();
        if (split) return split;
      }
    }
    const { sentences } = await withSecondOpinion(
      span,
      preceding,
      lastSpeakerId,
      guarded.result.sentences,
      guarded.coverage,
    );
    return { sentences, first: guarded.result.sentences };
  };

  /* Run a pre-split chunk list and stitch the result back into the single-call
     shape (ids renumbered 1..N — each chunk numbered its own 1..M, which would
     collide on concat; a single call would have produced one contiguous 1..N).
     chapterId is the caller's to stamp (it already does
     `for (s of result.sentences) s.chapterId = ch.id`). */
  const runChunks = async (chunks: string[]): Promise<Stage2ChunkRunResult> => {
    const all: SentenceOutput[] = [];
    const firsts: SentenceOutput[] = [];
    let preceding: string | null = null;
    let lastSpeakerId: string | null = null;
    for (let i = 0; i < chunks.length; i += 1) {
      opts.onChunk?.({ index: i, total: chunks.length, chars: chunks[i].length });
      const section = await attributeSpan(chunks[i], 0, preceding, lastSpeakerId);
      opts.onSectionDone?.(i, section.sentences.length);
      all.push(...section.sentences);
      firsts.push(...section.first);
      preceding = tailParagraphs(chunks[i], contextParagraphs);
      lastSpeakerId = lastSpokenSpeaker(section.first, lastSpeakerId);
    }
    const stitch = (taken: SentenceOutput[]): Stage2ChunkRunResult => {
      const sentences = taken.map((s, i) => ({ ...s, id: i + 1 }));
      const coverage = validateStage2Coverage(
        opts.body,
        sentences,
        opts.coverageThresholds,
        opts.dialogueOpen,
        opts.groundingTitle,
      );
      return { sentences, coverage, chunkCount: chunks.length };
    };
    const result = stitch(all);
    /* #6494 — a second reply can pass its own section and fail the chapter (it
       repeated the context before it, say). */
    if (result.coverage.ok || all.every((s, i) => s === firsts[i])) return result;
    opts.secondOpinion?.onStitchedRevert?.();
    return stitch(firsts);
  };

  const chunks = splitBodyIntoChunks(opts.body, opts.charBudget);

  if (chunks.length <= 1) {
    /* Common case: chapter fits the char budget → one guarded call against the
       full body, model ids untouched, the guard's own verdict returned
       (byte-identical to the pre-chunking behaviour for the vast majority of
       chapters). The char budget is only a PROXY for the model's output-token
       cap, though: stage-2 output scales with sentence count, so a dense
       (dialogue-heavy) chapter can fit the char budget yet still overflow the
       cap. When that single call truncates, fall back to the adaptive split
       instead of failing the whole run — the same self-tuning the multi-chunk
       path already has. A body that's a single un-splittable paragraph has
       nowhere to split, so the truncation still surfaces loudly. */
    try {
      /* #2342 item 6 — attempt 1 of the unchunked call keeps the historical
         `2-ch{n}` filename (sequence undefined), but `runStage2WithCoverageGuard`
         re-invokes this SAME lambda on every coverage retry, always with the
         same body — a stable `undefined` on every attempt made every retry
         write under that one key, and `writeInbox` rm's the previous
         outbox/errors/raw-attempt files first, so a chapter that retried
         twice kept only the last attempt's forensics. Numbering attempt 2+
         (leaving attempt 1 unnumbered) fixes that while keeping the
         overwhelmingly common no-retry case byte-identical.

         Review round 3 (#2342 follow-up): a retry's number MUST come from the
         same shared `callSeq` counter `callSectioned` uses below, not an
         independent local one. This path's own retry (attempt 2+) and a
         forced re-split's first section call used to both start counting
         from a fresh "2", so a deterministic-failure re-split — which runs
         only AFTER this path's retries have already used some of those
         numbers — collided with them: `writeInbox` rm's the earlier response
         at that reused key, destroying the retry attempt's forensics, which
         is exactly the evidence that justified the split in the first place.
         Sharing `callSeq` guarantees every number handed out on either path
         is used at most once per chapter, regardless of which path issues
         it or in what order. */
      let singleCallAttempt = 0;
      const { result, coverage, deterministicFailure } = await runStage2WithCoverageGuard({
        body: opts.body,
        maxRetries: opts.coverageRetries,
        call: () => {
          singleCallAttempt += 1;
          if (singleCallAttempt === 1) {
            return opts.callForBody(opts.body, null, null, undefined);
          }
          callSeq += 1;
          return opts.callForBody(opts.body, null, null, callSeq);
        },
        thresholds: opts.coverageThresholds,
        dialogueOpen: opts.dialogueOpen,
        groundingTitle: opts.groundingTitle,
        onRetry: opts.onRetry,
        onExhausted: opts.onExhausted,
      });
      /* A deterministic coverage failure gets the SAME forced split as a
         truncation two lines below. Leaving it out was the whole bug once
         already: archive/187 §"single-call path" records the truncation
         re-split shipping on the multi-chunk route only and needing a
         follow-up. This is the "vast majority of chapters" branch, so a fix
         wired only into `attributeSpan` is a fix almost nothing reaches — the
         chapter would keep its partial take while the operator log claimed a
         re-split that never ran. */
      if (deterministicFailure) {
        const forced = splitSpanForRetry(opts.body);
        if (forced.length > 1) {
          opts.onDeterministicSplit?.({ parts: forced.length, chars: opts.body.length, depth: 0 });
          return runChunks(forced);
        }
      }
      const best = await withSecondOpinion(opts.body, null, null, result.sentences, coverage);
      opts.onSectionDone?.(0, best.sentences.length);
      return { sentences: best.sentences, coverage: best.coverage, chunkCount: 1 };
    } catch (err) {
      if (!(err instanceof AnalyzerTruncatedError)) throw err;
      const forced = splitSpanForRetry(opts.body);
      if (forced.length <= 1) throw targetInputTooLargeOr(err); // single un-splittable sentence: surface it
      return runChunks(forced);
    }
  }

  return runChunks(chunks);
}
