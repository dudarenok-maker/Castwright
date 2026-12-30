import { describe, expect, it } from 'vitest';
import { sha256, type Arm, type Passage, type ResultLine } from './runner.js';
import {
  accuracyOf,
  bootstrap,
  measure,
  speakersOf,
  tokensOf,
  truthOf,
  type LabelledSpan,
  type MeasureInput,
  type PassageScore,
} from './score.js';

/* Invented text. */
const TEXT = [
  '“We have no lamp tonight,” said Ada.',
  '“Then we row in the dark,” said Bram.',
  'The ferry left the quay.',
].join('\n');

const span = (speakerId: string, quote: string): LabelledSpan => {
  const start = TEXT.indexOf(quote);
  return { speakerId, start, end: start + quote.length };
};
/* Ada has 5 speech words and Bram 6. */
const LABELS = [span('ada', 'We have no lamp tonight,'), span('bram', 'Then we row in the dark,')];

const reply = (first = 'ada', second = 'bram') =>
  [
    [first, '"We have no lamp tonight,"'],
    ['narrator', 'said Ada.'],
    [second, '"Then we row in the dark,"'],
    ['narrator', 'said Bram.'],
    ['narrator', 'The ferry left the quay.'],
  ].map(([characterId, text], i) => ({ id: i + 1, chapterId: 1, characterId, text }));

const passage = (id: string, bookId = `book-${id}`): Passage => ({
  id,
  group: 'en',
  language: 'en',
  bookId,
  sha256: sha256(TEXT),
  roster: 'r1',
});

const line = (
  passageId: string,
  arm: Arm,
  extra: Partial<ResultLine> = {},
): ResultLine => ({
  passageId,
  arm,
  pass: 1,
  status: 'ok',
  language: 'en',
  header: {
    build: 'b',
    model: 'm',
    contextSize: 1,
    reasoning: 'off',
    structuredOutput: 'json',
    promptHashes: { full: 'f', units: 'u' },
  },
  textSha256: sha256(TEXT),
  rosterSha256: 'r',
  at: '2026-01-01T00:00:00.000Z',
  wallMs: 1,
  throttleMs: 0,
  calls: [{ shape: arm, usage: { outputTokens: arm === 'full' ? 100 : 40 } }],
  shortCalls: arm === 'units' ? 1 : 0,
  fallbacks: [],
  sentences: reply(),
  ...extra,
});

const input = (planned: Passage[], results: ResultLine[]): MeasureInput => ({
  planned,
  results,
  readPassage: () => TEXT,
  labels: () => LABELS,
  draws: 200,
});

describe('tokensOf and speakersOf', () => {
  it('counts words, keeping a contraction whole whatever its apostrophe', () => {
    expect(tokensOf('“It isn’t far—row!”', 'en').map((t) => t.key)).toEqual([
      'It',
      'isnt',
      'far',
      'row',
    ]);
  });

  it('counts characters for zh and ja', () => {
    expect(tokensOf('「我们走吧。」', 'zh').map((t) => t.key)).toEqual(['我', '们', '走', '吧']);
    expect(tokensOf('「行こう」', 'ja-JP')).toHaveLength(3);
    const tokens = tokensOf('「走吧。」他说。', 'zh');
    const spans = [{ speakerId: 'a', start: 0, end: 5 }];
    expect(truthOf(tokens, spans)).toEqual(['a', 'a', null, null]);
  });

  it('loses only the words a reply retypes or drops, not what follows them', () => {
    const tokens = tokensOf('one two three four five six', 'en');
    const sentences = [
      { characterId: 'a', text: 'one TWO three' },
      { characterId: 'b', text: 'five six' },
    ];
    expect(speakersOf(tokens, sentences, 'en')).toEqual(['a', null, 'a', null, 'b', 'b']);
  });

  it('does not let a repeated short line jump the reply ahead', () => {
    const tokens = tokensOf('No. He went to the door and waited there. No.', 'en');
    const sentences = [
      { characterId: 'a', text: 'Non.' },
      { characterId: 'b', text: 'He went to the door and waited there.' },
      { characterId: 'c', text: 'No.' },
    ];
    const speakers = speakersOf(tokens, sentences, 'en');
    expect(speakers[0]).toBeNull();
    expect(speakers.slice(1, -1).every((s) => s === 'b')).toBe(true);
    expect(speakers.at(-1)).toBe('c');
  });

  it('keeps the longest match through insertions, deletions and replacements', () => {
    const letters = (s: string) => tokensOf(s.split('').join(' '), 'en');
    const matched = (a: string, b: string) =>
      speakersOf(
        letters(a),
        [{ characterId: 'x', text: b.split('').join(' ') }],
        'en',
      ).filter((s) => s !== null).length;
    expect(matched('abcabba', 'cbabac')).toBe(4);
    expect(matched('xmjyauz', 'mzjawxu')).toBe(4);
    expect(matched('abc', 'xyz')).toBe(0);
    expect(matched('abc', '')).toBe(0);
  });
});

describe('measure', () => {
  it('lowers accuracy by the hand-computed amount when two characters swap lines', () => {
    const m = measure(
      input(
        [passage('p1')],
        [line('p1', 'full'), line('p1', 'units', { sentences: reply('bram', 'ada') })],
      ),
    );
    expect(m.passages[0].total).toBe(11);
    expect(m.accuracy.counted).toEqual({ full: 100, compact: 0, score: -100 });
    const one = measure(
      input(
        [passage('p1')],
        [line('p1', 'full'), line('p1', 'units', { sentences: reply('ada', 'ada') })],
      ),
    );
    expect(one.accuracy.counted.score).toBeCloseTo((-600 / 11), 10);
  });

  it('gives 0 for full against itself', () => {
    const m = measure(input([passage('p1')], [line('p1', 'full'), line('p1', 'units')]));
    expect(m.accuracy.counted.score).toBe(0);
    expect(m.accuracy.located.score).toBe(0);
    expect(m.interval).toEqual({ low: 0, high: 0 });
    expect(m.lost).toEqual({ full: 0, compact: 0 });
  });

  it('reports accuracy with unlocated words counted wrong and left out', () => {
    /* compact drops Bram's line: 5 of 11 speech words are right, all 5 located. */
    const sentences = reply().filter((s) => s.characterId !== 'bram');
    const m = measure(
      input([passage('p1')], [line('p1', 'full'), line('p1', 'units', { sentences })]),
    );
    expect(m.accuracy.counted.compact).toBeCloseTo(500 / 11, 10);
    expect(m.accuracy.counted.score).toBeCloseTo(-600 / 11, 10);
    expect(m.accuracy.located).toEqual({ full: 100, compact: 100, score: 0 });
    /* 6 of the 20 words of the passage. */
    expect(m.lost).toEqual({ full: 0, compact: 30 });
  });

  it('gives the score with unlocated words left out as compact minus full', () => {
    /* Of the located words, full has 9 of 10 right and compact 6 of 8. */
    const p = { passageId: 'p1', bookId: 'a', total: 10 };
    const counts = { full: { right: 9, located: 10 }, compact: { right: 6, located: 8 } };
    expect(accuracyOf([{ ...p, ...counts }]).located).toEqual({
      full: 90,
      compact: 75,
      score: -15,
    });
  });

  it('scores only passages where both formats finished, and counts the failures', () => {
    const failed = { status: 'failed', reason: 'Boom', sentences: undefined } as const;
    const m = measure(
      input(
        [passage('p1'), passage('p2'), passage('p3')],
        [
          line('p1', 'full'),
          line('p1', 'units'),
          line('p2', 'full', { sentences: reply('bram', 'ada') }),
          line('p2', 'units', failed),
          line('p2', 'units', failed),
          line('p3', 'full', failed),
          line('p3', 'units'),
        ],
      ),
    );
    expect(m.planned).toBe(3);
    expect(m.finished).toBe(1);
    expect(m.passages.map((p) => p.passageId)).toEqual(['p1']);
    expect(m.accuracy.counted.full).toBe(100);
    /* One failed try is not giving up: p3 has one more to come. */
    expect(m.failed).toEqual({ full: 0, compact: 1 });
    expect(m.failures).toEqual({ full: { Boom: 1 }, compact: { Boom: 2 } });
  });

  it('sums short calls, fallbacks by reason and output tokens, and skips the second pass', () => {
    const units = line('p1', 'units', {
      shortCalls: 2,
      fallbacks: ['invalid-output'],
      calls: [
        { shape: 'units', evalCount: 30 },
        { shape: 'full', usage: { outputTokens: 120 } },
        { shape: 'units' },
      ],
    });
    const m = measure(
      input(
        [passage('p1')],
        [
          line('p1', 'full', { calls: [{ shape: 'full', usage: { outputTokens: 200 } }] }),
          units,
          line('p1', 'units', { pass: 2, sentences: reply('bram', 'ada'), shortCalls: 9 }),
        ],
      ),
    );
    expect(m.shortCalls).toBe(2);
    expect(m.fallbacks).toEqual({ 'invalid-output': 1 });
    expect(m.tokenRatio).toBe(0.75);
    expect(m.callsWithoutTokens).toBe(1);
    expect(m.accuracy.counted.score).toBe(0);
  });

  it('compares the time of the two formats without the waits, failed tries included', () => {
    const m = measure(
      input(
        [passage('p1')],
        [
          line('p1', 'full', { wallMs: 1000, throttleMs: 200 }),
          line('p1', 'units', { status: 'failed', reason: 'Boom', wallMs: 200 }),
          line('p1', 'units', { wallMs: 500, throttleMs: 100 }),
        ],
      ),
    );
    expect(m.timeRatio).toBe(0.75);
  });

  it('refuses a text the results were not made from, and results without tokens', () => {
    const results = [line('p1', 'full'), line('p1', 'units')];
    expect(() =>
      measure({ ...input([passage('p1')], results), readPassage: () => 'other' }),
    ).toThrow(/not the one/);
    expect(() =>
      measure(input([passage('p1')], [line('p1', 'full', { calls: [] }), results[1]])),
    ).toThrow(/no output tokens/);
  });
});

const scored = (id: string, bookId: string, right: number): PassageScore => ({
  passageId: id,
  bookId,
  total: 100,
  full: { right: 90, located: 100 },
  compact: { right, located: 100 },
});

/* Book a shows no difference and book b loses 10 points in every passage. */
const TWO_BOOKS = [
  ...Array.from({ length: 20 }, (_, i) => scored(`a${i}`, 'a', 90)),
  ...Array.from({ length: 20 }, (_, i) => scored(`b${i}`, 'b', 80)),
];

describe('bootstrap', () => {
  it('draws books, so passages of one book do not count as independent', () => {
    expect(accuracyOf(TWO_BOOKS).counted.score).toBe(-5);
    expect(bootstrap(TWO_BOOKS, 2000)).toEqual({ low: -10, high: 0 });
  });

  it('cuts each end of the interval at 95%, not nearer', () => {
    /* One book, half of its 100 passages losing 10 points, so the score is -k/10
       for k ~ Bin(100, 0.5) losing passages drawn. The 2.5% and 97.5% points are
       k = 40 and 60; those of a 90% interval are 42 and 58. */
    const half = Array.from({ length: 100 }, (_, i) => scored(`p${i}`, 'a', i % 2 ? 90 : 80));
    expect(bootstrap(half)).toEqual({ low: -6, high: -4 });
  });

  it('repeats exactly with one seed, whatever order the passages come in', () => {
    const mixed = Array.from({ length: 30 }, (_, i) =>
      scored(`p${i}`, `book${i % 7}`, 80 + ((i * 7) % 19)),
    );
    const first = bootstrap(mixed, 500, 1);
    expect(bootstrap([...mixed].reverse(), 500, 1)).toEqual(first);
    expect(bootstrap(mixed, 500, 2)).not.toEqual(first);
    expect(first.low).toBeLessThan(first.high);
  });
});

describe('measure and the build of the results', () => {
  it('refuses results of two builds', () => {
    const p = passage('p1');
    const full = line(p.id, 'full');
    const units = line(p.id, 'units', { header: { ...full.header, build: 'other' } });
    expect(() => measure(input([p], [full, units]))).toThrow('results of 2 builds');
  });
});
