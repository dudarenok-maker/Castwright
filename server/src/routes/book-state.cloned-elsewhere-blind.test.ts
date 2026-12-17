/* #5426 — `GET /:bookId/state` sets the advisory `clonedElsewhereInSeries`
   badge from `findClonedVoiceIdsAmongMatches`, which now REJECTS with a
   `ScanBlindError` when a library folder cannot be listed (it also gates the
   bulk voice design, which must fail closed). The badge is display-only, so
   this GET stays lenient: it still answers 200 with every badge `false`, and
   it logs the error ITSELF (not just its fixed, path-free `.message`) so the
   folder on `.detail` reaches the server log. */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

vi.mock('./voices.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./voices.js')>()),
  findClonedVoiceIdsAmongMatches: vi.fn(),
}));

const AUTHOR = 'Theodora Vasquez-Lind';
const SERIES = 'The Lantern Coast';
const TITLE = 'Harbour Lights';

let workspaceRoot: string;
let app: Express;
let bookId: string;

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-cloned-elsewhere-blind-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  const { bookStateRouter } = await import('./book-state.js');
  const { makeBookId } = await import('../workspace/paths.js');
  bookId = makeBookId(AUTHOR, SERIES, TITLE);

  const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: `m_${bookId}`,
      title: TITLE,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: false,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
  writeFileSync(
    join(bookDir, '.audiobook', 'cast.json'),
    JSON.stringify({
      characters: [
        { id: 'narrator', name: 'Narrator', voiceId: 'blind-badge-narrator' },
        { id: 'keeper', name: 'Keeper', voiceId: 'blind-badge-keeper' },
      ],
    }),
  );

  app = express();
  app.use(express.json());
  app.use('/api/books', bookStateRouter);
});

afterAll(() => {
  if (workspaceRoot)
    rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GET /:bookId/state — clonedElsewhereInSeries scan cannot see every book (#5426)', () => {
  it('still answers 200, every badge false, and logs the ScanBlindError itself', async () => {
    const voices = await import('./voices.js');
    const { ScanBlindError } = await import('../workspace/scan-blind.js');
    const blind = new ScanBlindError('x');
    vi.mocked(voices.findClonedVoiceIdsAmongMatches).mockRejectedValue(blind);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await request(app).get(`/api/books/${bookId}/state`);

    expect(res.status).toBe(200);
    /* Positive control: the series scan was actually reached. */
    expect(voices.findClonedVoiceIdsAmongMatches).toHaveBeenCalled();
    const characters = res.body.cast.characters as Array<{ clonedElsewhereInSeries: unknown }>;
    expect(characters).toHaveLength(2);
    for (const c of characters) expect(c.clonedElsewhereInSeries).toBe(false);
    /* The error object itself is logged, so its `.detail` (the folder) is too. */
    const logged = warn.mock.calls.some((args) => args.includes(blind));
    expect(logged).toBe(true);
  });
});
