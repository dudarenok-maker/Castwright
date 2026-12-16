/* #4324 step 13 (#5384) -- after `state.json` lands a restructure only rolls forward: every failure
   after it (edits write, ManuscriptRecord, audio groups) is parked, the remaining writes run, and the
   first parked error rethrows last. An audio move failure answers one fixed sentence and schedules the
   background `reconcileBook` retries (R4-2: 1 s, 2 s, 4 s, then every 5 s, for up to 60 s). A parked
   edits write skips the cache rebuild.

   Pattern mirrors chapters-restructure.relabel.test.ts: tempdir workspace, deferred imports so
   paths.ts picks up WORKSPACE_DIR, supertest against the real router, real files. Only `setTimeout`
   is faked, and only for the cases that advance the retry timers. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express } from 'express';
import request from 'supertest';

const hooks = vi.hoisted(() => ({
  /** Throw this code from a rename out of a relabel temp name (the `land` group), while set. */
  holdLand: null as string | null,
  /** Throw from the edits write (`manuscript-edits.json`) once. */
  failEditsWrite: false,
  /** Calls of `reconcileBook` (every background attempt), `refreshCacheFromEdits`, the pending reconcile. */
  reconcileCalls: 0,
  reconcileDone: 0,
  cacheCalls: 0,
  pendingCalls: 0,
  workspaceRoot: '',
}));

vi.mock('../workspace/atomic-rename.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/atomic-rename.js')>();
  return {
    ...real,
    renameWithRetry: async (src: string, dest: string) => {
      if (hooks.holdLand && src.includes('.relabel-')) {
        throw Object.assign(new Error(`${hooks.holdLand}: rename '${src}' -> '${dest}'`), {
          code: hooks.holdLand,
          syscall: 'rename',
          path: src,
        });
      }
      return real.renameWithRetry(src, dest);
    },
  };
});

vi.mock('../workspace/state-io.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/state-io.js')>();
  return {
    ...real,
    writeJsonAtomic: async (...args: Parameters<typeof real.writeJsonAtomic>) => {
      if (hooks.failEditsWrite && String(args[0]).endsWith('manuscript-edits.json')) {
        hooks.failEditsWrite = false;
        throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${args[0]}'`), {
          code: 'EBUSY',
          syscall: 'rename',
          path: String(args[0]),
        });
      }
      return real.writeJsonAtomic(...args);
    },
  };
});

vi.mock('../workspace/chapter-take.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/chapter-take.js')>();
  return {
    ...real,
    reconcileBook: async (...args: Parameters<typeof real.reconcileBook>) => {
      hooks.reconcileCalls++;
      try {
        return await real.reconcileBook(...args);
      } finally {
        hooks.reconcileDone++;
      }
    },
  };
});

vi.mock('../store/analysis-cache-rebuild.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../store/analysis-cache-rebuild.js')>();
  return {
    ...real,
    refreshCacheFromEdits: async (...args: Parameters<typeof real.refreshCacheFromEdits>) => {
      hooks.cacheCalls++;
      return real.refreshCacheFromEdits(...args);
    },
  };
});

vi.mock('../workspace/revisions-store.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/revisions-store.js')>();
  return {
    ...real,
    reconcilePendingAfterRestructure: async (...args: Parameters<typeof real.reconcilePendingAfterRestructure>) => {
      hooks.pendingCalls++;
      return real.reconcilePendingAfterRestructure(...args);
    },
  };
});

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = resolve(__dirname, '..', '..');
const CACHE_DIR = join(SERVER_ROOT, 'handoff', 'cache');

const AUTHOR = 'Park Test';
const SERIES = 'Standalones';
const TITLE = 'Park Test Book';
const MANUSCRIPT_ID = 'm_park_test';

let workspaceRoot: string;
let bookDir: string;
let audioRoot: string;
let app: Express;
let bookId: string;
let cachePath: string;
let SENTENCE: string;

const MANUSCRIPT_BODY = [1, 2, 3, 4, 5]
  .map((n) => `# Chapter ${n}\n\nBody sentence ${n} here.\nMore content ${n}.\n`)
  .join('\n');
const SLUGS = ['01-chapter-1', '02-chapter-2', '03-chapter-3', '04-chapter-4', '05-chapter-5'];

const statePath = () => join(bookDir, '.audiobook', 'state.json');
const editsPath = () => join(bookDir, '.audiobook', 'manuscript-edits.json');
const editsJournalPath = () => join(bookDir, '.audiobook', 'restructure-edits-journal.json');

function seedState(): void {
  writeFileSync(
    statePath(),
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
      chapters: SLUGS.map((slug, i) => ({
        id: i + 1,
        title: `Chapter ${i + 1}`,
        slug,
        titleSynthesized: true,
        audioModelKey: 'kokoro-v1',
        audioRenderedAt: '2026-01-01T00:00:00.000Z',
      })),
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(
    editsPath(),
    JSON.stringify({
      sentences: SLUGS.map((_, i) => ({ id: 1, chapterId: i + 1, characterId: 'narr', text: `S${i + 1}.` })),
    }),
  );
}

function seedAudio(): void {
  mkdirSync(audioRoot, { recursive: true });
  for (const slug of SLUGS) {
    writeFileSync(join(audioRoot, `${slug}.mp3`), `audio-${slug}`);
    writeFileSync(join(audioRoot, `${slug}.previous.mp3`), `previous-${slug}`);
    writeFileSync(
      join(audioRoot, `${slug}.segments.json`),
      JSON.stringify({ bookId, chapterId: 0, chapterTitle: 'OLD', durationSec: 5, sampleRate: 24000, modelKey: 'kokoro-v1', segments: [] }),
    );
  }
}

beforeAll(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'audiobook-park-test-'));
  hooks.workspaceRoot = workspaceRoot;
  process.env.WORKSPACE_DIR = workspaceRoot;
  const { chaptersRestructureRouter, RESTRUCTURE_AUDIO_PENDING_SENTENCE } = await import('./chapters-restructure.js');
  SENTENCE = RESTRUCTURE_AUDIO_PENDING_SENTENCE;
  const { bookStateRouter } = await import('./book-state.js');
  const { makeBookId } = await import('../workspace/paths.js');
  bookId = makeBookId(AUTHOR, SERIES, TITLE);
  cachePath = join(CACHE_DIR, `${MANUSCRIPT_ID}.json`);
  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  audioRoot = join(bookDir, 'audio');
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(join(bookDir, 'manuscript.md'), MANUSCRIPT_BODY);
  app = express();
  app.use(express.json());
  app.use('/api/books', bookStateRouter);
  app.use('/api/books', chaptersRestructureRouter);
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (cachePath && existsSync(cachePath)) rmSync(cachePath, { force: true });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(async () => {
  hooks.holdLand = null;
  hooks.failEditsWrite = false;
  hooks.reconcileCalls = 0;
  hooks.reconcileDone = 0;
  hooks.cacheCalls = 0;
  hooks.pendingCalls = 0;
  writeFileSync(join(bookDir, 'manuscript.md'), MANUSCRIPT_BODY);
  seedState();
  if (existsSync(audioRoot)) rmSync(audioRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  seedAudio();
  rmSync(editsJournalPath(), { force: true });
  rmSync(join(bookDir, '.audiobook', 'manuscript-hints.json'), { force: true });
  if (existsSync(cachePath)) rmSync(cachePath, { force: true });
  const { removeManuscript } = await import('../store/manuscripts.js');
  removeManuscript(MANUSCRIPT_ID);
});

afterEach(() => {
  vi.useRealTimers();
});

const readState = () => JSON.parse(readFileSync(statePath(), 'utf8')) as { relabelJid?: string; chapters: Array<{ slug: string }> };
const journalFiles = () => readdirSync(audioRoot).filter((n) => n.startsWith('.take-journal.relabel.'));
const post = (path: string, body: unknown) => request(app).post(`/api/books/${bookId}/chapters/${path}`).send(body as object);
const REORDER = { order: [2, 1, 3, 4, 5] };
/** Let real I/O and the promise chains it feeds settle; `setImmediate` is not faked. */
const realSetTimeout = globalThis.setTimeout;
async function flush(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>((r) => realSetTimeout(r, 2));
}
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !cond(); i++) await new Promise<void>((r) => realSetTimeout(r, 5));
}
const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

describe('a restructure finishes after state lands (#4324 step 13)', () => {
  it.each(['EBUSY', 'EACCES', 'ENOSPC'])(
    '(a/b) %s on the land group: one fixed sentence, everything else written, the background retry finishes the move',
    async (code) => {
      fakeTimers();
      hooks.holdLand = code;
      const res = await post('reorder', REORDER);
      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(res.body).toEqual({ error: SENTENCE });
      /* (e) no body names the temp workspace. */
      expect(JSON.stringify(res.body)).not.toContain(workspaceRoot);
      /* state.json landed with the new chapter map and the journal's jid. */
      expect(readState().relabelJid).toBeTruthy();
      /* The edits file was rewritten: old chapter 2's sentence now sits in chapter 1. */
      const edits = JSON.parse(readFileSync(editsPath(), 'utf8')) as { sentences: Array<{ text: string; chapterId: number }> };
      expect(edits.sentences.find((s) => s.text === 'S2.')?.chapterId).toBe(1);
      expect(existsSync(editsJournalPath())).toBe(false);
      /* The pending reconcile ran and the cache was rebuilt, though the audio was parked. */
      expect(hooks.pendingCalls).toBe(1);
      expect(hooks.cacheCalls).toBe(1);
      expect(journalFiles()).toHaveLength(1);

      /* Lift the hold; the first retry (1 s) finishes the move. */
      hooks.holdLand = null;
      hooks.reconcileCalls = 0;
      await vi.advanceTimersByTimeAsync(1000);
      await until(() => journalFiles().length === 0);
      expect(journalFiles()).toEqual([]);
      expect(hooks.reconcileCalls).toBe(1);
      expect(readFileSync(join(audioRoot, '01-chapter-1.mp3'), 'utf8')).toBe('audio-02-chapter-2');
      expect(readFileSync(join(audioRoot, '02-chapter-2.mp3'), 'utf8')).toBe('audio-01-chapter-1');
      /* A finished journal stops the chain: no further attempt. */
      await flush();
      await vi.advanceTimersByTimeAsync(120_000);
      await flush();
      expect(hooks.reconcileCalls).toBe(1);
    },
  );

  it('(c) a hold that never lifts: attempts at 1, 3, 7 s then every 5 s, none after 60 s, journal kept', async () => {
    fakeTimers();
    hooks.holdLand = 'EBUSY';
    const res = await post('reorder', REORDER);
    expect(res.body).toEqual({ error: SENTENCE });
    hooks.reconcileCalls = 0;
    hooks.reconcileDone = 0;
    const delays = [1000, 2000, 4000, ...Array<number>(10).fill(5000)];
    const at: number[] = [];
    let elapsed = 0;
    for (const [i, d] of delays.entries()) {
      await vi.advanceTimersByTimeAsync(d - 1);
      expect(hooks.reconcileCalls, `no attempt before ${elapsed + d} ms`).toBe(i);
      await vi.advanceTimersByTimeAsync(1);
      elapsed += d;
      await until(() => hooks.reconcileDone === i + 1);
      await flush();
      at.push(elapsed);
      expect(hooks.reconcileCalls).toBe(i + 1);
    }
    expect(at.slice(0, 5)).toEqual([1000, 3000, 7000, 12_000, 17_000]);
    expect(at.at(-1)).toBe(57_000);
    /* The next would fall at 62 s, past the 60 s window: nothing more runs. */
    await vi.advanceTimersByTimeAsync(300_000);
    await flush();
    expect(hooks.reconcileCalls).toBe(13);
    expect(journalFiles()).toHaveLength(1);
  });

  it('(d) a parked edits write: the cache rebuild is not called, the edits journal is kept, the answer is the curated 500', async () => {
    hooks.failEditsWrite = true;
    const res = await post('reorder', REORDER);
    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(typeof res.body.error).toBe('string');
    expect(res.body.error).not.toBe(SENTENCE);
    expect(JSON.stringify(res.body)).not.toContain(workspaceRoot);
    expect(hooks.cacheCalls).toBe(0);
    expect(existsSync(editsJournalPath())).toBe(true);
    /* State landed and the audio still moved (the remaining writes ran before the rethrow). */
    expect(readState().relabelJid).toBeTruthy();
    expect(hooks.pendingCalls).toBe(1);
    expect(journalFiles()).toEqual([]);
    expect(readFileSync(join(audioRoot, '01-chapter-1.mp3'), 'utf8')).toBe('audio-02-chapter-2');
  });
});
