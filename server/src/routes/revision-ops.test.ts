/* Plan 285 Task 4 — accept / reject / dismiss (spec §2). Tempdir workspace +
   supertest, like chapter-audio.test.ts. generation.js is mocked (only
   isGenerationActive is needed); atomic-rename.js is wrapped so a test can fail
   the .previous → live rename; the store's two lock-taking entry points are
   wrapped so a test can inject a lock timeout. */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import { spawnSync } from 'node:child_process';

const { busy, failRestore, failMigrate, failStateWrite, failRevisionsWrite, unlinkGate, decodes } = vi.hoisted(() => ({
  busy: { value: false },
  /* Every ffmpeg full decode spawned, by its input path. */
  decodes: [] as string[],
  failRestore: { value: false },
  /* #4339 I6: fail the migration's wrong-extension rename with a path-bearing fs error. */
  failMigrate: { value: false },
  /* #4319 pass 2: fail every state.json read-modify-write (a state-json lock timeout). */
  failStateWrite: { value: false, calls: 0 },
  /* #4321 R6-8: fail the rename that lands a revisions.json write, with a path-bearing fs error. */
  failRevisionsWrite: { value: false },
  /* One-shot gate: the first unlink whose path matches parks until released. */
  unlinkGate: {
    match: null as null | ((p: string) => boolean),
    entered: null as null | (() => void),
    release: null as null | Promise<void>,
  },
}));

vi.mock('./generation.js', () => ({ isGenerationActive: () => busy.value }));
/* `decodeDurationSec` is called from inside its own module, so the decoder seam
   is the ffmpeg process it spawns. */
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const spawn = ((command: string, args: readonly string[], options: object) => {
    if (command === 'ffmpeg' && args.includes('null')) decodes.push(String(args[args.indexOf('-i') + 1]));
    return actual.spawn(command, args, options);
  }) as typeof actual.spawn;
  return { ...actual, spawn, default: { ...actual, spawn } };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    unlink: async (p: Parameters<typeof real.unlink>[0]) => {
      if (unlinkGate.match?.(String(p))) {
        const { entered, release } = unlinkGate;
        unlinkGate.match = null;
        entered?.();
        await release;
      }
      return real.unlink(p);
    },
  };
});
vi.mock('../workspace/file-lock.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/file-lock.js')>();
  return { ...real, withKeyLock: vi.fn(real.withKeyLock) };
});
vi.mock('../workspace/book-state-update.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/book-state-update.js')>();
  return {
    ...real,
    updateStateAtDir: (...args: Parameters<typeof real.updateStateAtDir>) => {
      if (failStateWrite.value) {
        failStateWrite.calls += 1;
        throw new Error('simulated state.json write failure');
      }
      return real.updateStateAtDir(...args);
    },
  };
});
vi.mock('../workspace/atomic-rename.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/atomic-rename.js')>();
  return {
    ...real,
    renameWithRetry: async (src: string, dest: string) => {
      if (failRestore.value && src.endsWith('.previous.mp3')) throw new Error('EBUSY: simulated restore failure');
      if (failRevisionsWrite.value && dest.endsWith('revisions.json')) {
        throw Object.assign(new Error("EPERM: operation not permitted, rename 'C:/SECRET-WORKSPACE/revisions.json'"), {
          code: 'EPERM',
          syscall: 'rename',
          path: 'C:/SECRET-WORKSPACE/revisions.json',
        });
      }
      if (failMigrate.value && src.endsWith('01-one.mp3')) {
        throw Object.assign(new Error("EPERM: operation not permitted, rename 'C:/SECRET-WORKSPACE/01-one.mp3'"), {
          code: 'EPERM',
          syscall: 'rename',
          path: 'C:/SECRET-WORKSPACE/01-one.mp3',
        });
      }
      return real.renameWithRetry(src, dest);
    },
  };
});
vi.mock('../workspace/revisions-store.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/revisions-store.js')>();
  return {
    ...real,
    beginRevisionOp: vi.fn(real.beginRevisionOp),
    dismissDriftId: vi.fn(real.dismissDriftId),
  };
});

/* Plan 286 Task 3 (invariant 8) — a store failure whose message embeds an
   absolute path. Every path-freedom assertion in this file drives one of
   these: an `EISDIR` fixture's message carries no path, so asserting its
   absence would prove nothing. */
const pathError = () =>
  Object.assign(
    new Error("EPERM: operation not permitted, open 'C:\\SECRET-WORKSPACE\\book\\.audiobook\\revisions.json'"),
    { code: 'EPERM' },
  );

const AUTHOR = 'Revision Ops Author';
const SERIES = 'Standalones';
const TITLE = 'Revision Ops Book';
let workspaceRoot: string;
let bookDir: string;
let audioRoot: string;
let revisionsPath: string;
let bookId: string;
let app: Express;

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'revision-ops-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  const { revisionOpsRouter } = await import('./revision-ops.js');
  const { makeBookId } = await import('../workspace/paths.js');
  bookId = makeBookId(AUTHOR, SERIES, TITLE);
  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  audioRoot = join(bookDir, 'audio');
  revisionsPath = join(bookDir, '.audiobook', 'revisions.json');
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: 'm_revision_ops',
      title: TITLE,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [
        { id: 1, title: 'Chapter 1', slug: '01-one' },
        { id: 2, title: 'Chapter 2', slug: '02-two' },
      ],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  app = express();
  app.use(express.json());
  app.use('/api/books', revisionOpsRouter);
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(async () => {
  const { withKeyLock } = await import('../workspace/file-lock.js');
  vi.mocked(withKeyLock).mockClear();
  unlinkGate.match = null;
  busy.value = false;
  failRestore.value = false;
  failMigrate.value = false;
  failStateWrite.value = false;
  failRevisionsWrite.value = false;
  rmSync(audioRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  mkdirSync(audioRoot, { recursive: true });
  rmSync(revisionsPath, { force: true });
});

const FILE_ID = '000000000000001-aaaaaaaa';
function entry(chapterId: number, id: string) {
  return {
    id,
    chapterId,
    characterId: 'narrator',
    triggeredBy: 'Narrator voice change',
    playable: true,
    hasPreviousAudio: true,
    segments: [],
    origin: 'server',
  };
}
/* An entry as a Phase 3 commit records it: it carries both takes' ids. */
function stampedEntry(chapterId: number, id: string) {
  return { ...entry(chapterId, id), takeId: 'bbbbbbbbbbbbbbbb', previousTakeId: 'aaaaaaaaaaaaaaaa' };
}
function seed(pending: unknown[]): void {
  writeFileSync(
    revisionsPath,
    JSON.stringify({ schema: 1, fileId: FILE_ID, rev: 3, pending, dismissed: [], acceptedSelections: {}, timeline: {} }),
  );
}
const disk = () => JSON.parse(readFileSync(revisionsPath, 'utf8'));
const live = (slug = '01-one') => join(audioRoot, `${slug}.mp3`);
const prev = (slug = '01-one') => join(audioRoot, `${slug}.previous.mp3`);
const accept = (id: string, body: object = {}) =>
  request(app).post(`/api/books/${bookId}/revisions/${encodeURIComponent(id)}/accept`).send(body);
const reject = (id: string) => request(app).post(`/api/books/${bookId}/revisions/${encodeURIComponent(id)}/reject`);

describe('POST …/revisions/:revisionId/accept', () => {
  it('deletes .previous, records the outcome, and answers the FULL RevisionsState', async () => {
    writeFileSync(live(), 'LIVE');
    writeFileSync(prev(), 'PREV');
    seed([entry(1, 'r1')]);
    const res = await accept('r1', { selection: { '0': 'B' } });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(
      ['acceptedSelections', 'bookId', 'dismissed', 'fileId', 'pending', 'rev', 'timeline'],
    );
    expect(res.body).toMatchObject({ bookId, fileId: FILE_ID, rev: 4, pending: [] });
    expect(res.body.acceptedSelections).toEqual({ r1: { '0': 'B' } });
    expect(res.body.timeline['1']).toMatchObject([{ id: 'r1', eventKind: 'accepted', reversible: true }]);
    expect(existsSync(prev())).toBe(false);
    expect(readFileSync(live(), 'utf8')).toBe('LIVE');
  });

  it('a retried accept answers 200 with the current state and writes nothing', async () => {
    writeFileSync(live(), 'LIVE');
    writeFileSync(prev(), 'PREV');
    seed([entry(1, 'r1')]);
    await accept('r1');
    const again = await accept('r1');
    expect(again.status).toBe(200);
    expect(again.body.rev).toBe(4);
    expect(again.body.timeline['1']).toHaveLength(1);
  });

  it('two concurrent accepts for one id: both 200, exactly one timeline entry', async () => {
    writeFileSync(live(), 'LIVE');
    writeFileSync(prev(), 'PREV');
    seed([entry(1, 'r1')]);
    const [a, b] = await Promise.all([accept('r1'), accept('r1')]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(disk().timeline['1']).toHaveLength(1);
  });

  it('404 revision_not_found for an unknown id, with the current state', async () => {
    seed([entry(1, 'r1')]);
    const res = await accept('nope');
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: 'revision_not_found', state: { rev: 3 } });
  });

  it('404 for a prototype-polluting id, and nothing is written or polluted', async () => {
    seed([entry(1, 'r1')]);
    for (const id of ['__proto__', 'constructor']) {
      const res = await accept(id, { selection: { '0': 'A' } });
      expect(res.status).toBe(404);
    }
    expect(disk().rev).toBe(3);
    expect(({} as Record<string, unknown>)['0']).toBeUndefined();
  });

  it('400 invalid_selection for a malformed selection; nothing changes', async () => {
    writeFileSync(prev(), 'PREV');
    seed([entry(1, 'r1')]);
    const res = await accept('r1', { selection: { x: 'A' } });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_selection');
    expect(existsSync(prev())).toBe(true);
    expect(disk().rev).toBe(3);
  });

  it('404 book_not_found for an unknown book', async () => {
    const res = await request(app).post('/api/books/nope__nope__nope/revisions/r1/accept').send({});
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('book_not_found');
  });

  /* R3-5 + R6-8 (#4321): the entry's migration promotes the lone previous take
     and drops a stamped entry, so the accept finds it gone and records nothing. */
  it('live gone but .previous exists: the previous take is promoted before the accept, never discarded', async () => {
    writeFileSync(prev(), 'PREV');
    seed([stampedEntry(1, 'r1')]);
    const res = await accept('r1');
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('revision_gone');
    expect(readFileSync(live(), 'utf8')).toBe('PREV');
    expect(existsSync(prev())).toBe(false);
    expect(res.body.state.pending).toEqual([]);
    expect(disk().timeline).toEqual({});
  });

  /* Owner decision 2026-12-05 (PR #5220): a server-written entry with no stamps is
     Accepted with nothing to discard; the promotion does not drop it first. */
  it('live gone but .previous exists: an unstamped server entry is accepted over the promoted take', async () => {
    writeFileSync(prev(), 'PREV');
    seed([entry(1, 'r1')]);
    const res = await accept('r1');
    expect(res.status).toBe(200);
    expect(res.body.timeline['1']).toMatchObject([{ id: 'r1', eventKind: 'accepted' }]);
    expect(readFileSync(live(), 'utf8')).toBe('PREV');
    expect(existsSync(prev())).toBe(false);
    expect(disk().pending).toEqual([]);
  });

  /* R6-8 (#4321): a promotion that still owes its entry drop is replayed first,
     so the accept never acts on the stale entry. */
  it('a promotion whose entry drop keeps failing answers the curated 500 and records nothing', async () => {
    writeFileSync(prev(), 'PREV');
    seed([stampedEntry(1, 'r1')]);
    const before = readFileSync(revisionsPath, 'utf8');
    failRevisionsWrite.value = true;
    const { FS_FAILURE_REQUEST_ERROR } = await import('../workspace/file-lock.js');

    /* The first accept runs the promotion; the second replays its journal. */
    for (const res of [await accept('r1'), await accept('r1')]) {
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: FS_FAILURE_REQUEST_ERROR });
      expect(res.text).not.toContain('SECRET-WORKSPACE');
    }
    expect(readFileSync(live(), 'utf8')).toBe('PREV');
    expect(readFileSync(revisionsPath, 'utf8')).toBe(before);

    failRevisionsWrite.value = false;
    const res = await accept('r1');
    expect(res.status).toBe(409);
    expect(disk().pending).toEqual([]);
    expect(disk().timeline).toEqual({});
  });

  it('proceeds and clears the entry when NEITHER live nor .previous exists', async () => {
    seed([entry(1, 'r1')]);
    const res = await accept('r1');
    expect(res.status).toBe(200);
    expect(res.body.pending).toEqual([]);
  });

  it('drops an entry whose chapter no longer exists and answers 404', async () => {
    seed([entry(9, 'r9')]);
    const res = await accept('r9');
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('revision_not_found');
    expect(disk().pending).toEqual([]);
  });

  it('409 revision_gone when the entry was replaced after step 1; nothing is written into its place', async () => {
    writeFileSync(live(), 'LIVE');
    writeFileSync(prev(), 'PREV');
    seed([entry(1, 'r1')]);
    const store = await import('../workspace/revisions-store.js');
    const real = await vi.importActual<typeof import('../workspace/revisions-store.js')>(
      '../workspace/revisions-store.js',
    );
    /* Interleave at the store: step 1 runs for real, then a newer render's
       upsert lands before the accept's record. */
    vi.mocked(store.beginRevisionOp).mockImplementationOnce(async (dir, chapters, op, id) => {
      const begun = await real.beginRevisionOp(dir, chapters, op, id);
      await real.recordPending(dir, chapters, {
        ...entry(1, 'r-newer'),
        origin: 'server',
      } as Parameters<typeof real.recordPending>[2]);
      return begun;
    });
    const res = await accept('r1');
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('revision_gone');
    expect(res.body.state.pending.map((p: { id: string }) => p.id)).toEqual(['r-newer']);
    expect(res.body.state.timeline).toEqual({});
    expect(disk().timeline).toEqual({});
  });

  it('a lock timeout answers the curated 500 — no lock-key path in the body', async () => {
    const store = await import('../workspace/revisions-store.js');
    const { LockAcquisitionTimeoutError, LOCK_CONTENTION_REQUEST_ERROR } = await import('../workspace/file-lock.js');
    vi.mocked(store.beginRevisionOp).mockRejectedValueOnce(
      new LockAcquisitionTimeoutError('revisions:C:/SECRET-WORKSPACE/book', 10_000),
    );
    seed([entry(1, 'r1')]);
    const res = await accept('r1');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: LOCK_CONTENTION_REQUEST_ERROR });
    expect(res.text).not.toContain('SECRET-WORKSPACE');
  });
});

/* #4321 step 8 (#5100) — Accept chooses its row from the live segments
   (`acceptTake`), and `live_audio_missing` is gone (R4-3). */
describe('POST …/revisions/:revisionId/accept: the live-token table (#4321)', () => {
  const B = 'bbbbbbbbbbbbbbbb';
  const A = 'aaaaaaaaaaaaaaaa';
  const takeEntry = () => ({ ...entry(1, 'r1'), takeId: B, previousTakeId: A, previousRenderedAt: 'T-A' });
  const liveTake = (takeId: string) => {
    writeFileSync(live(), 'LIVE');
    writeFileSync(
      join(audioRoot, '01-one.segments.json'),
      JSON.stringify({ durationSec: 1, synthesizedAt: takeId === A ? 'T-A' : 'T-X', takeId }),
    );
  };

  it('a live previousTakeId converges: 409 revision_gone with the state, the entry removed, `rejected` appended', async () => {
    liveTake(A);
    seed([takeEntry()]);
    const res = await accept('r1');
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('revision_gone');
    expect(res.body.state.pending).toEqual([]);
    expect(res.body.state.timeline['1']).toMatchObject([{ id: 'r1', eventKind: 'rejected' }]);
    expect(disk().pending).toEqual([]);
    expect(readFileSync(live(), 'utf8')).toBe('LIVE');
  });

  it('any other live take answers revision_gone and keeps the entry and the previous take', async () => {
    liveTake('cccccccccccccccc');
    writeFileSync(prev(), 'PREV');
    seed([takeEntry()]);
    const res = await accept('r1');
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('revision_gone');
    expect(disk().pending).toHaveLength(1);
    expect(disk().timeline).toEqual({});
    expect(readFileSync(prev(), 'utf8')).toBe('PREV');
  });

  it('(iii) an unstamped entry over a lost take: the promotion makes the previous take live and `accepted` is recorded', async () => {
    writeFileSync(prev(), 'PREV');
    seed([legacyEntry(1)]);
    const res = await accept('revision:1:narrator');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('live_audio_missing');
    expect(res.body.pending).toEqual([]);
    expect(res.body.timeline['1']).toMatchObject([{ id: 'revision:1:narrator', eventKind: 'accepted' }]);
    expect(disk().pending).toEqual([]);
    expect(readFileSync(live(), 'utf8')).toBe('PREV');
    expect(existsSync(prev())).toBe(false);
  });

  it('a failed record answers the curated 500, and the retry replays it into a 200', async () => {
    writeFileSync(live(), 'LIVE');
    writeFileSync(prev(), 'PREV');
    seed([entry(1, 'r1')]);
    failRevisionsWrite.value = true;
    const failed = await accept('r1', { selection: { '0': 'B' } });
    const { FS_FAILURE_REQUEST_ERROR } = await import('../workspace/file-lock.js');
    expect(failed.status).toBe(500);
    expect(failed.body).toEqual({ error: FS_FAILURE_REQUEST_ERROR });
    expect(failed.text).not.toContain('SECRET-WORKSPACE');
    expect(disk().pending).toHaveLength(1);

    failRevisionsWrite.value = false;
    const retried = await accept('r1');
    expect(retried.status).toBe(200);
    expect(retried.body.pending).toEqual([]);
    expect(retried.body.timeline['1']).toMatchObject([{ id: 'r1', eventKind: 'accepted' }]);
    expect(retried.body.acceptedSelections).toEqual({ r1: { '0': 'B' } });
    expect(existsSync(prev())).toBe(false);
  });
});

/* #3400 pass 2 — every pending entry in production today is a LEGACY one
   (client-written: no `origin`), which normalisation keeps only while
   `.previous.mp3` exists. The op's own audio step consumes `.previous`, so
   step 3 must still find the entry (by id, in the stored list). */
function legacyEntry(chapterId: number) {
  const { origin: _origin, ...rest } = entry(chapterId, `revision:${chapterId}:narrator`);
  return rest;
}
describe('legacy (origin-less) pending entries commit like server ones (#3400)', () => {
  const LEGACY_ID = 'revision:1:narrator';

  it('accept: 200, timeline entry recorded, entry removed', async () => {
    writeFileSync(live(), 'LIVE');
    writeFileSync(prev(), 'PREV');
    seed([legacyEntry(1)]);
    const res = await accept(LEGACY_ID);
    expect(res.status).toBe(200);
    expect(res.body.pending).toEqual([]);
    expect(res.body.timeline['1']).toMatchObject([{ id: LEGACY_ID, eventKind: 'accepted' }]);
    expect(disk().pending).toEqual([]);
    expect(existsSync(prev())).toBe(false);
  });

  it('reject: 200, live is PREV, outcome recorded, entry removed', async () => {
    writeFileSync(live(), 'LIVE');
    writeFileSync(prev(), 'PREV');
    seed([legacyEntry(1)]);
    const res = await reject(LEGACY_ID);
    expect(res.status).toBe(200);
    expect(readFileSync(live(), 'utf8')).toBe('PREV');
    expect(res.body.timeline['1']).toMatchObject([{ id: LEGACY_ID, eventKind: 'rejected' }]);
    expect(disk().pending).toEqual([]);
  });

  it('a retried legacy accept answers 200 already-done, not 404', async () => {
    writeFileSync(live(), 'LIVE');
    writeFileSync(prev(), 'PREV');
    seed([legacyEntry(1)]);
    await accept(LEGACY_ID);
    const again = await accept(LEGACY_ID);
    expect(again.status).toBe(200);
    expect(again.body.timeline['1']).toHaveLength(1);
  });

  it('plan 286 (OD20) — a stuck legacy entry (playable:false) is rejected: the kept take returns and the outcome is recorded', async () => {
    writeFileSync(live(), 'LIVE');
    writeFileSync(prev(), 'PREV');
    seed([{ ...legacyEntry(1), playable: false }]);
    const res = await reject(LEGACY_ID);
    expect(res.status).toBe(200);
    expect(readFileSync(live(), 'utf8')).toBe('PREV');
    expect(res.body.timeline['1']).toMatchObject([{ id: LEGACY_ID, eventKind: 'rejected' }]);
    expect(disk().pending).toEqual([]);
  });
});

describe('POST …/revisions/:revisionId/reject', () => {
  it('restores .previous over live and records `rejected`', async () => {
    writeFileSync(live(), 'LIVE');
    writeFileSync(prev(), 'PREV');
    seed([entry(1, 'r1')]);
    const res = await reject('r1');
    expect(res.status).toBe(200);
    expect(readFileSync(live(), 'utf8')).toBe('PREV');
    expect(existsSync(prev())).toBe(false);
    expect(res.body.pending).toEqual([]);
    expect(res.body.timeline['1']).toMatchObject([{ id: 'r1', eventKind: 'rejected' }]);
  });

  it('409 chapter_busy during generation; audio and JSON untouched', async () => {
    writeFileSync(live(), 'LIVE');
    writeFileSync(prev(), 'PREV');
    seed([entry(1, 'r1')]);
    busy.value = true;
    const res = await reject('r1');
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'chapter_busy', state: { rev: 3 } });
    expect(readFileSync(live(), 'utf8')).toBe('LIVE');
    expect(readFileSync(prev(), 'utf8')).toBe('PREV');
    expect(disk().rev).toBe(3);
  });

  /* PR #5220: the entry's promotion has already brought the previous take back,
     which is what Reject asks for; answering no_previous_audio would report a
     failure over a restore that happened. */
  it('an unstamped entry over a lost live take: the promotion restores the previous take and `rejected` is recorded', async () => {
    writeFileSync(prev(), 'PREV');
    seed([entry(1, 'r1')]);
    const res = await reject('r1');
    expect(res.status).toBe(200);
    expect(res.body.timeline['1']).toMatchObject([{ id: 'r1', eventKind: 'rejected' }]);
    expect(readFileSync(live(), 'utf8')).toBe('PREV');
    expect(existsSync(prev())).toBe(false);
    expect(disk().pending).toEqual([]);
  });

  it('409 no_previous_audio when nothing is preserved; JSON untouched', async () => {
    writeFileSync(live(), 'LIVE');
    seed([entry(1, 'r1')]);
    const res = await reject('r1');
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('no_previous_audio');
    expect(disk().rev).toBe(3);
  });

  /* H1 (#4321): a restore that cannot finish rolls back, so both takes stand. */
  it('restore throws → 500 restore_failed with both takes where they were; the retry restores', async () => {
    writeFileSync(live(), 'LIVE');
    writeFileSync(prev(), 'PREV');
    seed([entry(1, 'r1')]);
    failRestore.value = true;
    const failed = await reject('r1');
    expect(failed.status).toBe(500);
    expect(failed.body.error).toBe('restore_failed');
    expect(disk().rev).toBe(3);
    expect(readFileSync(live(), 'utf8')).toBe('LIVE');
    expect(readFileSync(prev(), 'utf8')).toBe('PREV');

    failRestore.value = false;
    const retried = await reject('r1');
    expect(retried.status).toBe(200);
    expect(readFileSync(live(), 'utf8')).toBe('PREV');
    expect(existsSync(prev())).toBe(false);
  });

  it('an `accepted` timeline entry is not a reject outcome: 404 after an accept', async () => {
    writeFileSync(live(), 'LIVE');
    writeFileSync(prev(), 'PREV');
    seed([entry(1, 'r1')]);
    await accept('r1');
    const res = await reject('r1');
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('revision_not_found');
  });

  it('a lock timeout answers the curated 500', async () => {
    const store = await import('../workspace/revisions-store.js');
    const { LockAcquisitionTimeoutError, LOCK_CONTENTION_REQUEST_ERROR } = await import('../workspace/file-lock.js');
    vi.mocked(store.beginRevisionOp).mockRejectedValueOnce(
      new LockAcquisitionTimeoutError('revisions:C:/SECRET-WORKSPACE/book', 10_000),
    );
    seed([entry(1, 'r1')]);
    const res = await reject('r1');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: LOCK_CONTENTION_REQUEST_ERROR });
  });
});

/* OD7 (#4324) — an export reads the live audio, so Reject (which replaces it)
   is refused while one is registered. Accept renames only the previous take
   away and stays allowed. Jobs are registered the real way, `runBookJob`. */
describe('POST …/revisions/:revisionId while a long job is registered (OD7, #4324)', () => {
  async function holdJob(kind: 'export' | 'render') {
    const { runBookJob } = await import('../workspace/book-jobs.js');
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const reg = await runBookJob(bookId, kind, () => gate);
    if (typeof reg === 'symbol') throw new Error('test setup: book not found');
    return async () => {
      open();
      await reg.done;
    };
  }
  function seedPair() {
    writeFileSync(live(), 'LIVE');
    writeFileSync(prev(), 'PREV');
    seed([entry(1, 'r1')]);
  }

  it('Reject answers 409 book_busy during an export; audio and JSON untouched', async () => {
    seedPair();
    const before = readFileSync(revisionsPath, 'utf8');
    const finish = await holdJob('export');
    try {
      const res = await reject('r1');
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        error: 'book_busy',
        code: 'book_busy',
        message: 'This book is busy (exporting). Wait for it to finish, then bring back the original take.',
        state: { rev: 3 },
      });
      expect(readFileSync(live(), 'utf8')).toBe('LIVE');
      expect(readFileSync(prev(), 'utf8')).toBe('PREV');
      expect(readFileSync(revisionsPath, 'utf8')).toBe(before);
    } finally {
      await finish();
    }
  });

  it('Accept is not refused during an export', async () => {
    seedPair();
    const finish = await holdJob('export');
    try {
      const res = await accept('r1');
      expect(res.status).toBe(200);
      expect(readFileSync(live(), 'utf8')).toBe('LIVE');
      expect(existsSync(prev())).toBe(false);
    } finally {
      await finish();
    }
  });

  it('a registered render job does not change Reject: it restores', async () => {
    seedPair();
    const finish = await holdJob('render');
    try {
      const res = await reject('r1');
      expect(res.status).toBe(200);
      expect(readFileSync(live(), 'utf8')).toBe('PREV');
    } finally {
      await finish();
    }
  });
});

/* #3400 review pass 1 — accept/reject are serialised per chapter across steps
   its steps. Park the FIRST op's slow unlink, fire the opposing op, let the parked op
   finish: the second op must see the first one's outcome, never act on a
   half-moved pair. */
function parkUnlink(match: (p: string) => boolean) {
  let entered!: () => void;
  let release!: () => void;
  const hit = new Promise<void>((r) => (entered = r));
  unlinkGate.release = new Promise<void>((r) => (release = r));
  unlinkGate.entered = entered;
  unlinkGate.match = match;
  return { hit, release };
}
/* Resolves once a SECOND op has called withKeyLock for a `book-op:` key —
   i.e. it has queued behind the parked first one (withKeyLock registers its
   place synchronously on call). The whole op holds the book's book-op lock, so
   a second op on the same book queues THERE. Deterministic: no sleep. */
async function secondOpQueued() {
  const { withKeyLock } = await import('../workspace/file-lock.js');
  await vi.waitFor(() => {
    const opCalls = vi.mocked(withKeyLock).mock.calls.filter(([k]) => String(k).startsWith('book-op:'));
    expect(opCalls.length).toBeGreaterThanOrEqual(2);
  });
}

/* A reject's unlink of the live take it discarded, after its renames and stamp. */
const isLiveDiscard = (p: string) => /01-one\.discard-[a-z2-7]{16}\.live\.mp3$/.test(p);

describe('accept / reject on one chapter are serialised (#3400)', () => {
  it('reject mid-restore, then accept: accept answers 404 after the reject lands; the restored take survives; one timeline entry', async () => {
    writeFileSync(live(), 'LIVE');
    writeFileSync(prev(), 'PREV');
    seed([entry(1, 'r1')]);
    const gate = parkUnlink(isLiveDiscard);
    const rejecting = reject('r1').then((r) => r);
    await gate.hit;
    const accepting = accept('r1').then((r) => r);
    try {
      await secondOpQueued();
    } finally {
      gate.release();
    }
    const [rej, acc] = await Promise.all([rejecting, accepting]);
    expect(rej.status).toBe(200);
    expect(acc.status).toBe(404);
    expect(acc.body.error).toBe('revision_not_found');
    expect(readFileSync(live(), 'utf8')).toBe('PREV');
    expect(existsSync(prev())).toBe(false);
    expect(disk().timeline['1']).toMatchObject([{ id: 'r1', eventKind: 'rejected' }]);
  });

  it('accept mid-delete, then reject: reject answers 404 after the accept lands; live survives; one timeline entry', async () => {
    writeFileSync(live(), 'LIVE');
    writeFileSync(prev(), 'PREV');
    seed([entry(1, 'r1')]);
    const gate = parkUnlink((p) => /01-one\.discard-[a-z2-7]{16}\.prev\.mp3$/.test(p));
    const accepting = accept('r1').then((r) => r);
    await gate.hit;
    const rejecting = reject('r1').then((r) => r);
    try {
      await secondOpQueued();
    } finally {
      gate.release();
    }
    const [acc, rej] = await Promise.all([accepting, rejecting]);
    expect(acc.status).toBe(200);
    expect(rej.status).toBe(404);
    expect(readFileSync(live(), 'utf8')).toBe('LIVE');
    expect(existsSync(prev())).toBe(false);
    expect(disk().timeline['1']).toMatchObject([{ id: 'r1', eventKind: 'accepted' }]);
  });

  it('two concurrent rejects for one id: both 200, live is the restored take, one timeline entry', async () => {
    writeFileSync(live(), 'LIVE');
    writeFileSync(prev(), 'PREV');
    seed([entry(1, 'r1')]);
    const gate = parkUnlink(isLiveDiscard);
    const first = reject('r1').then((r) => r);
    await gate.hit;
    const second = reject('r1').then((r) => r);
    try {
      await secondOpQueued();
    } finally {
      gate.release();
    }
    const [a, b] = await Promise.all([first, second]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(readFileSync(live(), 'utf8')).toBe('PREV');
    expect(disk().timeline['1']).toMatchObject([{ id: 'r1', eventKind: 'rejected' }]);
  });

  it.each([
    ['reject', 'accept'],
    ['accept', 'reject'],
  ] as const)('%s then %s: the second op does not start until the first has left its audio step', async (firstOp, secondOp) => {
    writeFileSync(live(), 'LIVE');
    writeFileSync(prev(), 'PREV');
    seed([entry(1, 'r1')]);
    const store = await import('../workspace/revisions-store.js');
    const fileLock = await import('../workspace/file-lock.js');
    const real = await vi.importActual<typeof import('../workspace/revisions-store.js')>(
      '../workspace/revisions-store.js',
    );
    const events: string[] = [];
    vi.mocked(store.beginRevisionOp).mockImplementation(async (dir, chapters, op, id) => {
      events.push(`${op} entered`);
      return real.beginRevisionOp(dir, chapters, op, id);
    });
    const gate = parkUnlink(
      firstOp === 'reject' ? isLiveDiscard : (p) => /01-one\.discard-[a-z2-7]{16}\.prev\.mp3$/.test(p),
    );
    const run = (op: 'accept' | 'reject') => (op === 'accept' ? accept('r1') : reject('r1')).then((r) => r);
    try {
      const first = run(firstOp);
      /* Fail with the answer, not a test timeout, if the op never gets there. */
      await Promise.race([
        gate.hit,
        first.then((r) => {
          throw new Error(`${firstOp} answered ${r.status} without reaching its audio step`);
        }),
      ]);
      const second = run(secondOp);
      try {
        /* Either the second op is queued behind the first one's book-op, or it
           got in beside it — which the order below then shows. */
        await vi.waitFor(() =>
          expect(fileLock.__keyWaitersForTest(`book-op:${bookId}`) >= 1 || events.length >= 2).toBe(true),
        );
        events.push(`${firstOp} released`);
      } finally {
        gate.release();
      }
      await Promise.all([first, second]);
      expect(events).toEqual([`${firstOp} entered`, `${firstOp} released`, `${secondOp} entered`]);
    } finally {
      vi.mocked(store.beginRevisionOp).mockImplementation(real.beginRevisionOp);
    }
  });

  it.each(['accept', 'reject'] as const)('%s: the entry is read once, inside the book-op span, so one recorded just before that read is acted on', async (op) => {
    writeFileSync(live(), 'LIVE');
    writeFileSync(prev(), 'PREV');
    seed([]);
    const store = await import('../workspace/revisions-store.js');
    const real = await vi.importActual<typeof import('../workspace/revisions-store.js')>(
      '../workspace/revisions-store.js',
    );
    vi.mocked(store.beginRevisionOp).mockClear();
    vi.mocked(store.beginRevisionOp).mockImplementationOnce(async (dir, chapters, op, id) => {
      await real.recordPending(dir, chapters, entry(1, 'r1') as Parameters<typeof real.recordPending>[2]);
      return real.beginRevisionOp(dir, chapters, op, id);
    });
    const res = await (op === 'accept' ? accept('r1') : reject('r1'));
    expect(res.status).toBe(200);
    expect(res.body.timeline['1']).toMatchObject([{ id: 'r1', eventKind: op === 'accept' ? 'accepted' : 'rejected' }]);
    expect(store.beginRevisionOp).toHaveBeenCalledTimes(1);
  });

  it('ops on DIFFERENT chapters of one book now serialise on book-op (#3711) and both land', async () => {
    writeFileSync(live(), 'LIVE');
    writeFileSync(prev(), 'PREV');
    writeFileSync(live('02-two'), 'LIVE2');
    writeFileSync(prev('02-two'), 'PREV2');
    seed([entry(1, 'r1'), entry(2, 'r2')]);
    const gate = parkUnlink(isLiveDiscard);
    const parked = reject('r1').then((r) => r);
    await gate.hit;
    const other = reject('r2').then((r) => r);
    try {
      await secondOpQueued();
    } finally {
      gate.release();
    }
    expect((await other).status).toBe(200);
    expect(readFileSync(live('02-two'), 'utf8')).toBe('PREV2');
    expect((await parked).status).toBe(200);
  });

  it.each(['accept', 'reject'] as const)('%s: a book-op lock timeout answers the curated 500 — no key or path in the body', async (op) => {
    const { LockAcquisitionTimeoutError, LOCK_CONTENTION_REQUEST_ERROR } = await import('../workspace/file-lock.js');
    const { withKeyLock } = await import('../workspace/file-lock.js');
    vi.mocked(withKeyLock).mockClear();
    vi.mocked(withKeyLock).mockRejectedValueOnce(
      new LockAcquisitionTimeoutError('book-op:C:/SECRET-WORKSPACE/book', 10_000),
    );
    seed([entry(1, 'r1')]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await (op === 'accept' ? accept('r1') : reject('r1'));
      expect(vi.mocked(withKeyLock).mock.calls[0][0]).toBe(`book-op:${bookId}`);
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: LOCK_CONTENTION_REQUEST_ERROR });
      expect(res.text).not.toContain('SECRET-WORKSPACE');
      expect(disk().rev).toBe(3);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });
});

describe('POST …/drift/:driftId/dismiss', () => {
  const dismiss = (id: string, book = bookId) =>
    request(app).post(`/api/books/${book}/drift/${encodeURIComponent(id)}/dismiss`);

  it('adds the id and answers the full state; a repeat writes nothing', async () => {
    seed([]);
    const first = await dismiss('drift:b:1:narrator:voice');
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ bookId, rev: 4, dismissed: ['drift:b:1:narrator:voice'] });
    const again = await dismiss('drift:b:1:narrator:voice');
    expect(again.body.rev).toBe(4);
  });

  it('404 for an unknown book', async () => {
    const res = await dismiss('x', 'nope__nope__nope');
    expect(res.status).toBe(404);
  });

  it('a lock timeout answers the curated 500', async () => {
    const store = await import('../workspace/revisions-store.js');
    const { LockAcquisitionTimeoutError, LOCK_CONTENTION_REQUEST_ERROR } = await import('../workspace/file-lock.js');
    vi.mocked(store.dismissDriftId).mockRejectedValueOnce(
      new LockAcquisitionTimeoutError('revisions:C:/SECRET-WORKSPACE/book', 10_000),
    );
    const res = await dismiss('x');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: LOCK_CONTENTION_REQUEST_ERROR });
  });
});

describe('unexpected failures answer fixed sentences (plan 286, invariant 8)', () => {
  /* All three sites pass `(e as Error).message || '<fallback>'` to
     requestFailureMessage, which keeps any non-lock message verbatim — so a
     filesystem error's text (its absolute workspace path included) would reach
     the client body. Each now answers its own fixed sentence instead; the raw
     error still goes to the log. */
  it.each([
    ['accept', 'begin', () => accept('r1'), 'Failed to accept revision.'],
    ['reject', 'begin', () => reject('r1'), 'Failed to reject revision.'],
    ['dismiss', 'dismiss', () => request(app).post(`/api/books/${bookId}/drift/d1/dismiss`), 'Failed to dismiss drift.'],
  ] as const)('%s', async (_n, which, call, text) => {
    const store = await import('../workspace/revisions-store.js');
    if (which === 'begin') vi.mocked(store.beginRevisionOp).mockRejectedValueOnce(pathError());
    else vi.mocked(store.dismissDriftId).mockRejectedValueOnce(pathError());
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await call();
    err.mockRestore();
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: text });
    expect(res.text).not.toContain('SECRET-WORKSPACE');
  });
});

/* #4339 — lazy migration (reconcileSlug) at Accept and Reject. */
const M4A_BYTES = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A '), Buffer.alloc(16)]);
const MP3_BYTES = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(32)]);
/* A real mp3: a legacy-reject chapter's live audio is full-decoded and compared with its
   segments' `durationSec` before step 5 stamps it, so a stub never reaches the write. */
function writeRealMp3(path: string, sec: number): void {
  const r = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=180:duration=${sec}`, '-ar', '8000', '-ac', '1', '-b:a', '16k', path],
    { windowsHide: true },
  );
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${String(r.stderr)}`);
}
const statePath = () => join(bookDir, '.audiobook', 'state.json');
function patchChapter(patch: Record<string, unknown>): void {
  const st = JSON.parse(readFileSync(statePath(), 'utf8'));
  st.chapters[0] = { ...st.chapters[0], ...patch };
  writeFileSync(statePath(), JSON.stringify(st));
}
const chapterNow = () => JSON.parse(readFileSync(statePath(), 'utf8')).chapters[0] as Record<string, unknown>;
const seg = (slug = '01-one') => join(audioRoot, `${slug}.segments.json`);
const prevSeg = (slug = '01-one') => join(audioRoot, `${slug}.previous.segments.json`);

describe('lazy migration at Accept / Reject (#4339)', () => {
  it('I4: Reject on a legacy chapter mints an id into .previous.segments.json and stamps state.json from the restored take, never the one it deletes', async () => {
    patchChapter({ audioRenderedAt: 'T-A', duration: '00:10', audioQa: { score: 0.9 } });
    writeFileSync(live(), MP3_BYTES);
    writeFileSync(seg(), JSON.stringify({ durationSec: 20, synthesizedAt: 'T-B' }));
    writeFileSync(prev(), MP3_BYTES);
    writeFileSync(prevSeg(), JSON.stringify({ durationSec: 9, synthesizedAt: 'T-A' }));
    seed([entry(1, 'r1')]);

    const res = await reject('r1');

    expect(res.status).toBe(200);
    /* The restored (previous) take is now live and carries a minted id. */
    const restored = JSON.parse(readFileSync(seg(), 'utf8'));
    expect(restored.synthesizedAt).toBe('T-A');
    expect(restored.takeId).toMatch(/^[a-z2-7]{16}$/);
    expect(existsSync(prevSeg())).toBe(false);
    const ch = chapterNow();
    expect(ch.audioRenderedAt).toBe('T-A');
    expect(ch).not.toHaveProperty('audioQa');
    expect(ch.duration).toBe('00:09');
    expect(ch.audioTakeId).toBe(restored.takeId);
  });

  it('Reject stamps audioTakeId from the restored take: state never names the take it just deleted', async () => {
    patchChapter({ audioRenderedAt: 'T-B', duration: '00:20', audioTakeId: 'bbbbbbbbbbbbbbbb' });
    writeFileSync(live(), MP3_BYTES);
    writeFileSync(seg(), JSON.stringify({ durationSec: 20, synthesizedAt: 'T-B', takeId: 'bbbbbbbbbbbbbbbb' }));
    writeFileSync(prev(), MP3_BYTES);
    writeFileSync(prevSeg(), JSON.stringify({ durationSec: 9, synthesizedAt: 'T-A', takeId: 'aaaaaaaaaaaaaaaa' }));
    seed([entry(1, 'r1')]);

    const res = await reject('r1');

    expect(res.status).toBe(200);
    expect(JSON.parse(readFileSync(seg(), 'utf8')).takeId).toBe('aaaaaaaaaaaaaaaa');
    expect(chapterNow().audioTakeId).toBe('aaaaaaaaaaaaaaaa');
  });

  /* R3-5 (#4321): the migration promotes and stamps, so the reject's own restore
     finds no previous take; the take is back all the same, so `rejected` is
     recorded (PR #5220). */
  it('Reject in the orphan-segments shape (no live audio): the migration restores the previous take and stamps it', async () => {
    patchChapter({ audioRenderedAt: 'T-A', duration: '0:12', audioQa: { score: 0.9 } });
    writeFileSync(seg(), JSON.stringify({ durationSec: 20, synthesizedAt: 'T-B' }));
    writeFileSync(prev(), MP3_BYTES);
    writeFileSync(prevSeg(), JSON.stringify({ durationSec: 12, synthesizedAt: 'T-A' }));
    seed([entry(1, 'r1')]);

    const res = await reject('r1');

    expect(res.status).toBe(200);
    expect(res.body.timeline['1']).toMatchObject([{ id: 'r1', eventKind: 'rejected' }]);
    expect(JSON.parse(readFileSync(seg(), 'utf8')).synthesizedAt).toBe('T-A');
    expect(chapterNow()).toMatchObject({ audioRenderedAt: 'T-A', duration: '00:12' });
  });

  /* R3-5 (#4321) + owner decision 2026-12-05: the promotion keeps an entry with no
     stamps, so the accept records it with nothing to discard. */
  it('Accept in the orphan-segments shape (no live audio): state.json is stamped from the promoted take, not the orphan segments', async () => {
    patchChapter({ audioRenderedAt: 'T-A', duration: '0:12', audioQa: { score: 0.9 } });
    writeFileSync(seg(), JSON.stringify({ durationSec: 20, synthesizedAt: 'T-B' }));
    writeFileSync(prev(), MP3_BYTES);
    writeFileSync(prevSeg(), JSON.stringify({ durationSec: 12, synthesizedAt: 'T-A' }));
    seed([entry(1, 'r1')]);

    const res = await accept('r1');

    expect(res.status).toBe(200);
    expect(res.body.timeline['1']).toMatchObject([{ id: 'r1', eventKind: 'accepted' }]);
    expect(JSON.parse(readFileSync(seg(), 'utf8')).synthesizedAt).toBe('T-A');
    expect(chapterNow()).toMatchObject({ audioRenderedAt: 'T-A', duration: '00:12' });
  });

  it('a corrupt live segments.json does not block Reject (main never parsed it on this route)', async () => {
    writeFileSync(live(), MP3_BYTES);
    writeFileSync(seg(), '{ not json');
    writeFileSync(prev(), MP3_BYTES);
    writeFileSync(prevSeg(), JSON.stringify({ durationSec: 9, synthesizedAt: 'T-A' }));
    seed([entry(1, 'r1')]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const res = await reject('r1');
    warn.mockRestore();

    expect(res.status).toBe(200);
    expect(JSON.parse(readFileSync(seg(), 'utf8')).synthesizedAt).toBe('T-A');
  });

  it('a corrupt live segments.json and embeddings.json do not block Accept', async () => {
    writeFileSync(live(), MP3_BYTES);
    writeFileSync(seg(), '{ not json');
    writeFileSync(join(audioRoot, '01-one.embeddings.json'), '{ not json');
    writeFileSync(prev(), MP3_BYTES);
    seed([entry(1, 'r1')]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const res = await accept('r1');
    warn.mockRestore();

    expect(res.status).toBe(200);
    expect(existsSync(prev())).toBe(false);
  });

  it('I5: Accept on an m4a book whose live <slug>.mp3 holds AAC bytes renames it to <slug>.m4a first', async () => {
    writeFileSync(live(), M4A_BYTES);
    seed([entry(1, 'r1')]);

    const res = await accept('r1');

    expect(res.status).toBe(200);
    expect(existsSync(live())).toBe(false);
    expect(existsSync(join(audioRoot, '01-one.m4a'))).toBe(true);
  });

  it('I6: an fs error with an absolute path inside reconcileSlug at Reject answers a 500 with neither the path nor the raw message (M4 turns this red)', async () => {
    failMigrate.value = true;
    writeFileSync(live(), M4A_BYTES);
    writeFileSync(prev(), MP3_BYTES);
    seed([entry(1, 'r1')]);

    const res = await reject('r1');

    expect(res.status).toBe(500);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain('SECRET-WORKSPACE');
    expect(text).not.toContain('operation not permitted');
    /* A record step at a quick op answers the fs-curated sentence (#4320, spec 1524-1526). */
    const { FS_FAILURE_REQUEST_ERROR } = await import('../workspace/file-lock.js');
    expect(res.body.error).toBe(FS_FAILURE_REQUEST_ERROR);
    expect(existsSync(prev())).toBe(true);
  });

  it('Accept swallows a failed state.json re-stamp (spec State-write table): 200, the previous take is deleted, state.json untouched', async () => {
    patchChapter({ audioRenderedAt: 'T-A', duration: '00:10' });
    writeRealMp3(live(), 1);
    /* The segments describe the audio (1 s), so the H6 gate passes and step 5's stamp is attempted. */
    writeFileSync(seg(), JSON.stringify({ durationSec: 1, synthesizedAt: 'T-B' }));
    writeFileSync(prev(), MP3_BYTES);
    seed([entry(1, 'r1')]);
    const before = chapterNow();
    failStateWrite.value = true;
    failStateWrite.calls = 0;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const res = await accept('r1');
    const restampFailed = warn.mock.calls.some((c) => /state\.json re-stamp failed for 01-one/.test(String(c[0])));
    warn.mockRestore();
    failStateWrite.value = false;

    expect(failStateWrite.calls).toBeGreaterThan(0); // the failing write really ran
    expect(restampFailed).toBe(true); // and it was step 5's, swallowed and logged
    expect(res.status).toBe(200);
    expect(existsSync(prev())).toBe(false);
    expect(chapterNow()).toEqual(before);
  });

  it('I6: the same at Accept answers a curated 500', async () => {
    failMigrate.value = true;
    writeFileSync(live(), M4A_BYTES);
    seed([entry(1, 'r1')]);
    const res = await accept('r1');
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('SECRET-WORKSPACE');
  });
});

/* #4321 step 9 (#5101) — Reject chooses its row from the live segments
   (`rejectTake`) and restores through `restoreTake`. */
describe('POST …/revisions/:revisionId/reject: the retry table (#4321)', () => {
  const B = 'bbbbbbbbbbbbbbbb';
  const A = 'aaaaaaaaaaaaaaaa';
  const B_AT = '2026-02-02T00:00:00.000Z';
  const A_AT = '2026-01-01T00:00:00.000Z';
  let originalState = '';
  beforeEach(() => {
    originalState = readFileSync(statePath(), 'utf8');
    patchChapter({ audioRenderedAt: B_AT, duration: '00:20', audioTakeId: B });
    decodes.length = 0;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    writeFileSync(statePath(), originalState);
    vi.restoreAllMocks();
  });

  const takeEntry = (over: Record<string, unknown> = {}) => ({
    ...entry(1, 'r1'),
    renderedAt: B_AT,
    takeId: B,
    previousTakeId: A,
    previousRenderedAt: A_AT,
    ...over,
  });
  const segmentsJson = (durationSec: number, synthesizedAt?: string, takeId?: string) =>
    JSON.stringify({ durationSec, synthesizedAt, takeId });
  /** B live over A previous, as real audio of 2 s and 1 s. */
  function twoTakes(
    b: { at?: string; id?: string } = { at: B_AT, id: B },
    a: { at?: string; id?: string } = { at: A_AT, id: A },
  ): void {
    writeRealMp3(live(), 2);
    writeFileSync(seg(), segmentsJson(2, b.at, b.id));
    writeRealMp3(prev(), 1);
    writeFileSync(prevSeg(), segmentsJson(1, a.at, a.id));
  }
  const liveSegmentsNow = () => JSON.parse(readFileSync(seg(), 'utf8'));

  function expectRejected(res: { status: number; body: { pending: unknown[] } }): void {
    expect(res.status).toBe(200);
    expect(res.body.pending).toEqual([]);
    expect(disk().timeline['1']).toMatchObject([{ id: 'r1', eventKind: 'rejected' }]);
  }
  function expectGone(res: { status: number; body: { error?: string } }): void {
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('revision_gone');
    expect(disk().pending).toHaveLength(1);
    expect(disk().timeline).toEqual({});
  }

  /** A reject whose audio step and stamp land and whose record fails. */
  async function rejectWithFailedRecord(): Promise<void> {
    failRevisionsWrite.value = true;
    const { FS_FAILURE_REQUEST_ERROR } = await import('../workspace/file-lock.js');
    const failed = await reject('r1');
    failRevisionsWrite.value = false;
    expect(failed.status).toBe(500);
    expect(failed.body).toEqual({ error: FS_FAILURE_REQUEST_ERROR });
    expect(failed.text).not.toContain('SECRET-WORKSPACE');
    expect(disk().pending).toHaveLength(1);
    expect(disk().timeline).toEqual({});
    expect(existsSync(prev())).toBe(false);
  }

  it('H17: a failed record is retried and commits `rejected`; a stale audioTakeId changes neither pick', async () => {
    twoTakes();
    patchChapter({ audioTakeId: A }); // stale before the first reject: B is live
    seed([takeEntry()]);

    await rejectWithFailedRecord();
    expect(liveSegmentsNow().takeId).toBe(A);
    expect(chapterNow().audioRenderedAt).toBe(A_AT);

    patchChapter({ audioTakeId: B }); // stale before the retry: A is live
    expectRejected(await reject('r1'));
    expect(liveSegmentsNow().takeId).toBe(A);
  });

  it('R9-4: previousTakeId null, the restored take minted a fresh id: the retry commits `rejected` by time', async () => {
    twoTakes({ at: B_AT, id: B }, { at: A_AT });
    seed([takeEntry({ previousTakeId: null })]);

    await rejectWithFailedRecord();
    expect(liveSegmentsNow().takeId).toMatch(/^[a-z2-7]{16}$/);

    expectRejected(await reject('r1'));
  });

  /* The entry carries no `renderedAt`: one that did would stop matching a take
     with no time, and the retry would not find it at all. */
  it('R10-4: no synthesizedAt and no previousRenderedAt: the retry answers revision_gone and records nothing', async () => {
    twoTakes({ at: B_AT, id: B }, {});
    seed([takeEntry({ renderedAt: undefined, previousTakeId: null, previousRenderedAt: undefined })]);

    await rejectWithFailedRecord();

    expectGone(await reject('r1'));
  });

  it('any other live take answers revision_gone, moving and recording nothing', async () => {
    twoTakes({ at: B_AT, id: 'cccccccccccccccc' });
    seed([takeEntry()]);

    expectGone(await reject('r1'));
    expect(liveSegmentsNow().takeId).toBe('cccccccccccccccc');
    expect(existsSync(prev())).toBe(true);
  });

  it('a parked stamp error answers the curated 500 and records nothing; the retry commits `rejected`', async () => {
    twoTakes();
    seed([takeEntry()]);
    failStateWrite.value = true;
    const { FS_FAILURE_REQUEST_ERROR } = await import('../workspace/file-lock.js');
    const failed = await reject('r1');
    failStateWrite.value = false;
    expect(failed.status).toBe(500);
    expect(failed.body).toEqual({ error: FS_FAILURE_REQUEST_ERROR });
    expect(disk().pending).toHaveLength(1);
    expect(disk().timeline).toEqual({});

    expectRejected(await reject('r1'));
    expect(chapterNow().audioRenderedAt).toBe(A_AT);
  });

  it('(i) an entry with no takeId whose renderedAt is the live synthesizedAt: restores A and records `rejected`', async () => {
    twoTakes({ at: B_AT, id: 'cccccccccccccccc' });
    seed([{ ...entry(1, 'r1'), renderedAt: B_AT }]);

    expectRejected(await reject('r1'));
    expect(liveSegmentsNow().takeId).toBe(A);
  });

  it('(ii) an entry with no stamps at all: restores', async () => {
    twoTakes({ at: B_AT, id: 'cccccccccccccccc' });
    seed([legacyEntry(1)]);

    const res = await reject('revision:1:narrator');

    expect(res.status).toBe(200);
    expect(res.body.timeline['1']).toMatchObject([{ id: 'revision:1:narrator', eventKind: 'rejected' }]);
    expect(liveSegmentsNow().takeId).toBe(A);
  });

  it('leaves nothing for the next boot to decode (PR #4390)', async () => {
    twoTakes();
    seed([takeEntry()]);
    expectRejected(await reject('r1'));
    const { fsckAllBooks } = await import('../workspace/fsck-orphan-audio.js');
    decodes.length = 0;

    await fsckAllBooks();

    expect(decodes.filter((p) => p.includes('01-one'))).toEqual([]);
    expect(chapterNow().audioRenderedAt).toBe(liveSegmentsNow().synthesizedAt);
  });
});
