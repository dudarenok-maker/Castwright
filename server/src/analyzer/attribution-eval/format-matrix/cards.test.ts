import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildCardSet,
  buildReaderTest,
  carriedAnswers,
  priorFrom,
  collectDisagreements,
  judgeReaderTest,
  readAnswers,
  readerFigures,
  scoreCards,
  settle,
  writeCardSet,
  writeSplitBatches,
  type Answer,
  type Answers,
  type CardInput,
  type Collected,
  type Disagreement,
  type FormatKeyEntry,
  type PriorSet,
} from './cards.js';
import { verdictScores } from './report.js';
import { sha256, type Arm, type Passage, type ResultLine } from './runner.js';

/* Invented text. */
const TEXT = [
  '“We have no lamp tonight,” said Ada.',
  '“Then we row in the dark,” said Bram.',
  'The ferry left the quay.',
].join('\n');
const ROSTER = JSON.stringify({
  characters: [
    { id: 'narrator', name: 'Narrator' },
    { id: 'ada', name: 'Ada' },
    { id: 'bram', name: 'Bram' },
  ],
});

const passage = (id: string, group: Passage['group'] = 'other'): Passage => ({
  id,
  group,
  language: 'en',
  bookId: `book-${id}`,
  sha256: sha256(TEXT),
  roster: 'r1',
});

const reply = (first: string, second: string, tail = 'narrator') =>
  [
    [first, '"We have no lamp tonight,"'],
    ['narrator', 'said Ada.'],
    [second, '"Then we row in the dark,"'],
    ['narrator', 'said Bram.'],
    [tail, 'The ferry left the quay.'],
  ].map(([characterId, text], i) => ({ id: i + 1, chapterId: 1, characterId, text }));

const line = (passageId: string, arm: Arm, sentences = reply('ada', 'bram')): ResultLine =>
  ({ passageId, arm, pass: 1, status: 'ok', textSha256: sha256(TEXT), sentences }) as ResultLine;

const input = (planned: Passage[], results: ResultLine[]): CardInput => ({
  planned,
  results,
  readPassage: () => TEXT,
  readRoster: () => ROSTER,
});

/* One disagreement a passage, `n` of them. */
const many = (n: number): Collected => {
  const disagreements: Disagreement[] = Array.from({ length: n }, (_, i) => ({
    passageId: `p${String(i).padStart(3, '0')}`,
    bookId: 'b',
    from: TEXT.indexOf('We'),
    to: TEXT.indexOf('tonight') + 'tonight'.length,
    words: 5,
    full: 'ada',
    compact: 'bram',
  }));
  return { speechWords: n * 11, disagreements };
};
const source = { readPassage: () => TEXT, readRoster: () => ROSTER };
const draw = (collected: Collected, seed?: number) =>
  buildCardSet('local-de', collected, many2passages(collected), source, seed);
const many2passages = (c: Collected) =>
  [...new Set(c.disagreements.map((d) => d.passageId))].map((id) => passage(id));

const dirs: string[] = [];
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'cards-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })));

describe('collectDisagreements', () => {
  it('makes one card from each run of speech words the formats give to different speakers', () => {
    const got = collectDisagreements(
      input(
        [passage('p1')],
        [line('p1', 'full'), line('p1', 'units', reply('ada', 'ada', 'ada'))],
      ),
    );
    /* The narration the formats disagree about is not speech. */
    expect(got.speechWords).toBe(11);
    expect(got.disagreements).toEqual([
      {
        passageId: 'p1',
        bookId: 'book-p1',
        from: TEXT.indexOf('Then'),
        to: TEXT.indexOf('dark') + 'dark'.length,
        words: 6,
        full: 'bram',
        compact: 'ada',
      },
    ]);
  });

  it('takes labelled speech and leaves out a passage where one format did not finish', () => {
    const start = TEXT.indexOf('Then');
    const got = collectDisagreements({
      ...input(
        [passage('p1', 'en'), passage('p2', 'en')],
        [line('p1', 'full'), line('p1', 'units', reply('bram', 'ada')), line('p2', 'full')],
      ),
      labels: () => [{ speakerId: 'bram', start, end: start + 25 }],
    });
    expect(got.speechWords).toBe(6);
    expect(got.disagreements.map((d) => [d.passageId, d.truth, d.full, d.compact])).toEqual([
      ['p1', 'bram', 'bram', 'ada'],
    ]);
  });

  it('refuses a text the results were not made from', () => {
    const results = [line('p1', 'full'), line('p1', 'units')];
    expect(() =>
      collectDisagreements({ ...input([passage('p1')], results), readPassage: () => `${TEXT} x` }),
    ).toThrow(/not the one/);
  });
});

describe('buildCardSet', () => {
  it('shows the passage and two names, with no format name, file name or order hint', () => {
    const set = draw(many(12));
    for (const [i, card] of set.cards.entries()) {
      expect(card.n).toBe(i + 1);
      expect(card.text).toContain('⟦We have no lamp tonight⟧');
      expect([card.a, card.b].sort()).toEqual(['Ada', 'Bram']);
    }
    const dir = scratch();
    writeCardSet(dir, set);
    const shown = readFileSync(join(dir, 'local-de', 'batch-1.md'), 'utf8');
    expect(shown).not.toMatch(/full|compact|units|local|gemini|p0\d\d|\.txt|\.json/i);
  });

  it('puts each format first on some cards', () => {
    const set = draw(many(40));
    const key = set.key.cards as FormatKeyEntry[];
    expect(new Set(key.map((k) => k.compact))).toEqual(new Set(['A', 'B']));
    for (const [i, k] of key.entries()) {
      expect(set.cards[i][k.compact === 'A' ? 'a' : 'b']).toBe('Bram');
    }
  });

  it('keeps the key in a separate file, outside the folder a reader is given', () => {
    const dir = scratch();
    writeCardSet(dir, draw(many(41)));
    expect(readdirSync(join(dir, 'local-de')).sort()).toEqual(['batch-1.md', 'batch-2.md']);
    const second = readFileSync(join(dir, 'local-de', 'batch-2.md'), 'utf8');
    expect(second.match(/^## Card /gm)).toHaveLength(1);
    expect(second).not.toMatch(/compact/i);
    const key = JSON.parse(readFileSync(join(dir, 'keys', 'local-de.json'), 'utf8'));
    expect(key.cards).toHaveLength(41);
    expect(() => writeCardSet(dir, draw(many(41)))).toThrow(/already/);
  });

  it('draws 80 at random with a seed', () => {
    const drawn = (seed?: number) =>
      (draw(many(200), seed).key.cards as FormatKeyEntry[]).map((k) => k.passageId);
    const first = drawn(1);
    expect(first).toHaveLength(80);
    expect(new Set(first).size).toBe(80);
    expect(drawn(1)).toEqual(first);
    expect(drawn(2)).not.toEqual(first);
    /* Not the first 80, and not in passage order. */
    expect(first.some((id) => id >= 'p150')).toBe(true);
    expect(first).not.toEqual([...first].sort());
    expect(draw(many(200)).key.total).toBe(200);
  });
});

const answers = (entries: Array<[number, Answer]>) => new Map(entries);

describe('settle', () => {
  it('lets a third reader settle only the split cards', () => {
    const got = settle([1, 2, 3], {
      first: answers([[1, 'A'], [2, 'A'], [3, 'B']]),
      second: answers([[1, 'A'], [2, 'B'], [3, 'neither']]),
      third: answers([[1, 'B'], [2, 'unclear']]),
    });
    expect([...got.verdicts]).toEqual([[1, 'A'], [2, 'unclear']]);
    expect(got.split).toEqual([3]);
  });

  it('refuses a card one of the first two readers left out', () => {
    expect(() =>
      settle([1, 2], {
        first: answers([[1, 'A']]),
        second: answers([[1, 'A'], [2, 'A']]),
        third: answers([]),
      }),
    ).toThrow(/reader 1.*card 2/);
  });

  it('reads answer files and writes the split cards for the third reader', () => {
    const dir = scratch();
    const set = draw(many(3));
    writeCardSet(dir, set);
    const folder = join(dir, 'local-de');
    const save = (name: string, value: unknown) =>
      writeFileSync(join(folder, name), JSON.stringify(value));
    save('reader1-batch-1.json', { 1: 'a', 2: { answer: 'B', reason: 'tag' }, 3: 'A' });
    save('reader2-batch-1.json', { 1: 'A', 2: 'B', 3: 'neither' });
    const got = readAnswers(folder);
    expect(got.first.get(1)).toBe('A');
    expect(got.first.get(2)).toBe('B');
    expect(writeSplitBatches(folder, [3])).toEqual(['split-batch-1.md']);
    const split = readFileSync(join(folder, 'split-batch-1.md'), 'utf8');
    expect(split.match(/^## Card \d+/gm)).toEqual(['## Card 3']);
    save('reader3-split-1.json', { 3: 'B' });
    expect(settle([1, 2, 3], readAnswers(folder)).verdicts.get(3)).toBe('B');
    save('reader1-batch-2.json', { 4: 'maybe' });
    expect(() => readAnswers(folder)).toThrow(/maybe/);
  });
});

describe('scoreCards', () => {
  it('scales the score up when there are more disagreements than cards', () => {
    const set = draw(many(200));
    const key = set.key.cards as FormatKeyEntry[];
    /* Compact is right on 20 cards, full on 10, the rest neither or unclear. */
    const verdicts = answers(
      key.map((k, i) => {
        const full = k.compact === 'A' ? 'B' : 'A';
        return [k.n, i < 20 ? k.compact : i < 30 ? full : i < 40 ? 'neither' : 'unclear'];
      }),
    );
    expect(scoreCards(set.key, verdicts)).toMatchObject({
      cards: 80,
      total: 200,
      compactRight: 20,
      fullRight: 10,
      neither: 10,
      unclear: 40,
      compactWords: 100,
      fullWords: 50,
    });
    /* (100 - 50) words x 200/80, over 2200 speech words. */
    expect(scoreCards(set.key, verdicts).score).toBeCloseTo((100 * 125) / 2200, 10);
  });
});

describe('a card set drawn after an earlier one', () => {
  const people = (n: number) =>
    Array.from({ length: n }, (_, i) => passage(`p${String(i).padStart(3, '0')}`));
  const draw = (collected: Collected, prior?: PriorSet) =>
    buildCardSet('s', collected, people(400), input([], []), undefined, prior);
  /* The disagreements `from` up to `to` of `many(to)`, the ones from `changed` on
     now between other speakers. */
  const population = (from: number, to: number, changed = to): Collected => {
    const all = many(to);
    return {
      ...all,
      disagreements: all.disagreements
        .slice(from)
        .map((d, i) => (from + i < changed ? d : { ...d, full: 'narrator' })),
    };
  };
  const priorOf = (collected: Collected, prior?: PriorSet): PriorSet => {
    const { population: all, drawn } = draw(collected, prior).key;
    return { population: all!, drawn: drawn! };
  };
  const entries = (set: ReturnType<typeof draw>) => set.key.cards as FormatKeyEntry[];
  const isNew = (e: FormatKeyEntry) => Number(e.passageId.slice(1)) >= 200;

  it('keeps every card and its letters where nothing changed', () => {
    const first = draw(many(60));
    const next = draw(many(60), priorOf(many(60)));
    const letters = (set: typeof first) =>
      new Map(entries(set).map((e) => [e.passageId, e.compact]));
    expect(letters(next)).toEqual(letters(first));
    expect(next.key.strata).toEqual([{ total: 60, cards: 60 }]);
  });

  it('draws the unchanged and the new disagreements apart, keeping the cards already drawn', () => {
    const prior = priorOf(many(200));
    /* 20 are gone, and 40 are new: 220, of which 180 were there before. */
    const next = draw(population(20, 240, 200), prior);
    const old = entries(next).filter((e) => !isNew(e));
    const before = entries(draw(many(200))).filter((e) => Number(e.passageId.slice(1)) >= 20);

    for (const card of before) {
      expect(old.find((e) => e.passageId === card.passageId)?.compact).toBe(card.compact);
    }
    expect(next.key.strata).toEqual([
      { total: 180, cards: Math.max(before.length, 65) },
      { total: 40, cards: 15 },
    ]);
    expect(entries(next).filter(isNew)).toHaveLength(15);
    for (const e of entries(next)) expect(e.stratum).toBe(isNew(e) ? 1 : 0);
  });

  it('draws at least one card of a few new disagreements', () => {
    const next = draw(population(0, 201, 200), priorOf(many(200)));
    expect(next.key.strata![1]).toEqual({ total: 1, cards: 1 });
  });

  it('keeps the two groups apart when drawing again', () => {
    const changed = population(0, 240, 200);
    const second = priorOf(changed, priorOf(many(200)));
    const third = draw(changed, second);
    expect(third.key.strata!.map((s) => s.total)).toEqual([200, 40]);
    expect(entries(third).map((e) => e.passageId).sort()).toEqual(
      entries(draw(changed, priorOf(many(200))))
        .map((e) => e.passageId)
        .sort(),
    );
  });

  it('scales each card within its own group, in the score and in the rule', () => {
    const planned = people(100);
    const results = planned.flatMap((p) => [
      line(p.id, 'full'),
      line(p.id, 'units', reply('bram', 'bram')),
    ]);
    const source = input(planned, results);
    const before = collectDisagreements({ ...source, planned: planned.slice(0, 90) });
    const first = buildCardSet('s', before, planned, source).key;
    const set = buildCardSet('s', collectDisagreements(source), planned, source, undefined, {
      population: first.population!,
      drawn: first.drawn!,
    });
    const cards = set.key.cards as FormatKeyEntry[];
    /* The 80 drawn of the 90 old ones, and 8 of the 10 new ones. */
    expect(set.key.strata).toEqual([
      { total: 90, cards: 80 },
      { total: 10, cards: 8 },
    ]);
    const verdicts = answers(cards.map((k) => [k.n, k.stratum === 1 ? k.compact : 'neither']));
    /* 8 cards of 5 words, each standing for 10/8. */
    expect(scoreCards(set.key, verdicts).score).toBeCloseTo((100 * 50) / set.key.speechWords, 10);
    const of = verdictScores(source, planned, results, { key: set.key, verdicts });
    const right = planned.reduce((n, p) => n + of(p).compact.right, 0);
    expect(right).toBeCloseTo(50, 10);
  });

  it('carries the answers of the cards that are unchanged and settled, and no others', () => {
    const old = draw(many(4));
    const [a, b, c, d] = entries(old).map((e) => e.n);
    const prior = priorOf(many(4));
    /* The last disagreement is now between other speakers. */
    const set = draw(population(0, 4, 3), prior);
    const gone = entries(old).find((e) => e.passageId === 'p003')!.n;
    const said: Answers = {
      first: new Map([a, b, c, d].map((n) => [n, 'A' as Answer])),
      second: new Map([a, b, c, d].map((n) => [n, 'A' as Answer])),
      third: new Map(),
    };
    /* One card is split with no third reader. */
    const split = [a, b, c, d].find((n) => n !== gone)!;
    said.second.set(split, 'B');

    const carried = carriedAnswers(set.key, old.key, said);

    const numbers = entries(set)
      .filter((e) => e.passageId !== 'p003' && entries(old)[split - 1].passageId !== e.passageId)
      .map((e) => e.n);
    expect(Object.keys(carried.first).map(Number).sort()).toEqual(numbers.sort());
    expect(carried.second).toEqual(carried.first);
    expect(carried.third).toEqual({});

    const dir = scratch();
    writeCardSet(dir, set, carried);
    const folder = join(dir, 's');
    const unread = readFileSync(join(folder, 'batch-1.md'), 'utf8').match(/^## Card \d+/gm)!;
    expect(unread).toHaveLength(4 - numbers.length);
    expect([...readAnswers(folder).first.keys()].sort()).toEqual(numbers);
  });

  it('rebuilds what an earlier key did not record, or says it cannot', () => {
    const set = draw(many(100));
    const { population: all, drawn, ...legacy } = set.key;
    expect(priorFrom(legacy, () => set.key)).toEqual({ population: all, drawn });
    expect(priorFrom(set.key, () => null)).toEqual({ population: all, drawn });
    expect(priorFrom({ ...legacy, total: 99 }, () => set.key)).toBeNull();
    expect(priorFrom(legacy, () => null)).toBeNull();
  });
});

const GERMAN = {
  chapterText: '„Komm her“, rief Ada. „Nein“, sagte Bram.',
  lines: [
    { text: '„Komm her“,', speakerId: 'ada' },
    { text: 'rief Ada.', speakerId: 'narrator' },
    { text: '„Nein“,', speakerId: 'bram' },
  ],
};
const english = (n: number) => {
  const c = many(n);
  c.disagreements.forEach((d, i) => (d.truth = i % 3 === 0 ? 'ada' : i % 3 === 1 ? 'bram' : 'x'));
  return c;
};

describe('the reader test', () => {
  const set = () =>
    buildReaderTest(
      [{ collected: english(150), passages: many2passages(english(150)), source }],
      GERMAN,
      ROSTER,
    );

  it('makes 100 cards from English disagreements and the German chapter', () => {
    const got = set();
    expect(got.cards).toHaveLength(100);
    const german = got.key.cards.filter((k) => 'language' in k && k.language === 'de');
    expect(german).toHaveLength(2);
    for (const k of got.key.cards) {
      if (!('language' in k)) throw new Error('not a reader-test card');
      const card = got.cards[k.n - 1];
      if (k.language === 'de') {
        expect(k.truth).not.toBe('neither');
        expect(card.text).toMatch(/⟦„(Komm her“,|Nein“,)⟧/);
      }
    }
    const truths = new Set(got.key.cards.map((k) => ('truth' in k ? k.truth : '')));
    expect(truths).toEqual(new Set(['A', 'B', 'neither']));
  });

  const figures = (right: number, unclear: number) => {
    const got = set();
    const verdicts = answers(
      got.key.cards.map((k, i) => {
        if (!('truth' in k)) throw new Error('not a reader-test card');
        const wrong: Answer = k.truth === 'A' ? 'B' : 'A';
        return [k.n, i < unclear ? 'unclear' : i < unclear + right ? k.truth : wrong];
      }),
    );
    return judgeReaderTest(got.key, verdicts);
  };

  it('passes at 90% agreement and 15% unclear, and fails past either', () => {
    expect(figures(90, 0).passed).toBe(true);
    expect(figures(89, 0).passed).toBe(false);
    expect(figures(85, 15).passed).toBe(true);
    expect(figures(84, 16).passed).toBe(false);
  });

  it('counts agreement over the cards the readers did not call unclear', () => {
    expect(readerFigures(100, 72, 10)).toEqual({
      cards: 100,
      agree: 72,
      unclear: 10,
      agreement: 80,
      unclearShare: 10,
      errorRate: 20,
    });
    const got = figures(70, 10);
    expect(got.english.cards + got.german.cards).toBe(100);
    expect(got.all.errorRate).toBeCloseTo(100 - (100 * 70) / 90, 10);
  });
});

/* A card set states the server code its results ran on, so that readings of one build are
   never applied to the results of another. */
describe('the build a card set was made from', () => {
  const on = (build: string, l: ResultLine): ResultLine =>
    ({ ...l, header: { build } }) as ResultLine;
  const results = (full: string, units: string) => [
    on(full, line('p1', 'full')),
    on(units, line('p1', 'units', reply('ada', 'ada'))),
  ];

  it('is written in the key', () => {
    const collected = collectDisagreements(input([passage('p1')], results('b1', 'b1')));
    expect(collected.builds).toEqual(['b1']);
    expect(buildCardSet('local-de', collected, [passage('p1')], source).key.builds).toEqual(['b1']);
  });

  it('is one: results of two builds make no cards', () => {
    expect(() => collectDisagreements(input([passage('p1')], results('b1', 'b2')))).toThrow(
      'results of 2 builds',
    );
  });
});
