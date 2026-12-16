/* #4324 step 14 (#5385), R6-9 -- the restructure's pending-entry reconcile reads the relabel plan,
   not the rewrite's report of what moved. Every journal `stage` source with a previous take moves
   its entry to the source's new chapter whether or not its parts have landed; the entries of `drop`
   and `clearStalePrevious` slugs are dropped.

   Pattern mirrors chapters-restructure.park.test.ts: tempdir workspace, deferred imports so
   paths.ts picks up WORKSPACE_DIR, supertest against the real routers, real files. Only
   `setTimeout` is faked, and only so a parked land's background retry can be advanced by hand. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express } from 'express';
import request from 'supertest';

const hooks = vi.hoisted(() => ({
  /** Throw this code from a rename out of a relabel temp name (the `land` group), while set. */
  holdLand: null as string | null,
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

const __dirname = dirname(fileURLToPath(import.meta.url));
const CACHE_DIR = join(resolve(__dirname, '..', '..'), 'handoff', 'cache');

const AUTHOR = 'Pending Plan Test';
const SERIES = 'Standalones';
const TITLE = 'Pending Plan Book';
const MANUSCRIPT_ID = 'm_pending_plan_test';

let workspaceRoot: string;
let bookDir: string;
let audioRoot: string;
let app: Express;
let bookId: string;
let cachePath: string;

const MANUSCRIPT_BODY = [1, 2, 3, 4, 5]
  .map((n) => `# Chapter ${n}\n\nBody sentence ${n} here.\nMore content ${n}.\n`)
  .join('\n');
const SLUGS = ['01-chapter-1', '02-chapter-2', '03-chapter-3', '04-chapter-4', '05-chapter-5'];
const FILE_ID = '000000000000001-aaaaaaaa';
/** A take id (16 base32 chars), distinct per slot. */
const takeId = (n: number, kind: 'a' | 'b') => `${kind.repeat(15)}${'abcdefg'[n]}`;

const statePath = () => join(bookDir, '.audiobook', 'state.json');
const editsPath = () => join(bookDir, '.audiobook', 'manuscript-edits.json');
const revisionsPath = () => join(bookDir, '.audiobook', 'revisions.json');

function seedState(unrendered: readonly number[] = []): void {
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
        ...(unrendered.includes(i + 1) ? {} : { audioRenderedAt: '2026-01-01T00:00:00.000Z' }),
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

const segments = (id: string) =>
  JSON.stringify({ bookId, chapterId: 0, chapterTitle: 'OLD', durationSec: 5, sampleRate: 24000, modelKey: 'kokoro-v1', segments: [], takeId: id });

function seedAudio(without: readonly string[] = []): void {
  mkdirSync(audioRoot, { recursive: true });
  SLUGS.forEach((slug, i) => {
    if (without.includes(slug)) return;
    writeFileSync(join(audioRoot, `${slug}.mp3`), `audio-${slug}`);
    writeFileSync(join(audioRoot, `${slug}.segments.json`), segments(takeId(i, 'b')));
    writeFileSync(join(audioRoot, `${slug}.previous.mp3`), `previous-${slug}`);
    writeFileSync(join(audioRoot, `${slug}.previous.segments.json`), segments(takeId(i, 'a')));
  });
}

function entry(chapterId: number, id: string) {
  return {
    id,
    chapterId,
    characterId: 'narrator',
    triggeredBy: 'Narrator voice change',
    playable: true,
    hasPreviousAudio: true,
    segments: [],
    origin: 'server',
  };
}
function seedRevisions(pending: unknown[]): void {
  writeFileSync(
    revisionsPath(),
    JSON.stringify({ schema: 1, fileId: FILE_ID, rev: 3, pending, dismissed: [], acceptedSelections: {}, timeline: {} }),
  );
}
const pendingOnDisk = () =>
  (JSON.parse(readFileSync(revisionsPath(), 'utf8')) as { pending: Array<{ id: string; chapterId: number }> }).pending.map(
    (p) => [p.id, p.chapterId] as const,
  );

beforeAll(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'audiobook-pending-plan-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  const { chaptersRestructureRouter } = await import('./chapters-restructure.js');
  const { bookStateRouter } = await import('./book-state.js');
  const { revisionOpsRouter } = await import('./revision-ops.js');
  const { chapterAudioRouter } = await import('./chapter-audio.js');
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
  app.use('/api/books', revisionOpsRouter);
  app.use('/api/books', chapterAudioRouter);
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (cachePath && existsSync(cachePath)) rmSync(cachePath, { force: true });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(async () => {
  hooks.holdLand = null;
  writeFileSync(join(bookDir, 'manuscript.md'), MANUSCRIPT_BODY);
  if (existsSync(audioRoot)) rmSync(audioRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(revisionsPath(), { force: true });
  rmSync(join(bookDir, '.audiobook', 'restructure-edits-journal.json'), { force: true });
  rmSync(join(bookDir, '.audiobook', 'manuscript-hints.json'), { force: true });
  if (existsSync(cachePath)) rmSync(cachePath, { force: true });
  const { removeManuscript } = await import('../store/manuscripts.js');
  removeManuscript(MANUSCRIPT_ID);
});

afterEach(() => {
  vi.useRealTimers();
});

const post = (path: string, body: unknown) => request(app).post(`/api/books/${bookId}/chapters/${path}`).send(body as object);
const accept = (id: string) => request(app).post(`/api/books/${bookId}/revisions/${id}/accept`).send({});
const reject = (id: string) => request(app).post(`/api/books/${bookId}/revisions/${id}/reject`).send({});
const journalFiles = () => readdirSync(audioRoot).filter((n) => n.startsWith('.take-journal.relabel.'));
const realSetTimeout = globalThis.setTimeout;
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !cond(); i++) await new Promise<void>((r) => realSetTimeout(r, 5));
}

describe('the pending-entry reconcile reads the relabel plan (R6-9, #4324 step 14)', () => {
  it('(a) a reorder parked on EBUSY moves both entries to their new chapters; after the retry lands, Accept succeeds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    seedState();
    seedAudio();
    seedRevisions([entry(1, 'r1'), entry(2, 'r2')]);
    hooks.holdLand = 'EBUSY';
    const res = await post('reorder', { order: [2, 1, 3, 4, 5] });
    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(journalFiles()).toHaveLength(1);
    /* Neither part has landed, yet both entries followed their chapter. */
    expect(pendingOnDisk()).toEqual([['r1', 2], ['r2', 1]]);

    hooks.holdLand = null;
    await vi.advanceTimersByTimeAsync(1000);
    await until(() => journalFiles().length === 0);
    expect(journalFiles()).toEqual([]);
    expect(readFileSync(join(audioRoot, '02-chapter-2.previous.mp3'), 'utf8')).toBe('previous-01-chapter-1');
    const ok = await accept('r1');
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(existsSync(join(audioRoot, '02-chapter-2.previous.mp3'))).toBe(false);
    expect(readFileSync(join(audioRoot, '02-chapter-2.mp3'), 'utf8')).toBe('audio-01-chapter-1');
  });

  it('(b) a merge that drops a chapter drops its pending entry; a renumbered chapter keeps its entry under the new id', async () => {
    seedState();
    seedAudio();
    seedRevisions([entry(3, 'r3'), entry(4, 'r4')]);
    const res = await post('merge', { chapterIds: [2, 3] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(pendingOnDisk()).toEqual([['r4', 3]]);
  });

  it('(c) a clearStalePrevious slug drops the entry of the old chapter at it', async () => {
    /* Chapters 1 and 2 are unrendered and swap; synthesized titles renumber, so each keeps its slug
       while the other chapter now occupies it: no rename op, not "touched", but the slug is in the
       plan's clearStalePrevious group. Their legacy entries no longer pair with the chapter there. */
    seedState([1, 2]);
    seedAudio([SLUGS[0], SLUGS[1]]);
    seedRevisions([entry(1, 'r1'), entry(2, 'r2'), entry(3, 'r3')]);
    const res = await post('reorder', { order: [2, 1, 3, 4, 5] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(pendingOnDisk()).toEqual([['r3', 3]]);
  });

  it('(d) while the journal is stuck, Reject on a moved entry answers 409 take_repair_pending', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    seedState();
    seedAudio();
    seedRevisions([entry(1, 'r1'), entry(2, 'r2')]);
    hooks.holdLand = 'EBUSY';
    const res = await post('reorder', { order: [2, 1, 3, 4, 5] });
    expect(res.status).toBe(500);
    expect(pendingOnDisk()).toEqual([['r1', 2], ['r2', 1]]);
    const rej = await reject('r1');
    expect(rej.status, JSON.stringify(rej.body)).toBe(409);
    expect(rej.body).toMatchObject({ error: 'take_repair_pending', code: 'take_repair_pending' });
    hooks.holdLand = null;
  });

  it('(e) while the journal is stuck, restore-unrecorded on a moved chapter answers 409 take_repair_pending', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    seedState();
    seedAudio();
    seedRevisions([]);
    hooks.holdLand = 'EBUSY';
    const res = await post('reorder', { order: [2, 1, 3, 4, 5] });
    expect(res.status).toBe(500);
    expect(journalFiles()).toHaveLength(1);
    /* Chapter 1 is the old chapter 2 under `01-chapter-1`, a slug the stuck relabel names. */
    const rest = await request(app).post(`/api/books/${bookId}/chapters/1/audio/previous/restore-unrecorded`).send({});
    expect(rest.status, JSON.stringify(rest.body)).toBe(409);
    expect(rest.body).toMatchObject({ error: 'take_repair_pending' });
    expect(journalFiles()).toHaveLength(1);
    hooks.holdLand = null;
  });
});
