/* #7092 -- a line the user split keeps its place through every chapter change. Real routes, the
 * page's own reducer, and a render; only the synthesis is replaced. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

const spy = vi.hoisted(() => ({ holdWrite: false, spoken: [] as string[] }));
vi.mock('../workspace/state-io.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/state-io.js')>();
  return {
    ...real,
    writeJsonAtomic: (async (...args: Parameters<typeof real.writeJsonAtomic>) => {
      if (spy.holdWrite && String(args[0]).endsWith('manuscript-edits.json'))
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      await real.writeJsonAtomic(...args);
    }) as typeof real.writeJsonAtomic,
  };
});
vi.mock('../tts/synthesise-chapter.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tts/synthesise-chapter.js')>()),
  synthesiseChapter: async (args: { sentences: Line[] }) => {
    spy.spoken = args.sentences.map((s) => s.text);
    return {
      pcm: Buffer.alloc(2),
      sampleRate: 24000,
      durationSec: 1,
      segments: args.sentences.map((s) => ({
        characterId: s.characterId,
        voiceName: 'af_alloy',
        sampleStart: 0,
        sampleEnd: 1,
        sentenceIds: [s.id],
      })),
    };
  },
}));
vi.mock('../tts/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tts/index.js')>()),
  selectTtsProvider: () => ({ synthesize: vi.fn() }),
}));

interface Line {
  id: number;
  chapterId: number;
  characterId: string;
  text: string;
}
interface Page {
  sentences: Line[];
  mergedAwayKeys: string[];
}

const AUTHOR = 'Split Line Test';
const TITLE = 'Split Line Test Book';
const MANUSCRIPT_ID = 'm_split_line_test';
const CHAPTERS = ['One', 'Two', 'Three'];
const SLUGS = ['01-chapter-one', '02-chapter-two', '03-chapter-three'];
/* The last chapter is longer, so a piece's number (the book's highest + 1) leaves a gap in Two. */
const COUNTS = [4, 4, 6];
const numbers = (i: number): number[] => Array.from({ length: COUNTS[i] }, (_, n) => n + 1);
const textOf = (chapter: string, n: number): string =>
  `${chapter} line ${n} head, ${chapter} line ${n} middle, ${chapter} line ${n} tail.`;
const BODY = CHAPTERS.map(
  (c, i) => `# Chapter ${c}\n\n${numbers(i).map((n) => textOf(c, n)).join('\n\n')}\n`,
).join('\n');

let workspaceRoot: string;
let bookDir: string;
let app: Express;
let bookId: string;
/* The page's slice, by path: it is outside this package's rootDir, so tsc must not follow. */
let slice: { reducer: (s: any, a: any) => Page; actions: Record<string, (p: any) => unknown> };

const inBook = (name: string): string => join(bookDir, '.audiobook', name);
const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const chaptersOnDisk = (): Array<{ id: number; slug: string; audioRenderedAt?: string }> =>
  readJson(inBook('state.json')).chapters;
const linesOnDisk = (): Line[] =>
  readJson(inBook('manuscript-edits.json')).sentences.map(plain);
const plain = ({ id, chapterId, characterId, text }: Line): Line => ({
  id,
  chapterId,
  characterId,
  text,
});
/* What a reader sees: each chapter's [speaker, text] lines in order. */
const shown = (lines: Line[]): string[][] => {
  const out: string[][] = [];
  for (const l of lines) (out[l.chapterId - 1] ??= []).push(`${l.characterId}: ${l.text}`);
  return out;
};

const post = (path: string, body: object) =>
  request(app).post(`/api/books/${bookId}/chapters/${path}`).send(body);
const loadPage = async (): Promise<Page> => {
  const { body } = await request(app).get(`/api/books/${bookId}/state`);
  return slice.reducer(
    undefined,
    slice.actions.hydrateFromBookState({
      state: body.state,
      sentences: body.manuscriptEdits.sentences,
      mergedAwayKeys: body.manuscriptEdits.mergedAwayKeys,
    }),
  );
};
const savePage = async (page: Page): Promise<void> => {
  const { body } = await request(app).get(`/api/books/${bookId}/state`);
  const res = await request(app)
    .put(`/api/books/${bookId}/state`)
    .send({
      slice: 'manuscript',
      patch: { sentences: page.sentences, mergedAwayKeys: page.mergedAwayKeys },
      baseRevision: body.sliceRevisions.manuscript,
    });
  expect(res.status).toBe(200);
};

/* Chapter Two's line `line`, split into `pieces` by the page and saved; each piece has its own
   speaker. Then the three chapters are rendered (segments name each line by its number). */
async function splitLine(line: number, pieces: number): Promise<Page> {
  const text = textOf('Two', line);
  const offsets = [text.indexOf(',') + 1, text.lastIndexOf(',') + 1].slice(0, pieces - 1);
  const page = slice.reducer(
    await loadPage(),
    slice.actions.splitSentence({
      chapterId: 2,
      sentenceId: line,
      offsets,
      characterIds: ['narr', 'sam', 'ada'].slice(0, pieces),
    }),
  );
  expect(page.sentences).toHaveLength(14 + pieces - 1);
  await savePage(page);
  for (const [i, slug] of SLUGS.entries()) renderedAs(slug, i + 1, page.sentences);
  return page;
}

function renderedAs(slug: string, chapterId: number, lines: Line[]): void {
  writeFileSync(join(bookDir, 'audio', `${slug}.mp3`), `audio-${slug}`);
  writeFileSync(
    join(bookDir, 'audio', `${slug}.segments.json`),
    JSON.stringify({
      bookId,
      chapterId,
      chapterTitle: slug,
      durationSec: 5,
      sampleRate: 24000,
      modelKey: 'kokoro-v1',
      synthesizedAt: '2026-01-01T00:00:00.000Z',
      segments: lines
        .filter((l) => l.chapterId === chapterId)
        .map((l) => ({ characterId: l.characterId, sentenceIds: [l.id], spoke: l.text })),
    }),
  );
}

/* Every chapter that still has audio: the line each segment names is the line it speaks. */
function expectAudioMatches(rendered: number): void {
  const lines = linesOnDisk();
  const withAudio = chaptersOnDisk().filter((c) => c.audioRenderedAt);
  expect(withAudio).toHaveLength(rendered);
  for (const c of withAudio) {
    const { segments } = readJson(join(bookDir, 'audio', `${c.slug}.segments.json`)) as {
      segments: Array<{ characterId: string; sentenceIds: number[]; spoke: string }>;
    };
    const own = lines.filter((l) => l.chapterId === c.id);
    expect(segments.map((s) => own.find((l) => l.id === s.sentenceIds[0])?.text)).toEqual(
      segments.map((s) => s.spoke),
    );
    expect(own.map((l) => l.text)).toEqual(segments.map((s) => s.spoke));
  }
}

/* One chapter change, as the page makes it. */
async function change(page: Page, path: string, body: object): Promise<Page> {
  const res = await post(path, body);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const next = slice.reducer(
    page,
    slice.actions.applyChapterRestructure({ sentenceRemap: res.body.sentenceRemap }),
  );
  expect(next.sentences.map(plain)).toEqual(linesOnDisk());
  for (const c of chaptersOnDisk()) {
    const ids = linesOnDisk().filter((l) => l.chapterId === c.id).map((l) => l.id);
    expect(new Set(ids).size).toBe(ids.length);
  }
  return next;
}

async function seedBook(): Promise<void> {
  spy.holdWrite = false;
  spy.spoken = [];
  rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  mkdirSync(join(bookDir, 'audio'), { recursive: true });
  writeFileSync(join(bookDir, 'manuscript.md'), BODY);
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
      language: 'en',
      schema: 1,
      chapters: CHAPTERS.map((c, i) => ({
        id: i + 1,
        uuid: `u-${i + 1}`,
        title: `Chapter ${c}`,
        slug: SLUGS[i],
        audioModelKey: 'kokoro-v1',
        audioRenderedAt: '2026-01-01T00:00:00.000Z',
      })),
      coverGradient: ['#000', '#fff'],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }),
  );
  const sentences = CHAPTERS.flatMap((c, i) =>
    numbers(i).map((n) => ({ id: n, chapterId: i + 1, characterId: 'narr', text: textOf(c, n) })),
  );
  writeFileSync(inBook('manuscript-edits.json'), JSON.stringify({ sentences }));
  writeFileSync(
    inBook('cast.json'),
    JSON.stringify({
      characters: ['narr', 'sam', 'ada'].map((id) => ({ id, name: id, voiceId: 'af_alloy' })),
    }),
  );
  for (const [i, slug] of SLUGS.entries()) renderedAs(slug, i + 1, sentences);
  const { removeManuscript } = await import('../store/manuscripts.js');
  removeManuscript(MANUSCRIPT_ID);
}

beforeAll(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'audiobook-split-line-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.GEN_WORKERS = '1';
  const { chaptersRestructureRouter } = await import('./chapters-restructure.js');
  const { bookStateRouter } = await import('./book-state.js');
  const { generationRouter } = await import('./generation.js');
  const { makeBookId } = await import('../workspace/paths.js');
  const page = await import(
    /* @vite-ignore */ new URL('../../../src/store/manuscript-slice.ts', import.meta.url).href
  );
  slice = { reducer: page.manuscriptSlice.reducer, actions: page.manuscriptActions };
  bookId = makeBookId(AUTHOR, 'Standalones', TITLE);
  bookDir = join(workspaceRoot, 'books', AUTHOR, 'Standalones', TITLE);
  app = express();
  app.use(express.json());
  app.use('/api/books', bookStateRouter);
  app.use('/api/books', chaptersRestructureRouter);
  app.use('/api/books', generationRouter);
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.GEN_WORKERS;
});

beforeEach(seedBook);

describe.each([
  ['first', 1],
  ['middle', 2],
  ['last', 4],
])('a split %s line (#7092)', (_name, line) => {
  describe.each([2, 3])('in %i pieces', (pieces) => {
    it('exclude, then include again: every line stays', async () => {
      const page = await splitLine(line, pieces);
      const before = shown(page.sentences);
      const out = await change(page, 'exclude', { chapterIds: [2], excluded: true });
      expect(shown(out.sentences)).toEqual(before);
      const back = await change(out, 'exclude', { chapterIds: [2], excluded: false });
      expect(shown(back.sentences)).toEqual(before);
      expectAudioMatches(3);
    });

    it('reorder, and back', async () => {
      const page = await splitLine(line, pieces);
      const [one, two, three] = shown(page.sentences);
      const moved = await change(page, 'reorder', { order: [3, 1, 2] });
      expect(shown(moved.sentences)).toEqual([three, one, two]);
      expectAudioMatches(3);
      const back = await change(moved, 'reorder', { order: [2, 3, 1] });
      expect(shown(back.sentences)).toEqual([one, two, three]);
      expectAudioMatches(3);
    });

    it('merge with the chapter before, and with the one after', async () => {
      const page = await splitLine(line, pieces);
      const [one, two, three] = shown(page.sentences);
      const first = await change(page, 'merge', { chapterIds: [1, 2] });
      expect(shown(first.sentences)).toEqual([[...one, ...two], three]);
      expectAudioMatches(1);

      await seedBook();
      const second = await change(await splitLine(line, pieces), 'merge', { chapterIds: [2, 3] });
      expect(shown(second.sentences)).toEqual([one, [...two, ...three]]);
      expectAudioMatches(1);
    });

    it('split of the chapter after each of its lines', async () => {
      const own = (await splitLine(line, pieces)).sentences.filter((s) => s.chapterId === 2);
      for (let at = 0; at < own.length - 1; at++) {
        await seedBook();
        const page = await splitLine(line, pieces);
        const [one, two, three] = shown(page.sentences);
        const next = await change(page, 'split', { chapterId: 2, afterSentenceId: own[at].id });
        expect(shown(next.sentences)).toEqual([one, two.slice(0, at + 1), two.slice(at + 1), three]);
        expectAudioMatches(2);
      }
      await seedBook();
      await splitLine(line, pieces);
      const last = await post('split', { chapterId: 2, afterSentenceId: own.at(-1)!.id });
      expect(last.status).toBe(400);
    });

    it('split of the chapter before it', async () => {
      const page = await splitLine(line, pieces);
      const [one, two, three] = shown(page.sentences);
      const next = await change(page, 'split', { chapterId: 1, afterSentenceId: 2 });
      expect(shown(next.sentences)).toEqual([one.slice(0, 2), one.slice(2), two, three]);
      expectAudioMatches(2);
    });
  });
});

describe('a split line and a change that stopped half way (#7092)', () => {
  it.each([
    ['exclude', { chapterIds: [2], excluded: true }],
    ['reorder', { order: [3, 1, 2] }],
    ['merge', { chapterIds: [1, 2] }],
    ['split', { chapterId: 2, afterSentenceId: 2 }],
  ])('%s: the journal leaves the same book', async (path, body) => {
    await change(await splitLine(2, 3), path, body);
    const whole = linesOnDisk();

    await seedBook();
    const page = await splitLine(2, 3);
    const base = (await request(app).get(`/api/books/${bookId}/state`)).body.sliceRevisions.manuscript;
    spy.holdWrite = true;
    expect((await post(path, body)).status).toBeGreaterThanOrEqual(400);
    spy.holdWrite = false;
    expect(linesOnDisk()).toEqual(page.sentences.map(plain));
    /* A save finishes the change before it is judged. */
    await request(app)
      .put(`/api/books/${bookId}/state`)
      .send({ slice: 'manuscript', patch: { sentences: page.sentences }, baseRevision: base });

    expect(existsSync(inBook('restructure-edits-journal.json'))).toBe(false);
    expect(linesOnDisk()).toEqual(whole);
  });
});

describe('a render of a split line (#7092)', () => {
  const render = (chapterId: number) =>
    request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', chapterIds: [chapterId], force: true });

  it('speaks the pieces in place, before and after a chapter change', async () => {
    const page = await splitLine(2, 3);
    const own = page.sentences.filter((s) => s.chapterId === 2).map((s) => s.text.trim());
    await render(2);
    expect(spy.spoken).toEqual(own);

    spy.spoken = [];
    await change(page, 'reorder', { order: [2, 1, 3] });
    await render(1);
    expect(spy.spoken).toEqual(own);
  });
});
