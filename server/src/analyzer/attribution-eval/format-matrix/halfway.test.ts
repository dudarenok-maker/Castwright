import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { judgeReaderTest, type CardKey, type FormatKeyEntry } from './cards.js';
import {
  checkHalfway,
  halfCards,
  writeHalfway,
  type HalfCardsInput,
  type HalfwayInput,
} from './halfway.js';
import { buildReport, halfPassages, type ReportInput } from './report.js';
import { readHalfway, sha256, type Arm, type Engine, type Passage, type ResultLine } from './runner.js';

/* Invented data. One book in each language, four passages, so two in each half. */
const bare = (id: string, group: Passage['group'], language: string): Passage => ({
  id,
  group,
  language,
  bookId: `book-${language}`,
  sha256: '',
  roster: 'r1',
});
const MANIFEST = [
  ...[1, 2, 3, 4].map((i) => bare(`e${i}`, 'en', 'en')),
  ...[1, 2, 3, 4].map((i) => bare(`d${i}`, 'other', 'de')),
];
const FIRST_EN = halfPassages(MANIFEST, 'en', 'first').map((p) => p.id);
const REST_EN = halfPassages(MANIFEST, 'en', 'rest').map((p) => p.id);
const FIRST_DE = halfPassages(MANIFEST, 'de', 'first').map((p) => p.id);
const REST_DE = halfPassages(MANIFEST, 'de', 'rest').map((p) => p.id);

/* An English passage is 10,000 labelled words; a German one is lines of one
   speech word each, many in the first half and few in the rest. */
const WORDS = 10_000;
const ENGLISH = 'w '.repeat(WORDS).trim();
const lines = (id: string) => (FIRST_DE.includes(id) ? 80 : 5);
const german = (id: string) => Array(lines(id)).fill('„Los,“ sagte Ada.').join('\n');
const readPassage = (p: Passage) => (p.language === 'en' ? ENGLISH : german(p.id));
for (const p of MANIFEST) p.sha256 = sha256(readPassage(p));
const readRoster = () =>
  JSON.stringify({
    characters: [
      { id: 'ada', name: 'Ada' },
      { id: 'bram', name: 'Bram' },
    ],
  });
const labels = () => [{ speakerId: 'ada', start: 0, end: ENGLISH.length }];

/* A result of one arm. `lost` words (or lines) go to the wrong speaker. */
function result(id: string, arm: Arm, lost = 0, extra: Partial<ResultLine> = {}): ResultLine {
  const p = MANIFEST.find((x) => x.id === id)!;
  const said =
    p.language === 'en'
      ? [
          ['bram', 'w '.repeat(lost)],
          ['ada', 'w '.repeat(WORDS - lost)],
        ]
      : Array.from({ length: lines(id) }, (_, i) => [
          [i < lost ? 'bram' : 'ada', 'Los'],
          ['narrator', 'sagte Ada'],
        ]).flat();
  return {
    passageId: id,
    arm,
    pass: 1,
    status: 'ok',
    textSha256: p.sha256,
    wallMs: arm === 'full' ? 1000 : 400,
    throttleMs: 0,
    calls: [{ shape: arm, usage: { outputTokens: arm === 'full' ? 100 : 40 } }],
    shortCalls: arm === 'units' ? 10 : 0,
    fallbacks: [],
    sentences: said.map(([characterId, text], i) => ({ id: i + 1, chapterId: 1, characterId, text })),
    ...extra,
  } as ResultLine;
}
const both = (ids: string[], lost: (id: string) => number = () => 0) =>
  ids.flatMap((id) => [result(id, 'full'), result(id, 'units', lost(id))]);
/* The second passage of the English first half loses `n` words. */
const oneLoses = (n: number) => both(FIRST_EN, (id) => (id === FIRST_EN[1] ? n : 0));

/* Every card of a set answered for one format. */
function answered(
  input: { results: ResultLine[] },
  engine: Engine,
  half: 'first' | 'rest',
  right: Arm,
) {
  const made = halfCards(
    { manifest: MANIFEST, results: input.results, readPassage, readRoster },
    engine,
    'de',
    half,
  );
  if (made.kind !== 'cards') throw new Error(made.kind);
  const key: CardKey = made.set.key;
  const verdicts = new Map(
    (key.cards as FormatKeyEntry[]).map((c) => {
      const other = c.compact === 'A' ? ('B' as const) : ('A' as const);
      return [c.n, right === 'units' ? c.compact : other] as const;
    }),
  );
  return { key, verdicts };
}

const passed = (ok: boolean) =>
  judgeReaderTest(
    {
      set: 'reader-test',
      kind: 'reader-test',
      total: 1,
      speechWords: 0,
      cards: [{ n: 1, language: 'en', truth: 'A' }],
    },
    new Map([[1, ok ? 'A' : 'B']]),
  );

/* German is off on the local model and on on Gemini, each by its cards. The rest
   of every group would answer the opposite, so it must not be looked at. */
const DE_LOSS = (id: string) => (FIRST_DE.includes(id) ? 8 : 0);
function input(change: { gemini?: ResultLine[]; local?: ResultLine[] } = {}): HalfwayInput {
  const local = change.local ?? [...both(FIRST_DE, DE_LOSS), ...both(REST_DE)];
  const gemini = change.gemini ?? [
    ...oneLoses(0),
    ...both(REST_EN, () => 1000),
    ...both(FIRST_DE, DE_LOSS),
    ...both(REST_DE, () => 5),
  ];
  return {
    manifest: MANIFEST,
    results: { local, gemini },
    readPassage,
    readRoster,
    labels,
    cards: (set) =>
      set === 'local-de'
        ? answered({ results: local }, 'local', 'first', 'full')
        : set === 'gemini-de'
          ? answered({ results: gemini }, 'gemini', 'first', 'units')
          : null,
    readerTest: passed(true),
    draws: 400,
    build: 'b',
  };
}
const english = (first: ResultLine[]) =>
  input({ gemini: [...first, ...both(FIRST_DE, DE_LOSS)] });

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })));
const halfwayPath = () => {
  dirs.push(mkdtempSync(join(tmpdir(), 'halfway-')));
  return join(dirs.at(-1)!, 'halfway.json');
};

describe('checkHalfway', () => {
  it('rules on each first half, and not on local English', () => {
    const { halfway, lines: printed } = checkHalfway(input());
    expect(halfway).toEqual({ build: 'b', local: { de: 'off' }, gemini: { en: 'on', de: 'on' } });
    expect(printed).toHaveLength(3);
    expect(printed[1]).toBe(
      'gemini en: 2 of 2 passages, score +0.00, interval +0.00 to +0.00, ' +
        'fallbacks 0 of 20, time share 40.0%, on (row 7)',
    );
    expect(printed[0]).toContain('local de: 2 of 2 passages, score -10.00');
    expect(printed[0]).toContain('off (row 2)');
  });

  it('switches on with the low end at exactly -1.5, and not just below it', () => {
    /* One of two passages of 10,000 words loses 150: -1.5 when both draws are it. */
    const at = checkHalfway(english(oneLoses(150)));
    expect(at.halfway.gemini!.en).toBe('on');
    expect(at.lines[1]).toContain('interval -1.50 to +0.00, ');
    const below = checkHalfway(english(oneLoses(151)));
    expect(below.halfway.gemini!.en).toBe('undecided');
    expect(below.lines[1]).toContain('undecided (row 8)');
  });

  it('answers off for a loss on every passage', () => {
    expect(checkHalfway(english(both(FIRST_EN, () => 200))).halfway.gemini!.en).toBe('off');
  });

  it('needs no cards where rows 3, 5 and 6 already say off', () => {
    const local = FIRST_DE.flatMap((id) => [
      result(id, 'full'),
      result(id, 'units', 0, { wallMs: 1000 }),
    ]);
    const { halfway, lines: printed } = checkHalfway({ ...input({ local }), cards: () => null,
      manifest: MANIFEST.filter((p) => p.language === 'de'),
      results: { local, gemini: local },
    });
    expect(halfway).toEqual({ build: 'b', local: { de: 'off' }, gemini: { de: 'off' } });
    expect(printed[0]).toContain('score —, interval —');
    expect(printed[0]).toContain('off (row 3)');
  });

  it('refuses without a passed reader test', () => {
    expect(() => checkHalfway({ ...input(), readerTest: passed(false) })).toThrow(
      /reader test failed/,
    );
    expect(() => checkHalfway({ ...input(), readerTest: null })).toThrow(/reader test is not read/);
  });

  it('refuses an unfinished first half, naming it, but not a given-up arm', () => {
    const whole = input().results.local;
    const without = whole.filter((l) => !(l.passageId === FIRST_DE[0] && l.arm === 'units'));
    const failed = result(FIRST_DE[0], 'units', 0, { status: 'failed' });
    for (const local of [without, [...without, failed]]) {
      expect(() => checkHalfway(input({ local }))).toThrow(
        'local de: 1 unfinished arms in the first half',
      );
    }
    const given = [...without, failed, failed];
    const { halfway } = checkHalfway({
      ...input({ local: given }),
      cards: (set) =>
        set === 'local-de'
          ? answered({ results: given }, 'local', 'first', 'full')
          : input().cards(set),
    });
    /* Half of its first half finished: row 1. */
    expect(halfway.local!.de).toBe('undecided');
  });

  it('leaves out a pair with no results at all and says so', () => {
    const { halfway, lines: printed } = checkHalfway(input({ local: [] }));
    expect(halfway).toEqual({ build: 'b', gemini: { en: 'on', de: 'on' } });
    expect(printed[0]).toBe('local de: not measured, left out of the halfway file');
  });

  it('does not leave out a pair whose only results are unfinished', () => {
    for (const local of [[result(REST_DE[0], 'full')], [result(FIRST_DE[0], 'full', 0, { status: 'failed' })]]) {
      expect(() => checkHalfway(input({ local }))).toThrow(
        'local de: 4 unfinished arms in the first half',
      );
    }
  });

  it('refuses when nothing at all was measured', () => {
    expect(() => checkHalfway(input({ local: [], gemini: [] }))).toThrow(
      'no results to check: local de, gemini en, gemini de',
    );
  });

  it('refuses cards without settled answers, naming every set', () => {
    expect(() => checkHalfway({ ...input(), cards: () => null })).toThrow(
      /the cards of local-de .*the cards of gemini-de /,
    );
  });
});

describe('writeHalfway', () => {
  it('writes the outcomes once', () => {
    const path = halfwayPath();
    expect(writeHalfway(path, () => input())).toHaveLength(3);
    expect(readHalfway(path)).toEqual(checkHalfway(input()).halfway);
    expect(() => writeHalfway(path, () => input())).toThrow(/already exists/);
  });

  it('leaves an existing file as it is, and writes none when it refuses', () => {
    const path = halfwayPath();
    expect(() => writeHalfway(path, () => ({ ...input(), readerTest: null }))).toThrow();
    expect(existsSync(path)).toBe(false);
    writeFileSync(path, '{}');
    expect(() => writeHalfway(path, () => input())).toThrow(/already exists/);
    expect(readHalfway(path)).toEqual({});
  });
});

describe('the halfway outcomes of a build', () => {
  const made = (build: string) =>
    input().results.gemini.map((l) => ({ ...l, header: { build } }) as ResultLine);

  it('name the build they were made on', () => {
    expect(checkHalfway(input({ gemini: made('b') })).halfway.build).toBe('b');
  });

  it('are not made from results of another build', () => {
    expect(() => checkHalfway(input({ gemini: made('c') }))).toThrow(/results of build c/);
  });
});

describe('halfCards', () => {
  const source = { manifest: MANIFEST, readPassage, readRoster };
  const results = input().results.gemini;

  it('makes each set from its own half', () => {
    for (const [half, set, ids] of [
      ['first', 'gemini-de', FIRST_DE],
      ['rest', 'gemini-de-rest', REST_DE],
    ] as const) {
      const made = halfCards({ ...source, results }, 'gemini', 'de', half);
      if (made.kind !== 'cards') throw new Error(made.kind);
      expect(made.set.key.set).toBe(set);
      for (const card of made.set.key.cards as FormatKeyEntry[]) {
        expect(ids).toContain(card.passageId);
      }
    }
  });

  it('writes none for a first half that rows 3, 5 and 6 switch off', () => {
    const costly = results.map((l) =>
      l.arm === 'units' ? { ...l, wallMs: 1000 } : l,
    );
    expect(halfCards({ ...source, results: costly }, 'gemini', 'de', 'first')).toEqual({
      kind: 'off',
      row: 3,
    });
    expect(halfCards({ ...source, results: costly }, 'gemini', 'de', 'rest').kind).toBe('cards');
  });

  it('refuses the rest of a pair the halfway check left out', () => {
    const rest = (halfway: HalfCardsInput['halfway'], engine: Engine = 'gemini') =>
      halfCards({ ...source, results, halfway }, engine, 'de', 'rest');
    expect(() => rest({ gemini: { en: 'on' } })).toThrow(
      'gemini de: not measured at halfway, so there is no rest to read',
    );
    expect(() => rest({ gemini: { de: 'on' } }, 'local')).toThrow(/local de: not measured/);
    expect(rest({ gemini: { de: 'undecided' } }).kind).toBe('cards');
    const first = halfCards({ ...source, results, halfway: {} }, 'gemini', 'de', 'first');
    expect(first.kind).toBe('cards');
  });

  it('says so when the half has nothing finished', () => {
    expect(halfCards({ ...source, results: [] }, 'gemini', 'de', 'first')).toEqual({
      kind: 'unfinished',
    });
  });
});

describe('buildReport after the halfway check', () => {
  const gemini = [
    ...both(FIRST_EN, () => 200),
    ...both(REST_EN),
    ...both(FIRST_DE, () => 80),
    ...both(REST_DE, () => 5),
  ];
  /* Compact right on every card of the first half, full on every card of the rest. */
  const sets: ReportInput['cards'] = (name) =>
    name === 'gemini-de'
      ? answered({ results: gemini }, 'gemini', 'first', 'units')
      : name === 'gemini-de-rest'
        ? answered({ results: gemini }, 'gemini', 'rest', 'full')
        : null;
  const report = (change: Partial<ReportInput>) =>
    buildReport({
      manifest: MANIFEST,
      engines: [{ engine: 'gemini', results: gemini }],
      readPassage,
      readRoster,
      labels,
      cards: sets,
      readerTest: passed(true),
      simulation: [],
      draws: 200,
      ...change,
    });
  const rowOf = (text: string, start: string) => text.split('\n').find((l) => l.startsWith(start));

  it('reports a settled language on its first half with the outcome of halfway.json', () => {
    /* The rule, applied again, would say off: the file's answer stands. */
    const text = report({ halfway: { gemini: { en: 'on', de: 'off' } } });
    expect(rowOf(text, '| gemini | en |')).toBe(
      '| gemini | en | 2 of 2 | -2.00 | -2.00 to -2.00 | — | on, settled at halfway | — |',
    );
    expect(rowOf(text, '| gemini | de |')).toContain('| 2 of 2 | +100.00 |');
    expect(rowOf(text, '| gemini | de |')).toContain('| off, settled at halfway |');
    expect(text).not.toContain('Cards (rest)');
  });

  it('adds both card sets of an undecided language, each scaled within its own', () => {
    const text = report({ halfway: { gemini: { en: 'undecided', de: 'undecided' } } });
    expect(rowOf(text, '| gemini | en |')).toContain('| 4 of 4 | -1.00 |');
    /* 160 words for compact (80 cards, each standing for 2), 10 for full, of 170. */
    expect(rowOf(text, '| gemini | de |')).toContain('| 4 of 4 | +88.24 |');
    expect(text).toContain('Cards (first half): 80 of 160 disagreements: compact right 80');
    expect(text).toContain('Cards (rest): 10 of 10 disagreements: compact right 0, full right 10');
  });

  it('refuses the outcomes of another build', () => {
    const results = gemini.map((l) => ({ ...l, header: { build: 'c' } }) as ResultLine);
    const of = (build?: string) =>
      report({
        engines: [{ engine: 'gemini', results }],
        halfway: { build, gemini: { de: 'off' } },
        cards: () => null,
      });
    /* A file that names no build is of the first one. */
    expect(() => of()).toThrow(/of build 348808911e5ce52b/);
    expect(() => of('b')).toThrow(/of build b/);
    expect(() => of('c')).not.toThrow();
  });

  it('is not read while a set of an undecided language is missing', () => {
    const text = report({
      halfway: { gemini: { de: 'undecided' } },
      cards: (name) => (name === 'gemini-de' ? sets(name) : null),
    });
    expect(rowOf(text, '| gemini | de |')).toContain('| not read yet |');
  });
});
