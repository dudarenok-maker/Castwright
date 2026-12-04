/* #4320 -- what splice and QA repair owe their base read. They register their slot
   BEFORE they read the base take (H7, spec 1100-1103), so a render reaching the chapter during the read or
   the scan displaces them and is not killed by their later
   `abortInFlightChapterJob`. Real routers and files; the base read is wrapped so
   a render "reaches the chapter" while it runs. They also carry snapshots forward
   from that read, never from whatever is live later. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

const render = vi.hoisted(() => ({
  reaches: null as null | (() => void),
  /* Runs just before the commit's span. */
  beforeCommit: null as null | (() => void),
}));
vi.mock('./take-commit.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./take-commit.js')>();
  return {
    ...real,
    openBaseReadSpan: async (...args: Parameters<typeof real.openBaseReadSpan>) => {
      const read = await real.openBaseReadSpan(...args);
      render.reaches?.();
      return read;
    },
    commitRenderedTake: async (...args: Parameters<typeof real.commitRenderedTake>) => {
      render.beforeCommit?.();
      return real.commitRenderedTake(...args);
    },
  };
});
vi.mock('./generation.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./generation.js')>();
  return { ...real, abortInFlightChapterJob: vi.fn(), triggerScoring: vi.fn(async () => {}) };
});

/* A repair re-records from the analysed sentences; no engine is ever reached. */
vi.mock('../store/analysis-cache.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store/analysis-cache.js')>()),
  loadAnalysisCache: vi.fn(async () => ({
    chapters: {
      1: [1, 2].map((id) => ({ id, chapterId: 1, characterId: 'castor', text: 'Yes.' })),
    },
  })),
}));
vi.mock('../tts/synthesise-chapter.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tts/synthesise-chapter.js')>()),
  synthesiseChapter: vi.fn(async () => {
    throw new Error('no engine in this test');
  }),
}));

const SR = 24000;
const SLUG = 'chapter-1';

function tone(seconds: number, amp: number): Buffer {
  const n = Math.round(SR * seconds);
  const out = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i += 1) {
    out.writeInt16LE(Math.round(amp * Math.sin((2 * Math.PI * 220 * i) / SR)), i * 2);
  }
  return out;
}

let root: string;
let priorSegAsr: string | undefined;
let app: Express;
let bookId: string;
let audioPath: string;
let generation: typeof import('./generation.js');
let coordination: typeof import('./chapter-job-coordination.js');

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'splice-register-first-'));
  process.env.WORKSPACE_DIR = root;
  /* Pinned off: a box whose server/.env carries SEG_ASR_ENABLED=1 has it loaded on import (loadEnvFile
     never overrides a set variable), and the repair's ASR gate then calls the sidecar and re-records,
     which this engine-less test cannot serve. Restored in afterAll. */
  priorSegAsr = process.env.SEG_ASR_ENABLED;
  process.env.SEG_ASR_ENABLED = '0';
  const [{ chapterSpliceRouter }, { chapterQaRepairRouter }, paths, mp3] = await Promise.all([
    import('./chapter-splice.js'),
    import('./chapter-qa-repair.js'),
    import('../workspace/paths.js'),
    import('../tts/mp3.js'),
  ]);
  generation = await import('./generation.js');
  coordination = await import('./chapter-job-coordination.js');
  bookId = paths.makeBookId('Slot Author', 'Standalones', 'Slot Book');
  const bookDir = join(root, 'books', 'Slot Author', 'Standalones', 'Slot Book');
  mkdirSync(join(bookDir, 'audio'), { recursive: true });
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: 'm_slot',
      title: 'Slot Book',
      author: 'Slot Author',
      series: 'Standalones',
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      language: 'en',
      chapters: [{ id: 1, title: 'Chapter 1', slug: SLUG, duration: '0:02' }],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(
    join(bookDir, '.audiobook', 'cast.json'),
    JSON.stringify({
      characters: [{ id: 'castor', name: 'Castor', gender: 'female', attributes: [] }],
    }),
  );
  /* The second line is silent, so a repair scan has something to flag. */
  const pcm = Buffer.concat([tone(1.0, 12000), Buffer.alloc(SR * 2)]);
  audioPath = join(bookDir, 'audio', `${SLUG}.mp3`);
  writeFileSync(audioPath, await mp3.encodePcmToAudio(pcm, SR, { format: 'mp3', quality: 2 }));
  writeFileSync(
    join(bookDir, 'audio', `${SLUG}.segments.json`),
    JSON.stringify({
      bookId,
      chapterId: 1,
      chapterTitle: 'Chapter 1',
      durationSec: 2.0,
      sampleRate: SR,
      modelKey: 'kokoro-v1',
      synthesizedAt: new Date().toISOString(),
      segments: [
        { groupIndex: 0, characterId: 'castor', sentenceIds: [1], startSec: 0, endSec: 1 },
        { groupIndex: 1, characterId: 'castor', sentenceIds: [2], startSec: 1, endSec: 2 },
      ],
    }),
  );
  app = express();
  app.use(express.json());
  app.use('/api/books', chapterSpliceRouter);
  app.use('/api/books', chapterQaRepairRouter);
}, 60_000);

beforeEach(() => {
  render.reaches = () => coordination.abortInFlightSplice(bookId, 1);
  render.beforeCommit = null;
  vi.mocked(generation.abortInFlightChapterJob).mockClear();
});
afterAll(() => {
  if (priorSegAsr === undefined) delete process.env.SEG_ASR_ENABLED;
  else process.env.SEG_ASR_ENABLED = priorSegAsr;
  rmSync(root, { recursive: true, force: true });
});

const events = (body: string) =>
  body
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6)) as { type: string; errorReason?: string });

describe('a render reaching the chapter during the base read (#4320 H7)', () => {
  it.each([
    ['splice', { mode: 'remix', characterId: 'castor', gainDb: 3 }, 'Splice was displaced'],
    ['audio-qa-repair', { dryRun: false, modelKey: 'kokoro-v1' }, 'Repair was displaced'],
  ])('displaces the %s, which leaves the render running', async (route, body, sentence) => {
    const before = readFileSync(audioPath);
    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(bookId)}/chapters/1/${route}`)
      .send(body);
    const failed = events(res.text).find((e) => e.type === 'chapter_failed');
    expect(failed?.errorReason, res.text).toContain(sentence);
    expect(generation.abortInFlightChapterJob).not.toHaveBeenCalled();
    expect(readFileSync(audioPath).equals(before)).toBe(true);
    expect(coordination._hasInFlightSplice(bookId, 1)).toBe(false);
  });

  it('releases the slot when the splice is refused after the base read', async () => {
    render.reaches = null;
    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(bookId)}/chapters/1/splice`)
      .send({ mode: 'remix', characterId: 'nobody', gainDb: 3 });
    expect(events(res.text).some((e) => e.type === 'chapter_failed')).toBe(true);
    expect(generation.abortInFlightChapterJob).not.toHaveBeenCalled();
    expect(coordination._hasInFlightSplice(bookId, 1)).toBe(false);
  });
});

describe('a partial write carries forward from its base read (#4320, spec 1083-1086)', () => {
  it.each([
    ['splice', { mode: 'remix', characterId: 'castor', gainDb: 3 }],
    ['audio-qa-repair', { dryRun: false, modelKey: 'kokoro-v1' }],
  ])('%s never stages the snapshots of a take that was live only between read and commit', async (route, body) => {
    const segPath = audioPath.replace(/.mp3$/, '.segments.json');
    const withRenderedAt = (file: Record<string, unknown>, renderedAt: string) =>
      JSON.stringify({
        ...file,
        characterSnapshots: {
          castor: { voiceEngine: 'kokoro', resolvedVoiceName: 'v', modelKey: 'kokoro-v1', renderedAt },
        },
      });
    const original = readFileSync(segPath, 'utf8');
    writeFileSync(segPath, withRenderedAt(JSON.parse(original), '2020-01-01T00:00:00.000Z'));
    let base = '';
    /* Another take is live while the job works; a Reject restores the base before the commit. */
    render.reaches = () => {
      base = readFileSync(segPath, 'utf8');
      writeFileSync(segPath, withRenderedAt(JSON.parse(base), '2030-01-01T00:00:00.000Z'));
    };
    render.beforeCommit = () => writeFileSync(segPath, base);
    /* Loaded late: a static import would read paths.ts before WORKSPACE_DIR is set. */
    const { synthesiseChapter } = await import('../tts/synthesise-chapter.js');
    vi.mocked(synthesiseChapter).mockImplementationOnce(
      async () => ({ pcm: tone(1.0, 12000), sampleRate: SR, embeddings: [], segments: [] }) as never,
    );

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(bookId)}/chapters/1/${route}`)
      .send(body);

    expect(res.text).toMatch(/splice_complete|qa_repair_complete/);
    expect(res.text).not.toContain('chapter_failed');
    const committed = JSON.parse(readFileSync(segPath, 'utf8'));
    expect(committed.takeId).not.toBe(JSON.parse(base).takeId);
    expect(committed.characterSnapshots.castor.renderedAt).toBe('2020-01-01T00:00:00.000Z');
    writeFileSync(segPath, original);
  });
});
