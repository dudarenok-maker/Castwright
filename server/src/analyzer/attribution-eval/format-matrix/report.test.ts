import { describe, expect, it } from 'vitest';
import { buildCardSet, collectDisagreements, judgeReaderTest, type CardSet } from './cards.js';
import { buildReport, type ReportInput } from './report.js';
import { sha256, type Arm, type Passage, type ResultLine } from './runner.js';

/* Invented text. */
const TEXT = [
  '“We have no lamp tonight,” said Ada.',
  '“Then we row in the dark,” said Bram.',
  'The ferry left the quay.',
].join('\n');
const ROSTER = JSON.stringify({
  characters: [
    { id: 'ada', name: 'Ada' },
    { id: 'bram', name: 'Bram' },
  ],
});
const span = (speakerId: string, quote: string) => {
  const start = TEXT.indexOf(quote);
  return { speakerId, start, end: start + quote.length };
};
const LABELS = [span('ada', 'We have no lamp tonight,'), span('bram', 'Then we row in the dark,')];

const reply = (first: string, second: string) =>
  [
    [first, '"We have no lamp tonight,"'],
    ['narrator', 'said Ada.'],
    [second, '"Then we row in the dark,"'],
    ['narrator', 'said Bram.'],
    ['narrator', 'The ferry left the quay.'],
  ].map(([characterId, text], i) => ({ id: i + 1, chapterId: 1, characterId, text }));

const passage = (
  id: string,
  group: Passage['group'],
  language: string,
  bookId: string,
  tags: Record<string, string>,
): Passage => ({ id, group, language, bookId, tags, sha256: sha256(TEXT), roster: 'r1' });

/* Five English books; "crime" is in one of them, "literary" in four. */
const ENGLISH = [1, 2, 3, 4, 5].map((i) =>
  passage(`e${i}`, 'en', 'en', `novel-${i}`, { bookType: i === 5 ? 'crime' : 'literary' }),
);
const GERMAN = [1, 2].map((i) => passage(`d${i}`, 'other', 'de', `roman-${i}`, {}));
const MODERN = [passage('m1', 'contemporary', 'en', 'modern-1', {})];
const MANIFEST = [...ENGLISH, ...GERMAN, ...MODERN];

const line = (p: Passage, arm: Arm, extra: Partial<ResultLine> = {}): ResultLine =>
  ({
    passageId: p.id,
    arm,
    pass: 1,
    status: 'ok',
    textSha256: sha256(TEXT),
    wallMs: arm === 'full' ? 100_000 : 20_000,
    calls: [{ shape: arm, usage: { outputTokens: arm === 'full' ? 100 : 40 } }],
    shortCalls: arm === 'units' ? 10 : 0,
    fallbacks: [],
    sentences: reply('ada', 'bram'),
    ...extra,
  }) as ResultLine;

/* e5 (crime): compact gives Bram's line to Ada, so Bram is lost there. */
const RESULTS = MANIFEST.flatMap((p) => [
  line(p, 'full'),
  line(p, 'units', {
    ...(p.id === 'e5' || p.id === 'd1' ? { sentences: reply('ada', 'ada') } : {}),
    ...(p.id === 'e1' ? { fallbacks: ['truncated'] } : {}),
  }),
]);
/* A second pass of e1: full repeats itself, compact does not. */
const REPEAT = [
  line(ENGLISH[0], 'full', { pass: 2 }),
  line(ENGLISH[0], 'units', { pass: 2, sentences: reply('ada', 'ada') }),
];

const source = { readPassage: () => TEXT, readRoster: () => ROSTER };

const germanCards = (): CardSet => {
  const collected = collectDisagreements({ planned: GERMAN, results: RESULTS, ...source });
  return buildCardSet('local-de', collected, GERMAN, source);
};

const readers = (passed: boolean): ReportInput['readerTest'] => {
  const key = {
    set: 'reader-test',
    kind: 'reader-test' as const,
    total: 1,
    speechWords: 0,
    cards: Array.from({ length: 20 }, (_, i) => ({
      n: i + 1,
      language: 'en' as const,
      truth: 'A' as const,
    })),
  };
  return judgeReaderTest(
    key,
    new Map(key.cards.map((c, i) => [c.n, i < (passed ? 1 : 4) ? 'B' : 'A'] as const)),
  );
};

const input = (change: Partial<ReportInput> = {}): ReportInput => {
  const set = germanCards();
  const compactBetter = new Map(
    set.key.cards.map((k) => [k.n, 'compact' in k ? k.compact : 'A'] as const),
  );
  return {
    manifest: MANIFEST,
    engines: [{ engine: 'local', results: [...RESULTS, ...REPEAT] }],
    ...source,
    labels: () => LABELS,
    cards: (name) => (name === 'local-de' ? { key: set.key, verdicts: compactBetter } : null),
    readerTest: readers(true),
    simulation: [
      { sample: 'English', worse: 2, swapRate: 1 / 30, on: 1, off: 33, undecided: 66 },
    ],
    draws: 200,
    ...change,
  };
};

const rowOf = (report: string, start: string) =>
  report.split('\n').find((l) => l.startsWith(start));

describe('buildReport', () => {
  const report = () => buildReport(input());

  it('gives each engine and language its outcome and the row that decided', () => {
    /* e5 loses 6 of 55 speech words: -10.91 points over five books. */
    expect(rowOf(report(), '| local | en |')).toContain('| 5 of 5 | -10.91 |');
    expect(rowOf(report(), '| local | en |')).toContain('| off | 8 |');
    /* d1: compact was right on its one card, 6 of 22 speech words. */
    expect(rowOf(report(), '| local | de |')).toContain('| +27.27 |');
    expect(rowOf(report(), '| local | de |')).toContain('| on | 7 |');
    expect(rowOf(report(), '| local | de |')).toContain('5.0%');
  });

  it('has every item the plan lists', () => {
    const text = report();
    for (const heading of [
      '## Outcome',
      '## For the owner',
      'Accuracy',
      'Fallbacks',
      'Wall time',
      'Output tokens',
      'Text loss',
      'Lost speakers',
      'Failed arms',
      'Second pass',
      'By tag',
      'By book',
      '## The rule on simulated data',
      '## Limits',
    ]) {
      expect(text).toContain(heading);
    }
    expect(text).toContain('counted wrong: full 100.00%, compact 89.09%, score -10.91');
    expect(text).toContain('left out: full 100.00%, compact 89.09%');
    expect(text).toContain('95% interval');
    expect(text).toContain('truncated 1');
    expect(text).toContain('full 500 s, compact 100 s');
    expect(text).toContain('full 500, compact 200 (40.0%)');
    expect(text).toContain('full 0.00%, compact 0.00%');
    expect(text).toContain('by compact 1, by full 0');
    expect(text).toContain('full 0.00%, compact 54.55%');
    expect(text).toContain('| English | 2 | 1 in 30 | 1% | 33% | 66% |');
    /* Local English had run in full: it ends on or off, with nothing left to settle. */
    expect(text).not.toContain('would settle it');
    expect(text).toContain('Russian');
    expect(text).toContain('contemporary');
  });

  it('says which chapters with line breaks can use the short format', () => {
    expect(report()).toContain(
      '- Chapters with line breaks inside their paragraphs use full text, whatever this test decides, except English chapters whose lines can be joined: those can use the short format.',
    );
  });

  it('marks tags with under 4 novels "few books" and puts a weak one at the top', () => {
    const text = report();
    expect(rowOf(text, '| bookType: crime |')).toMatch(
      /^\| bookType: crime \| 1 \| 1 \| few books \| -54\.55 \|/,
    );
    expect(rowOf(text, '| bookType: literary |')).toMatch(
      /^\| bookType: literary \| 4 \| 4 \| {2}\| \+0\.00 \|/,
    );
    const owner = text.slice(text.indexOf('## For the owner'), text.indexOf('## local'));
    expect(owner).toContain('bookType: crime');
    expect(owner).not.toContain('bookType: literary');
    expect(owner).not.toContain('speakers net');
  });

  it('gives every figure by tag and by book', () => {
    /* e5: score, fallbacks, wall time, output tokens, text loss, lost speakers, failed arms. */
    const figures =
      '-54.55 | 0 of 10: none | 100 / 20 s | 100 / 40 | 0.00% / 0.00% | 1 / 0 | 0 / 0 |';
    const text = buildReport(input());
    expect(rowOf(text, '| bookType: crime |')).toContain(figures);
    expect(rowOf(text, '| novel-5 |')).toContain(figures);
    expect(rowOf(text, '| novel-1 |')).toContain('| 1 of 10: truncated 1 |');
  });

  it('says what sample would settle a result that is not final', () => {
    const engines = [{ engine: 'gemini' as const, results: [...RESULTS, ...REPEAT] }];
    const text = buildReport(input({ engines, cards: () => null }));
    expect(rowOf(text, '| gemini | en |')).toContain('| undecided | 8 |');
    expect(text).toMatch(/about \d+ passages would settle it/);
  });

  it('puts 3 or more speakers lost net at the top', () => {
    const results = ENGLISH.flatMap((p, i) => [
      line(p, 'full'),
      line(p, 'units', i < 3 ? { sentences: reply('ada', 'ada') } : {}),
    ]);
    const text = buildReport(input({ engines: [{ engine: 'local', results }] }));
    const owner = text.slice(text.indexOf('## For the owner'), text.indexOf('## local'));
    expect(owner).toContain('local en: compact lost 3 speakers net');
  });

  it('decides no other language until the readers have passed their test', () => {
    for (const readerTest of [readers(false), null]) {
      const text = buildReport(input({ readerTest }));
      expect(rowOf(text, '| local | de |')).toContain('| not decided |');
      expect(rowOf(text, '| local | en |')).toContain('| off | 8 |');
    }
  });

  it('says a language is not read yet, and calls one that did not finish undecided', () => {
    const unread = buildReport(input({ cards: () => null }));
    expect(rowOf(unread, '| local | de |')).toContain('| not read yet |');
    const none = buildReport(
      input({
        cards: () => null,
        engines: [{ engine: 'local', results: RESULTS.filter((r) => r.passageId[0] === 'e') }],
      }),
    );
    expect(rowOf(none, '| local | de |')).toContain('| undecided | 1 |');
  });

  it('refuses cards made from other results', () => {
    const set = germanCards();
    const stale = { ...set.key, total: set.key.total + 1 };
    expect(() =>
      buildReport(input({ cards: () => ({ key: stale, verdicts: new Map() }) })),
    ).toThrow(/other results/);
  });

  it('repeats byte for byte', () => {
    expect(report()).toBe(report());
  });
});

describe('buildReport and the build of the results', () => {
  const on = (build: string) => RESULTS.map((l) => ({ ...l, header: { build } }) as ResultLine);
  const collectedOn = (build: string) =>
    collectDisagreements({ planned: GERMAN, results: on(build), ...source });
  /* The report on results of `build`, with German cards whose key is `key`. */
  const reportOn = (build: string, key: CardSet['key']) =>
    buildReport(
      input({
        engines: [{ engine: 'local', results: on(build) }],
        cards: (name) =>
          name === 'local-de'
            ? { key, verdicts: new Map(key.cards.map((k) => [k.n, 'A' as const])) }
            : null,
      }),
    );
  const keyOn = (build: string) =>
    buildCardSet('local-de', collectedOn(build), GERMAN, source).key;

  it('names the build of each engine', () => {
    expect(reportOn('b1', keyOn('b1'))).toContain('Server code of the results: local b1.');
  });

  /* The same speakers at the same places, so only the build tells them apart. */
  it('refuses cards made from the results of another build', () => {
    expect(() => reportOn('b2', keyOn('b1'))).toThrow('were made from other results');
  });

  it('takes a key that names no build for the results of 348808911e5ce52b alone', () => {
    const { builds: _, ...old } = keyOn('348808911e5ce52b');
    expect(() => reportOn('348808911e5ce52b', old)).not.toThrow();
    expect(() => reportOn('b2', old)).toThrow('were made from other results');
  });
});

describe('buildReport and the library group', () => {
  const LIBRARY = [1, 2].map((i) =>
    passage(`lib-0${i}-01`, 'library', 'en', `lib-0${i}`, { genre: 'fantasy' }),
  );
  const results = LIBRARY.flatMap((p) => [
    line(p, 'full', { sentences: reply('ada', 'bram'), raw: reply('ada', 'bram') }),
    line(p, 'units', { sentences: reply('ada', 'ada'), raw: reply('ada', 'ada') }),
  ]);
  const set = buildCardSet(
    'local-library',
    collectDisagreements({ planned: LIBRARY, results, ...source }),
    LIBRARY,
    source,
  );
  const report = (compactWins: boolean) =>
    buildReport(
      input({
        manifest: [...MANIFEST, ...LIBRARY],
        engines: [
          { engine: 'local', results: [...RESULTS, ...results] },
          { engine: 'gemini', results: RESULTS },
        ],
        cards: (name) =>
          name === 'local-library'
            ? {
                key: set.key,
                verdicts: new Map(
                  set.key.cards.map((k) => {
                    const compact = 'compact' in k ? k.compact : 'A';
                    const full = compact === 'A' ? 'B' : 'A';
                    return [k.n, compactWins ? compact : full] as const;
                  }),
                ),
              }
            : null,
      }),
    );

  it('has its own row, by tag and book, and says whether the short format stays on', () => {
    expect(rowOf(report(true), '| local | library |')).toContain('| stays on | — |');
    const lost = report(false);
    expect(rowOf(lost, '| local | library |')).toContain('| to the owner | — |');
    expect(lost).toContain('- local library: below -2');
    expect(lost).toContain('| genre: fantasy |');
    expect(rowOf(lost, '| lib-01 |')).toBeDefined();
    expect(lost).not.toContain('| gemini | library |');
  });
});
