/* #5439 (PR #5429 review pass 6) -- `getOrHydrateManuscript` reads `state.json`
   and parses the manuscript with no lock held. An exclude (or include) written
   while the record is COLD finds no record to update, so it neither updates one
   nor moves the store's version; a hydrate that read `state.json` BEFORE the
   write and caches AFTER it then reinstates the old `chapterHints[].excluded`,
   which analysis reads until the record is evicted.

     H0 -- control: a warm record follows the exclude route.
     H1 -- a cold exclude (the route) lands while a hydrate is parsing.
     H2 -- a cold include (the route) lands while a hydrate is parsing.
     H3 -- the drop's own write (`dropAllTakes` -> `excludeDroppedChapter`,
           no route `propagate()`) lands while a hydrate is parsing.
     H4 -- a warm record is replaced on an exclude, not evicted.
     H5 -- a cold exclude then include leaves a hydrate true to disk.

   The parse of the seeded manuscript is gated so each race is deterministic. */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

const gate = vi.hoisted(() => ({
  armed: false,
  entered: null as null | (() => void),
  release: null as null | Promise<void>,
}));

vi.mock('../parsers/index.js', async (orig) => {
  const real = (await orig()) as typeof import('../parsers/index.js');
  return {
    ...real,
    parseManuscript: async (args: Parameters<typeof real.parseManuscript>[0]) => {
      if (gate.armed && args.buffer?.toString('utf8').includes('Exclude race marker')) {
        gate.armed = false;
        gate.entered?.();
        await gate.release;
      }
      return real.parseManuscript(args);
    },
  };
});

const AUTHOR = 'Exclude Race';
const SERIES = 'S';
const TITLE = 'Exclude Race Book';
const BODY =
  '# Chapter One\n\nExclude race marker. Alpha.\n\n# Chapter Two\n\nBeta.\n\n# Chapter Three\n\nGamma.\n';

let workspaceRoot: string;
let app: Express;
let bookDir: string;
let bookId: string;
let manuscriptId: string;
let paths: typeof import('../workspace/paths.js');
let bookOp: typeof import('../workspace/book-op-lock.js');
let take: typeof import('../workspace/chapter-take.js');
let store: typeof import('../store/manuscripts.js');

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-exclude-hydrate-race-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  /* Sequential imports -- a Promise.all of dynamic imports races vi.mock factories (#2083). */
  paths = await import('../workspace/paths.js');
  bookOp = await import('../workspace/book-op-lock.js');
  take = await import('../workspace/chapter-take.js');
  store = await import('../store/manuscripts.js');
  const { bookStateRouter } = await import('./book-state.js');
  app = express();
  app.use(express.json());
  app.use('/api/books', bookStateRouter);
  bookId = paths.makeBookId(AUTHOR, SERIES, TITLE);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

afterEach(() => {
  gate.armed = false;
  gate.entered = null;
  store.removeManuscript(manuscriptId);
  rmSync(join(workspaceRoot, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  bookOp.__bookDirIndexForTest().clear();
});

function stateFor(excludedIds: number[]): Record<string, unknown> {
  return {
    bookId,
    manuscriptId,
    title: TITLE,
    author: AUTHOR,
    series: SERIES,
    seriesPosition: null,
    isStandalone: false,
    manuscriptFile: 'manuscript.md',
    castConfirmed: false,
    chapters: ['Chapter One', 'Chapter Two', 'Chapter Three'].map((title, i) => ({
      id: i + 1,
      title,
      slug: `${String(i + 1).padStart(2, '0')}-x`,
      ...(excludedIds.includes(i + 1) ? { excluded: true } : {}),
    })),
    coverGradient: ['#000', '#fff'],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    language: 'en',
  };
}

/* A unique id per case: the analysis cache under server/handoff persists across runs. */
function seed(tag: string, excludedIds: number[] = []): void {
  manuscriptId = `m_exclude_hydrate_race_${tag}_${Date.now()}`;
  bookDir = join(paths.BOOKS_ROOT, AUTHOR, SERIES, TITLE);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(join(bookDir, 'manuscript.md'), BODY);
  writeFileSync(paths.stateJsonPath(bookDir), JSON.stringify(stateFor(excludedIds)));
  writeFileSync(paths.castJsonPath(bookDir), JSON.stringify({ characters: [] }));
}

/** `excluded` of chapter 2 as `state.json` holds it on disk. */
const diskExcluded = (): boolean =>
  !!(
    JSON.parse(readFileSync(paths.stateJsonPath(bookDir), 'utf8')) as {
      chapters: Array<{ id: number; excluded?: boolean }>;
    }
  ).chapters.find((c) => c.id === 2)?.excluded;

type Rec = Awaited<ReturnType<typeof import('../store/manuscripts.js').getOrHydrateManuscript>>;
const hintExcluded = (rec: Rec): boolean => !!rec?.chapterHints.find((h) => h.id === 2)?.excluded;

/** Hold the next parse of the seeded manuscript until `release` is called. */
function armGate(): { entered: Promise<void>; release: () => void } {
  let release!: () => void;
  gate.release = new Promise<void>((r) => (release = r));
  const entered = new Promise<void>((r) => (gate.entered = r));
  gate.armed = true;
  return { entered, release };
}

/** Start a cold hydrate, hold it at the parse (after its `state.json` read), run
    `write`, release it, and answer what the hydrate returned, what the store
    holds, and what a fresh hydrate answers. */
async function raceHydrate(write: () => Promise<void>): Promise<{ first: Rec; cached: Rec; next: Rec }> {
  expect(store.getManuscript(manuscriptId)).toBeUndefined(); // the premise: cold
  const g = armGate();
  const hydrate = store.getOrHydrateManuscript(manuscriptId);
  try {
    await g.entered; // the hydrate has read state.json and is parsing
    await write();
  } finally {
    g.release();
  }
  const first = await hydrate;
  const cached = store.getManuscript(manuscriptId);
  const next = await store.getOrHydrateManuscript(manuscriptId); // what the next analysis start reads
  return { first, cached, next };
}

describe('an exclude written while the record is cold survives a racing hydrate', () => {
  it('H0 control: a warm record follows the exclude route', async () => {
    seed('h0');
    const warm = await store.getOrHydrateManuscript(manuscriptId);
    expect(hintExcluded(warm)).toBe(false);
    const res = await request(app).post(`/api/books/${bookId}/chapters/2/exclude`).send({ excluded: true });
    expect(res.status).toBe(200);
    expect(diskExcluded()).toBe(true);
    expect(hintExcluded(store.getManuscript(manuscriptId))).toBe(true);
  });

  it('H1: a cold exclude through the route during a hydrate parse -- the hints read excluded', async () => {
    seed('h1');
    const { first, cached, next } = await raceHydrate(async () => {
      const res = await request(app).post(`/api/books/${bookId}/chapters/2/exclude`).send({ excluded: true });
      expect(res.status).toBe(200);
      expect(diskExcluded()).toBe(true); // the premise: the write landed on disk
    });
    expect(hintExcluded(first)).toBe(true);
    expect(hintExcluded(cached)).toBe(true);
    expect(hintExcluded(next)).toBe(true);
  });

  it('H2: a cold include through the route during a hydrate parse -- the hints read not excluded', async () => {
    seed('h2', [2]);
    const { first, cached, next } = await raceHydrate(async () => {
      const res = await request(app).post(`/api/books/${bookId}/chapters/2/exclude`).send({ excluded: false });
      expect(res.status).toBe(200);
      expect(diskExcluded()).toBe(false); // the premise: the write landed on disk
    });
    expect(hintExcluded(first)).toBe(false);
    expect(hintExcluded(cached)).toBe(false);
    expect(hintExcluded(next)).toBe(false);
  });

  it("H3: the drop's own state write during a hydrate parse -- the hints read excluded", async () => {
    seed('h3');
    const { first, cached, next } = await raceHydrate(async () => {
      const out = await bookOp.withBookOp(bookId, (book) => take.dropAllTakes(book, '02-x', 2));
      expect(out).toBe('dropped');
      expect(diskExcluded()).toBe(true); // the premise: the write landed on disk
    });
    expect(hintExcluded(first)).toBe(true);
    expect(hintExcluded(cached)).toBe(true);
    expect(hintExcluded(next)).toBe(true);
  });

  it('H4: a warm record is replaced, not evicted, by an exclude', async () => {
    seed('h4');
    const warm = await store.getOrHydrateManuscript(manuscriptId);
    expect(warm).toBeDefined();
    const res = await request(app).post(`/api/books/${bookId}/chapters/2/exclude`).send({ excluded: true });
    expect(res.status).toBe(200);
    const after = store.getManuscript(manuscriptId);
    expect(after).toBeDefined();
    expect(after?.sourceText).toBe(warm?.sourceText);
    const others = (rec: Rec) => rec?.chapterHints.filter((h) => h.id !== 2);
    expect(others(after)).toEqual(others(warm));
    expect(hintExcluded(after)).toBe(true);
  });

  it('H5: a cold exclude then include leaves the record true to disk', async () => {
    seed('h5');
    expect(store.getManuscript(manuscriptId)).toBeUndefined(); // the premise: cold
    const ex = await request(app).post(`/api/books/${bookId}/chapters/2/exclude`).send({ excluded: true });
    expect(ex.status).toBe(200);
    expect(store.getManuscript(manuscriptId)).toBeUndefined(); // still cold
    const inc = await request(app).post(`/api/books/${bookId}/chapters/2/exclude`).send({ excluded: false });
    expect(inc.status).toBe(200);
    expect(diskExcluded()).toBe(false);
    const rec = await store.getOrHydrateManuscript(manuscriptId);
    expect(rec).toBeDefined();
    expect(hintExcluded(rec)).toBe(false);
  });
});
