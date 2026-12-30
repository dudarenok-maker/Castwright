/* The other languages' sampler, on invented text only. */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { hasWrappedLines } from '../../wrapped-lines.js';
import {
  dialogueMark,
  languageTable,
  OTHER_BOOKS,
  otherCandidates,
  otherPassages,
  quotas,
  type OtherBook,
} from './sample-other.js';

const turn = (n: number) => `„Das ist Satz ${n}“, sagte Ada. „Und das auch.“`;
const story = (turns: number) => Array.from({ length: turns }, (_, i) => turn(i)).join('\n\n');

describe('OTHER_BOOKS', () => {
  it('names no forbidden text and at least 10 books a language', () => {
    const ids = Object.values(OTHER_BOOKS).flatMap((books) => books.map((b) => b.id));
    for (const banned of [31284, 52200, 52205, 25286, 24156]) expect(ids).not.toContain(banned);
    for (const books of Object.values(OTHER_BOOKS)) expect(books.length).toBeGreaterThanOrEqual(10);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('quotas', () => {
  const books = (n: number, standard: number, long: number, modern?: true) =>
    Array.from({ length: n }, () => ({ standard, long, modern }));

  it('gives no book more than 6, and a quarter long', () => {
    const { quota, longQuota } = quotas(books(12, 40, 10));
    expect(quota).toEqual(Array(12).fill(5));
    expect(longQuota.reduce((a, b) => a + b)).toBe(15);
  });

  it('takes from modern translations only what the other books cannot give', () => {
    const { quota } = quotas([...books(8, 40, 10), ...books(4, 40, 10, true)]);
    expect(quota).toEqual([...Array(8).fill(6), 3, 3, 3, 3]);
    expect(quotas([...books(10, 40, 10), ...books(2, 40, 10, true)]).quota.slice(10)).toEqual([
      0, 0,
    ]);
  });

  it('keeps a book with few passages to standard ones', () => {
    const { quota, longQuota } = quotas([...books(1, 7, 2), ...books(10, 40, 10)]);
    expect([quota[0], longQuota[0]]).toEqual([6, 0]);
  });

  it('refuses books that cannot give the sample', () => {
    expect(() => quotas(books(9, 40, 10))).toThrow(/54 passages of 60/);
    expect(() => quotas(books(10, 40, 1))).toThrow(/10 long passages of 15/);
  });
});

describe('otherCandidates', () => {
  it('leaves out passages with little speech, wrapped lines or a note', () => {
    expect(otherCandidates(story(300), 'x', 'de').length).toBeGreaterThan(0);
    const narration = Array(300).fill('Der Weg war lang und still und leer.').join('\n\n');
    expect(otherCandidates(narration, 'x', 'de')).toEqual([]);
    const wrapped = Array(400).fill('„Ja“, sagte Ada und ging dann\n\nweiter durch den').join('\n\n');
    expect(hasWrappedLines(wrapped)).toBe(true);
    expect(otherCandidates(wrapped, 'x', 'de')).toEqual([]);
    const noted = `Produced by Nobody\n\n${story(100)}`;
    expect(otherCandidates(noted, 'x', 'de').filter((c) => c.start === 0)).toEqual([]);
  });
});

describe('dialogueMark', () => {
  it('names the mark that opens most often', () => {
    expect(dialogueMark('»Ja«, sagte er. »Nein.« „Doch“', 'de')).toBe('»«');
    expect(dialogueMark('--Sí.\n--No, «eso».', 'es')).toBe('dash');
    expect(dialogueMark('「はい」『いや』「ええ」', 'ja')).toBe('「」');
    expect(dialogueMark('No marks.', 'fr')).toBe('none');
  });
});

describe('otherPassages', () => {
  const dir = mkdtempSync(join(tmpdir(), 'other-sample-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const list: OtherBook[] = Array.from({ length: 10 }, (_, i) => ({
    id: i + 1,
    title: `Buch ${i + 1}`,
    author: 'Niemand',
    year: 1900 + i,
  }));
  mkdirSync(join(dir, 'de'));
  for (const b of list) writeFileSync(join(dir, 'de', `${b.id}.txt`), story(3000), 'utf8');

  it('gives 60 passages, 15 long, repeatably, with their texts and no labels', () => {
    const first = otherPassages(dir, 6180, { de: list });
    expect(first.passages).toHaveLength(60);
    expect(first.passages.filter((p) => p.long)).toHaveLength(15);
    expect(new Set(first.passages.map((p) => p.id)).size).toBe(60);
    expect(first.texts.size).toBe(60);
    expect(first.passages[0]).toMatchObject({ group: 'other', language: 'de', roster: 'de-1' });
    expect(otherPassages(dir, 6180, { de: list }).passages).toEqual(first.passages);
    expect(languageTable(first.passages)).toContain('| de | 10 | 60 | 15 | „“ 60 | 1900 to 1909 |');
  });
});
