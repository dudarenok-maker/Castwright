import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { stage1Schema, type Stage1Output } from '../handoff/schemas.js';
import { MANUSCRIPT_EXTRACTOR_VERSION } from '../parsers/version.js';
import { parseText } from '../parsers/text.js';
import { SENTENCE_SPLIT_RE } from './sentence-split-re.js';
import {
  buildStage2Units,
  classifyEchoes,
  echoStrayLimit,
  EV_RUN_LENGTH,
  findShiftRuns,
  normaliseEcho,
  normaliseSpeakerId,
  SH_RUN_LENGTH,
  splitUnitSentences,
  UNIT_LANGUAGES,
  type Stage2Unit,
} from './stage2-units.js';
import { conventionsFor } from './dialogue-structure/lang/index.js';

const pieces = (text: string, lang = 'en'): string[] =>
  splitUnitSentences(text, lang).map((r) => text.slice(r.start, r.end));

describe('SENTENCE_SPLIT_RE', () => {
  it('carries no g flag, so sharing it keeps no lastIndex state', () => {
    expect(SENTENCE_SPLIT_RE.flags).not.toContain('g');
  });
});

describe('splitUnitSentences', () => {
  it('splits after each sentence-ending mark', () => {
    expect(pieces('He ran. She hid! Did he? Yes.')).toEqual([
      'He ran.',
      'She hid!',
      'Did he?',
      'Yes.',
    ]);
  });

  it('keeps an abbreviation and an initial inside their sentence', () => {
    expect(pieces('Mr. Fedgewick met Seamus T. Steepe. They left.')).toEqual([
      'Mr. Fedgewick met Seamus T. Steepe.',
      'They left.',
    ]);
  });

  it('does not split after Dr. or Rev.', () => {
    expect(pieces('Dr. No. Then Rev. Green spoke.')).toEqual(['Dr. No.', 'Then Rev. Green spoke.']);
  });

  it('does not split after any abbreviation seeded for English', () => {
    const seeded = [
      'Mr',
      'Mrs',
      'Ms',
      'Dr',
      'St',
      'Prof',
      'Sr',
      'Jr',
      'Capt',
      'Lt',
      'Col',
      'Gen',
      'Rev',
    ];
    expect(conventionsFor('en')?.abbreviations).toEqual(expect.arrayContaining(seeded));
    for (const word of seeded) {
      expect(pieces(`Ask ${word}. Hale today.`)).toEqual([`Ask ${word}. Hale today.`]);
    }
  });

  it('keeps a single initial, but splits after a longer capitalised word', () => {
    expect(pieces('J. Hale came. We saw NASA. It left.')).toEqual([
      'J. Hale came.',
      'We saw NASA.',
      'It left.',
    ]);
  });

  it('still splits when a closing mark follows the period', () => {
    expect(pieces('"Ask for the Col." He left.')).toEqual(['"Ask for the Col."', 'He left.']);
  });

  it('does not split after an ellipsis character', () => {
    expect(pieces('Wait… what? No.')).toEqual(['Wait… what?', 'No.']);
  });

  it('returns whitespace-trimmed offsets into the text', () => {
    expect(splitUnitSentences('  One.\n  Two.  ', 'en')).toEqual([
      { start: 2, end: 6 },
      { start: 9, end: 13 },
    ]);
    expect(splitUnitSentences('   ', 'en')).toEqual([]);
  });

  it('throws for zh and ja, which need a CJK splitter', () => {
    expect(() => splitUnitSentences('他走了。她留下。', 'zh')).toThrow(/zh/);
    expect(() => splitUnitSentences('彼は去った。', 'ja-JP')).toThrow(/ja/);
  });
});

describe('UNIT_LANGUAGES', () => {
  it('contains neither zh nor ja', () => {
    expect(UNIT_LANGUAGES).toEqual(['en']);
    expect(UNIT_LANGUAGES).not.toContain('zh');
    expect(UNIT_LANGUAGES).not.toContain('ja');
  });
});

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');
const coalfallBody = parseText(read('../__fixtures__/the-coalfall-commission.md'), {
  format: 'markdown',
  extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION,
}).chapters.find((c) => c.title.startsWith('Chapter One'))!.body;
const roster: Stage1Output['characters'] = stage1Schema.shape.characters.parse(
  JSON.parse(read('./__fixtures__/stage2-units/coalfall-ch1.roster.json')),
);

const unitsOf = (body: string, lang = 'en') =>
  buildStage2Units(body, roster, conventionsFor(lang)!).map((u) => ({
    ...u,
    text: body.slice(u.start, u.end),
  }));
const texts = (body: string, lang = 'en'): string[] => unitsOf(body, lang).map((u) => u.text);

describe('buildStage2Units on Coalfall Chapter One', () => {
  const units = unitsOf(coalfallBody);
  const covering = (at: number) => units.filter((u) => at >= u.start && at < u.end).length;

  it('puts every non-whitespace character of a worded paragraph in exactly one unit', () => {
    let offset = 0;
    const wrong: string[] = [];
    for (const line of coalfallBody.split('\n')) {
      if (/[\p{L}\p{N}]/u.test(line)) {
        for (let i = 0; i < line.length; i++) {
          if (/\S/u.test(line[i]) && covering(offset + i) !== 1)
            wrong.push(`${offset + i}:${line[i]}`);
        }
      }
      offset += line.length + 1;
    }
    expect(wrong).toEqual([]);
  });

  it('covers the closing --- paragraph with no unit', () => {
    const at = coalfallBody.lastIndexOf('---');
    expect(at).toBeGreaterThan(0);
    expect([at, at + 1, at + 2].map(covering)).toEqual([0, 0, 0]);
  });

  it('numbers ordered, non-overlapping, trimmed units 1..N, each holding a word', () => {
    expect(units.length).toBeGreaterThan(40);
    expect(units.map((u) => u.id)).toEqual(units.map((_, i) => i + 1));
    for (const [i, u] of units.entries()) {
      expect(u.end).toBeGreaterThan(u.start);
      if (i > 0) expect(u.start).toBeGreaterThanOrEqual(units[i - 1].end);
      expect(u.text).toBe(u.text.trim());
      expect(u.text.replace(/\[excited\]\s*/g, '')).toMatch(/[\p{L}\p{N}]+(?:[’'][\p{L}\p{N}]+)*/u);
    }
  });

  it('splits a tagged line into the quote and its tag, with the tag name as evidence', () => {
    const at = units.findIndex((u) => u.text === '"Leave it,"');
    expect(units.slice(at, at + 2)).toMatchObject([
      { text: '"Leave it,"', kind: 'speech', evidence: 'oduvan' },
      { text: 'said Master Oduvan, without looking up.', kind: 'tag' },
    ]);
    expect(units[at + 1]).not.toHaveProperty('evidence');
    expect(units[at + 1].paragraph).toBe(units[at].paragraph);
    expect(units[at - 1].paragraph).toBeLessThan(units[at].paragraph);
  });
});

describe('buildStage2Units glyph and word-free rules', () => {
  it('joins an empty quote pair to the previous unit', () => {
    expect(texts('He said "" and left.')).toEqual(['He said ""', 'and left.']);
  });

  it('keeps an unclosed opening quote with its word', () => {
    expect(texts('"Wait')).toEqual(['"Wait']);
  });

  it('joins a word-free piece at the start of a paragraph to the next unit', () => {
    expect(texts('"" He left.')).toEqual(['"" He left.']);
  });

  it('yields no unit for a dash-only or scene-break paragraph', () => {
    expect(texts('He ran.\n—\n* * *\nShe hid.')).toEqual(['He ran.', 'She hid.']);
  });

  it('keeps a word-free piece inside its own span (... Fine.)', () => {
    expect(texts('He stopped. "... Fine."')).toEqual(['He stopped.', '"... Fine."']);
  });

  it('gives a span with no word, and its quotes, to the next unit', () => {
    expect(texts('"..." He shrugged.')).toEqual(['"..." He shrugged.']);
    expect(texts('"..." "Fine."')).toEqual(['"..." "Fine."']);
  });

  it('gives each quote to the speech span it touches directly ("A." "B.")', () => {
    expect(texts('"A." "B."')).toEqual(['"A."', '"B."']);
  });

  it('keeps the closing quote with the speech it ends', () => {
    expect(texts('"Go,"she said.')).toEqual(['"Go,"', 'she said.']);
  });

  it('does not count a parser tag as a word', () => {
    expect(texts('Stop! [laughs]')).toEqual(['Stop! [laughs]']);
  });

  it('starts a Russian dash turn with its leading dash', () => {
    expect(texts('— Идём, — сказала она.', 'ru')).toEqual(['— Идём,', '— сказала она.']);
  });
});

describe('buildStage2Units evidence', () => {
  it('inherits a strong tag name', () => {
    expect(unitsOf('"Go." said Oduvan.')[0].evidence).toBe('oduvan');
  });

  it('takes none from a weak, beat-only tag', () => {
    expect(unitsOf('"Go." Oduvan nodded.')[0]).not.toHaveProperty('evidence');
  });
});

/* One unit per line of the body. */
const lineUnits = (lines: string[]): { body: string; units: Stage2Unit[] } => {
  let at = 0;
  const units = lines.map((line, i): Stage2Unit => {
    const start = at;
    at += line.length + 1;
    return { id: i + 1, start, end: start + line.length, paragraph: i, kind: 'speech' };
  });
  return { body: lines.join('\n'), units };
};
const classes = (lines: string[], echoes: string[]) => {
  const { body, units } = lineUnits(lines);
  return classifyEchoes(body, units, echoes);
};

describe('normaliseEcho', () => {
  it('takes the first word token, tags cut, case-folded, with a straight apostrophe', () => {
    expect(normaliseEcho('[excited] Run, you fools')).toBe('run');
    expect(normaliseEcho('"Don’t')).toBe("don't");
    expect(normaliseEcho('well-known')).toBe('well');
  });

  it('is null when there is no word', () => {
    expect(normaliseEcho('')).toBeNull();
    expect(normaliseEcho('... [laughs]')).toBeNull();
  });
});

describe('echoStrayLimit', () => {
  it('is 5% of the units, rounded down, and never below 1', () => {
    expect(echoStrayLimit(40)).toBe(2);
    expect(echoStrayLimit(59)).toBe(2);
    expect(echoStrayLimit(10)).toBe(1);
  });
});

describe('classifyEchoes', () => {
  it.each([
    ['"Leave it,"', 'Leave'],
    ['[excited] Run, you fools.', 'Run'],
    ['Mr. Fedgewick left.', 'mr'],
    ['well-known to all.', 'well-known'],
    ["'Tis late.", '’Tis'],
  ])('counts the unit %s as own for the echo %s', (unit, echo) => {
    expect(classes([unit], [echo])).toEqual(['own']);
  });

  it('counts a case-only difference as own', () => {
    expect(classes(['Leave it.'], ['LEAVE'])).toEqual(['own']);
  });

  it('counts a difference of apostrophe glyph as own', () => {
    expect(classes(['Don’t go.', "Can't stay."], ["Don't", 'Can’t'])).toEqual(['own', 'own']);
  });

  it("counts the previous or the next unit's first word as neighbour", () => {
    const lines = ['Alpha one.', 'Bravo two.', 'Charlie three.'];
    expect(classes(lines, ['Bravo', 'Alpha', 'Bravo'])).toEqual([
      'neighbour',
      'neighbour',
      'neighbour',
    ]);
    expect(classes(lines, ['Alpha', 'Charlie', 'Charlie'])).toEqual(['own', 'neighbour', 'own']);
  });

  it('counts an echo matching both its own unit and a neighbour as own', () => {
    expect(classes(['He ran.', 'He hid.'], ['He', 'He'])).toEqual(['own', 'own']);
  });

  it('counts any other word, and an empty echo, as stray', () => {
    const lines = ['Alpha one.', 'Bravo two.', 'Charlie three.'];
    expect(classes(lines, ['Charlie', '', 'Charlei'])).toEqual(['stray', 'stray', 'stray']);
  });
});

describe('normaliseSpeakerId', () => {
  it('trims, applies NFKC and case-folds', () => {
    expect(normaliseSpeakerId('  Ｏduvan ')).toBe('oduvan');
  });
});

describe('findShiftRuns', () => {
  const ev = (reply: Array<string | undefined>, expected: Array<string | undefined>) =>
    findShiftRuns(expected, reply, EV_RUN_LENGTH);
  const none = { shifted: false, longest: 0, offset: null, atUnit: null, runs: [] };

  it('uses a run of 2 for tag evidence and 3 for shadow mode', () => {
    expect([EV_RUN_LENGTH, SH_RUN_LENGTH]).toEqual([2, 3]);
  });

  it('finds nothing in a reply that agrees everywhere', () => {
    expect(ev(['a', 'b', 'c'], ['a', 'b', 'c'])).toEqual(none);
  });

  it('accepts one disagreement that the neighbour speaker would fix (run 1)', () => {
    /* Unit 2 is wrong as it stands and right one entry later. */
    expect(ev(['n', 'x', 'a'], [undefined, 'a', undefined])).toEqual({
      shifted: false,
      longest: 1,
      offset: 1,
      atUnit: 2,
      runs: [],
    });
  });

  it('does not let a unit where as-is and offset are both right extend or break a run', () => {
    /* Units 1 and 3 are fixed by +1; unit 2 is right both ways. */
    expect(ev(['x', 'b', 'b', 'c'], ['b', 'b', 'c', undefined])).toEqual({
      shifted: true,
      longest: 2,
      offset: 1,
      atUnit: 1,
      runs: [{ offset: 1, units: [0, 2] }],
    });
  });

  it('resets the run at a unit where only as-is is right', () => {
    /* Units 1 and 3 are fixed by +1; unit 2 is right only as it stands. */
    const result = ev(['x', 'a', 'z', 'c'], ['a', 'a', 'c', undefined]);
    expect(result).toEqual({ shifted: false, longest: 1, offset: 1, atUnit: 1, runs: [] });
  });

  it('finds a shift of -1, where entry k holds the answer of unit k+1', () => {
    expect(ev(['b', 'c', 'd', 'd'], [undefined, 'b', 'c', undefined])).toEqual({
      shifted: true,
      longest: 2,
      offset: -1,
      atUnit: 2,
      runs: [{ offset: -1, units: [1, 2] }],
    });
  });

  it('compares normalised ids', () => {
    expect(ev(['N', 'A', 'B'], ['a', 'b', undefined])).toMatchObject({
      shifted: true,
      longest: 2,
      offset: 1,
      atUnit: 1,
    });
  });

  it('walks to the end, reporting the longest run and every run of the length', () => {
    /* +1 fixes units 1-2, unit 4 is right only as it stands, then +1 fixes 6-8. */
    const expected = ['a', 'b', undefined, 'c', undefined, 'd', 'e', 'f', undefined];
    const reply = ['x', 'a', 'b', 'c', 'z', 'y', 'd', 'e', 'f'];
    expect(ev(reply, expected)).toEqual({
      shifted: true,
      longest: 3,
      offset: 1,
      atUnit: 6,
      runs: [
        { offset: 1, units: [0, 1] },
        { offset: 1, units: [5, 6, 7] },
      ],
    });
  });

  it('skips an index undefined in the reply like one undefined in expected', () => {
    /* The next entry matches, so reading either index would extend a run. */
    expect(ev([undefined, 'a'], ['a', undefined])).toEqual(none);
    expect(ev(['x', 'a'], [undefined, undefined])).toEqual(none);
  });

  it('reports +1 when +1 and -1 have equal runs', () => {
    const expected = [undefined, 'a', 'b', undefined, undefined, 'c', 'd', undefined];
    /* Units 2-3 are fixed by -1, units 6-7 by +1. */
    const reply = ['a', 'b', 'x', undefined, undefined, 'y', 'c', 'd'];
    expect(ev(reply, expected)).toEqual({
      shifted: true,
      longest: 2,
      offset: 1,
      atUnit: 6,
      runs: [
        { offset: 1, units: [5, 6] },
        { offset: -1, units: [1, 2] },
      ],
    });
  });

  it('applies the run length it is given', () => {
    const expected = ['a', 'b', undefined];
    const reply = ['x', 'a', 'b'];
    expect(findShiftRuns(expected, reply, SH_RUN_LENGTH)).toEqual({
      shifted: false,
      longest: 2,
      offset: 1,
      atUnit: 1,
      runs: [],
    });
  });
});
