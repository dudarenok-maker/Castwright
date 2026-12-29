import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  fetchPdnc,
  importPdncNovel,
  loadPdncNovel,
  PDNC_COMMIT,
  PDNC_NOVELS,
  SpanLabelledChapterSchema,
} from './pdnc.js';

/* An invented novel in PDNC's three-file format. It has CRLF line ends, so an
   offset into the source is not an offset into the prepared text. */
const NOVEL = [
  'CHAPTER I',
  '',
  'The ferry left the quay a little after',
  'seven. "We have no lamp," said Ada, "and',
  'the pilot says it isn\'t far to row."',
  '',
  '"Then we row in the dark," said the old',
  'man. "I have done it before."',
  '',
  '"Have you?" asked a voice from the bow.',
  '',
  '"More often than you think," said Bram.',
].join('\r\n');

/* The span of `fragment` in the source, written there with its line breaks. */
function span(fragment: string): [number, number] {
  const at = NOVEL.indexOf(fragment);
  if (at < 0) throw new Error(`not in the novel: ${fragment}`);
  return [at, at + fragment.length];
}

/* Python's repr of a string, which is what PDNC's CSV cells hold. */
const py = (s: string): string => {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  const body = s.replaceAll('\\', '\\\\').replaceAll('\r', '\\r').replaceAll('\n', '\\n');
  return quote + body.replaceAll(quote, `\\${quote}`) + quote;
};
const csv = (rows: string[][]): string =>
  rows.map((r) => r.map((c) => `"${c.replaceAll('"', '""')}"`).join(',')).join('\n') + '\n';

function quotation(id: string, speaker: string, fragments: string[], texts = fragments): string[] {
  return [
    id,
    texts.join(' '),
    `[${texts.map(py).join(', ')}]`,
    JSON.stringify(fragments.map(span)),
    speaker,
  ];
}

const QUOTATIONS = csv([
  ['quoteID', 'quoteText', 'subQuotationList', 'quoteByteSpans', 'speaker'],
  quotation('Q0', 'Ada', ['"We have no lamp,"', '"and\r\nthe pilot says it isn\'t far to row."']),
  quotation('Q1', 'The Pilot', ['"Then we row in the dark,"', '"I have done it before."']),
  quotation('Q2', 'A Stranger', ['"Have you?"']),
  quotation('Q3', 'Bram', ['"More often than you think,"'], ['"Less often than you think,"']),
]);

const CHARACTERS = csv([
  ['Character ID', 'Main Name', 'Aliases', 'Gender', 'Category'],
  ['0', 'Ada', "{'Ada'}", 'F', 'major'],
  ['1', 'Old Tobias', "{'Old Tobias', 'The Pilot', \"the ferry's man\"}", 'M', 'minor'],
  ['2', 'Bram', 'set()', 'M', 'minor'],
]);

const FILES = { text: NOVEL, quotations: QUOTATIONS, characters: CHARACTERS };

const bySpeaker = (lines: { speakerId: string; text: string }[]) =>
  lines.map((l) => [l.speakerId, l.text]);

describe('importPdncNovel', () => {
  it('gives a quotation split by a tag one line per span', () => {
    const { chapter } = importPdncNovel(FILES);
    expect(bySpeaker(chapter.lines.filter((l) => l.quoteId === 'Q0'))).toEqual([
      ['0', '"We have no lamp,"'],
      ['0', '"and the pilot says it isn\'t far to row."'],
    ]);
  });

  it('resolves an alias to its character', () => {
    const { chapter, characters } = importPdncNovel(FILES);
    expect(chapter.lines.filter((l) => l.quoteId === 'Q1').map((l) => l.speakerId)).toEqual([
      '1',
      '1',
    ]);
    expect(characters[1]).toEqual({
      id: '1',
      name: 'Old Tobias',
      aliases: ['Old Tobias', 'The Pilot', "the ferry's man"],
    });
    expect(characters[2].aliases).toEqual([]);
  });

  it('reports a speaker nobody defines and does not guess one', () => {
    const result = importPdncNovel(FILES);
    expect(result.unresolved).toEqual({ 'A Stranger': 1 });
    expect(result.chapter.lines.some((l) => l.quoteId === 'Q2')).toBe(false);
  });

  it('reports an alias that two characters share', () => {
    const characters = CHARACTERS.replace('set()', "{'The Pilot'}");
    const result = importPdncNovel({ ...FILES, characters });
    expect(result.unresolved).toEqual({ 'The Pilot': 1, 'A Stranger': 1 });
    expect(result.chapter.lines.some((l) => l.quoteId === 'Q1')).toBe(false);
  });

  it('refuses and counts a quotation whose span does not match its text', () => {
    const result = importPdncNovel(FILES);
    expect(result.quotations).toBe(4);
    expect(result.matched).toBe(3);
    expect(result.chapter.lines.some((l) => l.quoteId === 'Q3')).toBe(false);
  });

  it.each([
    ['"?..."', 1],
    ['"!..."', 0],
  ])('compares a span with no letters by its marks: %s', (text, matched) => {
    const source = 'Ada waited. "?..."';
    const quotations = csv([
      ['quoteID', 'subQuotationList', 'quoteByteSpans', 'speaker'],
      ['Q0', `[${py(text)}]`, `[[12, ${source.length}]]`, 'Ada'],
    ]);
    expect(importPdncNovel({ text: source, quotations, characters: CHARACTERS }).matched).toBe(
      matched,
    );
  });

  it('carries labels through unwrapping', () => {
    const { chapter } = importPdncNovel(FILES);
    expect(chapter.chapterText).toContain('seven. "We have no lamp," said Ada, "and the pilot');
    expect(chapter.chapterText).not.toContain('\r');
    expect(bySpeaker(chapter.lines)).toEqual([
      ['0', '"We have no lamp,"'],
      ['0', '"and the pilot says it isn\'t far to row."'],
      ['1', '"Then we row in the dark,"'],
      ['1', '"I have done it before."'],
    ]);
    for (const line of chapter.lines) {
      expect(chapter.chapterText.slice(line.start, line.end)).toBe(line.text);
    }
  });

  it.each([
    ['curly', '“and the pilot says it isn’t far to row.”'],
    ['british', '‘and the pilot says it isn’t far to row.’'],
  ] as const)('carries labels through the %s quote conversion', (style, expected) => {
    const straight = importPdncNovel(FILES).chapter.lines;
    const { chapter } = importPdncNovel(FILES, style);
    expect(chapter.lines[1].text).toBe(expected);
    expect(chapter.lines.map((l) => [l.start, l.end])).toEqual(
      straight.map((l) => [l.start, l.end]),
    );
  });
});

describe('SpanLabelledChapterSchema', () => {
  it('rejects a line whose offsets do not hold its text', () => {
    const line = { quoteId: 'Q0', speakerId: '0', text: 'lamp', start: 2, end: 6 };
    expect(
      SpanLabelledChapterSchema.safeParse({ chapterText: 'a lamp.', lines: [line] }).success,
    ).toBe(true);
    expect(
      SpanLabelledChapterSchema.safeParse({ chapterText: 'no lamp.', lines: [line] }).success,
    ).toBe(false);
  });
});

describe('fetchPdnc', () => {
  const answer = (url: string) => Promise.resolve(new Response(`body of ${url}`));

  it('writes three files for each of the 18 novels from the pinned commit, once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pdnc-'));
    const urls: string[] = [];
    const fetchFn = (url: string) => {
      urls.push(url);
      return answer(url);
    };
    try {
      await fetchPdnc(dir, fetchFn);
      await fetchPdnc(dir, fetchFn);
      expect(PDNC_NOVELS).toHaveLength(18);
      expect(urls).toHaveLength(54);
      expect(urls.every((u) => u.includes(`/${PDNC_COMMIT}/data/`))).toBe(true);
      const saved = readFileSync(join(dir, 'Emma', 'quotation_info.csv'), 'utf8');
      expect(saved).toMatch(/\/data\/Emma\/quotation_info\.csv$/);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('fails on a refused download and leaves no file behind', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pdnc-'));
    try {
      await expect(
        fetchPdnc(dir, () => Promise.resolve(new Response('no', { status: 404 }))),
      ).rejects.toThrow(/404/);
      expect(() => loadPdncNovel(dir, PDNC_NOVELS[0])).toThrow(/ENOENT/);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
