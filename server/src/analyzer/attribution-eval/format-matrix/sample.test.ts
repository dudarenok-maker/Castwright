/* The sample builder, on invented text only. */

import { describe, expect, it } from 'vitest';
import {
  bookBody,
  dialogueTag,
  locateLines,
  pdncRoster,
  personOf,
  pickPassages,
  speakersTag,
  type Candidate,
} from './sample.js';

describe('locateLines', () => {
  it('finds a repeated line at its next place, not its first', () => {
    const text = '“No,” said Ada. “Why?” “No,” said Bram.';
    const spans = locateLines(text, [
      { speakerId: 'ada', text: '“No,”' },
      { speakerId: 'ada', text: '“Why?”' },
      { speakerId: 'bram', text: '“No,”' },
    ]);
    expect(spans.map((s) => s.start)).toEqual([1, 17, 24]);
    expect(spans[2]).toEqual({ speakerId: 'bram', start: 24, end: 26 });
  });

  it('compares on letters and digits, and skips a line with neither', () => {
    const spans = locateLines('‘Well – no.’', [
      { speakerId: 'ada', text: '"Well, no."' },
      { speakerId: 'ada', text: '...' },
    ]);
    expect(spans).toEqual([{ speakerId: 'ada', start: 1, end: 10 }]);
    expect(locateLines('"[sighs] Well."', [{ speakerId: 'ada', text: '"Well."' }])).toEqual([
      { speakerId: 'ada', start: 9, end: 13 },
    ]);
  });

  it('refuses a line the text does not hold', () => {
    expect(() => locateLines('nothing here', [{ speakerId: 'ada', text: 'gone' }])).toThrow(
      /line 1/,
    );
  });
});

describe('bookBody', () => {
  it('takes the paragraphs between the marks and reads the entities', () => {
    const html =
      '<p>front</p><h2>PART 1</h2>\n<p>&quot;Go,&quot; she\nsaid &ndash; caf&eacute;.</p>\n<p>* * *</p><p>End.</p><h3></h3><p>back</p>';
    expect(bookBody(html, { html: true, from: /<h2>/, to: /<h3><\/h3>/ })).toBe(
      'PART 1\n\n"Go," she said – café.\n\nEnd.',
    );
  });

  it('drops rules and bookshop dedications from a text book', () => {
    const text =
      'front\n=====\nPROLOGUE\n=====\n[[This scene is dedicated to a shop.\n\nIt sells maps.]]\n\n#\n\nShe ran.\n\nAcknowledgements:\nback';
    expect(bookBody(text, { from: /^PROLOGUE$/m, to: /^Acknowledgements:/m })).toBe(
      'PROLOGUE\n\nShe ran.',
    );
  });

  it('refuses a book without its marks', () => {
    expect(() => bookBody('abc', { from: /^PROLOGUE$/m, to: /^END/m })).toThrow(/mark/);
  });
});

describe('pdncRoster', () => {
  it('gives slug ids, maps the narrator, and leaves out groups and unknowns', () => {
    const csv =
      'Character ID,Main Name,Aliases,Gender,Category\n' +
      "0,Ada Lind,\"{'Ada Lind', 'Ada'}\",F,major\n" +
      "1,_group,['_group'],X,minor\n" +
      "2,_narr,['_narr'],X,minor\n" +
      "3,_unknowable,['_unknowable'],X,minor\n" +
      "4,Ada Lind,['Ada Lind'],M,minor\n";
    const { roster, ids } = pdncRoster(csv);
    expect(roster.characters).toEqual([
      { id: 'narrator', name: 'Narrator' },
      { id: 'ada-lind', name: 'Ada Lind', gender: 'female', aliases: ['Ada'] },
      { id: 'ada-lind-2', name: 'Ada Lind', gender: 'male' },
    ]);
    expect([...ids]).toEqual([
      ['0', 'ada-lind'],
      ['2', 'narrator'],
      ['4', 'ada-lind-2'],
    ]);
  });
});

describe('tags', () => {
  it('buckets the dialogue share and the speakers at their edges', () => {
    expect([0.19, 0.2, 0.5, 0.51].map(dialogueTag)).toEqual([
      'under 20%',
      'between',
      'between',
      'over 50%',
    ]);
    expect([0, 2, 3, 4, 5].map(speakersTag)).toEqual([
      'up to 2',
      'up to 2',
      '3 to 4',
      '3 to 4',
      '5 or more',
    ]);
  });

  it('tells the person from the narration, not the speech', () => {
    const text = '"I am here." He left him.';
    expect(personOf(text, [{ start: 0, end: 12 }])).toBe('third');
    expect(personOf('I took my coat. "He did."', [{ start: 16, end: 25 }])).toBe('first');
  });
});

describe('pickPassages', () => {
  const book = (bookId: string, quota: number, longQuota: number) => ({
    bookId,
    quota,
    longQuota,
    candidates: Array.from({ length: 20 }, (_, i): Candidate[] => [
      { bookId, unit: 'a', start: i * 10, end: i * 10 + 10, long: false, bucket: `b${i % 3}` },
      ...(i % 2 === 0
        ? [{ bookId, unit: 'a', start: i * 10, end: i * 10 + 20, long: true, bucket: 'b0' }]
        : []),
    ]).flat(),
  });
  const books = [book('one', 6, 2), book('two', 5, 1)];

  it('meets each quota and long quota with no two passages overlapping', () => {
    const picked = pickPassages(books, 1);
    for (const b of books) {
      const mine = picked.filter((p) => p.bookId === b.bookId);
      expect(mine).toHaveLength(b.quota);
      expect(mine.filter((p) => p.long)).toHaveLength(b.longQuota);
      const sorted = [...mine].sort((x, y) => x.start - y.start);
      sorted.slice(1).forEach((p, i) => expect(p.start).toBeGreaterThanOrEqual(sorted[i].end));
    }
  });

  it('repeats with the same seed and changes with another', () => {
    expect(pickPassages(books, 1)).toEqual(pickPassages(books, 1));
    expect(pickPassages(books, 2)).not.toEqual(pickPassages(books, 1));
  });

  it('spreads the picks over the buckets', () => {
    const standard = pickPassages([book('one', 9, 0)], 1);
    const count = (name: string) => standard.filter((p) => p.bucket === name).length;
    expect([count('b0'), count('b1'), count('b2')]).toEqual([3, 3, 3]);
  });

  it('fails when a book cannot fill its quota', () => {
    expect(() => pickPassages([book('one', 40, 0)], 1)).toThrow(/one/);
  });
});
