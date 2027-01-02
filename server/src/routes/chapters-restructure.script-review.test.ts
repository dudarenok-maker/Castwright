/* #7120 -- saved script-review suggestions are stored under their chapter number and line number,
   so a chapter change has to carry them along. Real route, real ledger, real files.
   The fixture is shared with the page's test (script-review-diff.restructure.test.tsx). */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import fixture from './__fixtures__/script-review-restructure.json' with { type: 'json' };

const fault = vi.hoisted(() => ({
  edits: false,
  state: false,
  /** Fail the Nth ledger write from now (1 = the next one); 0 = none. */
  ledgerWrite: 0,
  /** The next N reads of the ledger find no file, as when a sync tool hides it. */
  ledgerMisses: 0,
}));
vi.mock('../workspace/state-io.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/state-io.js')>();
  return {
    ...real,
    readJson: async (path: string) => {
      if (path.endsWith('script-review-pending.json') && fault.ledgerMisses) {
        fault.ledgerMisses--;
        return null;
      }
      return real.readJson(path);
    },
    writeJsonAtomic: async (...args: Parameters<typeof real.writeJsonAtomic>) => {
      const path = String(args[0]);
      if (fault.edits && path.endsWith('manuscript-edits.json')) throw new Error('edits write boom');
      if (path.endsWith('script-review-pending.json') && fault.ledgerWrite && --fault.ledgerWrite === 0) {
        throw new Error('ledger write boom');
      }
      return real.writeJsonAtomic(...args);
    },
  };
});
vi.mock('../workspace/state-migrate.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/state-migrate.js')>();
  return {
    ...real,
    writeStateJsonAtomic: async (...args: Parameters<typeof real.writeStateJsonAtomic>) => {
      if (fault.state) throw new Error('state write boom');
      return real.writeStateJsonAtomic(...args);
    },
  };
});

const AUTHOR = 'Review Carry Test';
const SERIES = 'Standalones';
const TITLE = 'Review Carry Book';
const MANUSCRIPT_ID = 'm_review_carry_test';
const NAMES = ['One', 'Two', 'Three'];

type Line = [number, number, string];
type Saved = Record<string, { ops: unknown[][]; selected: Record<string, boolean> }>;
type Entry = { version: number; ops: unknown[]; selected: Record<string, boolean>; manuscriptId: string };

const ops = fixture.ops as Record<string, Record<string, unknown>>;
/** `[label, id, mergeIds?]` -> the suggestion as it sits in the ledger. */
const opsOf = (rows: unknown[][]) =>
  rows.map(([label, id, mergeIds]) => ({
    ...ops[label as string],
    id,
    ...(mergeIds ? { mergeIds } : {}),
  }));

let workspaceRoot: string;
let bookDir: string;
let app: Express;
let bookId: string;
let cachePath: string;

const path = (name: string) => join(bookDir, '.audiobook', name);
const ledgerPath = () => path('script-review-pending.json');
const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T;
const readLedger = () => readJson<{ nextVersion: number; entries: Record<string, Entry> }>(ledgerPath());
const linesOnDisk = (): Line[] =>
  readJson<{ sentences: Array<{ id: number; chapterId: number; text: string }> }>(
    path('manuscript-edits.json'),
  ).sentences.map((s) => [s.chapterId, s.id, s.text]);

function seed(): void {
  const body = NAMES.map(
    (name, i) =>
      `# Chapter ${name}\n\n${fixture.before
        .filter((l) => l[0] === i + 1)
        .map((l) => l[2])
        .join('\n')}\n`,
  ).join('\n');
  writeFileSync(join(bookDir, 'manuscript.md'), body);
  writeFileSync(
    path('state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: MANUSCRIPT_ID,
      title: TITLE,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.md',
      castConfirmed: true,
      chapters: NAMES.map((name, i) => ({
        id: i + 1,
        title: `Chapter ${name}`,
        slug: `0${i + 1}-chapter-${name.toLowerCase()}`,
      })),
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(
    path('manuscript-edits.json'),
    JSON.stringify({
      sentences: (fixture.before as Line[]).map(([chapterId, id, text]) => ({
        chapterId,
        id,
        text,
        characterId: 'narr',
      })),
    }),
  );
  const saved = fixture.saved as Saved;
  writeFileSync(
    ledgerPath(),
    JSON.stringify({
      nextVersion: 4,
      entries: Object.fromEntries(
        Object.entries(saved).map(([chapter, e]) => [
          chapter,
          {
            manuscriptId: MANUSCRIPT_ID,
            version: Number(chapter),
            ops: opsOf(e.ops),
            selected: e.selected,
            completedAt: '2027-01-01T00:00:00.000Z',
          },
        ]),
      ),
    }),
  );
}

const post = (route: string, body: object) =>
  request(app).post(`/api/books/${bookId}/chapters/${route}`).send(body);
const droppedSentences = (warnings: string[]) =>
  warnings.filter((w) => w.includes('script-review suggestion'));

beforeAll(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'audiobook-review-carry-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  const { chaptersRestructureRouter } = await import('./chapters-restructure.js');
  const { makeBookId, analysisCacheDir } = await import('../workspace/paths.js');
  mkdirSync(analysisCacheDir(), { recursive: true });
  bookId = makeBookId(AUTHOR, SERIES, TITLE);
  cachePath = join(analysisCacheDir(), `${MANUSCRIPT_ID}.json`);
  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  app = express();
  app.use(express.json());
  app.use('/api/books', chaptersRestructureRouter);
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (existsSync(cachePath)) rmSync(cachePath, { force: true });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(async () => {
  Object.assign(fault, { edits: false, state: false, ledgerWrite: 0, ledgerMisses: 0 });
  for (const name of readdirSync(join(bookDir, '.audiobook'))) {
    rmSync(join(bookDir, '.audiobook', name), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
  if (existsSync(cachePath)) rmSync(cachePath, { force: true });
  const { removeManuscript } = await import('../store/manuscripts.js');
  removeManuscript(MANUSCRIPT_ID);
  seed();
});

describe('#7120 -- a chapter change carries the saved script-review suggestions', () => {
  it.each(fixture.cases.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    const before = readLedger();
    const res = await post(c.route, c.body);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(linesOnDisk()).toEqual(c.after);

    const after = readLedger();
    const expected = c.entries as unknown as Saved;
    expect(Object.keys(after.entries).sort()).toEqual(Object.keys(expected).sort());
    for (const [chapter, entry] of Object.entries(expected)) {
      const got = after.entries[chapter]!;
      expect(got.ops, `chapter ${chapter}`).toEqual(opsOf(entry.ops));
      expect(got.selected, `chapter ${chapter}`).toEqual(entry.selected);
      if ((c.unchanged as string[]).includes(chapter)) expect(got).toEqual(before.entries[chapter]);
      /* A new version, so another tab's late write is refused. */
      else expect(got.version, `chapter ${chapter}`).toBeGreaterThanOrEqual(before.nextVersion);
    }
    const versions = Object.values(after.entries).map((e) => e.version);
    expect(new Set(versions).size).toBe(versions.length);
    expect(after.nextVersion).toBeGreaterThan(Math.max(...versions));

    const said = droppedSentences(res.body.warnings);
    if (c.dropped === 0) expect(said).toEqual([]);
    else expect(said).toEqual([expect.stringContaining(`${c.dropped} script-review suggestion`)]);
  });

  it('a ledger missed at the first read is carried at the second', async () => {
    fault.ledgerMisses = 1;
    const res = await post('reorder', { order: [2, 1, 3] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const swap = fixture.cases[0]!.entries as unknown as Saved;
    for (const [chapter, entry] of Object.entries(swap)) {
      expect(readLedger().entries[chapter]!.ops, `chapter ${chapter}`).toEqual(opsOf(entry.ops));
    }
    expect(droppedSentences(res.body.warnings)).toEqual([]);
  });

  it('a ledger missed at the first read, and the sentences not written: taken out', async () => {
    const untouched = readLedger().entries['3'];
    fault.ledgerMisses = 1;
    fault.edits = true;
    expect((await post('reorder', { order: [2, 1, 3] })).status).toBe(500);
    expect(readLedger().entries).toEqual({ '3': untouched });
  });

  /* A join's own `id` is unused (chapter-chunker.ts): only its `mergeIds` name lines. */
  it('a join whose own id is no line of the chapter follows its mergeIds', async () => {
    const ledger = readLedger();
    const chapter = ledger.entries['2']!;
    chapter.ops = [{ ...ops.B2, id: 9 }];
    chapter.selected = { '2:9:merge': false };
    writeFileSync(ledgerPath(), JSON.stringify(ledger));
    const res = await post('reorder', { order: [2, 1, 3] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(readLedger().entries['1']!.ops).toEqual([{ ...ops.B2, id: 2, mergeIds: [2, 3] }]);
    expect(readLedger().entries['1']!.selected).toEqual({ '1:2:merge': false });
    expect(droppedSentences(res.body.warnings)).toEqual([]);
  });

  it('a late write with the old version is refused after the change', async () => {
    expect((await post('reorder', { order: [2, 1, 3] })).status).toBe(200);
    const { resolveOps } = await import('../workspace/script-review-ledger.js');
    const outcome = await resolveOps(bookDir, bookId, {
      chapterId: 1,
      version: 1,
      appliedOpKeys: ['1:1:strip_tag'],
    });
    expect(outcome).toEqual({ ok: false });
  });

  it('interrupted, then finished from its journal: the changed chapters keep no suggestion', async () => {
    const untouched = readLedger().entries['3'];
    fault.edits = true;
    expect((await post('reorder', { order: [2, 1, 3] })).status).toBe(500);
    expect(readLedger().entries).toEqual({ '3': untouched });
    fault.edits = false;
    const { replayAllRestructureEditsJournals } = await import('../workspace/restructure-edits-journal.js');
    expect((await replayAllRestructureEditsJournals()).replayed).toEqual([bookId]);
    expect(readLedger().entries).toEqual({ '3': untouched });
  });

  it('a state.json write that fails leaves the saved suggestions as they were', async () => {
    const before = readLedger();
    fault.state = true;
    expect((await post('reorder', { order: [2, 1, 3] })).status).toBe(500);
    expect(readLedger()).toEqual(before);
  });

  it('suggestions that cannot be taken out first: the change is refused and nothing moves', async () => {
    const before = readLedger();
    const state = readFileSync(path('state.json'), 'utf8');
    fault.ledgerWrite = 1;
    expect((await post('reorder', { order: [2, 1, 3] })).status).toBe(500);
    expect(readFileSync(path('state.json'), 'utf8')).toBe(state);
    expect(linesOnDisk()).toEqual(fixture.before);
    expect(readLedger()).toEqual(before);
  });

  it('suggestions that cannot be put back are removed, and the answer says so', async () => {
    const untouched = readLedger().entries['3'];
    fault.ledgerWrite = 2;
    const res = await post('reorder', { order: [2, 1, 3] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(readLedger().entries).toEqual({ '3': untouched });
    expect(droppedSentences(res.body.warnings)).toEqual([
      expect.stringContaining('4 script-review suggestions'),
    ]);
  });
});
