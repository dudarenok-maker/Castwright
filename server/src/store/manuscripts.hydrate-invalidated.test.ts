/* #5439 -- a hydrate whose read is invalidated twice in a row (two evictions
   while it reads, e.g. an exclude that evicts a cold record twice) must still
   answer the book's record, never undefined: undefined reads as "Manuscript not
   found on disk" (a 404) to a caller such as a chapter merge. */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const readManuscriptHints = vi.fn();
vi.mock('../workspace/manuscript-hints.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../workspace/manuscript-hints.js')>()),
  readManuscriptHints: (...a: unknown[]) => readManuscriptHints(...a),
}));
vi.mock('../workspace/scan.js', () => ({
  findBookByManuscriptId: vi.fn(async () => ({
    bookDir: process.env.TEST_BOOK_DIR,
    state: {
      bookId: 'b1',
      manuscriptId: 'm_hydrate_inval',
      title: 'T',
      manuscriptFile: 'manuscript.md',
      createdAt: '2026-01-01T00:00:00.000Z',
      chapters: [{ id: 1, title: 'Alpha' }],
    },
  })),
}));

import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getOrHydrateManuscript, getManuscript, removeManuscript } from './manuscripts.js';

beforeEach(() => {
  removeManuscript('m_hydrate_inval');
  readManuscriptHints.mockReset();
});

describe('getOrHydrateManuscript -- invalidated while reading', () => {
  it('answers the record when two reads in a row are invalidated', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hydrate-inval-'));
    process.env.TEST_BOOK_DIR = dir;
    try {
      writeFileSync(join(dir, 'manuscript.md'), '# Book\n\n# Alpha\n\n"Alpha plan is set." Silence followed.\n');
      /* Each of the first two reads is superseded mid-flight by an eviction. */
      readManuscriptHints
        .mockImplementationOnce(async () => {
          removeManuscript('m_hydrate_inval');
          return null;
        })
        .mockImplementationOnce(async () => {
          removeManuscript('m_hydrate_inval');
          return null;
        })
        .mockResolvedValue(null);
      const record = await getOrHydrateManuscript('m_hydrate_inval');
      expect(record?.chapterHints.length).toBe(1);
      expect(getManuscript('m_hydrate_inval')).toBeDefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
      delete process.env.TEST_BOOK_DIR;
    }
  });
});
