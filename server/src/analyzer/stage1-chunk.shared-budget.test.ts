/* #5801 review pass 3 (owner decisions 2026-12-13: trim the running roster to fit; the running roster and the
   series prior share ONE budget). Pins, on a mocked 8192 window:
   - the series prior is counted: every request the route would send fits, whatever the prior's size;
   - a CJK chapter is "too small" by the trim's own script-aware sum, and a mixed-script chapter's floor section is
     priced at its densest window;
   - the answer reserve is the measured stage-1 reply, not a guess;
   - recency is relative to the chapter being analysed. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { warmOllamaNativeContext, _resetOllamaNativeContextForTest } from './ollama-native-context.js';
import { getResolvedOllamaUrl } from '../config/ollama-resolved.js';
import {
  resolveStage1ChunkCharBudget,
  stage1WindowTooSmallForPrompt,
  stage1WindowShortfall,
  stage1CastTrimmed,
  trimStage1CastToFit,
  renderSeriesPriorBlock,
  STAGE1_CLAMPED_FIXED_PROMPT_TOKENS,
  STAGE1_CLAMPED_ANSWER_RESERVE_TOKENS,
  _resetStage1WindowWarningForTest,
} from './stage1-chunk.js';
import { buildSystemInstruction, loadSkill, estimateInputTokens } from './gemini.js';
import { charsPerTokenForText } from './token-budget.js';
import { buildStage1ChapterInbox, type SeriesPriorCharacter } from '../routes/analysis.js';
import type { CharacterOutput } from '../handoff/schemas.js';
import { resolveCapacity } from './capacity.js';

/* estimateInputTokens adds a flat 1000 to every request as its own safety margin. The reserve below is explicit,
   so the oracle strips that margin instead of leaning on it to cover the answer. */
const ESTIMATOR_FLAT_MARGIN = 1000;

const warm = async (model: string, nativeContext: number) => {
  const show = vi.fn(async () => new Response(JSON.stringify({ model_info: { 'arch.context_length': nativeContext } }), { status: 200 }));
  await warmOllamaNativeContext(getResolvedOllamaUrl(), model, { fetchImpl: show as unknown as typeof fetch });
};

const rosterOf = (n: number, nameOf: (i: number) => string, role: string): CharacterOutput[] =>
  Array.from({ length: n }, (_, i) => ({ id: `personazh-${i}`, name: nameOf(i), role, color: '#ffffff' }));
const ruRoster = (n: number) => rosterOf(n, (i) => `Антон Городецкий ${i}`, 'второстепенный персонаж');
const enRoster = (n: number) => rosterOf(n, (i) => `Anton Gorodetsky ${i}`, 'a supporting character');
/* The shape dedupSeriesPrior produces: id, name, two aliases, one source-book title. */
const ruPrior = (n: number, books = 1): SeriesPriorCharacter[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `seriya-${i}`,
    name: `Светлана Завулон ${i}`,
    aliases: [`Света ${i}`, `Светлана ${i}`],
    fromBookTitles: Array.from({ length: books }, (_b, b) => `Ночной дозор ${b}`),
  }));
const enPrior = (n: number): SeriesPriorCharacter[] =>
  Array.from({ length: n }, (_, i) => ({ id: `series-${i}`, name: `Svetlana Zavulon ${i}`, aliases: [`Sveta ${i}`, `Svetlana ${i}`], fromBookTitles: ['Night Watch'] }));

const reset = () => {
  _resetOllamaNativeContextForTest();
  _resetStage1WindowWarningForTest();
};
beforeEach(reset);
afterEach(() => {
  reset();
  vi.restoreAllMocks();
});

/* The request the route sends for one section: system + inbox with the lists the trim leaves + a section of the
   size the resolver gives, in tokens net of the estimator's margin. */
const requestTokens = async (lang: string, body: string, roster: CharacterOutput[], prior: SeriesPriorCharacter[]) => {
  const capacity = resolveCapacity({ engine: 'local', model: 'gemma2:2b' });
  const budget = resolveStage1ChunkCharBudget(capacity, body, roster, 'stage-1', { seriesPrior: prior });
  const sent = trimStage1CastToFit(capacity, roster, body, { seriesPrior: prior });
  const system = buildSystemInstruction(await loadSkill('per_chapter_stage1'), lang, 'per_chapter_stage1');
  const inbox = buildStage1ChapterInbox('m_5801', 'Book', { id: 1, title: 'Chapter', body: body.slice(0, budget) }, sent.roster, sent.seriesPrior, 'Author');
  return { tokens: estimateInputTokens(system, [{ role: 'user', parts: [{ text: inbox }] }]) - ESTIMATOR_FLAT_MARGIN, sent, budget };
};

describe('#5801 pass 3 — the series prior shares the roster’s budget', () => {
  it.each([0, 10, 20, 40].flatMap((p) => [['ru', p] as const, ['en', p] as const]))(
    '%s chapter, 20 running characters, %i series entries: the request plus the answer reserve fits 8192',
    async (script, priorSize) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await warm('gemma2:2b', 8192);
      const ru = script === 'ru';
      const body = (ru ? 'а' : 'a').repeat(60000);
      const { tokens } = await requestTokens(ru ? 'ru' : 'en', body, ru ? ruRoster(20) : enRoster(20), ru ? ruPrior(priorSize) : enPrior(priorSize));
      expect(tokens + STAGE1_CLAMPED_ANSWER_RESERVE_TOKENS).toBeLessThanOrEqual(8192);
    },
  );

  it('this book’s characters come first: the prior only gets what the running roster leaves', async () => {
    await warm('gemma2:2b', 8192);
    const capacity = resolveCapacity({ engine: 'local', model: 'gemma2:2b' });
    const body = 'a'.repeat(60000);
    const small = trimStage1CastToFit(capacity, enRoster(2), body, { seriesPrior: enPrior(40) });
    expect(small.roster).toHaveLength(2); // the whole (tiny) roster, before any series entry
    expect(small.seriesPrior.length).toBeGreaterThan(0);
    expect(small.seriesPrior.length).toBeLessThan(40);
    const big = trimStage1CastToFit(capacity, enRoster(200), body, { seriesPrior: enPrior(40) });
    expect(big.seriesPrior).toHaveLength(0); // the roster alone fills the budget
    expect(big.roster.length).toBeGreaterThan(0);
    expect(stage1CastTrimmed(capacity, enRoster(2), body, { seriesPrior: enPrior(40) })).toBe(true);
    expect(stage1CastTrimmed(capacity, enRoster(2), body, { seriesPrior: [] })).toBe(false);
  });

  it('series entries rank by appearance count across the prior books, then by their given order', async () => {
    await warm('gemma2:2b', 8192);
    const capacity = resolveCapacity({ engine: 'local', model: 'gemma2:2b' });
    const prior = [...enPrior(30), { ...enPrior(1)[0], id: 'in-three-books', fromBookTitles: ['One', 'Two', 'Three'] }];
    const kept = trimStage1CastToFit(capacity, [], 'a'.repeat(60000), { seriesPrior: prior }).seriesPrior;
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(prior.length);
    expect(kept.map((p) => p.id)).toContain('in-three-books'); // last in the list, ranked first
    expect(kept.filter((p) => p.id !== 'in-three-books').map((p) => p.id)).toEqual(prior.slice(0, kept.length - 1).map((p) => p.id)); // ties keep order
  });

  it('an unclamped window sends both lists untouched', async () => {
    const roster = enRoster(200);
    const prior = enPrior(200);
    const out = trimStage1CastToFit(resolveCapacity({ engine: 'local', model: 'gemma2:2b' }), roster, '', { seriesPrior: prior });
    expect(out.roster).toBe(roster);
    expect(out.seriesPrior).toBe(prior);
  });

  it('the console warning says how many of each list the request carries', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await warm('gemma2:2b', 8192);
    const capacity = resolveCapacity({ engine: 'local', model: 'gemma2:2b' });
    resolveStage1ChunkCharBudget(capacity, 'a'.repeat(60000), enRoster(2), 'stage-1', { seriesPrior: enPrior(40) });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/carries 2 of the 2 roster characters and \d+ of the 40 series characters/);
  });
});

/* #5801 pass 4 — the pass-3 fit tests ran only at 8192, where the 2000/2096-char floor hides the prior's chars in the
   section sizing, and always with a roster that used the whole budget so the prior trimmed to nothing. */
describe('#5801 pass 4 — the prior at a window whose floor does not hide it', () => {
  it.each([
    ['ru', 3, 150],
    ['ru', 0, 200],
    ['en', 3, 200],
    ['en', 0, 200],
  ] as const)('%s chapter, %i running characters, %i series entries: the request plus the answer reserve fits 16384', async (script, rosterSize, priorSize) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await warm('gemma2:2b', 16384);
    const ru = script === 'ru';
    const body = (ru ? 'а' : 'a').repeat(80000);
    const { tokens, sent } = await requestTokens(ru ? 'ru' : 'en', body, ru ? ruRoster(rosterSize) : enRoster(rosterSize), ru ? ruPrior(priorSize) : enPrior(priorSize));
    expect(sent.seriesPrior.length).toBeGreaterThan(0); // the window has room for some prior, so the sizing must account for it
    expect(tokens + STAGE1_CLAMPED_ANSWER_RESERVE_TOKENS).toBeLessThanOrEqual(16384);
  });

  /* A small roster leaves room for some prior at 8192: what is kept is exactly what fits, header included. */
  it.each([
    ['en', 3, 40],
    ['ru', 0, 40],
  ] as const)('%s chapter, %i running characters, %i series entries at 8192: the prior kept is the longest prefix that fits, header priced', async (script, rosterSize, priorSize) => {
    await warm('gemma2:2b', 8192);
    const capacity = resolveCapacity({ engine: 'local', model: 'gemma2:2b' });
    const ru = script === 'ru';
    const body = (ru ? 'а' : 'a').repeat(60000);
    const roster = ru ? ruRoster(rosterSize) : enRoster(rosterSize);
    const prior = ru ? ruPrior(priorSize) : enPrior(priorSize);
    const kept = trimStage1CastToFit(capacity, roster, body, { seriesPrior: prior });
    expect(kept.roster).toHaveLength(rosterSize);
    expect(kept.seriesPrior.length).toBeGreaterThan(0);
    expect(kept.seriesPrior.length).toBeLessThan(priorSize);
    const rosterTokens = roster.length
      ? (() => {
          const j = JSON.stringify(roster.map((c) => ({ id: c.id, name: c.name, role: c.role })), null, 2);
          return j.length / charsPerTokenForText(j);
        })()
      : 0;
    const priorTokens = (k: number) => {
      const block = renderSeriesPriorBlock(prior.slice(0, k));
      return block.length / charsPerTokenForText(block);
    };
    const budget = 8192 - STAGE1_CLAMPED_ANSWER_RESERVE_TOKENS - STAGE1_CLAMPED_FIXED_PROMPT_TOKENS - 2000 / charsPerTokenForText(body.slice(0, 2000));
    expect(rosterTokens + priorTokens(kept.seriesPrior.length)).toBeLessThanOrEqual(budget);
    expect(rosterTokens + priorTokens(kept.seriesPrior.length + 1)).toBeGreaterThan(budget); // one more entry would not fit
  });
});

describe('#5801 pass 3 — CJK and mixed scripts', () => {
  it('a Japanese chapter at 8192 is too small by the trim’s own sum, and the trim message never claims a fit', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await warm('gemma2:2b', 8192);
    const capacity = resolveCapacity({ engine: 'local', model: 'gemma2:2b' });
    const body = 'あ'.repeat(60000);
    expect(stage1WindowTooSmallForPrompt(capacity, undefined, body)).toBe(true);
    expect(stage1WindowTooSmallForPrompt(capacity, undefined, 'a'.repeat(60000))).toBe(false);
    resolveStage1ChunkCharBudget(capacity, body, ruRoster(40));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).not.toContain('so it fits');
  });

  /* The input fits (5900 + the densest 2000-char section), only the answer room is short: the log prints the figure the
     check used and does not claim the prompt is truncated. */
  it('a window that fits the input but not the answer says so, with the real figure, and never claims truncation', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await warm('gemma2:2b', 8192);
    const capacity = resolveCapacity({ engine: 'local', model: 'gemma2:2b' });
    const body = 'あ'.repeat(60000);
    const shortfall = stage1WindowShortfall(capacity, undefined, body)!;
    expect(shortfall.promptTruncated).toBe(false);
    expect(shortfall.neededTokens).toBeGreaterThan(8192);
    expect(stage1WindowTooSmallForPrompt(capacity, undefined, body)).toBe(true);
    resolveStage1ChunkCharBudget(capacity, body, []);
    const text = String(warn.mock.calls[0][0]);
    expect(text).toContain(`~${shortfall.neededTokens} tokens`);
    expect(text).not.toContain('7000');
    expect(text).not.toContain('truncate');
    expect(text).toContain('answer');
  });

  it('a window smaller than the input itself says the prompt is truncated, with the real figure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await warm('phi3:3.8b-mini-4k', 4096);
    const capacity = resolveCapacity({ engine: 'local', model: 'phi3:3.8b-mini-4k' });
    const shortfall = stage1WindowShortfall(capacity, undefined, 'a'.repeat(60000))!;
    expect(shortfall.promptTruncated).toBe(true);
    resolveStage1ChunkCharBudget(capacity, 'a'.repeat(60000), []);
    const text = String(warn.mock.calls[0][0]);
    expect(text).toContain('smaller than the stage-1 prompt');
    expect(text).toContain(`~${shortfall.neededTokens} tokens`);
    expect(text).toContain('truncate the prompt');
    expect(stage1WindowShortfall(resolveCapacity({ engine: 'local', model: 'phi3:3.8b-mini-4k' }), undefined, 'a'.repeat(60000))).toEqual(shortfall);
  });

  /* A Latin chapter with a short Japanese passage: a 2000-char section can hold the whole passage, so the floor is
     priced at that densest window, not at the chapter’s (nearly Latin) average. */
  it('prices the floor section at the densest window: a Latin chapter with a Japanese passage fits every request, per part', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await warm('gemma2:2b', 8192);
    const capacity = resolveCapacity({ engine: 'local', model: 'gemma2:2b' });
    const passage = 'あ'.repeat(600);
    const body = `${'a'.repeat(30000)}\n\n${passage}\n\n${'a'.repeat(30000)}`;
    const average = charsPerTokenForText(body);
    const densest = charsPerTokenForText(`${'a'.repeat(700)}${passage}${'a'.repeat(700)}`);
    expect(densest).toBeLessThan(average - 0.5);
    const roster = enRoster(40);
    const prior = enPrior(20);
    const sent = trimStage1CastToFit(capacity, roster, body, { seriesPrior: prior });
    // Per part: the fixed prompt, each list at its own rate, and the densest 2000-char window at its own rate.
    const fixed = (await requestTokens('en', '', [], [])).tokens;
    const json = (v: unknown) => JSON.stringify(v, null, 2);
    const rosterTokens = sent.roster.length ? json(sent.roster.map((c) => ({ id: c.id, name: c.name, role: c.role }))).length / charsPerTokenForText(json(sent.roster)) : 0;
    const priorTokens = sent.seriesPrior.length ? json(sent.seriesPrior).length / charsPerTokenForText(json(sent.seriesPrior)) : 0;
    const sectionTokens = 2000 / densest;
    expect(fixed + rosterTokens + priorTokens + sectionTokens + STAGE1_CLAMPED_ANSWER_RESERVE_TOKENS).toBeLessThanOrEqual(8192);
    // The same lists priced at the chapter AVERAGE rate would have been kept longer.
    expect(trimStage1CastToFit(capacity, roster, 'a'.repeat(60000), { seriesPrior: prior }).roster.length).toBeGreaterThan(sent.roster.length);
  });
});

describe('#5801 pass 3 — the answer reserve is measured', () => {
  it('is the recorded E112 stage-1 reply (4103 chars, ~1026 tokens) rounded up, not a guess', () => {
    const reply = readFileSync(new URL('../../../docs/testing/onbox-gemini-rerun-results/E112/gemma-stage1-ch2-raw-reply.json', import.meta.url), 'utf8');
    const measured = Math.ceil(reply.length / charsPerTokenForText(reply));
    expect(measured).toBeGreaterThan(1000);
    expect(STAGE1_CLAMPED_ANSWER_RESERVE_TOKENS).toBeGreaterThanOrEqual(measured);
    expect(STAGE1_CLAMPED_ANSWER_RESERVE_TOKENS).toBeLessThanOrEqual(measured + 100);
  });

  it('the fixed prompt is measured net of the estimator’s flat margin, so the reserve is not double-counted or hidden', async () => {
    const skill = await loadSkill('per_chapter_stage1');
    const inbox = buildStage1ChapterInbox('m_5801', 'Book', { id: 1, title: 'Chapter', body: '' }, [], [], 'Author');
    const nets = ['en', 'ru', 'ja'].map(
      (lang) => estimateInputTokens(buildSystemInstruction(skill, lang, 'per_chapter_stage1'), [{ role: 'user', parts: [{ text: inbox }] }]) - ESTIMATOR_FLAT_MARGIN,
    );
    expect(Math.max(...nets)).toBeLessThanOrEqual(STAGE1_CLAMPED_FIXED_PROMPT_TOKENS);
    expect(Math.max(...nets)).toBeGreaterThan(STAGE1_CLAMPED_FIXED_PROMPT_TOKENS - 250); // tight, so a skill that shrinks re-tightens it
  });
});

describe('#5801 pass 3 — ranking', () => {
  const withEvidence = (roster: CharacterOutput[], count: (i: number) => number): CharacterOutput[] =>
    roster.map((c, i) => ({ ...c, evidence: Array.from({ length: count(i) }, (_, k) => ({ quote: `q${k}`, chapterId: 1 }) as never) }));

  it('equal frequency keeps the most recently introduced (the tie-break direction)', async () => {
    await warm('gemma2:2b', 8192);
    const capacity = resolveCapacity({ engine: 'local', model: 'gemma2:2b' });
    const roster = withEvidence(enRoster(60), () => 3);
    const kept = trimStage1CastToFit(capacity, roster, 'a'.repeat(60000)).roster;
    expect(kept.length).toBeGreaterThan(2);
    expect(kept.length).toBeLessThan(60);
    expect(kept.map((c) => c.id)).toEqual(roster.slice(60 - kept.length).map((c) => c.id));
  });

  it('prices the roster at its own script’s rate: a Cyrillic roster keeps what it fits and no more', async () => {
    await warm('gemma2:2b', 8192);
    const capacity = resolveCapacity({ engine: 'local', model: 'gemma2:2b' });
    const roster = ruRoster(100);
    const kept = trimStage1CastToFit(capacity, roster, 'а'.repeat(60000)).roster;
    const tokensOf = (list: CharacterOutput[]) => {
      const j = JSON.stringify(list.map((c) => ({ id: c.id, name: c.name, role: c.role })), null, 2);
      return j.length / charsPerTokenForText(j);
    };
    const budget = 8192 - STAGE1_CLAMPED_ANSWER_RESERVE_TOKENS - STAGE1_CLAMPED_FIXED_PROMPT_TOKENS - 2000 / charsPerTokenForText('а'.repeat(2000));
    expect(tokensOf(kept)).toBeLessThanOrEqual(budget);
    expect(tokensOf(roster.slice(roster.length - kept.length - 1))).toBeGreaterThan(budget); // one more would not fit
  });

  it('recency is relative to the chapter being analysed: a Retry of chapter 5 does not fill its recent slots with chapter-60 newcomers', async () => {
    await warm('gemma2:2b', 8192);
    const capacity = resolveCapacity({ engine: 'local', model: 'gemma2:2b' });
    const roster = withEvidence(enRoster(60), () => 3);
    // Character i was first seen in chapter i + 1, so the chapter being analysed (index 4) has met the first five.
    const introducedAt = new Map(roster.map((c, i) => [c.id, i] as const));
    const kept = trimStage1CastToFit(capacity, roster, 'a'.repeat(60000), { recency: { introducedAt, chapterIndex: 4 } }).roster.map((c) => c.id);
    for (let i = 0; i < 5; i += 1) expect(kept).toContain(roster[i].id); // introduced by chapter 5
    expect(kept).not.toContain(roster[59].id); // a chapter-60 newcomer a linear story has not introduced yet
    // Without the chapter, the same roster keeps the tail, as before.
    expect(trimStage1CastToFit(capacity, roster, 'a'.repeat(60000)).roster.map((c) => c.id)).toContain(roster[59].id);
  });
});
