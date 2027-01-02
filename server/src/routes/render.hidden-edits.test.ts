/* #6933 -- a render, a re-record and an audio repair must not speak old lines because
 * manuscript-edits.json was hidden for a moment. Real routes, real files, a stub voice engine,
 * the waits of production; only reads of the file are made to miss. */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express, { type Express } from 'express';
import { trackInflight } from '../test-utils/inflight-requests.js';

const WORKSPACE = vi.hoisted(() => {
  const fs = process.getBuiltinModule('node:fs');
  const os = process.getBuiltinModule('node:os');
  const path = process.getBuiltinModule('node:path');
  process.env.WORKSPACE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'audiobook-6933-render-ws-'));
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
    /* Every read is refused, as by a program that holds the file. */
    held: false,
    /* The text of every line handed to the voice engine. */
    spoken: [] as string[],
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    readFile: (async (...args: Parameters<typeof real.readFile>) => {
      if (String(args[0]).endsWith('manuscript-edits.json')) {
        const n = ++spy.reads;
        if (spy.held) throw Object.assign(new Error('mock EBUSY'), { code: 'EBUSY' });
        if (n === spy.hideAt) spy.hiddenUntil = Date.now() + 75;
        if (Date.now() < spy.hiddenUntil) {
          throw Object.assign(new Error('mock ENOENT'), { code: 'ENOENT' });
        }
      }
      return real.readFile(...args);
    }) as typeof real.readFile,
  };
});
vi.mock('../tts/synthesise-chapter.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tts/synthesise-chapter.js')>()),
  synthesiseChapter: vi.fn(
    async (args: { sentences: Array<{ id: number; characterId: string; text: string }> }) => {
      spy.spoken.push(...args.sentences.map((s) => s.text));
      const pcm = Buffer.alloc(24_000);
      for (let i = 0; i < pcm.length / 2; i += 1) {
        pcm.writeInt16LE(Math.round(9000 * Math.sin((2 * Math.PI * 180 * i) / 24_000)), i * 2);
      }
      return {
        pcm,
        sampleRate: 24_000,
        durationSec: 0.5,
        segments: args.sentences.map((s) => ({
          characterId: s.characterId,
          voiceName: 'Stub',
          sampleStart: 0,
          sampleEnd: 1,
          sentenceIds: [s.id],
        })),
      };
    },
  ),
}));
vi.mock('../tts/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tts/index.js')>()),
  selectTtsProvider: vi.fn(() => ({ synthesize: vi.fn() })),
}));
vi.mock('../tts/ensure-sidecar-loaded.js', () => ({
  ensureSidecarEngineReady: async () => undefined,
  reconcileResidentQwenTiers: vi.fn(async () => undefined),
  SIDECAR_ENGINES: new Set(),
}));
vi.mock('../system/prevent-sleep.js', () => ({
  preventSleep: vi.fn(),
  allowSleep: vi.fn(),
  isSleepPrevented: vi.fn(() => false),
}));

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const AUTHOR = 'Render Hidden';
const TITLE = 'Render Hidden Book';
const MANUSCRIPT_ID = 'm_render_hidden_test';
const SLUGS = ['01-chapter-one', '02-chapter-two'];
const SR = 24_000;

const line = (id: number, chapterId: number, characterId: string, text: string) => ({
  id,
  chapterId,
  characterId,
  text,
});
/* The saved edits: chapter 1 rewritten and one line split off, chapter 2 emptied. */
const SAVED = [
  line(1, 1, 'amy', 'New one.'),
  line(2, 1, 'castor', 'New two.'),
  line(3, 1, 'amy', 'New offspring.'),
];
const OLD = {
  1: [line(1, 1, 'amy', 'Old one.'), line(2, 1, 'castor', 'Old two.')],
  2: [line(4, 2, 'castor', 'Old gone.')],
};

let bookDir: string;
let bookId: string;
let app: Express;
let inflight: ReturnType<typeof trackInflight>;
let audioBytes: Buffer;

const inBook = (name: string): string => join(bookDir, '.audiobook', name);

beforeAll(async () => {
  const { generationRouter } = await import('./generation.js');
  const { chapterSpliceRouter } = await import('./chapter-splice.js');
  const { chapterQaRepairRouter } = await import('./chapter-qa-repair.js');
  const { makeBookId } = await import('../workspace/paths.js');
  const { encodePcmToAudio } = await import('../tts/mp3.js');
  bookId = makeBookId(AUTHOR, 'Standalones', TITLE);
  bookDir = join(WORKSPACE, 'books', AUTHOR, 'Standalones', TITLE);
  /* One loud second, then a dead one: the repair flags the second segment. */
  const loud = Buffer.alloc(SR * 2);
  for (let i = 0; i < SR; i += 1) {
    loud.writeInt16LE(Math.round(12_000 * Math.sin((2 * Math.PI * 180 * i) / SR)), i * 2);
  }
  audioBytes = await encodePcmToAudio(Buffer.concat([loud, Buffer.alloc(SR * 2)]), SR, {
    format: 'mp3',
    quality: 2,
  });
  app = express();
  inflight = trackInflight(app);
  app.use(express.json());
  app.use('/api/books', generationRouter);
  app.use('/api/books', chapterSpliceRouter);
  app.use('/api/books', chapterQaRepairRouter);
});

afterEach(async () => {
  await inflight.settle();
});

afterAll(async () => {
  const { clearAnalysisCache } = await import('../store/analysis-cache.js');
  await clearAnalysisCache(MANUSCRIPT_ID);
  rmSync(WORKSPACE, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

/* A confirmed, rendered book whose analysis cache is behind the saved edits. `edits` null: no
   file at all; a string: those bytes. */
async function seed(
  edits: object | string | null = { sentences: SAVED, emptiedChapterIds: [2] },
): Promise<void> {
  await inflight.settle();
  Object.assign(spy, { reads: 0, hideAt: 0, hiddenUntil: 0, held: false, spoken: [] });
  rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  mkdirSync(join(bookDir, 'audio'), { recursive: true });
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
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
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      language: 'en',
      chapters: SLUGS.map((slug, i) => ({ id: i + 1, title: `Chapter ${i + 1}`, slug })),
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(
    inBook('cast.json'),
    JSON.stringify({
      characters: [
        { id: 'amy', name: 'Amy', gender: 'female', attributes: [] },
        { id: 'castor', name: 'Castor', gender: 'female', attributes: [] },
      ],
    }),
  );
  if (edits !== null) {
    writeFileSync(
      inBook('manuscript-edits.json'),
      typeof edits === 'string' ? edits : JSON.stringify(edits),
    );
  }
  SLUGS.forEach((slug, i) => {
    writeFileSync(join(bookDir, 'audio', `${slug}.mp3`), audioBytes);
    const ids = i === 0 ? [1, 2] : [3, 4];
    writeFileSync(
      join(bookDir, 'audio', `${slug}.segments.json`),
      JSON.stringify({
        bookId,
        chapterId: i + 1,
        chapterTitle: `Chapter ${i + 1}`,
        durationSec: 2,
        sampleRate: SR,
        modelKey: 'kokoro-v1',
        synthesizedAt: new Date().toISOString(),
        segments: [
          { groupIndex: 0, characterId: 'amy', sentenceIds: [ids[0]], startSec: 0, endSec: 1 },
          { groupIndex: 1, characterId: 'castor', sentenceIds: [ids[1]], startSec: 1, endSec: 2 },
        ],
      }),
    );
  });
  const { clearAnalysisCache, saveAnalysisCache } = await import('../store/analysis-cache.js');
  await clearAnalysisCache(MANUSCRIPT_ID);
  await saveAnalysisCache(MANUSCRIPT_ID, { chapters: OLD });
}

beforeEach(() => seed());

const url = (path: string): string => `/api/books/${encodeURIComponent(bookId)}/${path}`;

interface Frame {
  type: string;
  [k: string]: unknown;
}

async function post(path: string, body: object): Promise<Frame[]> {
  const res = await inflight.request(app).post(url(path)).send(body);
  return res.text
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6)) as Frame);
}

const ROUTES = {
  render: (chapterIds: number[]) =>
    post('generation', { modelKey: 'kokoro-v1', force: true, chapterIds }),
  splice: (chapterIds: number[]) =>
    post(`chapters/${chapterIds[0]}/splice`, {
      mode: 'rerecord',
      characterId: 'castor',
      modelKey: 'kokoro-v1',
    }),
  repair: (chapterIds: number[]) =>
    post(`chapters/${chapterIds[0]}/audio-qa-repair`, { dryRun: false, modelKey: 'kokoro-v1' }),
} as const;
type Route = keyof typeof ROUTES;
const NAMES = Object.keys(ROUTES) as Route[];

/* What chapter 1 must speak from the saved lines: a re-record and a repair take Castor's line. */
const FROM_SAVED: Record<Route, string[]> = {
  render: ['New one.', 'New two.', 'New offspring.'],
  splice: ['New two.'],
  repair: ['New two.'],
};
const FROM_CACHE: Record<Route, string[]> = {
  render: ['Old one.', 'Old two.'],
  splice: ['Old two.'],
  repair: ['Old two.'],
};

const spokenOnce = (): string[] => [...new Set(spy.spoken)];

async function cacheTexts(): Promise<Record<string, string[]>> {
  const { loadAnalysisCache } = await import('../store/analysis-cache.js');
  const { chapters } = await loadAnalysisCache(MANUSCRIPT_ID);
  return Object.fromEntries(
    Object.entries(chapters).map(([id, list]) => [id, list.map((s) => s.text)]),
  );
}

describe('a render while manuscript-edits.json is hidden for 75 ms', () => {
  it.each(NAMES)('%s: reads the saved edits once', async (name) => {
    await ROUTES[name]([1]);
    expect(spokenOnce()).toEqual(FROM_SAVED[name]);
    expect(spy.reads).toBe(1);
  });

  it.each(NAMES)('%s: speaks the saved lines, whichever read misses', async (name) => {
    await ROUTES[name]([1]);
    const reads = spy.reads;
    const rows: Array<Record<string, unknown>> = [];
    for (let n = 1; n <= reads; n += 1) {
      await seed();
      spy.hideAt = n;
      /* The render takes both chapters at once; the other two take one each. */
      await ROUTES[name](name === 'render' ? [1, 2] : [1]);
      const speaksSaved = JSON.stringify(spokenOnce()) === JSON.stringify(FROM_SAVED[name]);
      const renderSilent = !spy.spoken.includes('Old gone.');
      const cacheHeld = await cacheTexts();
      const cacheWhole =
        JSON.stringify(cacheHeld) === JSON.stringify({ 1: SAVED.map((s) => s.text) });
      let emptiedSilent = renderSilent;
      if (name !== 'render') {
        await seed();
        spy.hideAt = n;
        await ROUTES[name]([2]);
        emptiedSilent = spy.spoken.length === 0;
      }
      rows.push({
        route: name,
        'hidden from read': `${n} of ${reads}`,
        'speaks the saved lines': speaksSaved,
        'emptied chapter silent': emptiedSilent,
        'cache holds every line': cacheWhole,
      });
    }
    console.log(rows.map((r) => Object.values(r).join(' | ')).join('\n'));
    expect(rows).toEqual(
      rows.map((r) => ({
        ...r,
        'speaks the saved lines': true,
        'emptied chapter silent': true,
        'cache holds every line': true,
      })),
    );
  });
});

describe('a render over edits that are gone, without lines, damaged or held', () => {
  it.each(NAMES)('%s: a file really gone leaves the cached lines', async (name) => {
    await seed(null);
    await ROUTES[name]([1]);
    expect(spokenOnce()).toEqual(FROM_CACHE[name]);
    expect(await cacheTexts()).toEqual({ 1: ['Old one.', 'Old two.'], 2: ['Old gone.'] });
  });

  it.each(NAMES)('%s: a file without lines leaves the cached lines', async (name) => {
    await seed({ sentences: [], emptiedChapterIds: [2] });
    await ROUTES[name]([1]);
    expect(spokenOnce()).toEqual(FROM_CACHE[name]);
    expect(await cacheTexts()).toEqual({ 1: ['Old one.', 'Old two.'], 2: ['Old gone.'] });
  });

  /* The render and the splice stop; the repair goes on with the cached lines. */
  const faults = { damaged: () => seed('{oops'), held: async () => void (spy.held = true) };
  describe.each(Object.keys(faults) as Array<keyof typeof faults>)('a %s file', (fault) => {
    const untouched = async (): Promise<void> => {
      expect(spy.spoken).toEqual([]);
      expect(await cacheTexts()).toEqual({ 1: ['Old one.', 'Old two.'], 2: ['Old gone.'] });
    };

    it('render: fails the run and speaks nothing', async () => {
      await faults[fault]();
      const frames = await ROUTES.render([1]);
      expect(frames.some((f) => f.type === 'chapter_failed')).toBe(true);
      await untouched();
    });

    /* The splice route has no frame for this fault: the connection is dropped. */
    it('splice: drops the request and speaks nothing', async () => {
      await faults[fault]();
      await expect(ROUTES.splice([1])).rejects.toThrow('aborted');
      await untouched();
    });

    it('repair: goes on with the cached lines', async () => {
      await faults[fault]();
      await ROUTES.repair([1]);
      expect(spokenOnce()).toEqual(FROM_CACHE.repair);
      expect(await cacheTexts()).toEqual({ 1: ['Old one.', 'Old two.'], 2: ['Old gone.'] });
    });
  });
});
