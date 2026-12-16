/* Integration test for POST /api/books/:bookId/cast/tier.
   Sets up a tempdir workspace mirroring the voices.test.ts fixture: two
   books in one series, one book in a different series, all sharing voiceId
   'v_wren'. Verifies the endpoint writes ttsModelKey series-wide and 404s
   for unknown books. */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import express, { type Express } from 'express';
import request from 'supertest';

/* #5426 -- passthrough wrapper so one test can make a directory listing throw
   (an EPERM on a folder the series walk cannot see into). scan-blind.ts binds
   `readdirSync` at its own module load, so a runtime spy could not reach it. */
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readdirSync: vi.fn(actual.readdirSync) };
});

const AUTHOR = 'Vera Castlen';
const SERIES = 'The Iron Shore';
const BOOK_A = 'Book A';
const BOOK_B = 'Book B';
const OTHER_SERIES = 'The Drift';
const OTHER_BOOK = 'Other Book';

let workspaceRoot: string;
let app: Express;
let bookAId: string;
let bookBId: string;

function writeBookOnDisk(
  workspace: string,
  author: string,
  series: string,
  title: string,
  bookId: string,
  characters: object[],
  isStandalone = false,
) {
  const bookDir = join(workspace, 'books', author, series, title);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: `m_${bookId}`,
      title,
      author,
      series,
      seriesPosition: null,
      isStandalone,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
  writeFileSync(join(bookDir, '.audiobook', 'cast.json'), JSON.stringify({ characters }));
  return bookDir;
}

/* #5426 -- make the series walk's STRICT listing of exactly `dirPath` throw an
   fs error with `code`. Only a listing made through `listDirsStrict` (the
   walker in applyTierToCastFiles) is faulted: the route's book lookups
   (peekBook, findAuthorSeriesForBookId) list the same author folder before the
   walk, and failing them would answer 404/500 before the code under test runs.
   `fired()` is the positive control; `undo()` restores the passthrough. */
async function failStrictListingOf(dirPath: string, code: string) {
  const fs = await import('node:fs');
  const real = await vi.importActual<typeof import('node:fs')>('node:fs');
  let fired = false;
  vi.mocked(fs.readdirSync).mockImplementation(((p: string, o: never) => {
    if (String(p) === dirPath && (new Error().stack ?? '').includes('listDirsStrict')) {
      fired = true;
      throw Object.assign(new Error(`${code}: injected listing failure, scandir`), { code });
    }
    return real.readdirSync(p, o);
  }) as unknown as typeof fs.readdirSync);
  return {
    undo: () => {
      vi.mocked(fs.readdirSync).mockImplementation(real.readdirSync);
    },
    fired: () => fired,
  };
}

/* Every cast.json under the workspace, path -> raw bytes. */
async function snapshotCastFiles(root: string): Promise<Map<string, string>> {
  const real = await vi.importActual<typeof import('node:fs')>('node:fs');
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const d of real.readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, d.name);
      if (d.isDirectory()) walk(p);
      else if (d.name === 'cast.json') out.set(p, real.readFileSync(p, 'utf8'));
    }
  };
  walk(root);
  return out;
}

function readCastFromDisk(workspace: string, author: string, series: string, title: string) {
  const path = join(workspace, 'books', author, series, title, '.audiobook', 'cast.json');
  return JSON.parse(readFileSync(path, 'utf8')) as { characters: Array<Record<string, unknown>> };
}

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-cast-tier-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  const [paths, { castTierRouter }] = await Promise.all([
    import('../workspace/paths.js'),
    import('./cast-tier.js'),
  ]);
  bookAId = paths.makeBookId(AUTHOR, SERIES, BOOK_A);
  bookBId = paths.makeBookId(AUTHOR, SERIES, BOOK_B);

  const char = (_bookId: string) => ({
    id: 'char-wren',
    name: 'Wren',
    role: 'protagonist',
    color: 'blue',
    voiceId: 'v_wren',
    gender: 'female',
    ageRange: 'adult',
    attributes: ['Female', 'Adult'],
    lines: 40,
    scenes: 4,
    ttsEngine: 'qwen',
  });

  writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, BOOK_A, bookAId, [char(bookAId)]);
  writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, BOOK_B, bookBId, [char(bookBId)]);
  writeBookOnDisk(
    workspaceRoot,
    AUTHOR,
    OTHER_SERIES,
    OTHER_BOOK,
    paths.makeBookId(AUTHOR, OTHER_SERIES, OTHER_BOOK),
    [char('other')],
  );

  app = express();
  app.use(express.json());
  app.use('/api/books', castTierRouter);
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

describe('POST /api/books/:bookId/cast/tier', () => {
  it('pins the tier series-wide and returns the count', async () => {
    const res = await request(app)
      .post(`/api/books/${bookAId}/cast/tier`)
      .send({ voiceId: 'v_wren', ttsModelKey: 'qwen3-tts-1.7b' });
    expect(res.status).toBe(200);
    /* Both sibling books in the series carry the v_wren character, so the pin
       must propagate to exactly 2 — a `> 0` assertion would pass even if only
       the anchor book were written (a silent propagation regression). */
    expect(res.body.updated).toBe(2);
    const castB = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_B);
    expect(castB.characters[0].ttsModelKey).toBe('qwen3-tts-1.7b');

    /* Cleanup */
    await request(app)
      .post(`/api/books/${bookAId}/cast/tier`)
      .send({ voiceId: 'v_wren', ttsModelKey: null });
  });

  it('does not touch the other-series book', async () => {
    await request(app)
      .post(`/api/books/${bookAId}/cast/tier`)
      .send({ voiceId: 'v_wren', ttsModelKey: 'qwen3-tts-1.7b' });

    const other = readCastFromDisk(workspaceRoot, AUTHOR, OTHER_SERIES, OTHER_BOOK);
    expect(other.characters[0].ttsModelKey).toBeUndefined();

    /* Cleanup */
    await request(app)
      .post(`/api/books/${bookAId}/cast/tier`)
      .send({ voiceId: 'v_wren', ttsModelKey: null });
  });

  it('clears the tier when ttsModelKey is null', async () => {
    await request(app)
      .post(`/api/books/${bookAId}/cast/tier`)
      .send({ voiceId: 'v_wren', ttsModelKey: 'qwen3-tts-1.7b' });
    const res = await request(app)
      .post(`/api/books/${bookAId}/cast/tier`)
      .send({ voiceId: 'v_wren', ttsModelKey: null });
    expect(res.status).toBe(200);
    const castA = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_A);
    expect(castA.characters[0].ttsModelKey).toBeUndefined();
  });

  /* #3711 Task 8 -- every standalone resolves to the same synthetic series, and
     the walker skips standalones, so a standalone pin used to update nothing. */
  it('persists a standalone pin on the anchor book only', async () => {
    const standChar = {
      id: 'char-wren',
      name: 'Wren',
      role: 'protagonist',
      color: 'blue',
      voiceId: 'v_wren',
      gender: 'female',
      ageRange: 'adult',
      attributes: ['Female', 'Adult'],
      lines: 40,
      scenes: 4,
      ttsEngine: 'qwen',
    };
    const paths = await import('../workspace/paths.js');
    const standId = paths.makeBookId(AUTHOR, 'Standalones', 'Solo One');
    writeBookOnDisk(workspaceRoot, AUTHOR, 'Standalones', 'Solo One', standId, [standChar], true);
    writeBookOnDisk(
      workspaceRoot,
      AUTHOR,
      'Standalones',
      'Solo Two',
      paths.makeBookId(AUTHOR, 'Standalones', 'Solo Two'),
      [standChar],
      true,
    );

    const res = await request(app)
      .post(`/api/books/${standId}/cast/tier`)
      .send({ voiceId: 'v_wren', ttsModelKey: 'qwen3-tts-1.7b' });
    expect(res.status).toBe(200);
    expect(res.body.updated).toBe(1);
    expect(
      readCastFromDisk(workspaceRoot, AUTHOR, 'Standalones', 'Solo One').characters[0].ttsModelKey,
    ).toBe('qwen3-tts-1.7b');
    expect(
      readCastFromDisk(workspaceRoot, AUTHOR, 'Standalones', 'Solo Two').characters[0].ttsModelKey,
    ).toBeUndefined();
    // series books sharing the voiceId are untouched too
    expect(
      readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_A).characters[0].ttsModelKey,
    ).toBeUndefined();
  });

  it('400 when voiceId is missing', async () => {
    const res = await request(app)
      .post(`/api/books/${bookAId}/cast/tier`)
      .send({ ttsModelKey: 'qwen3-tts-1.7b' });
    expect(res.status).toBe(400);
  });

  it('400 when ttsModelKey is invalid', async () => {
    const res = await request(app)
      .post(`/api/books/${bookAId}/cast/tier`)
      .send({ voiceId: 'v_wren', ttsModelKey: 'qwen3-tts-0.6b' });
    expect(res.status).toBe(400);
  });

  it('404 when book is unknown', async () => {
    const res = await request(app)
      .post('/api/books/no-such-book/cast/tier')
      .send({ voiceId: 'v_wren', ttsModelKey: 'qwen3-tts-1.7b' });
    expect(res.status).toBe(404);
  });
});

describe('POST /api/books/:bookId/cast/tier -- a library folder it cannot list (#5426)', () => {
  it('answers a path-free retryable 409 for a series book and writes nothing', async () => {
    const { SCAN_BLIND_MESSAGE } = await import('../workspace/scan-blind.js');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const before = await snapshotCastFiles(workspaceRoot);
    expect(before.size).toBeGreaterThanOrEqual(3);
    const { undo, fired } = await failStrictListingOf(join(workspaceRoot, 'books', AUTHOR), 'EPERM');
    let res: request.Response;
    try {
      res = await request(app)
        .post(`/api/books/${bookAId}/cast/tier`)
        .send({ voiceId: 'v_wren', ttsModelKey: 'qwen3-tts-1.7b' });
      /* Positive control: the injected fault was actually reached. */
      expect(fired()).toBe(true);
    } finally {
      undo();
      errSpy.mockRestore();
    }
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: SCAN_BLIND_MESSAGE, code: 'scan_blind' });
    expect(res.text).not.toContain(workspaceRoot);
    expect(res.text).not.toContain(AUTHOR);
    /* Nothing was written: every cast.json is byte-identical. */
    expect(await snapshotCastFiles(workspaceRoot)).toEqual(before);

    /* Retryable: with the folder listable again the same request succeeds. */
    const retry = await request(app)
      .post(`/api/books/${bookAId}/cast/tier`)
      .send({ voiceId: 'v_wren', ttsModelKey: 'qwen3-tts-1.7b' });
    expect(retry.status).toBe(200);
    expect(retry.body.updated).toBeGreaterThanOrEqual(1);
    expect(readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_A).characters[0].ttsModelKey).toBe(
      'qwen3-tts-1.7b',
    );
    expect(readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_B).characters[0].ttsModelKey).toBe(
      'qwen3-tts-1.7b',
    );

    /* Cleanup */
    await request(app)
      .post(`/api/books/${bookAId}/cast/tier`)
      .send({ voiceId: 'v_wren', ttsModelKey: null });
  });

  it('still writes a standalone book with the fault armed (its branch lists nothing)', async () => {
    const paths = await import('../workspace/paths.js');
    const standId = paths.makeBookId(AUTHOR, 'Standalones', 'Solo Blind');
    writeBookOnDisk(workspaceRoot, AUTHOR, 'Standalones', 'Solo Blind', standId, [
      { id: 'char-solo', name: 'Solo', voiceId: 'v_solo_blind', ttsEngine: 'qwen' },
    ], true);
    const { undo } = await failStrictListingOf(join(workspaceRoot, 'books', AUTHOR), 'EPERM');
    let res: request.Response;
    try {
      res = await request(app)
        .post(`/api/books/${standId}/cast/tier`)
        .send({ voiceId: 'v_solo_blind', ttsModelKey: 'qwen3-tts-1.7b' });
    } finally {
      undo();
    }
    expect(res.status).toBe(200);
    expect(res.body.updated).toBe(1);
    expect(
      readCastFromDisk(workspaceRoot, AUTHOR, 'Standalones', 'Solo Blind').characters[0].ttsModelKey,
    ).toBe('qwen3-tts-1.7b');
  });
});
