/* Stage-1 cast-detection chunking (plan 219 / srv-40). Pins:
   - a within-budget chapter runs exactly ONE call and returns its raw roster
     (byte-identical to pre-chunking),
   - an over-budget chapter is split, each chunk detected, rosters UNIONed
     (a character recurring across chunks collapses to one entry),
   - each section is detected independently (the intra-chapter roster is NOT
     threaded — it amplified a small-model surname-smear on Russian),
   - a chunk that truncates is adaptively re-split rather than failing the
     chapter,
   - the local budget derives from num_ctx. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { warmOllamaNativeContext, _resetOllamaNativeContextForTest } from './ollama-native-context.js';
import { getResolvedOllamaUrl } from '../config/ollama-resolved.js';
import {
  runStage1ChapterChunked,
  resolveStage1ChunkCharBudget,
  stage1WindowTooSmallForPrompt,
  _resetStage1WindowWarningForTest,
  stage1ChunkBudgetForEngine,
  STAGE1_CLOUD_RESERVED_TOKENS,
  type Stage1ChunkRunOptions,
} from './stage1-chunk.js';
import { AnalyzerTruncatedError, AnalyzerReasoningOverflowError, AnalyzerTargetInputTooLargeError, TargetInputOverBudgetError } from './errors.js';
import { buildSystemInstruction, loadSkill, estimateInputTokens } from './gemini.js';
import { cloudBodyCharBudget, outputAwareBodyCharCap } from './token-budget.js';
import { buildStage1ChapterInbox } from '../routes/analysis.js';
import type { CharacterOutput } from '../handoff/schemas.js';
import { resolveCapacity, TODAY_LOCAL_CAPACITY } from './capacity.js';
import { targetInputGuard } from './index.js';
import { chapterChunkBudget, OUTPUT_HEAVY_CLOUD_RESERVED_TOKENS } from './chapter-chunker.js';

const gemini = () => resolveCapacity({ engine: 'gemini', model: 'gemma-4-31b-it' });

const char = (id: string, extra: Partial<CharacterOutput> = {}): CharacterOutput => ({
  id,
  name: id,
  role: 'role',
  color: '#fff',
  ...extra,
});

/* A minimal stand-in for the route's mergeRosterChapter: union by id, first
   wins. (The real merge's field-level rules are exercised by analysis tests.) */
const mergeRosters: Stage1ChunkRunOptions['mergeRosters'] = (running, chars) => {
  for (const c of chars) if (!running.has(c.id)) running.set(c.id, c);
};

/* A body with N paragraphs of `size` chars each, blank-line separated. */
const bodyOfParas = (n: number, size: number): string =>
  Array.from({ length: n }, (_, i) => `${String.fromCharCode(97 + (i % 26))}`.repeat(size)).join(
    '\n\n',
  );

describe('runStage1ChapterChunked', () => {
  it('runs ONE call and returns the raw roster when the body fits the budget', async () => {
    const callForBody = vi.fn(async () => ({ characters: [char('anton'), char('geser')] }));
    const out = await runStage1ChapterChunked({
      body: 'A short chapter.',
      charBudget: 9000,
      callForBody,
      mergeRosters,
    });
    expect(callForBody).toHaveBeenCalledTimes(1);
    expect(out.chunkCount).toBe(1);
    expect(out.characters.map((c) => c.id)).toEqual(['anton', 'geser']);
  });

  it('splits an over-budget body and unions per-chunk rosters (dedup by id)', async () => {
    // 6 paragraphs × 2000 chars = ~12K; budget 5000 → multiple chunks.
    const body = bodyOfParas(6, 2000);
    // Every chunk re-detects "anton"; each adds one unique character.
    let n = 0;
    const callForBody = vi.fn(async () => {
      n += 1;
      return { characters: [char('anton'), char(`extra${n}`)] };
    });
    const out = await runStage1ChapterChunked({
      body,
      charBudget: 5000,
      callForBody,
      mergeRosters,
    });
    expect(out.chunkCount).toBeGreaterThan(1);
    expect(callForBody).toHaveBeenCalledTimes(out.chunkCount);
    // "anton" appears once despite being detected in every chunk.
    expect(out.characters.filter((c) => c.id === 'anton')).toHaveLength(1);
    // every chunk's unique character survived.
    expect(out.characters.filter((c) => c.id.startsWith('extra'))).toHaveLength(out.chunkCount);
  });

  it('detects each section independently — does NOT thread the intra-chapter roster', async () => {
    // Threading the accumulated roster into later sections amplified a small-model
    // surname-smear on Russian (2026-06-16), so callForBody now takes ONLY the
    // sub-body — section context comes solely from the caller's book-level roster.
    const body = bodyOfParas(4, 3000);
    const callForBody = vi.fn(async (...args: unknown[]) => {
      expect(args).toHaveLength(1); // sub-body only, no roster argument
      return { characters: [char('anton')] };
    });
    await runStage1ChapterChunked({ body, charBudget: 4000, callForBody, mergeRosters });
    expect(callForBody.mock.calls.every((c) => c.length === 1)).toBe(true);
  });

  it('adaptively re-splits a chunk that truncates instead of failing', async () => {
    const body = bodyOfParas(4, 3000);
    let calls = 0;
    const callForBody = vi.fn(async (sub: string) => {
      calls += 1;
      // The first (largest) span truncates; smaller re-split spans succeed.
      if (sub.length > 4000) throw new AnalyzerTruncatedError('ollama', 'length', 2);
      return { characters: [char(`c${calls}`)] };
    });
    const out = await runStage1ChapterChunked({
      body,
      charBudget: 999999, // force the single-call path, then truncation → forced split
      callForBody,
      mergeRosters,
    });
    expect(out.characters.length).toBeGreaterThan(0);
  });

  it('re-throws a non-truncation error', async () => {
    const callForBody = vi.fn(async () => {
      throw new Error('boom');
    });
    await expect(
      runStage1ChapterChunked({ body: 'x', charBudget: 9000, callForBody, mergeRosters }),
    ).rejects.toThrow('boom');
  });

  it('does NOT split on AnalyzerReasoningOverflowError — splitting cannot shrink reasoning (#3084)', async () => {
    const err = new AnalyzerReasoningOverflowError('gemini', 'gemini-3.6-flash', 8100);
    const callForBody = vi.fn(async (_subBody: string): Promise<{ characters: CharacterOutput[] }> => {
      throw err;
    });
    await expect(
      runStage1ChapterChunked({ body: bodyOfParas(6, 200), charBudget: 9000, callForBody, mergeRosters }),
    ).rejects.toBe(err);
    expect(callForBody).toHaveBeenCalledTimes(1);
  });
});

describe('stage1ChunkBudgetForEngine', () => {
  it('derives a smaller budget from num_ctx for local engines', () => {
    // 16384 ctx × 0.7 × 2 = 22937 < configured 24000 → derived wins.
    expect(stage1ChunkBudgetForEngine(24000, 16384, 'local')).toBe(22937);
    // bigger ctx → bigger budget, capped at configured.
    expect(stage1ChunkBudgetForEngine(24000, 32768, 'local')).toBe(24000);
  });

  it('never chunks cloud engines (huge budget)', () => {
    expect(stage1ChunkBudgetForEngine(24000, 8192, 'gemini')).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('cloud stage-1 sizes to the token cap, not MAX_SAFE_INTEGER', () => {
    const ruBody = 'а'.repeat(60000);
    const budget = resolveStage1ChunkCharBudget(gemini(), ruBody);
    expect(budget).toBeLessThan(60000);
    expect(budget).toBeGreaterThan(2000);
  });

  it('local stage-1 input fraction knob lowers the budget', () => {
    // large `configured` so the num_ctx-derived value (not the min clamp) decides.
    const hi = stage1ChunkBudgetForEngine(100000, 16384, 'local', 0.7); // floor(16384*1.4)=22937
    const lo = stage1ChunkBudgetForEngine(100000, 16384, 'local', 0.4); // floor(16384*0.8)=13107
    expect(lo).toBeLessThan(hi);
  });
});

/* #1682 REGRESSION LOCK — a worst-case Cyrillic stage-1 request must clear the
   finite Gemma TPM guard (RequestExceedsTpmError fires when the ESTIMATED input
   tokens exceed the model TPM, 16000/min). This reconstructs the REAL call the
   route makes — the actual per-chapter cast-detection system instruction
   (`buildSystemInstruction` over `loadSkill('per_chapter_stage1')`, the largest
   analyzer skill) + the actual Phase-0a inbox (`buildStage1ChapterInbox`) with a
   full body sized by `resolveStage1ChunkCharBudget(gemini(), …)` and a
   conservative running roster — and asserts the same `estimateInputTokens` the
   limiter uses stays under the guard with margin.

   Using the REAL prompt (not a hand-faked string) is the point: if the skill or
   inbox scaffold grows, this test re-trips and forces the reservation to be
   re-tuned instead of silently dropping chapters again.

   RED/GREEN: with the prior 0-token reservation the body filled the full 12k
   cap and this construction estimated ~19.8k tokens (roster=60) — well OVER the
   16000 guard. With STAGE1_CLOUD_RESERVED_TOKENS=7000 it estimates ~13.2k.

   #1691: the roster is now LARGE (150 entries — past the old ~130-cast wall
   where the fixed-only reservation crossed the guard) and is fed into the
   body-size resolver, so the reservation scales with the whole-book cast. */
describe('#1682/#1691 — worst-case Cyrillic stage-1 request clears the Gemma TPM guard', () => {
  const GEMMA_TPM = 16000;
  const MARGIN_CEILING = 14500; // 16000 − 1500 safety margin

  /* A conservative running roster for a very large ensemble book: 150 characters,
     Cyrillic names, in the compact {id,name,role} shape buildStage1ChapterInbox
     renders. 150 deliberately exceeds the old fixed-reservation wall (~130). */
  const worstCaseRoster = (n: number): CharacterOutput[] =>
    Array.from({ length: n }, (_, i) => ({
      id: `personazh-imya-familiya-${i}`,
      name: `Антон Сергеевич Городецкий ${i}`,
      role: 'второстепенный персонаж',
      color: '#ffffff',
    }));

  it('the full request (system + scaffold + roster + body) estimates under the guard', async () => {
    const skill = await loadSkill('per_chapter_stage1');
    const systemInstruction = buildSystemInstruction(skill, 'ru', 'per_chapter_stage1');

    // 150-entry running roster — the whole-book cast of a large ensemble.
    const roster = worstCaseRoster(150);

    // Body sized exactly the way the route sizes it for a huge Cyrillic chapter,
    // with the same roster fed into the resolver so the reservation shrinks the
    // body budget by the roster's injected size (#1691).
    const bodyBudget = resolveStage1ChunkCharBudget(gemini(), 'а'.repeat(120000), roster);
    const body = 'а'.repeat(bodyBudget);

    const inbox = buildStage1ChapterInbox(
      'm_1682',
      'Ночной дозор',
      { id: 12, title: 'Глава двенадцатая', body },
      roster,
      [],
      'Сергей Лукьяненко',
    );

    const estimated = estimateInputTokens(systemInstruction, [
      { role: 'user', parts: [{ text: inbox }] },
    ]);

    // Primary invariant: clears the hard limiter guard.
    expect(estimated).toBeLessThanOrEqual(GEMMA_TPM);
    // Stronger lock: stays under the guard with the intended safety margin.
    expect(estimated).toBeLessThanOrEqual(MARGIN_CEILING);
  });

  it('proves the reservation is load-bearing: it shrinks the body budget by the reserved tokens', () => {
    // With reservedTokens=0 (the pre-#1682 behaviour) the body alone fills the
    // full cap, leaving no room for system+scaffold+roster — which is what blew
    // the guard. The reservation removes 7000 tokens' worth of Cyrillic chars.
    const zeroReserveBudget = cloudBodyCharBudget('а'.repeat(120000), 0, 0);
    const reservedBudget = cloudBodyCharBudget('а'.repeat(120000), 0, STAGE1_CLOUD_RESERVED_TOKENS);
    // The reservation genuinely shrinks the body budget by ~7000 tokens worth of
    // Cyrillic chars (7000 × 2.5), which is what buys back the TPM headroom.
    expect(reservedBudget).toBe(zeroReserveBudget - STAGE1_CLOUD_RESERVED_TOKENS * 2.5);
  });

  it('scales the reservation with the running roster — a 150-cast roster shrinks the budget below a 60-cast one (#1691)', () => {
    // The whole point of #1691: the body budget must SHRINK as the book's cast
    // grows, else the worst-case request crosses the guard at ~130 cast.
    const cyr = 'а'.repeat(120000);
    const budget60 = resolveStage1ChunkCharBudget(gemini(), cyr, worstCaseRoster(60));
    const budget150 = resolveStage1ChunkCharBudget(gemini(), cyr, worstCaseRoster(150));
    expect(budget150).toBeLessThan(budget60);
  });
});

/* #5801 step 3 — the clamped (short-context) window reserves the fixed stage-1 prompt. Mocked /api/show only. */
describe('#5801 — stage-1 sections sized for the fixed prompt on a short-context model', () => {
  const warm = async (model: string, nativeContext: number) => {
    const show = vi.fn(async () => new Response(JSON.stringify({ model_info: { 'arch.context_length': nativeContext } }), { status: 200 }));
    await warmOllamaNativeContext(getResolvedOllamaUrl(), model, { fetchImpl: show as unknown as typeof fetch });
  };
  const reset = () => {
    _resetOllamaNativeContextForTest();
    _resetStage1WindowWarningForTest();
  };
  beforeEach(reset);
  afterEach(() => {
    reset();
    vi.restoreAllMocks();
  });

  it('(a) pins the sizing from a mocked /api/show context', async () => {
    await warm('gemma2:2b', 8192);
    expect(resolveStage1ChunkCharBudget(resolveCapacity({ engine: 'local', model: 'gemma2:2b' }))).toBe(Math.max(2000, Math.min(Math.floor((8192 - 7000) * 2), outputAwareBodyCharCap(8192) as number)));
    expect(resolveStage1ChunkCharBudget(resolveCapacity({ engine: 'local', model: 'gemma2:2b' }))).toBe(2096);
    _resetOllamaNativeContextForTest();
    await warm('gemma2:2b', 16384);
    expect(resolveStage1ChunkCharBudget(resolveCapacity({ engine: 'local', model: 'gemma2:2b' }))).toBe(
      Math.min(Math.floor(16384 * 0.7 * 2), Math.floor((16384 - 7000) * 2), outputAwareBodyCharCap(16384) as number),
    );
    _resetOllamaNativeContextForTest();
    await warm('gemma2:2b', 262144);
    expect(resolveStage1ChunkCharBudget(resolveCapacity({ engine: 'local', model: 'gemma2:2b' }))).toBe(24000);
    _resetOllamaNativeContextForTest();
    expect(resolveStage1ChunkCharBudget(resolveCapacity({ engine: 'local', model: 'gemma2:2b' }))).toBe(24000);
  });

  /* Review finding: sized with the running roster in the real request. A roster that leaves the section
     room must leave the answer room too (input + the ~500-token reserved answer within 8192); one that
     fills the window alone is the floor-and-warn case (the roster by itself overflows, so nothing can). */
  it.each([
    ['Latin', 60, 'en', 'a', 'Anton Gorodetsky', 'a supporting character'],
    ['Cyrillic', 40, 'ru', 'а', 'Антон Городецкий', 'второстепенный персонаж'],
    ['Cyrillic', 20, 'ru', 'а', 'Антон Городецкий', 'второстепенный персонаж'],
  ])('(b) the real %s stage-1 request, roster %i, fits the 8192 served window', async (_name, rosterSize, lang, ch, nameBase, role) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await warm('gemma2:2b', 8192);
    const capacity = resolveCapacity({ engine: 'local', model: 'gemma2:2b' });
    const roster: CharacterOutput[] = Array.from({ length: rosterSize }, (_, i) => ({
      id: `personazh-${i}`,
      name: `${nameBase} ${i}`,
      role,
      color: '#ffffff',
    }));
    const budget = resolveStage1ChunkCharBudget(capacity, ch.repeat(60000), roster);
    const body = ch.repeat(budget);
    const skill = await loadSkill('per_chapter_stage1');
    const system = buildSystemInstruction(skill, lang, 'per_chapter_stage1');
    const inbox = buildStage1ChapterInbox('m_5801', 'Book', { id: 1, title: 'Chapter', body }, roster, [], 'Author');
    const estimated = estimateInputTokens(system, [{ role: 'user', parts: [{ text: inbox }] }]);
    if (budget > 2000) {
      expect(estimated).toBeLessThanOrEqual(8192 - 500);
    } else {
      expect(stage1WindowTooSmallForPrompt(capacity, roster)).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
    }
  });

  /* A Windows checkout (core.autocrlf=true) loads the skill with CRLF line endings; each extra CR is a
     char the estimator counts, so the real request overshot the window the section was sized for. The
     system instruction is built from the LF-normalised skill, so both checkouts send the same request. */
  it('(b2) a CRLF-checked-out skill yields the same system instruction and still fits the 8192 window', async () => {
    await warm('gemma2:2b', 8192);
    const capacity = resolveCapacity({ engine: 'local', model: 'gemma2:2b' });
    const roster: CharacterOutput[] = Array.from({ length: 20 }, (_, i) => ({
      id: `personazh-${i}`,
      name: `Антон Городецкий ${i}`,
      role: 'второстепенный персонаж',
      color: '#ffffff',
    }));
    const body = 'а'.repeat(resolveStage1ChunkCharBudget(capacity, 'а'.repeat(60000), roster));
    const skill = (await loadSkill('per_chapter_stage1')).replace(/\r\n/g, '\n');
    const system = buildSystemInstruction(skill.replace(/\n/g, '\r\n'), 'ru', 'per_chapter_stage1');
    expect(system).toBe(buildSystemInstruction(skill, 'ru', 'per_chapter_stage1'));
    const inbox = buildStage1ChapterInbox('m_5801', 'Book', { id: 1, title: 'Chapter', body }, roster, [], 'Author');
    expect(estimateInputTokens(system, [{ role: 'user', parts: [{ text: inbox }] }])).toBeLessThanOrEqual(8192);
  });

  /* Review finding: the section ignored the running roster and left no output room, so a grown cast
     filled the window. Input must stay well below 8192 (the answer shares num_ctx) at every roster size
     until the roster alone exceeds the window, where the floor + warning apply instead. */
  const rosterOf = (n: number, nameOf: (i: number) => string): CharacterOutput[] =>
    Array.from({ length: n }, (_, i) => ({ id: `character-name-${i}`, name: nameOf(i), role: 'supporting', color: '#ffffff' }));
  const scripts: Array<[string, string, string, (i: number) => string]> = [
    ['Latin', 'en', 'a', (i) => `Firstname Lastname ${i}`],
    ['Cyrillic', 'ru', 'а', (i) => `Имя Фамилия ${i}`],
    ['Japanese', 'ja', 'あ', (i) => `名前 姓${i}`],
  ];
  it.each(scripts.flatMap(([n, lang, ch, nameOf]) => [0, 20, 40, 80].map((r) => [r, n, lang, ch, nameOf] as const)))(
    '(e) roster %i, %s: the real request leaves output headroom below the 8192 window',
    async (rosterSize, _n, lang, ch, nameOf) => {
      await warm('gemma2:2b', 8192);
      const capacity = resolveCapacity({ engine: 'local', model: 'gemma2:2b' });
      const roster = rosterOf(rosterSize, nameOf);
      const budget = resolveStage1ChunkCharBudget(capacity, ch.repeat(60000), roster);
      expect(budget).toBeGreaterThanOrEqual(2000);
      const skill = await loadSkill('per_chapter_stage1');
      const system = buildSystemInstruction(skill, lang, 'per_chapter_stage1');
      const inbox = buildStage1ChapterInbox('m_5801', 'Book', { id: 1, title: 'Chapter', body: ch.repeat(budget) }, roster, [], 'Author');
      const estimated = estimateInputTokens(system, [{ role: 'user', parts: [{ text: inbox }] }]);
      // At the 2000-char floor a large roster is the warned too-small case, not a sizing failure.
      if (budget > 2000) expect(estimated).toBeLessThanOrEqual(8192 - 500);
    },
  );

  it('(e2) the section shrinks as the roster grows, bottoms out at the floor, and a roster that fills the window warns', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await warm('gemma2:2b', 8192);
    const capacity = resolveCapacity({ engine: 'local', model: 'gemma2:2b' });
    const sizes = [0, 5, 20, 80, 400].map((n) => resolveStage1ChunkCharBudget(capacity, '', rosterOf(n, scripts[1][3])));
    for (let i = 1; i < sizes.length; i++) expect(sizes[i]).toBeLessThanOrEqual(sizes[i - 1]);
    expect(sizes[0]).toBeGreaterThan(sizes[4]);
    expect(sizes[4]).toBe(2000);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(stage1WindowTooSmallForPrompt(capacity, rosterOf(400, scripts[1][3]))).toBe(true);
    expect(stage1WindowTooSmallForPrompt(capacity, [])).toBe(false);
  });

  it('(c) a window smaller than the prompt keeps the floor, warns once per model, never refuses', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await warm('phi3:3.8b-mini-4k', 4096);
    const capacity = resolveCapacity({ engine: 'local', model: 'phi3:3.8b-mini-4k' });
    expect(resolveStage1ChunkCharBudget(capacity)).toBe(2000);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('model phi3:3.8b-mini-4k serves a 4096-token window, smaller than the stage-1 prompt');
    expect(resolveStage1ChunkCharBudget(capacity)).toBe(2000);
    expect(warn).toHaveBeenCalledTimes(1);

    expect(stage1WindowTooSmallForPrompt(capacity)).toBe(true);
    await warm('gemma2:2b', 8192);
    expect(stage1WindowTooSmallForPrompt(resolveCapacity({ engine: 'local', model: 'gemma2:2b' }))).toBe(false);
    expect(stage1WindowTooSmallForPrompt({ ...TODAY_LOCAL_CAPACITY(32768) })).toBe(false);
    expect(stage1WindowTooSmallForPrompt(undefined)).toBe(false);
  });

  /* Review finding: chapterChunkBudget (emotion, instruct, script review) sizes through the stage-1 resolver,
     so its too-small window logged the "stage-1 prompt" wording and used up stage 1's once-per-model slot. */
  it('(c2) an output-heavy pass names itself in the too-small warning and does not use up stage 1’s slot', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await warm('phi3:3.8b-mini-4k', 4096);
    const capacity = resolveCapacity({ engine: 'local', model: 'phi3:3.8b-mini-4k' });
    chapterChunkBudget(capacity, 0, '', OUTPUT_HEAVY_CLOUD_RESERVED_TOKENS, false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('smaller than the output-heavy pass prompt');
    expect(String(warn.mock.calls[0][0])).not.toContain('stage-1');
    resolveStage1ChunkCharBudget(capacity);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[1][0])).toContain('smaller than the stage-1 prompt');
    chapterChunkBudget(capacity, 0, '', OUTPUT_HEAVY_CLOUD_RESERVED_TOKENS, false);
    resolveStage1ChunkCharBudget(capacity);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('(d) an unclamped capacity at 8192 keeps today’s 11468', () => {
    expect(resolveStage1ChunkCharBudget(TODAY_LOCAL_CAPACITY(8192))).toBe(11468);
  });
});

describe('a target-budget truncation that cannot split further escapes as the refusal (#3084 P30)', () => {
  const refusal = () => new AnalyzerTargetInputTooLargeError('ollama', 'qwen3.5:4b', 'Ollama (qwen3.5:4b)', 32768, 'context');

  it('an unsplittable span: the single-call path rethrows the refusal, not a truncation', async () => {
    const r = refusal();
    const err = await runStage1ChapterChunked({
      body: 'x'.repeat(50), // one "sentence", no paragraph or sentence break
      charBudget: 10_000,
      callForBody: async () => {
        throw new TargetInputOverBudgetError(r);
      },
      mergeRosters: () => {},
    }).catch((e: unknown) => e);
    expect(err).toBe(r);
  });

  it('a refusal splits down to an unsplittable unit, which rethrows the refusal, not a truncation', async () => {
    const r = refusal();
    const calls: string[] = [];
    const err = await runStage1ChapterChunked({
      body: 'The lamp guttered. '.repeat(40),
      charBudget: 10_000,
      callForBody: async (sub) => {
        calls.push(sub);
        throw new TargetInputOverBudgetError(r);
      },
      mergeRosters: () => {},
    }).catch((e: unknown) => e);
    expect(err).toBe(r);
    expect(calls.length).toBeGreaterThan(1); // it split before giving up (a refusal ignores maxSplitDepth)
  });

  it('#5625 — the real guard at an 8192 target (cap 2096): a 24078-char chapter splits past the depth cap and is sent, not refused', async () => {
    const prev = process.env.ANALYZER_NUM_CTX;
    process.env.ANALYZER_NUM_CTX = '8192';
    try {
      const guard = targetInputGuard({ engine: 'local', model: 'qwen3.5:4b' });
      const sent: number[] = [];
      const result = await runStage1ChapterChunked({
        body: 'The lamp guttered in the draught. '.repeat(708), // 24072 chars, one paragraph: the primary's single 24000-char chunk
        charBudget: 30_000,
        callForBody: async (sub) => {
          guard('stage1', sub, sub);
          sent.push(sub.length);
          return { characters: [] };
        },
        mergeRosters: () => {},
      });
      expect(result.characters).toEqual([]);
      expect(Math.max(...sent)).toBeLessThanOrEqual(2096);
      expect(sent.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(24000);
    } finally {
      if (prev === undefined) delete process.env.ANALYZER_NUM_CTX;
      else process.env.ANALYZER_NUM_CTX = prev;
    }
  });

  it('a model truncation still escapes as a truncation', async () => {
    const err = await runStage1ChapterChunked({
      body: 'x'.repeat(50),
      charBudget: 10_000,
      callForBody: async () => {
        throw new AnalyzerTruncatedError('ollama', 'length', 10);
      },
      mergeRosters: () => {},
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AnalyzerTruncatedError);
    expect(err).not.toBeInstanceOf(AnalyzerTargetInputTooLargeError);
  });
});
