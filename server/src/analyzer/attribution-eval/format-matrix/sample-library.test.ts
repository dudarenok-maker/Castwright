import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { buildEpub } from '../../../test-utils/empty-href-epub.js';
import { hasWrappedLines } from '../../wrapped-lines.js';
import {
  buildLibrary,
  epubChapters,
  LibraryManifestSchema,
  quoteStyleOf,
  writeLibrary,
  type LibraryBook,
} from './sample-library.js';

/* Invented text: enough speech and narration for a passage at both lengths. */
const paragraph = (i: number) =>
  `“We have no lamp tonight, and number ${i} is the last,” said Ada, and she looked at the river for a long while before she spoke again.\n` +
  `“Then we row in the dark,” said Bram. He lifted the oar and waited for her to take the tiller, which she did not do at once.`;
const chapter = (from: number, pairs = 30) => ({
  title: `Chapter ${from}`,
  body: Array.from({ length: pairs }, (_, i) => paragraph(from * 100 + i)).join('\n'),
});

const books = (n: number): LibraryBook[] =>
  Array.from({ length: n }, (_, i) => {
    const id = `lib-${String(i + 1).padStart(2, '0')}`;
    return {
      id,
      file: `${id}.epub`,
      title: `Secret Title ${i + 1}`,
      author: `Hidden Author ${i + 1}`,
      genre: 'fantasy',
      decade: '1990s',
      famous: i === 0,
    };
  });
const chaptersOf = async () => [1, 2, 3, 4, 5, 6, 7, 8].map((n) => chapter(n));

const temp = mkdtempSync(join(tmpdir(), 'library-'));
afterAll(() => rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

describe('buildLibrary', () => {
  it('takes 60 passages, at most 3 a book, about a quarter long, the same each time', async () => {
    const one = await buildLibrary(books(24), chaptersOf, 6180);
    const two = await buildLibrary(books(24), chaptersOf, 6180);
    expect(one.passages).toEqual(two.passages);
    expect(one.passages).toHaveLength(60);
    const perBook = new Map<string, number>();
    for (const p of one.passages) perBook.set(p.bookId, (perBook.get(p.bookId) ?? 0) + 1);
    expect(perBook.size).toBe(24);
    expect(Math.max(...perBook.values())).toBe(3);
    expect(one.passages.filter((p) => p.long)).toHaveLength(15);
    for (const p of one.passages) {
      const text = one.texts.get(p.id)!;
      expect(hasWrappedLines(text)).toBe(false);
      expect(p.words).toBeGreaterThan(400);
      expect(p.roster).toBe(p.bookId);
      expect(p.id.startsWith(`${p.bookId}-`)).toBe(true);
    }
  });

  it('refuses fewer than 20 books and two books by one author', async () => {
    await expect(buildLibrary(books(19), chaptersOf, 6180)).rejects.toThrow(/20/);
    const twice = books(21);
    twice[1].author = twice[0].author;
    await expect(buildLibrary(twice, chaptersOf, 6180)).rejects.toThrow(/author/);
  });

  it('takes nothing from the back of a book or from a chapter that is not the story', async () => {
    const marked = async () => [
      { title: 'Acknowledgements', body: chapter(9).body.replaceAll('Ada', 'Frontpage') },
      ...(await chaptersOf()),
      { title: 'Chapter 9', body: chapter(9, 20).body.replaceAll('Ada', 'Nextbook') },
    ];
    const sample = await buildLibrary(books(20), marked, 6180);
    for (const text of sample.texts.values()) {
      expect(text).not.toContain('Frontpage');
      expect(text).not.toContain('Nextbook');
    }
  });

  it('keeps titles, authors and files out of the manifest and in the table', async () => {
    const sample = await buildLibrary(books(20), chaptersOf, 6180);
    const lists = mkdtempSync(join(temp, 'lists-'));
    const corpus = mkdtempSync(join(temp, 'corpus-'));
    writeLibrary(sample, corpus, lists);
    const manifest = readFileSync(join(lists, 'library.json'), 'utf8');
    expect(manifest).not.toMatch(/Secret|Hidden|\.epub|Ada|Bram|river/);
    expect(LibraryManifestSchema.parse(JSON.parse(manifest)).passages).toHaveLength(60);
    const table = readFileSync(join(corpus, 'library', 'table.json'), 'utf8');
    expect(table).toContain('Secret Title 1');
    /* The sample is chosen once. */
    expect(() => writeLibrary(sample, corpus, lists)).toThrow(/exists/);
  });
});

describe('the committed library manifest', () => {
  const path = fileURLToPath(new URL('./library.json', import.meta.url));

  it('holds only ids, tags, hashes and counts', () => {
    expect(existsSync(path)).toBe(true);
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    const { passages } = LibraryManifestSchema.parse(raw);
    expect(passages.length).toBeGreaterThanOrEqual(55);
    expect(new Set(passages.map((p) => p.bookId)).size).toBeGreaterThanOrEqual(20);
  });

  it('is refused with any other field, in a row or in its tags', () => {
    const [row] = JSON.parse(readFileSync(path, 'utf8')).passages;
    const bad = [
      { ...row, title: 'x' },
      { ...row, tags: { ...row.tags, author: 'x' } },
      { ...row, tags: { ...row.tags, genre: 'A Book Title' } },
      { ...row, bookId: 'some-book' },
    ];
    for (const passage of bad) {
      expect(LibraryManifestSchema.safeParse({ passages: [passage] }).success).toBe(false);
    }
    expect(LibraryManifestSchema.safeParse({ passages: [row], note: 'x' }).success).toBe(false);
  });
});

describe('quoteStyleOf', () => {
  it('names the marks around speech', () => {
    expect(quoteStyleOf('“No,” she said. It’s late.')).toBe('curly');
    expect(quoteStyleOf('"No," she said.')).toBe('straight');
    expect(quoteStyleOf('‘No,’ she said. ‘It’s late.’')).toBe('single');
    expect(quoteStyleOf("'No,' she said.")).toBe('single');
    expect(quoteStyleOf('— No, she said.\n— Yes.')).toBe('dash');
  });
});

describe('epubChapters', () => {
  it('reads paragraphs through the app’s EPUB import', async () => {
    const file = join(temp, 'b.epub');
    writeFileSync(
      file,
      await buildEpub([
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>One</h1><p>First\nparagraph.</p><p>Second.</p></body></html>',
      ]),
    );
    const [first] = await epubChapters(file);
    /* As production sees it: nothing is unwrapped on the way. */
    expect(first.body).toContain('First\nparagraph.\n\nSecond.');
  });
});
