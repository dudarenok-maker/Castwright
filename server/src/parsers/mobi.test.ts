// Pairs with docs/features/archive/52-mobi-parsing.md.
//
// parseMobi wraps @lingo-reader/mobi-parser. Following the pdf.test.ts
// pattern, the upstream library is mocked so each case exercises a
// specific contract — DRM detection, AZW3 ext routing, TOC label
// resolution, metadata precedence, audio-tag enrichment. End-to-end
// MOBI parsing against a real Project Gutenberg file is the manual
// verification step in plan 52; see "Verification" there.

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { buildMinimalMobi } from '../test-utils/minimal-mobi.js';

let lastInitMobiCalledWith: { data: Uint8Array; resourceDir: string } | null = null;
let lastInitKf8CalledWith: { data: Uint8Array; resourceDir: string } | null = null;

interface MockMetadata {
  title?: string;
  author?: string[];
  publisher?: string;
}
interface MockTocItem {
  label: string;
  href: string;
  children?: MockTocItem[];
}
interface MockChapter {
  id: string;
  html: string;
  end?: number;
}

let metadataMock: MockMetadata = {};
let tocMock: MockTocItem[] = [];
let chaptersMock: MockChapter[] = [];
let initErrorMock: unknown = null;

function makeMockParser() {
  return {
    getMetadata: () => metadataMock,
    getToc: () => tocMock,
    getSpine: () => chaptersMock.map((c) => ({ id: c.id, ...(c.end !== undefined ? { end: c.end } : {}) })),
    loadChapter: (id: string) => {
      const found = chaptersMock.find((c) => c.id === id);
      return found ? { html: found.html, css: [] } : undefined;
    },
    destroy: () => undefined,
  };
}

vi.mock('@lingo-reader/mobi-parser', () => ({
  initMobiFile: async (data: Uint8Array, resourceDir: string) => {
    if (initErrorMock) throw initErrorMock;
    lastInitMobiCalledWith = { data, resourceDir };
    return makeMockParser();
  },
  initKf8File: async (data: Uint8Array, resourceDir: string) => {
    lastInitKf8CalledWith = { data, resourceDir };
    return makeMockParser();
  },
}));

import { parseMobi, DrmProtectedError, resolveMobiChapterTitle } from './mobi.js';
import { parseManuscript } from './index.js';
import { UnusableMediaError } from './errors.js';

/* Build a minimal MOBI-shaped Buffer with a controllable encryption byte
   at the PalmDOC header position. PDB header is 78 bytes; record 0
   offset is at byte 78 (u32 BE); encryption type sits at record0Offset +
   0x0C (u16 BE). We pad to 256 bytes so reads don't fall off the end.
   Used by the DRM tests below — no real MOBI parsing happens because
   the library is mocked, but readMobiEncryptionType runs against the
   buffer bytes before the mock is reached. */
function mobiBufferWithEncryption(encType: number): Buffer {
  const buf = Buffer.alloc(256, 0);
  /* Record 0 starts at offset 96 (arbitrary but past the PDB header). */
  const record0 = 96;
  buf.writeUInt32BE(record0, 78);
  buf.writeUInt16BE(encType, record0 + 0x0c);
  return buf;
}

beforeEach(() => {
  lastInitMobiCalledWith = null;
  lastInitKf8CalledWith = null;
  initErrorMock = null;
  metadataMock = {};
  tocMock = [];
  chaptersMock = [];
});

describe('parseMobi — DRM guard', () => {
  it('throws DrmProtectedError when encryption byte is 1 (old Mobipocket DRM)', async () => {
    const buf = mobiBufferWithEncryption(1);
    await expect(parseMobi(buf, { extractorVersion: 1, fileName: 'book.mobi' })).rejects.toBeInstanceOf(
      DrmProtectedError,
    );
  });

  it('throws DrmProtectedError when encryption byte is 2 (Kindle Store DRM)', async () => {
    const buf = mobiBufferWithEncryption(2);
    await expect(parseMobi(buf, { extractorVersion: 1, fileName: 'book.mobi' })).rejects.toThrow(/DRM-protected/);
  });

  it('does not invoke the library when DRM is detected', async () => {
    const buf = mobiBufferWithEncryption(2);
    chaptersMock = [{ id: 'c1', html: '<p>Body</p>' }];
    await expect(parseMobi(buf, { extractorVersion: 1, fileName: 'book.mobi' })).rejects.toBeInstanceOf(
      DrmProtectedError,
    );
    expect(lastInitMobiCalledWith).toBeNull();
    expect(lastInitKf8CalledWith).toBeNull();
  });

  it('proceeds when encryption byte is 0 (no DRM)', async () => {
    const buf = mobiBufferWithEncryption(0);
    chaptersMock = [{ id: 'c1', html: '<p>Hello world.</p>' }];
    const out = await parseMobi(buf, { extractorVersion: 1, fileName: 'book.mobi' });
    expect(out.format).toBe('mobi');
    expect(out.chapters).toHaveLength(1);
  });
});

describe('parseMobi — ext routing', () => {
  it('uses initMobiFile for .mobi files', async () => {
    const buf = mobiBufferWithEncryption(0);
    chaptersMock = [{ id: 'c1', html: '<p>x</p>' }];
    await parseMobi(buf, { extractorVersion: 1, fileName: 'book.mobi' });
    expect(lastInitMobiCalledWith).not.toBeNull();
    expect(lastInitKf8CalledWith).toBeNull();
  });

  it('uses initKf8File for .azw3 files', async () => {
    const buf = mobiBufferWithEncryption(0);
    chaptersMock = [{ id: 'c1', html: '<p>x</p>' }];
    await parseMobi(buf, { extractorVersion: 1, fileName: 'book.azw3' });
    expect(lastInitKf8CalledWith).not.toBeNull();
    expect(lastInitMobiCalledWith).toBeNull();
  });

  it('falls back to initMobiFile when no filename is supplied', async () => {
    const buf = mobiBufferWithEncryption(0);
    chaptersMock = [{ id: 'c1', html: '<p>x</p>' }];
    await parseMobi(buf, { extractorVersion: 1 });
    expect(lastInitMobiCalledWith).not.toBeNull();
  });
});

describe('parseMobi — metadata', () => {
  it('returns format: "mobi"', async () => {
    const buf = mobiBufferWithEncryption(0);
    chaptersMock = [{ id: 'c1', html: '<p>body</p>' }];
    const out = await parseMobi(buf, { extractorVersion: 1, fileName: 'book.mobi' });
    expect(out.format).toBe('mobi');
  });

  it('uses the library metadata title when present', async () => {
    const buf = mobiBufferWithEncryption(0);
    metadataMock = { title: 'The Real Title' };
    chaptersMock = [{ id: 'c1', html: '<p>body</p>' }];
    const out = await parseMobi(buf, { extractorVersion: 1, fileName: 'whatever.mobi' });
    expect(out.title).toBe('The Real Title');
  });

  it('falls back to filename-derived metadata when library has no title', async () => {
    const buf = mobiBufferWithEncryption(0);
    chaptersMock = [{ id: 'c1', html: '<p>body</p>' }];
    /* FILENAME_RE in text.ts expects `Author - Series N - Title` (space-N-
       space, not `#N`); see server/src/parsers/text.ts:139. */
    const out = await parseMobi(buf, { extractorVersion: 1,
      fileName: 'Tolkien - Lord of the Rings 2 - The Two Towers.mobi',
    });
    expect(out.title).toBe('The Two Towers');
    expect(out.author).toBe('Tolkien');
    expect(out.series).toBe('Lord of the Rings');
    expect(out.seriesPosition).toBe(2);
  });

  it('exposes the first author from the metadata author array', async () => {
    const buf = mobiBufferWithEncryption(0);
    metadataMock = { title: 'X', author: ['Jane Doe', 'Co Author'] };
    chaptersMock = [{ id: 'c1', html: '<p>body</p>' }];
    const out = await parseMobi(buf, { extractorVersion: 1, fileName: 'x.mobi' });
    expect(out.author).toBe('Jane Doe');
  });
});

describe('parseMobi — chapters', () => {
  it('turns each spine entry into a chapter', async () => {
    const buf = mobiBufferWithEncryption(0);
    chaptersMock = [
      { id: 'c1', html: '<p>First chapter body.</p>' },
      { id: 'c2', html: '<p>Second chapter body.</p>' },
    ];
    const out = await parseMobi(buf, { extractorVersion: 1, fileName: 'x.mobi' });
    expect(out.chapters).toHaveLength(2);
  });

  it('strips HTML tags but keeps visible text', async () => {
    const buf = mobiBufferWithEncryption(0);
    chaptersMock = [{ id: 'c1', html: '<p>The tower stood at the edge of the world.</p>' }];
    const out = await parseMobi(buf, { extractorVersion: 1, fileName: 'x.mobi' });
    const body = out.chapters[0].body;
    expect(body).toContain('The tower stood at the edge of the world.');
    expect(body).not.toContain('<p>');
  });

  it('converts <em> emphasis into [emphatic] audio tags', async () => {
    /* The audio-tag vocabulary uses [emphatic] (not [emphasis]) — see
       server/src/parsers/audio-tags.ts:7. tagHtmlEmphasis emits
       `[emphatic] <body>` form (lead tag, no closing tag). */
    const buf = mobiBufferWithEncryption(0);
    chaptersMock = [{ id: 'c1', html: '<p>She was <em>very</em> tired.</p>' }];
    const out = await parseMobi(buf, { extractorVersion: 1, fileName: 'x.mobi' });
    expect(out.chapters[0].body).toMatch(/\[emphatic\]\s+very/);
  });

  it('uses TOC labels as chapter titles when present', async () => {
    const buf = mobiBufferWithEncryption(0);
    tocMock = [
      { label: 'The Berth at Liverpool', href: 'c1' },
      { label: 'Storm at Sea', href: 'c2' },
    ];
    chaptersMock = [
      { id: 'c1', html: '<p>body 1</p>' },
      { id: 'c2', html: '<p>body 2</p>' },
    ];
    const out = await parseMobi(buf, { extractorVersion: 1, fileName: 'x.mobi' });
    expect(out.chapters.map((c) => c.title)).toEqual([
      'The Berth at Liverpool',
      'Storm at Sea',
    ]);
  });

  it('merges generic TOC label with body <h1> when the heading is descriptive', async () => {
    const buf = mobiBufferWithEncryption(0);
    tocMock = [{ label: 'Chapter 1', href: 'c1' }];
    chaptersMock = [
      { id: 'c1', html: '<h1>The Berth at Liverpool</h1><p>body</p>' },
    ];
    const out = await parseMobi(buf, { extractorVersion: 1, fileName: 'x.mobi' });
    expect(out.chapters[0].title).toBe('Chapter 1 — The Berth at Liverpool');
  });

  it('drops the body <h1> once it is promoted to the title (no duplicate-title audio)', async () => {
    /* The <h1> is spoken by synthesise-chapter's title beat; without this guard
       it ALSO leads the body, so the listener hears the chapter name twice. */
    const buf = mobiBufferWithEncryption(0);
    tocMock = [{ label: 'Chapter 1', href: 'c1' }];
    chaptersMock = [
      { id: 'c1', html: '<h1>The Berth at Liverpool</h1><p>It was a cold morning.</p>' },
    ];
    const out = await parseMobi(buf, { extractorVersion: 1, fileName: 'x.mobi' });
    expect(out.chapters[0].title).toBe('Chapter 1 — The Berth at Liverpool');
    expect(out.chapters[0].body).toBe('It was a cold morning.');
  });

  it('falls back to "Chapter N" when neither TOC nor body heading is present', async () => {
    const buf = mobiBufferWithEncryption(0);
    chaptersMock = [{ id: 'c1', html: '<p>bare body</p>' }];
    const out = await parseMobi(buf, { extractorVersion: 1, fileName: 'x.mobi' });
    expect(out.chapters[0].title).toBe('Chapter 1');
  });

  it('skips spine entries with empty HTML', async () => {
    const buf = mobiBufferWithEncryption(0);
    chaptersMock = [
      { id: 'c1', html: '' },
      { id: 'c2', html: '<p>real body</p>' },
    ];
    const out = await parseMobi(buf, { extractorVersion: 1, fileName: 'x.mobi' });
    expect(out.chapters).toHaveLength(1);
    expect(out.chapters[0].body).toContain('real body');
  });

  it('throws when the spine yields no extractable text', async () => {
    const buf = mobiBufferWithEncryption(0);
    chaptersMock = [{ id: 'c1', html: '' }];
    await expect(parseMobi(buf, { extractorVersion: 1, fileName: 'x.mobi' })).rejects.toThrow(
      /no extractable text/i,
    );
    await expect(parseMobi(buf, { extractorVersion: 1, fileName: 'x.mobi' })).rejects.toBeInstanceOf(
      UnusableMediaError,
    );
  });

  /* #5617: a library failure on unreadable bytes is a 415, not a 500; an fs error is not. */
  it('maps a library RangeError to UnusableMediaError', async () => {
    initErrorMock = new RangeError('Offset is outside the bounds of the DataView');
    const err = await parseMobi(mobiBufferWithEncryption(0), {
      extractorVersion: 1,
      fileName: 'x.mobi',
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnusableMediaError);
    expect((err as Error).message).toBe(
      'This MOBI/AZW3 file could not be read: the file appears to be malformed.',
    );
  });

  it('rethrows a Node fs error (string code) from the library unchanged', async () => {
    const fsErr = Object.assign(new Error('boom'), { code: 'ENOSPC' });
    initErrorMock = fsErr;
    const err = await parseMobi(mobiBufferWithEncryption(0), {
      extractorVersion: 1,
      fileName: 'x.mobi',
    }).catch((e: unknown) => e);
    expect(err).toBe(fsErr);
    expect(err).not.toBeInstanceOf(UnusableMediaError);
  });
});

describe('resolveMobiChapterTitle — titleSynthesized (#3628)', () => {
  it('flags the made-up "Chapter N" when there is no TOC label and no body heading', () => {
    expect(resolveMobiChapterTitle('', null, 4)).toEqual({ title: 'Chapter 4', synthesized: true });
  });

  it('does not flag a generic TOC label such as "Chapter 1"', () => {
    expect(resolveMobiChapterTitle('Chapter 1', null, 1)).toEqual({
      title: 'Chapter 1',
      synthesized: false,
    });
  });

  it('does not flag an empty TOC label that falls back to a body heading', () => {
    expect(resolveMobiChapterTitle('', 'The Berth', 2)).toEqual({
      title: 'The Berth',
      synthesized: false,
    });
  });

  it('does not flag a generic TOC label merged with a descriptive body heading', () => {
    expect(resolveMobiChapterTitle('Chapter 1', 'The Berth', 1)).toEqual({
      title: 'Chapter 1 — The Berth',
      synthesized: false,
    });
  });
});

/* #3628 — call-site wiring: parseMobi must put `titleSynthesized` on a chapter
   whose title it made up. resolveMobiChapterTitle's own tests cannot see a
   dropped spread at the push site. */
describe('parseMobi — titleSynthesized wiring (#3628)', () => {
  it('flags a chapter with no TOC label and no heading, not one with a TOC label', async () => {
    chaptersMock = [
      { id: 'c1', html: '<p>Just some prose.</p>' },
      { id: 'c2', html: '<p>More prose.</p>' },
    ];
    tocMock = [{ label: 'Real Heading', href: 'c2' }];
    const out = await parseMobi(mobiBufferWithEncryption(0), { extractorVersion: 1, fileName: 'book.mobi' });
    expect(out.chapters.map((c) => c.title)).toEqual(['Chapter 1', 'Real Heading']);
    expect(out.chapters[0].titleSynthesized).toBe(true);
    expect('titleSynthesized' in out.chapters[1]).toBe(false);
  });
});

/* #4217 — the extractorVersion option is threaded to stripHtml; version 1 is
   the pre-#4217 extraction: block closers do not break. */
describe('parseMobi — extractorVersion option (#4217)', () => {
  it('extractorVersion: 1 keeps the pre-#4217 body (no break at a block closer)', async () => {
    chaptersMock = [{ id: 'c1', html: '<div>A</div><div>B</div>' }];
    const v1 = await parseMobi(mobiBufferWithEncryption(0), {
      fileName: 'book.mobi',
      extractorVersion: 1,
    });
    expect(v1.chapters).toHaveLength(1);
    expect(v1.chapters[0].body).toBe('AB');
  });
});

/* #4217 MB1. Mutation: call stripHtml at mobi.ts:178 without the version and
   this goes red (the divs glue to `AB`). */
describe('parseMobi — block-closer paragraphs at extractorVersion 2 (#4217)', () => {
  it('MB1: <div>A</div><div>B</div> gives A\n\nB', async () => {
    chaptersMock = [{ id: 'c1', html: '<div>A</div><div>B</div>' }];
    const out = await parseMobi(mobiBufferWithEncryption(0), {
      fileName: 'book.mobi',
      extractorVersion: 2,
    });
    expect(out.chapters[0].body).toBe('A\n\nB');
  });
});

/* #4217 pass 1 -- the version must survive the parseManuscript -> parseMobi
   hop: a layer that drops it extracts at v1 while the book is stamped 2.
   Mutation: remove `extractorVersion` from the MOBI arm of index.ts and the v2
   case goes red (the divs glue to `AB`). */
describe('parseManuscript -- MOBI arm threads extractorVersion (#4217)', () => {
  it('v2 splits on a block closer, v1 does not', async () => {
    /* A real MOBI, not the mock: since #4242 the arm parses in a worker thread,
       which the module mock cannot reach. */
    const buffer = buildMinimalMobi('<html><body><div>A</div><div>B</div></body></html>');
    const run = (extractorVersion: number) =>
      parseManuscript({ buffer, fileName: 'book.mobi', extractorVersion });
    expect((await run(2)).chapters[0].body).toBe('A\n\nB');
    expect((await run(1)).chapters[0].body).toBe('AB');
  });
});

/* #5734: legacy MOBI TOC entries are keyed `filepos:N`; spine ids are '0'.. so
   the join is by byte offset, and ships only at extractor version 4. */
describe('parseMobi - legacy filepos TOC titles (#5734)', () => {
  const ENDS = [100, 200, 300, 400, undefined];
  function spineOf(skip: string[] = []): void {
    chaptersMock = ENDS.map((end, i) => ({
      id: String(i),
      html: skip.includes(String(i)) ? '' : `<p>body ${i}</p>`,
      ...(end !== undefined ? { end } : {}),
    }));
  }
  const run = (v: number) =>
    parseMobi(mobiBufferWithEncryption(0), { extractorVersion: v, fileName: 'x.mobi' });
  const REPRO = [
    { label: 'The Lamp', href: 'filepos:250' },
    { label: 'The Tide', href: 'filepos:350' },
  ];

  it('T1: titles chapters from filepos TOC entries at v4', async () => {
    spineOf();
    tocMock = REPRO;
    const out = await run(4);
    expect(out.chapters.map((c) => c.title)).toEqual([
      'Chapter 1', 'Chapter 2', 'The Lamp', 'The Tide', 'Chapter 5',
    ]);
    expect(out.chapters.map((c) => c.titleSynthesized === true)).toEqual([true, true, false, false, true]);
  });

  it.each([1, 2, 3])('T2: a book pinned to v%i keeps its titles', async (v) => {
    spineOf();
    tocMock = REPRO;
    const out = await run(v);
    expect(out.chapters.map((c) => c.title)).toEqual([
      'Chapter 1', 'Chapter 2', 'Chapter 3', 'Chapter 4', 'Chapter 5',
    ]);
    expect(out.chapters.every((c) => c.titleSynthesized)).toBe(true);
  });

  it('T3: the last chapter is open-ended', async () => {
    spineOf();
    tocMock = [{ label: 'The End', href: 'filepos:999' }];
    const out = await run(4);
    expect(out.chapters[4]?.title).toBe('The End');
  });

  it('T4: boundary, first-wins and children order', async () => {
    spineOf();
    tocMock = [{ label: 'B', href: 'filepos:300' }];
    expect((await run(4)).chapters.map((c) => c.title)).toEqual([
      'Chapter 1', 'Chapter 2', 'Chapter 3', 'B', 'Chapter 5',
    ]);
    tocMock = [
      { label: 'First', href: 'filepos:210' },
      { label: 'Second', href: 'filepos:250' },
    ];
    expect((await run(4)).chapters[2]?.title).toBe('First');
    tocMock = [
      { label: 'Parent', href: 'filepos:250', children: [{ label: 'Inner', href: 'filepos:350' }] },
    ];
    const t = (await run(4)).chapters.map((c) => c.title);
    expect(t[2]).toBe('Parent');
    expect(t[3]).toBe('Inner');
  });

  it('T5: id-keyed hrefs still work and still win at v4', async () => {
    chaptersMock = [{ id: 'c1', html: '<p>x</p>' }];
    tocMock = [{ label: 'A', href: 'c1' }];
    expect((await run(4)).chapters[0]?.title).toBe('A');
    spineOf();
    tocMock = [
      { label: 'ById', href: '2' },
      { label: 'ByPos', href: 'filepos:250' },
    ];
    expect((await run(4)).chapters[2]?.title).toBe('ById');
  });

  it('T6: a skipped chapter does not shift the join', async () => {
    spineOf(['1']);
    tocMock = [{ label: 'The Lamp', href: 'filepos:250' }];
    const out = await run(4);
    expect(out.chapters.map((c) => c.title)).toEqual([
      'Chapter 1', 'The Lamp', 'Chapter 3', 'Chapter 4',
    ]);
  });

  it('T7: unresolvable entries are ignored', async () => {
    chaptersMock = [
      { id: '0', html: '<p>a</p>', end: 100 },
      { id: '1', html: '<p>b</p>', end: 200 },
    ];
    tocMock = [
      { label: 'X', href: 'filepos:' },
      { label: 'Y', href: 'filepos:abc' },
      { label: '', href: 'filepos:50' },
      { label: 'Z', href: 'filepos:500' },
    ];
    expect((await run(4)).chapters.map((c) => c.title)).toEqual(['Chapter 1', 'Chapter 2']);
  });
});

/* #6733 — the label filter and the front-matter mark are for legacy `filepos` labels only. */
describe('parseMobi - labels the filter must not touch (#6733)', () => {
  const run = (fileName: string) =>
    parseMobi(mobiBufferWithEncryption(0), { extractorVersion: 13, fileName });
  const LABELS = ['Contents', '[1]', 'http://example.org/', 'CHAPTER'];

  it.each(['book.mobi', 'book.azw3'])('keeps id-matched labels and sets no mark (%s)', async (fileName) => {
    chaptersMock = LABELS.map((_, i) => ({ id: `c${i}`, html: `<p>body ${i}</p>` }));
    tocMock = LABELS.map((label, i) => ({ label, href: `c${i}` }));
    const out = await run(fileName);
    expect(out.chapters.map((c) => c.title)).toEqual(LABELS);
    expect(out.chapters.filter((c) => 'frontMatterLabel' in c)).toEqual([]);
  });

  it('sets no mark when an id-matched label wins over a dropped contents label', async () => {
    chaptersMock = [{ id: '0', html: '<p>body</p>' }];
    tocMock = [
      { label: 'Contents', href: 'filepos:5' },
      { label: 'The Lamp', href: '0' },
    ];
    const [chapter] = (await run('book.mobi')).chapters;
    expect(chapter.title).toBe('The Lamp');
    expect('frontMatterLabel' in chapter).toBe(false);
  });
});

/* #6245 — the shape a Calibre-made AZW3 hands over (ruby tags intact). Calibre's
   legacy MOBI output has no ruby tags left, so the `.mobi` rows cover a legacy
   file that does keep them. */
describe.each(['book.mobi', 'book.azw3'])('parseMobi — Japanese ruby readings in %s (#6245)', (fileName) => {
  const parse = (extractorVersion: number) =>
    parseMobi(mobiBufferWithEncryption(0), { extractorVersion, fileName });
  const japanese =
    '<h1><ruby>朝<rp>（</rp><rt>あさ</rt><rp>）</rp></ruby>の<ruby>庭<rt>にわ</rt></ruby></h1>' +
    '<p>弟は<ruby>学校<rt>がっこう</rt></ruby>へ歩いた。</p>' +
    '<p>母は<ruby>料<rt>りょう</rt>理<rt>り</rt></ruby>が好きです。</p>';

  it('drops the readings from the title and body at version 9', async () => {
    chaptersMock = [{ id: 'c1', html: japanese }];
    const out = await parse(9);
    expect(out.chapters[0].title).toBe('朝の庭');
    expect(out.chapters[0].body).toBe('弟は学校へ歩いた。\n\n母は料理が好きです。');
  });

  it('takes the readings out of a label that is the heading\'s own text', async () => {
    chaptersMock = [{ id: 'c1', html: japanese }];
    tocMock = [{ label: '朝（あさ）の庭にわ', href: 'c1' }];
    expect((await parse(9)).chapters[0].title).toBe('朝の庭');
    expect((await parse(8)).chapters[0].title).toBe('朝（あさ）の庭にわ');
  });

  it('keeps the readings at version 8', async () => {
    chaptersMock = [{ id: 'c1', html: japanese }];
    const out = await parse(8);
    expect(out.chapters[0].title).toBe('朝 （ あさ ） の 庭 にわ');
    expect(out.chapters[0].body).toBe('弟は学校がっこうへ歩いた。\n\n母は料りょう理りが好きです。');
  });

  it('leaves a Chinese chapter unchanged at version 9', async () => {
    chaptersMock = [{ id: 'c1', html: '<h1>第一章</h1><p>他去<ruby>学校<rt>xué xiào</rt></ruby>。</p>' }];
    const out = await parse(9);
    expect(out.chapters).toEqual((await parse(8)).chapters);
    expect(out.chapters[0].body).toContain('xué xiào');
  });
});
