/* #4217 child 4 — hydrate re-reads an existing book with the extractor version
   its state.json stamp names. An unstamped book (every book in a library today)
   re-reads byte-identically to version 1. */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const bookState: { stamp?: number; file: string } = { file: 'manuscript.epub' };
vi.mock('../workspace/scan.js', () => ({
  findBookByManuscriptId: vi.fn(async () => ({
    bookDir: process.env.TEST_BOOK_DIR,
    state: {
      bookId: 'b1',
      manuscriptId: 'm_extractor_pin',
      title: 'T',
      manuscriptFile: bookState.file,
      createdAt: '2026-01-01T00:00:00.000Z',
      chapters: [{ id: 1, title: 'One' }],
      ...(bookState.stamp !== undefined ? { manuscriptExtractorVersion: bookState.stamp } : {}),
    },
  })),
}));

import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getOrHydrateManuscript, removeManuscript } from './manuscripts.js';
import { parseEpub } from '../parsers/epub.js';
import { extractorVersionOf, MANUSCRIPT_EXTRACTOR_VERSION } from '../parsers/version.js';
import { buildEpub } from '../test-utils/empty-href-epub.js';
import { buildTocMobi, TOC_MOBI_TITLES_LEGACY, TOC_MOBI_TITLES_V4 } from '../test-utils/toc-mobi.js';

const CHAPTER =
  '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title></head><body>' +
  '<div class="p">First para one.</div><div class="p">First para two.</div></body></html>';

/* #5563 shapes: version 3 changed their text, so a book below 3 must not move. */
const EMPHASIS_CHAPTER =
  '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title></head><body>' +
  '<p>She was listening to her<em>, that was the trouble</em>.</p><p>Five.</p></body></html>';
let chapterHtml = CHAPTER;

beforeEach(() => {
  removeManuscript('m_extractor_pin');
  delete bookState.stamp;
  bookState.file = 'manuscript.epub';
  chapterHtml = CHAPTER;
});

async function hydrateMobi(anchors?: [string, string], bodies?: [string, string]) {
  const dir = mkdtempSync(join(tmpdir(), 'extractor-pin-mobi-'));
  process.env.TEST_BOOK_DIR = dir;
  bookState.file = 'manuscript.mobi';
  try {
    writeFileSync(join(dir, 'manuscript.mobi'), buildTocMobi(anchors, bodies));
    return await getOrHydrateManuscript('m_extractor_pin');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    delete process.env.TEST_BOOK_DIR;
  }
}

async function hydrate() {
  const dir = mkdtempSync(join(tmpdir(), 'extractor-pin-'));
  process.env.TEST_BOOK_DIR = dir;
  try {
    const bytes = await buildEpub([chapterHtml]);
    writeFileSync(join(dir, 'manuscript.epub'), bytes);
    const record = await getOrHydrateManuscript('m_extractor_pin');
    return { record, bytes };
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    delete process.env.TEST_BOOK_DIR;
  }
}

describe('hydrateFromDisk — extractor pin', () => {
  it('P1: an unstamped book re-reads byte-identically to version 1', async () => {
    const { record, bytes } = await hydrate();
    const v1 = await parseEpub(bytes, { fileName: 'manuscript.epub', extractorVersion: 1 });
    expect(record).toBeDefined();
    expect(record!.sourceText).toBe(v1.sourceText);
    expect(record!.sourceText).not.toContain('\n\n');
    expect(record!.chapterHints.map((h) => h.body)).toEqual(v1.chapters.map((c) => c.body));
  });

  it('P2: a book stamped 2 re-reads with the version-2 (split) text', async () => {
    bookState.stamp = 2;
    const { record, bytes } = await hydrate();
    const v2 = await parseEpub(bytes, { fileName: 'manuscript.epub', extractorVersion: 2 });
    expect(record!.sourceText).toBe(v2.sourceText);
    expect(record!.sourceText).toContain('\n\n');
  });

  it.each([undefined, 2])(
    'P4: a book stamped %s keeps its pre-#5563 emphasis text on hydrate',
    async (stamp) => {
      if (stamp !== undefined) bookState.stamp = stamp;
      chapterHtml = EMPHASIS_CHAPTER;
      const { record } = await hydrate();
      expect(record!.chapterHints.map((h) => h.body)).toEqual([
        'She was listening to her[emphatic] , that was the trouble.\n\nFive.',
      ]);
    },
  );

  it('P5: a book stamped 3 hydrates with the #5563 emphasis text', async () => {
    bookState.stamp = 3;
    chapterHtml = EMPHASIS_CHAPTER;
    const { record } = await hydrate();
    expect(record!.chapterHints.map((h) => h.body)).toEqual([
      'She was listening to her, [emphatic] that was the trouble.\n\nFive.',
    ]);
  });

  it('P3: extractorVersionOf defaults to 1 and reads the stamp', () => {
    expect(extractorVersionOf({})).toBe(1);
    expect(extractorVersionOf({ manuscriptExtractorVersion: 2 })).toBe(2);
    expect(extractorVersionOf({ manuscriptExtractorVersion: 1 })).toBe(1);
  });
});

describe('hydrateFromDisk - MOBI titles (#5734)', () => {
  it('H1: a book stamped 3 re-reads with its synthesized titles', async () => {
    bookState.stamp = 3;
    const record = await hydrateMobi();
    expect(record!.chapterHints.map((h) => h.title)).toEqual(TOC_MOBI_TITLES_LEGACY);
  });

  it('H2: an unstamped book re-reads with its synthesized titles', async () => {
    const record = await hydrateMobi();
    expect(record!.chapterHints.map((h) => h.title)).toEqual(TOC_MOBI_TITLES_LEGACY);
  });

  it('H3: a book stamped 4 re-reads with the TOC titles', async () => {
    bookState.stamp = 4;
    const record = await hydrateMobi();
    expect(record!.chapterHints.map((h) => h.title)).toEqual(TOC_MOBI_TITLES_V4);
  });

  it('H4: a book stamped 12 keeps a non-title TOC label', async () => {
    bookState.stamp = 12;
    const record = await hydrateMobi(['Contents', 'The Long Tide']);
    expect(record!.chapterHints.map((h) => h.title)).toEqual(['Chapter 1', 'Chapter 2', 'Contents', 'The Long Tide']);
  });

  it('H5: a book stamped with the current version (13) drops it', async () => {
    bookState.stamp = MANUSCRIPT_EXTRACTOR_VERSION;
    const record = await hydrateMobi(['Contents', 'The Long Tide']);
    expect(record!.chapterHints.map((h) => h.title)).toEqual(['Chapter 1', 'Chapter 2', 'Chapter 3', 'The Long Tide']);
  });
});

/* #6733: the re-read excludes a contents page by its mark, as version 12 did by its title. */
describe('hydrateFromDisk — legacy MOBI contents page (#6733)', () => {
  const LINES = '<p>Chapter 1 The Lamp at Dusk</p>'.repeat(60);
  const excludedAt = async (stamp: number, label: string) => {
    bookState.stamp = stamp;
    removeManuscript('m_extractor_pin');
    const record = await hydrateMobi([label, 'The Long Tide'], [LINES, '<p>Chapter B body.</p>']);
    return record!.chapterHints.map((h) => h.excluded === true);
  };

  it.each([12, 13])('a book stamped %i leaves the contents page excluded', async (stamp) => {
    expect(await excludedAt(stamp, 'Contents')).toEqual([false, false, true, false]);
  });

  it('a book stamped 13 does not exclude a page whose URL label was dropped', async () => {
    expect(await excludedAt(13, 'http://example.org/')).toEqual([false, false, false, false]);
  });
});
