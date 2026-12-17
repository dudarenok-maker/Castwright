/* #4320 (spec 1503-1526) -- Accept, Reject and restore-unrecorded on a slug whose
   take journals cannot be settled. Real routers and files; `reconcileSlug` is
   made to fail with each class. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

const fault = vi.hoisted(() => ({
  reconcile: null as null | (() => Error),
  /** A book-journal settling that fails (a relabel journal stuck on a move step). */
  book: null as null | (() => Error),
  result: null as null | { promoted: boolean; restored: boolean },
  /** A side effect the settling has, run before it answers (a replay recording an owed review entry). */
  onReconcile: null as null | (() => void),
}));
vi.mock('./generation.js', () => ({ isGenerationActive: () => false }));
vi.mock('../workspace/chapter-take.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/chapter-take.js')>();
  return {
    ...real,
    reconcileBook: async (...args: Parameters<typeof real.reconcileBook>) => {
      if (fault.book) throw fault.book();
      return real.reconcileBook(...args);
    },
    reconcileSlug: async (...args: Parameters<typeof real.reconcileSlug>) => {
      if (fault.reconcile) throw fault.reconcile();
      fault.onReconcile?.();
      if (fault.result) return fault.result;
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
}, 120_000);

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
  fault.book = null;
  fault.result = null;
  fault.onReconcile = null;
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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

/* PR #5220 pass 2 (A): the settling at entry finished the restore a Reject or a
   restore-unrecorded was about to make (its replay rolled a restore journal
   forward), so there is no previous take left and the answer is that restore's
   success. `reconcileSlug` is made to say so over a chapter with no audio at all. */
describe('a restore the settling at entry finished', () => {
  const restoredAtEntry = { promoted: false, restored: true };

  it('Reject of an entry with no stamps records `rejected` instead of 409 no_previous_audio', async () => {
    seed([entry]);
    fault.result = restoredAtEntry;
    const res = await post('revisions/r1/reject');
    expect(res.status).toBe(200);
    const file = JSON.parse(readFileSync(revisions(), 'utf8')) as { pending: unknown[] };
    expect(file.pending).toEqual([]);
  });

  it('Reject answers no_previous_audio when nothing was restored', async () => {
    seed([entry]);
    fault.result = { promoted: false, restored: false };
    const res = await post('revisions/r1/reject');
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'no_previous_audio' });
  });

  it('restore-unrecorded answers 204 instead of 404 no_previous_audio', async () => {
    seed([]);
    fault.result = restoredAtEntry;
    expect((await post('chapters/1/audio/previous/restore-unrecorded')).status).toBe(204);
  });

  it('restore-unrecorded answers 404 when nothing was restored', async () => {
    seed([]);
    fault.result = { promoted: false, restored: false };
    expect((await post('chapters/1/audio/previous/restore-unrecorded')).status).toBe(404);
  });
});

/* #5034 (found in passing): the settling at entry replays a take journal, which
   can record the pending A/B review entry a `take_details_pending` render still
   owed. restore-unrecorded must look for a pending entry AFTER that, or it
   restores the earlier take under an entry only the recorded reject may resolve. */
describe('restore-unrecorded when the settling at entry records the owed review entry (#5034)', () => {
  const audio = (name: string) => join(bookDir, 'audio', name);
  afterAll(() => {
    for (const n of ['01-one.mp3', '01-one.previous.mp3']) rmSync(audio(n), { force: true });
  });

  it('answers 409 has_revision and does not restore the earlier take', async () => {
    seed([]);
    writeFileSync(audio('01-one.mp3'), Buffer.from('live-take'));
    writeFileSync(audio('01-one.previous.mp3'), Buffer.from('earlier-take'));
    fault.onReconcile = () => seed([entry]);
    const res = await post('chapters/1/audio/previous/restore-unrecorded');
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'has_revision' });
    expect(readFileSync(audio('01-one.mp3'), 'utf8')).toBe('live-take');
    expect(readFileSync(audio('01-one.previous.mp3'), 'utf8')).toBe('earlier-take');
  });

  /* The route hands `hasPendingForChapter` the snapshot it read BEFORE the settling, and a real replay
     stamps state.json (uuid, audioRenderedAt) first and records a STAMPED entry second. Such an entry
     matches no chapter of that snapshot; only `fromRaw`'s re-check against the live state.json finds it. */
  it('answers 409 has_revision for a STAMPED entry the replay records after stamping state.json', async () => {
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const original = readFileSync(statePath, 'utf8');
    try {
      seed([]);
      writeFileSync(audio('01-one.mp3'), Buffer.from('live-take'));
      writeFileSync(audio('01-one.previous.mp3'), Buffer.from('earlier-take'));
      const renderedAt = '2026-12-05T10:00:00.000Z';
      fault.onReconcile = () => {
        const st = JSON.parse(original) as { chapters: Array<Record<string, unknown>> };
        st.chapters[0] = { ...st.chapters[0], uuid: 'chapter-uuid-1', audioRenderedAt: renderedAt };
        writeFileSync(statePath, JSON.stringify(st));
        seed([{ ...entry, chapterUuid: 'chapter-uuid-1', renderedAt, takeId: 'take-1' }]);
      };
      const res = await post('chapters/1/audio/previous/restore-unrecorded');
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: 'has_revision' });
      expect(readFileSync(audio('01-one.mp3'), 'utf8')).toBe('live-take');
      expect(readFileSync(audio('01-one.previous.mp3'), 'utf8')).toBe('earlier-take');
    } finally {
      writeFileSync(statePath, original);
    }
  });
});

/* PR #5429 pass 3: restore-unrecorded runs the book-journal step Accept and Reject run, before it
   acts on a slug a stuck relabel journal still names. Its audio sits in a relabel temp, so without
   the step the restore reads "no earlier take" or restores over what the relabel will land. */
describe('restore-unrecorded on a slug a stuck relabel journal still names', () => {
  const audio = (name: string) => join(bookDir, 'audio', name);
  afterAll(() => {
    for (const n of ['01-one.mp3', '01-one.previous.mp3']) rmSync(audio(n), { force: true });
  });

  it('answers 409 take_repair_pending and moves nothing', async () => {
    seed([]);
    writeFileSync(audio('01-one.mp3'), Buffer.from('live-take'));
    writeFileSync(audio('01-one.previous.mp3'), Buffer.from('earlier-take'));
    fault.book = () => new take.TakeMoveStepError('01-one', new Error('EPERM'));
    const res = await post('chapters/1/audio/previous/restore-unrecorded');
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'take_repair_pending', message: SENTENCE });
    expect(readFileSync(audio('01-one.mp3'), 'utf8')).toBe('live-take');
    expect(readFileSync(audio('01-one.previous.mp3'), 'utf8')).toBe('earlier-take');
  });
});
