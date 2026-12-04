/* #4320 step 14 (spec 2026-11-13-chapter-take-lifecycle-design.md §5.A "Scoring",
 * R6-1, R7-12, R8-6, J5, E5, E7, E8, E9, E11, E13; closes #4235) — who may start a
 * score pass, and which pass may evict a Qwen tier afterwards:
 *   1. a trigger that finds a pass in flight is queued, one entry per run key, and the
 *      in-flight marker passes to the oldest entry without a gap;
 *   2. a partial pass and a queued pass never reconcile;
 *   3. a resume pass reconciles only when nothing rendered, spliced or repaired while
 *      it ran.
 *
 * The running render, splice and QA repair are stubs: each registers as the real job
 * does and sets the resident tier, but makes no chapter POST, so no run-start
 * reconcile runs here. Only the score pass's own reconcile (the injected seam) is
 * counted. `scoreBook` is replaced by a pass each test releases itself. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import type * as Gate from '../gpu/active-generation-gate.js';
import type * as Aggregate from '../audio/render-integrity/aggregate.js';

type Tiers = { keep06: boolean; keep17: boolean };
type Chapter = { id: number; slug: string; uuid?: string; title: string };

/* The gate's unregistered answers, armed per test (spec §7.1): importing the route
   module registers the providers, and the gate has no way to unregister them. */
const gate = vi.hoisted(() => ({ unregistered: false, noEpochReader: false }));
vi.mock('../gpu/active-generation-gate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Gate>();
  return {
    ...actual,
    isAnyGenerationActive: () => gate.unregistered || actual.isAnyGenerationActive(),
    readSpliceEpoch: () =>
      gate.unregistered || gate.noEpochReader ? null : actual.readSpliceEpoch(),
  };
});

interface Pass {
  chapters: Array<{ id: number; slug: string }>;
  slugs: string[];
  runModelKey: string | undefined;
  release: () => void;
}
/* Every `scoreBook` call, in order, with how many ran at once. */
const auditions = vi.hoisted(() => ({ passes: [] as unknown[], running: 0, most: 0 }));
vi.mock('../audio/render-integrity/aggregate.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Aggregate>()),
  scoreBook: async (...args: Parameters<typeof Aggregate.scoreBook>) => {
    const [, chapters, justFinalized, opts] = args;
    auditions.running += 1;
    auditions.most = Math.max(auditions.most, auditions.running);
    await new Promise<void>((release) => {
      auditions.passes.push({
        chapters,
        slugs: [...(justFinalized ?? [])],
        runModelKey: opts?.runModelKey,
        release,
      });
    });
    auditions.running -= 1;
    /* Every pass used a tier, so any pass allowed to reconcile does call the seam. */
    return { usedQwenTiers: { keep06: true, keep17: false }, mismatchCount: 0 };
  },
}));

const passes = () => auditions.passes as Pass[];
const KEY_06 = 'qwen3-tts-0.6b' as const;
const KEY_17 = 'qwen3-tts-1.7b' as const;
const RUN_KEEP: Tiers = { keep06: false, keep17: true };

let workspaceRoot: string;
let app: Express;
let generation: typeof import('./generation.js');
let coordination: typeof import('./chapter-job-coordination.js');
let lock: typeof import('../workspace/book-op-lock.js');
let paths: typeof import('../workspace/paths.js');
let config: typeof import('../config/resolver.js');

/* The sidecar's resident Qwen tiers, as the stubs load them and the seam evicts them. */
const resident = new Set<'0.6b' | '1.7b'>();
const seam = vi.fn(async (target: Tiers | (() => Tiers | null)) => {
  const keep = typeof target === 'function' ? target() : target;
  if (!keep) return false;
  if (!keep.keep06) resident.delete('0.6b');
  if (!keep.keep17) resident.delete('1.7b');
  return true;
});
/* Runs when the speaker-check knob is next read; the resume route reads it last,
   between its own checks and the pass. */
let onSpeakerCheck: (() => void) | null = null;
const stubs: Array<() => void> = [];

interface Book {
  id: string;
  dir: string;
  chapters: Chapter[];
}
let bookCount = 0;

const chapter = (id: number, slug: string, uuid?: string): Chapter => ({
  id,
  slug,
  title: `Chapter ${id}`,
  ...(uuid ? { uuid } : {}),
});

function writeChapters(book: Pick<Book, 'id' | 'dir'>, chapters: Chapter[]): void {
  writeFileSync(
    join(book.dir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId: book.id,
      manuscriptId: `m_${book.id}`,
      title: book.id,
      author: 'Scoring Author',
      series: 'Standalones',
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      language: 'en',
      chapters,
      coverGradient: ['#000', '#fff'],
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    }),
  );
}

/* A fresh book per use, so no test sees another's pass or pending entries. */
function newBook(): Book {
  bookCount += 1;
  const title = `Scoring Book ${bookCount}`;
  const id = paths.makeBookId('Scoring Author', 'Standalones', title);
  const dir = join(workspaceRoot, 'books', 'Scoring Author', 'Standalones', title);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(join(dir, 'manuscript.txt'), 'placeholder');
  const chapters = [
    chapter(1, '01-one', `uuid-${bookCount}-1`),
    chapter(2, '02-two', `uuid-${bookCount}-2`),
    chapter(3, '03-three', `uuid-${bookCount}-3`),
  ];
  writeChapters({ id, dir }, chapters);
  return { id, dir, chapters };
}

const common = (book: Book, slugs: string[]) => ({
  bookId: book.id,
  bookDir: book.dir,
  chapters: book.chapters,
  justFinalizedSlugs: slugs,
});
const renderTrigger = (book: Book, slugs = ['01-one'], runModelKey: typeof KEY_06 | typeof KEY_17 = KEY_17) =>
  generation.triggerScoring({
    ...common(book, slugs),
    source: 'render',
    keep: RUN_KEEP,
    runModelKey,
  });
const partialTrigger = (book: Book, slugs = ['02-two'], runModelKey: typeof KEY_06 | typeof KEY_17 = KEY_06) =>
  generation.triggerScoring({ ...common(book, slugs), source: 'partial', runModelKey });
const resume = (book: Book) =>
  request(app).post(`/api/books/${encodeURIComponent(book.id)}/resume-scoring`);

/* A render registers a job in generation's own registry and loads its tier. */
function renderStub(book: Book): () => void {
  const release = generation.__registerFakeJobForTest(book.id, [], true);
  resident.add('1.7b');
  stubs.push(release);
  return release;
}

/* A splice and a QA repair both register through `registerSplice` and load their tier. */
function spliceStub(book: Book, chapterId = 1): () => void {
  const release = coordination.registerSplice(book.id, chapterId, new AbortController());
  resident.add('1.7b');
  stubs.push(release);
  return release;
}

/* A loaded box can take longer than `waitFor`'s default to register a pass. */
const WAIT = { timeout: 5_000 };

/** The `n`th audition to start (1-based), once it has. */
async function audition(n: number): Promise<Pass> {
  await vi.waitFor(() => expect(passes().length).toBeGreaterThanOrEqual(n), WAIT);
  return passes()[n - 1];
}

/** Release every audition as it starts until no pass of the book is left. */
async function drain(book: Book): Promise<void> {
  let settled = false;
  void generation.__awaitScoringSettled(book.id).then(() => {
    settled = true;
  });
  await vi.waitFor(() => {
    for (const pass of passes()) pass.release();
    expect(settled).toBe(true);
  }, WAIT);
}

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'scoring-triggers-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  /* #2083 — sequential awaits, never Promise.all, beside async vi.mock factories. */
  generation = await import('./generation.js');
  const { qaReportRouter } = await import('./qa-report.js');
  coordination = await import('./chapter-job-coordination.js');
  lock = await import('../workspace/book-op-lock.js');
  paths = await import('../workspace/paths.js');
  config = await import('../config/resolver.js');
  app = express();
  app.use(express.json());
  app.use('/api/books', qaReportRouter);
}, 120_000); // a cold import of the route graph on a loaded box

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 3 });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(() => {
  gate.unregistered = false;
  gate.noEpochReader = false;
  onSpeakerCheck = null;
  auditions.passes.length = 0;
  auditions.running = 0;
  auditions.most = 0;
  resident.clear();
  seam.mockClear();
  generation.__setPostAuditionReconcileForTests(seam);
  const real = config.configValue;
  vi.spyOn(config, 'configValue').mockImplementation(((key: string) => {
    if (key !== 'qa.speaker.enabled') return real(key as never);
    const hook = onSpeakerCheck;
    onSpeakerCheck = null;
    hook?.();
    return true;
  }) as typeof real);
});

afterEach(() => {
  for (const release of stubs.splice(0)) release();
  generation.__setPostAuditionReconcileForTests(null);
  vi.restoreAllMocks();
});

describe('a partial pass never reconciles (E7)', { retry: 0 }, () => {
  it.each(['QA repair', 'splice'])(
    'a %s that commits beside a running render scores at once and evicts nothing',
    async () => {
      const book = newBook();
      renderStub(book);
      const releaseJob = spliceStub(book, 2);
      releaseJob();

      await partialTrigger(book);
      const pass = await audition(1); // at once: the render is still running
      expect(pass.runModelKey).toBe(KEY_06);
      expect(pass.slugs).toEqual(['02-two']);
      await drain(book);

      expect(seam).toHaveBeenCalledTimes(0);
      expect(resident).toContain('1.7b');
    },
  );

  it('evicts nothing with nothing else running either', async () => {
    const book = newBook();

    await partialTrigger(book);
    await drain(book);

    expect(passes()).toHaveLength(1);
    expect(seam).toHaveBeenCalledTimes(0);
  });
});

describe('a queued pass never reconciles (E8)', { retry: 0 }, () => {
  it("a render's trigger queued behind a partial pass evicts nothing", async () => {
    const book = newBook();
    await partialTrigger(book);
    const first = await audition(1);
    renderStub(book);

    await renderTrigger(book);
    expect(passes()).toHaveLength(1);
    first.release();

    expect((await audition(2)).runModelKey).toBe(KEY_17);
    await drain(book);
    expect(seam).toHaveBeenCalledTimes(0);
    expect(resident).toContain('1.7b');
  });

  it("a resume's trigger queued with nothing running evicts nothing", async () => {
    const book = newBook();
    await partialTrigger(book);
    const first = await audition(1);

    expect((await resume(book)).status).toBe(202);
    expect(passes()).toHaveLength(1);
    first.release();

    expect((await audition(2)).runModelKey).toBeUndefined();
    await drain(book);
    expect(seam).toHaveBeenCalledTimes(0);
  });
});

describe('positive controls: a pass that starts at once (E8)', { retry: 0 }, () => {
  it("a render's own pass reconciles once against its run's keep, beside its own render", async () => {
    const book = newBook();
    renderStub(book);

    await renderTrigger(book);
    await drain(book);

    expect(seam).toHaveBeenCalledTimes(1);
    expect(seam).toHaveBeenCalledWith(RUN_KEEP);
  });

  it('a resume with nothing running anywhere reconciles once with the tiers scoreBook used', async () => {
    const book = newBook();

    expect((await resume(book)).status).toBe(202);
    await drain(book);

    expect(seam).toHaveBeenCalledTimes(1);
    expect(seam).toHaveBeenCalledWith({ keep06: true, keep17: false });
  });

  it('the resume route answers 409 while the book generates, and triggers nothing', async () => {
    const book = newBook();
    renderStub(book);

    expect((await resume(book)).status).toBe(409);
    await generation.__awaitScoringSettled(book.id);

    expect(passes()).toEqual([]);
    expect(seam).toHaveBeenCalledTimes(0);
  });
});

describe('a resume pass re-checks before it reconciles (E9, E11, E13)', { retry: 0 }, () => {
  /* The route accepts the resume with no pass running; `during` runs while the
     auditions do. */
  async function resumeThrough(book: Book, during: () => void = () => {}): Promise<void> {
    expect((await resume(book)).status).toBe(202);
    await audition(1);
    during();
    await drain(book);
  }

  function expectNoEviction(): void {
    expect(seam).toHaveBeenCalledTimes(0);
    expect(resident).toContain('1.7b');
  }

  it('skips when a splice registers during the auditions', async () => {
    const book = newBook();
    await resumeThrough(book, () => spliceStub(book));
    expectNoEviction();
  });

  it('skips when a QA repair registers during the auditions', async () => {
    const book = newBook();
    await resumeThrough(book, () => spliceStub(book, 2));
    expectNoEviction();
  });

  it("skips when a render registers between the route's check and the pass's start", async () => {
    const book = newBook();
    onSpeakerCheck = () => renderStub(book);
    await resumeThrough(book);
    expectNoEviction();
  });

  it('skips after a render chapter that came and went during the auditions (the chapter gap)', async () => {
    const book = newBook();
    await resumeThrough(book, () => renderStub(book)());
    expectNoEviction();
  });

  it("skips when another book's render is running at the reconcile", async () => {
    const book = newBook();
    const other = newBook();
    await resumeThrough(book, () => renderStub(other));
    expectNoEviction();
  });

  it.each([
    ["another book's render", (other: Book) => renderStub(other)],
    ['a splice', (other: Book) => spliceStub(other)],
  ])('skips when %s was running at the start and gone by the reconcile', async (_name, start) => {
    const book = newBook();
    const release = start(newBook());
    await resumeThrough(book, release);
    expectNoEviction();
  });

  it.each([
    ['the generation provider', () => (gate.unregistered = true)],
    ['the epoch reader', () => (gate.noEpochReader = true)],
  ])('fails closed when %s is unregistered', async (_name, unregister) => {
    const book = newBook();
    resident.add('1.7b');
    unregister();
    await resumeThrough(book);
    expectNoEviction();
  });
});

describe('the pending list (R6-1)', { retry: 0 }, () => {
  it('queues one pass per run key, oldest first, each with its own key and chapters', async () => {
    const book = newBook();
    await partialTrigger(book, ['01-one']);
    await audition(1);

    await renderTrigger(book, ['01-one'], KEY_17);
    await partialTrigger(book, ['02-two'], KEY_06); // a QA repair at another key
    await partialTrigger(book, ['03-three'], KEY_17); // merges into the 1.7B entry
    await renderTrigger(book, ['01-one'], KEY_17); // a chapter already named
    expect((await resume(book)).status).toBe(202); // the absent key is its own value
    expect(passes()).toHaveLength(1);
    await drain(book);

    expect(passes().slice(1).map((p) => [p.runModelKey, p.slugs])).toEqual([
      [KEY_17, ['01-one', '03-three']],
      [KEY_06, ['02-two']],
      [undefined, []],
    ]);
    expect(auditions.most).toBe(1);
  });

  it("maps a queued trigger's chapters by uuid, re-read when its pass starts", async () => {
    const book = newBook();
    await partialTrigger(book, ['01-one']);
    const first = await audition(1);
    await renderTrigger(book, ['01-one']);
    /* A restructure in between renumbers the chapter; its uuid stays. */
    const moved = [
      chapter(1, '01-new', 'uuid-new'),
      chapter(2, '02-one', book.chapters[0].uuid),
    ];
    writeChapters(book, moved);
    first.release();

    const queued = await audition(2);
    expect(queued.slugs).toEqual(['02-one']);
    expect(queued.chapters.map((c) => c.slug)).toEqual(['01-new', '02-one']);
    await drain(book);
  });

  it('maps a chapter with no uuid by id and slug, and skips one renumbered meanwhile', async () => {
    const book = newBook();
    const legacy = [chapter(1, '01-one'), chapter(2, '02-two')];
    writeChapters(book, legacy);
    book.chapters = legacy;
    await partialTrigger(book, ['01-one']);
    const first = await audition(1);
    await renderTrigger(book, ['01-one', '02-two']);
    writeChapters(book, [chapter(1, '01-one'), chapter(3, '03-two')]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    first.release();

    const queued = await audition(2);
    expect(queued.slugs).toEqual(['01-one']);
    expect(queued.runModelKey).toBe(KEY_17);
    expect(warn.mock.calls.map((c) => String(c[0]))).toContainEqual(
      expect.stringContaining('chapter:2:02-two matches no chapter now'),
    );
    await drain(book);
    /* The state this test wrote is what the queued pass read. */
    expect(readFileSync(join(book.dir, '.audiobook', 'state.json'), 'utf8')).toContain('03-two');
  });
});

describe('the hand-off keeps single flight (J5)', { retry: 0 }, () => {
  it('queues a trigger that arrives between a pass ending and the queued pass registering', async () => {
    const book = newBook();
    await renderTrigger(book, ['01-one']);
    const first = await audition(1);
    await renderTrigger(book, ['02-two']);
    /* Hold book-op, so the queued pass cannot register until this test lets it. */
    let letGo!: () => void;
    await new Promise<void>((held) => {
      void lock.withBookOp(
        book.id,
        () =>
          new Promise<void>((resolve) => {
            letGo = resolve;
            held();
          }),
      );
    });

    first.release();
    /* A trigger at every step of the hand-off, then one after it. */
    const injected: Promise<void>[] = [];
    for (let step = 0; step < 100; step += 1) {
      injected.push(partialTrigger(book, ['03-three']));
      await Promise.resolve();
    }
    await vi.waitFor(() => expect(lock.bookJobKinds(book.id)).toEqual([]), WAIT);
    injected.push(partialTrigger(book, ['03-three']));
    expect(passes()).toHaveLength(1);
    letGo();
    await Promise.all(injected);
    /* Two turns of book-op, so every registration asked for so far has been granted. */
    await lock.withBookOp(book.id, async () => undefined);
    await lock.withBookOp(book.id, async () => undefined);

    const queued = await audition(2);
    expect(auditions.most).toBe(1);
    expect(passes()).toHaveLength(2);
    expect([queued.runModelKey, queued.slugs]).toEqual([KEY_17, ['02-two']]);
    queued.release();
    const last = await audition(3);
    expect([last.runModelKey, last.slugs]).toEqual([KEY_06, ['03-three']]);
    await drain(book);

    expect(passes()).toHaveLength(3);
    expect(auditions.most).toBe(1);
  });
});
