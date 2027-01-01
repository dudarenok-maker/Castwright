/* #7044 -- a chapter change that stopped before the sentences is finished before a
 * sentence save, or the save is refused. Real routes; only the sentences file is held. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

const spy = vi.hoisted(() => ({
  /* Writes of the sentences fail, as they do while a scanner holds the file. */
  holdWrite: false,
  /* Reads of the sentences fail too. */
  holdRead: false,
  /* Reads of state.json so far. */
  stateReads: 0,
  /* The journal cannot be deleted: a change stops after the sentences. */
  holdJournal: false,
}));

const busy = (): Error => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    readFile: (async (...args: Parameters<typeof real.readFile>) => {
      if (spy.holdRead && String(args[0]).endsWith('manuscript-edits.json')) throw busy();
      if (String(args[0]).endsWith('state.json')) spy.stateReads++;
      return real.readFile(...args);
    }) as typeof real.readFile,
    unlink: (async (...args: Parameters<typeof real.unlink>) => {
      if (spy.holdJournal && String(args[0]).endsWith('restructure-edits-journal.json')) throw busy();
      return real.unlink(...args);
    }) as typeof real.unlink,
  };
});
vi.mock('../workspace/state-io.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/state-io.js')>();
  return {
    ...real,
    writeJsonAtomic: (async (...args: Parameters<typeof real.writeJsonAtomic>) => {
      if (spy.holdWrite && String(args[0]).endsWith('manuscript-edits.json')) throw busy();
      await real.writeJsonAtomic(...args);
    }) as typeof real.writeJsonAtomic,
  };
});

const AUTHOR = 'Pending Save Test';
const TITLE = 'Pending Save Test Book';
const MANUSCRIPT_ID = 'm_pending_save_test';
const BODY =
  '# Chapter One\n\nAlpha first.\nAlpha second.\n\n# Chapter Two\n\nBeta first.\nBeta second.\n\n# Chapter Three\n\nGamma first.\nGamma second.\n';

const SENTENCES = [
  { id: 1, chapterId: 1, characterId: 'narr', text: 'Alpha first.' },
  { id: 2, chapterId: 1, characterId: 'narr', text: 'Alpha second.' },
  { id: 1, chapterId: 2, characterId: 'narr', text: 'Beta first.' },
  { id: 2, chapterId: 2, characterId: 'narr', text: 'Beta second.' },
  { id: 1, chapterId: 3, characterId: 'narr', text: 'Gamma first.' },
  { id: 2, chapterId: 3, characterId: 'narr', text: 'Gamma second.' },
];
/* What the page sends: the book as it showed it, with one speaker changed. */
const EDITED = SENTENCES.map((s, i) => (i === 0 ? { ...s, characterId: 'sam' } : s));

let workspaceRoot: string;
let bookDir: string;
let app: Express;
let bookId: string;

const inBook = (name: string): string => join(bookDir, '.audiobook', name);
const journalPath = (): string => inBook('restructure-edits-journal.json');

function initialState(): Record<string, unknown> {
  return {
    bookId,
    manuscriptId: MANUSCRIPT_ID,
    title: TITLE,
    author: AUTHOR,
    series: 'Standalones',
    seriesPosition: null,
    isStandalone: true,
    manuscriptFile: 'manuscript.md',
    castConfirmed: true,
    language: null,
    schema: 1,
    chapters: [
      { id: 1, uuid: 'u-1', title: 'Chapter One', slug: '01-chapter-one' },
      { id: 2, uuid: 'u-2', title: 'Chapter Two', slug: '02-chapter-two' },
      { id: 3, uuid: 'u-3', title: 'Chapter Three', slug: '03-chapter-three' },
    ],
    coverGradient: ['#000', '#fff'],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

const OPS = {
  reorder: ['reorder', { order: [3, 1, 2] }],
  merge: ['merge', { chapterIds: [1, 2] }],
  split: ['split', { chapterId: 1, afterSentenceId: 1 }],
} as const;
type Op = keyof typeof OPS;
const run = (op: Op) =>
  request(app).post(`/api/books/${bookId}/chapters/${OPS[op][0]}`).send(OPS[op][1]);

/* The chapter list and the sentences, as they belong together. */
const book = () => ({
  chapters: (
    JSON.parse(readFileSync(inBook('state.json'), 'utf8')) as {
      chapters: Array<{ id: number; title: string }>;
    }
  ).chapters.map((c) => [c.id, c.title]),
  sentences: (
    JSON.parse(readFileSync(inBook('manuscript-edits.json'), 'utf8')) as {
      sentences: typeof SENTENCES;
    }
  ).sentences.map((s) => [s.chapterId, s.id, s.characterId, s.text]),
});

const files = (): Record<string, string> =>
  Object.fromEntries(
    readdirSync(bookDir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name))
      .map((p) => [p, readFileSync(p, 'base64')]),
  );

const pageBase = async (): Promise<unknown> =>
  (await request(app).get(`/api/books/${bookId}/state`)).body.sliceRevisions.manuscript;

const save = (baseRevision?: unknown) =>
  request(app)
    .put(`/api/books/${bookId}/state`)
    .send({ slice: 'manuscript', patch: { sentences: EDITED }, baseRevision });

async function seedBook(): Promise<void> {
  Object.assign(spy, { holdWrite: false, holdRead: false, stateReads: 0, holdJournal: false });
  rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(join(bookDir, 'manuscript.md'), BODY);
  writeFileSync(inBook('state.json'), JSON.stringify(initialState()));
  writeFileSync(inBook('manuscript-edits.json'), JSON.stringify({ sentences: SENTENCES }));
  writeFileSync(inBook('cast.json'), JSON.stringify({ characters: [] }));
  const { removeManuscript } = await import('../store/manuscripts.js');
  removeManuscript(MANUSCRIPT_ID);
}

/* The book as the change leaves it when nothing stops it. */
async function wholeAfter(op: Op): Promise<ReturnType<typeof book>> {
  // As the page does, before it changes anything (a read can refresh titles).
  await pageBase();
  expect((await run(op)).status).toBe(200);
  const whole = book();
  await seedBook();
  return whole;
}

/* The change writes state.json and fails on the sentences; the file is then free. */
async function stopped(op: Op): Promise<void> {
  spy.holdWrite = true;
  expect((await run(op)).status).toBeGreaterThanOrEqual(400);
  spy.holdWrite = false;
  expect(existsSync(journalPath())).toBe(true);
}

beforeAll(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'audiobook-pending-save-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  const { chaptersRestructureRouter } = await import('./chapters-restructure.js');
  const { bookStateRouter } = await import('./book-state.js');
  const { makeBookId } = await import('../workspace/paths.js');
  bookId = makeBookId(AUTHOR, 'Standalones', TITLE);
  bookDir = join(workspaceRoot, 'books', AUTHOR, 'Standalones', TITLE);
  app = express();
  app.use(express.json());
  app.use('/api/books', bookStateRouter);
  app.use('/api/books', chaptersRestructureRouter);
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(seedBook);

describe('a sentence save after a stopped chapter change (#7044)', () => {
  it.each(['reorder', 'merge', 'split'] as const)(
    '%s: finishes the change and refuses the save as out of date',
    async (op) => {
      const whole = await wholeAfter(op);
      const base = await pageBase();
      await stopped(op);

      const res = await save(base);

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('stale_revision');
      expect(book()).toEqual(whole);
      expect(existsSync(journalPath())).toBe(false);
    },
  );

  it.each(['reorder', 'merge', 'split'] as const)(
    '%s: refuses a save without baseRevision too, after the replay rewrote the sentences',
    async (op) => {
      const whole = await wholeAfter(op);
      await pageBase();
      await stopped(op);

      const res = await save();

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('stale_revision');
      expect(book()).toEqual(whole);
    },
  );

  /* The replay then finds the sentences rewritten and writes nothing, yet the page's numbers are old. */
  it.each(['reorder', 'merge', 'split'] as const)(
    '%s: refuses that save when the change had already written the sentences',
    async (op) => {
      const whole = await wholeAfter(op);
      await pageBase();
      spy.holdJournal = true;
      await run(op);
      spy.holdJournal = false;
      expect(existsSync(journalPath())).toBe(true);
      expect(book()).toEqual(whole);

      const res = await save();

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('stale_revision');
      expect(book()).toEqual(whole);
      expect(existsSync(journalPath())).toBe(false);
    },
  );

  it.each([
    ['an empty baseRevision', {}],
    ['only mergedAwayKeys', { mergedAwayKeys: 'x' }],
  ])('refuses a save with %s as one without', async (_name, base) => {
    const whole = await wholeAfter('reorder');
    await pageBase();
    await stopped('reorder');

    const res = await save(base);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('stale_revision');
    expect(book()).toEqual(whole);
  });

  /* A rename, an exclude and a title refresh leave every chapter number as it was. */
  type Chapter = { id: number; title: string; excluded?: boolean };
  const chapters = (): Chapter[] =>
    (JSON.parse(readFileSync(inBook('state.json'), 'utf8')) as { chapters: Chapter[] }).chapters;

  it.each([
    ['rename', '2/rename', { title: 'Renamed' }, (c: Chapter) => c.title, 'Renamed'],
    ['exclude', 'exclude', { chapterIds: [2], excluded: true }, (c: Chapter) => c.excluded, true],
    ['refresh-titles', 'refresh-titles', {}, (c: Chapter) => c.title, 'Chapter Two'],
  ] as const)(
    '%s: finishes the change and takes the save, since no sentence moved',
    async (name, path, body, read, value) => {
      if (name === 'refresh-titles') {
        const state = initialState() as { chapters: Chapter[] };
        state.chapters[1]!.title = 'Chapter 2';
        writeFileSync(inBook('state.json'), JSON.stringify(state));
      }
      await pageBase();
      spy.holdWrite = true;
      const stop = await request(app).post(`/api/books/${bookId}/chapters/${path}`).send(body);
      spy.holdWrite = false;
      expect(stop.status).toBeGreaterThanOrEqual(400);
      expect(existsSync(journalPath())).toBe(true);

      const res = await save();

      expect(res.status).toBe(200);
      expect(book().sentences).toEqual(EDITED.map((s) => [s.chapterId, s.id, s.characterId, s.text]));
      expect(read(chapters()[1]!)).toBe(value);
      expect(existsSync(journalPath())).toBe(false);
    },
  );

  it('refuses the save of a page left open over a restart', async () => {
    const whole = await wholeAfter('reorder');
    const base = await pageBase();
    await stopped('reorder');
    const { removeManuscript } = await import('../store/manuscripts.js');
    removeManuscript(MANUSCRIPT_ID);
    const { replayAllRestructureEditsJournals } = await import(
      '../workspace/restructure-edits-journal.js'
    );
    await replayAllRestructureEditsJournals();

    const res = await save(base);

    expect(res.body.code).toBe('stale_revision');
    expect(book()).toEqual(whole);
  });

  it('writes nothing when state.json was lost after the stop', async () => {
    const base = await pageBase();
    await stopped('reorder');
    rmSync(inBook('state.json'));
    const before = files();

    const res = await save(base);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('restructure_pending');
    expect(files()).toEqual(before);
  });

  it.each(['holdRead', 'holdWrite'] as const)(
    'answers restructure_pending while the sentences are still held (%s)',
    async (hold) => {
      const whole = await wholeAfter('reorder');
      const base = await pageBase();
      await stopped('reorder');
      const edits = readFileSync(inBook('manuscript-edits.json'), 'utf8');
      spy[hold] = true;

      const res = await save(base);
      spy[hold] = false;

      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        error: "This book's last chapter change could not be finished. Try again in a moment.",
        code: 'restructure_pending',
      });
      expect(existsSync(journalPath())).toBe(true);
      expect(readFileSync(inBook('manuscript-edits.json'), 'utf8')).toBe(edits);

      expect((await save(base)).body.code).toBe('stale_revision');
      expect(book()).toEqual(whole);
    },
  );

  it('writes nothing while a render is registered, and finishes the change after it', async () => {
    const whole = await wholeAfter('reorder');
    const base = await pageBase();
    await stopped('reorder');
    const { runBookJob } = await import('../workspace/book-jobs.js');
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const job = (await runBookJob(bookId, 'render', () => held)) as { done: Promise<void> };
    const before = files();

    const res = await save(base);
    const during = files();
    release();
    await job.done;

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('restructure_pending');
    expect(during).toEqual(before);
    expect((await save(base)).body.code).toBe('stale_revision');
    expect(book()).toEqual(whole);
    expect((await save(await pageBase())).status).toBe(200);
  });

  /* Every sentence save is refused while a journal is pending and a long job is registered, so a
     change that moves no line is finished before the job registers. An analysis registration
     finishes any change. */
  it.each(
    (['render', 'audio-fix', 'scoring', 'design', 'script-review', 'export'] as const).flatMap((kind) => [
      [kind, 'exclude', 200, false] as const,
      [kind, 'reorder', 409, true] as const,
    ]),
  )('a %s job registering over a stopped %s: a save during it answers %i', async (kind, op, status, kept) => {
    await pageBase();
    spy.holdWrite = true;
    const path = op === 'exclude' ? 'exclude' : 'reorder';
    const body = op === 'exclude' ? { chapterIds: [2], excluded: true } : { order: [3, 1, 2] };
    await request(app).post(`/api/books/${bookId}/chapters/${path}`).send(body);
    spy.holdWrite = false;
    const { runBookJob } = await import('../workspace/book-jobs.js');
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const job = (await runBookJob(bookId, kind, () => held)) as { done: Promise<void> };

    const res = await save();
    release();
    await job.done;

    expect(res.status).toBe(status);
    expect(existsSync(journalPath())).toBe(kept);
  });

  /* A chapter with marks and no lines left: a finished exclude moves nothing, so the marks stay. */
  it('keeps the joined-line marks when finishing an exclude that moves no line', async () => {
    const lines = SENTENCES.filter((s) => s.chapterId !== 3);
    const marks = ['3:1', '3:2'];
    writeFileSync(
      inBook('manuscript-edits.json'),
      JSON.stringify({ sentences: lines, mergedAwayKeys: marks }),
    );
    const base = await pageBase();
    spy.holdWrite = true;
    await request(app)
      .post(`/api/books/${bookId}/chapters/exclude`)
      .send({ chapterIds: [2], excluded: true });
    spy.holdWrite = false;

    const res = await request(app)
      .put(`/api/books/${bookId}/state`)
      .send({ slice: 'manuscript', patch: { sentences: lines, mergedAwayKeys: marks }, baseRevision: base });

    expect(res.status).toBe(200);
    expect(JSON.parse(readFileSync(inBook('manuscript-edits.json'), 'utf8')).mergedAwayKeys).toEqual(marks);
  });

  /* Chapters two and three have no lines, so no line moves when they change places; a mark of
     chapter two must not end up on the chapter that took its number. */
  it('drops the marks of chapters without lines that changed places', async () => {
    const lines = SENTENCES.filter((s) => s.chapterId === 1);
    writeFileSync(
      inBook('manuscript-edits.json'),
      JSON.stringify({ sentences: lines, mergedAwayKeys: ['2:1'] }),
    );
    await pageBase();
    spy.holdWrite = true;
    await request(app).post(`/api/books/${bookId}/chapters/reorder`).send({ order: [1, 3, 2] });
    spy.holdWrite = false;
    expect(existsSync(journalPath())).toBe(true);

    /* The server's start finishes it, so what is read is the replay's own write. */
    const { replayAllRestructureEditsJournals } = await import(
      '../workspace/restructure-edits-journal.js'
    );
    await replayAllRestructureEditsJournals();

    expect(existsSync(journalPath())).toBe(false);
    expect(JSON.parse(readFileSync(inBook('manuscript-edits.json'), 'utf8')).mergedAwayKeys).toEqual([]);
  });

  it('accepts the save when the change never landed in state.json', async () => {
    await stopped('reorder');
    writeFileSync(inBook('state.json'), JSON.stringify(initialState()));

    const res = await save();

    expect(res.status).toBe(200);
    expect(book().sentences).toEqual(EDITED.map((s) => [s.chapterId, s.id, s.characterId, s.text]));
    expect(existsSync(journalPath())).toBe(false);
  });

  it('reads state.json no more than before on a book without a journal', async () => {
    const base = await pageBase();
    spy.stateReads = 0;

    expect((await save(base)).status).toBe(200);

    // The two reads a manuscript save made before #7044.
    expect(spy.stateReads).toBe(2);
  });
});

/* An exclude moves no line, whatever numbers the lines carry. */
describe('a sentence save after a stopped exclude, in a book with gaps in its line numbers', () => {
  const line = (chapterId: number, id: number, text: string) => ({ id, chapterId, characterId: 'narr', text });
  const others = [
    line(2, 1, 'Beta first.'),
    line(2, 2, 'Beta second.'),
    line(3, 1, 'Gamma first.'),
    line(3, 2, 'Gamma second.'),
    line(3, 3, 'Gamma third.'),
  ];
  /* Chapter one as the manuscript view leaves it. */
  const GAPS = {
    // The new piece takes the book's highest number + 1.
    'a split line': [line(1, 1, 'Alpha'), line(1, 4, 'first.'), line(1, 2, 'Alpha second.')],
    'merged lines': [line(1, 1, 'Alpha first. Alpha second.'), line(1, 3, 'Alpha third.')],
    'the first line used as the title': [line(1, 2, 'Alpha second.'), line(1, 3, 'Alpha third.')],
  };
  const exclude = () =>
    request(app)
      .post(`/api/books/${bookId}/chapters/exclude`)
      .send({ chapterIds: [2], excluded: true });
  const onDisk = () =>
    (JSON.parse(readFileSync(inBook('manuscript-edits.json'), 'utf8')) as { sentences: unknown[] })
      .sentences;
  const seed = (sentences: unknown[]): void =>
    writeFileSync(inBook('manuscript-edits.json'), JSON.stringify({ sentences }));
  const put = (sentences: unknown[], baseRevision?: unknown) =>
    request(app)
      .put(`/api/books/${bookId}/state`)
      .send({ slice: 'manuscript', patch: { sentences }, baseRevision });
  const stopExclude = async (): Promise<void> => {
    spy.holdWrite = true;
    expect((await exclude()).status).toBeGreaterThanOrEqual(400);
    spy.holdWrite = false;
    expect(existsSync(journalPath())).toBe(true);
  };

  describe.each(Object.entries(GAPS))('%s', (_name, first) => {
    const sentences = [...first, ...others];
    const edited = sentences.map((s, i) => (i === 0 ? { ...s, characterId: 'sam' } : s));

    it('the exclude leaves every line and its number as it was', async () => {
      seed(sentences);
      expect((await exclude()).status).toBe(200);
      expect(onDisk()).toEqual(sentences);
    });

    it.each(['without', 'with'])('takes the next save %s a revision', async (how) => {
      seed(sentences);
      const base = await pageBase();
      await stopExclude();

      const res = await put(edited, how === 'with' ? base : undefined);

      expect(res.status).toBe(200);
      expect(onDisk()).toEqual(edited);
      expect(existsSync(journalPath())).toBe(false);
    });
  });

  /* The line of an unknown chapter is attached to a chapter, so it does move. */
  it('refuses that save when the exclude re-attaches a line of an unknown chapter', async () => {
    const sentences = [...GAPS['merged lines'], ...others, line(9, 1, 'Stray.')];
    seed(sentences);
    await pageBase();
    await stopExclude();

    const res = await put(sentences);

    expect(res.body.code).toBe('stale_revision');
    expect(onDisk()).toContainEqual(expect.objectContaining({ chapterId: 3, text: 'Stray.' }));
    expect(onDisk()).not.toContainEqual(expect.objectContaining({ chapterId: 9 }));
  });

  /* Chapter two has no lines and no text, so the exclude removes it. */
  it('refuses that save when the exclude removes an empty chapter before others', async () => {
    const { getOrHydrateManuscript } = await import('../store/manuscripts.js');
    (await getOrHydrateManuscript(MANUSCRIPT_ID))!.chapterHints[1]!.body = '';
    const sentences = [...GAPS['merged lines'], ...others.filter((s) => s.chapterId === 3)];
    seed(sentences);
    await pageBase();
    spy.holdWrite = true;
    const stop = await request(app)
      .post(`/api/books/${bookId}/chapters/exclude`)
      .send({ chapterIds: [1], excluded: true });
    spy.holdWrite = false;
    expect(stop.status).toBeGreaterThanOrEqual(400);

    const res = await put(sentences);

    expect(res.body.code).toBe('stale_revision');
    expect(chapterIds()).toEqual([1, 2]);
    expect(onDisk()).toContainEqual(expect.objectContaining({ chapterId: 2, text: 'Gamma first.' }));
  });
  const chapterIds = (): number[] =>
    (JSON.parse(readFileSync(inBook('state.json'), 'utf8')) as { chapters: { id: number }[] }).chapters.map(
      (c) => c.id,
    );
});
