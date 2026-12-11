/* #5593 -- a splice cuts the decoded take at the byte offsets in segments.json.
   A decode that comes back short collapses every kept segment to nothing, so the
   route must refuse it instead of committing the replacement run as the whole
   chapter. Real router and files; only the decode is stubbed. */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

const decode = vi.hoisted(() => ({ seconds: 0 }));
vi.mock('../tts/mp3.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tts/mp3.js')>()),
  decodeAudioToPcm: vi.fn(async (_input: Buffer, sampleRate: number) =>
    Buffer.alloc(Math.round(sampleRate * decode.seconds) * 2),
  ),
}));
vi.mock('./generation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./generation.js')>()),
  abortInFlightChapterJob: vi.fn(),
  triggerScoring: vi.fn(async () => {}),
}));

const SR = 24000;
const SLUG = 'chapter-1';

let root: string;
let app: Express;
let bookId: string;
let audioFolder: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'splice-decode-length-'));
  process.env.WORKSPACE_DIR = root;
  /* One at a time: imported concurrently, the router can race the async mock
     factory above and bind the real decode. */
  const { chapterSpliceRouter } = await import('./chapter-splice.js');
  const paths = await import('../workspace/paths.js');
  const mp3 = await import('../tts/mp3.js');
  bookId = paths.makeBookId('Short Author', 'Standalones', 'Short Book');
  const bookDir = join(root, 'books', 'Short Author', 'Standalones', 'Short Book');
  audioFolder = join(bookDir, 'audio');
  mkdirSync(audioFolder, { recursive: true });
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: 'm_short',
      title: 'Short Book',
      author: 'Short Author',
      series: 'Standalones',
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      language: 'en',
      chapters: [{ id: 1, title: 'Chapter 1', slug: SLUG, duration: '0:04' }],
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
  writeFileSync(
    join(audioFolder, `${SLUG}.mp3`),
    await mp3.encodePcmToAudio(Buffer.alloc(SR * 8), SR, { format: 'mp3', quality: 2 }),
  );
  writeFileSync(
    join(audioFolder, `${SLUG}.segments.json`),
    JSON.stringify({
      bookId,
      chapterId: 1,
      chapterTitle: 'Chapter 1',
      durationSec: 4.0,
      sampleRate: SR,
      modelKey: 'kokoro-v1',
      synthesizedAt: new Date().toISOString(),
      segments: [
        { groupIndex: 0, characterId: 'castor', sentenceIds: [1], startSec: 0, endSec: 2 },
        { groupIndex: 1, characterId: 'castor', sentenceIds: [2], startSec: 2, endSec: 4 },
      ],
    }),
  );
  app = express();
  app.use(express.json());
  app.use('/api/books', chapterSpliceRouter);
}, 60_000);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const splice = () =>
  request(app)
    .post(`/api/books/${encodeURIComponent(bookId)}/chapters/1/splice`)
    .send({ mode: 'remix', characterId: 'castor', gainDb: 3 });

describe('a splice whose decoded take is shorter than segments.json (#5593)', () => {
  it('fails loudly and commits nothing', async () => {
    decode.seconds = 0.1;
    const audioBefore = readFileSync(join(audioFolder, `${SLUG}.mp3`));
    const segmentsBefore = readFileSync(join(audioFolder, `${SLUG}.segments.json`), 'utf8');

    const res = await splice();

    expect(res.text).toContain('chapter_failed');
    expect(res.text).toContain('decoded to 0.1 s');
    expect(res.text).not.toContain('splice_complete');
    expect(readFileSync(join(audioFolder, `${SLUG}.mp3`)).equals(audioBefore)).toBe(true);
    const segmentsAfter = JSON.parse(readFileSync(join(audioFolder, `${SLUG}.segments.json`), 'utf8'));
    expect(segmentsAfter.segments).toEqual(JSON.parse(segmentsBefore).segments);
    expect(readdirSync(audioFolder).filter((f) => f.includes('.previous.'))).toEqual([]);
  });

  it('still splices a take within half a second of the last segment', async () => {
    decode.seconds = 3.6;
    const res = await splice();
    expect(res.text).toContain('splice_complete');
  }, 60_000);
});
