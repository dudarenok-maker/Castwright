// Pairs with docs/features/archive/02-upload-paste-or-file.md (plain text + Markdown layer).

import { beforeAll, describe, expect, it } from 'vitest';
import { parseText as parseTextAt, parseFilenameMetadata, parseSeriesFromTitle } from './text.js';
import { MANUSCRIPT_EXTRACTOR_VERSION } from './version.js';
import { bestMs } from '../test-utils/best-ms.js';
import { detectManuscriptLanguage } from '../tts/detect-language.js';

/* parseText takes the book's extractor version (#5564); these cases run at the current one. */
const parseText = (text: string, opts: { fileName?: string; format: 'markdown' | 'plaintext' }) =>
  parseTextAt(text, { ...opts, extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION });

describe('parseFilenameMetadata', () => {
  it('extracts author / series / position / title from the conventional pattern', () => {
    expect(parseFilenameMetadata('Jane Doe - Solway Bay 03 - The Long Tide.txt')).toEqual({
      author: 'Jane Doe',
      series: 'Solway Bay',
      seriesPosition: 3,
      title: 'The Long Tide',
    });
  });

  it('strips the extension before matching', () => {
    expect(parseFilenameMetadata('Jane Doe - Solway Bay 01 - Open Water.epub').seriesPosition).toBe(
      1,
    );
  });

  it('returns all-null when the filename does not match the pattern', () => {
    expect(parseFilenameMetadata('just-a-title.txt')).toEqual({
      author: null,
      series: null,
      seriesPosition: null,
      title: null,
    });
  });

  it('returns all-null for an undefined filename', () => {
    expect(parseFilenameMetadata(undefined)).toEqual({
      author: null,
      series: null,
      seriesPosition: null,
      title: null,
    });
  });
});

/* Bug B: conservative title-parenthetical heuristic for series extraction.
   Used as a fallback when authoritative metadata (Calibre tags / filename
   pattern) doesn't carry series info. */
describe('parseSeriesFromTitle', () => {
  it('extracts series and integer position from "Title (Series Book N)"', () => {
    expect(parseSeriesFromTitle('The Tidewatcher’s Oath (The Hollow Tide Book 3)')).toEqual({
      title: 'The Tidewatcher’s Oath',
      series: 'The Hollow Tide',
      seriesPosition: 3,
    });
  });

  it('extracts series and integer position from "Title (Series #N)"', () => {
    expect(parseSeriesFromTitle('A Wizard of Earthsea (Earthsea #1)')).toEqual({
      title: 'A Wizard of Earthsea',
      series: 'Earthsea',
      seriesPosition: 1,
    });
  });

  it('preserves decimal positions like 1.5 (novellas)', () => {
    expect(parseSeriesFromTitle('Knife Children (Lakewalker Book 1.5)')).toEqual({
      title: 'Knife Children',
      series: 'Lakewalker',
      seriesPosition: 1.5,
    });
  });

  it('matches case-insensitively (Book / BOOK / book)', () => {
    expect(parseSeriesFromTitle('Foo (Bar BOOK 2)').series).toBe('Bar');
    expect(parseSeriesFromTitle('Foo (Bar book 2)').series).toBe('Bar');
  });

  it('leaves the title untouched and returns null series when no parenthetical matches', () => {
    expect(parseSeriesFromTitle('Pride and Prejudice')).toEqual({
      title: 'Pride and Prejudice',
      series: null,
      seriesPosition: null,
    });
  });

  it('does not false-positive on subtitles that lack "Book N" or "#N"', () => {
    /* "(Revised Edition)" is a common non-series subtitle — must NOT split. */
    expect(parseSeriesFromTitle('Foundation (Revised Edition)').series).toBeNull();
    /* "(A Novel)" too. */
    expect(parseSeriesFromTitle('The Underground Railroad (A Novel)').series).toBeNull();
  });

  it('trims whitespace from the input title before matching', () => {
    expect(parseSeriesFromTitle('  The Tidewatcher’s Oath (The Hollow Tide Book 3)  ').series).toBe(
      'The Hollow Tide',
    );
  });
});

/* parseText integration with parseSeriesFromTitle — markdown H1 with a
   series parenthetical should produce a clean title plus extracted series
   even when there's no filename metadata to lean on. */
describe('parseText — series extraction from title heuristic', () => {
  it('splits "(Series Book N)" off the H1 when filename has no metadata', () => {
    const out = parseText(
      '# The Tidewatcher’s Oath (The Hollow Tide Book 3)\n\nThe story begins.',
      { format: 'markdown' },
    );
    expect(out.title).toBe('The Tidewatcher’s Oath');
    expect(out.series).toBe('The Hollow Tide');
    expect(out.seriesPosition).toBe(3);
    expect(out.seriesFromTitle).toBe(true);
  });

  it('filename-derived series wins over title heuristic (authoritative > guess)', () => {
    const out = parseText(
      '# The Tidewatcher’s Oath (The Hollow Tide Book 3)\n\nThe story.',
      {
        format: 'markdown',
        fileName: 'Della Renwick - the Hollow Tide 03 - The Tidewatcher’s Oath.md',
      },
    );
    /* Filename gives the Hollow Tide + 3; the title heuristic doesn't run, so
       seriesFromTitle stays false (the value is filename-authoritative). */
    expect(out.series).toBe('the Hollow Tide');
    expect(out.seriesPosition).toBe(3);
    expect(out.seriesFromTitle).toBe(false);
  });

  it('leaves seriesFromTitle false on a plain markdown with no parenthetical', () => {
    const out = parseText('# Pride and Prejudice\n\nIt is a truth.', { format: 'markdown' });
    expect(out.series).toBeNull();
    expect(out.seriesFromTitle).toBe(false);
  });
});

describe('parseText — title detection', () => {
  it('captures the first markdown H1 as the manuscript title', () => {
    const out = parseText('# The Lighthouse\n\nOnce there was a tower.', { format: 'markdown' });
    expect(out.title).toBe('The Lighthouse');
  });

  it('falls back to filename-derived title when no H1 present', () => {
    const out = parseText('body only', {
      format: 'plaintext',
      fileName: 'Jane Doe - Solway Bay 02 - Riptide.txt',
    });
    expect(out.title).toBe('Riptide');
  });

  it('falls back to filename stem when filename has no series pattern', () => {
    const out = parseText('body only', { format: 'plaintext', fileName: 'rough-draft.txt' });
    expect(out.title).toBe('rough-draft');
  });

  it('falls back to "Untitled manuscript" when nothing else identifies it', () => {
    expect(parseText('body only', { format: 'plaintext' }).title).toBe('Untitled manuscript');
  });
});

describe('parseText — chapter splitting', () => {
  it('splits on markdown H2 headings', () => {
    const out = parseText('# Book\n\n## One\nfirst chapter body\n\n## Two\nsecond chapter body', {
      format: 'markdown',
    });
    expect(out.chapters.map((c) => c.title)).toEqual(['One', 'Two']);
    expect(out.chapters[0].body).toContain('first chapter body');
    expect(out.chapters[1].body).toContain('second chapter body');
  });

  it('splits on Arabic numbered chapter headings', () => {
    const out = parseText('Chapter 1\nalpha body\n\nChapter 2\nbeta body', { format: 'plaintext' });
    expect(out.chapters.map((c) => c.title)).toEqual(['Chapter 1', 'Chapter 2']);
  });

  it('splits on Roman-numeral chapter headings', () => {
    const out = parseText('Chapter IV\nfourth\n\nChapter V\nfifth', { format: 'plaintext' });
    expect(out.chapters).toHaveLength(2);
    expect(out.chapters.map((c) => c.title)).toEqual(['Chapter IV', 'Chapter V']);
  });

  it('splits on English-word numbered chapters including compound 21–99', () => {
    const out = parseText(
      'Chapter One\nfirst\n\nChapter Twenty-One\ntwenty-first\n\nChapter Forty Two\nforty-second',
      { format: 'plaintext' },
    );
    expect(out.chapters.map((c) => c.title)).toEqual([
      'Chapter One',
      'Chapter Twenty-One',
      'Chapter Forty Two',
    ]);
  });

  it('recognises other section keywords (Day, Part, Book, Act, Section, Scene)', () => {
    const out = parseText('Day One\nfirst\n\nPart II\nsecond\n\nAct III\nthird', {
      format: 'plaintext',
    });
    expect(out.chapters.map((c) => c.title)).toEqual(['Day One', 'Part II', 'Act III']);
  });

  it('recognises standalone Prologue / Epilogue / Interlude / Preface markers', () => {
    const out = parseText('Prologue\np-body\n\nChapter 1\nbody\n\nEpilogue\ne-body', {
      format: 'plaintext',
    });
    expect(out.chapters.map((c) => c.title)).toEqual(['Prologue', 'Chapter 1', 'Epilogue']);
  });

  it('strips cosmetic decoration around chapter markers', () => {
    const out = parseText('+ DAY ONE +\nbody\n\n=== Chapter 3 ===\nthree', { format: 'plaintext' });
    expect(out.chapters.map((c) => c.title)).toEqual(['DAY ONE', 'Chapter 3']);
  });

  it('does NOT treat long heading-like lines (>120 chars) as headings', () => {
    const longLine =
      'Day after day the keeper climbed those iron stairs, polishing the lens, ' +
      'checking the wick, and watching the gray light slip across the cold water of Solway Bay forever.';
    expect(longLine.length).toBeGreaterThan(120);
    const out = parseText(`Chapter 1\n${longLine}\n\nMore body.`, { format: 'plaintext' });
    expect(out.chapters).toHaveLength(1);
    expect(out.chapters[0].body).toContain(longLine);
  });

  it('falls back to one chapter when no headings are present', () => {
    const out = parseText('Just a paragraph.\n\nAnd another.', { format: 'plaintext' });
    expect(out.chapters).toHaveLength(1);
    expect(out.chapters[0].body).toContain('Just a paragraph.');
    expect(out.chapters[0].body).toContain('And another.');
  });

  it('uses 1-based ids on chapters', () => {
    const out = parseText('## One\na\n\n## Two\nb', { format: 'markdown' });
    expect(out.chapters.map((c) => c.id)).toEqual([1, 2]);
  });
});

describe('parseText — subtitle merge', () => {
  it('merges a title-cased next-line subtitle into the bare numbered heading', () => {
    const out = parseText('Chapter 3\nThe Beginning\n\nOnce upon a time, the wind blew softly.', {
      format: 'plaintext',
    });
    expect(out.chapters).toHaveLength(1);
    expect(out.chapters[0].title).toBe('Chapter 3 — The Beginning');
    expect(out.chapters[0].body).toContain('Once upon a time');
    expect(out.chapters[0].body).not.toContain('The Beginning');
  });

  it('also merges across a blank line between heading and subtitle', () => {
    const out = parseText('Chapter 3\n\nThe Beginning\n\nBody text here.', { format: 'plaintext' });
    expect(out.chapters[0].title).toBe('Chapter 3 — The Beginning');
    expect(out.chapters[0].body).not.toContain('The Beginning');
  });

  it('merges with standalone Prologue / Epilogue when followed by a title', () => {
    const out = parseText('Prologue\nFirst Light\n\nThe sun rose over the bay.', {
      format: 'plaintext',
    });
    expect(out.chapters[0].title).toBe('Prologue — First Light');
  });

  it('does NOT merge when heading is already descriptive (`Chapter 3: The Beginning`)', () => {
    const out = parseText('Chapter 3: The Beginning\nFirst Light Of Dawn\n\nBody.', {
      format: 'plaintext',
    });
    expect(out.chapters[0].title).toBe('Chapter 3: The Beginning');
    expect(out.chapters[0].body).toContain('First Light Of Dawn');
  });

  it('does NOT merge when next line looks like body prose (capital + lowercase non-stopword)', () => {
    const out = parseText('Chapter 1\nFirst body line here.\n\nMore body.', {
      format: 'plaintext',
    });
    expect(out.chapters[0].title).toBe('Chapter 1');
    expect(out.chapters[0].body).toContain('First body line here.');
  });

  it('does NOT merge when next line is the next chapter heading', () => {
    const out = parseText('Chapter 1\n\nChapter 2\nbody.', { format: 'plaintext' });
    expect(out.chapters.map((c) => c.title)).toEqual(['Chapter 2']);
  });

  it('does NOT merge when next line ends with a period', () => {
    const out = parseText('Chapter 1\nThe Beginning.\n\nBody.', { format: 'plaintext' });
    expect(out.chapters[0].title).toBe('Chapter 1');
    expect(out.chapters[0].body).toContain('The Beginning.');
  });

  it('does NOT merge when next line exceeds the 80-char subtitle cap', () => {
    const longLine =
      'A Beginning That Sprawls Across Many Words And Will Not Stop Anytime Soon Indeed Lengthy';
    expect(longLine.length).toBeGreaterThan(80);
    const out = parseText(`Chapter 1\n${longLine}\n\nBody.`, { format: 'plaintext' });
    expect(out.chapters[0].title).toBe('Chapter 1');
  });

  it('preserves stopwords in subtitle titles ("The Cook\'s Particular Soup")', () => {
    const out = parseText("Chapter 4\nThe Cook's Particular Soup\n\nBody.", {
      format: 'plaintext',
    });
    expect(out.chapters[0].title).toBe("Chapter 4 — The Cook's Particular Soup");
  });
});

describe('parseText — filename metadata propagation', () => {
  it('populates author / series / seriesPosition when filename matches', () => {
    const out = parseText('# Title from doc\n\nbody', {
      format: 'markdown',
      fileName: 'Jane Doe - Solway Bay 05 - Anything.txt',
    });
    expect(out.author).toBe('Jane Doe');
    expect(out.series).toBe('Solway Bay');
    expect(out.seriesPosition).toBe(5);
  });

  it('leaves metadata null when filename does not match', () => {
    const out = parseText('body', { format: 'plaintext', fileName: 'random.txt' });
    expect(out.author).toBeNull();
    expect(out.series).toBeNull();
    expect(out.seriesPosition).toBeNull();
  });

  it('prefers the in-document H1 title over the filename-derived title', () => {
    const out = parseText('# Real Title\n\nbody', {
      format: 'markdown',
      fileName: 'Jane Doe - Solway Bay 02 - Ignored.txt',
    });
    expect(out.title).toBe('Real Title');
  });
});

describe('parseText — non-English chapter splitting (seam 3a)', () => {
  it('splits a Spanish plaintext manuscript on "Capítulo N"', () => {
    const md = 'Capítulo 1\n\nEra una noche oscura.\n\nCapítulo 2\n\nA la mañana siguiente.\n';
    const { chapters } = parseText(md, { format: 'plaintext' });
    expect(chapters).toHaveLength(2);
    expect(chapters[0].title).toMatch(/Capítulo 1/);
  });

  it('splits a German plaintext manuscript on "Kapitel N"', () => {
    const md = 'Kapitel 1\n\nEs war eine dunkle Nacht.\n\nKapitel 2\n\nAm nächsten Morgen.\n';
    const { chapters } = parseText(md, { format: 'plaintext' });
    expect(chapters).toHaveLength(2);
  });

  it('splits a Russian plaintext manuscript on "Глава N" and preserves the Cyrillic title', () => {
    const md = 'Глава 1\n\nБыла тёмная ночь.\n\nГлава 2\n\nНа следующее утро.\n';
    const { chapters } = parseText(md, { format: 'plaintext' });
    expect(chapters).toHaveLength(2);
    expect(chapters[0].title).toMatch(/Глава 1/); // not stripped to empty by normaliseHeading
  });

  it('splits Spanish word-numbered + standalone headings (Capítulo Uno / Prólogo)', () => {
    const md = 'Prólogo\n\nUnas palabras.\n\nCapítulo Uno\n\nComienza la historia.\n';
    const { chapters } = parseText(md, { format: 'plaintext' });
    expect(chapters).toHaveLength(2);
  });
});

describe('parseText — CJK chapter splitting (fs-59 W2, acceptance-critical)', () => {
  it('splits CJK headings but does not eat 第N-prefixed prose', () => {
    const body = [
      '第一章', '', '彼は歩いた。第三章で述べたように、彼は振り返らなかった。', '',
      '第２章', '', '第二部隊が丘を越えて進軍した。二人は止まった。', '',
      '第十二話', '', '終わり。',
    ].join('\n');
    const { chapters } = parseText(body, { format: 'plaintext' });
    expect(chapters.length).toBe(3); // 第一章 / 第２章 / 第十二話
    expect(chapters.map((c) => c.body).join('')).toContain('第三章で述べた'); // prose NOT deleted
    expect(chapters.map((c) => c.body).join('')).toContain('第二部隊が丘'); // compound NOT a title
  });

  it('splits a standalone 序章 heading as its own chapter', () => {
    const body = ['序章', '', '静かな朝だった。', '', '第一章', '', '物語が始まる。'].join('\n');
    const { chapters } = parseText(body, { format: 'plaintext' });
    expect(chapters.length).toBe(2);
    expect(chapters[0].title).toBe('序章');
    expect(chapters[0].body).toContain('静かな朝だった');
  });

  it('does NOT split a heading-like prefix followed by a particle (第五章のこと)', () => {
    const body = ['第一章', '', '第五章のことを思い出した。彼は笑った。', '', '第二章', '', '終わり。'].join(
      '\n',
    );
    const { chapters } = parseText(body, { format: 'plaintext' });
    expect(chapters.length).toBe(2); // only 第一章 / 第二章 — 第五章のこと is NOT a 3rd chapter
    expect(chapters.map((c) => c.body).join('')).toContain('第五章のことを思い出した');
  });

  /* Issue #1576 (fs-59 W2 review follow-up): 序/跋 (zh) and あとがき/前書き
     (ja) live in the registry's standalone lexicon but were only reachable
     via the `\b`-bounded ALL_STANDALONE alternative — and `\b` never
     borders a CJK codepoint, so these single-token headings silently failed
     to split. They must now split via the whole-line-anchored CJK
     alternative, same as 序章/終章 already did. */
  it.each([
    ['序', 'zh 序 (preface)'],
    ['跋', 'zh 跋 (afterword)'],
    ['あとがき', 'ja あとがき (afterword)'],
    ['前書き', 'ja 前書き (foreword)'],
  ])('splits a standalone %s heading (%s) as its own chapter', (heading) => {
    const body = [heading, '', '短い文章です。', '', '第一章', '', '物語が始まる。'].join('\n');
    const { chapters } = parseText(body, { format: 'plaintext' });
    expect(chapters.length).toBe(2);
    expect(chapters[0].title).toBe(heading);
    expect(chapters[0].body).toContain('短い文章です');
  });
});

describe('parseText — audio-tag passthrough', () => {
  it('applies tagShoutingDialog to chapter bodies', () => {
    const out = parseText('Chapter 1\nShe yelled "GET OUT NOW".', { format: 'plaintext' });
    expect(out.chapters[0].body).toContain('[shouting] Get Out Now');
  });

  it('applies tagMarkdownEmphasis to chapter bodies', () => {
    const out = parseText('Chapter 1\nthis is *important* news.', { format: 'plaintext' });
    expect(out.chapters[0].body).toContain('[emphatic] important');
  });

  it('applies audio tags to the single-chapter fallback body', () => {
    const out = parseText('Just "GO AWAY NOW".', { format: 'plaintext' });
    expect(out.chapters[0].body).toContain('[shouting] Go Away Now');
  });
});

describe('parseText — return shape', () => {
  it('returns sourceText as the concatenation of chapter bodies joined by \\n\\n', () => {
    const out = parseText('## One\nfirst\n\n## Two\nsecond', { format: 'markdown' });
    expect(out.sourceText).toBe(out.chapters.map((c) => c.body).join('\n\n'));
  });

  it('echoes the requested format', () => {
    expect(parseText('a', { format: 'markdown' }).format).toBe('markdown');
    expect(parseText('a', { format: 'plaintext' }).format).toBe('plaintext');
  });

  it('normalises CRLF line endings', () => {
    const out = parseText('## One\r\nbody one\r\n\r\n## Two\r\nbody two', { format: 'markdown' });
    expect(out.chapters.map((c) => c.title)).toEqual(['One', 'Two']);
  });
});

describe('parseText — titleSynthesized', () => {
  it('flags the made-up "Chapter 1" for text before the first heading', () => {
    const out = parseText('Opening words with no heading.\n\nChapter 2\nbody two', {
      format: 'plaintext',
    });
    expect(out.chapters[0].title).toBe('Chapter 1');
    expect(out.chapters[0].titleSynthesized).toBe(true);
    expect(out.chapters[1].titleSynthesized).toBeUndefined();
  });

  it('does not flag a real "Chapter 1" heading', () => {
    const out = parseText('Chapter 1\nbody one\n\nChapter 2\nbody two', {
      format: 'plaintext',
    });
    expect(out.chapters.map((c) => c.titleSynthesized)).toEqual([undefined, undefined]);
    expect('titleSynthesized' in out.chapters[0]).toBe(false);
  });

  it('does not flag a Prologue heading', () => {
    const out = parseText('Prologue\nbody zero\n\nChapter 1\nbody one', { format: 'plaintext' });
    expect(out.chapters[0].title).toBe('Prologue');
    expect(out.chapters[0].titleSynthesized).toBeUndefined();
  });

  it('flags the "Chapter 1" fallback for a heading-less document', () => {
    const out = parseText('just some prose, no headings', { format: 'plaintext' });
    expect(out.chapters[0].title).toBe('Chapter 1');
    expect(out.chapters[0].titleSynthesized).toBe(true);
  });

  it('flags the empty-body "Chapter 1" fallback only when no fileName is given', () => {
    const bare = parseText('', { format: 'plaintext' });
    expect(bare.chapters[0].title).toBe('Chapter 1');
    expect(bare.chapters[0].titleSynthesized).toBe(true);

    const named = parseText('', { format: 'plaintext', fileName: 'My Book.txt' });
    expect(named.chapters[0].title).toBe('My Book.txt');
    expect(named.chapters[0].titleSynthesized).toBeUndefined();
  });
});

/* #5765 — `(?<title>.+?)\s*\((?<series>.+?)\s+(?:Book|#)…` rescanned to the end of the
   title from every `(`, so 40 KB of `( ` held an import for 4.5 s (the same call runs for
   EPUB, MOBI, PDF and text). The original regex is kept below as an oracle: the linear
   form must answer exactly what it did. */
describe('parseSeriesFromTitle — linear, and equal to the original regex (#5765)', () => {
  const ORIGINAL =
    /^(?<title>.+?)\s*\((?<series>.+?)\s+(?:Book|#)\s*(?<pos>\d+(?:\.\d+)?)\)\s*$/i;
  const oracle = (raw: string) => {
    const trimmed = raw.trim();
    const m = ORIGINAL.exec(trimmed);
    if (!m?.groups) return { title: trimmed, series: null, seriesPosition: null };
    return {
      title: m.groups.title!.trim(),
      series: m.groups.series!.trim(),
      seriesPosition: parseFloat(m.groups.pos!),
    };
  };

  // none of these is a series, and the oracle itself is quadratic on them
  // #5875: an untimed warm-up, so the first timed row is not the cold first call of the file
  beforeAll(() => {
    parseSeriesFromTitle('Warm Up (Series Book 1)');
    parseSeriesFromTitle('A( b');
  });

  const BUDGET_MS = 200;

  it.each([
    ['`(` x20000', 'A' + '('.repeat(20000)],
    ['`( ` x20000', 'A' + '( '.repeat(20000)],
    ['`(x #` x10000', 'A' + '(x #'.repeat(10000)],
    ['an opener and 40000 spaces', 'A(' + ' '.repeat(40000) + 'B'],
  ])('answers %s in linear time', async (_n, s) => {
    let out!: ReturnType<typeof parseSeriesFromTitle>;
    const ms = await bestMs(() => {
      out = parseSeriesFromTitle(s);
    }, BUDGET_MS);
    expect(out).toEqual({ title: s.trim(), series: null, seriesPosition: null });
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  // The original is quadratic here too: from the first `(` the lazy series steps one character
  // at a time and `\s+` takes, then gives back, the rest of the space run at every space.
  it('answers a long space run before a valid series in linear time', async () => {
    const s = 'A(' + ' '.repeat(40000) + 'B Book 3)';
    let out!: ReturnType<typeof parseSeriesFromTitle>;
    const ms = await bestMs(() => {
      out = parseSeriesFromTitle(s);
    }, BUDGET_MS);
    expect(out).toEqual({ title: 'A', series: 'B', seriesPosition: 3 });
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  // No timing assertion: on this input the original's first `(` matches straight away
  // (the spaces after it are one-char steps, not a run), so a clock here proves nothing.
  it('keeps the series of a long title that ends in one', () => {
    const s = 'A' + '( '.repeat(5000) + '(The Hollow Tide Book 3)';
    const out = parseSeriesFromTitle(s);
    expect(out.seriesPosition).toBe(3);
    expect(out.series!.endsWith('The Hollow Tide')).toBe(true);
  });

  function rng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const TOKENS = ['(', ')', ' ', '  ', '\t', '\n', '\r', '\u2028', '\u2029', '\u00a0', '\ufeff', 'Book', 'book', 'BOOK', 'Boo', 'k', '#', '1', '23', '.', '.5', '1.5', 'a', 'Series', 'The Hollow Tide', '(Book 1)', ' Book 2)', ' #3)', ' #', 'ſ', 'K', 'İ', '＃', '１'];

  it('equals the original regex on 20000 generated titles', () => {
    const r = rng(5765);
    let hits = 0;
    for (let k = 0; k < 20000; k++) {
      let s = '';
      const run = r() < 0.4 ? TOKENS[Math.floor(r() * TOKENS.length)]! : '';
      for (let j = Math.floor(r() * 16); j > 0; j--) {
        s += r() < 0.15 ? run.repeat(1 + Math.floor(r() * 5)) : TOKENS[Math.floor(r() * TOKENS.length)]!;
      }
      const want = oracle(s);
      if (want.series !== null) hits++;
      expect(parseSeriesFromTitle(s), JSON.stringify(s)).toEqual(want);
    }
    expect(hits).toBeGreaterThan(150);
  });
});

describe('parseText — Japanese reading notes (#6245)', () => {
  const parse = (text: string, extractorVersion = MANUSCRIPT_EXTRACTOR_VERSION) =>
    parseTextAt(text, { format: 'plaintext', extractorVersion });
  const cleaned = (text: string) => parse(text).sourceText;

  it('drops a reading with its base mark, and an editor note', () => {
    expect(cleaned('彼は｜漢字《かんじ》を読んだ。［＃「漢字」に傍点］')).toBe('彼は漢字を読んだ。');
  });

  it('drops kana ruby that follows kanji', () => {
    expect(cleaned('港町《みなとまち》の人々《ひとびと》は珈琲《コーヒー》を飲《の》んだ。')).toBe(
      '港町の人々は珈琲を飲んだ。',
    );
  });

  it('drops the ruby and the mark that opens its base', () => {
    expect(cleaned('彼は｜おもて通り《おもてどおり》を歩《ある》いた。')).toBe('彼はおもて通りを歩いた。');
  });

  it('keeps enclosed text that is not ruby', () => {
    const source = '雑誌《青い灯台》と小説《灯台守の記》を読み、あの《ひかり》も見た。';
    expect(cleaned(source)).toBe(source);
  });

  it('drops an editor note, also one that quotes another note or stands before ruby', () => {
    expect(cleaned('［＃３字下げ］第一章［＃「第一章」は中見出し］')).toBe('第一章');
    expect(cleaned('古い※［＃「※［＃「木＋灯」］」、1-2-3］《ランプ》だ。')).toBe('古いランプだ。');
    expect(cleaned('灯台［＃「灯台」に傍点］《とうだい》だ。')).toBe('灯台だ。');
  });

  it.each([
    ['a gaiji alone', '彼は※［＃「口＋亞」、第3水準1-15-8］《おし》だ。', '彼はおしだ。'],
    ['a gaiji inside a run of kanji', '森※［＃「區＋鳥」、第3水準1-94-69］外《もりおうがい》が来た。', 'もりおうがいが来た。'],
    ['a gaiji before a kanji', '彼は※［＃「目＋亡」、1-2-3］然《ぼうぜん》とした。', '彼はぼうぜんとした。'],
    ['a gaiji in a marked base', 'これは｜大※［＃「魚＋花」、1-2-3］の池《おおほっけのいけ》だ。', 'これはおおほっけのいけだ。'],
    ['a gaiji without a reading', '彼は※［＃「口＋亞」、第3水準1-15-8］だ。', '彼は※だ。'],
  ])('lets the reading stand for %s', (_name, source, out) => {
    expect(cleaned(source)).toBe(out);
  });

  it.each([
    ['a middle dot', '｜灯台守《ライト・キーパー》が来た。', '灯台守が来た。'],
    ['a half-width middle dot', '｜灯台守《ﾗｲﾄ･ｷｰﾊﾟｰ》が来た。', '灯台守が来た。'],
    ['a repeat mark', '彼は愈々《いよ／＼》走る。', '彼は愈々走る。'],
    ['a voiced repeat mark', '彼は散々《さん／″＼》走る。', '彼は散々走る。'],
    ['a wrapped line', '漢字《かん\nじ》だ。', '漢字だ。'],
    ['a wrapped CRLF line', '漢字《かん\r\nじ》だ。', '漢字だ。'],
    ['editor brackets', '漢字《〔かん〕じ》だ。', '漢字だ。'],
    ['spaces', '漢字《かん じ　だ》だ。', '漢字だ。'],
    ['the other kana marks', '漢《か゛》字《か゜》人《ひと〱》山《やま〲》川《かわ〳》海《うみ〴》空《そら〵》だ。', '漢字人山川海空だ。'],
  ])('drops a reading with %s', (_name, source, out) => {
    expect(cleaned(`これはながいぶんです。${source}`)).toBe(`これはながいぶんです。${out}`);
  });

  it.each([
    ['dots alone', '漢字《・・》だ。'],
    ['a title with kanji and a dot', '雑誌《青・赤》だ。'],
    ['a quotation with kanji and spaces', '彼《まだ 早い》だ。'],
  ])('keeps %s in 《》', (_name, source) => {
    expect(cleaned(`これはながいぶんです。${source}`)).toBe(`これはながいぶんです。${source}`);
  });

  it('drops a half-width | that opens a base, and keeps every other |', () => {
    expect(cleaned('彼は|漢字《かんじ》だ。')).toBe('彼は漢字だ。');
    expect(cleaned('これは|大きい灯《おおきいひ》だ。')).toBe('これは大きい灯だ。');
    expect(cleaned('これは | ひとつ | 漢字《かんじ》 | です。')).toBe('これは | ひとつ | 漢字 | です。');
    expect(cleaned('これは|ひとつ|です。')).toBe('これは|ひとつ|です。');
  });

  it('needs a tenth of the kana and kanji outside 《》 to be kana', () => {
    const chinese = '他今天很早就来到了这里，然后慢慢地看了很久的书。'.repeat(4);
    const below = `${chinese}他说「あの」。他读了杂志《あおい》。`;
    expect(cleaned(below)).toBe(below);
  });

  it('does not join a word that had its reading to a later ※ base', () => {
    expect(cleaned('町の｜灯台守《とうだいもり》高※［＃「日＋高」、1-2-3］《たかあき》が来た。')).toBe(
      '町の灯台守たかあきが来た。',
    );
  });

  it.each([
    ['a reading too short for its base', '彼らは各※帽子《ぼうし》を取った。'],
    ['punctuation in a marked base', '彼は｜※印の道を通り、古い橋を渡り、港《みなと》に着いた。'],
    ['a cell bar in the base of a table row', '|｜灯|※の港《とうだいのみなと》|毎朝|'],
  ])('leaves a ※ base and its reading alone with %s', (_name, source) => {
    expect(cleaned(`これはながいぶんです。\n${source}`)).toBe(`これはながいぶんです。\n${source}`);
  });

  it.each([
    ['punctuation in the base', '彼は｜※の道、橋《みちとはしとみなと》を渡った。'],
    ['a pipe in the base', '彼は｜灯|※の港《とうだいのみなと》を見た。'],
    ['a repeat mark with more after it', '彼らは各※［＃二の字点、1-2-22］帽子《おのおののぼうし》を取った。'],
  ])('leaves a ※ base alone with %s, however long the reading', (_name, source) => {
    const out = source.replace(/［＃[^］]*］/u, '');
    expect(cleaned(`これはながいぶんです。${source}`)).toBe(`これはながいぶんです。${out}`);
  });

  it('lets the reading stand for a repeat mark at the end of its base', () => {
    expect(cleaned('彼らは各※［＃二の字点、1-2-22］《おのおの》帰った。')).toBe('彼らはおのおの帰った。');
  });

  it.each([
    ['a 〓', '彼は｜〓《おし》だ。', '彼はおしだ。'],
    ['a private-use character', '彼は\uE000《おし》だ。', '彼はおしだ。'],
    ['as many kana as the base has characters', '彼は高※［＃「日＋高」、1-2-3］《たか》だ。', '彼はたかだ。'],
  ])('lets the reading stand for %s', (_name, source, out) => {
    expect(cleaned(`これはながいぶんです。${source}`)).toBe(`これはながいぶんです。${out}`);
  });

  it.each([
    ['a 〓', '彼らは｜各〓帽子《ぼうし》を取った。'],
    ['a private-use character', '彼らは｜各\uE000帽子《ぼうし》を取った。'],
  ])('leaves %s and a reading that is too short alone', (_name, source) => {
    expect(cleaned(`これはながいぶんです。${source}`)).toBe(`これはながいぶんです。${source}`);
  });

  it.each([
    ['no spaces', '|港町《みなとまち》|人《ひと》|', '|港町|人|'],
    ['an indent and a trailing space', '  |港町《みなとまち》|人《ひと》| ', '  |港町|人| '],
    ['text after a reading', '|港町《みなとまち》の|人《ひと》|', '|港町の|人|'],
  ])('keeps the cell bars of a table row with %s', (_name, row, out) => {
    expect(cleaned(`これはながいぶんです。\n${row}\nおわりです。`)).toBe(`これはながいぶんです。\n${out}\nおわりです。`);
  });

  it.each([
    ['starts', '|灯台《とうだい》の朝', '灯台の朝'],
    ['ends', '朝の|灯台《とうだい》|', '朝の灯台|'],
  ])('takes a | as the ruby mark in a line that only %s with one', (_name, source, out) => {
    expect(cleaned(`これはながいぶんです。\n${source}`)).toBe(`これはながいぶんです。\n${out}`);
  });

  it('counts 〓 as part of a run of kanji', () => {
    expect(cleaned('これはながいぶんです。彼は〓《おし》だ。')).toBe('これはながいぶんです。彼はおしだ。');
  });

  it('counts 〆 as a kanji', () => {
    expect(cleaned('これは手紙の〆《しめ》だ。')).toBe('これは手紙の〆だ。');
  });

  it('leaves a text with a little less than a tenth kana', () => {
    // 1 kana to 16 kanji outside 《》: about 6%.
    const source = '他今天很早就来到图书馆看书。他说の。港《みなと》';
    expect(cleaned(source)).toBe(source);
  });

  it('cleans a text with a little more than a tenth kana', () => {
    // 2 kana to 15 kanji outside 《》: about 12%.
    const source = '他今天很早就来到图书馆看书。他说の。の'.concat('港《みなと》');
    expect(cleaned(source)).toBe('他今天很早就来到图书馆看书。他说の。の港');
  });

  it('cleans a heading line before it looks for chapters', () => {
    const out = parse('第一章《だいいっしょう》　港町《みなとまち》\n\n朝《あさ》が来《き》た。');
    expect(out.chapters.map((c) => [c.title, c.body])).toEqual([['第一章　港町', '朝が来た。']]);
  });

  it.each([
    ['Chinese', '他读了杂志《あおい》和小说《灯台》。｜灯台《とうだい》很远。［＃改页］'],
    ['Chinese with many kana titles', '他读了《あおいそら》《しろいくも》《あかいはな》。'],
    ['English', 'She read 《あおい》 and ｜漢字《かんじ》 today. ［＃note］'],
  ])('leaves a %s text unchanged', (_name, source) => {
    expect(cleaned(source)).toBe(source);
  });

  it('keeps the text as it is at version 8', () => {
    const source = '彼は｜漢字《かんじ》を読んだ。［＃「漢字」に傍点］';
    expect(parse(source, 8).sourceText).toBe(source);
  });

  it('is still detected as Japanese after the clean-up', () => {
    const out = cleaned(
      '私《わたし》は毎朝《まいあさ》、港町《みなとまち》の古《ふる》い図書館《としょかん》まで歩《ある》いていきました。そして静《しず》かな部屋《へや》でゆっくりと本《ほん》を読《よ》むのです。',
    );
    expect(out).not.toContain('《');
    expect(detectManuscriptLanguage(out).language).toBe('ja');
  });

  it.each([
    ['unclosed editor notes', '［＃'.repeat(100_000)],
    ['one base mark before a long line', `｜${'あ'.repeat(500_000)}`],
    ['unclosed readings', '漢《か'.repeat(100_000)],
    ['a long run of kanji with no reading', `${'漢'.repeat(100_000)}《か${'あ'.repeat(20_000)}`],
    ['a long run of marks in an unclosed reading', `漢《か${'・ \n'.repeat(200_000)}`],
    ['many half-width marks', '|あ'.repeat(200_000)],
    ['an unclosed repeat-mark note', `※［＃${'二の字点'.repeat(20_000)}`],
    ['many unclosed gaiji notes', '※［＃'.repeat(100_000)],
    ['many notes inside an unclosed note', `［＃${'［a］'.repeat(100_000)}`],
    ['one long table row', `|${'漢《か》|'.repeat(50_000)}`],
    ['many bars with space after them', `|${'|     '.repeat(50_000)}x`],
  ])('finishes quickly on %s', async (_name, hostile) => {
    const source = `これはながいぶんです。\n${hostile}`;
    const ms = await bestMs(() => parse(source), 2000);
    expect(ms).toBeLessThan(2000);
  });
});

describe('parseText — Markdown block quote marks (#6537)', () => {
  const parse = (
    text: string,
    format: 'markdown' | 'plaintext' = 'markdown',
    extractorVersion = MANUSCRIPT_EXTRACTOR_VERSION,
  ) => parseTextAt(text, { format, extractorVersion });
  const body = (text: string) => parse(text).sourceText;

  it.each([
    ['a mark and a space', '> quoted', 'quoted'],
    ['a mark with no space', '>quoted', 'quoted'],
    ['one leading space', ' > quoted', 'quoted'],
    ['three leading spaces', '   > quoted', 'quoted'],
    ['adjacent nested marks', '>> quoted', 'quoted'],
    ['spaced nested marks', '> > quoted', 'quoted'],
    ['nested marks three spaces apart', '>    > quoted', 'quoted'],
    ['three nested marks', '> >> quoted', 'quoted'],
  ])('removes %s', (_name, line, out) => {
    expect(body(`Before.\n\n${line}`)).toBe(`Before.\n\n${out}`);
  });

  it('removes the mark from every line, so a wrapped quote holds none mid-sentence', () => {
    expect(body('> The lamp was\n> still burning.')).toBe('The lamp was\nstill burning.');
  });

  it('removes the mark of a line that follows an unquoted paragraph line', () => {
    expect(body('He read it out:\n> Keep the lamp lit.')).toBe('He read it out:\nKeep the lamp lit.');
  });

  it.each([['>'], ['> '], ['>>'], ['> >']])('leaves %j as an empty line', (line) => {
    expect(body(`> One.\n${line}\n> Two.`)).toBe('One.\n\nTwo.');
  });

  it.each([
    ['inside a line', 'Five > four.'],
    ['after other text at a line start', '- > a list item'],
    ['behind four spaces (indented code)', '    > code'],
    ['nested behind four spaces', '>     > code'],
  ])('keeps a > %s', (_name, line) => {
    expect(body(`Before.\n\n${line}`)).toBe(`Before.\n\n${line.replace(/^> {5}/, '    ')}`);
  });

  it('handles CRLF line ends', () => {
    expect(body('> One.\r\n>\r\n> Two.')).toBe('One.\n\nTwo.');
  });

  it('does not recognise fenced code blocks', () => {
    expect(body('```\n>>> run\n```')).toBe('```\nrun\n```');
  });

  it('leaves plain text alone', () => {
    const source = '> quoted\n>\n>> nested';
    expect(parse(source, 'plaintext').sourceText).toBe(source);
  });

  it('keeps the marks for a book pinned to extractor version 11', () => {
    const source = '> quoted\n>\n>> nested';
    expect(parse(source, 'markdown', 11).sourceText).toBe(source);
  });

  it.each([
    '> # Lamp Light\n\nText.',
    '> ## Day One\n\nText.',
    '> Chapter 3\n\nhe said nothing.',
    '> ### Deep\n\nText.',
    'Text.\n\n> Prologue\n\nmore text.',
    '> 第三章\n\n灯台は暗かった。',
  ])('splits and titles %j as before', (source) => {
    const shape = (p: ReturnType<typeof parse>) => [p.title, p.chapters.map((c) => c.title)];
    expect(shape(parse(source))).toEqual(shape(parse(source, 'markdown', 11)));
    expect(body(source)).not.toContain('>');
  });

  it('removes the mark from a subtitle merged into a bare heading', () => {
    expect(parse('Chapter 3\n\n> The Lamp Room\n\nText.').chapters[0]!.title).toBe(
      'Chapter 3 — The Lamp Room',
    );
  });

  it('does not take a lone mark for a subtitle', () => {
    expect(parse('Chapter 3\n\n>\n> it was dark.').chapters[0]!.title).toBe('Chapter 3');
  });

  it('removes the marks when headings leave no chapter body', () => {
    expect(body('> Chapter 3\n>> Chapter 4')).toBe('Chapter 3\nChapter 4');
  });

  it('tags speech and emphasis in a quote, and ends a quotation at a lone mark', () => {
    expect(body('> "Stop!" she *really* said. "Unclosed\n>\n> "Go!"')).toBe(
      '"[excited] Stop!" she [emphatic] really said. "Unclosed\n\n"[excited] Go!"',
    );
  });

  it('drops Japanese reading notes in a quoted line', () => {
    expect(body('彼はながいあいだ待っていた。\n\n> 港町《みなとまち》の灯《ひ》。')).toBe(
      '彼はながいあいだ待っていた。\n\n港町の灯。',
    );
  });

  const TABLE = '彼はながいあいだ待っていた。\n\n> |漢字《かんじ》|よみ|\n>> |灯《ひ》|ひ|';

  it('keeps the bars of a quoted table row beside a reading', () => {
    expect(body(TABLE)).toBe('彼はながいあいだ待っていた。\n\n|漢字|よみ|\n|灯|ひ|');
  });

  it.each([
    ['Markdown at extractor version 11', 'markdown', 11],
    ['plain text', 'plaintext', MANUSCRIPT_EXTRACTOR_VERSION],
  ] as const)('reads a quoted table row as before in %s', (_name, format, version) => {
    expect(parse(TABLE, format, version).sourceText).toBe(
      '彼はながいあいだ待っていた。\n\n> 漢字|よみ|\n>> 灯|ひ|',
    );
  });

  it.each([
    ['a pair', '>Hallo<, sagte er.'],
    ['a double pair', '>>Wo bist du?<<, fragte er.'],
    ['an indented pair', '  >Hallo<, sagte er.'],
    ['two pairs in a line', '>Ja<, rief er, >nein<.'],
    ['several such lines', '>Ja.<\n>Nein.<\n>>Doch.<<'],
    ['a pair closed on a later line', '>Das ist\nalles<, sagte er.'],
    ['a pair after a wrapped line', 'Das Wort\n>Fort< war gefallen.'],
    ['a pair around an HTML element', '>Er <i>rief</i> laut<, sagte sie.'],
    ['a closer with a word glued after it', '>Halt<oder >nein, rief er.'],
    ['a speech holding a quotation', '>>Er sagte >nein< zu mir<<, rief sie.'],
    ['a speech holding a double quotation', '>>a >>b<< c<<'],
  ])('keeps the speech marks of %s', (_name, text) => {
    expect(body(`Before.\n\n${text}`)).toBe(`Before.\n\n${text}`);
  });

  it.each([
    ['a quotation holding speech', '> >Hallo<, sagte er.', '>Hallo<, sagte er.'],
    ['an adjacent quotation holding speech', '>>Hallo<, sagte er.', '>Hallo<, sagte er.'],
    ['a quotation holding double marks', '> >>Wo?<<', '>>Wo?<<'],
    ['a pair closed on a quoted later line', '> >Das ist\n> alles<', '>Das ist\nalles<'],
  ])('removes only the quotation mark of %s', (_name, text, out) => {
    expect(body(`Before.\n\n${text}`)).toBe(`Before.\n\n${out}`);
  });

  it.each([
    ['nothing closes it', '>Hallo, sagte er.', 'Hallo, sagte er.'],
    ['the closer is in the next paragraph', '>One\n\ntwo<', 'One\n\ntwo<'],
    ['the closer is after a quoted blank line', '> >One\n> \ntwo<', 'One\n\ntwo<'],
    ['the < stands after a space', '>if a < b', 'if a < b'],
    ['the < stands at a line start', '>One\n<two', 'One\n<two'],
    ['the < opens a tag', '>see<b>x</b>', 'see<b>x</b>'],
    ['the < opens a tag with attributes', '>see<a href="x">y</a>', 'see<a href="x">y</a>'],
    ['the < opens a comment', '>see<!-- x -->', 'see<!-- x -->'],
    ['more < close it than > open it', '>Hallo<<', 'Hallo<<'],
    ['a space follows the mark', '>> Hallo<', 'Hallo<'],
    ['the next angle mark opens another pair', '>>say >word< now', 'say >word< now'],
    ['it is a comparison', '>90% of them', '90% of them'],
    ['a space follows an inner mark', '>>a > b< c<<', 'a > b< c<<'],
    ['an inner < stands after a space', '>>a >b < c<<', 'a >b < c<<'],
    ['an inner pair is broken over two lines', '>>a >b\nc< d<<', 'a >b\nc< d<<'],
    ['no character follows it', 'a\n>\nb<', 'a\n\nb<'],
  ])('removes the mark when %s', (_name, text, out) => {
    expect(body(`Before.\n\n${text}`)).toBe(`Before.\n\n${out}`);
  });

  it('finds a closer across CRLF lines, and stops at a CRLF paragraph break', () => {
    expect(body('>Das\r\nist<')).toBe('>Das\nist<');
    expect(body('>One\r\n\r\ntwo<')).toBe('One\n\ntwo<');
  });

  it('removes the mark of a first line behind a byte order mark', () => {
    expect(body('\uFEFF> For my mother.\n> Always.\n\n# Lamp\n\nText.')).toBe(
      'For my mother.\nAlways.\n\n\nText.',
    );
    expect(body('\uFEFF>Hallo<')).toBe('>Hallo<');
    expect(parse('\uFEFF> For my mother.', 'markdown', 11).sourceText).toBe('> For my mother.');
  });

  it.each([
    // A plain quotation: no mark sits on a character, so no closer may be looked for.
    ['a long quotation', '> word\n'.repeat(20_000)],
    ['many marks that nothing closes', '>word\n'.repeat(50_000) + `>${'a '.repeat(1_000_000)}`],
    ['many speeches after an open one', '>word\n' + '>a<\n'.repeat(50_000)],
  ])('stays linear on %s', async (_name, text) => {
    expect(await bestMs(() => body(text), 2000)).toBeLessThan(2000);
  });
});
