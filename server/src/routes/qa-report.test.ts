/* Integration test for GET /api/books/:bookId/qa-report and
   POST /api/books/:bookId/resume-scoring.
   Workspace tempdir + supertest pattern matches revisions.test.ts. */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

/* Plan 286 Task 3 (invariant 8, OD26) — a store failure whose message embeds an
   absolute path. Every path-freedom assertion in this file drives one of
   these: an `EISDIR` fixture's message carries no path, so asserting its
   absence would prove nothing. Built with vi.hoisted because the scan.js
   factory below is hoisted above this declaration. */
const { pathError } = vi.hoisted(() => ({
  pathError: () =>
    Object.assign(
      new Error("EPERM: operation not permitted, open 'C:\\SECRET-WORKSPACE\\book\\.audiobook\\revisions.json'"),
      { code: 'EPERM' },
    ),
}));

/* Mocks findBookByBookId so a sentinel bookId ('THROW_TRIGGER') exercises the
   route's catch block, proving a thrown error from the disk-read path
   returns a clean 500 instead of an unhandled rejection. Real lookups pass
   through to the actual implementation. */
vi.mock('../workspace/scan.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/scan.js')>();
  return {
    ...actual,
    findBookByBookId: async (bookId: string) => {
      if (bookId === 'THROW_TRIGGER') {
        throw new Error('disk read failed');
      }
      if (bookId === 'EPERM_TRIGGER') {
        throw pathError();
      }
      if (bookId === 'LOCK_TRIGGER') {
        const { LockAcquisitionTimeoutError } = await import('../workspace/file-lock.js');
        throw new LockAcquisitionTimeoutError('revisions:C:/SECRET-WORKSPACE/book', 10_000);
      }
      return actual.findBookByBookId(bookId);
    },
  };
});

/* #3711 -- POST resume-scoring resolves its early 404/409 through `peekBook` (advisory,
   no lock) instead of findBookByBookId, so the same sentinel bookIds drive its catch
   block through the peek. Real lookups pass through. */
const failRegistration = vi.hoisted(() => ({ on: false }));
vi.mock('../workspace/book-op-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/book-op-lock.js')>();
  return {
    ...actual,
    /* `failRegistration.on`: the `runBookJob` registration (its `withBookOpRetry`, every
       attempt spent) times out -- the realistic source of a lock timeout on this route,
       after the advisory peek passed. */
    withBookOpRetry: async (...args: Parameters<typeof actual.withBookOpRetry>) => {
      if (failRegistration.on) {
        const { LockAcquisitionTimeoutError } = await import('../workspace/file-lock.js');
        throw new LockAcquisitionTimeoutError('book-op:C:/SECRET-WORKSPACE/book', 10_000);
      }
      return actual.withBookOpRetry(...args);
    },
    peekBook: async (bookId: string, hintDir?: string) => {
      if (bookId === 'THROW_TRIGGER') {
        throw new Error('disk read failed');
      }
      if (bookId === 'EPERM_TRIGGER') {
        throw pathError();
      }
      if (bookId === 'LOCK_TRIGGER') {
        const { LockAcquisitionTimeoutError } = await import('../workspace/file-lock.js');
        throw new LockAcquisitionTimeoutError('revisions:C:/SECRET-WORKSPACE/book', 10_000);
      }
      return actual.peekBook(bookId, hintDir);
    },
  };
});

/* srv-36 hardening (Task 7) — stub ONLY scoreBook so the resume-scoring
   route's "triggers scoring" test can observe the route → triggerScoring
   wiring without needing a real 12-anchor centroid fixture (scoreBook
   itself is already exhaustively covered in aggregate.test.ts and
   generation.test.ts's own "triggerScoring" suite). Unlike
   generation-spk.test.ts's full-replacement mock of this module (which only
   needs scoreBook, since generation.ts only imports scoreBook from here),
   this file's existing GET /qa-report route ALSO reaches into this module
   indirectly (via buildAudioQaReport), so every other export must pass
   through to the real implementation. */
vi.mock('../audio/render-integrity/aggregate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../audio/render-integrity/aggregate.js')>();
  return {
    ...actual,
    scoreBook: vi.fn(async () => ({ usedQwenTiers: { keep06: false, keep17: false }, mismatchCount: 0 })),
  };
});

/* #4235 — observe the post-audition tier reconcile; the real one would POST to the sidecar. */
vi.mock('../tts/ensure-sidecar-loaded.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/ensure-sidecar-loaded.js')>();
  return { ...actual, reconcileResidentQwenTiers: vi.fn(async () => {}) };
});

const AUTHOR = 'QA Report Test';
const SERIES = 'Standalones';
const TITLE = 'QA Report Book';

let workspaceRoot: string;
let bookDir: string;
let app: Express;
let bookId: string;
let bookIdB: string;
/* Dynamically imported inside beforeAll, AFTER process.env.WORKSPACE_DIR is
   set below — generation.ts (and, transitively, aggregate.ts) statically
   import workspace/paths.js, whose WORKSPACE_ROOT is computed once at
   module load from that env var (same reason qa-report.js itself is
   dynamically imported here — a top-level static import of any of these
   at this file's own load time would compute WORKSPACE_ROOT from the real
   default workspace dir, before the tempdir below even exists). */
let __registerFakeJobForTest: typeof import('./generation.js').__registerFakeJobForTest;
let __awaitScoringSettled: typeof import('./generation.js').__awaitScoringSettled;
let registerSplice: typeof import('./chapter-job-coordination.js').registerSplice;
let scoreBook: typeof import('../audio/render-integrity/aggregate.js').scoreBook;
let reconcileResidentQwenTiers: typeof import('../tts/ensure-sidecar-loaded.js').reconcileResidentQwenTiers;
/* Captured (rather than a static top-level `import * as cfg`) so the
   vi.spyOn below reliably intercepts the SAME binding generation.ts's
   `triggerScoring` resolves — mirrors generation.test.ts's own
   `configModule` capture for its triggerScoring describe block. */
let configModule: typeof import('../config/resolver.js');

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-qa-report-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  // #2083 — sequential awaits, not Promise.all: a Promise.all of dynamic
  // imports races the async vi.mock factories above (module-under-test can
  // receive the real binding instead of the mock). Measured latent for this
  // file — 0 failures in 14 runs (#2083's own survey) — not the live
  // ~2-in-5 rate, which belongs to voices.test.ts, a different file already
  // fixed under #2046.
  // aggregate.js goes first, standalone, since generation.js transitively
  // imports it too and both would otherwise race to "first touch" the same
  // to-be-mocked module.
  const aggregateModule = await import('../audio/render-integrity/aggregate.js');
  scoreBook = aggregateModule.scoreBook;
  reconcileResidentQwenTiers = (await import('../tts/ensure-sidecar-loaded.js')).reconcileResidentQwenTiers;

  const { qaReportRouter } = await import('./qa-report.js');
  const { makeBookId } = await import('../workspace/paths.js');
  const generationModule = await import('./generation.js');
  const configMod = await import('../config/resolver.js');
  __registerFakeJobForTest = generationModule.__registerFakeJobForTest;
  __awaitScoringSettled = generationModule.__awaitScoringSettled;
  registerSplice = (await import('./chapter-job-coordination.js')).registerSplice;
  configModule = configMod;
  bookId = makeBookId(AUTHOR, SERIES, TITLE);

  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  mkdirSync(join(bookDir, 'audio'), { recursive: true });
  writeFileSync(join(bookDir, 'manuscript.md'), '# Chapter One\nbody.');
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: 'm_qa_report_test',
      title: TITLE,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.md',
      castConfirmed: true,
      chapters: [],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );

  /* A second real book, so a score pass can be genuinely in flight on "another book". */
  const TITLE_B = 'QA Report Book B';
  bookIdB = makeBookId(AUTHOR, SERIES, TITLE_B);
  const bookDirB = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE_B);
  mkdirSync(join(bookDirB, '.audiobook'), { recursive: true });
  mkdirSync(join(bookDirB, 'audio'), { recursive: true });
  writeFileSync(join(bookDirB, 'manuscript.md'), '# Chapter One\nbody.');
  writeFileSync(
    join(bookDirB, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId: bookIdB,
      manuscriptId: 'm_qa_report_test_b',
      title: TITLE_B,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.md',
      castConfirmed: true,
      chapters: [],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );

  app = express();
  app.use(express.json());
  app.use('/api/books', qaReportRouter);
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

describe('GET /api/books/:bookId/qa-report', () => {
  it('returns a BookQaReport for an existing book', async () => {
    const res = await request(app).get(`/api/books/${bookId}/qa-report`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      bookId,
      chaptersRendered: 0,
      chaptersTotal: 0,
      configDrift: { counts: { mild: 0, moderate: 0, severe: 0 } },
    });
  });

  it('carries the live qa.speaker.enabled gate as voiceDrift.speakerCheckEnabled (#4454)', async () => {
    for (const gate of [false, true]) {
      const configSpy = vi.spyOn(configModule, 'configValue').mockReturnValue(gate);
      try {
        const res = await request(app).get(`/api/books/${bookId}/qa-report`);
        expect(res.status).toBe(200);
        expect(res.body.voiceDrift.speakerCheckEnabled).toBe(gate);
      } finally {
        configSpy.mockRestore();
      }
    }
  });

  it('404s for an unknown book', async () => {
    const res = await request(app).get('/api/books/does-not-exist/qa-report');
    expect(res.status).toBe(404);
  });

  it('returns 500 when the underlying lookup throws', async () => {
    const res = await request(app).get('/api/books/THROW_TRIGGER/qa-report');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Failed to build QA report.' });
  });

  it('plan 285 — a lock timeout answers the curated 500 (no lock-key path)', async () => {
    const { LOCK_CONTENTION_REQUEST_ERROR } = await import('../workspace/file-lock.js');
    const res = await request(app).get('/api/books/LOCK_TRIGGER/qa-report');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: LOCK_CONTENTION_REQUEST_ERROR });
    expect(res.text).not.toContain('SECRET-WORKSPACE');
  });

  /* Plan 286 Task 3 (OD26) — a thrown error whose own message embeds the
     absolute workspace path must not reach the body. */
  it('plan 286 (OD26) — GET: an error naming a path answers a fixed sentence', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(app).get('/api/books/EPERM_TRIGGER/qa-report');
    err.mockRestore();
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Failed to build QA report.' });
    expect(res.text).not.toContain('SECRET-WORKSPACE');
  });

  it('plan 285 — configDrift is built from drift only; a pending revision never reaches it', async () => {
    const p = join(bookDir, '.audiobook', 'revisions.json');
    writeFileSync(
      p,
      JSON.stringify({
        schema: 1,
        fileId: 'f-1',
        rev: 1,
        pending: [
          { id: 'revision:1:1', chapterId: 1, characterId: 'n', severity: 'severe', playable: true, hasPreviousAudio: true, segments: [], origin: 'server' },
        ],
      }),
    );
    const res = await request(app).get(`/api/books/${bookId}/qa-report`);
    rmSync(p, { force: true });
    expect(res.status).toBe(200);
    expect(res.body.configDrift).toEqual({ counts: { mild: 0, moderate: 0, severe: 0 }, events: [] });
  });
});

describe('POST /:bookId/resume-scoring', () => {
  it('triggers scoring and returns 202', async () => {
    vi.mocked(scoreBook).mockClear();
    const configSpy = vi.spyOn(configModule, 'configValue').mockReturnValue(true);
    try {
      const res = await request(app).post(`/api/books/${bookId}/resume-scoring`);
      expect(res.status).toBe(202);
      expect(res.body).toEqual({ started: true });
      // triggerScoring is fire-and-forget — wait for the background run to
      // settle (same pattern as generation.test.ts's triggerScoring suite)
      // before asserting on the scoreBook call it makes.
      await __awaitScoringSettled(bookId);
      expect(scoreBook).toHaveBeenCalledWith(expect.any(String), [], [], expect.any(Object));
    } finally {
      configSpy.mockRestore();
    }
  });

  it('returns 409 when the book has an active generation job', async () => {
    const cleanup = __registerFakeJobForTest(bookId, []);
    try {
      const res = await request(app).post(`/api/books/${bookId}/resume-scoring`);
      expect(res.status).toBe(409);
    } finally {
      cleanup();
    }
  });

  /* #4235 — a splice / QA repair is invisible to isGenerationActive but must still hold off
     the post-audition tier reconcile that runs downstream of scoreBook. */
  it('returns 409 and never scores while a splice is in flight, then releases', async () => {
    vi.mocked(scoreBook).mockClear();
    const cleanup = registerSplice(bookId, 1, new AbortController());
    let released = false;
    try {
      const res = await request(app).post(`/api/books/${bookId}/resume-scoring`);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('A chapter fix or repair is running for this book — resume scoring once it finishes.');
      await __awaitScoringSettled(bookId);
      expect(scoreBook).not.toHaveBeenCalled();
      cleanup();
      released = true;
      const configSpy = vi.spyOn(configModule, 'configValue').mockReturnValue(true);
      try {
        const after = await request(app).post(`/api/books/${bookId}/resume-scoring`);
        expect(after.status).toBe(202);
        await __awaitScoringSettled(bookId);
        expect(scoreBook).toHaveBeenCalled();
      } finally {
        configSpy.mockRestore();
      }
    } finally {
      if (!released) cleanup();
    }
  });

  it("another book's in-flight splice does not block this book", async () => {
    vi.mocked(scoreBook).mockClear();
    vi.mocked(reconcileResidentQwenTiers).mockClear();
    vi.mocked(scoreBook).mockResolvedValueOnce({ usedQwenTiers: { keep06: true, keep17: false }, mismatchCount: 0 });
    const cleanup = registerSplice(`${bookId}-other`, 1, new AbortController());
    const configSpy = vi.spyOn(configModule, 'configValue').mockReturnValue(true);
    try {
      const res = await request(app).post(`/api/books/${bookId}/resume-scoring`);
      expect(res.status).toBe(202);
      await __awaitScoringSettled(bookId);
      /* #4235 — the 202 stands (per-book 409 is not the guard), but the shared sidecar's
         tier must not be evicted while the other book's splice is registered. */
      expect(reconcileResidentQwenTiers).not.toHaveBeenCalled();
    } finally {
      configSpy.mockRestore();
      cleanup();
    }
  });

  /* #4235 — the eviction is decided when the reconcile runs, not at request time. */
  describe('post-audition tier reconcile (#4235)', () => {
    const usedTiers = { usedQwenTiers: { keep06: true, keep17: false }, mismatchCount: 0 };

    it('control: nothing active, the reconcile still runs', async () => {
      vi.mocked(scoreBook).mockClear();
      vi.mocked(reconcileResidentQwenTiers).mockClear();
      vi.mocked(scoreBook).mockResolvedValueOnce(usedTiers);
      const configSpy = vi.spyOn(configModule, 'configValue').mockReturnValue(true);
      try {
        const res = await request(app).post(`/api/books/${bookId}/resume-scoring`);
        expect(res.status).toBe(202);
        await __awaitScoringSettled(bookId);
        expect(reconcileResidentQwenTiers).toHaveBeenCalledWith({ keep06: true, keep17: false });
      } finally {
        configSpy.mockRestore();
      }
    });

    it("a splice on another book skips the reconcile (202 stands)", async () => {
      vi.mocked(scoreBook).mockClear();
      vi.mocked(reconcileResidentQwenTiers).mockClear();
      vi.mocked(scoreBook).mockResolvedValueOnce(usedTiers);
      const cleanup = registerSplice('other-author--standalones--other-book', 3, new AbortController());
      const configSpy = vi.spyOn(configModule, 'configValue').mockReturnValue(true);
      try {
        const res = await request(app).post(`/api/books/${bookId}/resume-scoring`);
        expect(res.status).toBe(202);
        await __awaitScoringSettled(bookId);
        expect(scoreBook).toHaveBeenCalled();
        expect(reconcileResidentQwenTiers).not.toHaveBeenCalled();
      } finally {
        configSpy.mockRestore();
        cleanup();
      }
    });

    it('a render running on another book skips the reconcile (202 stands)', async () => {
      vi.mocked(scoreBook).mockClear();
      vi.mocked(reconcileResidentQwenTiers).mockClear();
      vi.mocked(scoreBook).mockResolvedValueOnce(usedTiers);
      const cleanup = __registerFakeJobForTest('other-author--standalones--other-book', []);
      const configSpy = vi.spyOn(configModule, 'configValue').mockReturnValue(true);
      try {
        const res = await request(app).post(`/api/books/${bookId}/resume-scoring`);
        expect(res.status).toBe(202);
        await __awaitScoringSettled(bookId);
        expect(scoreBook).toHaveBeenCalled();
        expect(reconcileResidentQwenTiers).not.toHaveBeenCalled();
      } finally {
        configSpy.mockRestore();
        cleanup();
      }
    });

    it('a score pass in flight on another book skips the reconcile (202 stands)', async () => {
      vi.mocked(scoreBook).mockClear();
      vi.mocked(reconcileResidentQwenTiers).mockClear();
      let releaseB!: () => void;
      let enteredB!: () => void;
      const enteredBP = new Promise<void>((r) => (enteredB = r));
      vi.mocked(scoreBook).mockImplementationOnce(async () => {
        enteredB();
        await new Promise<void>((r) => (releaseB = r));
        return { usedQwenTiers: { keep06: false, keep17: true }, mismatchCount: 0 };
      });
      vi.mocked(scoreBook).mockResolvedValueOnce(usedTiers);
      const configSpy = vi.spyOn(configModule, 'configValue').mockReturnValue(true);
      try {
        expect((await request(app).post(`/api/books/${bookIdB}/resume-scoring`)).status).toBe(202);
        await enteredBP;
        const res = await request(app).post(`/api/books/${bookId}/resume-scoring`);
        expect(res.status).toBe(202);
        await __awaitScoringSettled(bookId);
        expect(scoreBook).toHaveBeenCalledTimes(2);
        expect(reconcileResidentQwenTiers).not.toHaveBeenCalled();
      } finally {
        releaseB?.();
        await __awaitScoringSettled(bookIdB);
        configSpy.mockRestore();
      }
    });

    it('a splice registered on the same book AFTER the 202 skips the reconcile', async () => {
      vi.mocked(scoreBook).mockClear();
      vi.mocked(reconcileResidentQwenTiers).mockClear();
      let release!: () => void;
      let entered!: () => void;
      const enteredP = new Promise<void>((r) => (entered = r));
      vi.mocked(scoreBook).mockImplementationOnce(async () => {
        entered();
        await new Promise<void>((r) => (release = r));
        return usedTiers;
      });
      const configSpy = vi.spyOn(configModule, 'configValue').mockReturnValue(true);
      let cleanup: (() => void) | undefined;
      try {
        const res = await request(app).post(`/api/books/${bookId}/resume-scoring`);
        expect(res.status).toBe(202);
        await enteredP;
        cleanup = registerSplice(bookId, 1, new AbortController());
        release();
        await __awaitScoringSettled(bookId);
        expect(reconcileResidentQwenTiers).not.toHaveBeenCalled();
      } finally {
        cleanup?.();
        configSpy.mockRestore();
      }
    });
  });

  it('returns 404 for an unknown bookId', async () => {
    const res = await request(app).post('/api/books/does-not-exist/resume-scoring');
    expect(res.status).toBe(404);
  });

  it('a lock timeout answers the curated 500 (no lock-key path)', async () => {
    const { LOCK_CONTENTION_REQUEST_ERROR } = await import('../workspace/file-lock.js');
    const configSpy = vi.spyOn(configModule, 'configValue').mockReturnValue(true);
    try {
      const res = await request(app).post('/api/books/LOCK_TRIGGER/resume-scoring');
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: LOCK_CONTENTION_REQUEST_ERROR });
      expect(res.text).not.toContain('SECRET-WORKSPACE');
    } finally {
      configSpy.mockRestore();
    }
  });

  it('a timed-out runBookJob registration answers the curated 500 (no lock-key path)', async () => {
    const { LOCK_CONTENTION_REQUEST_ERROR } = await import('../workspace/file-lock.js');
    failRegistration.on = true;
    const configSpy = vi.spyOn(configModule, 'configValue').mockReturnValue(true);
    try {
      const res = await request(app).post(`/api/books/${bookId}/resume-scoring`);
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: LOCK_CONTENTION_REQUEST_ERROR });
      expect(res.text).not.toContain('SECRET-WORKSPACE');
    } finally {
      failRegistration.on = false;
      configSpy.mockRestore();
    }
  });

  /* Plan 286 Task 3 (OD26) — resume-scoring is not a store path, but the same
     defect class: a thrown error's own message (absolute path included) must
     not reach the body. Curated in the same round as the GET. */
  it('plan 286 (OD26) — resume-scoring: an error naming a path answers a fixed sentence', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const configSpy = vi.spyOn(configModule, 'configValue').mockReturnValue(true);
    let res: Awaited<ReturnType<ReturnType<typeof request>['post']>>;
    try {
      res = await request(app).post('/api/books/EPERM_TRIGGER/resume-scoring');
    } finally {
      err.mockRestore();
      configSpy.mockRestore();
    }
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Failed to resume scoring.' });
    expect(res.text).not.toContain('SECRET-WORKSPACE');
  });

  it('a non-lock failure answers a fixed sentence', async () => {
    const configSpy = vi.spyOn(configModule, 'configValue').mockReturnValue(true);
    try {
      const res = await request(app).post('/api/books/THROW_TRIGGER/resume-scoring');
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'Failed to resume scoring.' });
    } finally {
      configSpy.mockRestore();
    }
  });

  /* #4454 — with the speaker check off triggerScoring is a no-op, so the route must refuse
     rather than answer 202 and do nothing. */
  it('returns 409 and never scores when the speaker check is off', async () => {
    vi.mocked(scoreBook).mockClear();
    const configSpy = vi.spyOn(configModule, 'configValue').mockReturnValue(false);
    try {
      const res = await request(app).post(`/api/books/${bookId}/resume-scoring`);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('Render-integrity QA (voice match) is off. Turn it on in Advanced settings → Per-sentence QA gates to score character voices.');
      await __awaitScoringSettled(bookId);
      expect(scoreBook).not.toHaveBeenCalled();
    } finally {
      configSpy.mockRestore();
    }
  });
});
