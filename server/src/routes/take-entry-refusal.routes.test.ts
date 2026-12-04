/* #4320 (spec 1503-1526) -- Accept, Reject and restore-unrecorded on a slug whose
   take journals cannot be settled. Real routers and files; `reconcileSlug` is
   made to fail with each class. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

const fault = vi.hoisted(() => ({ reconcile: null as null | (() => Error) }));
vi.mock('./generation.js', () => ({ isGenerationActive: () => false }));
vi.mock('../workspace/chapter-take.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/chapter-take.js')>();
  return {
    ...real,
    reconcileSlug: async (...args: Parameters<typeof real.reconcileSlug>) => {
      if (fault.reconcile) throw fault.reconcile();
      return real.reconcileSlug(...args);
    },
  };
});

const SENTENCE =
  "Some of this chapter's audio files could not be moved into place. Close any other program using the book's folder, and check free disk space and the folder's permissions, then try again.";

let root: string;
let app: Express;
let bookId: string;
let bookDir: string;
let take: typeof import('../workspace/chapter-take.js');
let locks: typeof import('../workspace/file-lock.js');

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'take-entry-refusal-'));
  process.env.WORKSPACE_DIR = root;
  const [{ revisionOpsRouter }, { chapterAudioRouter }, paths] = await Promise.all([
    import('./revision-ops.js'),
    import('./chapter-audio.js'),
    import('../workspace/paths.js'),
  ]);
  take = await import('../workspace/chapter-take.js');
  locks = await import('../workspace/file-lock.js');
  bookId = paths.makeBookId('Entry Author', 'Standalones', 'Entry Book');
  bookDir = join(root, 'books', 'Entry Author', 'Standalones', 'Entry Book');
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  mkdirSync(join(bookDir, 'audio'), { recursive: true });
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: 'm_entry',
      title: 'Entry Book',
      author: 'Entry Author',
      series: 'Standalones',
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [{ id: 1, title: 'Chapter 1', slug: '01-one' }],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  app = express();
  app.use(express.json());
  app.use('/api/books', revisionOpsRouter);
  app.use('/api/books', chapterAudioRouter);
});

const revisions = () => join(bookDir, '.audiobook', 'revisions.json');
const entry = {
  id: 'r1',
  chapterId: 1,
  characterId: 'narrator',
  triggeredBy: 'Narrator voice change',
  playable: true,
  hasPreviousAudio: true,
  segments: [],
  origin: 'server',
};
const seed = (pending: unknown[]) =>
  writeFileSync(
    revisions(),
    JSON.stringify({ schema: 1, fileId: '000000000000001-aaaaaaaa', rev: 3, pending, dismissed: [], acceptedSelections: {}, timeline: {} }),
  );

beforeEach(() => {
  fault.reconcile = null;
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const post = (path: string) => request(app).post(`/api/books/${encodeURIComponent(bookId)}/${path}`).send({});
const ENTRIES = [
  ['accept', 'revisions/r1/accept', true],
  ['reject', 'revisions/r1/reject', true],
  ['restore-unrecorded', 'chapters/1/audio/previous/restore-unrecorded', false],
] as const;

describe.each(ENTRIES)('%s on a slug whose take journals cannot be settled (#4320)', (_name, path, pending) => {
  const run = async (error: () => Error) => {
    seed(pending ? [entry] : []);
    const before = readFileSync(revisions(), 'utf8');
    fault.reconcile = error;
    const res = await post(path);
    expect(readFileSync(revisions(), 'utf8')).toBe(before);
    return res;
  };

  it('answers 409 take_repair_pending for a refused move step', async () => {
    const res = await run(() => new take.TakeMoveStepError('01-one', new Error('EPERM')));
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'take_repair_pending', message: SENTENCE });
  });

  it('answers the curated 500 sentence for a record step', async () => {
    const res = await run(() =>
      Object.assign(new Error(`EROFS: read-only file system, open '${root}'`), { code: 'EROFS', syscall: 'open' }),
    );
    expect(res.status).toBe(500);
    expect(Object.values(res.body)).toContain(locks.FS_PERMANENT_FAILURE_REQUEST_ERROR);
    expect(JSON.stringify(res.body)).not.toContain('take-entry-refusal-');
  });

  it('keeps the conflict sentence', async () => {
    const res = await run(() => new take.TakeJournalConflictError('01-one', 2));
    expect(res.status).toBe(500);
    expect(Object.values(res.body)).toContain(take.TAKE_JOURNAL_CONFLICT_ERROR);
  });
});
