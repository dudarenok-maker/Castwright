/* #6494 — a reply that gives a passage's clear dialogue to the narrator. */

import { describe, it, expect, vi } from 'vitest';
import { conventionsFor } from './dialogue-structure/lang/index.js';
import {
  isNarratedQuotesBreach,
  narratedQuotesShare,
  STAGE2_MIN_QUOTED_SPANS,
} from './stage2-quoted-speech.js';
import { AnalysisAbortedError } from './errors.js';
import { runStage2ChapterChunked, type Stage2SecondOpinion } from './stage2-chunk.js';

/* One spoken paragraph per language and convention. */
const LINES: Array<[string, string, string]> = [
  ['en curly quotes', 'en', '“We leave at dawn,” said Anna.'],
  ['en straight quotes', 'en', '"We leave at dawn," said Anna.'],
  ['en curly single quotes', 'en', '‘We leave at dawn,’ said Anna.'],
  ['en straight single quotes', 'en', "'We leave at dawn,' said Anna."],
  ['de', 'de', '„Wir gehen morgen früh“, sagte Anna.'],
  ['fr guillemets', 'fr', '« Nous partons demain », dit Anna.'],
  ['fr dash', 'fr', '— Nous partons demain.'],
  ['es dash', 'es', '—Nos vamos mañana —dijo Ana.'],
  ['es guillemets', 'es', '«Nos vamos mañana», dijo Ana.'],
  ['ja', 'ja', '「明日の朝に出発します」とアンナは言った。'],
  ['ja with no tag', 'ja', '「明日の朝に出発します」'],
  ['zh', 'zh', '安娜说：“我们明天出发。”'],
  ['ru', 'ru', '— Мы уходим завтра, — сказала Анна.'],
];

const repeat = (line: string, n: number): string => Array.from({ length: n }, () => line).join('\n');

/** One sentence per paragraph, each given to `who`. */
const reply = (body: string, who: (i: number) => string) =>
  body.split('\n').map((text, i) => ({ id: i + 1, chapterId: 1, characterId: who(i), text }));

const narrated = (body: string) => reply(body, () => 'narrator');

const share = (body: string, sentences: ReturnType<typeof reply>, lang = 'en') =>
  narratedQuotesShare(body, sentences, conventionsFor(lang)!);

const EN = '“We leave at dawn,” said Anna.';

describe('narratedQuotesShare', () => {
  it.each(LINES)('counts the spoken lines: %s', (_name, lang, line) => {
    const body = repeat(line, 10);
    expect(share(body, narrated(body), lang)).toEqual({ spans: 10, narrated: 10, pct: 100 });
    expect(share(body, reply(body, () => 'anna'), lang)).toEqual({ spans: 10, narrated: 0, pct: 0 });
  });

  it('does not count quoted words inside narration', () => {
    const body = repeat('The “sitting” lasted two hours in the “blue” room.', 12);
    expect(share(body, narrated(body)).spans).toBe(0);
  });

  it('counts a quoted line that stands alone, and one with its own punctuation in narration', () => {
    const alone = repeat('“Never again”', 3);
    expect(share(alone, narrated(alone)).spans).toBe(3);
    const punctuated = repeat('She turned to the door. “Never again.” The lamp was out.', 3);
    expect(share(punctuated, narrated(punctuated)).spans).toBe(3);
  });

  it('does not count quoted titles with the comma inside the marks', () => {
    const body = repeat('She filed “Alpha,” “Beta,” “Gamma,” and “Delta,” one by one.', 3);
    expect(share(body, narrated(body)).spans).toBe(0);
  });

  it('counts a comma-ended quotation in a paragraph with no narration', () => {
    const body = repeat('“Well,”', 3);
    expect(share(body, narrated(body)).spans).toBe(3);
  });

  it('reads either narrator id as the narrator', () => {
    const body = repeat(EN, 8);
    expect(share(body, reply(body, () => 'char-narrator'))).toMatchObject({ narrated: 8 });
  });

  it('does not read a parser tag as narration', () => {
    const body = repeat('[excited] “Run now”', 8);
    const bare = narrated(body).map((x) => ({ ...x, text: x.text.replace('[excited] ', '') }));
    expect(share(body, bare)).toEqual({ spans: 8, narrated: 8, pct: 100 });
  });

  it('leaves out a line the reply does not hold', () => {
    const body = repeat(EN, 10);
    expect(share(body, narrated(body).slice(0, 4)).spans).toBe(4);
  });
});

describe('isNarratedQuotesBreach', () => {
  const measure = (spans: number, given: number) => {
    const body = repeat(EN, spans);
    return isNarratedQuotesBreach(share(body, reply(body, (i) => (i < given ? 'narrator' : 'anna'))));
  };

  it(`needs ${STAGE2_MIN_QUOTED_SPANS} spoken lines`, () => {
    expect(STAGE2_MIN_QUOTED_SPANS).toBe(8);
    expect(measure(7, 7)).toBe(false);
    expect(measure(8, 8)).toBe(true);
  });

  it('needs more than 90% of them', () => {
    expect(measure(10, 9)).toBe(false);
    expect(measure(11, 10)).toBe(true);
  });
});

/* The one extra call a section gets, at the chunk runner. */
describe('runStage2ChapterChunked — a second opinion', () => {
  const body = repeat(EN, 10);
  /* `mark` tells the two replies apart. */
  const answer = (text: string, who: string, mark: number) => ({
    sentences: reply(text.trim(), () => who).map((s) => ({ ...s, confidence: mark })),
  });

  const run = async (o: {
    first?: (sub: string) => ReturnType<typeof answer>;
    second?: (sub: string) => Promise<ReturnType<typeof answer>>;
    text?: string;
    charBudget?: number;
  }) => {
    const first = vi.fn(async (sub: string) => (o.first ?? ((t) => answer(t, 'narrator', 1)))(sub));
    const second = vi.fn(o.second ?? (async (sub: string) => answer(sub, 'anna', 2)));
    const results: Array<[string, string]> = [];
    const onDeterministicSplit = vi.fn();
    const secondOpinion: Stage2SecondOpinion = {
      conventions: conventionsFor('en')!,
      call: second,
      onResult: (r) => results.push([r.kept, r.reason]),
    };
    const out = await runStage2ChapterChunked({
      body: o.text ?? body,
      charBudget: o.charBudget ?? 100_000,
      coverageRetries: 2,
      callForBody: first,
      secondOpinion,
      onDeterministicSplit,
    });
    return { out, first, second, results, onDeterministicSplit };
  };

  const kept = (r: Awaited<ReturnType<typeof run>>) => [
    ...new Set(r.out.sentences.map((s) => s.confidence)),
  ];

  it('keeps the second reply when it uses the cast', async () => {
    const r = await run({});
    expect(r.first).toHaveBeenCalledTimes(1);
    expect(r.second).toHaveBeenCalledTimes(1);
    expect(kept(r)).toEqual([2]);
    expect(r.out.coverage.ok).toBe(true);
    expect(r.results).toEqual([['second', 'uses-the-cast']]);
  });

  it('keeps the first when both are narrated, with nothing flagged', async () => {
    const r = await run({ second: async (sub) => answer(sub, 'narrator', 2) });
    expect(r.second).toHaveBeenCalledTimes(1);
    expect(kept(r)).toEqual([1]);
    expect(r.out.coverage).toMatchObject({ ok: true, issues: [] });
    expect(r.results).toEqual([['first', 'both-narrated']]);
  });

  it('keeps the first when the extra call throws', async () => {
    const r = await run({ second: () => Promise.reject(new Error('timed out')) });
    expect(r.second).toHaveBeenCalledTimes(1);
    expect(kept(r)).toEqual([1]);
    expect(r.results).toEqual([['first', 'call-failed']]);
  });

  it('lets a user abort through', async () => {
    await expect(
      run({ second: () => Promise.reject(new AnalysisAbortedError('stop')) }),
    ).rejects.toBeInstanceOf(AnalysisAbortedError);
  });

  it('keeps the first when the second fails the coverage check', async () => {
    const r = await run({ second: async () => ({ sentences: [] }) });
    expect(kept(r)).toEqual([1]);
    expect(r.out.coverage.ok).toBe(true);
    expect(r.results).toEqual([['first', 'second-failed-coverage']]);
  });

  it('makes no extra call for a reply that uses the cast', async () => {
    const r = await run({ first: (t) => answer(t, 'anna', 1) });
    expect(r.second).not.toHaveBeenCalled();
    expect(r.results).toEqual([]);
  });

  it('leaves a reply that fails another check to that check, re-split included', async () => {
    /* All narrator, and the whole text twice over: too long for the source. */
    const r = await run({
      first: (t) => {
        const once = answer(t, 'narrator', 1).sentences;
        return t === body ? { sentences: [...once, ...once, ...once, ...once] } : { sentences: once };
      },
    });
    expect(r.onDeterministicSplit).toHaveBeenCalledTimes(1);
    /* Only the halves, which passed, are too short to be judged. */
    expect(r.second).not.toHaveBeenCalled();
    expect(r.out.coverage.ok).toBe(true);
  });

  it('makes no extra call for a take still failing after its retries', async () => {
    let n = 3;
    /* Another length each time, so it is not a failure that reproduces exactly. */
    const r = await run({
      first: (t) => {
        const once = answer(t, 'narrator', 1).sentences;
        return { sentences: Array.from({ length: n++ }, () => once).flat() };
      },
    });
    expect(r.first).toHaveBeenCalledTimes(3);
    expect(r.out.coverage.ok).toBe(false);
    expect(r.second).not.toHaveBeenCalled();
  });

  it('asks once for each section of a chunked chapter', async () => {
    const r = await run({ text: `${body}\n\n${body}`, charBudget: 350 });
    expect(r.first).toHaveBeenCalledTimes(2);
    expect(r.second).toHaveBeenCalledTimes(2);
    expect(kept(r)).toEqual([2]);
  });

  it('does not judge sections together', async () => {
    const half = repeat(EN, 5);
    const r = await run({ text: `${half}\n\n${half}`, charBudget: 180 });
    expect(r.first).toHaveBeenCalledTimes(2);
    expect(r.second).not.toHaveBeenCalled();
    expect(r.out.coverage.ok).toBe(true);
  });
});
