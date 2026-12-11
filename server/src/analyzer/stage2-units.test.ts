import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { stage1Schema, type Stage1Output } from '../handoff/schemas.js';
import { MANUSCRIPT_EXTRACTOR_VERSION } from '../parsers/version.js';
import { parseText } from '../parsers/text.js';
import { SENTENCE_SPLIT_RE } from './sentence-split-re.js';
import { buildStage2Units, splitUnitSentences, UNIT_LANGUAGES } from './stage2-units.js';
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
