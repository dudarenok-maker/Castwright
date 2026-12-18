import { describe, expect, it } from 'vitest';
import { normalizePdfText } from './pdf.js';
import { parseText } from './text.js';

/* #6046: normalizePdfText rewrites an ascending run of bare-numeral lines to "Chapter N"
   before parseText. It must leave page breaks, running page numbers and prose alone. */

const para = (seed: string, n = 6) =>
  Array.from({ length: n }, (_, i) => `${seed} sentence ${i} carries on with the story at some length here.`).join(' ');

function book(openers: string[]): string {
  return openers.map((o) => `${o}\n\n${para('Body', 12)}\n\n${para('More', 12)}\n\n${para('Last', 12)}`).join('\n\n');
}

describe('normalizePdfText (#6046)', () => {
  it('rewrites an ascending run of bare-numeral openers to "Chapter N"', () => {
    const out = normalizePdfText(book(['1', '2.', '3', '4)']));
    expect(out.split('\n').filter((l) => /^Chapter \d$/.test(l))).toEqual([
      'Chapter 1',
      'Chapter 2',
      'Chapter 3',
      'Chapter 4',
    ]);
    expect(parseText(out, { format: 'plaintext', extractorVersion: 5 }).chapters).toHaveLength(4);
  });

  it('accepts a numeral followed by a short title line', () => {
    const text = [1, 2, 3].map((n) => `${n}\nThe Title ${n}\n\n${para('Body', 12)}\n\n${para('More', 12)}\n\n${para('Last', 12)}`).join('\n\n');
    expect(normalizePdfText(text)).toContain('Chapter 2\nThe Title 2');
  });

  it('leaves a run that does not start at 1 alone (as running page numbers do not)', () => {
    const text = book(['5', '6', '7']);
    expect(normalizePdfText(text)).toBe(text);
  });

  it('rewrites each run of a book whose numbering restarts at 1', () => {
    const out = normalizePdfText(book(['1', '2', '3', '1', '2', '3']));
    expect(out.split('\n').filter((l) => /^Chapter \d$/.test(l))).toHaveLength(6);
  });

  it('leaves an ordinary page break mid-paragraph inside a chapter alone', () => {
    const text = `${para('First', 30)}\n\n17\n\n${para('Second', 30)}\n\n${para('Third', 30)}`;
    expect(normalizePdfText(text)).toBe(text);
  });

  it('leaves a line that merely starts with the word Chapter, and numerals in prose, alone', () => {
    const text = `${para('Intro')}\n\nChapter and verse were quoted at him.\n\nIn 1984 he left.\n\n2\n\n${para('Tail')}`;
    expect(normalizePdfText(text)).toBe(text);
  });

  it('leaves a run of fewer than three numerals alone', () => {
    const text = book(['1', '2']);
    expect(normalizePdfText(text)).toBe(text);
  });

  it('leaves non-consecutive numerals alone', () => {
    const text = book(['1', '3', '5']);
    expect(normalizePdfText(text)).toBe(text);
  });

  it('leaves running page numbers (one short page of text apart) alone', () => {
    const page = (n: number) => `${para(`P${n}`, 5)}\n\n${n}`;
    const text = Array.from({ length: 12 }, (_, i) => page(i + 1)).join('\n\n');
    expect(normalizePdfText(text)).toBe(text);
  });

  it('leaves a text alone that already carries Chapter N headings', () => {
    const text = `Chapter 1\n\n${para('A')}\n\nChapter 2\n\n${para('B')}\n\nChapter 3\n\n${para('C')}\n\n1\n\n${para('D')}\n\n2\n\n${para('E')}\n\n3\n\n${para('F')}`;
    expect(normalizePdfText(text)).toBe(text);
  });

  it('requires a blank line before the numeral', () => {
    const text = Array.from({ length: 4 }, (_, i) => `${para('X', 14)}\n${i + 1}\n${para('Y', 14)}`).join('\n\n');
    expect(normalizePdfText(text)).toBe(text);
  });

  it('leaves a numeral inside a column of one-character lines alone', () => {
    const text = [1, 2, 3].map((n) => `${n}\nx\nx\n\n${para('Body', 40)}`).join('\n\n');
    expect(normalizePdfText(text)).toBe(text);
  });
});
