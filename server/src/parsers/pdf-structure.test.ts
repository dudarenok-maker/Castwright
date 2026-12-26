import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parsePdf } from './pdf.js';
import { MANUSCRIPT_EXTRACTOR_VERSION } from './version.js';
import { parseText, readingNoteCleaner } from './text.js';
import {
  OUTLINE_TRUST_RATIO,
  TYPO_DEFAULTS,
  detectAnywhereHeadings,
  detectTypoHeadings,
  locateOutlineChapters,
  readOutlineWithPages,
  readTypographyLines,
  restoreOutlineTitles,
  rewriteLocatedHeadings,
  selectOutlineChapters,
  stripOutlineNumberPrefix,
  type OutlinePageEntry,
  type TypoLine,
} from './pdf-structure.js';

const here = dirname(fileURLToPath(import.meta.url));
const load = (f: string) => readFileSync(join(here, '__fixtures__', f));

describe('readOutlineWithPages (#6074)', () => {
  it('reads a two-part outline with ascending page indices', async () => {
    const out = await readOutlineWithPages(new Uint8Array(load('structure-outline-parts.pdf')));
    expect(out).not.toBeNull();
    expect(out).toHaveLength(2);
    const flat: number[] = [];
    for (const part of out!) {
      expect(part.children).toHaveLength(3);
      flat.push(part.pageIndex as number);
      for (const c of part.children) flat.push(c.pageIndex as number);
    }
    for (const p of flat) expect(typeof p).toBe('number');
    for (let i = 1; i < flat.length; i++) expect(flat[i]).toBeGreaterThanOrEqual(flat[i - 1]);
  });

  it('returns null when there is no outline', async () => {
    expect(await readOutlineWithPages(new Uint8Array(load('structure-typo-notes.pdf')))).toBeNull();
  });

  it('coexists with parsePdf on the same buffer in one process', async () => {
    const buf = load('structure-outline-parts.pdf');
    const parsed = await parsePdf(buf, { fileName: 'structure-outline-parts.pdf', extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION });
    const outline = await readOutlineWithPages(new Uint8Array(buf));
    expect(parsed.chapters.length).toBeGreaterThan(0);
    expect(outline).not.toBeNull();
    expect(buf.byteLength).toBeGreaterThan(0);
  });
});

const e = (title: string, pageIndex: number | null, children: OutlinePageEntry[] = []): OutlinePageEntry => ({
  title,
  pageIndex,
  children,
});

describe('selectOutlineChapters (#6074)', () => {
  it('drops front matter by title', () => {
    const out = selectOutlineChapters([e('Copyright', 0), e('Dedication', 1), e('The Tide', 2), e('The Reef', 5)]);
    expect(out.map((c) => c.title)).toEqual(['The Tide', 'The Reef']);
  });

  it('descends into Part, Book and Volume labels with two or more children', () => {
    const out = selectOutlineChapters([
      e('Part One', 1, [e('Arrival', 1), e('Departure', 4)]),
      e('BOOK II: The Coast', 8, [e('Landfall', 8), e('Harbour', 11)]),
      e('Volume 3', 14, [e('Ashes', 14), e('Embers', 17)]),
    ]);
    expect(out.map((c) => c.title)).toEqual(['Arrival', 'Departure', 'Landfall', 'Harbour', 'Ashes', 'Embers']);
  });

  it('keeps a part label with fewer than two children as one chapter', () => {
    const out = selectOutlineChapters([e('Part Two', 3, [e('Only', 3)])]);
    expect(out.map((c) => c.title)).toEqual(['Part Two']);
  });

  it('does not descend into a chapter holding numbered sections', () => {
    const out = selectOutlineChapters([e('The Tide', 2, [e('1.1 Low water', 2), e('1.2 High water', 3)])]);
    expect(out.map((c) => c.title)).toEqual(['The Tide']);
  });

  it('does not descend into a non-part entry with children', () => {
    const out = selectOutlineChapters([e('Partial Eclipse', 2, [e('a', 2), e('b', 3)]), e('Bookkeeping', 6, [e('x', 6), e('y', 7)])]);
    expect(out.map((c) => c.title)).toEqual(['Partial Eclipse', 'Bookkeeping']);
  });
});

describe('locateOutlineChapters (#6074)', () => {
  const pages = ['The Tide\nIt came in.', 'The Reef\nIt was sharp.', 'Aftermath\nIt ended.'];
  const text = pages.map((p) => p + '\n\n').join('');
  const pageStarts: number[] = [];
  pages.reduce((acc, p) => (pageStarts.push(acc), acc + p.length + 2), 0);

  it('locates headings on their destination pages', () => {
    const { located, ratio } = locateOutlineChapters([e('The Tide', 0), e('The Reef', 1), e('Aftermath', 2)], text, pageStarts);
    expect(ratio).toBe(1);
    expect(located.map((l) => text.slice(l.lineStart, l.lineEnd))).toEqual(['The Tide', 'The Reef', 'Aftermath']);
    expect(ratio).toBeGreaterThanOrEqual(OUTLINE_TRUST_RATIO);
  });

  it('finds a title on the next page', () => {
    const { located } = locateOutlineChapters([e('The Reef', 0)], text, pageStarts);
    expect(located).toHaveLength(1);
    expect(text.slice(located[0].lineStart, located[0].lineEnd)).toBe('The Reef');
  });

  it('matches a line that starts with a title of 4+ characters', () => {
    const t = 'Intro\nThe Tide Comes In\nbody';
    const { located } = locateOutlineChapters([e('The Tide', 0)], t, [0]);
    expect(located).toHaveLength(1);
  });

  it('locates below the ratio when the outline is out of order', () => {
    const { located, ratio } = locateOutlineChapters([e('Aftermath', 2), e('The Tide', 0), e('The Reef', 1)], text, pageStarts);
    expect(located.map((l) => l.title)).toEqual(['Aftermath']);
    expect(ratio).toBeLessThan(OUTLINE_TRUST_RATIO);
  });

  it('searches a null-page entry from the previous match within three pages', () => {
    const { located, ratio } = locateOutlineChapters([e('The Tide', 0), e('Aftermath', null)], text, pageStarts);
    expect(ratio).toBe(1);
    expect(text.slice(located[1].lineStart, located[1].lineEnd)).toBe('Aftermath');
  });

  describe('null-page entries with a contents page', () => {
    const toc = ['Contents\nThe Road\nThe Letter\nHome\nThe End Of It', 'The Road\nBody one.', 'The Letter\nBody two.', 'Home\nBody three.', 'The End Of It\nBody four.'];
    const tocText = toc.map((p) => p + '\n\n').join('');
    const tocStarts: number[] = [];
    toc.reduce((acc, p) => (tocStarts.push(acc), acc + p.length + 2), 0);
    const titles = ['The Road', 'The Letter', 'Home', 'The End Of It'];

    it('locates nothing for an all-null outline, so it falls back instead of matching the contents page', () => {
      const { located, ratio } = locateOutlineChapters(titles.map((t) => e(t, null)), tocText, tocStarts);
      expect(located).toEqual([]);
      expect(ratio).toBeLessThan(OUTLINE_TRUST_RATIO);
    });

    it('does not let a null first entry start the chain on the contents page', () => {
      const { located } = locateOutlineChapters(
        [e('The Road', null), e('The Letter', 2), e('Home', 3), e('The End Of It', 4)],
        tocText,
        tocStarts,
      );
      expect(located.map((l) => l.title)).toEqual(['The Letter', 'Home', 'The End Of It']);
      expect(located.every((l) => l.lineStart >= tocStarts[2])).toBe(true);
    });
  });

  describe('a contents list that shares a page with the stories (#6074 review)', () => {
    const startsOf = (pages: string[]): number[] => {
      const starts: number[] = [];
      pages.reduce((acc, p) => (starts.push(acc), acc + p.length + 2), 0);
      return starts;
    };
    const bodyAfter = (text: string, l: { lineEnd: number }): string => text.slice(l.lineEnd + 1).trimStart();

    it('skips the contents lines on a destination page and locates each story heading', () => {
      const pages = [
        'Contents\nThe Road\nThe Letter\nHome\nThe End Of It\n\nThe Road\nAnna walked to town in the rain.\nShe met no one.\n\nThe Letter\nDear Anna, it said.\nShe folded it away.',
        'Home\nShe slept.',
        'The End Of It\nIt ended.',
      ];
      const text = pages.map((p) => p + '\n\n').join('');
      const { located, ratio } = locateOutlineChapters(
        [e('The Road', 0), e('The Letter', 0), e('Home', 1), e('The End Of It', 2)],
        text,
        startsOf(pages),
      );
      expect(ratio).toBe(1);
      expect(located.map((l) => l.title)).toEqual(['The Road', 'The Letter', 'Home', 'The End Of It']);
      expect(bodyAfter(text, located[0])).toMatch(/^Anna walked to town/);
      expect(bodyAfter(text, located[1])).toMatch(/^Dear Anna/);
      expect(bodyAfter(text, located[2])).toMatch(/^She slept/);
    });

    it('does not let null entries after a map page match the contents lines', () => {
      const pages = [
        'Map of the Realm\nContents\nThe Road\nThe Letter\nHome',
        'The Road\nAnna walked.',
        'The Letter\nDear Anna.',
        'Home\nShe slept.',
      ];
      const text = pages.map((p) => p + '\n\n').join('');
      const { located, ratio } = locateOutlineChapters(
        [e('Map of the Realm', 0), e('The Road', null), e('The Letter', null), e('Home', null)],
        text,
        startsOf(pages),
      );
      expect(ratio).toBe(1);
      expect(bodyAfter(text, located[1])).toMatch(/^Anna walked/);
      expect(bodyAfter(text, located[2])).toMatch(/^Dear Anna/);
      expect(bodyAfter(text, located[3])).toMatch(/^She slept/);
    });

    it('skips contents rows that carry a byline between them (#6074 pass 3)', () => {
      const pages = [
        'Contents\nThe Road\nby Jane Doe\nThe Letter\nby John Roe\nHome\nby Ann Poe\n\nThe Road\nby Jane Doe\nAnna walked to town in the rain.\n\nThe Letter\nby John Roe\nDear Anna, it said.',
        'Home\nby Ann Poe\nShe slept.',
      ];
      const text = pages.map((p) => p + '\n\n').join('');
      const { located, ratio } = locateOutlineChapters([e('The Road', 0), e('The Letter', 0), e('Home', 1)], text, startsOf(pages));
      expect(ratio).toBe(1);
      expect(bodyAfter(text, located[0])).toMatch(/^by Jane Doe\nAnna walked/);
      expect(bodyAfter(text, located[1])).toMatch(/^by John Roe\nDear Anna/);
    });

    it('skips contents rows that carry a page number line between them (#6074 pass 3)', () => {
      const pages = [
        'Contents\nThe Road\n1\nThe Letter\n1\nHome\n2\n\nThe Road\nAnna walked to town in the rain.\n\nThe Letter\nDear Anna, it said.',
        'Home\nShe slept.',
      ];
      const text = pages.map((p) => p + '\n\n').join('');
      const { located, ratio } = locateOutlineChapters([e('The Road', 0), e('The Letter', 0), e('Home', 1)], text, startsOf(pages));
      expect(ratio).toBe(1);
      expect(bodyAfter(text, located[0])).toMatch(/^Anna walked/);
      expect(bodyAfter(text, located[1])).toMatch(/^Dear Anna/);
    });

    it('locates a non-keyword part title set directly above a chapter heading (#6074 pass 3)', () => {
      const names = ['The Road', 'The Gate', 'The Hill', 'The Well', 'Winter', 'The Letter', 'The Barn', 'The Lake', 'The Mill', 'The End Of It'];
      const pages = names.map((n) => `${n}\nStory of ${n.toLowerCase()} goes on at some length here.`);
      pages[4] = 'Winter\nThe Letter\nDear Anna, it said, and she folded it away.';
      pages.splice(5, 1);
      const text = pages.map((p) => p + '\n\n').join('');
      const entries = ['The Road', 'The Gate', 'The Hill', 'The Well', 'Winter', 'The Letter', 'The Barn', 'The Lake', 'The Mill', 'The End Of It'].map((n, i) =>
        e(n, i < 5 ? i : i - 1),
      );
      const { located, ratio } = locateOutlineChapters(entries, text, startsOf(pages));
      expect(ratio).toBe(1);
      expect(located.map((l) => l.title)).toContain('Winter');
      expect(located.map((l) => l.title)).toContain('The Letter');
    });

    it('locates nothing when the titles occur only in the contents list', () => {
      const pages = ['Contents\nThe Road\nThe Letter\nHome\n\nOnce upon a time.'];
      const text = pages[0] + '\n\n';
      const { located, ratio } = locateOutlineChapters([e('The Road', 0), e('The Letter', 0), e('Home', 0)], text, [0]);
      expect(located).toEqual([]);
      expect(ratio).toBeLessThan(OUTLINE_TRUST_RATIO);
    });
  });
});

describe('locate then rewrite keeps body text (#6074 review)', () => {
  const pageStartsOf = (pages: string[]): number[] => {
    const starts: number[] = [];
    pages.reduce((acc, p) => (starts.push(acc), acc + p.length + 2), 0);
    return starts;
  };

  it('prefers the exact heading over an earlier body line that starts with the title', () => {
    const pages = [
      'The Road\nShe walked.',
      'the letter was still on the table when she came back, unread.\nShe left.\n\nThe Letter\nDear Anna.',
      'Home\nShe slept.',
    ];
    const text = pages.map((p) => p + '\n\n').join('');
    const { located, ratio } = locateOutlineChapters([e('The Road', 0), e('The Letter', 1), e('Home', 2)], text, pageStartsOf(pages));
    expect(ratio).toBe(1);
    expect(text.slice(located[1].lineStart, located[1].lineEnd)).toBe('The Letter');
    const out = rewriteLocatedHeadings(text, located);
    expect(out).toContain('the letter was still on the table when she came back, unread.');
    expect(out).toContain('Chapter 2: The Letter');
  });

  it('keeps the body line when only a prefix match exists', () => {
    const pages = ['Rain came early that year, and the river rose.\nIt flooded.'];
    const text = pages[0] + '\n\n';
    const { located } = locateOutlineChapters([e('Rain', 0)], text, pageStartsOf(pages));
    expect(located).toHaveLength(1);
    const out = rewriteLocatedHeadings(text, located);
    expect(out).toContain('Chapter 1: Rain');
    expect(out).toContain('Rain came early that year, and the river rose.');
  });
});

describe('rewriteLocatedHeadings (#6074)', () => {
  it('rewrites located lines and leaves the rest byte-identical', () => {
    const text = 'Front\nThe Tide\nIt came in.\n\nThe Reef\nSharp.';
    const { located } = locateOutlineChapters([e('The Tide', 0), e('The Reef', 0)], text, [0]);
    const out = rewriteLocatedHeadings(text, located);
    expect(out).toBe('Front\n\nChapter 1: The Tide\n\nIt came in.\n\n\nChapter 2: The Reef\n\nSharp.');
    expect(rewriteLocatedHeadings(text, [])).toBe(text);
  });

  it('leaves a located line that is already a chapter label as it is', () => {
    const pages = ['Copyright 2020. All rights reserved.', 'CHAPTER I\nIt began.', 'CHAPTER II\nIt went on.'];
    const text = pages.map((p) => p + '\n\n').join('');
    const starts = pages.reduce<number[]>((acc, _p, i) => (acc.push(i === 0 ? 0 : acc[i - 1] + pages[i - 1].length + 2), acc), []);
    const { located } = locateOutlineChapters([e('CHAPTER I', 1), e('CHAPTER II', 2)], text, starts);
    expect(located).toHaveLength(2);
    const out = rewriteLocatedHeadings(text, located);
    expect(out).toBe(text);
    expect(out).not.toContain('Chapter 1: CHAPTER I');
  });
});

describe('an outline title too long to be a heading (#6074 pass 3)', () => {
  it('is not located, so no narrated Chapter N line lands in the previous chapter', () => {
    const long = 'On the Necessity of Walking to Town in the Rain When Nobody Else Will and What Came of It for Anna and Her Sister';
    expect(long.length).toBeGreaterThan(105);
    const pages = ['The Road\nAnna walked.', `${long}\nShe went anyway.`, 'Home\nShe slept.'];
    const text = pages.map((p) => p + '\n\n').join('');
    const starts = pages.reduce<number[]>((acc, _p, i) => (acc.push(i === 0 ? 0 : acc[i - 1] + pages[i - 1].length + 2), acc), []);
    const { located, ratio } = locateOutlineChapters([e('The Road', 0), e(long, 1), e('Home', 2)], text, starts);
    expect(located.map((l) => l.title)).toEqual(['The Road', 'Home']);
    expect(ratio).toBeLessThan(OUTLINE_TRUST_RATIO);
    const parsed = parseText(rewriteLocatedHeadings(text, located), { format: 'plaintext', extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION });
    expect(parsed.chapters.map((c) => c.body).join('\n')).not.toMatch(/Chapter 2:/);
  });
});

describe('restoreOutlineTitles (#6074 review)', () => {
  const run = (pages: string[], entries: OutlinePageEntry[]) => {
    const text = pages.map((p) => p + '\n\n').join('');
    const starts = pages.reduce<number[]>((acc, _p, i) => (acc.push(i === 0 ? 0 : acc[i - 1] + pages[i - 1].length + 2), acc), []);
    const { located, ratio } = locateOutlineChapters(entries, text, starts);
    expect(ratio).toBe(1);
    const rewritten = rewriteLocatedHeadings(text, located);
    const parsed = parseText(rewritten, { format: 'plaintext', extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION });
    return restoreOutlineTitles(parsed.chapters, text, located).map((c) => c.title);
  };

  it('finds a Japanese title again after the text has lost its readings (#6245)', () => {
    const pages = ['港町《みなとまち》\nこれはながいぶんです。', '灯台《とうだい》の夜\nそれはながいよるでした。'];
    const text = pages.map((p) => p + '\n\n').join('');
    const { located } = locateOutlineChapters([e('港町《みなとまち》', 0), e('灯台《とうだい》の夜', 1)], text, [0, pages[0].length + 2]);
    const parsed = parseText(rewriteLocatedHeadings(text, located), { format: 'plaintext', extractorVersion: 9 });
    const clean = readingNoteCleaner(text, 9);
    expect(restoreOutlineTitles(parsed.chapters, text, located, clean).map((c) => c.title)).toEqual(['港町', '灯台の夜']);
  });

  it('finds a kept heading line again after it has lost its reading (#6245)', () => {
    const pages = ['第1章\u3000港町《みなとまち》\nこれはながいぶんです。'];
    const text = pages[0] + '\n\n';
    const entry = '第1章 港町《みなとまち》';
    const { located } = locateOutlineChapters([e(entry, 0)], text, [0]);
    const parsed = parseText(rewriteLocatedHeadings(text, located), { format: 'plaintext', extractorVersion: 9 });
    const out = restoreOutlineTitles(parsed.chapters, text, located, readingNoteCleaner(text, 9));
    // The outline's spacing: the chapter was matched to its entry.
    expect(out.map((c) => c.title)).toEqual(['第1章 港町']);
  });

  it('cleans each located line once, however many chapters match none (#6245)', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `Chapter ${i + 1}`);
    let at = 0;
    const located = lines.map((title) => {
      const lineStart = at;
      at += title.length + 1;
      return { title, lineStart, lineEnd: lineStart + title.length };
    }) as Parameters<typeof restoreOutlineTitles>[2];
    let calls = 0;
    const clean = (s: string): string => (calls++, s);
    restoreOutlineTitles(lines.map(() => ({ title: 'none' })), lines.join('\n'), located, clean);
    expect(calls).toBeLessThanOrEqual(2 * lines.length);
  });

  it('keeps every title on its own chapter when a title-only page is dropped and front matter is added', () => {
    const titles = run(
      ['My Book\nCopyright 2020. All rights reserved.', 'The Road\nShe walked a long way home.', 'The Letter\nDear Anna, it came.', 'Home\nShe slept at last.', 'The End'],
      [e('The Road', 1), e('The Letter', 2), e('Home', 3), e('The End', 4)],
    );
    expect(titles).toHaveLength(4);
    expect(titles.slice(1)).toEqual(['The Road', 'The Letter', 'Home']);
    expect(titles[0]).not.toBe('The Road');
  });

  it('locates both headings around a title-only part-divider page (a page break is a real boundary)', () => {
    const titles = run(
      ['My Book\nCopyright 2020. All rights reserved.', 'The Road\nShe walked a long way home.', 'Part Two', 'The Letter\nDear Anna, it came.', 'Home\nShe slept at last.'],
      [e('The Road', 1), e('Part Two', 2), e('The Letter', 3), e('Home', 4)],
    );
    expect(titles.slice(-3)).toEqual(['The Road', 'The Letter', 'Home']);
    expect(titles[0]).not.toBe('The Road');
  });

  it('restores outline titles that end in punctuation (#6074 pass 3)', () => {
    expect(
      run(
        ['Chapter One\nWho Killed Anna?\nShe asked.', 'Chapter Two\nRun!\nShe ran.', 'Chapter Three\nThe End (Almost)\nShe stopped.'],
        [e('Who Killed Anna?', 0), e('Run!', 1), e('The End (Almost)', 2)],
      ),
    ).toEqual(['Who Killed Anna?', 'Run!', 'The End (Almost)']);
  });

  it('restores punctuated titles of headings with no Chapter N line above them (#6074 pass 3)', () => {
    expect(
      run(
        ['Who Killed Anna?\nShe asked.', 'Mr. Smith Goes to Town...\nHe went.', 'Home\nShe slept.'],
        [e('Who Killed Anna?', 0), e('Mr. Smith Goes to Town...', 1), e('Home', 2)],
      ),
    ).toEqual(['Who Killed Anna?', 'Mr. Smith Goes to Town...', 'Home']);
  });

  it('titles a bare-numeral outline with the numerals (#6074 pass 3)', () => {
    const titles = run(
      ['My Book\nCopyright 2020. All rights reserved.', '1\nShe walked a long way home.', '2\nDear Anna, it came.', '3\nShe slept at last.'],
      [e('1', 1), e('2', 2), e('3', 3)],
    );
    expect(titles.slice(-3)).toEqual(['1', '2', '3']);
  });

  it('titles a roman-numeral outline with the numerals (#6074 pass 3)', () => {
    const titles = run(
      ['My Book\nCopyright 2020. All rights reserved.', 'I\nShe walked a long way home.', 'II\nDear Anna, it came.', 'III\nShe slept at last.'],
      [e('I', 1), e('II', 2), e('III', 3)],
    );
    expect(titles.slice(-3)).toEqual(['I', 'II', 'III']);
  });

  it('still restores titles one-to-one, and leaves a kept chapter label alone', () => {
    expect(
      run(['The Road\nShe walked.', 'The Letter\nDear Anna.', 'Home\nShe slept.'], [e('The Road', 0), e('The Letter', 1), e('Home', 2)]),
    ).toEqual(['The Road', 'The Letter', 'Home']);
    expect(
      run(['CHAPTER I\nIt began.', 'The Letter\nDear Anna.'], [e('CHAPTER I', 0), e('The Letter', 1)]),
    ).toEqual(['CHAPTER I', 'The Letter']);
  });
});

const BODY = 11;
const HEAD = 16.5;
let yCursor = 700;
const ln = (text: string, o: { size?: number; bold?: boolean; y?: number } = {}): TypoLine => ({
  text,
  size: o.size ?? BODY,
  bold: o.bold ?? false,
  y: o.y ?? (yCursor -= 15),
});
const prose = (n: number, tag = 'tide'): TypoLine[] =>
  Array.from({ length: n }, (_, i) => ln(`The harbour clerk counted ${tag} lamps along the quay, line ${i + 1}.`));
const big = (t: string): TypoLine => ln(t, { size: HEAD, bold: true });
const boldLine = (t: string): TypoLine => ln(t, { bold: true });
const titles = (pages: TypoLine[][]): string[] => detectTypoHeadings(pages).map((h) => h.text);

describe('readTypographyLines (#6074)', () => {
  it('reads larger bold chapter headings and body-size notes (typo-notes fixture)', async () => {
    const pages = await readTypographyLines(new Uint8Array(load('structure-typo-notes.pdf')));
    const lines = pages.flat();
    const heads = lines.filter((l) => l.size > 14);
    expect(heads.map((l) => l.text)).toEqual([
      'The Lantern Road',
      'A Letter From the Coast',
      'Salt and Copper',
      'The Night Ferry',
      'Notes',
    ]);
    for (const h of heads) {
      expect(h.bold).toBe(true);
      expect(h.size).toBeCloseTo(16.5, 1);
    }
    const body = lines.filter((l) => l.size <= 14);
    expect(body.length).toBeGreaterThan(50);
    for (const l of body) {
      expect(l.bold).toBe(false);
      expect(l.size).toBeCloseTo(11, 1);
    }
  });

  it('reads section-number lines at body size and not bold (typo-sections fixture)', async () => {
    const pages = await readTypographyLines(new Uint8Array(load('structure-typo-sections.pdf')));
    const lines = pages.flat();
    const numerals = lines.filter((l) => /^\d+$/.test(l.text));
    expect(numerals.length).toBeGreaterThanOrEqual(2);
    for (const l of numerals) {
      expect(l.bold).toBe(false);
      expect(l.size).toBeCloseTo(11, 1);
    }
    expect(lines.filter((l) => l.size > 14)).toHaveLength(4);
  });
});

/* #6088: the chapter-level rule needs real chapter lengths. A "page" below holds about 3,600
   characters (60 prose lines), a heading's gap to the next one is at least levelMinGap (3,000),
   and a book needs at least twice as many pages as chapters. */
const longProse = (tag = 'tide'): TypoLine[] => prose(60, tag);
const filler = (tag: string): TypoLine[] => longProse(`fill-${tag}`);
/* One chapter per two pages: [heading + prose], [prose]. */
const chapterBook = (heads: TypoLine[], bodyTag = 'ch'): TypoLine[][] =>
  heads.flatMap((h, i) => [[h, ...longProse(`${bodyTag}${i}`)], filler(`${bodyTag}${i}`)]);

describe('detectTypoHeadings (#6074, rewritten for #6088)', () => {
  it('finds size-ratio headings', () => {
    const pages = [[big('The Tide'), ...longProse('a')], filler('a'), [big('The Reef'), ...longProse('b')], filler('b')];
    expect(titles(pages)).toEqual(['The Tide', 'The Reef']);
  });

  it('finds a bold-only heading at body size on its own line', () => {
    const pages = [[boldLine('The Tide'), ...longProse('a')], filler('a'), [boldLine('The Reef'), ...longProse('b')], filler('b')];
    expect(titles(pages)).toEqual(['The Tide', 'The Reef']);
  });

  it('does not read a bold inline sentence as a heading', () => {
    const pages = [
      [big('The Tide'), ...prose(3), boldLine('She said it twice and meant it.'), ...longProse('a')],
      [boldLine('Three bold lines in a row'), boldLine('are one bold paragraph.'), ...longProse('b')],
      [big('The Reef'), ...longProse('c')],
      filler('c'),
    ];
    expect(titles(pages)).toEqual(['The Tide', 'The Reef']);
  });

  it('excludes a running head repeated on every page', () => {
    const page = (n: number, head?: string): TypoLine[] => [
      big('THE LANTERN ROAD'),
      ...(head ? [big(head)] : []),
      ...longProse(`p${n}`),
    ];
    const pages = [page(1, 'The Tide'), page(2), page(3, 'The Reef'), page(4), page(5), page(6)];
    for (const p of pages) p[0].y = 760;
    expect(titles(pages)).toEqual(['The Tide', 'The Reef']);
  });

  it('excludes a page-number footer', () => {
    const pages = [1, 2, 3, 4, 5, 6].map((n) => [
      ln(`${n}`, { bold: true, size: HEAD, y: 30 }),
      ...(n === 1 ? [big('The Tide')] : n === 4 ? [big('The Reef')] : []),
      ...longProse(`p${n}`),
    ]);
    expect(titles(pages)).toEqual(['The Tide', 'The Reef']);
  });

  it('returns [] for a single heading', () => {
    expect(titles([[big('The Tide'), ...prose(8)], prose(5)])).toEqual([]);
  });

  it('exposes calibration defaults', () => {
    expect(TYPO_DEFAULTS.sizeRatio).toBe(1.2);
    expect(TYPO_DEFAULTS.runningPages).toBe(0.3);
    expect(TYPO_DEFAULTS.pageTopLines).toBe(3);
    expect(TYPO_DEFAULTS.levelMinGap).toBe(3000);
    expect(TYPO_DEFAULTS.bandChapters).toBe(2);
  });

  /* The two fixtures are 3 pages of ~1,600-character chapters, which the chapter-level gate
     declines (see the next test). Each fixture's real lines are re-paged here, one chapter per
     page with filler after it, so the true headings are still what is read from real fonts. */
  const repaged = (lines: TypoLine[]): TypoLine[][] => {
    const pages: TypoLine[][] = [];
    for (const l of lines) {
      if (l.size > 14) pages.push([l]);
      else if (pages.length) pages[pages.length - 1].push(l);
    }
    return pages.flatMap((p, i) => [[...p, ...longProse(`fx${i}`)], filler(`fx${i}`)]);
  };

  it('finds exactly the 5 and the 4 true headings on the typo fixtures, once paged to chapter length', async () => {
    const notes = await readTypographyLines(new Uint8Array(load('structure-typo-notes.pdf')));
    expect(titles(repaged(notes.flat()))).toEqual(['The Lantern Road', 'A Letter From the Coast', 'Salt and Copper', 'The Night Ferry', 'Notes']);
    const sections = await readTypographyLines(new Uint8Array(load('structure-typo-sections.pdf')));
    expect(titles(repaged(sections.flat()))).toEqual(['The Lantern Road', 'A Letter From the Coast', 'Salt and Copper', 'The Night Ferry']);
  });

  it('declines the short typo fixtures as they are (chapters under levelMinGap)', async () => {
    const notes = await readTypographyLines(new Uint8Array(load('structure-typo-notes.pdf')));
    expect(titles(notes)).toEqual([]);
    const sections = await readTypographyLines(new Uint8Array(load('structure-typo-sections.pdf')));
    expect(titles(sections)).toEqual([]);
  });
});

describe('detectTypoHeadings: a one-letter line is never a heading (#6088 review)', () => {
  /* A floated drop cap is painted before the heading, so each chapter page opens `T`, `The Lantern
     Road`: a one-character line far larger than the heading, ahead of it on the page. */
  const dropCapBook = (letters: string[], heads: string[]): TypoLine[][] =>
    heads.flatMap((h, i) => [
      [ln(letters[i], { size: 44 }), big(h), ...longProse(`dc${i}`)],
      filler(`dc${i}`),
    ]);
  const HEADS = ['The Lantern Road', 'A Letter From the Coast', 'Salt and Copper', 'The Night Ferry'];

  it('picks the headings, not the drop caps', () => {
    expect(titles(dropCapBook(['T', 'A', 'S', 'T'], HEADS))).toEqual(HEADS);
  });

  it('picks the headings when the drop caps read as roman numerals', () => {
    expect(titles(dropCapBook(['I', 'M', 'I', 'L'], HEADS))).toEqual(HEADS);
  });
});

describe('detectTypoHeadings: chapter level (#6088)', () => {
  it('keeps only page-top candidates', () => {
    const pages = Array.from({ length: 12 }, (_, i) =>
      i % 2 === 0
        ? [...prose(10, `r${i}`), boldLine(`Run-in head ${i}`), ...prose(50, `r${i}b`)]
        : longProse(`r${i}`),
    );
    expect(titles(pages)).toEqual([]);
  });

  it('chooses one style as the chapter level', () => {
    const pages: TypoLine[][] = [];
    for (let c = 0; c < 12; c++) {
      pages.push([ln(`Chapter ${c + 1} Harbor`, { size: 18, bold: true }), ...prose(133, `c${c}`)]);
      for (let k = 0; k < 3; k++) pages.push([ln(`Section ${c}.${k} Quay`, { size: 14, bold: true }), ...prose(25, `c${c}s${k}`)]);
    }
    const out = titles(pages);
    expect(out).toHaveLength(12);
    expect(out.every((t) => /^Chapter \d+ Harbor$/.test(t))).toBe(true);
  });

  it('skips a style whose gaps are short after the page-top filter', () => {
    const pages = Array.from({ length: 16 }, (_, i) => [
      ln(`Plate ${['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta', 'Eta', 'Theta', 'Iota', 'Kappa', 'Lambda', 'Mu', 'Nu', 'Xi', 'Omicron', 'Pi'][i]}`, { size: 20, bold: true }),
      ...(i % 4 === 0 ? [ln(`Chapter ${['One', 'Two', 'Three', 'Four'][i / 4]} Quay`, { size: 18, bold: true })] : []),
      ...prose(33, `s${i}`),
    ]);
    expect(titles(pages)).toEqual(['Chapter One Quay', 'Chapter Two Quay', 'Chapter Three Quay', 'Chapter Four Quay']);
  });

  it('declines when more than half the pages open a chapter (gate)', () => {
    const pages = [0, 1, 2, 3].map((i) => [big(`Chapter ${i} Reef`), ...longProse(`g${i}`)]);
    expect(titles(pages)).toEqual([]);
    expect(titles([...pages, ...pages.map((_, i) => filler(`g${i}`))])).toHaveLength(4);
  });

  it('one page declines', () => {
    expect(titles([[big('The Tide'), big('The Reef'), ...longProse('one')]])).toEqual([]);
  });

  it('contents list with blurbs takes the real chapter 1', () => {
    /* One contents page of entries with blurbs, then the real chapters. Only the first entry is
       page-top, so a chain that looked only at the style's own lines would start there. */
    const entries = [
      Array.from({ length: 12 }, (_, k) => [
        boldLine(`${k + 1}. Chapter title ${k + 1}`),
        ln('A short blurb describing what happens in this chapter of the book,'),
        ln('and who is in it, set in plain body type under the entry.'),
      ]).flat(),
    ];
    const names = ['Salt Road', 'Stone Harbor', 'Low Tide', 'Red Sail', 'Cold Quay', 'Long Net', 'Dry Dock', 'Last Light'];
    const real = chapterBook(names.map((n, i) => boldLine(`${i + 1}. ${n}`)));
    const out = titles([...entries, ...real]);
    expect(out).toHaveLength(8);
    expect(out[0]).toBe('1. Salt Road');
  });

  it('known limit (#6088): a title in the chapter style becomes chapter 1', () => {
    const pages = [[big('The Coalfall Tales'), ...longProse('t')], filler('t'), ...chapterBook([big('The Tide'), big('The Reef'), big('The Quay')])];
    expect(titles(pages)).toEqual(['The Coalfall Tales', 'The Tide', 'The Reef', 'The Quay']);
  });

  it('known limit (#6088): Part headings over chapters are chosen', () => {
    const part = (n: string): TypoLine => ln(`Part ${n}`, { size: 22, bold: true });
    const pages = [
      [part('One'), ...longProse('p1')],
      ...chapterBook([big('The Tide'), big('The Reef'), big('The Quay')], 'a'),
      [part('Two'), ...longProse('p2')],
      ...chapterBook([big('The Weir'), big('The Lock'), big('The Mill')], 'b'),
    ];
    expect(titles(pages)).toEqual(['Part One', 'Part Two']);
  });

  it('a qualifying style whose selection is empty declines without falling through', () => {
    const odd = (n: number, t: string): TypoLine => ln(`${n}. ${t}`, { size: 22, bold: true });
    const pages = chapterBook([odd(5, 'Alpha'), odd(7, 'Beta'), big('The Tide'), big('The Reef'), big('The Quay')]);
    expect(titles(pages)).toEqual([]);
  });
});

describe('detectTypoHeadings: titled numbered headings (#6074, scope from #6063)', () => {
  const NAMES = ['Salt Road', 'Stone Harbor', 'Low Tide', 'Red Sail', 'Cold Quay', 'Long Net', 'Dry Dock', 'Last Light'];
  const numberedChapters = (n: number, listAt?: { chapter: number; items: number }): TypoLine[][] =>
    Array.from({ length: n }, (_, i) => [
      [
        boldLine(`${i + 1}. ${NAMES[i]}`),
        ...longProse(`n${i}`),
        ...(listAt && listAt.chapter === i + 1
          ? Array.from({ length: listAt.items }, (_, k) => ln(`${k + 1}. Buy item ${k + 1}`))
          : []),
      ],
      filler(`n${i}`),
    ]).flat();

  it('reads `N. Title` bold lines as chapters', () => {
    expect(titles(numberedChapters(8))).toEqual([
      '1. Salt Road', '2. Stone Harbor', '3. Low Tide', '4. Red Sail', '5. Cold Quay', '6. Long Net', '7. Dry Dock', '8. Last Light',
    ]);
  });

  it('keeps 6 word-titled chapters, not their restarting numbered sections (6, not 25)', () => {
    const pages = Array.from({ length: 6 }, (_, c) => [
      [big(`Chapter ${['One', 'Two', 'Three', 'Four', 'Five', 'Six'][c]}: Harbor ${c}`), boldLine('1. Section 1'), ...prose(25, `c${c}s1`), boldLine('2. Section 2'), ...prose(25, `c${c}s2`)],
      [boldLine('3. Section 3'), ...prose(25, `c${c}s3`), boldLine('4. Section 4'), ...prose(25, `c${c}s4`)],
    ]).flat();
    expect(detectTypoHeadings(pages)).toHaveLength(6);
  });

  it('stops at the Notes heading: 8 chapters, not 28', () => {
    const pages = numberedChapters(8);
    pages.push([
      big('Notes'),
      ...Array.from({ length: 20 }, (_, k) => [boldLine(`${k + 1}. See the discussion of the harbor records`), ln('in the second volume of the register.')]).flat(),
    ]);
    const out = titles(pages);
    expect(out).toHaveLength(8);
    expect(out[7]).toBe('8. Last Light');
  });

  for (const items of [2, 3, 5]) {
    it(`a ${items}-item numbered list inside one chapter leaves 8 chapters and keeps its text out of the headings`, () => {
      const out = titles(numberedChapters(8, { chapter: 3, items }));
      expect(out).toHaveLength(8);
      expect(out.some((t) => /Buy item/.test(t))).toBe(false);
    });
  }

  it('does not read ten ~1,500-character numbered points in body type as chapters', () => {
    const page = Array.from({ length: 10 }, (_, k) => [ln(`${k + 1}. Point ${k + 1}`), ...prose(20, `pt${k}`)]).flat();
    expect(titles([page])).toEqual([]);
  });

  it('does not read a contents list whose entries carry a two-line blurb as chapters', () => {
    const contents = Array.from({ length: 8 }, (_, k) => [
      boldLine(`${k + 1}. Chapter title ${k + 1}`),
      ln('A short blurb describing what happens in this chapter of the book,'),
      ln('and who is in it, set in plain body type under the entry.'),
    ]).flat();
    const pages = [contents, ...numberedChapters(8)];
    const out = titles(pages);
    expect(out).toHaveLength(8);
    expect(out[0]).toBe('1. Salt Road');
  });
});

describe('numbered and wrapped bookmarks (#6118)', () => {
  const join = { joinWrapped: true };
  const startsOf = (pages: string[]): number[] => {
    const starts: number[] = [];
    pages.reduce((acc, p) => (starts.push(acc), acc + p.length + 2), 0);
    return starts;
  };
  const locate = (text: string, titles: string[]) =>
    locateOutlineChapters(titles.map((t) => e(t, 0)), text, [0], join);
  const lineOf = (text: string, l: { lineStart: number; lineEnd: number }): string => text.slice(l.lineStart, l.lineEnd);

  it('strips one leading number and leaves the heading’s own', () => {
    const out = stripOutlineNumberPrefix([
      e('2. 1. The Lantern Road', 0),
      e('1. Introduction', 1),
      e('The Night Ferry', 2),
      e('1984', 3, [e('3) The Gate', 3, [e('4. 2. The Well', 3)])]),
    ]);
    expect(out.map((x) => x.title)).toEqual(['1. The Lantern Road', 'Introduction', 'The Night Ferry', '1984']);
    expect(out[3].children[0].title).toBe('The Gate');
    expect(out[3].children[0].children[0].title).toBe('2. The Well');
  });

  it('joins a heading wrapped onto two lines', () => {
    const text = 'The Long Quiet\nReckoning\nBody text here.';
    const { located, ratio } = locate(text, ['The Long Quiet Reckoning']);
    expect(ratio).toBe(1);
    expect(located[0].wrapped).toBe(true);
    expect(located[0].lineStart).toBe(0);
    expect(located[0].lineEnd).toBe(text.indexOf('\nBody'));
    expect(rewriteLocatedHeadings(text, located)).toBe('\nChapter 1: The Long Quiet Reckoning\n\nBody text here.');
  });

  it('does not join by default', () => {
    const text = 'The Long Quiet\nReckoning\nBody text here.';
    expect(locateOutlineChapters([e('The Long Quiet Reckoning', 0)], text, [0]).located).toEqual([]);
  });

  it('an exact line still wins over a wrapped match', () => {
    const text = 'The Long Quiet\nReckoning\nBody text.\nThe Long Quiet Reckoning\nMore body.';
    const { located } = locate(text, ['The Long Quiet Reckoning']);
    expect(located[0].wrapped).toBeUndefined();
    expect(lineOf(text, located[0])).toBe('The Long Quiet Reckoning');
  });

  it('a wrapped match wins over a prefix match', () => {
    const text = 'The Long Quiet Reckoning began at dawn.\nThe Long Quiet\nReckoning\nBody text.';
    const { located } = locate(text, ['The Long Quiet Reckoning']);
    expect(located[0].prefix).toBeUndefined();
    expect(located[0].wrapped).toBe(true);
    expect(lineOf(text, located[0])).toBe('The Long Quiet\nReckoning');
  });

  it('does not join across a blank line', () => {
    expect(locate('The Long Quiet\n\nReckoning\nBody text.', ['The Long Quiet Reckoning']).located).toEqual([]);
  });

  it('joins a heading wrapped onto three lines', () => {
    const text = 'The Long\nQuiet\nReckoning\nBody text.';
    const { located } = locate(text, ['The Long Quiet Reckoning']);
    expect(located[0].wrapped).toBe(true);
    expect(lineOf(text, located[0])).toBe('The Long\nQuiet\nReckoning');
  });

  it('does not join four', () => {
    expect(locate('The\nLong\nQuiet\nReckoning\nBody text.', ['The Long Quiet Reckoning']).located).toEqual([]);
  });

  it('does not take a contents row that wraps', () => {
    const text =
      'Contents\nThe Long Quiet\nReckoning\nThe Tide\nThe Reef\n\nThe Long Quiet\nReckoning\nAnna walked.\nShe met no one.\n\nThe Tide\nIt came in.\nIt went out.\n\nThe Reef\nIt was sharp.';
    const { located, ratio } = locate(text, ['The Long Quiet Reckoning', 'The Tide', 'The Reef']);
    expect(ratio).toBe(1);
    expect(located[0].lineStart).toBe(text.indexOf('The Long Quiet\nReckoning\nAnna'));
    expect(located[1].lineStart).toBe(text.indexOf('The Tide\nIt came'));
    expect(located[2].lineStart).toBe(text.indexOf('The Reef\nIt was'));
  });

  it('a wrapped title comes back whole through restoreOutlineTitles', () => {
    for (const [printed, title] of [
      ['The Long Quiet\nReckoning', 'The Long Quiet Reckoning'],
      ['Chapter 7: The Long Quiet\nReckoning', 'Chapter 7: The Long Quiet Reckoning'],
    ]) {
      const pages = [`${printed}\nShe walked a long way home.`, 'The Letter\nDear Anna, it came.'];
      const text = pages.map((p) => p + '\n\n').join('');
      const { located } = locateOutlineChapters([e(title, 0), e('The Letter', 1)], text, startsOf(pages), join);
      expect(located[0].wrapped).toBe(true);
      const parsed = parseText(rewriteLocatedHeadings(text, located), { format: 'plaintext', extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION });
      expect(restoreOutlineTitles(parsed.chapters, text, located).map((c) => c.title)).toEqual([title, 'The Letter']);
      expect(parsed.chapters[0].body).not.toContain('Reckoning');
    }
  });

  it('puts a space at the join of a glued title', () => {
    const titleFor = (printed: string, bookmark: string): string => locate(`${printed}\nBody text.`, [bookmark]).located[0].title;
    expect(titleFor('Long Quiet\nReckoning', 'Long QuietReckoning')).toBe('Long Quiet Reckoning');
    expect(titleFor('The Night Ferry:\nA Tale', 'The Night Ferry:A Tale')).toBe('The Night Ferry: A Tale');
    expect(titleFor('Long Quiet\nReckoning', 'Long Quiet Reckoning')).toBe('Long Quiet Reckoning');
    expect(titleFor('The Well-\nWorn Road', 'The Well-Worn Road')).toBe('The Well-Worn Road');
    expect(titleFor('北京\n大学堂', '北京大学堂')).toBe('北京大学堂');
    expect(titleFor('カタ\nカナの道', 'カタカナの道')).toBe('カタカナの道');
    expect(titleFor('บ้านเรา\nสวยงาม', 'บ้านเราสวยงาม')).toBe('บ้านเราสวยงาม');
  });
});

describe('detectAnywhereHeadings (#6118)', () => {
  const anywhere = (pages: TypoLine[][]): string[] => detectAnywhereHeadings(pages).map((h) => h.text);
  const sized = (t: string, size: number, bold = true): TypoLine => ln(t, { size, bold });
  /* One chapter per two pages, the heading below the page top: [prose, heading, prose], [prose]. */
  const midBook = (heads: TypoLine[][]): TypoLine[][] =>
    heads.flatMap((h, i) => [[...prose(5, `lead${i}`), ...h, ...longProse(`mid${i}`)], filler(`mid${i}`)]);
  const two = (): TypoLine[][] => [[big('The Tide')], [big('The Reef')]];

  it('finds bold larger headings below the page top', () => {
    const pages = midBook(two());
    expect(detectTypoHeadings(pages)).toEqual([]);
    expect(detectAnywhereHeadings(pages)).toEqual([
      { pageIndex: 0, text: 'The Tide' },
      { pageIndex: 2, text: 'The Reef' },
    ]);
  });

  it('keeps numbered and unnumbered headings of the style', () => {
    const heads = ['Before the Lamps', '1. The Tide', '2. The Reef'];
    expect(anywhere(midBook(heads.map((t) => [big(t)])))).toEqual(heads);
  });

  it('ignores bold lines under 1.2x body', () => {
    expect(anywhere(midBook([[sized('The Tide', 13)], [sized('The Reef', 13)]]))).toEqual([]);
  });

  it('ignores large lines that are not bold', () => {
    expect(anywhere(midBook([[sized('The Tide', HEAD, false)], [sized('The Reef', HEAD, false)]]))).toEqual([]);
  });

  it('declines when a larger style that is not bold is the chapter level', () => {
    const pages = midBook(
      ['The Tide', 'The Reef', 'The Ferry'].flatMap((t, i) => [[sized(t, 22, false)], [big(`Salt and Copper ${i + 1}`)]]),
    );
    expect(anywhere(pages)).toEqual([]);
  });

  it('a larger plain chapter number above each heading does not decline', () => {
    const pages = midBook(['The Tide', 'The Reef', 'The Ferry'].map((t, i) => [sized(String(i + 1), 24, false), big(t)]));
    expect(anywhere(pages)).toEqual(['The Tide', 'The Reef', 'The Ferry']);
  });

  it('skips a larger bold style whose lines sit close together', () => {
    const cover = [sized('Harbour Tales', 22), ...prose(2, 'cover'), sized('Collected Stories', 22)];
    expect(anywhere([cover, ...midBook(two())])).toEqual(['The Tide', 'The Reef']);
  });

  it('joins a heading that wraps onto two or three lines', () => {
    const pages = midBook([
      [big('The Long Quiet'), big('Reckoning')],
      [big('A Letter'), big('From the'), big('Coast')],
    ]);
    expect(anywhere(pages)).toEqual(['The Long Quiet Reckoning', 'A Letter From the Coast']);
  });

  it('does not join two numbered headings', () => {
    const pages = midBook([
      [big('1. The Tide')],
      [big('2. The Reef')],
      [big('3. The Ferry')],
      [big('4. The Lamps')],
      [big('5. The Quay'), big('6. The Bell')],
    ]);
    /* Six headings need at least twelve pages. */
    expect(anywhere([...pages, filler('x'), filler('y')])).toEqual([
      '1. The Tide',
      '2. The Reef',
      '3. The Ferry',
      '4. The Lamps',
      '5. The Quay',
      '6. The Bell',
    ]);
  });

  it('drops a four-line block whole', () => {
    const block = [big('Set in the year'), big('of the long tide'), big('by the harbour'), big('clerk himself')];
    expect(anywhere(midBook([[big('The Tide')], block, [big('The Reef')]]))).toEqual(['The Tide', 'The Reef']);
  });

  it('ignores running heads and one-letter lines', () => {
    const pages = midBook(two().map((h) => [...h, ...prose(2, 'cap'), big('S')])).map((p) => [
      ln('Harbour Log', { size: HEAD, bold: true, y: 800 }),
      ...p,
    ]);
    expect(anywhere(pages)).toEqual(['The Tide', 'The Reef']);
  });

  it('declines above pages / 2 headings', () => {
    const chapters = ['The Tide', 'The Reef', 'The Ferry'].map((t, i) => [...prose(5, `h${i}`), big(t), ...longProse(`h${i}`)]);
    expect(anywhere([...chapters, filler('x'), filler('y'), filler('z')])).toHaveLength(3);
    expect(anywhere([...chapters, filler('x')])).toEqual([]);
  });

  it('known limit (#6118): a title line in the chapter style is a chapter', () => {
    const title = [big('The Lantern Road Stories'), ...longProse('title')];
    expect(anywhere([title, ...midBook(two()), filler('x')])).toEqual(['The Lantern Road Stories', 'The Tide', 'The Reef']);
  });
});
