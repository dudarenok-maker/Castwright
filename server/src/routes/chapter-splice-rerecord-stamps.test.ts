/* #6724 — a re-recorded segment takes the render stamps of the NEW take
   (`textHash`, `instructHash`, `decodeCapHit`, `quarantined`); a stamp the new
   render does not set is removed. A gain remix, and every segment not
   re-recorded, keeps its own.

   The real path: real route, real `synthesiseChapter`, real analysis cache
   overlaid from manuscript-edits.json, real segments writer and take protocol,
   real ffmpeg. Only the TTS provider is a fake. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import express, { type Express } from 'express';
import request from 'supertest';
import type * as Tts from '../tts/index.js';

const AUTHOR = 'Stamp Author';
const SERIES = 'Standalones';
const TITLE = 'Stamp Story';
const SLUG = 'chapter-one';
const SR = 24_000;
const MANUSCRIPT_ID = 'm_splice_stamps';

/* Vitest's 15 s default is too tight for several real-ffmpeg encodes on a loaded box. */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const spoken = vi.hoisted(() => [] as string[]);

function tone(durationSec: number): Buffer {
  const n = Math.round(durationSec * SR);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i += 1) {
    buf.writeInt16LE(Math.round(12000 * Math.sin((2 * Math.PI * 180 * i) / SR)), i * 2);
  }
  return buf;
}

vi.mock('../tts/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Tts>()),
  selectTtsProvider: () => ({
    synthesize: async ({ text }: { text: string }) => {
      spoken.push(text);
      return { pcm: tone(1.0), sampleRate: SR, mimeType: 'audio/pcm' };
    },
  }),
}));

const OLD = ['Amy says the old line.', 'Castor says the old line.', 'Castor adds an old one.'];
const NEW = ['Amy says a new line.', 'Castor says a new line.', 'Castor adds a new one.'];

type Segment = Record<string, unknown> & { sentenceIds: number[]; textHash?: string };
interface Stale {
  textHashForStale: (s: string) => string;
  isChapterTextEditedSinceRender: (
    hashes: Record<number, string>,
    sentences: Array<{ id: number; text: string }>,
  ) => boolean;
}

let workspaceRoot: string;
let bookDir: string;
let app: Express;
let bookId: string;
let stale: Stale;
let originalAudio: Buffer;
let originalSegments: string;
const cast = {
  characters: [
    { id: 'amy', name: 'Amy', gender: 'female', attributes: [] },
    { id: 'castor', name: 'Castor', gender: 'female', attributes: [] },
  ],
};

const sentences = (texts: string[]) =>
  texts.map((text, i) => ({ id: i + 1, chapterId: 1, characterId: i ? 'castor' : 'amy', text }));
const segPath = () => join(bookDir, 'audio', `${SLUG}.segments.json`);
const readSegments = () =>
  (JSON.parse(readFileSync(segPath(), 'utf8')) as { segments: Segment[] }).segments;
const hashes = (segments: Segment[]) =>
  Object.fromEntries(
    segments.flatMap((s) => (s.textHash ? s.sentenceIds.map((id) => [id, s.textHash!]) : [])),
  );
type Sentence = ReturnType<typeof sentences>[number] & { excludeFromSynthesis?: boolean };
const editSentences = (list: Sentence[]) =>
  writeFileSync(
    join(bookDir, '.audiobook', 'manuscript-edits.json'),
    JSON.stringify({ sentences: list }),
  );
const edit = (texts: string[]) => editSentences(sentences(texts));
const splice = (body: object) =>
  request(app)
    .post(`/api/books/${encodeURIComponent(bookId)}/chapters/1/splice`)
    .send({ characterId: 'castor', ...body });
const rerecord = async (segmentIndices?: number[]) => {
  const res = await splice({ mode: 'rerecord', modelKey: 'kokoro-v1', segmentIndices });
  expect(res.text).toContain('splice_complete');
};
const captions = async (segments: Segment[], texts: string[] | Sentence[]) => {
  const { buildSentenceCues } = await import('../export/caption-cues.js');
  return buildSentenceCues(
    segments as never,
    Object.fromEntries(
      texts.map((t, i) => (typeof t === 'string' ? [i + 1, t] : [t.id, t.text])),
    ),
    {},
    'Chapter 1',
  ).map((c) => c.text);
};

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-splice-stamps-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  const { chapterSpliceRouter } = await import('./chapter-splice.js');
  const { revisionOpsRouter } = await import('./revision-ops.js');
  const { makeBookId } = await import('../workspace/paths.js');
  const { saveAnalysisCache, loadAnalysisCache } = await import('../store/analysis-cache.js');
  const { synthesiseChapter } = await import('../tts/synthesise-chapter.js');
  const { selectTtsProvider } = await import('../tts/index.js');
  const mp3 = await import('../tts/mp3.js');
  /* The frontend's own staleness check. A computed specifier, so the server's
     tsc (rootDir src/) does not follow it. */
  stale = (await import(
    pathToFileURL(fileURLToPath(new URL('../../../src/lib/stale-chapters.ts', import.meta.url))).href
  )) as Stale;

  bookId = makeBookId(AUTHOR, SERIES, TITLE);
  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  mkdirSync(join(bookDir, 'audio'), { recursive: true });
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: MANUSCRIPT_ID,
      title: TITLE,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      language: 'en',
      chapters: [{ id: 1, title: 'Chapter 1', slug: SLUG, duration: '0:03' }],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(bookDir, '.audiobook', 'cast.json'), JSON.stringify(cast));
  await saveAnalysisCache(MANUSCRIPT_ID, {
    ...(await loadAnalysisCache(MANUSCRIPT_ID)),
    chapters: { 1: sentences(OLD) as never },
  });

  /* The original render. */
  const rendered = await synthesiseChapter({
    sentences: sentences(OLD) as never,
    cast: cast.characters as never,
    provider: selectTtsProvider('kokoro-v1'),
    modelKey: 'kokoro-v1',
    engine: 'kokoro',
    chapterTitleNarration: undefined,
  });
  originalAudio = await mp3.encodePcmToAudio(rendered.pcm, SR, { format: 'mp3', quality: 2 });
  originalSegments = JSON.stringify({
    bookId,
    chapterId: 1,
    chapterTitle: 'Chapter 1',
    durationSec: rendered.durationSec,
    sampleRate: SR,
    modelKey: 'kokoro-v1',
    synthesizedAt: new Date().toISOString(),
    /* Stamps only a 1.7B / capped / quarantined take carries, on both of Castor's lines. */
    segments: rendered.segments.map((s) =>
      s.characterId === 'castor'
        ? { ...s, instructHash: 'oldinstruct', decodeCapHit: true, quarantined: true }
        : s,
    ),
  });

  app = express();
  app.use(express.json());
  app.use('/api/books', chapterSpliceRouter);
  app.use('/api/books', revisionOpsRouter);
});

beforeEach(async () => {
  const audio = join(bookDir, 'audio');
  rmSync(audio, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(join(bookDir, '.audiobook', 'revisions.json'), {
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
  mkdirSync(audio, { recursive: true });
  writeFileSync(join(audio, `${SLUG}.mp3`), originalAudio);
  writeFileSync(segPath(), originalSegments);
  edit(OLD);
  spoken.length = 0;
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('splice re-record render stamps (#6724)', () => {
  it('speaks the current text and stamps it: not stale, captions export the new text', async () => {
    const edited = [OLD[0], NEW[1], OLD[2]];
    edit(edited);
    expect(stale.isChapterTextEditedSinceRender(hashes(readSegments()), sentences(edited))).toBe(
      true,
    );

    await rerecord();

    expect(spoken).toEqual([NEW[1], OLD[2]]);
    const after = readSegments();
    expect(after[1].textHash).toBe(stale.textHashForStale(NEW[1]));
    expect(stale.isChapterTextEditedSinceRender(hashes(after), sentences(edited))).toBe(false);
    /* The open app re-reads the speaker map from these after a splice. */
    expect(after.map((s) => s.characterId)).toEqual(['amy', 'castor', 'castor']);
    expect(await captions(after, edited)).toEqual(edited);
    for (const s of after.slice(1)) {
      expect(s.instructHash).toBeUndefined();
      expect(s.decodeCapHit).toBeUndefined();
      expect(s.quarantined).toBeUndefined();
    }
  });

  it('leaves a line that was edited but not re-recorded marked as edited', async () => {
    edit(NEW);

    await rerecord([1]);

    const after = readSegments();
    const before = (JSON.parse(originalSegments) as { segments: Segment[] }).segments;
    expect(after[0].textHash).toBe(before[0].textHash);
    expect(after[1].textHash).toBe(stale.textHashForStale(NEW[1]));
    expect(after[2]).toMatchObject({
      textHash: before[2].textHash,
      instructHash: 'oldinstruct',
      decodeCapHit: true,
      quarantined: true,
    });
    expect(stale.isChapterTextEditedSinceRender(hashes(after), sentences(NEW))).toBe(true);
    await expect(captions(after, NEW)).rejects.toThrow(/no longer matches/);
  });

  it('a split line stays marked and captions stay refused: the new half has no audio', async () => {
    /* As splitSentence leaves it: the first piece keeps id 2, the rest is a new id. */
    const [amy, castor, last] = sentences(OLD);
    const split = [
      amy,
      { ...castor, text: 'Castor says ' },
      { ...castor, id: 4, text: 'the old line.' },
      last,
    ];
    editSentences(split);

    await rerecord();

    const after = readSegments();
    expect(after[1].textHash).toBe('missing-audio');
    /* Every other stamp is still the new take's. */
    expect(after[1].quarantined).toBeUndefined();
    expect(stale.isChapterTextEditedSinceRender(hashes(after), split)).toBe(true);
    await expect(captions(after, split)).rejects.toThrow(/no longer matches/);
  });

  /* No old hash that differs: a render from before text hashes, or a re-record
     of an unedited line while an excluded one has been put back. */
  it.each([
    ['the split chapter was rendered before text hashes', true],
    ['a line was put back into the book after the render', false],
  ])('stays marked and refuses captions when %s', async (_name, unhashed) => {
    const [amy, castor, last] = sentences(OLD);
    if (unhashed) {
      const file = JSON.parse(originalSegments) as { segments: Segment[] };
      writeFileSync(
        segPath(),
        JSON.stringify({ ...file, segments: file.segments.map((s) => ({ ...s, textHash: undefined })) }),
      );
    }
    const list = [amy, castor, last, { ...castor, id: 4, text: 'the old line.' }];
    editSentences(list);

    await rerecord();

    const after = readSegments();
    expect(stale.isChapterTextEditedSinceRender(hashes(after), list)).toBe(true);
    await expect(captions(after, list)).rejects.toThrow(/no longer matches/);
  });

  it('a sentence the renderer does not speak, with no segment, does not keep the mark', async () => {
    const [amy, castor, last] = sentences(OLD);
    const list = [
      amy,
      { ...castor, text: NEW[1] },
      last,
      { ...castor, id: 4, text: '   ' },
      { ...castor, id: 5, text: 'Page 12', excludeFromSynthesis: true },
    ];
    editSentences(list);

    await rerecord();

    expect(readSegments()[1].textHash).toBe(stale.textHashForStale(NEW[1]));
  });

  it('keeps every stamp on a volume change', async () => {
    edit(NEW);
    const res = await splice({ mode: 'remix', gainDb: 3 });
    expect(res.text).toContain('splice_complete');

    const before = (JSON.parse(originalSegments) as { segments: Segment[] }).segments;
    readSegments().forEach((s, i) => {
      const { textHash, instructHash, decodeCapHit, quarantined } = before[i];
      expect([s.textHash, s.instructHash, s.decodeCapHit, s.quarantined]).toEqual([
        textHash,
        instructHash,
        decodeCapHit,
        quarantined,
      ]);
    });
  });

  it('Reject brings the old stamps back with the old audio', async () => {
    edit([OLD[0], NEW[1], OLD[2]]);
    await rerecord();
    const { pending } = JSON.parse(
      readFileSync(join(bookDir, '.audiobook', 'revisions.json'), 'utf8'),
    ) as { pending: Array<{ id: string }> };

    const res = await request(app).post(
      `/api/books/${encodeURIComponent(bookId)}/revisions/${encodeURIComponent(pending[0].id)}/reject`,
    );

    expect(res.status).toBe(200);
    expect(readFileSync(join(bookDir, 'audio', `${SLUG}.mp3`)).equals(originalAudio)).toBe(true);
    const before = (JSON.parse(originalSegments) as { segments: Segment[] }).segments;
    expect(readSegments()).toEqual(before);
  });
});
