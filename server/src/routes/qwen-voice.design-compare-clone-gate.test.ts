/* #4104 -- the drawer's Design & compare flow on a "Don't reuse" (declined) row:
   REST design-voice with `preview: true` -> promote-voice -> the drawer's Save, which is
   `PUT /api/voices/:voiceId/override` (series scope). The REST design route passes no
   `refuseIfSeriesCloned` (the stream route does): a preview writes no override, promote
   writes only files, so the series clone gate for this flow is the override route's
   (#4069), scoped to the rows on the row's new uuid. These pins drive the whole chain and
   assert no cloned row loses its clone or is retargeted off it. */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import { withCapacityRetry } from '../gpu/capacity-retry.js';

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return {
    ...actual,
    fetch: (...args: unknown[]) =>
      (globalThis.fetch as unknown as (...a: unknown[]) => unknown)(...args),
  };
});
vi.mock('../analyzer/voice-style.js', () => ({
  generateVoiceStylePersona: vi.fn().mockResolvedValue('a bright voice'),
  personaSharesGpu: vi.fn().mockReturnValue(false),
  resolvePersonaSelection: () => ({ engine: 'gemini', model: 'test-model' }),
}));
vi.mock('../tts/persona-gpu-plan.js', () => ({
  preparePersonaBatch: vi.fn().mockResolvedValue({ onCpu: false, keepAlive: 0 }),
  resolvePersonaGpuPlan: vi.fn().mockReturnValue({ onCpu: false, evict: false, keepAlive: 0 }),
}));
vi.mock('../gpu/gpu-load.js', () => ({
  withGpuLoad: (fn: () => Promise<unknown>) => fn(),
  GpuBusyError: class GpuBusyError extends Error {
    code = 'GPU_BUSY';
  },
}));
vi.mock('../gpu/sidecar-vram-sample.js', () => ({ maybeSampleSidecarEngine: async () => {} }));
vi.mock('../gpu/capacity-retry.js', () => ({ withCapacityRetry: vi.fn() }));

/* #6677 -- the first copy of a source ending so does not see the file. */
const hidden = vi.hoisted(() => ({ copy: '' }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const copyFile = async (src: unknown, dest: unknown, mode?: number) => {
    if (hidden.copy && String(src).endsWith(hidden.copy)) {
      hidden.copy = '';
      throw Object.assign(new Error('ENOENT: injected, copyfile'), { code: 'ENOENT' });
    }
    return actual.copyFile(src as string, dest as string, mode);
  };
  return { ...actual, default: { ...actual, copyFile }, copyFile };
});

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const QWEN_KEY = 'qwen3-tts-0.6b';
/* Polling budget for a race test's observable step (vi.waitFor), never a fixed sleep. */
const WAIT = { timeout: 10_000, interval: 5 };

let workspaceRoot: string;
let audioDir: string;
let app: Express;
let bookOneId: string;
let bookTwoId: string;
let bookThreeId: string;
let bookFourId: string;
const fetchMock = vi.fn();

const qwenDir = () => join(workspaceRoot, 'voices', 'qwen');
const bookDir = (t: string) => join(workspaceRoot, 'books', AUTHOR, SERIES, t);
const castPath = (t: string) => join(bookDir(t), '.audiobook', 'cast.json');
const readRow = (t: string): Record<string, any> => JSON.parse(readFileSync(castPath(t), 'utf8')).characters[0];

function writeBook(t: string, position: number, id: string, row: Record<string, unknown>, castConfirmed = true) {
  mkdirSync(join(bookDir(t), '.audiobook'), { recursive: true });
  writeFileSync(
    join(bookDir(t), '.audiobook', 'state.json'),
    JSON.stringify({
      bookId: id,
      manuscriptId: `m_${id}`,
      title: t,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: position,
      isStandalone: false,
      manuscriptFile: 'manuscript.txt',
      castConfirmed,
      chapters: [],
      language: 'en',
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(bookDir(t), 'manuscript.txt'), 'placeholder');
  writeFileSync(castPath(t), JSON.stringify({ characters: [row] }));
}

const wren = (extra: Record<string, unknown> = {}) => ({
  id: 'wren',
  name: 'Wren',
  role: 'supporting',
  color: 'sky',
  voiceId: 'v_wren',
  voiceStyle: 'a bright voice',
  evidence: [{ quote: '"Hello there."' }],
  ...extra,
});
const coquiClone = { coqui: { name: 'wren-clone', libraryUuid: 'C1', provenance: 'cloned' } };
const linkedToBookOne = () => ({
  matchedFrom: { bookId: bookOneId, characterId: 'wren', bookTitle: 'Book One', confidence: 1 },
});

beforeAll(async () => {
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-design-compare-clone-'));
  audioDir = mkdtempSync(join(tmpdir(), 'audiobook-design-compare-clone-audio-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
  vi.stubGlobal('fetch', fetchMock);

  const { castDeclineVoiceLinkRouter } = await import('./cast-decline-voice-link.js');
  const { qwenVoiceRouter } = await import('./qwen-voice.js');
  const { voicesRouter } = await import('./voices.js');
  const { voiceOverrideLinkedRouter } = await import('./voice-override-linked.js');
  const { castNotLinkedToRouter } = await import('./cast-not-linked-to.js');
  const { makeBookId } = await import('../workspace/paths.js');
  bookOneId = makeBookId(AUTHOR, SERIES, 'Book One');
  bookTwoId = makeBookId(AUTHOR, SERIES, 'Book Two');
  bookThreeId = makeBookId(AUTHOR, SERIES, 'Book Three');
  bookFourId = makeBookId(AUTHOR, SERIES, 'Book Four');
  app = express();
  app.use(express.json());
  app.use('/api/books', castDeclineVoiceLinkRouter);
  app.use('/api/books', qwenVoiceRouter);
  app.use('/api/books', voiceOverrideLinkedRouter);
  app.use('/api/books', castNotLinkedToRouter);
  app.use('/api/voices', voicesRouter);
});

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: unknown, init: { body?: string } | undefined) => {
    let voiceId: string | undefined;
    try {
      const b = JSON.parse(init?.body ?? '{}');
      voiceId = b.variantVoiceId ?? b.voiceId;
    } catch {
      /* not a design call */
    }
    if (voiceId && !String(url).includes('evict')) {
      mkdirSync(qwenDir(), { recursive: true });
      writeFileSync(join(qwenDir(), `${voiceId}.pt`), Buffer.from('PT'));
      writeFileSync(join(qwenDir(), `${voiceId}.json`), JSON.stringify({ instruct: 'persona' }));
    }
    const bytes = new Uint8Array(24_000 * 2 * 0.3);
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'Content-Type': 'audio/L16', 'X-Sample-Rate': '24000' }),
      arrayBuffer: async () => bytes.buffer,
      json: async () => ({}),
    };
  });
  vi.mocked(withCapacityRetry).mockReset();
  vi.mocked(withCapacityRetry).mockImplementation((doPost, opts) => doPost(opts.signal));
  rmSync(join(workspaceRoot, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(join(workspaceRoot, 'voices'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(audioDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.VOICE_SAMPLE_AUDIO_DIR;
});

const designRest = (preview: boolean) =>
  request(app)
    .post(`/api/books/${bookTwoId}/cast/wren/design-voice`)
    .send({ persona: 'a warm voice', sampleVoiceId: 'v_wren', modelKey: QWEN_KEY, preview });
const promote = (previewVoiceId: string) =>
  request(app)
    .post(`/api/books/${bookTwoId}/cast/wren/promote-voice`)
    .send({ previewVoiceId, sampleVoiceId: 'v_wren', modelKey: QWEN_KEY });
/* The drawer's Save after approve(): a series-scoped override naming the promoted voice. */
const apply = (voiceId: string) =>
  request(app)
    .put('/api/voices/v_wren/override')
    .send({ override: { engine: 'qwen', name: voiceId }, scope: 'series', bookId: bookTwoId });

/* Book Two is a pre-separation decline (marker, shared uuid); the design's uuid step
   separates it, and Book Three -- linked from Book Two, holding a consented clone --
   moves with it onto the new uuid. */
function seedDeclinedWithClonedFollower() {
  writeBook('Book One', 1, bookOneId, wren({ voiceUuid: 'u_shared' }));
  writeBook(
    'Book Two',
    2,
    bookTwoId,
    wren({ ...linkedToBookOne(), voiceUuid: 'u_shared', declinedVoiceFrom: [bookOneId], declinedVoiceUuids: ['u_shared'] }),
  );
  writeBook(
    'Book Three',
    3,
    bookThreeId,
    wren({
      voiceUuid: 'u_shared',
      ttsEngine: 'coqui',
      overrideTtsVoices: coquiClone,
      matchedFrom: { bookId: bookTwoId, characterId: 'wren', bookTitle: 'Book Two', confidence: 1 },
    }),
  );
}

describe('Design & compare on a declined row whose new voice carries a consented clone (#4104)', () => {
  it('a clone that moved along to the new uuid is taken off it by the Keep: the series Save lands, and no cloned row is retargeted', async () => {
    seedDeclinedWithClonedFollower();
    const threeBefore = readRow('Book Three');
    const oneBefore = readRow('Book One');

    const preview = await designRest(true);
    expect(preview.status).toBe(200);
    const moved = readRow('Book Two').voiceUuid as string;
    expect(moved).not.toBe('u_shared');
    /* the clone row travelled with the separation: it IS on the uuid the Save will name */
    expect(readRow('Book Three').voiceUuid).toBe(moved);
    expect(readRow('Book Three').overrideTtsVoices).toEqual(threeBefore.overrideTtsVoices);
    expect(readRow('Book Three').ttsEngine).toBe('coqui');
    expect(readRow('Book Two').overrideTtsVoices?.qwen).toBeUndefined();

    const kept = await promote(preview.body.voiceId);
    expect(kept.status).toBe(200);
    expect(kept.body.voiceId).toBe(`qwen-${moved}`);
    expect(readRow('Book Three').ttsEngine).toBe('coqui');
    /* #6391 -- the Keep names the slot itself, on her row only: no Save may follow. Its follow step
       leaves the clone to the linked character as her own, with no uuid of his. */
    expect(kept.body.followers.kept).toMatchObject([{ bookId: bookThreeId, characterId: 'wren' }]);
    expect(readRow('Book Three').voiceUuid).toBeUndefined();
    expect(readRow('Book Two').overrideTtsVoices?.qwen).toEqual({ name: `qwen-${moved}` });

    const saved = await apply(kept.body.voiceId);
    expect(saved.status).toBe(204);
    const three = readRow('Book Three');
    expect(three.ttsEngine).toBe('coqui');
    expect(three.overrideTtsVoices).toEqual(threeBefore.overrideTtsVoices);
    expect(three.overrideTtsVoices.qwen).toBeUndefined();
    expect(readRow('Book Two').overrideTtsVoices?.qwen).toEqual({ name: `qwen-${moved}` });
    expect(readRow('Book One')).toEqual(oneBefore);
  });

  it('a non-preview REST base design for such a row writes no override and retargets no row', async () => {
    seedDeclinedWithClonedFollower();
    const threeBefore = readRow('Book Three');
    const res = await designRest(false);
    expect(res.status).toBe(200);
    const three = readRow('Book Three');
    expect(three.ttsEngine).toBe('coqui');
    expect(three.overrideTtsVoices).toEqual(threeBefore.overrideTtsVoices);
    expect(readRow('Book Two').overrideTtsVoices?.qwen).toBeUndefined();
    expect(readRow('Book One').overrideTtsVoices?.qwen).toBeUndefined();
  });

  it('a clone only on the book the row declined away from does not block the Save, and stays intact', async () => {
    writeBook('Book One', 1, bookOneId, wren({ ttsEngine: 'coqui', overrideTtsVoices: coquiClone }));
    writeBook('Book Two', 2, bookTwoId, wren(linkedToBookOne()));
    const declined = await request(app)
      .post(`/api/books/${bookTwoId}/cast/wren/decline-voice-link`)
      .send({ fromBookId: bookOneId });
    expect(declined.status).toBe(200);
    const oneBefore = readRow('Book One');

    const preview = await designRest(true);
    expect(preview.status).toBe(200);
    const kept = await promote(preview.body.voiceId);
    expect(kept.status).toBe(200);
    const saved = await apply(kept.body.voiceId);
    expect(saved.status).toBe(204);
    expect(readRow('Book One')).toEqual(oneBefore);
    expect(readRow('Book Two').overrideTtsVoices.qwen.name).toBe(kept.body.voiceId);
  });
});

describe('Design & compare when the follower clone is on the qwen engine (#4104 review)', () => {
  it('the Save is not refused, and the cloned slot keeps its libraryUuid and provenance so it still plays', async () => {
    writeBook('Book One', 1, bookOneId, wren({ voiceUuid: 'u_shared' }));
    writeBook(
      'Book Two',
      2,
      bookTwoId,
      wren({ ...linkedToBookOne(), voiceUuid: 'u_shared', declinedVoiceFrom: [bookOneId], declinedVoiceUuids: ['u_shared'] }),
    );
    const qwenClone = { qwen: { name: 'qwen-wren-clone', libraryUuid: 'L1', provenance: 'cloned' } };
    writeBook(
      'Book Three',
      3,
      bookThreeId,
      wren({
        voiceUuid: 'u_shared',
        ttsEngine: 'qwen',
        overrideTtsVoices: qwenClone,
        matchedFrom: { bookId: bookTwoId, characterId: 'wren', bookTitle: 'Book Two', confidence: 1 },
      }),
    );

    const preview = await designRest(true);
    expect(preview.status).toBe(200);
    const kept = await promote(preview.body.voiceId);
    expect(kept.status).toBe(200);
    /* the SET check counts only clones on a different engine, so a same-engine clone does not refuse */
    const saved = await apply(kept.body.voiceId);
    expect(saved.status).toBe(204);

    const three = readRow('Book Three');
    expect(three.ttsEngine).toBe('qwen');
    expect(three.overrideTtsVoices.qwen.libraryUuid).toBe('L1');
    expect(three.overrideTtsVoices.qwen.provenance).toBe('cloned');
    expect(three.overrideTtsVoices.qwen.name).toBe(kept.body.voiceId);
  });
});

/* The rebaseline modal's other non-preview caller: a REST base design, then
   `voice-override-linked` with the designed name. The group match is by shared voiceId, so
   without the decline check it walked straight back across a "Don't reuse". */
describe('voice-override-linked after a "Don\'t reuse" decline (#4104 review)', () => {
  const link = (fromBook: string, name: string) =>
    request(app)
      .post(`/api/books/${fromBook}/cast/wren/voice-override-linked`)
      .send({ override: { engine: 'qwen', name } });

  async function declineThenDesign() {
    writeBook('Book One', 1, bookOneId, wren({ voiceUuid: 'u_one' }));
    writeBook('Book Two', 2, bookTwoId, wren({ ...linkedToBookOne(), voiceUuid: 'u_one' }));
    const declined = await request(app)
      .post(`/api/books/${bookTwoId}/cast/wren/decline-voice-link`)
      .send({ fromBookId: bookOneId });
    expect(declined.status).toBe(200);
    const designed = await designRest(false);
    expect(designed.status).toBe(200);
    return designed.body.voiceId as string;
  }

  it('a rebaseline from the decliner does not put its new voice back on the book it declined', async () => {
    const name = await declineThenDesign();
    const oneBefore = readRow('Book One');
    const res = await link(bookTwoId, name);
    expect(res.status).toBe(200);
    expect(res.body.updated.map((u: { bookId: string }) => u.bookId)).not.toContain(bookOneId);
    expect(readRow('Book One')).toEqual(oneBefore);
    expect(readRow('Book Two').voiceUuid).not.toBe('u_one');
  });

  it('a rebaseline from the declined-from book does not reach the decliner', async () => {
    await declineThenDesign();
    const twoBefore = readRow('Book Two');
    const res = await link(bookOneId, 'qwen-u_one');
    expect(res.status).toBe(200);
    expect(res.body.updated.map((u: { bookId: string }) => u.bookId)).not.toContain(bookTwoId);
    expect(readRow('Book Two')).toEqual(twoBefore);
  });
});

/* Pass-2 review (#4110): only the declining row carries the marker, so its followers (and a
   book nobody declined) keep the shared voiceId and used to match across the separation.
   PR #4007 pass 13: a voice "Don't reuse" created is never shared outside its chain, so a
   "Don't reuse" uuid matches only a row on the SAME uuid. */
describe('voice-override-linked across a separated chain (#4110)', () => {
  const link = (fromBook: string, name: string) =>
    request(app)
      .post(`/api/books/${fromBook}/cast/wren/voice-override-linked`)
      .send({ override: { engine: 'qwen', name } });
  const ids = (res: { body: { updated: Array<{ bookId: string }> } }) => res.body.updated.map((u) => u.bookId);
  const fromTwo = () => ({
    matchedFrom: { bookId: bookTwoId, characterId: 'wren', bookTitle: 'Book Two', confidence: 1 },
  });

  /* One on u_one; Two linked to One; Three linked to Two; Two declines, so Two and Three move. */
  async function declineWithFollower() {
    writeBook('Book One', 1, bookOneId, wren({ voiceUuid: 'u_one' }));
    writeBook('Book Two', 2, bookTwoId, wren({ ...linkedToBookOne(), voiceUuid: 'u_one' }));
    writeBook('Book Three', 3, bookThreeId, wren({ ...fromTwo(), voiceUuid: 'u_one' }));
    const declined = await request(app)
      .post(`/api/books/${bookTwoId}/cast/wren/decline-voice-link`)
      .send({ fromBookId: bookOneId });
    expect(declined.status).toBe(200);
    const moved = readRow('Book Two').voiceUuid as string;
    expect(moved).not.toBe('u_one');
    expect(readRow('Book Three').voiceUuid).toBe(moved);
    const designed = await designRest(false);
    expect(designed.status).toBe(200);
    return { name: designed.body.voiceId as string, moved };
  }

  it('F-A: a rebaseline from the follower does not stamp the new voice onto the declined book', async () => {
    const { name } = await declineWithFollower();
    const oneBefore = readRow('Book One');
    const res = await link(bookThreeId, name);
    expect(res.status).toBe(200);
    expect(ids(res)).not.toContain(bookOneId);
    expect(readRow('Book One')).toEqual(oneBefore);
  });

  it('F-B: a rebaseline from the declined book does not pull the follower back', async () => {
    await declineWithFollower();
    const threeBefore = readRow('Book Three');
    const res = await link(bookOneId, 'qwen-u_one');
    expect(res.status).toBe(200);
    expect(ids(res)).not.toContain(bookThreeId);
    expect(ids(res)).not.toContain(bookTwoId);
    expect(readRow('Book Three')).toEqual(threeBefore);
  });

  it('a book nobody declined that matches by voiceId does not receive the separated uuid', async () => {
    const { name } = await declineWithFollower();
    writeBook('Book Four', 4, bookFourId, wren({ voiceUuid: 'u_four' }));
    const fourBefore = readRow('Book Four');
    const res = await link(bookTwoId, name);
    expect(res.status).toBe(200);
    expect(ids(res)).not.toContain(bookFourId);
    expect(readRow('Book Four')).toEqual(fourBefore);
  });

  it('a rebaseline within the separated chain still updates the follower', async () => {
    const { name, moved } = await declineWithFollower();
    const res = await link(bookTwoId, name);
    expect(res.status).toBe(200);
    expect(ids(res)).toContain(bookThreeId);
    expect(readRow('Book Three').voiceUuid).toBe(moved);
    expect(readRow('Book Three').overrideTtsVoices.qwen.name).toBe(name);
  });
});

/* Pass-3 review (owner decision 2026-11-13): the separated-voice record is ALSO written as an
   OwnStamp by a design or Keep before Confirm. Only a "Don't reuse" voice is kept apart; a voice
   first designed during cast review unifies across the series, as it does on main. */
describe('voice-override-linked for a voice first designed before Confirm (#4109 pass 3)', () => {
  const link = (fromBook: string, name: string) =>
    request(app)
      .post(`/api/books/${fromBook}/cast/wren/voice-override-linked`)
      .send({ override: { engine: 'qwen', name } });
  const ids = (res: { body: { updated: Array<{ bookId: string }> } }) => res.body.updated.map((u) => u.bookId);
  const designIn = (id: string) =>
    request(app)
      .post(`/api/books/${id}/cast/wren/design-voice`)
      .send({ persona: 'a warm voice', sampleVoiceId: 'v_wren', modelKey: QWEN_KEY, preview: false });
  const recordFor = (u: string) => join(workspaceRoot, 'voices', 'separated', u);
  const confirm = (t: string) => {
    const p = join(bookDir(t), '.audiobook', 'state.json');
    writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, 'utf8')), castConfirmed: true }));
  };
  const fromBook = (id: string, title: string) => ({
    matchedFrom: { bookId: id, characterId: 'wren', bookTitle: title, confidence: 1 },
  });

  it('PH: a voice minted before Confirm still reaches the series, alias and shared-voiceId rows alike', async () => {
    writeBook('Book One', 1, bookOneId, wren(), false);
    const designed = await designIn(bookOneId);
    expect(designed.status).toBe(200);
    const u = readRow('Book One').voiceUuid as string;
    expect(u).toBeTruthy();
    expect(JSON.parse(readFileSync(recordFor(u), 'utf8'))).toMatchObject({ bookId: bookOneId }); // an OwnStamp
    confirm('Book One');
    writeBook('Book Two', 2, bookTwoId, {
      ...wren({ voiceId: 'v_ws' }),
      id: 'wren-sparrow',
      name: 'Wren Sparrow',
      aliases: ['Wren'],
    });
    writeBook('Book Three', 3, bookThreeId, wren({ voiceUuid: 'u_three' }));

    const res = await link(bookOneId, designed.body.voiceId);
    expect(res.status).toBe(200);
    expect(res.body.failed).toEqual([]);
    expect(ids(res)).toEqual(expect.arrayContaining([bookOneId, bookTwoId, bookThreeId]));
    expect(readRow('Book Three').voiceUuid).toBe(u);
    expect(readRow('Book Three').overrideTtsVoices.qwen.name).toBe(designed.body.voiceId);
    expect(readRow('Book Two').voiceUuid).toBe(u);
    expect(readRow('Book Two').overrideTtsVoices.qwen.name).toBe(designed.body.voiceId);
  });

  /* Book Three is linked to Book One, and its design before Confirm isolates it onto an OwnStamp uuid. */
  async function isolatedBeforeConfirm() {
    writeBook('Book One', 1, bookOneId, wren({ voiceUuid: 'u_one' }));
    writeBook('Book Three', 3, bookThreeId, wren({ ...fromBook(bookOneId, 'Book One'), voiceUuid: 'u_one' }), false);
    const designed = await designIn(bookThreeId);
    expect(designed.status).toBe(200);
    const u3 = readRow('Book Three').voiceUuid as string;
    expect(u3).not.toBe('u_one');
    expect(JSON.parse(readFileSync(recordFor(u3), 'utf8'))).toMatchObject({ bookId: bookThreeId });
    confirm('Book Three');
    return { name: designed.body.voiceId as string, u3 };
  }

  it('PA: a rebaseline from Book One reaches a book isolated before its Confirm', async () => {
    await isolatedBeforeConfirm();
    const res = await link(bookOneId, 'qwen-u_one');
    expect(res.status).toBe(200);
    expect(ids(res)).toContain(bookThreeId);
    expect(readRow('Book Three').voiceUuid).toBe('u_one');
  });

  it('PA reverse: a rebaseline from the isolated book reaches Book One', async () => {
    const { name, u3 } = await isolatedBeforeConfirm();
    const res = await link(bookThreeId, name);
    expect(res.status).toBe(200);
    expect(ids(res)).toContain(bookOneId);
    expect(readRow('Book One').voiceUuid).toBe(u3);
  });

  it('a decline of a row already on an OwnStamp uuid is still kept apart from the declined book', async () => {
    writeBook('Book One', 1, bookOneId, wren({ voiceUuid: 'u_one' }));
    writeBook('Book Two', 2, bookTwoId, wren({ ...linkedToBookOne(), voiceUuid: 'u_one' }), false);
    const designed = await designIn(bookTwoId); // isolates Book Two onto an OwnStamp uuid
    expect(designed.status).toBe(200);
    const u2 = readRow('Book Two').voiceUuid as string;
    expect(u2).not.toBe('u_one');
    const declined = await request(app)
      .post(`/api/books/${bookTwoId}/cast/wren/decline-voice-link`)
      .send({ fromBookId: bookOneId });
    expect(declined.status).toBe(200);
    expect(readRow('Book Two').voiceUuid).toBe(u2); // no separation was needed
    /* A follower of the decliner, which carries no marker. Book Two stays unconfirmed, so the
       route cannot see the decliner's marker: only the record says this voice is a "Don't reuse" one. */
    writeBook('Book Three', 3, bookThreeId, wren({ ...fromBook(bookTwoId, 'Book Two'), voiceUuid: u2 }));
    const oneBefore = readRow('Book One');

    const res = await link(bookThreeId, designed.body.voiceId);
    expect(res.status).toBe(200);
    expect(ids(res)).not.toContain(bookOneId);
    expect(readRow('Book One')).toEqual(oneBefore);
  });

  it('a legacy OwnStamp record (no decline flag) held by a decline-marked row is still kept apart', async () => {
    const { recordSeparatedVoice } = await import('../workspace/separated-voices.js');
    await recordSeparatedVoice('u_two', { bookId: bookTwoId, editEpoch: '' }); // as written before the flag existed
    writeBook('Book One', 1, bookOneId, wren({ voiceUuid: 'u_one' }));
    writeBook('Book Two', 2, bookTwoId, wren({ voiceUuid: 'u_two', declinedVoiceFrom: [bookOneId] }));
    writeBook('Book Three', 3, bookThreeId, wren({ ...fromBook(bookTwoId, 'Book Two'), voiceUuid: 'u_two' }));
    const oneBefore = readRow('Book One');
    const res = await link(bookThreeId, 'qwen-u_two');
    expect(res.status).toBe(200);
    expect(ids(res)).toContain(bookTwoId);
    expect(ids(res)).not.toContain(bookOneId);
    expect(readRow('Book One')).toEqual(oneBefore);
  });

  /* Pass-4 review (🟠1): an isolation in an unconfirmed book wrote its OwnStamp without the decline
     flag even for a decline-marked row, so once the decliner left the scan the rebaseline unified
     the uuid with the book it declined. */
  it('ISO: an unconfirmed isolation of a decliner flags its record, so the declined book stays apart', async () => {
    writeBook('Book One', 1, bookOneId, wren({ voiceUuid: 'u_one' }));
    writeBook('Book Two', 2, bookTwoId, wren({ ...linkedToBookOne(), voiceUuid: 'u_one' }), false);
    const declined = await request(app)
      .post(`/api/books/${bookTwoId}/cast/wren/decline-voice-link`)
      .send({ fromBookId: bookOneId });
    expect(declined.status).toBe(200);
    const r0 = readRow('Book Two').voiceUuid as string;
    expect(r0).not.toBe('u_one');
    /* a follower linked while Book Two was confirmed, before a Start fresh */
    writeBook('Book Three', 3, bookThreeId, wren({ ...fromBook(bookTwoId, 'Book Two'), voiceUuid: r0 }));
    const designed = await designIn(bookTwoId); // isolates: a follower holds its key
    expect(designed.status).toBe(200);
    const u2 = readRow('Book Two').voiceUuid as string;
    expect(u2).not.toBe(r0);
    expect(readRow('Book Two').declinedVoiceFrom).toEqual([bookOneId]);
    confirm('Book Two');
    writeBook('Book Four', 4, bookFourId, wren({ ...fromBook(bookTwoId, 'Book Two'), voiceUuid: u2 }));
    rmSync(bookDir('Book Two'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); // the decliner leaves the scan
    const oneBefore = readRow('Book One');

    const res = await link(bookFourId, `qwen-${u2}`);
    expect(res.status).toBe(200);
    expect(ids(res)).not.toContain(bookOneId);
    expect(readRow('Book One')).toEqual(oneBefore);
    expect(readRow('Book One').voiceUuid).toBe('u_one');
    expect(JSON.parse(readFileSync(recordFor(u2), 'utf8'))).toMatchObject({ bookId: bookTwoId, declined: true });
  });

  /* The same for Keep's book-scoped mint of a decline-marked row with no uuid (a legacy marker:
     the decline route always gives a uuid-less row one of its own). */
  it('ISO Keep: a Keep that mints for a decliner flags its record, so the declined book stays apart', async () => {
    writeBook('Book One', 1, bookOneId, wren({ voiceId: 'v_one', voiceUuid: 'u_one' }));
    writeBook('Book Two', 2, bookTwoId, wren({ ...linkedToBookOne(), declinedVoiceFrom: [bookOneId] }), false);
    const preview = await designRest(true);
    expect(preview.status).toBe(200);
    const kept = await promote(preview.body.voiceId);
    expect(kept.status).toBe(200);
    const um = readRow('Book Two').voiceUuid as string;
    expect(um).toBeTruthy();
    confirm('Book Two');
    writeBook('Book Four', 4, bookFourId, wren({ ...fromBook(bookTwoId, 'Book Two'), voiceUuid: um }));
    rmSync(bookDir('Book Two'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    const oneBefore = readRow('Book One');

    const res = await link(bookFourId, `qwen-${um}`);
    expect(res.status).toBe(200);
    expect(ids(res)).not.toContain(bookOneId);
    expect(readRow('Book One')).toEqual(oneBefore);
    expect(JSON.parse(readFileSync(recordFor(um), 'utf8'))).toMatchObject({ bookId: bookTwoId, declined: true });
  });
});

/* Pass-4 review (🟡3): call sites no route test pinned, driven at the narrowest exported seam. */
describe('separated-voice record writers at their own seams (#4109 pass 4)', () => {
  const recordFor = (u: string) => join(workspaceRoot, 'voices', 'separated', u);
  const writer = (dir: string, cast: unknown) =>
    import('../workspace/state-io.js').then(({ writeJsonAtomic }) => writeJsonAtomic(join(dir, '.audiobook', 'cast.json'), cast));
  const dropBookId = (t: string) => {
    const p = join(bookDir(t), '.audiobook', 'state.json');
    const { bookId: _drop, ...rest } = JSON.parse(readFileSync(p, 'utf8'));
    writeFileSync(p, JSON.stringify(rest));
  };

  /* M6: a decline that needs no separation flags the row's OwnStamp record before its cast
     write; a failed write puts the record's original bytes back. */
  it('a decline whose cast write fails restores the OwnStamp record byte for byte', async () => {
    const { recordSeparatedVoice } = await import('../workspace/separated-voices.js');
    await recordSeparatedVoice('u_two', { bookId: bookTwoId, editEpoch: 'e1' });
    const before = readFileSync(recordFor('u_two'));
    writeBook('Book One', 1, bookOneId, wren({ voiceUuid: 'u_one' }));
    writeBook('Book Two', 2, bookTwoId, wren({ ...linkedToBookOne(), voiceUuid: 'u_two' }));
    const castBefore = readFileSync(castPath('Book Two'));
    const { withCastLocks } = await import('../workspace/cast-lock.js');
    const { separateVoiceLocked } = await import('./qwen-voice.js');
    const dir = bookDir('Book Two');
    await expect(
      withCastLocks([dir], () =>
        separateVoiceLocked(dir, 'wren', [dir], [], async () => {
          throw new Error('disk full');
        }, { fromBookId: bookOneId }),
      ),
    ).rejects.toThrow('disk full');
    expect(readFileSync(recordFor('u_two')).equals(before)).toBe(true);
    expect(readFileSync(castPath('Book Two')).equals(castBefore)).toBe(true);
  });

  it('a decline whose cast write fails removes the record it created', async () => {
    writeBook('Book One', 1, bookOneId, wren({ voiceUuid: 'u_one' }));
    writeBook('Book Two', 2, bookTwoId, wren({ ...linkedToBookOne(), voiceUuid: 'u_two' }));
    const { withCastLocks } = await import('../workspace/cast-lock.js');
    const { separateVoiceLocked } = await import('./qwen-voice.js');
    const dir = bookDir('Book Two');
    await expect(
      withCastLocks([dir], () =>
        separateVoiceLocked(dir, 'wren', [dir], [], async () => {
          throw new Error('disk full');
        }, { fromBookId: bookOneId }),
      ),
    ).rejects.toThrow('disk full');
    expect(() => readFileSync(recordFor('u_two'))).toThrow();
  });

  /* M5: no route reaches a book with no bookId (a design resolves its book through
     /api/books/:bookId), so the isolation is driven directly. Its record must not be the empty
     file, which reads as "Don't reuse". */
  it('an unconfirmed isolation in a book with no bookId writes an unnamed OwnStamp, not the empty file', async () => {
    writeBook('Book One', 1, bookOneId, wren({ voiceUuid: 'u_one' }));
    writeBook('Book Two', 2, bookTwoId, wren({ ...linkedToBookOne(), voiceUuid: 'u_one' }), false);
    dropBookId('Book Two');
    const { withCastLocks } = await import('../workspace/cast-lock.js');
    const { separateVoiceLocked } = await import('./qwen-voice.js');
    const { isDeclineSeparatedVoiceSync } = await import('../workspace/separated-voices.js');
    const dir = bookDir('Book Two');
    const out = await withCastLocks([dir], () => separateVoiceLocked(dir, 'wren', [dir], [], writer, undefined, true));
    expect(out.separated).toBe(true);
    const u = readRow('Book Two').voiceUuid as string;
    expect(u).not.toBe('u_one');
    expect(JSON.parse(readFileSync(recordFor(u), 'utf8'))).toEqual({ ownStamp: true });
    expect(isDeclineSeparatedVoiceSync(u, false)).toBe(false);
  });

  /* #6677 -- a base .pt that only the recheck saw may be a first save landing between the two
     looks, .pt before .json, so a key being saved still refuses. */
  it('a separation refuses when the key is being saved and its .pt was only seen on the recheck (#6677)', async () => {
    writeBook('Book One', 1, bookOneId, wren({ voiceUuid: 'u_one' }));
    writeBook('Book Two', 2, bookTwoId, wren({ ...linkedToBookOne(), voiceUuid: 'u_one' }), false);
    mkdirSync(qwenDir(), { recursive: true });
    writeFileSync(join(qwenDir(), 'qwen-u_one.pt'), 'PT');
    const { withCastLocks } = await import('../workspace/cast-lock.js');
    const { separateVoiceLocked, whileSaving } = await import('./qwen-voice.js');
    const dir = bookDir('Book Two');
    hidden.copy = 'qwen-u_one.pt';
    await expect(
      whileSaving('qwen-u_one', () =>
        withCastLocks([dir], () => separateVoiceLocked(dir, 'wren', [dir], [], writer, undefined, true)),
      ),
    ).rejects.toThrow('being saved right now');
    expect(hidden.copy).toBe(''); // the fault fired
    expect(readRow('Book Two').voiceUuid).toBe('u_one');
  });

  /* #6677 -- one miss must not leave the separated row on an empty key. */
  it('a separation whose first copy misses the .pt still moves the row onto it (#6677)', async () => {
    writeBook('Book One', 1, bookOneId, wren({ voiceUuid: 'u_one' }));
    writeBook('Book Two', 2, bookTwoId, wren({ ...linkedToBookOne(), voiceUuid: 'u_one' }), false);
    mkdirSync(qwenDir(), { recursive: true });
    writeFileSync(join(qwenDir(), 'qwen-u_one.pt'), 'PT');
    const { withCastLocks } = await import('../workspace/cast-lock.js');
    const { separateVoiceLocked } = await import('./qwen-voice.js');
    const dir = bookDir('Book Two');
    hidden.copy = 'qwen-u_one.pt';
    await withCastLocks([dir], () => separateVoiceLocked(dir, 'wren', [dir], [], writer, undefined, true));
    expect(hidden.copy).toBe(''); // the fault fired
    const u = readRow('Book Two').voiceUuid as string;
    expect(u).not.toBe('u_one');
    expect(readFileSync(join(qwenDir(), `qwen-${u}.pt`), 'utf8')).toBe('PT');
  });

  /* M4: the same for the book-scoped mint, reached through the exported design core (an
     unconfirmed base design of a row with no uuid that no other book holds). */
  it('an unconfirmed mint in a book with no bookId writes an unnamed OwnStamp, not the empty file', async () => {
    writeBook('Book Two', 2, bookTwoId, wren(), false);
    dropBookId('Book Two');
    const { designQwenVoiceForCharacter } = await import('./qwen-voice.js');
    const { isDeclineSeparatedVoiceSync } = await import('../workspace/separated-voices.js');
    /* the landing's book-op cannot resolve a book with no bookId; the mint precedes it, and the
       failed design leaves the minted uuid and its record behind */
    await expect(
      designQwenVoiceForCharacter({
        bookId: bookTwoId,
        bookDir: bookDir('Book Two'),
        character: readRow('Book Two') as never,
        characterId: 'wren',
        persona: 'a warm voice',
        sampleVoiceId: 'v_wren',
        modelKey: QWEN_KEY,
        language: 'english',
      }),
    ).rejects.toThrow('Book no longer exists');
    const u = readRow('Book Two').voiceUuid as string;
    expect(u).toBeTruthy();
    expect(JSON.parse(readFileSync(recordFor(u), 'utf8'))).toEqual({ ownStamp: true });
    expect(isDeclineSeparatedVoiceSync(u, false)).toBe(false);
  });
});

/* Pass-4 review (🟠2): the rebaseline decided each sibling's membership from its lock-free scan,
   so a "Don't reuse" that landed between the scan and that sibling's write was undone. */
describe('voice-override-linked racing a "Don\'t reuse" decline (#4109 pass 4)', () => {
  it('RACE: a decline that lands while the rebaseline waits for the book keeps the book off the voice it declined', async () => {
    writeBook('Book One', 1, bookOneId, wren({ voiceUuid: 'u_one' }));
    writeBook('Book Two', 2, bookTwoId, wren({ ...linkedToBookOne(), voiceUuid: 'u_one' }));
    const { withBookOp } = await import('../workspace/book-op-lock.js');
    const { withCastLocks } = await import('../workspace/cast-lock.js');
    const { writeJsonAtomic } = await import('../workspace/state-io.js');
    const { separationPlan, separateVoiceLocked } = await import('./qwen-voice.js');
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const holder = withBookOp(bookTwoId, async (two) => {
      entered();
      await held;
      /* the decline's own locked step, under Book Two's book-op */
      const plan = await separationPlan(two.bookDir, 'wren', bookOneId);
      expect(plan.followers).toEqual([]);
      await withCastLocks([two.bookDir], () =>
        separateVoiceLocked(two.bookDir, 'wren', [two.bookDir], plan.followers, (dir, cast) => writeJsonAtomic(join(dir, '.audiobook', 'cast.json'), cast), {
          fromBookId: bookOneId,
          plannedStranded: plan.stranded,
        }),
      );
    });
    await inside;
    const pending = request(app)
      .post(`/api/books/${bookOneId}/cast/wren/voice-override-linked`)
      .send({ override: { engine: 'qwen', name: 'qwen-u_one' } })
      .then((r) => r);
    /* the source step (scan included) is done, so Book Two's write waits on the held book-op */
    await vi.waitFor(() => expect(readRow('Book One').overrideTtsVoices?.qwen?.name).toBe('qwen-u_one'), WAIT);
    expect(readRow('Book Two').overrideTtsVoices?.qwen).toBeUndefined();
    release();
    await holder;
    const res = await pending;

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const two = readRow('Book Two');
    expect(two.declinedVoiceFrom).toEqual([bookOneId]);
    expect(two.voiceUuid).not.toBe('u_one');
    /* Plan 317: she played Book One's voice through the link, so she keeps it, as her own. */
    expect(two.overrideTtsVoices?.qwen).toEqual({ name: `qwen-${two.voiceUuid}` });
    expect(res.body.updated.map((u: { bookId: string }) => u.bookId)).not.toContain(bookTwoId);
  });

  /* Pass-5 review (🟡2, probe P2): the mirror case. The decline lands on the rebaseline's SOURCE
     after the source's own step, while the book it declines waits. That decline needs no
     separation, so only the record it writes for the source's uuid keeps the two apart. */
  it('P2: a decline on the rebaseline\'s source that lands mid-run keeps the declined book off its voice', async () => {
    writeBook('Book One', 1, bookOneId, wren({ voiceId: 'v_one', voiceUuid: 'u_one' }));
    writeBook('Book Two', 2, bookTwoId, wren({ ...linkedToBookOne(), voiceUuid: 'u_two' }));
    const { withBookOp } = await import('../workspace/book-op-lock.js');
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const holder = withBookOp(bookOneId, async () => {
      entered();
      await held;
    });
    await inside;
    const oneBefore = readRow('Book One');
    const pending = request(app)
      .post(`/api/books/${bookTwoId}/cast/wren/voice-override-linked`)
      .send({ override: { engine: 'qwen', name: 'qwen-u_two' } })
      .then((r) => r);
    await vi.waitFor(() => expect(readRow('Book Two').overrideTtsVoices?.qwen?.name).toBe('qwen-u_two'), WAIT);
    const declined = await request(app)
      .post(`/api/books/${bookTwoId}/cast/wren/decline-voice-link`)
      .send({ fromBookId: bookOneId });
    expect(declined.status).toBe(200);
    expect(readRow('Book Two').voiceUuid).toBe('u_two'); // no separation: only the record says so
    release();
    await holder;
    const res = await pending;

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.updated.map((u: { bookId: string }) => u.bookId)).not.toContain(bookOneId);
    expect(readRow('Book One')).toEqual(oneBefore);
  });
});

/* Pass-5 review (🟠1): the in-lock re-check re-applied only the decline rules, so a "Not the same
   character" (`notLinkedTo`) that landed between the scan and a sibling's write was overridden. */
describe('voice-override-linked racing a "Not the same character" (#4109 pass 5)', () => {
  const sparrow = () => ({ ...wren({ voiceId: 'v_ws', voiceUuid: 'u_ws' }), id: 'wren-sparrow', name: 'Wren Sparrow', aliases: ['Wren'] });
  /* Book One is the source. Of the other two, the one the scan reaches FIRST (directory order is the
     filesystem's, so it is read back rather than assumed) shares the source's key and is held; the
     second is the alias match the pair is written against. */
  function seedThree() {
    writeBook('Book One', 1, bookOneId, wren({ voiceUuid: 'u_one' }));
    writeBook('Book Two', 2, bookTwoId, wren());
    writeBook('Book Three', 3, bookThreeId, wren());
    const ids: Record<string, string> = { 'Book Two': bookTwoId, 'Book Three': bookThreeId };
    const [first, second] = readdirSync(join(workspaceRoot, 'books', AUTHOR, SERIES)).filter((t) => t !== 'Book One');
    writeFileSync(castPath(first), JSON.stringify({ characters: [wren({ voiceUuid: 'u_held' })] }));
    writeFileSync(castPath(second), JSON.stringify({ characters: [sparrow()] }));
    return { held: { title: first, id: ids[first] }, alias: { title: second, id: ids[second] } };
  }
  const markApart = (aliasId: string) =>
    request(app)
      .post(`/api/books/${aliasId}/cast/wren-sparrow/not-linked-to`)
      .send({ otherBookId: bookOneId, otherCharacterId: 'wren' });
  const rebaseline = () =>
    request(app)
      .post(`/api/books/${bookOneId}/cast/wren/voice-override-linked`)
      .send({ override: { engine: 'qwen', name: 'qwen-u_one' } });
  const ids = (res: { body: { updated: Array<{ bookId: string }> } }) => res.body.updated.map((u) => u.bookId);

  it('P4: a pair written while an earlier sibling is held keeps the alias match out of the rebaseline', async () => {
    const { held, alias } = seedThree();
    const { withBookOp } = await import('../workspace/book-op-lock.js');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const holder = withBookOp(held.id, async () => {
      entered();
      await gate;
    });
    await inside;
    const pending = rebaseline().then((r) => r);
    /* the source step (scan included) is done, so the loop waits on the held book */
    await vi.waitFor(() => expect(readRow('Book One').overrideTtsVoices?.qwen?.name).toBe('qwen-u_one'), WAIT);
    const marked = await markApart(alias.id);
    expect(marked.status, JSON.stringify(marked.body)).toBe(200);
    const aliasBefore = readRow(alias.title);
    expect(aliasBefore.notLinkedTo).toEqual([{ bookId: bookOneId, characterId: 'wren', origin: 'user' }]);
    release();
    await holder;
    const res = await pending;

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(ids(res)).toContain(held.id);
    expect(readRow(held.title).voiceUuid).toBe('u_one');
    expect(ids(res)).not.toContain(alias.id);
    expect(readRow(alias.title)).toEqual(aliasBefore);
  });

  it('P4c: the same pair written before the rebaseline keeps the alias match out', async () => {
    const { held, alias } = seedThree();
    expect((await markApart(alias.id)).status).toBe(200);
    const aliasBefore = readRow(alias.title);
    const res = await rebaseline();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(ids(res)).toContain(held.id);
    expect(ids(res)).not.toContain(alias.id);
    expect(readRow(alias.title)).toEqual(aliasBefore);
  });
});
