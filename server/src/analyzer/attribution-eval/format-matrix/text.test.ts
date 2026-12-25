import { describe, expect, it } from 'vitest';
import {
  cutPassages,
  passageTarget,
  prepareText,
  setQuoteStyle,
  sourceOffset,
  stripGutenbergWrapper,
  textOffset,
} from './text.js';

/* Every text here is invented. Prose lines are wrapped near 40 characters. */
const WRAPPED = [
  'CHAPTER I',
  'The Ferry',
  '',
  'The ferry left the quay a little after',
  'seven, and nobody on board had thought',
  'to bring a lamp.',
  '',
  'Ada counted the ropes twice before she',
  'said anything at all to the pilot.',
  '',
  '    Low the tide,',
  '    and lower still,',
  '    the lantern on the hill.',
  '',
  'Grey the water,',
  'grey the sky.',
].join('\r\n');

const UNWRAPPED = [
  'CHAPTER I',
  'The Ferry',
  '',
  'The ferry left the quay a little after seven, and nobody on board had thought to bring a lamp.',
  '',
  'Ada counted the ropes twice before she said anything at all to the pilot.',
  '',
  '    Low the tide,',
  '    and lower still,',
  '    the lantern on the hill.',
  '',
  'Grey the water,',
  'grey the sky.',
].join('\n');

describe('prepareText unwrapping', () => {
  it('joins wrapped prose with a space and keeps paragraphs, headings and verse', () => {
    expect(prepareText(WRAPPED, 'en').text).toBe(UNWRAPPED);
  });

  it('does not join a full line to an indented next paragraph', () => {
    const source = [
      'The pilot would not say when the boat',
      '  "Soon," said the boy beside the rail.',
    ].join('\n');
    expect(prepareText(source, 'en').text).toBe(source);
  });

  it('leaves a source with one paragraph per line as it is', () => {
    const long = 'The pilot waited by the rail and watched the water. '.repeat(3).trim();
    const source = [long, long, long].join('\n');
    expect(prepareText(source, 'en').text).toBe(source);
  });

  it.each([
    [
      'zh',
      [
        '\u3000\u3000他昨天很早就到了码头可是船还没有',
        '来于是他坐在石头上等了很久很久。',
        '\u3000\u3000她笑了。',
      ],
    ],
    [
      'ja',
      [
        '\u3000彼はきのう早く港に着いたのだが船はまだ',
        '来ていなかったので石の上で長く待った。',
        '\u3000彼女は笑った。',
      ],
    ],
  ])('joins %s lines with no space', (language, lines) => {
    expect(prepareText(lines.join('\r\n'), language).text).toBe(
      `${lines[0]}${lines[1]}\n${lines[2]}`,
    );
  });

  it('maps every kept character back to its source offset', () => {
    const prepared = prepareText(WRAPPED, 'en');
    for (let i = 0; i < prepared.text.length; i++) {
      const c = prepared.text[i];
      if (c !== ' ' && c !== '\n') expect(WRAPPED[sourceOffset(prepared, i)]).toBe(c);
    }
    expect(sourceOffset(prepared, prepared.text.length)).toBe(WRAPPED.length);
  });

  it('maps a source offset to the text, including one inside a removed line break', () => {
    const prepared = prepareText(WRAPPED, 'en');
    const at = WRAPPED.indexOf('seven');
    expect(textOffset(prepared, at)).toBe(prepared.text.indexOf('seven'));
    /* At the joined break the space stands for the "\n"; the "\r" has no character. */
    expect(textOffset(prepared, at - 1)).toBe(prepared.text.indexOf('seven') - 1);
    expect(textOffset(prepared, at - 2)).toBe(prepared.text.indexOf('seven') - 1);
    expect(textOffset(prepared, WRAPPED.length)).toBe(prepared.text.length);
  });
});

describe('stripGutenbergWrapper', () => {
  const body = 'A short story.\r\n\r\nIt ends.';
  const wrapped = [
    '\uFEFFThe Project Gutenberg eBook of Nothing',
    '',
    '*** START OF THE PROJECT GUTENBERG EBOOK NOTHING AT',
    'ALL ***',
    '',
    body,
    '',
    'End of the Project Gutenberg EBook of Nothing',
    '',
    '*** END OF THE PROJECT GUTENBERG EBOOK NOTHING AT ALL ***',
    'Licence terms.',
  ].join('\r\n');

  it('removes the licence wrapper and reports where the text starts', () => {
    const stripped = stripGutenbergWrapper(wrapped);
    expect(stripped.text).toBe(body);
    expect(stripped.offset).toBe(wrapped.indexOf(body));
  });

  it('keeps source offsets through preparation', () => {
    const prepared = prepareText(wrapped, 'en');
    expect(prepared.text).toBe('A short story.\n\nIt ends.');
    expect(sourceOffset(prepared, 0)).toBe(wrapped.indexOf(body));
  });

  it('leaves a text with no wrapper alone', () => {
    expect(stripGutenbergWrapper(body)).toEqual({ text: body, offset: 0 });
  });

  it('refuses a text with only one of the two markers', () => {
    expect(() => stripGutenbergWrapper(wrapped.split('*** END')[0])).toThrow(/marker/);
  });
});

describe('setQuoteStyle', () => {
  const plain = `"We don't sail," she said. "'Tis the boys' boat, and I'm goin' home."`;

  it.each([
    ['straight', plain],
    ['curly', '“We don’t sail,” she said. “’Tis the boys’ boat, and I’m goin’ home.”'],
    ['british', '‘We don’t sail,’ she said. ‘’Tis the boys’ boat, and I’m goin’ home.’'],
  ] as const)('writes the %s style with apostrophes right', (style, expected) => {
    expect(setQuoteStyle(plain, style)).toBe(expected);
  });

  const nested = `"He shouted 'Run!' twice," said Ada.`;

  it.each([
    ['straight', '"He shouted ‘Run!’ twice," said Ada.'],
    ['curly', '“He shouted ‘Run!’ twice,” said Ada.'],
    ['british', '‘He shouted “Run!” twice,’ said Ada.'],
  ] as const)('converts nested quotes in the %s style', (style, expected) => {
    expect(setQuoteStyle(nested, style)).toBe(expected);
  });

  it('reads a plural possessive inside a nested quote as an apostrophe', () => {
    expect(setQuoteStyle(`"She wrote 'the dogs' bones' on it."`, 'british')).toBe(
      '‘She wrote “the dogs’ bones” on it.’',
    );
  });

  it('converts marks beside dashes, on unclosed paragraphs and already curly ones', () => {
    const source = [
      '"Wait--" He turned--"now."',
      '"The speech goes on.',
      '"And it ends," he said.',
      '“Mixed,” she said.',
      'A sign read "Keep off".',
    ].join('\n');
    expect(setQuoteStyle(source, 'british')).toBe(
      [
        '‘Wait--’ He turned--‘now.’',
        '‘The speech goes on.',
        '‘And it ends,’ he said.',
        '‘Mixed,’ she said.',
        'A sign read ‘Keep off’.',
      ].join('\n'),
    );
  });

  it('never leaves a straight double quote or writes a straight single one', () => {
    for (const style of ['curly', 'british'] as const) {
      expect(setQuoteStyle(`${plain}\n${nested}`, style)).not.toMatch(/["']/);
    }
  });
});

describe('cutPassages', () => {
  const paragraph = 'x'.repeat(99);
  const text = Array.from({ length: 130 }, () => paragraph).join('\n\n');

  it('targets about 5,000 characters, 2,500 for zh and ja, and 12,000 when long', () => {
    expect(passageTarget('en', false)).toBe(5000);
    expect(passageTarget('de', false)).toBe(5000);
    expect(passageTarget('zh', false)).toBe(2500);
    expect(passageTarget('ja', false)).toBe(2500);
    expect(passageTarget('en', true)).toBe(12000);
    expect(passageTarget('zh', true)).toBe(12000);
  });

  it.each([5000, 2500, 12000])('cuts at paragraph ends at about %i characters', (target) => {
    const passages = cutPassages(text, target);
    expect(passages.length).toBeGreaterThan(0);
    for (const [i, { start, end }] of passages.entries()) {
      if (i < passages.length - 1) expect(Math.abs(end - start - target)).toBeLessThanOrEqual(51);
      else expect(end - start).toBeGreaterThanOrEqual(target / 2);
      expect(text.slice(start, end).startsWith(paragraph)).toBe(true);
      expect(text.slice(start, end).endsWith(paragraph)).toBe(true);
    }
    for (let i = 1; i < passages.length; i++) {
      expect(text.slice(passages[i - 1].end, passages[i].start)).toBe('\n\n');
    }
  });

  it('keeps a remainder of at least half the target and drops a shorter one', () => {
    expect(cutPassages('a'.repeat(60), 100)).toEqual([{ start: 0, end: 60 }]);
    expect(cutPassages('a'.repeat(40), 100)).toEqual([]);
  });
});

describe('prepareText reading notes (ja)', () => {
  const ja = (source: string) => prepareText(source, 'ja').text;

  it('drops kana ruby that follows kanji', () => {
    expect(ja('港町《みなとまち》の人々《ひとびと》は珈琲《コーヒー》を飲《の》んだ。')).toBe(
      '港町の人々は珈琲を飲んだ。',
    );
  });

  it('drops the ruby and the mark that opens its base', () => {
    expect(ja('彼は｜おもて通り《おもてどおり》を歩《ある》いた。')).toBe('彼はおもて通りを歩いた。');
  });

  it('keeps enclosed text that is not ruby', () => {
    const source = '雑誌《青い灯台》と小説《灯台守の記》を読み、あの《ひかり》も見た。';
    expect(ja(source)).toBe(source);
  });

  it('drops an editor note, also one that quotes another note or stands before ruby', () => {
    expect(ja('［＃３字下げ］第一章［＃「第一章」は中見出し］')).toBe('第一章');
    expect(ja('古い※［＃「※［＃「木＋灯」］」、1-2-3］《ランプ》だ。')).toBe('古い※だ。');
    expect(ja('灯台［＃「灯台」に傍点］《とうだい》だ。')).toBe('灯台だ。');
  });

  it('keeps toSource on the right characters after a removal', () => {
    const source = '\uFEFF［＃２字下げ］港《みなと》で｜舟《ふね》を待《ま》つ。\r\n\u3000次の朝《あさ》だ。';
    const prepared = prepareText(source, 'ja');
    expect(prepared.text).toBe('港で舟を待つ。\n\u3000次の朝だ。');
    expect(prepared.toSource).toHaveLength(prepared.text.length + 1);
    for (let i = 0; i < prepared.text.length; i++) {
      expect(source[sourceOffset(prepared, i)]).toBe(prepared.text[i]);
    }
    expect(prepared.toSource[prepared.text.length]).toBe(source.length);
    expect(textOffset(prepared, source.indexOf('舟'))).toBe(prepared.text.indexOf('舟'));
  });

  it.each([
    ['zh', '他读了杂志《あおい》和小说《灯台》。［＃注］｜港《みなと》'],
    ['en', 'He wrote 港《みなと》 and ｜boat《ふね》 [＃］［＃x］ in the log.'],
  ])('leaves %s text as it is', (language, source) => {
    expect(prepareText(source, language).text).toBe(source);
  });
});
