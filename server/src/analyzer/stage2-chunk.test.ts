/* Stage-2 large-chapter chunking (#528).

   Covers the splitter (paragraph-bounded, lossless, budget-respecting) and the
   runner: single-call path stays a single call, an over-budget chapter splits +
   renumbers contiguously, later chunks carry preceding context, a chunk that
   truncates is adaptively re-split, and a per-chunk coverage miss retries. */

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { SentenceOutput } from '../handoff/schemas.js';
import { AnalyzerTruncatedError, AnalyzerReasoningOverflowError } from './errors.js';
import {
  splitBodyIntoChunks,
  splitParagraphIntoSentences,
  stage2ChunkBudgetForEngine,
  resolveStage2ChunkCharBudget,
  tailParagraphs,
  runStage2ChapterChunked,
  lastSpokenSpeaker,
} from './stage2-chunk.js';
import { resolveCapacity } from './capacity.js';
import { targetInputGuard } from './index.js';

/* A fake "model": one sentence per paragraph, text copied verbatim so the
   coverage guard (word-overlap vs the body) passes. */
function fakeAttribute(subBody: string): { sentences: SentenceOutput[] } {
  const paras = subBody
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  return {
    sentences: paras.map((text, i) => ({
      id: i + 1,
      chapterId: 1,
      characterId: 'narrator',
      text,
    })),
  };
}

function makeBody(paraCount: number): string {
  return Array.from({ length: paraCount }, (_, i) => `Paragraph ${i + 1} has several words here.`).join(
    '\n\n',
  );
}

describe('splitBodyIntoChunks', () => {
  it('returns the body unchanged when it fits the budget', () => {
    const body = makeBody(3);
    expect(splitBodyIntoChunks(body, 10_000)).toEqual([body]);
  });

  it('splits at paragraph boundaries, losslessly, under budget', () => {
    const body = makeBody(8);
    const chunks = splitBodyIntoChunks(body, 80);
    expect(chunks.length).toBeGreaterThan(1);
    // Lossless: concatenation reproduces the body exactly (no dropped/dup prose).
    expect(chunks.join('')).toBe(body);
    // Every paragraph lands wholly inside exactly one chunk (never split).
    for (let i = 1; i <= 8; i += 1) {
      const para = `Paragraph ${i} has several words here.`;
      expect(chunks.filter((c) => c.includes(para))).toHaveLength(1);
    }
  });

  it('keeps an over-budget single paragraph as its own chunk (never cut)', () => {
    const huge = 'A'.repeat(500);
    const body = `${huge}\n\nshort tail.`;
    const chunks = splitBodyIntoChunks(body, 100);
    expect(chunks.join('')).toBe(body);
    expect(chunks.some((c) => c.includes(huge))).toBe(true);
    // The huge paragraph is not fragmented across chunks.
    expect(chunks.filter((c) => c.includes(huge))).toHaveLength(1);
  });

  it('merges a short heading-sized fragment into a neighbour (lossless)', () => {
    // A lone heading "Глава 4" trapped between two over-budget paragraphs must
    // ride with a neighbour, never stand alone (see mergeTinyChunks).
    const big1 = 'Word '.repeat(60).trim();
    const big2 = 'Other stuff here '.repeat(30).trim();
    const body = `${big1}\n\nГлава 4\n\n${big2}`;
    const chunks = splitBodyIntoChunks(body, 120);
    expect(chunks.some((c) => c.trim() === 'Глава 4')).toBe(false); // never alone
    expect(chunks.some((c) => c.includes('Глава 4'))).toBe(true); // text preserved
    expect(chunks.join('')).toBe(body); // lossless
  });

  it('does NOT merge a char-large but word-sparse chunk (only short fragments merge)', () => {
    // A chunk can be char-LARGE yet normalise to few words (a run with no word
    // breaks); that is NOT a fragment and must keep its own chunk, or stage-1/2
    // chunking would collapse. Only a chunk that is short in BOTH words and
    // chars (a lone heading) is merged.
    const bigSparse = 'a'.repeat(2000); // one long token → 1 attributable word
    const other = 'b'.repeat(2000);
    const body = `${bigSparse}\n\n${other}`;
    const chunks = splitBodyIntoChunks(body, 2500);
    expect(chunks.length).toBeGreaterThan(1); // NOT collapsed into one
    expect(chunks.join('')).toBe(body);
  });

  it('(RC3) prefers a scene-separator boundary so no chunk straddles two scenes', () => {
    const sceneA = 'Первый герой шёл по длинной пыльной улице и думал о своём давнем деле.\n\n';
    const sep = '* * *\n\n';
    const sceneB = 'Второй герой молча сидел в тёмной холодной комнате и ждал условного часа.\n\n';
    const body = sceneA + sceneA + sep + sceneB + sceneB;
    // Budget forces a split AND is large enough that, without separator-awareness,
    // the greedy packer would straddle the seam (pack sceneA…sep…sceneB together).
    const chunks = splitBodyIntoChunks(body, 250);
    for (const ch of chunks) {
      expect(ch.includes('Первый') && ch.includes('Второй')).toBe(false); // no chunk has both scenes
    }
    expect(chunks.join('')).toBe(body); // lossless
  });
});

describe('splitParagraphIntoSentences', () => {
  it('returns the paragraph unchanged when it fits the budget', () => {
    const para = 'One sentence. Two sentence.';
    expect(splitParagraphIntoSentences(para, 10_000)).toEqual([para]);
  });

  it('splits a long single paragraph at sentence boundaries under budget', () => {
    const para = Array.from({ length: 6 }, (_, i) => `Sentence ${i + 1} has a few words.`).join(' ');
    const chunks = splitParagraphIntoSentences(para, 40);
    expect(chunks.length).toBeGreaterThan(1);
    // Every chunk ends at a sentence boundary (no mid-sentence cut).
    for (const c of chunks) expect(c.trim()).toMatch(/[.!?]["')\]]?$/);
    // No sentence is dropped — each appears in exactly one chunk.
    for (let i = 1; i <= 6; i += 1) {
      expect(chunks.filter((c) => c.includes(`Sentence ${i} has a few words.`))).toHaveLength(1);
    }
  });

  it('returns the blob unchanged when there is no sentence boundary to split on', () => {
    const blob = 'word '.repeat(40).trim(); // no terminal punctuation
    expect(splitParagraphIntoSentences(blob, 10)).toEqual([blob]);
  });

  it('splits a spaceless CJK paragraph on 。 boundaries, lossless with no injected spaces', () => {
    const para = '彼は歩いた。彼女は走った。二人は止まった。';
    const chunks = splitParagraphIntoSentences(para, 14); // packs ~2 segments/chunk → exercises the joiner
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe(para); // no ASCII space injected (would fail with the Latin space-join)
    expect(chunks.join('')).not.toContain(' '); // belt-and-suspenders
  });
});

describe('stage2ChunkBudgetForEngine (num_ctx-aware budget sizing)', () => {
  it('leaves the configured budget unchanged for cloud engines', () => {
    expect(stage2ChunkBudgetForEngine(9000, 16384, 'gemini')).toBe(9000);
  });
  it('lowers the budget for local engines with a small num_ctx', () => {
    // 4096 tokens × 2 chars/token × 0.3 = 2457 < 9000 → budget tightens.
    expect(stage2ChunkBudgetForEngine(9000, 4096, 'local')).toBe(2457);
  });
  it('never raises the budget above the configured value (large num_ctx)', () => {
    expect(stage2ChunkBudgetForEngine(9000, 65536, 'local')).toBe(9000);
  });
  it('keeps a sane floor for a tiny num_ctx', () => {
    expect(stage2ChunkBudgetForEngine(9000, 512, 'local')).toBe(1000);
  });

  it('cloud stage-2 caps to min(configured, token-derived)', () => {
    const ruBody = 'а'.repeat(60000);
    const budget = resolveStage2ChunkCharBudget(resolveCapacity({ engine: 'gemini', model: 'gemini-3.5-flash-lite' }), ruBody);
    expect(budget).toBeLessThanOrEqual(9000); // configured default
    expect(budget).toBeGreaterThan(0);
  });

  it('local stage-2 input fraction knob lowers the budget', () => {
    // large `configured` so the num_ctx-derived value (not the min clamp) decides.
    const hi = stage2ChunkBudgetForEngine(100000, 32768, 'local', 0.3); // floor(32768*2*0.3)=19660
    const lo = stage2ChunkBudgetForEngine(100000, 32768, 'local', 0.15); // floor(32768*2*0.15)=9830
    expect(lo).toBeLessThan(hi);
  });
});

describe('resolveStage2ChunkCharBudget (cloud min() wiring lock, #1682)', () => {
  /* The existing 'cloud stage-2 caps to min(configured, token-derived)' test above
     only asserts `<= 9000`, which ALSO passes against the pre-#1682 code (cloud
     branch returning `configured` unconditionally) — it doesn't lock the min()
     wiring. First established the actual contract at default config: cloudBodyCharBudget
     = maxInputTokensPerRequest(12000) * charsPerToken, whose SMALLEST value (pure
     CJK, 1.2 chars/token) is 12000*1.2=14400 — always >= the stage-2 configured
     default (9000). So min(9000, >=14400) picks the configured 9000 for ANY body,
     regardless of script: the token-derived term can never bind at default config,
     making a body-varying assertion at default config impossible to write honestly.
     The two tests below instead lock the honest contract: (1) default-config
     behaviour is genuinely body-invariant (documents the min() is inert today), and
     (2) a focused case that lowers the per-request token cap so the token-derived
     term DOES bind, proving the min() actually routes through cloudBodyCharBudget
     (script-aware) rather than a flat `configured` — pre-#1682 code would still
     return 9000 in that case, so this is the assertion that would catch a revert. */
  afterEach(() => {
    delete process.env.ANALYZER_MAX_INPUT_TOKENS_PER_REQUEST;
  });

  it('at default config, the token-derived term never binds — cloud returns the configured cap regardless of script', () => {
    const cyrillicBody = 'а'.repeat(60000);
    const latinBody = 'a'.repeat(60000);
    expect(resolveStage2ChunkCharBudget(resolveCapacity({ engine: 'gemini', model: 'gemini-3.5-flash-lite' }), cyrillicBody)).toBe(9000);
    expect(resolveStage2ChunkCharBudget(resolveCapacity({ engine: 'gemini', model: 'gemini-3.5-flash-lite' }), latinBody)).toBe(9000);
  });

  it('LOCK: once the per-request token cap is lowered enough to bind, cloud routes through cloudBodyCharBudget (script-aware) — a flat `configured` return would not vary by script', () => {
    // Lower analyzer.gemini.maxInputTokensPerRequest via its env override so
    // cloudBodyCharBudget falls below the stage-2 configured 9000, forcing the
    // min() to actually pick the token-derived term.
    process.env.ANALYZER_MAX_INPUT_TOKENS_PER_REQUEST = '1000';
    const cyrillicBody = 'а'.repeat(60000);
    const latinBody = 'a'.repeat(60000);
    const cyrillicBudget = resolveStage2ChunkCharBudget(resolveCapacity({ engine: 'gemini', model: 'gemini-3.5-flash-lite' }), cyrillicBody);
    const latinBudget = resolveStage2ChunkCharBudget(resolveCapacity({ engine: 'gemini', model: 'gemini-3.5-flash-lite' }), latinBody);
    expect(cyrillicBudget).toBeLessThan(9000); // token-derived term now binds
    expect(latinBudget).toBeLessThan(9000);
    // Script-aware: Cyrillic (2.5 chars/token) yields a SMALLER budget than an
    // equal-length Latin body (4 chars/token) — only true if the cloud branch
    // actually calls cloudBodyCharBudget(body), not `configured` unconditionally.
    expect(cyrillicBudget).toBeLessThan(latinBudget);
  });
});

describe('tailParagraphs', () => {
  it('returns the last N paragraphs joined', () => {
    const body = makeBody(5);
    const tail = tailParagraphs(body, 2);
    expect(tail).toBe('Paragraph 4 has several words here.\n\nParagraph 5 has several words here.');
  });
});

describe('runStage2ChapterChunked', () => {
  it('runs a single call (no chunking) for a body within budget', async () => {
    const body = makeBody(3);
    const call = vi.fn(async (subBody: string, _preceding: string | null) => fakeAttribute(subBody));
    const out = await runStage2ChapterChunked({
      body,
      charBudget: 10_000,
      coverageRetries: 1,
      callForBody: call,
    });
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0][1]).toBeNull(); // precedingContext null on single-call path
    expect(out.chunkCount).toBe(1);
    expect(out.sentences).toHaveLength(3);
    expect(out.coverage.ok).toBe(true);
  });

  it('does NOT split on AnalyzerReasoningOverflowError — splitting cannot shrink reasoning (#3084)', async () => {
    const err = new AnalyzerReasoningOverflowError('gemini', 'gemini-3.6-flash', 8100);
    const call = vi.fn(async (_subBody: string, _preceding: string | null): Promise<{ sentences: SentenceOutput[] }> => {
      throw err;
    });
    await expect(
      runStage2ChapterChunked({ body: makeBody(10), charBudget: 10_000, coverageRetries: 1, callForBody: call }),
    ).rejects.toBe(err);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('splits an over-budget chapter, renumbers ids 1..N, and passes preceding context', async () => {
    const body = makeBody(10);
    const call = vi.fn(async (subBody: string, _preceding: string | null) => fakeAttribute(subBody));
    const out = await runStage2ChapterChunked({
      body,
      charBudget: 80,
      coverageRetries: 1,
      callForBody: call,
    });
    expect(call.mock.calls.length).toBeGreaterThan(1);
    expect(out.chunkCount).toBeGreaterThan(1);
    // All 10 paragraphs attributed, ids contiguous 1..10.
    expect(out.sentences.map((s) => s.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(out.coverage.ok).toBe(true);
    // First chunk gets null preceding context; later chunks get a non-null tail.
    expect(call.mock.calls[0][1]).toBeNull();
    expect(call.mock.calls[1][1]).toBeTruthy();
  });

  it('adaptively re-splits a chunk that truncates, then succeeds', async () => {
    const body = makeBody(6);
    let truncations = 0;
    /* Throw on any span longer than 60 chars (forces the ~2-paragraph chunks
       to re-split into single paragraphs), succeed otherwise. */
    const call = vi.fn(async (subBody: string, _preceding: string | null) => {
      if (subBody.length > 60) {
        truncations += 1;
        throw new AnalyzerTruncatedError('gemini', 'MAX_TOKENS', subBody.length);
      }
      return fakeAttribute(subBody);
    });
    const out = await runStage2ChapterChunked({
      body,
      charBudget: 80,
      coverageRetries: 1,
      callForBody: call,
    });
    expect(truncations).toBeGreaterThan(0); // adaptive path exercised
    expect(out.sentences.map((s) => s.id)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(out.coverage.ok).toBe(true);
  });

  /* #2304 — the point of the fix, and the reason stopping early is not enough
     on its own. A repeat-loop is degeneration just like a truncation, and the
     span split was the remedy for it all along — it was simply wired only to
     the THROWING path. Without the escalation the chapter keeps a known-bad
     take and is flagged "for retry", advice that is false for a deterministic
     failure: the user-triggered retry re-runs the same prompt, fails
     identically, and the book can never be generated correctly. */
  it('re-splits a span whose coverage fails DETERMINISTICALLY, and recovers', async () => {
    const body = makeBody(6);
    let deterministicFailures = 0;
    /* Any span over 60 chars always returns the same badly-truncated take — a
       repeat-loop stand-in: identical failure every attempt, so retrying the
       same prompt can never clear it. Smaller spans attribute cleanly. */
    const call = vi.fn(async (subBody: string, _preceding: string | null) => {
      if (subBody.length > 60) {
        deterministicFailures += 1;
        const full = fakeAttribute(subBody);
        return { ...full, sentences: full.sentences.slice(0, 1) };
      }
      return fakeAttribute(subBody);
    });

    const out = await runStage2ChapterChunked({
      body,
      charBudget: 80,
      coverageRetries: 1,
      callForBody: call,
    });

    expect(deterministicFailures).toBeGreaterThan(0); // the bad path was hit
    /* Recovered via smaller sections: every sentence present, contiguous ids,
       and a PASSING verdict — not a "best take" salvage. */
    expect(out.sentences.map((s) => s.id)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(out.coverage.ok).toBe(true);
  });

  /* The test above splits at charBudget 80 against a ~220-char body, so it only
     ever exercises the MULTI-CHUNK route. The single-call route is the one the
     module header calls "the vast majority of chapters", and it had to be wired
     separately — exactly as archive/187 records the truncation re-split being
     wired to the multi-chunk route first and needing a follow-up. Left out, this
     fix reaches almost no real chapter, and the operator log would announce a
     re-split that never ran. */
  it('re-splits an UNDER-budget body whose coverage fails DETERMINISTICALLY', async () => {
    const body = makeBody(6);
    let deterministicFailures = 0;
    const call = vi.fn(async (subBody: string, _preceding: string | null) => {
      // The whole body always returns the same one-sentence take; smaller spans are clean.
      if (subBody.length >= body.length) {
        deterministicFailures += 1;
        const full = fakeAttribute(subBody);
        return { ...full, sentences: full.sentences.slice(0, 1) };
      }
      return fakeAttribute(subBody);
    });

    const out = await runStage2ChapterChunked({
      body,
      charBudget: 10_000, // > body.length → single-call path is selected
      coverageRetries: 5,
      callForBody: call,
    });

    expect(deterministicFailures).toBeGreaterThan(0);
    /* Without the escalation on this path the chapter keeps 1 of 6 sentences —
       strictly worse than before the fix, because it also stops retrying. */
    expect(out.sentences.map((s) => s.id)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(out.coverage.ok).toBe(true);
    expect(out.chunkCount).toBeGreaterThan(1); // it really did re-split
  });

  /* Without this callback the escalation is INVISIBLE. `onChunk`/`onSectionDone`
     fire per top-level chunk and `chunkCount` is `chunks.length`, fixed before
     any re-split runs — so on a multi-chunk chapter they read identically
     whether the escalation fires or is reverted outright. An acceptance run
     reading them would record a pass on a null observation. */
  it('reports a deterministic re-split that top-level counters cannot see', async () => {
    const body = makeBody(6);
    const splits: Array<{ parts: number; depth: number }> = [];
    const call = vi.fn(async (subBody: string) => {
      if (subBody.length > 60) {
        const full = fakeAttribute(subBody);
        return { ...full, sentences: full.sentences.slice(0, 1) };
      }
      return fakeAttribute(subBody);
    });

    const out = await runStage2ChapterChunked({
      body,
      charBudget: 80, // multi-chunk route — the one where the counters are blind
      coverageRetries: 1,
      callForBody: call,
      onDeterministicSplit: ({ parts, depth }) => splits.push({ parts, depth }),
    });

    expect(splits.length, 'the escalation must announce itself').toBeGreaterThan(0);
    for (const s of splits) expect(s.parts).toBeGreaterThan(1);
    /* The point of the callback: chunkCount is blind to what just happened. */
    expect(out.chunkCount).toBe(splitBodyIntoChunks(body, 80).length);
    expect(out.sentences.map((s) => s.id)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('does NOT report a split when the span is indivisible (no false positive)', async () => {
    /* The control. `onExhausted` fires here but no split follows, which is
       exactly the case a criterion built on `onExhausted` alone would misread. */
    const body = 'A single unsplittable blob with no sentence end';
    const splits: number[] = [];
    const exhausted: number[] = [];
    const call = vi.fn(async () => ({
      sentences: [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'A single' }],
    }));

    await runStage2ChapterChunked({
      body,
      charBudget: 10_000,
      coverageRetries: 3,
      callForBody: call,
      onDeterministicSplit: ({ parts }) => splits.push(parts),
      onExhausted: (attempts) => exhausted.push(attempts),
    });

    expect(exhausted.length, 'the retry must still stop').toBeGreaterThan(0);
    expect(splits, 'an indivisible span must not claim a split').toEqual([]);
  });

  /* A deterministic re-split whose sub-tree throws must NOT be re-run by the
     truncation catch at the same depth. Before the guarded call was hoisted out
     of the `try`, the throw escaping `splitAndRetry()` landed in that frame's
     own catch, matched, and executed the identical sub-tree a second time —
     every call a real model round trip, and provably futile, which is the same
     "an identical prompt cannot help" waste this whole change exists to remove. */
  it('does not run the deterministic re-split twice when its sub-tree throws', async () => {
    const body = makeBody(6);
    const seen: string[] = [];
    const call = vi.fn(async (subBody: string, _preceding: string | null) => {
      seen.push(subBody);
      // Big spans fail coverage deterministically; small ones throw irreducibly.
      if (subBody.length > 60) {
        const full = fakeAttribute(subBody);
        return { ...full, sentences: full.sentences.slice(0, 1) };
      }
      throw new AnalyzerTruncatedError('gemini', 'MAX_TOKENS', subBody.length);
    });

    await expect(
      runStage2ChapterChunked({ body, charBudget: 10_000, coverageRetries: 1, callForBody: call }),
    ).rejects.toBeInstanceOf(AnalyzerTruncatedError);

    /* Check only the THROWING spans (≤60 chars). A span that fails coverage is
       legitimately called twice — that is the guard's own retry — so counting
       every repeat cannot separate the bug from the intended behaviour. A span
       that throws gets exactly one call per visit, so a second occurrence can
       only be the sub-tree running twice. */
    const throwing = seen.filter((s) => s.length <= 60);
    const dupes = throwing.filter((s, i) => throwing.indexOf(s) !== i);
    expect(
      dupes,
      `these irreducible spans were re-attributed with an identical prompt: ${dupes.join(' | ')}`,
    ).toEqual([]);
    expect(throwing.length, 'the irreducible leaves must actually be reached').toBeGreaterThan(0);
  });

  it('re-splits an UNDER-budget body that still truncates on the single call', async () => {
    /* A dense chapter whose char count fits the budget but whose per-sentence
       JSON output overflows the model cap (output scales with sentence count,
       not chars). The single-call path must fall back to the adaptive split
       instead of propagating the truncation. */
    const body = makeBody(6);
    let fullBodyTruncations = 0;
    const call = vi.fn(async (subBody: string, _preceding: string | null) => {
      // The whole body truncates; any strictly-smaller span succeeds.
      if (subBody.length >= body.length) {
        fullBodyTruncations += 1;
        throw new AnalyzerTruncatedError('gemini', 'MAX_TOKENS', subBody.length);
      }
      return fakeAttribute(subBody);
    });
    const out = await runStage2ChapterChunked({
      body,
      charBudget: 10_000, // > body.length → single-call path is selected first
      coverageRetries: 1,
      callForBody: call,
    });
    expect(fullBodyTruncations).toBe(1); // tried the single call once, then split
    expect(out.chunkCount).toBeGreaterThan(1); // reported as a chunked run
    expect(out.sentences.map((s) => s.id)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(out.coverage.ok).toBe(true);
  });

  it('propagates an under-budget truncation that is a single un-splittable paragraph', async () => {
    // One paragraph, under budget, but the model truncates on it: nothing to split.
    const body = 'word '.repeat(40).trim();
    const call = vi.fn(async (_subBody: string, _preceding: string | null) => {
      throw new AnalyzerTruncatedError('gemini', 'MAX_TOKENS', body.length);
    });
    await expect(
      runStage2ChapterChunked({ body, charBudget: 10_000, coverageRetries: 1, callForBody: call }),
    ).rejects.toBeInstanceOf(AnalyzerTruncatedError);
  });

  it('sentence-splits a single oversized paragraph that truncates (no paragraph boundary)', async () => {
    /* The 2026-06-14 hard-fail: qwen3.5:4b truncated on a chapter whose
       over-cap span was a SINGLE paragraph — paragraph-splitting had nothing
       to cut, so the adaptive re-split gave up and failed the whole chapter.
       It must now fall back to sentence boundaries and recover. */
    const para = Array.from({ length: 10 }, (_, i) => `Sentence number ${i + 1} carries a few words.`).join(' ');
    let truncations = 0;
    const call = vi.fn(async (subBody: string) => {
      if (subBody.length > 90) {
        truncations += 1;
        throw new AnalyzerTruncatedError('ollama', 'length', subBody.length);
      }
      return fakeAttribute(subBody);
    });
    const out = await runStage2ChapterChunked({
      body: para, // one paragraph, no blank lines
      charBudget: 10_000, // single-call path first; whole paragraph truncates
      coverageRetries: 1,
      callForBody: call,
    });
    expect(truncations).toBeGreaterThan(0); // truncation path exercised
    expect(out.chunkCount).toBeGreaterThan(1); // recovered via sentence split
    expect(out.sentences.length).toBeGreaterThan(1);
    expect(out.coverage.ok).toBe(true);
  });

  it('skips a word-free chunk (a *** scene break) without calling the model', async () => {
    /* Regression (2026-06-19 Ночной дозор ch7): a lone "***" scene break, when
       sandwiched between two over-budget paragraphs, is isolated as its own
       tiny chunk by splitBodyIntoChunks. That chunk normalises to ZERO words,
       so the coverage guard forced ratio 0.00 → "truncated" on every retry →
       the whole chapter stuck for minutes (and the model wastefully re-chewed
       the huge preceding-context paragraph each time, producing garbage
       sentences). A word-free chunk has nothing to attribute: skip it entirely
       — no model call, no sentences. */
    const big1 = 'Word '.repeat(40).trim();
    const big2 = 'Other text here '.repeat(20).trim();
    const body = `${big1}\n\n***\n\n${big2}`;
    const call = vi.fn(async (subBody: string, _preceding: string | null) => fakeAttribute(subBody));
    const out = await runStage2ChapterChunked({
      body,
      charBudget: 100, // both paragraphs over budget → *** isolated as its own chunk
      coverageRetries: 2,
      callForBody: call,
    });
    // The word-free chunk is never sent to the model.
    expect(call.mock.calls.some(([sub]) => sub.trim() === '***')).toBe(false);
    // It contributes no sentences (only the two real paragraphs are attributed).
    expect(out.sentences.some((s) => s.text.trim() === '***')).toBe(false);
    expect(out.sentences.length).toBeGreaterThanOrEqual(2);
    // And the chapter completes cleanly — no permanent coverage failure.
    expect(out.coverage.ok).toBe(true);
  });

  it('merges a tiny heading chunk into a neighbour instead of attributing it alone', async () => {
    /* Regression (2026-07-16 Ночной дозор ch6): an internal chapter heading
       "Глава 4", trapped as its own paragraph between two over-budget
       paragraphs, was isolated by splitBodyIntoChunks as a standalone chunk.
       Unlike a word-free "***" (skipped), it normalises to 2 words — nonzero,
       so it slipped the skip guard and was sent to the model ALONE. The model
       looped on the near-empty span, producing 1405 output words vs ~2 source
       (ratio 702.50 → "repeat-loop") and the chapter stuck on every retry, then
       flagged. A tiny prose fragment must ride with an adjacent chunk — its text
       PRESERVED (it is a heading, not a scene break) — never attributed alone. */
    const big1 = 'Word '.repeat(40).trim();
    const big2 = 'Other text here '.repeat(20).trim();
    const body = `${big1}\n\nГлава 4\n\n${big2}`;
    const call = vi.fn(async (subBody: string, _preceding: string | null) => fakeAttribute(subBody));
    const out = await runStage2ChapterChunked({
      body,
      charBudget: 100, // both real paragraphs over budget → heading isolated
      coverageRetries: 2,
      callForBody: call,
    });
    // The tiny heading is never sent to the model as its own span.
    expect(call.mock.calls.some(([sub]) => sub.trim() === 'Глава 4')).toBe(false);
    // But its text is preserved (merged into a neighbour, not dropped like ***).
    expect(out.sentences.some((s) => s.text.includes('Глава 4'))).toBe(true);
    // And the chapter completes cleanly — no stuck coverage loop.
    expect(out.coverage.ok).toBe(true);
  });

  it('retries a chunk whose first attempt has low coverage', async () => {
    const body = makeBody(8);
    const onRetry = vi.fn();
    let firstChunkCalls = 0;
    const call = vi.fn(async (subBody: string, _preceding: string | null) => {
      // Starve the very first call so its coverage fails, then recover.
      if (subBody.includes('Paragraph 1 ') && firstChunkCalls === 0) {
        firstChunkCalls += 1;
        return { sentences: [] as SentenceOutput[] };
      }
      return fakeAttribute(subBody);
    });
    const out = await runStage2ChapterChunked({
      body,
      charBudget: 80,
      coverageRetries: 2,
      callForBody: call,
      onRetry,
    });
    expect(onRetry).toHaveBeenCalled();
    expect(out.coverage.ok).toBe(true);
  });

  it('propagates a truncation that cannot be split further', async () => {
    // Two paragraphs, the first an un-splittable over-cap blob.
    const blob = 'word '.repeat(60).trim();
    const body = `${blob}\n\n${makeBody(3)}`;
    const call = vi.fn(async (subBody: string, _preceding: string | null) => {
      if (subBody.includes(blob)) throw new AnalyzerTruncatedError('ollama', 'length', subBody.length);
      return fakeAttribute(subBody);
    });
    await expect(
      runStage2ChapterChunked({ body, charBudget: 80, coverageRetries: 1, callForBody: call }),
    ).rejects.toBeInstanceOf(AnalyzerTruncatedError);
  });
});

describe('onSectionDone', () => {
  it('fires once per section with the section sentence count (multi-chunk)', async () => {
    /* Two REAL multi-word paragraphs (not single-token blobs like 'A'*50, which
       normalise to one word and would be merged as fragments by mergeTinyChunks)
       so the budget forces a genuine 2-section split. */
    const body =
      'Alpha alpha words here for the first section.' +
      '\n\n' +
      'Beta beta words here for the second section.';
    const calls: Array<[number, number]> = [];
    await runStage2ChapterChunked({
      body,
      charBudget: 60, // forces a 2-section split
      coverageRetries: 0,
      callForBody: async (sub) => ({
        // 2 sentences for the first span, 3 for the second — distinguishable
        sentences: (sub.includes('Alpha') ? [1, 2] : [1, 2, 3]).map((id) => ({
          id,
          chapterId: 1,
          characterId: 'narrator',
          text: 'x',
        })),
      }),
      onSectionDone: (i, n) => calls.push([i, n]),
    });
    expect(calls).toEqual([[0, 2], [1, 3]]);
  });

  it('fires once with index 0 on the single-call path', async () => {
    const calls: Array<[number, number]> = [];
    await runStage2ChapterChunked({
      body: 'short body',
      charBudget: 9000,
      coverageRetries: 0,
      callForBody: async () => ({
        sentences: [1, 2].map((id) => ({ id, chapterId: 1, characterId: 'narrator', text: 'x' })),
      }),
      onSectionDone: (i, n) => calls.push([i, n]),
    });
    expect(calls).toEqual([[0, 2]]);
  });
});

describe('lastSpeakerId threading (#1758)', () => {
  /* Fake model: each paragraph "SPK:<id> …" is attributed to <id>; a paragraph
     with no SPK prefix is narrator. Lets a test script who "spoke last" per chunk. */
  function speakerAttribute(subBody: string): { sentences: SentenceOutput[] } {
    const paras = subBody.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    return {
      sentences: paras.map((text, i) => ({
        id: i + 1,
        chapterId: 1,
        characterId: text.startsWith('SPK:') ? text.slice(4).split(' ')[0] : 'narrator',
        text,
      })),
    };
  }

  it('seeds chunk 2 with the last non-narrator speaker of chunk 1', async () => {
    // Two paragraphs per chunk, budget forces a 2-chunk split.
    const body = ['SPK:egor line one here', 'narration here between', 'SPK:anton line two here', 'more narration text']
      .join('\n\n');
    const seen: Array<string | null> = [];
    const call = vi.fn(async (subBody: string, _p: string | null, seed: string | null) => {
      seen.push(seed);
      return speakerAttribute(subBody);
    });
    await runStage2ChapterChunked({ body, charBudget: 40, coverageRetries: 1, callForBody: call });
    expect(seen[0]).toBeNull();          // first chunk: no seed
    expect(seen[1]).toBe('egor');        // chunk 1's last spoken id
  });

  it('carries the prior speaker through an all-narration MIDDLE chunk', async () => {
    /* Empirically verified (chunk-boundary probe via splitBodyIntoChunks, see
       the #1758 fix report) that this body splits into exactly 3 chunks at
       charBudget=150 — [spoken, all-narration, narration] — with the middle
       chunk PURELY narration and long enough (>= STAGE2_MIN_EVALUABLE_WORDS
       attributable words) to survive mergeTinyChunks as its OWN isolated
       chunk rather than being folded into a neighbour. That makes seen[2]
       (chunk 2's seed) genuinely exercise lastSpokenSpeaker's `return
       incoming` fallback branch — chunk 1 contributes no spoken line, so
       chunk 2 must be seeded from what chunk 0 established, not from chunk 1. */
    const body = [
      'SPK:egor Egor turned toward the door and said something important before leaving the room quietly tonight.',
      'The hallway stretched long and silent, dust motes drifting through a single shaft of pale evening light that fell across the worn floorboards near the far wall.',
      'Somewhere below a clock ticked steadily, marking each second as the old house settled into its familiar nighttime creaks and quiet groaning timbers.',
    ].join('\n\n');
    const seen: Array<string | null> = [];
    const call = vi.fn(async (subBody: string, _p: string | null, seed: string | null) => {
      seen.push(seed);
      return speakerAttribute(subBody);
    });
    const result = await runStage2ChapterChunked({
      body,
      charBudget: 150,
      coverageRetries: 1,
      callForBody: call,
    });
    expect(result.chunkCount).toBe(3); // pins the 3-chunk split the fallback branch needs
    // seen[2] is the fallback assertion: chunk 1 (all-narration) added no spoken
    // line, so chunk 2 must still be seeded 'egor' — carried through, not reset.
    expect(seen).toEqual([null, 'egor', 'egor']);
  });
});

describe('lastSpokenSpeaker (#1758)', () => {
  function mkSentence(id: number, characterId: string): SentenceOutput {
    return { id, chapterId: 1, characterId, text: `sentence ${id}` };
  }

  it('returns the last non-narrator speaker id', () => {
    const sentences = [
      mkSentence(1, 'egor'),
      mkSentence(2, 'narrator'),
      mkSentence(3, 'anton'),
      mkSentence(4, 'narrator'),
    ];
    expect(lastSpokenSpeaker(sentences, null)).toBe('anton');
  });

  it('falls back to incoming when the chunk is all-narration', () => {
    const sentences = [mkSentence(1, 'narrator'), mkSentence(2, 'narrator')];
    expect(lastSpokenSpeaker(sentences, 'egor')).toBe('egor');
  });

  it('falls back to incoming on an empty sentence list', () => {
    expect(lastSpokenSpeaker([], 'egor')).toBe('egor');
  });

  it('returns null when all-narration and incoming is null', () => {
    const sentences = [mkSentence(1, 'narrator')];
    expect(lastSpokenSpeaker(sentences, null)).toBeNull();
  });
});

/* #2324 — every model call a chapter makes must be distinguishable, so its
   prompt and response land in their own handoff files. Before this, all of a
   chapter's calls shared one `2-ch{n}` key and each write deleted the previous
   response; the #2306 investigation found every recorded prompt on disk was a
   LAST chunk, which is exactly the chunk that does not fail. */
describe('runStage2ChapterChunked — per-call handoff sequence (#2324)', () => {
  it('passes NO sequence on the single-call path (filenames stay unchanged)', async () => {
    const call = vi.fn(
      async (
        subBody: string,
        _preceding: string | null,
        _lastSpeakerId: string | null,
        _callSeq: number | undefined,
      ) => fakeAttribute(subBody),
    );
    await runStage2ChapterChunked({
      body: makeBody(3),
      charBudget: 10_000,
      coverageRetries: 1,
      callForBody: call,
    });
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0][3]).toBeUndefined();
  });

  it('gives each section of a chunked chapter a distinct 1..N sequence', async () => {
    const call = vi.fn(
      async (
        subBody: string,
        _preceding: string | null,
        _lastSpeakerId: string | null,
        _callSeq: number | undefined,
      ) => fakeAttribute(subBody),
    );
    const out = await runStage2ChapterChunked({
      body: makeBody(10),
      charBudget: 80,
      coverageRetries: 1,
      callForBody: call,
    });
    expect(out.chunkCount).toBeGreaterThan(1);
    const seqs = call.mock.calls.map((c) => c[3]);
    // One number per call, all defined, all distinct, contiguous from 1.
    expect(seqs.every((s) => typeof s === 'number')).toBe(true);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
  });

  it('gives a COVERAGE RETRY its own sequence, so the failed attempt survives', async () => {
    /* The retry re-runs the same span. Keyed by section index it would reuse
       the section's number and the retry would overwrite the attempt that
       failed — losing precisely the evidence a retry exists to explain. */
    let first = true;
    const call = vi.fn(
      async (
        subBody: string,
        _preceding: string | null,
        _lastSpeakerId: string | null,
        _callSeq: number | undefined,
      ) => {
      if (first) {
        first = false;
        return { sentences: [] as SentenceOutput[] }; // fails coverage → retry
      }
      return fakeAttribute(subBody);
    },
    );
    await runStage2ChapterChunked({
      body: makeBody(10),
      charBudget: 80,
      coverageRetries: 2,
      callForBody: call,
    });
    const seqs = call.mock.calls.map((c) => c[3]);
    expect(call.mock.calls.length).toBeGreaterThan(1);
    expect(new Set(seqs).size).toBe(seqs.length); // no reuse across the retry
  });

  it('(#2342) numbers RETRIES on the single-call path, but keeps attempt 1 unnumbered', async () => {
    /* The single-call path used to pass `undefined` on EVERY attempt, so a
       retry wrote its handoff forensics under the same `2-ch{n}` key as
       attempt 1 — `writeInbox` rm's the previous outbox first, so a chapter
       that retried twice kept only the last attempt's prompt/response. Attempt
       1 must still read as `undefined` (byte-identical filenames for the
       overwhelmingly common no-retry case); only attempt 2+ get numbered.

       Numbers come from the SAME shared `callSeq` counter `callSectioned`
       uses (review round 3 follow-up below) — starting at 1, not at the raw
       `singleCallAttempt` value — so a retry here reads `1`, `2`, … rather
       than `2`, `3`, …; the exact number is incidental, only its uniqueness
       across BOTH paths matters (pinned by the collision test below). */
    const body = makeBody(3); // ~18 source words
    let call1 = 0;
    const call = vi.fn(
      async (
        subBody: string,
        _preceding: string | null,
        _lastSpeakerId: string | null,
        _callSeq: number | undefined,
      ) => {
        call1 += 1;
        if (call1 === 1) {
          // Very low, distinct coverage ratio → fails, retry #1.
          return { sentences: [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Paragraph' }] };
        }
        if (call1 === 2) {
          // Different (higher, still failing) ratio → not a deterministic
          // repeat of attempt 1, so the guard doesn't stop early.
          return {
            sentences: [
              { id: 1, chapterId: 1, characterId: 'narrator', text: 'Paragraph 1 has several words' },
            ],
          };
        }
        return fakeAttribute(subBody); // attempt 3: full coverage, passes
      },
    );
    const out = await runStage2ChapterChunked({
      body,
      charBudget: 10_000,
      coverageRetries: 2,
      callForBody: call,
    });
    expect(out.chunkCount).toBe(1);
    expect(call).toHaveBeenCalledTimes(3);
    const seqs = call.mock.calls.map((c) => c[3]);
    expect(seqs).toEqual([undefined, 1, 2]);
  });

  /* Review round 3 follow-up (#2342): the single-call path's retry counter
     (`singleCallAttempt`) and `callSectioned`'s counter were independent, both
     starting from "the next number after 1" — so a chapter that retries on
     the unchunked path and THEN falls into a forced deterministic re-split
     hands out the SAME number from both counters. `writeInbox` rm's the
     earlier response at a reused key, so the re-split's first section call
     silently destroyed the single-call retry's forensics — the exact failing
     attempt that justified escalating to a split in the first place. This
     test walks that exact sequence (single-call retry, THEN a forced
     re-split with real section calls) and pins that every numbered call
     gets a distinct sequence — the shape the test above (retries only, no
     split reached) cannot see. */
  it('gives the single-call retry and a forced re-split DISTINCT sequence numbers (no key collision)', async () => {
    const body = makeBody(6);
    const call = vi.fn(
      async (
        subBody: string,
        _preceding: string | null,
        _lastSpeakerId: string | null,
        _callSeq: number | undefined,
      ) => {
        // The whole body always returns the same one-sentence take — a
        // deterministic failure. Any strictly smaller span (a split section)
        // attributes cleanly.
        if (subBody.length >= body.length) {
          const full = fakeAttribute(subBody);
          return { ...full, sentences: full.sentences.slice(0, 1) };
        }
        return fakeAttribute(subBody);
      },
    );

    const out = await runStage2ChapterChunked({
      body,
      charBudget: 10_000, // single-call path selected first
      coverageRetries: 5,
      callForBody: call,
    });

    expect(out.chunkCount).toBeGreaterThan(1); // it really did re-split
    expect(out.coverage.ok).toBe(true);

    const seqs = call.mock.calls.map((c) => c[3]);
    expect(seqs[0]).toBeUndefined(); // attempt 1 keeps the historical unnumbered key
    const numbered = seqs.slice(1) as number[];
    expect(numbered.length).toBeGreaterThan(1); // the single-call retry PLUS ≥1 section call
    expect(numbered.every((n) => typeof n === 'number')).toBe(true);
    // The whole point: no number is handed out twice across the two paths.
    expect(new Set(numbered).size).toBe(numbered.length);
  });
});

/* #5145 — the grounding check on a CHUNKED chapter. Each section's take is judged
   against the WHOLE chapter's title + body (not its own section's), so a section
   that returns the preceding context (the chapter's own text from outside the
   section) is grounded, while one that returns invented text is retried by the
   coverage guard like any other failed take; the stitched check stays. */
describe('runStage2ChapterChunked — grounding on a chunked chapter (#5145)', () => {
  const INVENTED_SENTENCE = 'The merchant ships of the northern fleet departed under a pale and silent moon.';
  /* The ratio gates are not what these tests are about (an invented take of one
     paragraph is also a ratio outlier), so they are opened wide. */
  const WIDE = { minCoverageRatio: 0, maxCoverageRatio: 1000, endingTailWords: 8, minDupRun: 4 };
  const invented = (): { sentences: SentenceOutput[] } => ({
    sentences: [{ id: 1, chapterId: 1, characterId: 'narrator', text: INVENTED_SENTENCE }],
  });
  const body = makeBody(10);

  it('retries a section whose first take is invented, and the chapter ends grounded', async () => {
    let invalid = 0;
    const call = vi.fn(async (subBody: string, _p: string | null) => {
      if (subBody.includes('Paragraph 5 ') && invalid === 0) {
        invalid += 1;
        return invented();
      }
      return fakeAttribute(subBody);
    });
    const out = await runStage2ChapterChunked({
      body,
      charBudget: 80,
      coverageRetries: 1,
      coverageThresholds: WIDE,
      groundingTitle: 'Chapter One',
      callForBody: call,
    });
    expect(out.chunkCount).toBeGreaterThan(1);
    expect(call.mock.calls.length).toBe(out.chunkCount + 1); // the invented section was called twice
    expect(out.sentences.some((s) => s.text === INVENTED_SENTENCE)).toBe(false);
    expect(out.coverage.ungrounded).toBe(false);
    expect(out.coverage.ok).toBe(true);
  });

  it('does not judge a section ungrounded for returning the preceding context', async () => {
    const paras = body.split('\n\n');
    const call = vi.fn(async (subBody: string, _p: string | null) => {
      const own = fakeAttribute(subBody);
      if (!subBody.includes('Paragraph 10 ')) return own;
      // The last section also re-emits the two paragraphs before it: the chapter's own
      // text, but two thirds of this take is not in the section's own body.
      const context = [paras[7], paras[8]].map((text, i) => ({
        id: i + 1,
        chapterId: 1,
        characterId: 'narrator',
        text,
      }));
      return { sentences: [...context, ...own.sentences] };
    });
    const out = await runStage2ChapterChunked({
      body,
      charBudget: 40, // one paragraph per section
      coverageRetries: 1,
      coverageThresholds: WIDE,
      groundingTitle: 'Chapter One',
      callForBody: call,
    });
    expect(call.mock.calls.length).toBe(out.chunkCount); // no retry
    expect(out.coverage.ungrounded).toBe(false);
  });

  it('ends ungrounded when every section stays invented (the stitched check stays)', async () => {
    const call = vi.fn(async (_subBody: string, _p: string | null) => invented());
    const out = await runStage2ChapterChunked({
      body,
      charBudget: 80,
      coverageRetries: 1,
      coverageThresholds: WIDE,
      groundingTitle: 'Chapter One',
      callForBody: call,
    });
    expect(out.chunkCount).toBeGreaterThan(1);
    expect(out.coverage.ungrounded).toBe(true);
    expect(out.coverage.ok).toBe(false);
  });

  it('judges nothing when no grounding title is given (existing callers unchanged)', async () => {
    const call = vi.fn(async (_subBody: string, _p: string | null) => invented());
    const out = await runStage2ChapterChunked({
      body,
      charBudget: 80,
      coverageRetries: 1,
      coverageThresholds: WIDE,
      callForBody: call,
    });
    expect(out.coverage.ungrounded).toBe(false);
    expect(call.mock.calls.length).toBe(out.chunkCount); // no section retried
  });
});

describe('runStage2ChapterChunked on a small fallback target (#5625)', () => {
  const para = (n: number): string => 'The lamp guttered in the draught. '.repeat(Math.ceil(n / 34)).slice(0, n).trim();
  const run = async (body: string, charBudget: number): Promise<string[]> => {
    const prev = process.env.ANALYZER_NUM_CTX;
    process.env.ANALYZER_NUM_CTX = '8192';
    try {
      const guard = targetInputGuard({ engine: 'local', model: 'qwen3.5:4b' });
      const sent: string[] = [];
      await runStage2ChapterChunked({
        body,
        charBudget,
        coverageRetries: 0,
        callForBody: async (sub) => {
          guard('stage2', sub, sub);
          sent.push(sub);
          return fakeAttribute(sub);
        },
      });
      return sent;
    } finally {
      if (prev === undefined) delete process.env.ANALYZER_NUM_CTX;
      else process.env.ANALYZER_NUM_CTX = prev;
    }
  };

  it('splits a long middle paragraph past the depth cap and sends it (multi-chunk path)', async () => {
    const body = [para(3000), para(20000), para(3000)].join('\n\n');
    const sent = await run(body, 6000);
    expect(Math.max(...sent.map((x) => x.length))).toBeLessThanOrEqual(2096);
    // Coverage: a vacuous max (nothing sent) or a dropped piece must fail.
    expect(sent.join('').replace(/\s/g, '')).toBe(body.replace(/\s/g, ''));
  });

  it('splits a chapter that is one 34000-char paragraph (single-call path)', async () => {
    const body = para(34000);
    const sent = await run(body, 40_000);
    expect(Math.max(...sent.map((x) => x.length))).toBeLessThanOrEqual(2096);
    expect(sent.join('').replace(/\s/g, '')).toBe(body.replace(/\s/g, ''));
  });
});