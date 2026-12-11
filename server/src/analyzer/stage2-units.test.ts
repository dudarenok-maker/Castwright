import { describe, it, expect } from 'vitest';
import { SENTENCE_SPLIT_RE } from './sentence-split-re.js';
import { splitUnitSentences, UNIT_LANGUAGES } from './stage2-units.js';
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
    const seeded = ['Mr', 'Mrs', 'Ms', 'Dr', 'St', 'Prof', 'Sr', 'Jr', 'Capt', 'Lt', 'Col', 'Gen', 'Rev'];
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
