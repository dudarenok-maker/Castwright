/* #6912 -- a chapter change over a manuscript-edits.json that is hidden for a moment
 * must not take the book for one without sentences. Real routes; only the file
 * reads are made to miss. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import { ZipFile } from 'yazl';

const spy = vi.hoisted(() => ({
  hidden: false,
  locked: false,
  /* The next N reads of the edits miss it. */
  misses: 0,
  /* One miss from the next time the state-json lock is taken. */
  missUnderLock: false,
  /* Hidden from the moment the edits have been written (the cache rebuild). */
  hideAfterWrite: false,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    readFile: (async (...args: Parameters<typeof real.readFile>) => {
      if (String(args[0]).endsWith('manuscript-edits.json')) {
        if (spy.locked) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
        if (spy.hidden || spy.misses > 0) {
          if (spy.misses > 0) spy.misses--;
          throw Object.assign(new Error('mock ENOENT'), { code: 'ENOENT' });
        }
      }
      return real.readFile(...args);
    }) as typeof real.readFile,
  };
});
vi.mock('../workspace/file-lock.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/file-lock.js')>();
  return {
    ...real,
    withStateJsonLock: ((path, fn) =>
      real.withStateJsonLock(path, () => {
        if (spy.missUnderLock) {
          spy.missUnderLock = false;
          spy.misses = 1;
        }
        return fn();
      })) as typeof real.withStateJsonLock,
  };
});
vi.mock('../workspace/state-io.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/state-io.js')>();
  return {
    ...real,
    writeJsonAtomic: (async (...args: Parameters<typeof real.writeJsonAtomic>) => {
      await real.writeJsonAtomic(...args);
      if (spy.hideAfterWrite && String(args[0]).endsWith('manuscript-edits.json')) spy.hidden = true;
    }) as typeof real.writeJsonAtomic,
  };
});

const AUTHOR = 'Hidden Edits Test';
const TITLE = 'Hidden Edits Test Book';
const MANUSCRIPT_ID = 'm_hidden_edits_test';

/* The sentence as written, not imported: a change to it is a change to what the user reads. */
const REFUSAL = {
  error:
    "Castwright could not read this book's sentences, so nothing was changed. Try again in a moment. If this keeps happening, the file may be missing. If the book's manuscript view still shows its lines, change who speaks one of them to save the lines again, check your latest changes, then try again. If it shows no lines, run the analysis to the end, then try again.",
  code: 'sentences_unreadable',
};

let workspaceRoot: string;
let bookDir: string;
let app: Express;
let bookId: string;
let cachePath: string;

const MANUSCRIPT_BODY =
  '# Chapter One\n\nAlpha first.\nAlpha second.\n\n# Chapter Two\n\nBeta first.\nBeta second.\n\n# Chapter Three\n\nGamma first.\nGamma second.\n';

const inBook = (name: string): string => join(bookDir, '.audiobook', name);
const editsPath = (): string => inBook('manuscript-edits.json');

const SENTENCES = [
  { id: 1, chapterId: 1, characterId: 'narr', text: 'Alpha first.' },
  { id: 2, chapterId: 1, characterId: 'narr', text: 'Alpha second.' },
  { id: 1, chapterId: 2, characterId: 'narr', text: 'Beta first.' },
  { id: 2, chapterId: 2, characterId: 'sam', text: 'Beta second.' },
  { id: 1, chapterId: 3, characterId: 'narr', text: 'Gamma first.' },
  { id: 2, chapterId: 3, characterId: 'narr', text: 'Gamma second.' },
];
const takes = (): Record<number, typeof SENTENCES> => ({
  1: SENTENCES.filter((s) => s.chapterId === 1),
  2: SENTENCES.filter((s) => s.chapterId === 2),
  3: SENTENCES.filter((s) => s.chapterId === 3),
});

function seedState(extra: Record<string, unknown> = {}): void {
  writeFileSync(
    inBook('state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: MANUSCRIPT_ID,
      title: TITLE,
      author: AUTHOR,
      series: 'Standalones',
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.md',
      castConfirmed: true,
      chapters: [
        { id: 1, title: 'Chapter One', slug: '01-chapter-one' },
        { id: 2, title: 'Chapter Two', slug: '02-chapter-two' },
        { id: 3, title: 'Chapter Three', slug: '03-chapter-three' },
      ],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...extra,
    }),
  );
}

async function seedCache(cache: Record<string, unknown>): Promise<void> {
  const { saveAnalysisCache } = await import('../store/analysis-cache.js');
  await saveAnalysisCache(MANUSCRIPT_ID, { version: 2, chapters: {}, ...cache } as never);
}

const readEdits = (): { sentences: typeof SENTENCES } =>
  JSON.parse(readFileSync(editsPath(), 'utf8')) as { sentences: typeof SENTENCES };
const readState = (): { chapters: Array<{ id: number; title: string }> } =>
  JSON.parse(readFileSync(inBook('state.json'), 'utf8')) as { chapters: Array<{ id: number; title: string }> };

/* Every file of the book and of its analysis cache, byte for byte. */
const files = (): Record<string, string> => ({
  ...Object.fromEntries(
    readdirSync(bookDir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name))
      .map((p) => [p, readFileSync(p, 'base64')]),
  ),
  cache: existsSync(cachePath) ? readFileSync(cachePath, 'base64') : '',
});

const post = (op: string, body: object) => request(app).post(`/api/books/${bookId}/chapters/${op}`).send(body);

const OPS = {
  reorder: ['reorder', { order: [3, 1, 2] }],
  merge: ['merge', { chapterIds: [1, 2] }],
  exclude: ['exclude', { chapterIds: [1], excluded: true }],
  rename: ['1/rename', { title: 'Opening' }],
  split: ['split', { chapterId: 1, afterSentenceId: 1 }],
  'refresh-titles': ['refresh-titles', {}],
} as const;
const run = (name: keyof typeof OPS) => post(OPS[name][0], OPS[name][1]);
const NAMES = Object.keys(OPS) as Array<keyof typeof OPS>;

/* No sentence lost, and every sentence in a chapter the book has. */
function expectWhole(): void {
  const ids = new Set(readState().chapters.map((c) => c.id));
  const { sentences } = readEdits();
  expect(sentences.map((s) => s.text).sort()).toEqual(SENTENCES.map((s) => s.text).sort());
  for (const s of sentences) expect(ids.has(s.chapterId)).toBe(true);
}

beforeAll(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'audiobook-hidden-edits-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  const { chaptersRestructureRouter } = await import('./chapters-restructure.js');
  const { bookStateRouter } = await import('./book-state.js');
  const { makeBookId, analysisCacheDir } = await import('../workspace/paths.js');
  mkdirSync(analysisCacheDir(), { recursive: true });
  cachePath = join(analysisCacheDir(), `${MANUSCRIPT_ID}.json`);
  bookId = makeBookId(AUTHOR, 'Standalones', TITLE);
  bookDir = join(workspaceRoot, 'books', AUTHOR, 'Standalones', TITLE);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  app = express();
  app.use(express.json());
  app.use('/api/books', bookStateRouter);
  app.use('/api/books', chaptersRestructureRouter);
  const { portableImportRouter } = await import('./exports-portable.js');
  app.use('/api/import', portableImportRouter);
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(async () => {
  Object.assign(spy, { hidden: false, locked: false, misses: 0, missUnderLock: false, hideAfterWrite: false });
  rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(join(bookDir, 'manuscript.md'), MANUSCRIPT_BODY);
  seedState();
  writeFileSync(editsPath(), JSON.stringify({ sentences: SENTENCES }));
  writeFileSync(inBook('cast.json'), JSON.stringify({ characters: [] }));
  rmSync(cachePath, { force: true });
  const { removeManuscript } = await import('../store/manuscripts.js');
  removeManuscript(MANUSCRIPT_ID);
});

describe('a chapter change over a hidden edits file (#6912)', () => {
  /* Red when: the sign is ignored, so the change goes on over the hidden file. */
  it.each(NAMES)('%s: hidden for the whole request answers 409 and changes no file', async (name) => {
    await seedCache({ chapters: takes() });
    /* A take on disk: step 0 would mint an id into it. */
    mkdirSync(join(bookDir, 'audio'), { recursive: true });
    writeFileSync(join(bookDir, 'audio', '01-chapter-one.segments.json'), JSON.stringify({ segments: [] }));
    writeFileSync(join(bookDir, 'audio', '01-chapter-one.mp3'), 'audio');
    const before = files();
    spy.hidden = true;
    const res = await run(name);
    spy.hidden = false;
    expect(res.status).toBe(409);
    expect(res.body).toEqual(REFUSAL);
    expect(files()).toEqual(before);
  });

  /* Each sign alone. Red when: that sign is dropped. */
  it.each([
    ['a confirmed cast with its cast.json, no cache', true, null],
    ['sentences in the cache', false, { chapters: { 2: [SENTENCES[2]] } }],
    ['a cache that reached Confirm', false, { confirmReached: true }],
    ['a cache that does not parse', false, 'torn'],
  ] as const)('%s is a sign', async (_name, castConfirmed, cache) => {
    seedState({ castConfirmed });
    if (cache === 'torn') writeFileSync(cachePath, '{ torn');
    else if (cache) await seedCache(cache as never);
    const before = files();
    spy.hidden = true;
    const res = await run('reorder');
    spy.hidden = false;
    expect(res.status).toBe(409);
    expect(res.body).toEqual(REFUSAL);
    expect(files()).toEqual(before);
  });

  /* Red when: the second look is removed. */
  it.each(['reorder', 'merge', 'exclude', 'rename'] as const)(
    '%s: hidden for the first look only, the change works in full',
    async (name) => {
      for (const arm of [() => (spy.misses = 1), () => (spy.missUnderLock = true)]) {
        writeFileSync(editsPath(), JSON.stringify({ sentences: SENTENCES }));
        seedState();
        const { removeManuscript } = await import('../store/manuscripts.js');
        removeManuscript(MANUSCRIPT_ID);
        rmSync(inBook('manuscript-hints.json'), { force: true });
        arm();
        const res = await run(name);
        expect(spy.misses).toBe(0);
        expect(res.status).toBe(200);
        expectWhole();
      }
    },
  );

  it.each(NAMES)('%s: held open by another program, nothing is written', async (name) => {
    const before = files();
    spy.locked = true;
    const res = await run(name);
    spy.locked = false;
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(files()).toEqual(before);
  });
});

/* The real states of a book with no edits file. Red when: the sign is true for one of
   them, or the empty file is written again. */
describe('a book without sentences still accepts chapter changes (#6912)', () => {
  const STATES: Array<[string, Record<string, unknown> | null]> = [
    ['just imported, or re-parsed', null],
    ['analysis stopped before any line was attributed', { stage1: { characters: [], chapters: [] }, chapterCast: { 1: [] } }],
    ['after Start fresh (only the run ledger is left)', { addedRows: {} }],
    ['only chapters without text analysed', { chapters: { 1: [] } }],
    ['failed early', { failedChapterIds: [1] }],
  ];
  describe.each(STATES)('%s', (_name, cache) => {
    it.each(['reorder', 'exclude', 'rename'] as const)('%s', async (name) => {
      seedState({ castConfirmed: false });
      rmSync(editsPath());
      if (cache) await seedCache(cache);
      const res = await run(name);
      expect(res.status).toBe(200);
      expect(existsSync(editsPath())).toBe(false);
    });
  });
});

/* The layout 1.18.0 exports: a confirmed state with neither cast.json nor manuscript-edits.json. */
function bundle118(title: string): Promise<Buffer> {
  seedState({ title, bookId: `old__${title}`, manuscriptId: `m_${title}` });
  const state = readFileSync(inBook('state.json'));
  const zip = new ZipFile();
  const manifest = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    exportedFrom: { appVersion: '1.18.0' },
    book: JSON.parse(state.toString('utf8')) as unknown,
    contents: {},
  };
  zip.addBuffer(Buffer.from(JSON.stringify(manifest)), 'MANIFEST.json');
  zip.addBuffer(state, 'state.json');
  zip.addBuffer(Buffer.from(MANUSCRIPT_BODY), 'manuscript.md');
  zip.end();
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    zip.outputStream.on('data', (c: Buffer) => chunks.push(c));
    zip.outputStream.on('error', reject);
    zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

/* Red when: a confirmed cast is a sign without its cast.json. */
describe('a book restored from a 1.18.0 backup (#6912)', () => {
  it.each(['reorder', 'merge', 'exclude', 'rename', 'refresh-titles'] as const)(
    'accepts %s and gets no edits file',
    async (name) => {
      const title = `Restored ${name}`;
      const imported = await request(app)
        .post('/api/import/portable')
        .attach('file', await bundle118(title), 'book.zip');
      expect(imported.status).toBe(201);
      expect(imported.body.restored).toBe('no-cast');
      const dir = join(workspaceRoot, 'books', AUTHOR, 'Standalones', title, '.audiobook');
      expect(existsSync(join(dir, 'cast.json'))).toBe(false);

      const res = await request(app)
        .post(`/api/books/${imported.body.bookId as string}/chapters/${OPS[name][0]}`)
        .send(OPS[name][1]);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(existsSync(join(dir, 'manuscript-edits.json'))).toBe(false);
    },
  );
});

describe('the analysis cache after a chapter change (#6912)', () => {
  /* Red when: the rebuild reads the edits again instead of using what was written. */
  it('keeps the takes when the file is hidden only during the rebuild', async () => {
    await seedCache({ chapters: takes() });
    spy.hideAfterWrite = true;
    const res = await run('reorder');
    spy.hideAfterWrite = false;
    spy.hidden = false;
    expect(res.status).toBe(200);
    const { loadAnalysisCache } = await import('../store/analysis-cache.js');
    const after = await loadAnalysisCache(MANUSCRIPT_ID);
    expect(Object.values(after.chapters).flat()).toHaveLength(6);
  });
});

describe('an edits file that is lost for good (#6912)', () => {
  /* The way out the refusal names: the view still shows the lines (from the cache), and a
     change of speaker saves the whole list. */
  it('a change of speaker in the manuscript view brings the file back', async () => {
    await seedCache({ chapters: takes() });
    rmSync(editsPath());
    expect((await run('reorder')).body).toEqual(REFUSAL);

    const view = await request(app).get(`/api/books/${bookId}/state`);
    const lines = (view.body as { manuscriptEdits: { sentences: typeof SENTENCES } }).manuscriptEdits.sentences;
    expect(lines).toHaveLength(6);
    const saved = await request(app)
      .put(`/api/books/${bookId}/state`)
      .send({
        slice: 'manuscript',
        baseRevision: (view.body as { sliceRevisions: { manuscript: unknown } }).sliceRevisions.manuscript,
        patch: { sentences: lines.map((s, i) => (i === 0 ? { ...s, characterId: 'sam' } : s)) },
      });
    expect(saved.status).toBe(200);

    expect((await run('reorder')).status).toBe(200);
    expectWhole();
  });
});
