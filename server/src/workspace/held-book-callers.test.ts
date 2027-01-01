/* #6919 step 2 -- the parts of the server that use the book lookup outside step 1's routes, with
   a state.json held at both looks and at the first look only. None takes "in use" for "no such
   book". */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import { held } from '../test-utils/held-state.js';

vi.mock('./state-migrate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./state-migrate.js')>();
  const { heldRead } = await import('../test-utils/held-state.js');
  return { ...actual, readStateJsonWithRecovery: heldRead(actual.readStateJsonWithRecovery) };
});

/* Holds a file for the length of one manuscript lookup only, so that a route finds the book
   itself and meets the held file at that later lookup. */
const during = vi.hoisted(() => ({ hold: null as { path: string; once: boolean } | null }));
vi.mock('../store/manuscripts.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../store/manuscripts.js')>();
  return {
    ...actual,
    getOrHydrateManuscript: async (id: string) => {
      const hold = during.hold;
      if (!hold) return actual.getOrHydrateManuscript(id);
      actual.removeManuscript(id);
      (hold.once ? held.once : held.always).add(hold.path);
      try {
        return await actual.getOrHydrateManuscript(id);
      } finally {
        held.once.delete(hold.path);
        held.always.delete(hold.path);
      }
    },
  };
});

const SENTENCE =
  "The book's state file could not be read right now (it may be open in another program). Retry in a moment.";

let root: string;
let app: Express;
let paths: typeof import('./paths.js');
let store: typeof import('../store/manuscripts.js');
let analysis: typeof import('../routes/analysis.js');
let guard: typeof import('./book-dir-guard.js');
let located: typeof import('./book-state-update.js');
let loader: typeof import('../tts/hydrate-reused-voice-workspace.js');
let copy: typeof import('../tts/resolve-voice-for-copy.js');
let reuse: typeof import('./series-reuse-link.js');
let capture: typeof import('../analyzer/attribution-eval/capture-cli.js');
let BookLookupHeldError: typeof import('./book-state-unreadable.js').BookLookupHeldError;
let warn: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'audiobook-held-callers-'));
  process.env.WORKSPACE_DIR = root;
  paths = await import('./paths.js');
  ({ BookLookupHeldError } = await import('./book-state-unreadable.js'));
  store = await import('../store/manuscripts.js');
  /* Sequential imports -- a Promise.all of dynamic imports races vi.mock factories (#2083). */
  analysis = await import('../routes/analysis.js');
  guard = await import('./book-dir-guard.js');
  located = await import('./book-state-update.js');
  loader = await import('../tts/hydrate-reused-voice-workspace.js');
  copy = await import('../tts/resolve-voice-for-copy.js');
  reuse = await import('./series-reuse-link.js');
  capture = await import('../analyzer/attribution-eval/capture-cli.js');
  app = express();
  app.use(express.json());
  app.use('/api/manuscripts', analysis.analysisRouter);
  app.use('/api/queue', (await import('../routes/queue.js')).queueRouter);
  app.use('/api/voices', (await import('../routes/voices.js')).voicesRouter);
  app.use('/api/books', (await import('../routes/book-state.js')).bookStateRouter);
  app.use('/api/books', (await import('../routes/series-cast.js')).seriesCastRouter);
  app.use('/api/books', (await import('../routes/chapters-restructure.js')).chaptersRestructureRouter);
  app.use('/api/books', (await import('../routes/generation.js')).generationRouter);
  app.use('/api/books', (await import('../routes/voice-override-linked.js')).voiceOverrideLinkedRouter);
  app.use('/api/books', (await import('../routes/qwen-voice.js')).qwenVoiceRouter);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
}, 120_000);

afterAll(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

type Book = { bookId: string; manuscriptId: string; dir: string; state: string; cast: string };

function seed(title: string, position: number, characters: object[] = [], extra: object = {}): Book {
  const bookId = paths.makeBookId('A', 'S', title);
  const manuscriptId = `m_${title.replace(/\s/g, '_')}`;
  const dir = join(paths.BOOKS_ROOT, 'A', 'S', title);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(join(dir, 'manuscript.md'), '# Chapter 1\n\nOpening prose here.\n');
  writeFileSync(
    paths.stateJsonPath(dir),
    JSON.stringify({
      bookId,
      manuscriptId,
      title,
      author: 'A',
      series: 'S',
      seriesPosition: position,
      isStandalone: false,
      manuscriptFile: 'manuscript.md',
      castConfirmed: true,
      chapterTitleParserVersion: 999,
      chapters: [{ id: 1, uuid: 'u1', title: 'Chapter 1', slug: '01-x' }],
      coverGradient: ['#000', '#fff'],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      language: 'en',
      ...extra,
    }),
  );
  writeFileSync(paths.castJsonPath(dir), JSON.stringify({ characters }));
  return { bookId, manuscriptId, dir, state: paths.stateJsonPath(dir), cast: paths.castJsonPath(dir) };
}

const WREN = { id: 'wren', name: 'Wren', role: 'character', color: 'violet' };
let source: Book;
let book: Book;

const linkedRow = () => ({
  ...WREN,
  voiceId: 'wren',
  matchedFrom: { bookId: source.bookId, characterId: 'wren' },
});

beforeEach(() => {
  held.clear();
  during.hold = null;
  warn.mockClear();
  for (const dir of ['books', '.audiobook']) {
    rmSync(join(root, dir), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  source = seed('Book One', 1, [
    { ...WREN, voiceId: 'wren', ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-k' } } },
  ]);
  book = seed('Book Two', 2);
  writeFileSync(book.cast, JSON.stringify({ characters: [linkedRow()] }));
  for (const id of [source.manuscriptId, book.manuscriptId]) store.removeManuscript(id);
});

const hold = (b: Book) => held.always.add(b.state);
const glance = (b: Book) => held.once.add(b.state);
const bytes = (b: Book) => [readFileSync(b.state, 'utf8'), readFileSync(b.cast, 'utf8')];
const warnings = (text: string) => warn.mock.calls.filter((c: unknown[]) => String(c[0]).includes(text));

describe('the manuscript store', () => {
  it('held at both looks -> the error, not "no such manuscript"', async () => {
    hold(book);
    await expect(store.getOrHydrateManuscript(book.manuscriptId)).rejects.toBeInstanceOf(BookLookupHeldError);
    expect(store.getManuscript(book.manuscriptId)).toBeUndefined();
  });

  it('held at the first look only -> the record', async () => {
    glance(book);
    expect((await store.getOrHydrateManuscript(book.manuscriptId))?.title).toBe('Book Two');
  });
});

describe('analysis: language and author', () => {
  it('held at both looks -> neither falls back to the no-book answer', async () => {
    hold(book);
    await expect(analysis.resolveBookLanguageForManuscript(book.manuscriptId)).rejects.toBeInstanceOf(BookLookupHeldError);
    await expect(analysis.resolveBookAuthorForManuscript(book.manuscriptId)).rejects.toBeInstanceOf(BookLookupHeldError);
  });

  it('held at the first look only -> the book language and author', async () => {
    glance(book);
    expect(await analysis.resolveBookLanguageForManuscript(book.manuscriptId)).toBe('en');
    glance(book);
    expect(await analysis.resolveBookAuthorForManuscript(book.manuscriptId)).toBe('A');
  });
});

describe('analysis: starting a run', () => {
  const start = (id: string) => request(app).post(`/api/manuscripts/${id}/analysis`).send({});
  const subset = (id: string) =>
    request(app).post(`/api/manuscripts/${id}/analysis/chapters`).send({ chapterIds: [] });

  it('held at both looks -> 503 before the stream opens, nothing started', async () => {
    hold(book);
    const before = bytes(book);
    for (const res of [await start(book.manuscriptId), await subset(book.manuscriptId)]) {
      expect([res.status, res.body]).toEqual([503, { error: SENTENCE }]);
    }
    expect(bytes(book)).toEqual(before);
    expect(analysis.isAnalysisJobRunning(book.manuscriptId)).toBe(false);
  });

  it('held at the first look only -> the book is found', async () => {
    /* A found book with no language is refused; a missing one would not be. */
    const plain = seed('Book Three', 3, [], { language: undefined });
    glance(plain);
    expect((await start(plain.manuscriptId)).body).toEqual({ error: 'language_unset' });
    glance(book);
    const res = await subset(book.manuscriptId);
    expect(res.text).toContain('chapterIds');
    expect(res.text).not.toContain('unknown_manuscript');
  });

  it('the lease record: held -> an "in use" refusal, held once -> the record', async () => {
    const captured = (await store.getOrHydrateManuscript(book.manuscriptId))!;
    const lease = { state: { manuscriptId: book.manuscriptId } } as never;
    store.removeManuscript(book.manuscriptId);
    hold(book);
    expect(await analysis.recordForLease(book.manuscriptId, captured, lease)).toEqual({
      refusal: { kind: 'error', code: 'book_in_use', message: SENTENCE },
    });
    held.clear();
    glance(book);
    expect(await analysis.recordForLease(book.manuscriptId, captured, lease)).toMatchObject({ title: 'Book Two' });
  });

  it('after the headers: held -> an "in use" frame ends the stream, held once -> the record', async () => {
    const res = { end: vi.fn() };
    const send = vi.fn();
    const timer = setInterval(() => {}, 60_000);
    hold(book);
    expect(await analysis.recordAfterHeaders(book.manuscriptId, res as never, send, timer)).toBeNull();
    expect(send).toHaveBeenCalledWith({ kind: 'error', code: 'book_in_use', message: SENTENCE });
    expect(res.end).toHaveBeenCalled();
    held.clear();
    glance(book);
    const found = await analysis.recordAfterHeaders(book.manuscriptId, res as never, send, timer);
    expect(found?.record?.title).toBe('Book Two');
    clearInterval(timer);
  });
});

describe('the folder check before a write', () => {
  const ctx = () => ({ manuscriptId: book.manuscriptId, candidateBookDir: null });

  it('held at both looks -> the throwing form says in use, the other skips and logs once', async () => {
    hold(book);
    await expect(guard.verifyBookDirForWrite(ctx())).rejects.toBeInstanceOf(BookLookupHeldError);
    expect(await guard.tryResolveVerifiedBookDir(ctx())).toBeNull();
    expect(warnings('book-dir-guard')).toHaveLength(1);
  });

  it('held at the first look only -> the folder', async () => {
    glance(book);
    expect(await guard.tryResolveVerifiedBookDir(ctx())).toBe(book.dir);
  });
});

describe('a side write while the book is held', () => {
  const ctx = (extra: object = {}) => ({
    manuscriptId: book.manuscriptId,
    candidateBookDir: book.dir,
    mode: 'drop' as const,
    ...extra,
  });

  it('is left out, and the run goes on', async () => {
    hold(book);
    const write = vi.fn(async () => {});
    await guard.withVerifiedBookDir(ctx(), write);
    expect(write).not.toHaveBeenCalled();
    expect(warnings('book-dir-guard')).toHaveLength(1);
  });

  it('stops the run where leaving it out would spoil the result', async () => {
    hold(book);
    await expect(guard.withVerifiedBookDir(ctx({ heldThrows: true }), async () => {})).rejects.toBeInstanceOf(
      BookLookupHeldError,
    );
  });
});

describe('a locked write by book id', () => {
  it('held at both looks -> rejects and never runs the write', async () => {
    hold(book);
    const write = vi.fn(async () => 1);
    await expect(located.withLocatedBook(book.bookId, write)).rejects.toBeInstanceOf(BookLookupHeldError);
    expect(write).not.toHaveBeenCalled();
  });

  it('held at the first look only -> runs it', async () => {
    glance(book);
    expect(await located.withLocatedBook(book.bookId, async () => 1)).toEqual({ value: 1 });
  });
});

describe('queueing chapters', () => {
  /* The queue file outlives a test, and an id may be queued only once. */
  let batch = 0;
  const enqueue = () =>
    request(app)
      .post('/api/queue/enqueue')
      .send({ entries: [1, 2].map((chapterId) => ({ id: `q${(batch += 1)}`, bookId: book.bookId, chapterId, scope: 'this' })) });

  it('held at both looks -> queued without the engine label, logged once', async () => {
    hold(book);
    const res = await enqueue();
    expect(res.status).toBe(200);
    expect(res.body.entries).toHaveLength(2);
    expect(res.body.entries.every((e: { requiredEngines?: unknown }) => !e.requiredEngines)).toBe(true);
    expect(warnings('engine-stamp')).toHaveLength(1);
  });

  it('held at the first look only -> queued, nothing logged', async () => {
    glance(book);
    expect((await enqueue()).status).toBe(200);
    expect(warnings('engine-stamp')).toHaveLength(0);
  });
});

describe('a voice from a held book', () => {
  it('held at both looks -> the linked voice, from the cast beside the held file', async () => {
    hold(source);
    const [row] = await loader.hydrateCastReusedVoices([linkedRow()]);
    expect(row).toMatchObject({ overrideTtsVoices: { qwen: { name: 'qwen-k' } } });
  });

  it('the linked book held and its cast unreadable too -> the row as it is, no error', async () => {
    writeFileSync(source.cast, '{ torn');
    hold(source);
    expect(await loader.hydrateCastReusedVoices([linkedRow()])).toEqual([linkedRow()]);
  });

  it("a never-read folder that only has the linked book's name gives the row nothing", async () => {
    /* Another book, renamed into the folder the linked book once had. */
    const other = seed('Old Name', 5, [{ ...WREN, voiceId: 'wren', overrideTtsVoices: { qwen: { name: 'qwen-other' } } }]);
    writeFileSync(other.state, JSON.stringify({ ...JSON.parse(readFileSync(other.state, 'utf8')), bookId: 'a__s__renamed' }));
    hold(other);
    const row = { ...linkedRow(), matchedFrom: { bookId: other.bookId, characterId: 'wren' } };
    expect(await loader.hydrateCastReusedVoices([row])).toEqual([row]);
  });

  it('a link to a deleted book, while another folder cannot be read -> the row as it is', async () => {
    const other = seed('Never Read', 4);
    writeFileSync(other.state, '{}');
    held.always.add(other.state);
    const row = { ...WREN, voiceId: 'wren', matchedFrom: { bookId: 'a__s__deleted', characterId: 'wren' } };
    expect(await loader.hydrateCastReusedVoices([row])).toEqual([row]);
    const res = await render();
    expect(res.text).toContain('No analysed sentences');
  });

  it('held at the first look only -> the linked voice', async () => {
    glance(source);
    const [row] = await loader.hydrateCastReusedVoices([linkedRow()]);
    expect(row).toMatchObject({ overrideTtsVoices: { qwen: { name: 'qwen-k' } } });
  });

  it('a copy: held -> unreadable, held once -> the voice', async () => {
    hold(source);
    expect(await copy.resolveVoiceForCopy(linkedRow())).toEqual({ kind: 'unreadable' });
    held.clear();
    glance(source);
    expect((await copy.resolveVoiceForCopy(linkedRow())).kind).toBe('voice');
  });

  const render = () =>
    request(app).post(`/api/books/${book.bookId}/generation`).send({ modelKey: 'kokoro-v1', chapterIds: [1] });

  it('a render: the linked book held at both looks -> goes on', async () => {
    hold(source);
    expect((await render()).text).toContain('No analysed sentences');
  });

  it('a render: the book itself held -> a frame that names the chapter and says in use', async () => {
    hold(book);
    const res = await render();
    expect(res.text).toContain(JSON.stringify({ type: 'chapter_failed', chapterId: 1, errorReason: SENTENCE }));
  });

  it('a cast save: the linked book held -> saved', async () => {
    hold(source);
    const rows = [{ ...linkedRow(), name: 'Wren Renamed' }];
    const res = await request(app)
      .put(`/api/books/${book.bookId}/state`)
      .send({ slice: 'cast', patch: { characters: rows } });
    expect(res.status).toBe(200);
    expect(JSON.parse(readFileSync(book.cast, 'utf8')).characters[0].name).toBe('Wren Renamed');
  });

  it('a voice picked for the linked character: the linked book held -> a reason per book, no 500', async () => {
    mkdirSync(paths.qwenVoicesDir(), { recursive: true });
    hold(source);
    const res = await request(app)
      .post(`/api/books/${book.bookId}/cast/wren/voice-override-linked`)
      .send({ override: { engine: 'qwen', name: 'qwen-k' } });
    rmSync(paths.qwenVoicesDir(), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    expect([res.status, res.body.error]).toEqual([207, undefined]);
  });

  it('an emotion for the linked character: the linked book held -> says which character and what to do', async () => {
    hold(source);
    const before = bytes(book);
    const res = await request(app)
      .post(`/api/books/${book.bookId}/cast/wren/design-voice`)
      .send({ emotion: 'angry', persona: 'A dry voice.', sampleVoiceId: 'wren', modelKey: 'qwen3-tts-0.6b' });
    expect([res.status, res.body.error]).toEqual([
      500,
      '"Wren" is linked to a character whose voice cannot be found right now, so the emotion was not saved. ' +
        'Try again when the linked book is ready, or design a voice for this character first.',
    ]);
    expect(bytes(book)).toEqual(before);
  });

  it('a render: held at the first look only -> goes on', async () => {
    glance(source);
    expect((await render()).text).toContain('No analysed sentences');
  });

  const shown: Array<[string, () => string, (body: any) => any]> = [
    ['the book page', () => `/api/books/${book.bookId}/state`, (b) => b.cast.characters[0]],
    ['the series cast', () => `/api/books/${book.bookId}/series-cast`, (b) => b.characters[0]],
    ['the voice list', () => '/api/voices?engine=qwen', (b) => b.voices.find((v: any) => v.bookId === book.bookId || v.usedIn)],
  ];

  it.each(shown)('%s: held at both looks -> still answered', async (name, url) => {
    if (name === 'the series cast') {
      /* The series cast lists the other books: ask from the source, with the linked book listed. */
      seed('Book Zero', 0, [{ ...WREN, id: 'other', name: 'Other' }]);
    }
    hold(source);
    expect((await request(app).get(url())).status).toBe(200);
  });

  it.each(shown)('%s: held at the first look only -> answered', async (_name, url) => {
    glance(source);
    expect((await request(app).get(url())).status).toBe(200);
  });

  it('the series cast, asked from another book: the linked row has its voice although its source is held', async () => {
    const third = seed('Book Three', 3, [{ ...WREN, id: 'other', name: 'Other' }]);
    hold(source);
    const res = await request(app).get(`/api/books/${third.bookId}/series-cast`);
    expect(res.status).toBe(200);
    const wren = res.body.characters.find((c: { id: string }) => c.id === 'wren');
    expect(wren.overrideTtsVoices.qwen.name).toBe('qwen-k');
  });

  const link = async () => {
    const row: Record<string, any> = { id: 'wren', name: 'Wren', voiceId: 'wren' };
    const linked = await reuse.linkSeriesReuseAtAnalysis(book.bookId, [row as never], {
      resolveAuthorSeries: async () => ({ author: 'A', series: 'S' }),
      isStandaloneBookId: async () => false,
      resolveBookLanguage: async () => 'en',
      positions: async () => new Map([[source.bookId, 1], [book.bookId, 2]]),
      scanLibrary: async () =>
        [{ bookId: source.bookId, bookTitle: 'Book One', character: { ...WREN, voiceId: 'wren' } }] as never,
    });
    return { linked, row };
  };

  it('series linking at analysis: held at both looks -> linked with the voice', async () => {
    hold(source);
    const { linked, row } = await link();
    expect(linked).toBe(1);
    expect(row.overrideTtsVoices.qwen.name).toBe('qwen-k');
  });

  it('series linking at analysis: held at the first look only -> linked with it', async () => {
    glance(source);
    expect((await link()).row.overrideTtsVoices.qwen.name).toBe('qwen-k');
  });
});

describe('a manuscript lookup inside a route that already found the book', () => {
  it('book page: held at both looks -> answered without the counts', async () => {
    during.hold = { path: book.state, once: false };
    const res = await request(app).get(`/api/books/${book.bookId}/state`);
    expect(res.status).toBe(200);
    expect(res.body.manuscript).toBeNull();
    expect(warnings('counts left out')).toHaveLength(1);
  });

  it('book page: held at the first look only -> with the counts', async () => {
    during.hold = { path: book.state, once: true };
    const res = await request(app).get(`/api/books/${book.bookId}/state`);
    expect(res.body.manuscript?.wordCount).toBeGreaterThan(0);
  });

  const merge = () =>
    request(app).post(`/api/books/${book.bookId}/chapters/merge`).send({ chapterIds: [1, 2], title: 'Both' });

  it('chapter merge: held at both looks -> the retry sentence, nothing rewritten', async () => {
    during.hold = { path: book.state, once: false };
    const before = bytes(book);
    const res = await merge();
    expect([res.status, res.body.error]).toEqual([500, SENTENCE]);
    expect(bytes(book)).toEqual(before);
  });

  it('chapter merge: held at the first look only -> past the manuscript lookup', async () => {
    during.hold = { path: book.state, once: true };
    const res = await merge();
    expect(res.body.error).not.toBe(SENTENCE);
    expect(res.body.error).not.toBe('Manuscript not found on disk.');
  });
});

describe('the corpus capture script', () => {
  const run = (fn: 'captureCorpus' | 'captureSilverCorpus') =>
    capture[fn]({ bookId: book.bookId, chapters: [1], corpusDir: join(root, '.audiobook', fn) });

  it.each(['captureCorpus', 'captureSilverCorpus'] as const)(
    '%s: held at both looks -> says in use, writes no fixture',
    async (fn) => {
      hold(book);
      await expect(run(fn)).rejects.toThrow(SENTENCE);
      expect(readdirSync(join(root, '.audiobook', fn))).toEqual([]);
    },
  );

  it.each(['captureCorpus', 'captureSilverCorpus'] as const)('%s: held at the first look only -> found', async (fn) => {
    glance(book);
    /* The seeded book has no edits file, which is the next thing read. */
    await expect(run(fn)).rejects.toThrow(/manuscript-edits\.json/);
  });
});
