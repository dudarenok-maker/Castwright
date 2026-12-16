/* #4324 step 12 (#5383) -- the restructure journals its audio relabel: the relabel journal is written
   inside the state-json closure before `manuscript-hints.json`, the same `state.json` write stamps
   `relabelJid`, a failed state write restores the hints and removes the journal, and the audio moves
   through `runRelabelForward` where the old slug rewrite used to run (spec
   2026-11-13-chapter-take-lifecycle-design.md, Restructure).

   Pattern mirrors chapters-restructure.test.ts: tempdir workspace, deferred imports so paths.ts picks
   up WORKSPACE_DIR, supertest against the real router, real files. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express } from 'express';
import request from 'supertest';
import type { RelabelJournal } from '../workspace/chapter-take.js';

const hooks = vi.hoisted(() => ({
  /** Every relabel journal the route wrote, in order (a copy: the file is rewritten and removed). */
  journals: [] as Array<{ jid: string; cursor: string; hintsPrior: unknown }>,
  /** Throw from the next `state.json` write that carries a `relabelJid`. */
  failStateWrite: false,
  /** Throw from the next relabel journal write at cursor `state-landed`: a crash right after state. */
  crashAtStateLanded: false,
}));

vi.mock('../workspace/chapter-take.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/chapter-take.js')>();
  return {
    ...real,
    writeRelabelJournal: async (...args: Parameters<typeof real.writeRelabelJournal>) => {
      const journal = args[1] as RelabelJournal;
      hooks.journals.push({ jid: journal.jid, cursor: journal.cursor, hintsPrior: journal.hintsPrior });
      if (hooks.crashAtStateLanded && journal.cursor === 'state-landed') {
        hooks.crashAtStateLanded = false;
        throw new Error('injected crash before the cursor rewrite');
      }
      return real.writeRelabelJournal(...args);
    },
  };
});

vi.mock('../workspace/state-migrate.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/state-migrate.js')>();
  return {
    ...real,
    writeStateJsonAtomic: async (...args: Parameters<typeof real.writeStateJsonAtomic>) => {
      if (hooks.failStateWrite && (args[1] as { relabelJid?: string }).relabelJid) {
        hooks.failStateWrite = false;
        throw new Error('injected state write failure');
      }
      return real.writeStateJsonAtomic(...args);
    },
  };
});

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = resolve(__dirname, '..', '..');
const CACHE_DIR = join(SERVER_ROOT, 'handoff', 'cache');

const AUTHOR = 'Relabel Test';
const SERIES = 'Standalones';
const TITLE = 'Relabel Test Book';
const MANUSCRIPT_ID = 'm_relabel_test';

let workspaceRoot: string;
let bookDir: string;
let audioRoot: string;
let app: Express;
let bookId: string;
let cachePath: string;

/* Five chapters with bare "Chapter N" titles: a merge renumbers the titles and the slugs. */
const MANUSCRIPT_BODY = [1, 2, 3, 4, 5]
  .map((n) => `# Chapter ${n}\n\nBody sentence ${n} here.\nMore content ${n}.\n`)
  .join('\n');

const SLUGS = ['01-chapter-1', '02-chapter-2', '03-chapter-3', '04-chapter-4', '05-chapter-5'];

const statePath = () => join(bookDir, '.audiobook', 'state.json');
const hintsPath = () => join(bookDir, '.audiobook', 'manuscript-hints.json');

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
    join(bookDir, '.audiobook', 'manuscript-edits.json'),
    JSON.stringify({
      sentences: SLUGS.map((_, i) => ({ id: 1, chapterId: i + 1, characterId: 'narr', text: `S${i + 1}.` })),
    }),
  );
}

/* A live take (audio + segments) and a previous take for every chapter. */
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
  workspaceRoot = await mkdtemp(join(tmpdir(), 'audiobook-relabel-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  const { chaptersRestructureRouter } = await import('./chapters-restructure.js');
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
  hooks.journals.length = 0;
  hooks.failStateWrite = false;
  hooks.crashAtStateLanded = false;
  writeFileSync(join(bookDir, 'manuscript.md'), MANUSCRIPT_BODY);
  seedState();
  if (existsSync(audioRoot)) rmSync(audioRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  seedAudio();
  if (existsSync(cachePath)) rmSync(cachePath, { force: true });
  rmSync(hintsPath(), { force: true });
  const { removeManuscript } = await import('../store/manuscripts.js');
  removeManuscript(MANUSCRIPT_ID);
});

const readState = () => JSON.parse(readFileSync(statePath(), 'utf8')) as { relabelJid?: string; chapters: Array<{ slug: string }> };
/** Every file under `audio/`: relative name -> text, sorted. */
function listing(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name), `${rel}${e.name}/`);
      else out[`${rel}${e.name}`] = readFileSync(join(dir, e.name), 'utf8');
    }
  };
  walk(audioRoot, '');
  return Object.fromEntries(Object.entries(out).sort());
}
/* The audio that did not move: every name, and the bytes of every non-JSON file. Step 0 stamps a take id into
   each segments file before the closure, so JSON bytes are not comparable across a request. */
const audioShape = () => Object.fromEntries(Object.entries(listing()).map(([k, v]) => [k, k.endsWith('.json') ? '' : v]));
const journalFiles = () => readdirSync(audioRoot).filter((n) => n.startsWith('.take-journal.relabel.'));
const post = (path: string, body: unknown) => request(app).post(`/api/books/${bookId}/chapters/${path}`).send(body as object);

/* What the old slug rewrite produced on origin/main for these two requests: the same listing, file
   for file (recorded by running both against the unchanged route). Segments files carry the new
   chapter id and title, and a chapter's previous take moves with it. */
const segmentsMeta = (text: string) => {
  const seg = JSON.parse(text) as { chapterId: number; chapterTitle: string };
  return [seg.chapterId, seg.chapterTitle] as const;
};

describe('the restructure journals its audio relabel (#4324)', () => {
  it('(a) a "Chapter N" merge and a reorder end with the audio listing the old slug rewrite produced', async () => {
    const merged = await post('merge', { chapterIds: [2, 3] });
    expect(merged.status, JSON.stringify(merged.body)).toBe(200);
    expect(merged.body.audioSummary).toEqual({ lost: [], unreadable: [] });
    const after = listing();
    /* The merge deleted chapters 2 and 3's takes; 4 and 5 shifted to slugs 03 and 04. */
    expect(Object.keys(after)).toEqual([
      '01-chapter-1.mp3',
      '01-chapter-1.previous.mp3',
      '01-chapter-1.segments.json',
      '03-chapter-3.mp3',
      '03-chapter-3.previous.mp3',
      '03-chapter-3.segments.json',
      '04-chapter-4.mp3',
      '04-chapter-4.previous.mp3',
      '04-chapter-4.segments.json',
    ]);
    expect(after['03-chapter-3.mp3']).toBe('audio-04-chapter-4');
    expect(after['03-chapter-3.previous.mp3']).toBe('previous-04-chapter-4');
    expect(after['04-chapter-4.mp3']).toBe('audio-05-chapter-5');
    expect(segmentsMeta(after['03-chapter-3.segments.json']!)).toEqual([3, 'Chapter 3']);
    expect(segmentsMeta(after['04-chapter-4.segments.json']!)).toEqual([4, 'Chapter 4']);
    expect(journalFiles()).toEqual([]);

    /* A reorder of the 4-chapter book: chapters 1 and 2 swap. */
    const reordered = await post('reorder', { order: [2, 1, 3, 4] });
    expect(reordered.status, JSON.stringify(reordered.body)).toBe(200);
    const swapped = listing();
    /* The merged chapter (new id 2) has no audio, so it takes slug 01 and the old first chapter slug 02. */
    expect(swapped['01-chapter-1.mp3']).toBeUndefined();
    expect(swapped['02-chapter-2.mp3']).toBe('audio-01-chapter-1');
    expect(swapped['02-chapter-2.previous.mp3']).toBe('previous-01-chapter-1');
    expect(swapped['03-chapter-3.mp3']).toBe('audio-04-chapter-4');
    expect(swapped['04-chapter-4.mp3']).toBe('audio-05-chapter-5');
    expect(Object.keys(swapped)).toHaveLength(9);
    expect(journalFiles()).toEqual([]);
  });

  it('(b) state.json carries relabelJid equal to the journal jid, and no journal is left after success', async () => {
    const res = await post('reorder', { order: [2, 1, 3, 4, 5] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const planned = hooks.journals.find((j) => j.cursor === 'planned');
    expect(planned).toBeDefined();
    expect(readState().relabelJid).toBe(planned!.jid);
    expect(hooks.journals.every((j) => j.jid === planned!.jid)).toBe(true);
    expect(hooks.journals.map((j) => j.cursor)[1]).toBe('state-landed');
    expect(journalFiles()).toEqual([]);
  });

  it('(c) a failed state.json write restores the hints byte for byte, removes the journal, moves no audio and answers as today', async () => {
    /* No hints file before (the restructure would write one): a failed restructure leaves none. */
    const audioBefore = audioShape();
    const stateBefore = readFileSync(statePath(), 'utf8');
    hooks.failStateWrite = true;
    const absent = await post('reorder', { order: [2, 1, 3, 4, 5] });
    expect(absent.status).toBe(500);
    expect(absent.body.error).toContain('injected state write failure');
    expect(existsSync(hintsPath())).toBe(false);
    expect(journalFiles()).toEqual([]);
    expect(audioShape()).toEqual(audioBefore);
    expect(readState().chapters.map((c) => c.slug)).toEqual(SLUGS);
    expect(JSON.parse(stateBefore).chapters).toHaveLength(5);
    expect(hooks.journals.find((j) => j.cursor === 'planned')?.hintsPrior).toEqual({ existed: false, content: null });

    /* Hints present before: the first restructure wrote them, the failed one puts them back. */
    hooks.journals.length = 0;
    const first = await post('reorder', { order: [2, 1, 3, 4, 5] });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const hintsBefore = readFileSync(hintsPath(), 'utf8');
    const audioAfterFirst = audioShape();
    hooks.journals.length = 0;
    hooks.failStateWrite = true;
    const present = await post('reorder', { order: [2, 1, 3, 4, 5] });
    expect(present.status).toBe(500);
    expect(present.body.error).toContain('injected state write failure');
    expect(readFileSync(hintsPath(), 'utf8')).toBe(hintsBefore);
    expect(journalFiles()).toEqual([]);
    expect(audioShape()).toEqual(audioAfterFirst);
    expect(hooks.journals.find((j) => j.cursor === 'planned')?.hintsPrior).toMatchObject({ existed: true, content: hintsBefore });
  });

  it('(d) a crash right after the state write (before the cursor rewrite): reconcileBook finishes the move', async () => {
    hooks.crashAtStateLanded = true;
    const res = await post('reorder', { order: [2, 1, 3, 4, 5] });
    /* #5384: a failure that is not a move step is parked and rethrown into the curated 500 once the
       remaining writes have run (the chapters themselves did change). */
    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(res.body.error).toContain('injected crash before the cursor rewrite');
    /* State landed and carries the jid; the audio did not move; the journal is still at `planned`. */
    const jid = readState().relabelJid;
    expect(jid).toBe(hooks.journals[0]!.jid);
    expect(existsSync(join(audioRoot, '01-chapter-1.mp3'))).toBe(true);
    expect(existsSync(join(audioRoot, '02-chapter-2.mp3'))).toBe(true);
    expect(journalFiles()).toHaveLength(1);

    const { withBookOp, BOOK_GONE } = await import('../workspace/book-op-lock.js');
    const take = await import('../workspace/chapter-take.js');
    const out = await withBookOp(bookId, async (h) =>
      take.reconcileBook(h, await take.listTakeJournals(h), { touches: 'book-wide' }),
    );
    expect(out).not.toBe(BOOK_GONE);
    expect(journalFiles()).toEqual([]);
    const after = listing();
    expect(after['01-chapter-1.mp3']).toBe('audio-02-chapter-2');
    expect(after['02-chapter-2.mp3']).toBe('audio-01-chapter-1');
    expect(after['02-chapter-2.previous.mp3']).toBe('previous-01-chapter-1');
  });

  it('(d2) a second restructure on disjoint slugs rolls a stuck relabel journal forward first, never stranding it', async () => {
    hooks.crashAtStateLanded = true;
    const first = await post('reorder', { order: [2, 1, 3, 4, 5] });
    expect(first.status).toBe(500);
    const jid1 = readState().relabelJid;
    expect(journalFiles()).toHaveLength(1);
    expect(existsSync(join(audioRoot, '01-chapter-1.mp3'))).toBe(true);

    /* Slugs 04 and 05 are disjoint from the stuck journal's 01 and 02. */
    const second = await post('reorder', { order: [1, 2, 3, 5, 4] });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(readState().relabelJid).not.toBe(jid1);
    expect(journalFiles()).toEqual([]);
    const after = listing();
    expect(after['01-chapter-1.mp3']).toBe('audio-02-chapter-2');
    expect(after['02-chapter-2.mp3']).toBe('audio-01-chapter-1');
    expect(after['04-chapter-4.mp3']).toBe('audio-05-chapter-5');
    expect(after['05-chapter-5.mp3']).toBe('audio-04-chapter-4');
  });

  it('(e) no journal is written when the operation moves no audio', async () => {
    /* Excluding a chapter changes no slug: nothing to stage, drop or clear. */
    const res = await post('exclude', { chapterIds: [3], excluded: true });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(hooks.journals).toEqual([]);
    expect(journalFiles()).toEqual([]);
    expect(readState().relabelJid).toBeUndefined();
    expect(res.body.audioSummary).toEqual({ lost: [], unreadable: [] });
  });
});
