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

  it('counts a line split evenly between the narrator and the cast as spoken by the cast', () => {
    const body = repeat('“Go on”', 8);
    const halves = body.split('\n').flatMap(() => [
      { id: 1, chapterId: 1, characterId: 'narrator', text: '“Go' },
      { id: 2, chapterId: 1, characterId: 'anna', text: 'on”' },
    ]);
    expect(share(body, halves)).toEqual({ spans: 8, narrated: 0, pct: 0 });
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

  type Reply = ReturnType<typeof answer>;
  type Options = {
    first?: (sub: string) => Reply;
    second?: (sub: string) => Promise<Reply>;
    text?: string;
    charBudget?: number;
  } & Partial<Parameters<typeof runStage2ChapterChunked>[0]>;

  const run = async ({ first: f, second: g, text, charBudget, ...rest }: Options) => {
    const first = vi.fn(
      async (sub: string, _preceding: string | null, _last: string | null, _seq: number | undefined) =>
        (f ?? ((t) => answer(t, 'narrator', 1)))(sub),
    );
    const second = vi.fn(
      async (sub: string, _preceding: string | null, _last: string | null, _seq: number) =>
        (g ?? (async (t) => answer(t, 'anna', 2)))(sub),
    );
    const results: Array<[string, string, number]> = [];
    const onDeterministicSplit = vi.fn();
    const onStitchedRevert = vi.fn();
    const secondOpinion: Stage2SecondOpinion = {
      conventions: conventionsFor('en')!,
      call: second,
      /* The cast is the narrator and Anna. */
      withoutOffCast: (sentences) =>
        sentences.map((x) =>
          ['narrator', 'anna'].includes(x.characterId) ? x : { ...x, characterId: 'narrator' },
        ),
      onResult: (r) => results.push([r.kept, r.reason, r.offCast]),
      onStitchedRevert,
    };
    const out = await runStage2ChapterChunked({
      body: text ?? body,
      charBudget: charBudget ?? 100_000,
      coverageRetries: 2,
      callForBody: first,
      secondOpinion,
      onDeterministicSplit,
      ...rest,
    });
    return { out, first, second, results, onDeterministicSplit, onStitchedRevert };
  };

  const kept = (r: Awaited<ReturnType<typeof run>>) => [
    ...new Set(r.out.sentences.map((s) => s.confidence)),
  ];

  it('keeps the second reply when it gives more lines to the cast', async () => {
    const r = await run({});
    expect(r.first).toHaveBeenCalledTimes(1);
    expect(r.second).toHaveBeenCalledTimes(1);
    expect(kept(r)).toEqual([2]);
    expect(r.out.coverage.ok).toBe(true);
    expect(r.results).toEqual([['second', 'more-cast-lines', 0]]);
  });

  it.each([
    ['is narrated too', 'narrator'],
    ['names only people outside the cast', 'stranger'],
  ])('keeps the first when the second %s', async (_name, who) => {
    const r = await run({ second: async (sub) => answer(sub, who, 2) });
    expect(r.second).toHaveBeenCalledTimes(1);
    expect(kept(r)).toEqual([1]);
    expect(r.out.coverage).toMatchObject({ ok: true, issues: [] });
    expect(r.results).toEqual([['first', 'no-more-cast-lines', 0]]);
  });

  it('puts the narrator on the lines of a kept reply that are outside the cast', async () => {
    const r = await run({
      second: async (sub) => ({
        sentences: answer(sub, 'anna', 2).sentences.map((x, i) =>
          i < 3 ? { ...x, characterId: 'stranger' } : x,
        ),
      }),
    });
    expect(r.out.sentences.map((x) => x.characterId)).toEqual([
      ...Array(3).fill('narrator'),
      ...Array(7).fill('anna'),
    ]);
    expect(r.results).toEqual([['second', 'more-cast-lines', 3]]);
  });

  it.each(['narrator', 'anna'])(
    'keeps the first when the second, on the %s, has fewer of the spoken lines',
    async (who) => {
      const nine = repeat(EN, 9);
      const r = await run({
        text: nine,
        second: async (sub) => ({ sentences: answer(sub, who, 2).sentences.slice(0, 7) }),
      });
      expect(kept(r)).toEqual([1]);
      expect(r.out.sentences).toHaveLength(9);
    },
  );

  it('keeps the first when the second drops spoken lines but not words', async () => {
    const r = await run({
      text: repeat(EN, 9),
      second: async (sub) => {
        const { sentences } = answer(sub, 'anna', 2);
        const filler = { ...sentences[0], id: 99, characterId: 'narrator', text: 'So it went. '.repeat(6) };
        return { sentences: [...sentences.slice(0, 7), filler] };
      },
    });
    expect(r.results).toEqual([['first', 'fewer-lines', 0]]);
  });

  it('keeps the first when the second has less of the text', async () => {
    const withNarration = `${body}\n${repeat('The lamp burned on in the empty room.', 4)}`;
    const r = await run({
      text: withNarration,
      first: (t) => ({
        sentences: answer(t, 'narrator', 1).sentences,
      }),
      second: async (sub) => ({ sentences: answer(sub, 'anna', 2).sentences.slice(0, 10) }),
    });
    expect(kept(r)).toEqual([1]);
    expect(r.results).toEqual([['first', 'further-from-source', 0]]);
  });

  it('keeps the first when the second repeats lines', async () => {
    const r = await run({
      second: async (sub) => {
        const { sentences } = answer(sub, 'anna', 2);
        return { sentences: [...sentences, ...sentences.slice(0, 3)] };
      },
    });
    expect(kept(r)).toEqual([1]);
    expect(r.results).toEqual([['first', 'further-from-source', 0]]);
  });

  it('keeps a clean second reply over a first that repeats lines', async () => {
    const r = await run({
      first: (t) => {
        const { sentences } = answer(t, 'narrator', 1);
        return { sentences: [...sentences, ...sentences.slice(0, 3)] };
      },
    });
    expect(kept(r)).toEqual([2]);
    expect(r.out.sentences).toHaveLength(10);
    expect(r.results).toEqual([['second', 'more-cast-lines', 0]]);
  });

  it('reports the coverage of the reply it keeps', async () => {
    const r = await run({
      text: `${body}\nThe lamp burned on in the empty room.`,
      /* The first reply leaves out the narration; the second gives everything. */
      first: (t) => ({ sentences: answer(t, 'narrator', 1).sentences.slice(0, 10) }),
    });
    expect(kept(r)).toEqual([2]);
    expect(r.out.coverage.coverageRatio).toBe(1);
  });

  it('keeps the first when the extra call throws', async () => {
    const r = await run({ second: () => Promise.reject(new Error('timed out')) });
    expect(r.second).toHaveBeenCalledTimes(1);
    expect(kept(r)).toEqual([1]);
    expect(r.results).toEqual([['first', 'call-failed', 0]]);
  });

  it('lets a user abort through', async () => {
    await expect(
      run({ second: () => Promise.reject(new AnalysisAbortedError('stop')) }),
    ).rejects.toBeInstanceOf(AnalysisAbortedError);
  });

  it('asks only once when the second fails the coverage check, and reports no retry', async () => {
    const onRetry = vi.fn();
    const r = await run({ second: async () => ({ sentences: [] }), onRetry });
    expect(r.second).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
    expect(kept(r)).toEqual([1]);
    expect(r.out.coverage.ok).toBe(true);
    expect(r.results).toEqual([['first', 'second-failed-coverage', 0]]);
  });

  it("holds the second reply to the chapter's own text", async () => {
    const r = await run({
      groundingTitle: 'One',
      coverageThresholds: { minCoverageRatio: 0.6, maxCoverageRatio: 20, endingTailWords: 8, minDupRun: 99 },
      second: async (sub) => {
        const { sentences } = answer(sub, 'anna', 2);
        const invented = Array.from({ length: 30 }, (_, i) => ({
          ...sentences[0],
          id: 100 + i,
          text: `An invented remark numbered ${i} that the page never printed.`,
        }));
        return { sentences: [...invented, ...sentences] };
      },
    });
    expect(r.results).toEqual([['first', 'second-failed-coverage', 0]]);
  });

  it('holds the second reply to the dash guard', async () => {
    const dashed = `${body}\n${repeat('— We leave at dawn then.', 25)}`;
    const answerDashed = (t: string, quoted: string, dash: string, mark: number) => ({
      sentences: answer(t, quoted, mark).sentences.map((x) =>
        x.text.startsWith('—') ? { ...x, characterId: dash } : x,
      ),
    });
    const r = await run({
      text: dashed,
      dialogueOpen: /^—/,
      first: (t) => answerDashed(t, 'narrator', 'anna', 1),
      second: async (sub) => answerDashed(sub, 'anna', 'narrator', 2),
    });
    expect(r.results).toEqual([['first', 'second-failed-coverage', 0]]);
  });

  it('asks with the context of the first call, under its own call number', async () => {
    const other = repeat('“We stay until noon,” said Anna.', 10);
    const r = await run({
      text: `${body}\n\n${other}`,
      charBudget: 350,
      first: (t) => answer(t, t.includes('dawn') ? 'anna' : 'narrator', 1),
    });
    expect(r.second).toHaveBeenCalledTimes(1);
    const [sub, preceding, last, seq] = r.first.mock.calls[1];
    expect(preceding).toContain('dawn');
    expect(last).toBe('anna');
    expect(r.second.mock.calls[0]).toEqual([sub, preceding, last, seq! + 1]);
  });

  it('calls a later section as it would without the second reply', async () => {
    const r = await run({ text: `${body}\n\n${body}`, charBudget: 350 });
    expect(r.first.mock.calls[1][2]).toBeNull();
  });

  it('goes back to the first replies when the stitched chapter fails with the second', async () => {
    const half = (n: string) =>
      [
        ...Array.from({ length: 10 }, (_, i) => `“We leave at dawn,” said the ${n} Anna, counting ${i}.`),
        `The ${n} lamp burned on beside the door.`,
        `Nobody in the ${n} house was awake yet.`,
      ].join('\n');
    const text = `${half('first')}\n\n${half('second')}`;
    /* Both replies of the later section repeat the end of the one before it, and
       as much of it: the first out of order, the second as one run. */
    const repeating = (sub: string, lines: (end: string[]) => string[]) =>
      sub.includes('the second Anna')
        ? [...lines(half('first').split('\n').slice(-6)), sub.trim()].join('\n')
        : sub;
    const r = await run({
      text,
      charBudget: 650,
      first: (t) => answer(repeating(t, (end) => end.reverse()), 'narrator', 1),
      second: async (sub) => answer(repeating(sub, (end) => end), 'anna', 2),
    });
    expect(r.first).toHaveBeenCalledTimes(2);
    expect(r.second).toHaveBeenCalledTimes(2);
    expect(r.out.coverage).toMatchObject({ ok: true, issues: [] });
    expect(kept(r)).toEqual([1]);
    expect(r.onStitchedRevert).toHaveBeenCalledTimes(1);
  });

  it('counts the first reply without the speakers outside the cast', async () => {
    const one = (t: string, who: string, mark: number) => ({
      sentences: answer(t, 'narrator', mark).sentences.map((x, i) =>
        i === 0 ? { ...x, characterId: who } : x,
      ),
    });
    const r = await run({
      text: repeat(EN, 20),
      first: (t) => one(t, 'stranger', 1),
      second: async (sub) => one(sub, 'anna', 2),
    });
    expect(r.results).toEqual([['second', 'more-cast-lines', 0]]);
  });

  it('asks again inside a re-split section, and calls on as it would without', async () => {
    const long = repeat(EN, 20);
    const r = await run({
      text: `${long}\n\n${body}`,
      charBudget: long.length + 10,
      /* The reply to the whole long section fails its check the same way each
         time, so it is split in two. */
      first: (t) => {
        const once = answer(t, 'narrator', 1).sentences;
        return { sentences: t.trim() === long ? [...once, ...once, ...once, ...once] : once };
      },
    });
    expect(r.onDeterministicSplit).toHaveBeenCalledTimes(1);
    expect(r.second).toHaveBeenCalledTimes(3);
    expect(kept(r)).toEqual([2]);
    /* Neither the second half nor the next section is told of the second reply. */
    expect(r.first.mock.calls.map((c) => c[2])).toEqual(r.first.mock.calls.map(() => null));
  });

  it('reports no revert when a chapter fails with no second reply in it', async () => {
    const half = (n: string) =>
      Array.from({ length: 10 }, (_, i) => `“We leave at dawn,” said the ${n} Anna, counting ${i}.`).join('\n');
    const r = await run({
      text: `${half('first')}\n\n${half('second')}`,
      charBudget: 650,
      first: (t) =>
        answer(
          t.includes('the second Anna') ? `${half('first').split('\n').slice(-6).join('\n')}\n${t.trim()}` : t,
          'anna',
          1,
        ),
    });
    expect(r.second).not.toHaveBeenCalled();
    expect(r.out.coverage.ok).toBe(false);
    expect(r.onStitchedRevert).not.toHaveBeenCalled();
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
    expect(r.onStitchedRevert).not.toHaveBeenCalled();
  });

  it('does not judge sections together', async () => {
    const half = repeat(EN, 5);
    const r = await run({ text: `${half}\n\n${half}`, charBudget: 180 });
    expect(r.first).toHaveBeenCalledTimes(2);
    expect(r.second).not.toHaveBeenCalled();
    expect(r.out.coverage.ok).toBe(true);
  });
});
