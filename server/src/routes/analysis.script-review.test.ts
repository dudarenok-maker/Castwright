/* #7130 -- saved script-review suggestions name a line by its chapter and number. An analysis
   that stores new lines for a chapter must take that chapter's suggestions out first, or Apply
   changes whatever lines now have those numbers. Real jobs, real routes, real files. */
import { describe, it, expect, vi, afterAll, afterEach } from 'vitest';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';

const WORKSPACE = vi.hoisted(() => {
  const fs = process.getBuiltinModule('node:fs');
  const os = process.getBuiltinModule('node:os');
  const path = process.getBuiltinModule('node:path');
  process.env.WORKSPACE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'audiobook-7130-ws-'));
  process.env.USER_SETTINGS_FILE = path.join(process.env.WORKSPACE_DIR, 'user-settings.json');
  return process.env.WORKSPACE_DIR;
});
afterAll(() => rmSync(WORKSPACE, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const fault = vi.hoisted(() => ({
  /** How many writes of the saved list fail. */
  ledgerWrites: 0,
  /** How many writes of the edits fail. */
  editsWrites: 0,
  /** How long a wait for the ledger lock may take (ms); 0 is the real 10 s. */
  ledgerWait: 0,
  /** The next reads of the saved list that find no file. */
  ledgerHidden: 0,
  /** What the ledger held at each write of the edits. */
  atEditsWrite: [] as string[][],
}));
const savedChapters = (dir: string): string[] => {
  try {
    return Object.keys(JSON.parse(readFileSync(join(dir, 'script-review-pending.json'), 'utf8')).entries);
  } catch {
    return [];
  }
};

import {
  FRESH_ID,
  NARR,
  PHASE1_GLOBAL,
  abortAtFirstPhase1,
  cleanupBook,
  mkBook,
  phase1,
  readEdits,
  resetHarness,
  runJob,
  sel,
  setPhase1Hook,
  getLastJob,
  type HarnessBook,
  type Sent,
} from './__test-helpers__/analysis-job-harness.js';
import type { Analyzer } from '../analyzer/index.js';
import { clearAnalysisCache } from '../store/analysis-cache.js';
import { analysisRouter } from './analysis.js';
import { scriptReviewRouter } from './script-review.js';
import { bookStateRouter } from './book-state.js';
import { runBookJob } from '../workspace/book-jobs.js';
import { BOOK_GONE, bookJobKinds, type BookJobKind } from '../workspace/book-op-lock.js';
import { __keyWaitersForTest } from '../workspace/file-lock.js';
import { withLedgerLock } from '../workspace/script-review-ledger.js';

vi.mock('../workspace/state-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/state-io.js')>();
  return {
    ...actual,
    readJson: vi.fn(async (path: string) => {
      if (fault.ledgerHidden > 0 && path.endsWith('script-review-pending.json')) {
        fault.ledgerHidden -= 1;
        return null;
      }
      return actual.readJson(path);
    }),
    writeJsonAtomic: async (...args: Parameters<typeof actual.writeJsonAtomic>) => {
      if (fault.ledgerWrites > 0 && String(args[0]).endsWith('script-review-pending.json')) {
        fault.ledgerWrites -= 1;
        throw Object.assign(new Error(`EPERM: operation not permitted, open '${args[0]}'`), {
          code: 'EPERM',
          syscall: 'open',
          path: String(args[0]),
        });
      }
      return actual.writeJsonAtomic(...args);
    },
  };
});
vi.mock('../workspace/file-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/file-lock.js')>();
  const withKeyLock: typeof actual.withKeyLock = (key, fn, timeoutMs) =>
    actual.withKeyLock(
      key,
      fn,
      (key.startsWith('script-review-ledger:') && fault.ledgerWait) || timeoutMs,
    );
  return { ...actual, withKeyLock };
});
vi.mock('../workspace/ordered-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/ordered-write.js')>();
  return {
    ...actual,
    writeJsonAtomicOrdered: async (...args: Parameters<typeof actual.writeJsonAtomicOrdered>) => {
      if (String(args[0]).endsWith('manuscript-edits.json')) {
        fault.atEditsWrite.push(savedChapters(join(String(args[0]), '..')));
        if (fault.editsWrites > 0) {
          fault.editsWrites -= 1;
          throw new Error('edits write boom');
        }
      }
      return actual.writeJsonAtomicOrdered(...args);
    },
  };
});
vi.mock('../store/cast-id-history.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../store/cast-id-history.js')>();
  return { ...actual, retireCharacterId: vi.fn(actual.retireCharacterId) };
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
    selectAnalyzerForPhase: (opts: { phase: 'phase0' | 'phase1' }) => {
      const g = globalThis as Record<string, unknown>;
      if (opts.phase === 'phase1' && g.__single_matcher_phase1) return g.__single_matcher_phase1;
      return actual.selectAnalyzerForPhase(
        opts as Parameters<typeof actual.selectAnalyzerForPhase>[0],
      );
    },
    isPerPhaseModelSelectionActive: () => false,
  };
});

/* ---- a reviewed book ------------------------------------------------------- */

const OLD = 'Are you sure this will work';
const NEW = 'Olga nodded and looked away.';
const keyOf = (chapterId: number) => `${chapterId}:1:strip_tag`;

const rewritten = (change: (text: string) => string): Analyzer => {
  const base = phase1(FRESH_ID);
  return {
    ...base,
    runStage2Chapter: (async (...args: Parameters<Analyzer['runStage2Chapter']>) => {
      const out = await base.runStage2Chapter(...args);
      return { ...out, sentences: out.sentences.map((s) => ({ ...s, text: change(s.text) })) };
    }) as Analyzer['runStage2Chapter'],
  };
};
/** An analyzer whose line 1 of every chapter is another line of its text. */
const otherLines = () => rewritten((text) => (text === OLD ? NEW : text));
const again = (chapters?: number[]) => ({ phase1: otherLines(), seedCache: false, chapters });

/** Line 1 of every chapter. */
const textsOf = (book: HarnessBook) =>
  readEdits(book.bookDir).filter((s) => s.id === 1).map((s) => s.text);

const ledgerPath = (book: HarnessBook) =>
  join(book.bookDir, '.audiobook', 'script-review-pending.json');

const books: HarnessBook[] = [];
/** A book whose three chapters were analysed and then reviewed: one suggestion per chapter. */
async function reviewedBook(opts: { ledger?: boolean; phase1?: Analyzer } = {}): Promise<HarnessBook> {
  const book = mkBook([{ ...NARR }]);
  books.push(book);
  await runJob('subset')(book, undefined, { phase1: opts.phase1 });
  if (!opts.phase1) expect(textsOf(book)).toEqual([OLD, OLD, OLD]);
  if (opts.ledger !== false) {
    writeFileSync(
      ledgerPath(book),
      JSON.stringify({
        nextVersion: 4,
        entries: Object.fromEntries(
          [1, 2, 3].map((c) => [
            c,
            {
              manuscriptId: book.manuscriptId,
              version: c,
              ops: [{ id: 1, op: 'strip_tag', newText: OLD, rationale: 'tag' }],
              selected: { [keyOf(c)]: false },
              completedAt: '2027-01-01T00:00:00.000Z',
            },
          ]),
        ),
      }),
    );
  }
  fault.atEditsWrite = [];
  return book;
}

const app = express();
app.use(express.json());
app.use('/api/manuscripts', analysisRouter);
app.use('/api/books', scriptReviewRouter);
app.use('/api/books', bookStateRouter);

type Saved = Record<string, { version: number; ops: Array<{ id: number }>; selected: Record<string, boolean> }>;
const saved = async (book: HarnessBook): Promise<Saved> =>
  (await request(app).get(`/api/books/${book.bookId}/script-review/state`)).body.entries;

/** The suggestions the saved list still offers for a line that no longer says what it said. */
async function onWrongLines(book: HarnessBook): Promise<string[]> {
  const now = new Map(readEdits(book.bookDir).map((s) => [`${s.chapterId}:${s.id}`, s.text]));
  return Object.entries(await saved(book)).flatMap(([chapter, e]) =>
    e.ops.map((o) => `${chapter}:${o.id}`).filter((line) => now.has(line) && now.get(line) !== OLD),
  );
}
const logsOf = (events: Sent[]) => events.filter((e) => e.kind === 'log').map((e) => String(e.message));
const told = (events: Sent[]) => logsOf(events).filter((m) => m.includes('script-review suggestion'));

afterEach(async () => {
  resetHarness();
  fault.ledgerWrites = 0;
  fault.editsWrites = 0;
  fault.ledgerWait = 0;
  fault.ledgerHidden = 0;
  fault.atEditsWrite = [];
  for (const b of books.splice(0)) await cleanupBook(b);
});

describe('an analysis that stores new lines (#7130)', () => {
  it('one chapter: its suggestions go, the other chapters keep theirs, ticks and versions included', async () => {
    const book = await reviewedBook();
    const before = await saved(book);
    const events = await runJob('subset')(book, undefined, again([2]));
    expect(textsOf(book)).toEqual([OLD, NEW, OLD]);
    expect(await onWrongLines(book)).toEqual([]);
    expect(await saved(book)).toEqual({ 1: before[1], 3: before[3] });
    expect(told(events)).toHaveLength(1);
    expect(told(events)[0]).toMatch(/^Removed 1 saved script-review suggestion/);
  });

  it.each([{ requestedFresh: false }, { requestedFresh: true }])(
    'whole book (%o): every replaced chapter loses its suggestions',
    async (opts) => {
      const book = await reviewedBook();
      await clearAnalysisCache(book.manuscriptId);
      await runJob('main')(book, undefined, { ...opts, phase1: otherLines() });
      expect(textsOf(book)).toEqual([NEW, NEW, NEW]);
      expect(await onWrongLines(book)).toEqual([]);
      expect(await saved(book)).toEqual({});
    },
  );

  it('the suggestions are out before the new lines are written, at every write', async () => {
    const book = await reviewedBook();
    await runJob('subset')(book, undefined, again([2]));
    expect(fault.atEditsWrite.length).toBeGreaterThan(1);
    expect(fault.atEditsWrite.every((chapters) => !chapters.includes('2'))).toBe(true);
  });

  it('a run stopped after one chapter removes that chapter’s only', async () => {
    const book = await reviewedBook();
    const abort = abortAtFirstPhase1();
    setPhase1Hook((c) => (c === 2 ? abort(c) : undefined));
    await runJob('subset')(book, undefined, again([1, 2]));
    expect(getLastJob()?.controller.signal.aborted).toBe(true);
    expect(await onWrongLines(book)).toEqual([]);
    expect(Object.keys(await saved(book))).toEqual(['2', '3']);

    resetHarness();
    await runJob('subset')(book, undefined, again([2])); // the run is taken up again later
    expect(textsOf(book)).toEqual([NEW, NEW, OLD]);
    expect(await onWrongLines(book)).toEqual([]);
    expect(Object.keys(await saved(book))).toEqual(['3']);
  });

  it('an analysis that answers the same lines again removes nothing', async () => {
    const book = await reviewedBook();
    const before = await saved(book);
    const events = await runJob('subset')(book, undefined, { chapters: [2], seedCache: false });
    expect(await saved(book)).toEqual(before);
    expect(told(events)).toEqual([]);
  });
});

/** Line 1 of chapter 1 as the page saves it once the user has changed it. */
function editOnPage(book: HarnessBook, pieces: string[]): void {
  const path = join(book.bookDir, '.audiobook', 'manuscript-edits.json');
  const edits = JSON.parse(readFileSync(path, 'utf8'));
  const at = edits.sentences.findIndex((s: { chapterId: number; id: number }) => s.chapterId === 1 && s.id === 1);
  const line = edits.sentences[at];
  const highest = Math.max(...edits.sentences.map((s: { id: number }) => s.id));
  edits.sentences.splice(at, 1, ...pieces.map((text, i) => ({ ...line, text, id: i === 0 ? line.id : highest + i })));
  writeFileSync(path, JSON.stringify(edits));
}

describe('a chapter nobody analysed keeps its suggestions, however its lines are spaced (#7130)', () => {
  it.each([
    ['edited, no space at its edges', ['Are you quite sure this will work']],
    ['split', ['Are ', 'you', ' sure this will work']],
  ])('chapter 1 was %s on the page, chapter 2 is analysed again', async (_name, pieces) => {
    const book = await reviewedBook();
    editOnPage(book, pieces);
    const before = await saved(book);
    await runJob('subset')(book, undefined, again([2]));
    expect(await saved(book)).toEqual({ 1: before[1], 3: before[3] });
  });

  it('a whole-book run that analyses no chapter removes nothing', async () => {
    const book = await reviewedBook();
    editOnPage(book, ['Are ', 'you', ' sure this will work']);
    const before = await saved(book);
    const events = await runJob('main')(book, undefined, { phase1: otherLines() });
    expect(events.some((e) => e.kind === 'result')).toBe(true);
    expect(textsOf(book)).toEqual(['Are', OLD, OLD]);
    expect(await saved(book)).toEqual(before);
    expect(told(events)).toEqual([]);
  });

  it('the analyzer had answered lines with a line break in them', async () => {
    const book = await reviewedBook({ phase1: rewritten((t) => t.replace('you sure', 'you\nsure')) });
    expect(textsOf(book)).toEqual(Array(3).fill(OLD.replace('you sure', 'you\nsure')));
    const before = await saved(book);
    await runJob('subset')(book, undefined, again([2]));
    expect(await saved(book)).toEqual({ 1: before[1], 3: before[3] });
  });
});

describe('a saved list that cannot be changed (#7130)', () => {
  it('no new line is stored, the run fails, and no path is sent', async () => {
    const book = await reviewedBook();
    fault.ledgerWrites = Infinity;
    const events = await runJob('subset')(book, undefined, again([2]));
    expect(textsOf(book)).toEqual([OLD, OLD, OLD]);
    expect(Object.keys(await saved(book))).toEqual(['1', '2', '3']);
    expect(events.some((e) => e.kind === 'result')).toBe(false);
    const errors = JSON.stringify(events.filter((e) => e.kind === 'error'));
    expect(errors).not.toBe('[]');
    expect(errors).not.toMatch(/script-review|EPERM|audiobook-7130/);
  });

  it('a failure while the run goes on is made good at its end', async () => {
    const book = await reviewedBook();
    fault.ledgerWrites = 1;
    const events = await runJob('subset')(book, undefined, again([2]));
    expect(textsOf(book)).toEqual([OLD, NEW, OLD]);
    expect(Object.keys(await saved(book))).toEqual(['1', '3']);
    expect(told(events)).toHaveLength(1);
  });

  it('lines that could not be written cost the suggestions, never a wrong line', async () => {
    const book = await reviewedBook();
    fault.editsWrites = Infinity;
    await runJob('subset')(book, undefined, again([2]));
    expect(textsOf(book)).toEqual([OLD, OLD, OLD]);
    expect(Object.keys(await saved(book))).toEqual(['1', '3']);
  });

  it('a wait for its lock that runs out: no new line is stored, the run fails, and no key is sent', async () => {
    const book = await reviewedBook();
    let open!: () => void;
    const held = withLedgerLock(book.bookId, () => new Promise<void>((r) => (open = r)));
    fault.ledgerWait = 50;
    try {
      const events = await runJob('subset')(book, undefined, again([2]));
      expect(textsOf(book)).toEqual([OLD, OLD, OLD]);
      expect(Object.keys(await saved(book))).toEqual(['1', '2', '3']);
      expect(events.some((e) => e.kind === 'result')).toBe(false);
      const errors = events.filter((e) => e.kind === 'error');
      expect(errors).toMatchObject([{ code: 'lock-contention' }]);
      expect(JSON.stringify(errors)).not.toMatch(/script-review-ledger|audiobook-7130/);
    } finally {
      open();
      await held;
    }
    await runJob('subset')(book, undefined, again([2]));
    expect(textsOf(book)).toEqual([OLD, NEW, OLD]);
    expect(Object.keys(await saved(book))).toEqual(['1', '3']);
  });

  it('a list hidden for a moment is looked at again once the lines are stored', async () => {
    const book = await reviewedBook();
    fault.ledgerHidden = 1;
    const events = await runJob('subset')(book, undefined, again([2]));
    expect(textsOf(book)).toEqual([OLD, NEW, OLD]);
    expect(Object.keys(await saved(book))).toEqual(['1', '3']);
    expect(told(events)).toHaveLength(1);
  });

  it('a list hidden until the final write, the only one that lands, is found after it', async () => {
    const book = await reviewedBook();
    fault.editsWrites = 1; // the chapter's own write
    fault.ledgerHidden = 2; // the look before it, and the one before the final write
    const events = await runJob('subset')(book, undefined, again([2]));
    expect(fault.atEditsWrite).toHaveLength(2);
    expect(textsOf(book)).toEqual([OLD, NEW, OLD]);
    expect(Object.keys(await saved(book))).toEqual(['1', '3']);
    expect(told(events)).toHaveLength(1);
  });

  it('a book with no saved list never waits on its lock', async () => {
    const book = await reviewedBook({ ledger: false });
    let open!: () => void;
    const held = withLedgerLock(book.bookId, () => new Promise<void>((r) => (open = r)));
    try {
      const events = await runJob('subset')(book, undefined, again([2]));
      expect(events.some((e) => e.kind === 'result')).toBe(true);
      expect(__keyWaitersForTest(`script-review-ledger:${book.bookId}`)).toBe(0);
    } finally {
      open();
      await held;
    }
  });
});

describe('a review and an analysis of one book exclude each other (#7130)', () => {
  const startOver = { chapterId: 1, discardChapterIds: [1] };
  async function holdJob(bookId: string, kind: BookJobKind) {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const reg = await runBookJob(bookId, kind, () => gate);
    if (reg === BOOK_GONE) throw new Error('test setup: book not found');
    return async () => {
      open();
      await reg.done;
    };
  }

  it.each(['main', 'subset'] as const)('a %s analysis is refused while the script is reviewed', async (kind) => {
    const book = await reviewedBook();
    const finish = await holdJob(book.bookId, 'script-review');
    try {
      const res = await request(app)
        .post(`/api/manuscripts/${book.manuscriptId}/analysis${kind === 'main' ? '' : '/chapters'}`)
        .send(kind === 'main' ? {} : { chapterIds: [1] });
      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        code: 'book_busy',
        error:
          'This book is busy (reviewing the script). Analysis would replace the lines being reviewed, so it was not started. Cancel the review or wait for it to finish, then try again.',
      });
      expect(bookJobKinds(book.bookId)).toEqual(['script-review']);
      expect(textsOf(book)).toEqual([OLD, OLD, OLD]);
    } finally {
      await finish();
    }
  });

  it('a review that starts over removes the old suggestions of its chapters once it runs', async () => {
    const book = await reviewedBook();
    const before = await saved(book);
    (globalThis as Record<string, unknown>)[PHASE1_GLOBAL] = sel(phase1(FRESH_ID), 'review-model');
    const res = await request(app).post(`/api/books/${book.bookId}/script-review`).send(startOver);
    expect(res.status).toBe(200);
    expect(await saved(book)).toEqual({ 2: before[2], 3: before[3] });
  });

  it('a review that cannot remove them loses nothing, sends no path and leaves the book free', async () => {
    const book = await reviewedBook();
    const before = await saved(book);
    (globalThis as Record<string, unknown>)[PHASE1_GLOBAL] = sel(phase1(FRESH_ID), 'review-model');
    fault.ledgerWrites = Infinity;
    const res = await request(app).post(`/api/books/${book.bookId}/script-review`).send(startOver);
    expect(res.text).toContain('"kind":"error"');
    expect(res.text).not.toContain('"chapterIndex"'); // the event at which the page drops its copy
    expect(res.text).not.toMatch(/script-review-pending|EPERM|audiobook-7130/);
    expect(bookJobKinds(book.bookId)).toEqual([]);
    expect(await saved(book)).toEqual(before);
  });

  it('a review is refused while the book is analysed, and stores nothing', async () => {
    const book = await reviewedBook();
    const before = await saved(book);
    const finish = await holdJob(book.bookId, 'analysis');
    try {
      const res = await request(app).post(`/api/books/${book.bookId}/script-review`).send(startOver);
      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        code: 'book_busy',
        error:
          'This book is busy (analysing). Its lines are being replaced, so the review was not started. Wait for the analysis to finish, then try again.',
      });
      expect(bookJobKinds(book.bookId)).toEqual(['analysis']);
      expect(await saved(book)).toEqual(before);
    } finally {
      await finish();
    }
  });
});
