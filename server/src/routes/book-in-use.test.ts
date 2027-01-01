/* #6919 step 1 -- every route that looks a book up by id, with its state.json
   held at both looks, at the first look only, with the book missing, and with
   another book's file held. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import { held } from '../test-utils/held-state.js';

vi.mock('../workspace/state-migrate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/state-migrate.js')>();
  const { heldRead } = await import('../test-utils/held-state.js');
  return { ...actual, readStateJsonWithRecovery: heldRead(actual.readStateJsonWithRecovery) };
});
/* The candidate search is the one route here that would reach the network. */
vi.mock('../cover/search.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../cover/search.js')>();
  return { ...actual, aggregateCovers: async () => [] };
});

const SENTENCE =
  "The book's state file could not be read right now (it may be open in another program). Retry in a moment.";

let root: string;
let app: Express;
let paths: typeof import('../workspace/paths.js');

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'audiobook-book-in-use-'));
  process.env.WORKSPACE_DIR = root;
  paths = await import('../workspace/paths.js');
  app = express();
  app.use(express.json());
  /* Sequential imports -- a Promise.all of dynamic imports races vi.mock factories (#2083). */
  app.use('/api/library', (await import('./library-sync-manifest.js')).syncManifestRouter);
  for (const router of [
    (await import('./book-state.js')).bookStateRouter,
    (await import('./backup.js')).backupRouter,
    (await import('./cover.js')).coverRouter,
    (await import('./cast-merge-suggestions.js')).castMergeSuggestionsRouter,
    (await import('./qwen-voice.js')).qwenVoiceRouter,
    (await import('./script-review.js')).scriptReviewRouter,
    (await import('./chapter-audio.js')).chapterAudioRouter,
    (await import('./clip.js')).clipRouter,
    (await import('./export.js')).exportRouter,
  ]) {
    app.use('/api/books', router);
  }
  app.use('/', (await import('./share.js')).sharePublicRouter);
  const revisions = await import('./revisions.js');
  app.use('/api/books', revisions.revisionsRouter);
  app.use('/api', revisions.revisionsBulkRouter);
  app.use('/api/books', (await import('./qa-report.js')).qaReportRouter);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterAll(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

function seed(title: string): { bookId: string; state: string } {
  const bookId = paths.makeBookId('A', 'S', title);
  const dir = join(paths.BOOKS_ROOT, 'A', 'S', title);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(join(dir, 'manuscript.md'), 'Opening prose here.\n');
  writeFileSync(
    paths.stateJsonPath(dir),
    JSON.stringify({
      bookId,
      manuscriptId: `m_${title}`,
      title,
      author: 'A',
      series: 'S',
      seriesPosition: null,
      isStandalone: false,
      manuscriptFile: 'manuscript.md',
      castConfirmed: false,
      chapterTitleParserVersion: 999,
      chapters: [{ id: 1, uuid: 'u1', title: 'Chapter 1', slug: '01-x' }],
      coverGradient: ['#000', '#fff'],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      language: 'en',
    }),
  );
  writeFileSync(paths.castJsonPath(dir), JSON.stringify({ characters: [] }));
  return { bookId, state: paths.stateJsonPath(dir) };
}

let book: { bookId: string; state: string };
let other: { bookId: string; state: string };

beforeEach(() => {
  held.clear();
  rmSync(join(root, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  /* Sorts first, so the walk meets the other book before the wanted one. */
  other = seed('A-other');
  book = seed('Wanted');
  mkdirSync(join(root, '.audiobook'), { recursive: true });
  writeFileSync(
    join(root, '.audiobook', 'share-links.json'),
    JSON.stringify({
      links: {
        ABCDEFGH1234: { bookId: book.bookId, createdAt: '2026-01-01T00:00:00.000Z' },
        ZZZZZZZZZZZZ: { bookId: 'a__s__nobody', createdAt: '2026-01-01T00:00:00.000Z' },
      },
    }),
  );
});

type Route = [name: string, url: (id: string) => string, key?: 'error' | 'message', missing?: number];
const b = (rest: string) => (id: string) => `/api/books/${id}${rest}`;

const ROUTES: Route[] = [
  ['backup list', b('/backups')],
  ['book state', b('/state')],
  ['analysis state', b('/analysis/state')],
  ['dropped quotes', b('/dropped-quotes')],
  ['listen progress', b('/listen-progress')],
  ['cast merge suggestions', b('/cast/merge-suggestions'), 'error', 200],
  ['chapter audio', b('/chapters/1/audio'), 'message'],
  ['previous chapter audio', b('/chapters/1/audio/previous'), 'message'],
  ['chapter audio file', b('/chapters/1/audio.mp3'), 'message'],
  ['previous chapter audio file', b('/chapters/1/audio/previous.mp3'), 'message'],
  ['clip', b('/chapters/1/clip?start=0&duration=5'), 'message'],
  ['cover candidates', b('/cover/candidates')],
  ['cover', b('/cover')],
  ['cover meta', b('/cover/meta')],
  ['export list', b('/exports')],
  ['export job', b('/exports/nope')],
  ['export download', b('/exports/nope/download')],
  ['sync manifest', (id) => `/api/library/sync-manifest?bookId=${id}`],
  ['qa report', b('/qa-report')],
  ['designed persona', b('/cast/nobody/designed-persona')],
  ['revisions', b('/revisions')],
  ['script review state', b('/script-review/state')],
];

/** The share route takes a slug, not a book id. */
const SHARE: Route = ['share link', (id) => `/share/${id === 'a__s__nobody' ? 'ZZZZZZZZZZZZ' : 'ABCDEFGH1234'}`];

/* Listen progress answers a bare `null` when nothing is saved. */
const answerOf = (res: request.Response) => [res.status, res.body?.error, res.body?.message];

describe.each([...ROUTES, SHARE])('%s', (_name, url, key = 'error', missing = 404) => {
  const get = (id = book.bookId) => request(app).get(url(id));

  it('file held at both looks -> 503 with the sentence and no path', async () => {
    held.always.add(book.state);
    const res = await get();
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ [key]: SENTENCE });
    expect(res.headers['cache-control']).toBeUndefined();
    expect(res.headers['content-disposition']).toBeUndefined();
  });

  it('held at the first look only -> the normal answer', async () => {
    const normal = await get();
    held.once.add(book.state);
    const res = await get();
    expect(held.once.size).toBe(0);
    expect(answerOf(res)).toEqual(answerOf(normal));
  });

  it("another book's file held -> the normal answer", async () => {
    const normal = await get();
    held.always.add(other.state);
    const res = await get();
    expect(answerOf(res)).toEqual(answerOf(normal));
  });

  it('a book that is really missing answers as before', async () => {
    const res = await get('a__s__nobody');
    expect(res.status).toBe(missing);
  });

  it("a damaged state.json of another book does not turn a missing book's answer into 503", async () => {
    writeFileSync(other.state, '{ not json');
    const res = await get('a__s__nobody');
    expect(res.status).toBe(missing);
  });
});

describe('the revisions poll over several books', () => {
  it('a held book lands in `errors`, and the others are still answered', async () => {
    held.always.add(book.state);
    const res = await request(app).get(`/api/revisions?bookIds=${book.bookId},${other.bookId}`);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.errors)).toEqual([book.bookId]);
    expect(Object.keys(res.body.byBookId)).toEqual([other.bookId]);
  });

  it('a book held at the first look only is answered like the others', async () => {
    held.once.add(book.state);
    const res = await request(app).get(`/api/revisions?bookIds=${book.bookId},${other.bookId}`);
    expect(res.body.errors).toBeUndefined();
    expect(Object.keys(res.body.byBookId).sort()).toEqual([other.bookId, book.bookId].sort());
  });
});
