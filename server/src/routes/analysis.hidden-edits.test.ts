/* #6933 -- a manuscript-edits.json that is hidden for a moment must cost an analysis no line and no
 * mark. Real analysis routes, a stub analyzer, the waits of production; only reads of the file are
 * made to miss. */

import { describe, it, expect, vi, afterAll, afterEach } from 'vitest';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

const WORKSPACE = vi.hoisted(() => {
  const fs = process.getBuiltinModule('node:fs');
  const os = process.getBuiltinModule('node:os');
  const path = process.getBuiltinModule('node:path');
  process.env.WORKSPACE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'audiobook-6933-analysis-ws-'));
  return process.env.WORKSPACE_DIR;
});

const spy = vi.hoisted(() => {
  /* Before any module reads them: this file waits as production does. */
  delete (globalThis as { castwrightAbsentRecheckMs?: number }).castwrightAbsentRecheckMs;
  delete (globalThis as { castwrightHiddenEditsWaitMs?: number }).castwrightHiddenEditsWaitMs;
  return {
    /* Reads of the edits so far. */
    reads: 0,
    /* From the `hideAt`th read (0: never) the file is not found for 75 ms. */
    hideAt: 0,
    hiddenUntil: 0,
    /* These reads miss, however late they come. */
    misses: new Set<number>(),
    /* Every read is refused, as by a program that holds the file. */
    held: false,
    /* A delete of the edits that misses the file (it was hidden) and succeeds. */
    rmMisses: false,
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const isEdits = (p: unknown): boolean => String(p).endsWith('manuscript-edits.json');
  return {
    ...real,
    readFile: (async (...args: Parameters<typeof real.readFile>) => {
      if (isEdits(args[0])) {
        const n = ++spy.reads;
        if (spy.held) throw Object.assign(new Error('mock EBUSY'), { code: 'EBUSY' });
        if (n === spy.hideAt) spy.hiddenUntil = Date.now() + 75;
        if (spy.misses.has(n) || Date.now() < spy.hiddenUntil) {
          throw Object.assign(new Error('mock ENOENT'), { code: 'ENOENT' });
        }
      }
      return real.readFile(...args);
    }) as typeof real.readFile,
    rm: (async (...args: Parameters<typeof real.rm>) => {
      if (spy.rmMisses && isEdits(args[0])) return;
      return real.rm(...args);
    }) as typeof real.rm,
  };
});
vi.mock('./ollama-health.js', () => ({
  detectOllamaDevice: vi.fn(async () => 'cuda'),
  unloadResidentOllama: vi.fn(async () => {}),
}));
vi.mock('../gpu/analyzer-device-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../gpu/analyzer-device-state.js')>()),
  setLastKnownAnalyzerDevice: vi.fn(),
}));
vi.mock('../analyzer/select-analyzer.js', async () => {
  const actual = await vi.importActual<typeof import('../analyzer/select-analyzer.js')>(
    '../analyzer/select-analyzer.js',
  );
  return {
    ...actual,
    selectAnalyzerForPhase: (opts: { phase: 'phase0' | 'phase1' }) =>
      (globalThis as unknown as Record<string, unknown>)[`__6933_${opts.phase}`],
    isPerPhaseModelSelectionActive: () => false,
  };
});

import {
  FRESH_ID,
  NARR,
  WREN_FRESH,
  canned,
  cleanupBook,
  mkBook,
  phase0,
  phase1,
  sel,
  setPhase0Hook,
  setPhase1Hook,
  resetHarness,
  type HarnessBook,
} from './__test-helpers__/analysis-job-harness.js';
import { analysisRouter } from './analysis.js';
import { ANALYSIS_CACHE_VERSION, saveAnalysisCache } from '../store/analysis-cache.js';
import { rollManuscriptEdits } from '../workspace/edits-roll.js';
import { rememberEdits, type RememberedEdits } from '../workspace/edits-read.js';

const TIMEOUT = 90_000;

interface Line {
  id: number;
  chapterId: number;
  characterId: string;
  text: string;
}
interface Edits {
  sentences: Line[];
  mergedAwayKeys?: string[];
  emptiedChapterIds?: number[];
}

const line = (id: number, characterId: string, text: string): Line => ({
  id,
  chapterId: Math.floor(id / 100),
  characterId,
  text,
});
/* Chapter 1 as the user left it: two joined lines, their speaker changed from the take's. */
const USER_LINES = [
  line(101, FRESH_ID, 'Are you sure this will work'),
  line(102, FRESH_ID, 'Wren asked. Olga nodded and looked away.'),
];
const OLD_TAKE = (chapterId: number): Line[] => [
  line(chapterId * 100 + 1, FRESH_ID, 'Are you sure this will work'),
  line(chapterId * 100 + 2, 'narrator', 'Wren asked.'),
  line(chapterId * 100 + 3, 'narrator', 'Olga nodded and looked away.'),
];
const TOMBSTONES = ['1:103'];

const books: HarnessBook[] = [];

/* `analysed` chapters hold a take in the cache; the others are the run's work. Chapter 1 carries the
   user's lines, and `emptied` chapters were emptied by the user. */
async function seed(opts: { analysed: number[]; emptied: number[]; saved?: number[] }): Promise<HarnessBook> {
  const book = mkBook([
    { ...NARR },
    { ...WREN_FRESH, voiceState: 'locked' },
  ] as unknown as Array<Record<string, unknown>>);
  books.push(book);
  const edits: Edits = {
    sentences: [...USER_LINES, ...(opts.saved ?? []).map((c) => line(c * 100 + 1, 'narrator', canned()))],
    mergedAwayKeys: TOMBSTONES,
    ...(opts.emptied.length ? { emptiedChapterIds: opts.emptied } : {}),
  };
  writeFileSync(editsPath(book), JSON.stringify(edits));
  await saveAnalysisCache(book.manuscriptId, {
    version: ANALYSIS_CACHE_VERSION,
    chapters: Object.fromEntries(opts.analysed.map((c) => [c, OLD_TAKE(c)])),
    chapterCast: Object.fromEntries(opts.analysed.map((c) => [c, [NARR, WREN_FRESH]])),
    stage1: {
      characters: [NARR, WREN_FRESH],
      chapters: [1, 2, 3].map((id) => ({ id, title: `Chapter ${id}` })),
    },
  } as never);
  (globalThis as Record<string, unknown>).__6933_phase0 = sel(phase0([NARR, WREN_FRESH]), 'phase0-model');
  (globalThis as Record<string, unknown>).__6933_phase1 = sel(phase1(FRESH_ID), 'phase1-model');
  spy.reads = 0;
  return book;
}

const editsPath = (book: HarnessBook): string => join(book.bookDir, '.audiobook', 'manuscript-edits.json');
const readBook = (book: HarnessBook): Edits => JSON.parse(readFileSync(editsPath(book), 'utf8')) as Edits;

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/manuscripts', analysisRouter);
  return a;
}

const KINDS = ['whole analysis', 'one chapter again'] as const;
type Kind = (typeof KINDS)[number];

/* Both leave chapter 1 (the user's lines) and chapter 3 (emptied) alone and analyse chapter 2. */
const seedFor = (kind: Kind): Promise<HarnessBook> =>
  seed(
    kind === 'whole analysis'
      ? { analysed: [1, 3], emptied: [3] }
      : { analysed: [1, 2, 3], emptied: [3], saved: [2] },
  );

async function analyse(kind: Kind, book: HarnessBook, body: Record<string, unknown> = {}) {
  const res =
    kind === 'whole analysis'
      ? await request(app()).post(`/api/manuscripts/${book.manuscriptId}/analysis`).send(body)
      : await request(app())
          .post(`/api/manuscripts/${book.manuscriptId}/analysis/chapters`)
          .send({ chapterIds: [2], ...body });
  return res.text;
}

/* What the file must hold after a run that analysed chapter 2. */
function outcome(book: HarnessBook) {
  const e = readBook(book);
  const of = (c: number) => e.sentences.filter((s) => s.chapterId === c).map((s) => [s.characterId, s.text]);
  const userLines = JSON.stringify(of(1)) === JSON.stringify(USER_LINES.map((s) => [s.characterId, s.text]));
  return {
    userLines,
    tombstones: JSON.stringify(e.mergedAwayKeys) === JSON.stringify(TOMBSTONES),
    emptied: JSON.stringify(e.emptiedChapterIds) === '[3]' && of(3).length === 0,
    newLines: of(2).length > 0 && of(2).every(([speaker]) => speaker === FRESH_ID),
  };
}
const ALL_KEPT = { userLines: true, tombstones: true, emptied: true, newLines: true };

/* Every chapter analysed anew, and no line of the user's old chapter 1. */
function expectOnlyNewLines(e: Edits): void {
  expect(new Set(e.sentences.map((s) => s.chapterId))).toEqual(new Set([1, 2, 3]));
  expect(e.sentences.map((s) => s.text)).not.toContain(USER_LINES[1].text);
}

afterEach(async () => {
  Object.assign(spy, { hideAt: 0, hiddenUntil: 0, held: false, rmMisses: false });
  spy.misses.clear();
  resetHarness();
  for (const book of books.splice(0)) await cleanupBook(book);
});
afterAll(() => rmSync(WORKSPACE, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

describe('an analysis over a hidden sentences file (#6933)', { timeout: TIMEOUT }, () => {
  it.each(KINDS)('%s: hidden from any single read, no line and no mark is lost', async (kind) => {
    const clean = await seedFor(kind);
    await analyse(kind, clean);
    const reads = spy.reads;
    expect(outcome(clean)).toEqual(ALL_KEPT);

    const table: Array<Record<string, unknown>> = [];
    for (let hidden = 1; hidden <= reads; hidden++) {
      const book = await seedFor(kind);
      Object.assign(spy, { hideAt: hidden, hiddenUntil: 0 });
      await analyse(kind, book);
      spy.hideAt = 0;
      table.push({ hidden: `${hidden} of ${reads}`, ...outcome(book) });
    }
    console.log(`TABLE ${kind}\n${table.map((r) => JSON.stringify(r)).join('\n')}`);
    expect(table.map(({ hidden: _, ...rest }) => rest)).toEqual(table.map(() => ALL_KEPT));
  });

  it.each(KINDS)('%s: the start reads the file once', async (kind) => {
    const book = await seedFor(kind);
    let atFirstCall: number | undefined;
    const note = (): void => {
      atFirstCall ??= spy.reads;
    };
    setPhase0Hook(note);
    setPhase1Hook(note);
    (globalThis as Record<string, unknown>).__6933_phase0 = sel(phase0([NARR, WREN_FRESH]), 'phase0-model');
    (globalThis as Record<string, unknown>).__6933_phase1 = sel(phase1(FRESH_ID), 'phase1-model');
    await analyse(kind, book);
    expect(atFirstCall).toBe(1);
  });

  it.each(KINDS)('%s: hidden at the last interim save and the final save together', async (kind) => {
    const clean = await seedFor(kind);
    await analyse(kind, clean);
    const reads = spy.reads;

    const book = await seedFor(kind);
    spy.misses = new Set([reads - 1, reads]);
    await analyse(kind, book);
    expect(outcome(book)).toEqual(ALL_KEPT);
  });

  it('hidden at an interim save, then Pause, then resume: nothing is lost', async () => {
    const book = await seed({ analysed: [1], emptied: [] });
    const chapter2Saved = (): boolean => readBook(book).sentences.some((s) => s.chapterId === 2);
    setPhase1Hook(async (chapterId) => {
      if (chapterId !== 3) return;
      await vi.waitFor(() => expect(chapter2Saved()).toBe(true), { timeout: 20_000 });
      await request(app()).post(`/api/manuscripts/${book.manuscriptId}/analysis/pause`);
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    });
    (globalThis as Record<string, unknown>).__6933_phase1 = sel(phase1(FRESH_ID), 'phase1-model');
    spy.misses = new Set([2]); // 1 is the start's read, 2 the first interim save's
    await analyse('whole analysis', book);

    const paused = readBook(book);
    expect(paused.sentences.filter((s) => s.chapterId === 1)).toEqual(
      USER_LINES.map((s) => expect.objectContaining({ characterId: s.characterId, text: s.text })),
    );
    expect(paused.mergedAwayKeys).toEqual(TOMBSTONES);

    spy.misses.clear();
    setPhase1Hook(undefined);
    (globalThis as Record<string, unknown>).__6933_phase1 = sel(phase1(FRESH_ID), 'phase1-model');
    await analyse('whole analysis', book);
    const done = readBook(book);
    expect(done.mergedAwayKeys).toEqual(TOMBSTONES);
    expect(done.sentences.filter((s) => s.chapterId === 1)).toEqual(
      USER_LINES.map((s) => expect.objectContaining({ characterId: s.characterId, text: s.text })),
    );
    expect(new Set(done.sentences.map((s) => s.chapterId))).toEqual(new Set([1, 2, 3]));
  });

  /* A hidden file makes the Start fresh delete succeed without deleting it. It is back for the
     run's first read and hidden again at every save. */
  it('Start fresh remembers nothing of the old lines and marks', async () => {
    const book = await seed({ analysed: [1, 2, 3], emptied: [3] });
    spy.rmMisses = true;
    spy.misses = new Set(Array.from({ length: 20 }, (_, i) => i + 2));
    await analyse('whole analysis', book, { fresh: true });
    const e = readBook(book);
    expect(e.mergedAwayKeys).toBeUndefined();
    expect(e.emptiedChapterIds).toBeUndefined();
    expectOnlyNewLines(e);
  });

  it('Start fresh brings nothing back when the file was hidden just before', async () => {
    const book = await seed({ analysed: [1, 2, 3], emptied: [3] });
    spy.hideAt = 1;
    await analyse('whole analysis', book, { fresh: true });
    const e = readBook(book);
    expect(e.mergedAwayKeys).toBeUndefined();
    expect(e.emptiedChapterIds).toBeUndefined();
    expectOnlyNewLines(e);
  });

  /* Red when: nothing is remembered for edits that are keyed to an older chapter list. */
  it('edits older than the chapter list: a hide at every save keeps the marks', async () => {
    const book = await seed({ analysed: [1, 3], emptied: [3] });
    const statePath = join(book.bookDir, '.audiobook', 'state.json');
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    writeFileSync(statePath, JSON.stringify({ ...state, sentencesPredateChapters: true }));
    spy.misses = new Set(Array.from({ length: 20 }, (_, i) => i + 2));
    await analyse('whole analysis', book);
    expect(readBook(book).mergedAwayKeys).toEqual(TOMBSTONES);
  });

  it.each(KINDS)('%s: a damaged file is refused and left as it is', async (kind) => {
    const book = await seedFor(kind);
    writeFileSync(editsPath(book), '{ not json');
    const text = await analyse(kind, book);
    expect(text).toContain('"kind":"error"');
    expect(readFileSync(editsPath(book), 'utf8')).toBe('{ not json');
  });

  it.each(KINDS)('%s: a held file is refused and left as it is', async (kind) => {
    const book = await seedFor(kind);
    const before = readFileSync(editsPath(book), 'utf8');
    spy.held = true;
    const text = await analyse(kind, book);
    expect(text).toContain('"kind":"error"');
    expect(readFileSync(editsPath(book), 'utf8')).toBe(before);
  });
});

describe('the interim save remembers what it wrote (#6933)', () => {
  /* Red when: the memory is the caller's own object. */
  it('a later change to the caller\'s rows does not reach the memory', () => {
    const content = { sentences: [line(101, FRESH_ID, 'Kept.')], mergedAwayKeys: [...TOMBSTONES] };
    const remembered: RememberedEdits = {};
    rememberEdits(remembered, content);
    content.sentences[0].characterId = 'narrator';
    content.mergedAwayKeys.push('1:104');
    expect(remembered.content).toEqual({
      sentences: [line(101, FRESH_ID, 'Kept.')],
      mergedAwayKeys: TOMBSTONES,
    });
  });

  it('the second of two saves keeps the lines the first one wrote', async () => {
    const book = mkBook([{ ...NARR }] as unknown as Array<Record<string, unknown>>);
    books.push(book);
    mkdirSync(dirname(editsPath(book)), { recursive: true });
    writeFileSync(editsPath(book), JSON.stringify({ sentences: USER_LINES, mergedAwayKeys: TOMBSTONES }));
    const remembered = {};
    const save = (chapterId: number) =>
      rollManuscriptEdits(
        { manuscriptId: book.manuscriptId, candidateBookDir: book.bookDir, mode: 'drop' },
        () => ({ sentences: [line(chapterId * 100 + 1, FRESH_ID, 'New.')], chapterIds: [chapterId] }),
        book.bookId,
        (rows) => rows,
        undefined,
        remembered,
      );
    await save(2);
    rmSync(editsPath(book));
    await save(3);
    const e = readBook(book);
    expect(e.sentences.map((s) => s.id)).toEqual([101, 102, 201, 301]);
    expect(e.mergedAwayKeys).toEqual(TOMBSTONES);
  });
});
