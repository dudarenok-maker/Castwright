/* #4948 — a voice that was kept apart in one book ("Don't reuse") stays apart in every
   series-wide voice write, and never blocks a design in another book. The writes start at one
   row (a design, the drawer's Save, the pick): a row apart from it is neither read by the clone
   scans nor written, and neither is a slotless row whose `matchedFrom` chain leads to one. All
   through the real routes, reading the saved casts. */

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import * as fs from 'node:fs';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import { withCapacityRetry } from '../gpu/capacity-retry.js';

/* A passthrough, so one test can make a folder listing throw. scan-blind.ts binds `readdirSync`
   at its own module load, so a runtime spy could not reach it (same idiom as voices.test.ts). */
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readdirSync: vi.fn(actual.readdirSync) };
});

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

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const QWEN_KEY = 'qwen3-tts-0.6b';
const ENGINES = ['qwen', 'coqui', 'kokoro', 'piper', 'gemini'] as const;

let workspaceRoot: string;
let audioDir: string;
let app: Express;
let one: string;
let two: string;
let three: string;
let recordSeparatedVoice: typeof import('../workspace/separated-voices.js').recordSeparatedVoice;
const fetchMock = vi.fn();

const qwenDir = () => join(workspaceRoot, 'voices', 'qwen');
const bookDir = (t: string) => join(workspaceRoot, 'books', AUTHOR, SERIES, t);
const castPath = (t: string) => join(bookDir(t), '.audiobook', 'cast.json');
const readRow = (t: string): Record<string, any> => JSON.parse(readFileSync(castPath(t), 'utf8')).characters[0];

function writeBook(t: string, position: number, id: string, row: Record<string, unknown>) {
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
      castConfirmed: true,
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
const myVoice = { qwen: { name: 'qwen-L1', libraryUuid: 'L1', provenance: 'designed' } };
const coquiClone = { coqui: { name: 'wren-clone', libraryUuid: 'C1', provenance: 'cloned' } };
const linkedTo = (bookId: string) => ({ matchedFrom: { bookId, characterId: 'wren', confidence: 1 } });

/* Book One's row after "Only this book": a fresh separated uuid and a My voice. */
const keptApartRow = () =>
  wren({
    voiceUuid: 'u_apart',
    declinedVoiceUuids: ['u_old'],
    declinedVoiceFrom: [two],
    ttsEngine: 'qwen',
    overrideTtsVoices: myVoice,
  });
/* Book Two's row, still on the series voice. */
const seriesRow = (extra: Record<string, unknown> = {}) => wren({ voiceUuid: 'u_old', ...extra });

async function seedApart(bookTwo: Record<string, unknown> = seriesRow()) {
  await recordSeparatedVoice('u_apart');
  writeBook('Book One', 1, one, keptApartRow());
  writeBook('Book Two', 2, two, bookTwo);
}

beforeAll(async () => {
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-series-separation-'));
  audioDir = mkdtempSync(join(tmpdir(), 'audiobook-series-separation-audio-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
  vi.stubGlobal('fetch', fetchMock);

  const { voicesRouter } = await import('./voices.js');
  const { singleDesignRouter } = await import('./single-design.js');
  const { castDesignRouter } = await import('./cast-design.js');
  const { qwenVoiceRouter } = await import('./qwen-voice.js');
  ({ recordSeparatedVoice } = await import('../workspace/separated-voices.js'));
  const { makeBookId } = await import('../workspace/paths.js');
  one = makeBookId(AUTHOR, SERIES, 'Book One');
  two = makeBookId(AUTHOR, SERIES, 'Book Two');
  three = makeBookId(AUTHOR, SERIES, 'Book Three');
  app = express();
  app.use(express.json());
  app.use('/api/voices', voicesRouter);
  app.use('/api/books', singleDesignRouter);
  app.use('/api/books', castDesignRouter);
  app.use('/api/books', qwenVoiceRouter);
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

const design = (bookId: string) =>
  request(app)
    .post(`/api/books/${bookId}/cast/wren/design-voice/stream`)
    .send({ persona: 'a warm voice', sampleVoiceId: 'v_wren', modelKey: QWEN_KEY });
const bulk = (bookId: string) =>
  request(app).post(`/api/books/${bookId}/cast/design`).send({ characterIds: ['wren'], modelKey: QWEN_KEY });
const variant = (bookId: string) =>
  request(app)
    .post(`/api/books/${bookId}/cast/wren/design-voice`)
    .send({ persona: 'a warm voice', sampleVoiceId: 'v_wren', modelKey: QWEN_KEY, emotion: 'angry' });
/* The drawer's Save and its pick: the open book's id, no scope. */
const put = (override: { engine: string; name: string } | null, extra: Record<string, unknown> = {}) =>
  request(app)
    .put('/api/voices/v_wren/override')
    .send({ override, ...extra });

const designed = (res: request.Response) => expect(res.text).toContain('"type":"designed"');

describe('a row kept apart is left as it was by writes from another book', () => {
  it('a design', async () => {
    await seedApart();
    const before = readRow('Book One');
    designed(await design(two));
    expect(readRow('Book Two').overrideTtsVoices.qwen.name).toBe('qwen-u_old');
    expect(readRow('Book One')).toEqual(before);
  });

  it('a bulk design', async () => {
    await seedApart();
    const before = readRow('Book One');
    expect((await bulk(two)).text).toContain('character_designed');
    expect(readRow('Book One')).toEqual(before);
  });

  it.each(ENGINES)('a pick of a %s voice, with the book id and no scope', async (engine) => {
    await seedApart();
    const before = readRow('Book One');
    expect((await put({ engine, name: 'picked' }, { bookId: two })).status).toBeLessThan(300);
    expect(readRow('Book Two').overrideTtsVoices[engine].name).toBe('picked');
    expect(readRow('Book One')).toEqual(before);
  });

  it("the drawer's series Save", async () => {
    await seedApart();
    const before = readRow('Book One');
    const res = await put({ engine: 'kokoro', name: 'af_sky' }, { scope: 'series', bookId: two });
    expect(res.status).toBeLessThan(300);
    expect(readRow('Book One')).toEqual(before);
  });

  it('a clear', async () => {
    await seedApart(seriesRow({ overrideTtsVoices: { kokoro: { name: 'af_sky' } } }));
    const before = readRow('Book One');
    expect((await put(null, { bookId: two })).status).toBeLessThan(300);
    expect(readRow('Book Two').overrideTtsVoices).toBeUndefined();
    expect(readRow('Book One')).toEqual(before);
  });

  it('a request without bookId behaves as before', async () => {
    await seedApart();
    expect((await put({ engine: 'kokoro', name: 'af_sky' })).status).toBeLessThan(300);
    expect(readRow('Book One').overrideTtsVoices.kokoro.name).toBe('af_sky');
    expect(readRow('Book Two').overrideTtsVoices.kokoro.name).toBe('af_sky');
  });
});

describe('a write from the row kept apart leaves the other books as they were', () => {
  const seedOther = () =>
    seedApart(seriesRow({ ttsEngine: 'qwen', overrideTtsVoices: myVoice }));

  it('a design', async () => {
    await seedOther();
    const before = readRow('Book Two');
    designed(await design(one));
    expect(readRow('Book Two')).toEqual(before);
  });

  it.each(ENGINES)('a pick of a %s voice', async (engine) => {
    await seedOther();
    const before = readRow('Book Two');
    expect((await put({ engine, name: 'picked' }, { bookId: one })).status).toBeLessThan(300);
    expect(readRow('Book Two')).toEqual(before);
  });

  it('a clear', async () => {
    await seedOther();
    const before = readRow('Book Two');
    expect((await put(null, { bookId: one })).status).toBeLessThan(300);
    expect(readRow('Book One').overrideTtsVoices).toBeUndefined();
    expect(readRow('Book Two')).toEqual(before);
  });

  it('a row that moved with it still follows', async () => {
    await seedOther();
    writeBook('Book Three', 3, three, wren({ voiceUuid: 'u_apart' }));
    expect((await put({ engine: 'kokoro', name: 'af_sky' }, { bookId: one })).status).toBeLessThan(300);
    expect(readRow('Book Three').overrideTtsVoices.kokoro.name).toBe('af_sky');
  });
});

describe('a row that borrows from the row kept apart', () => {
  const seedBorrower = async () => {
    await seedApart();
    writeBook('Book Three', 3, three, wren(linkedTo(one)));
  };

  it('is not changed by a design in another book', async () => {
    await seedBorrower();
    const before = readRow('Book Three');
    designed(await design(two));
    expect(readRow('Book Three')).toEqual(before);
  });

  it('is not stamped by the uuid a design in another book mints for the series', async () => {
    await recordSeparatedVoice('u_apart');
    writeBook('Book One', 1, one, keptApartRow());
    writeBook('Book Two', 2, two, wren());
    writeBook('Book Three', 3, three, wren(linkedTo(one)));
    mkdirSync(qwenDir(), { recursive: true });
    writeFileSync(join(qwenDir(), 'qwen-v_wren.pt'), Buffer.from('PT'));
    writeFileSync(join(qwenDir(), 'qwen-v_wren.json'), JSON.stringify({ instruct: 'persona', rev: 'r1' }));
    const before = readRow('Book Three');
    designed(await design(two));
    expect(readRow('Book Two').voiceUuid).toBeTruthy();
    expect(readRow('Book Three')).toEqual(before);
  });

  it('is not changed by a pick in another book', async () => {
    await seedBorrower();
    const before = readRow('Book Three');
    expect((await put({ engine: 'kokoro', name: 'af_sky' }, { bookId: two })).status).toBeLessThan(300);
    expect(readRow('Book Three')).toEqual(before);
  });
});

describe('a clone kept apart does not stop a write in another book', () => {
  /* Book One is the ordinary series row, Book Two holds the clone. */
  const seed = async (apart: boolean) => {
    await recordSeparatedVoice('u_apart');
    writeBook('Book One', 1, one, seriesRow());
    writeBook(
      'Book Two',
      2,
      two,
      wren({
        ...(apart ? { voiceUuid: 'u_apart', declinedVoiceUuids: ['u_old'] } : { voiceUuid: 'u_old' }),
        ttsEngine: 'coqui',
        overrideTtsVoices: coquiClone,
      }),
    );
  };

  it('the single design', async () => {
    await seed(true);
    const before = readRow('Book Two');
    const res = await design(one);
    expect(res.status).toBe(200);
    designed(res);
    expect(readRow('Book One').overrideTtsVoices.qwen.name).toBe('qwen-u_old');
    expect(readRow('Book Two')).toEqual(before);
  });

  it('the cast design, when the batched check flags it', async () => {
    await seed(true);
    const before = readRow('Book Two');
    const res = await bulk(one);
    expect(res.text).toContain('character_designed');
    expect(res.text).not.toContain('already_cloned');
    expect(readRow('Book Two')).toEqual(before);
  });

  it.each([
    ['set', { engine: 'qwen', name: 'qwen-u_old' }],
    ['clear', null],
  ])('the override route (%s)', async (_label, override) => {
    await seed(true);
    const before = readRow('Book Two');
    expect((await put(override, { bookId: one })).status).toBeLessThan(300);
    expect(readRow('Book Two')).toEqual(before);
  });

  it('a clone that is not apart still stops all three', async () => {
    await seed(false);
    expect((await design(one)).status).toBe(409);
    const res = await bulk(one);
    expect(res.text).toContain('already_cloned');
    expect((await put({ engine: 'qwen', name: 'qwen-u_old' }, { bookId: one })).status).toBe(409);
    expect((await put(null, { bookId: one })).status).toBe(409);
  });
});

describe('an emotion variant', () => {
  it('designed in one book leaves a row that is apart from it alone', async () => {
    const slot = { qwen: { name: 'qwen-u_old' } };
    writeBook('Book One', 1, one, seriesRow({ ttsEngine: 'qwen', overrideTtsVoices: slot }));
    writeBook('Book Two', 2, two, seriesRow({ overrideTtsVoices: slot, declinedVoiceFrom: [one] }));
    writeBook('Book Three', 3, three, seriesRow({ overrideTtsVoices: slot }));
    mkdirSync(qwenDir(), { recursive: true });
    writeFileSync(join(qwenDir(), 'qwen-u_old.pt'), Buffer.from('PT'));
    writeFileSync(join(qwenDir(), 'qwen-u_old.json'), JSON.stringify({ instruct: 'persona', rev: 'r1' }));
    const before = readRow('Book Two');
    expect((await variant(one)).status).toBe(200);
    expect(readRow('Book One').overrideTtsVoices.qwen.variants.angry.name).toBe('qwen-u_old__angry');
    expect(readRow('Book Three').overrideTtsVoices.qwen.variants.angry.name).toBe('qwen-u_old__angry');
    expect(readRow('Book Two')).toEqual(before);
  });
});

/* The file a render of a saved row reads. */
const keyOf = async (row: Record<string, any>): Promise<string> =>
  (await import('../tts/voice-mapping.js')).qwenStorageKey(row as { voiceUuid?: string; voiceId?: string }, row.id);
const designCalls = () => fetchMock.mock.calls.filter((c) => String(c[0]).includes('design'));
const myVoiceRow = (extra: Record<string, unknown> = {}) =>
  wren({ ttsEngine: 'qwen', overrideTtsVoices: myVoice, ...extra });

describe("the drawer's Save of a designed My voice slot", () => {
  it('keeps libraryUuid and provenance under its own name', async () => {
    writeBook('Book One', 1, one, myVoiceRow());
    expect((await put({ engine: 'qwen', name: 'qwen-L1' }, { bookId: one })).status).toBeLessThan(300);
    expect(readRow('Book One').overrideTtsVoices.qwen).toEqual(myVoice.qwen);
  });

  it('drops them under another name', async () => {
    writeBook('Book One', 1, one, myVoiceRow());
    mkdirSync(qwenDir(), { recursive: true });
    writeFileSync(join(qwenDir(), 'qwen-u_new.pt'), 'PT'); // the designed voice (#6891)
    expect((await put({ engine: 'qwen', name: 'qwen-u_new' }, { bookId: one })).status).toBeLessThan(300);
    const row = readRow('Book One');
    expect(row.overrideTtsVoices.qwen).toEqual({ name: 'qwen-u_new' });
    expect(row.voiceUuid).toBe('u_new');
  });
});

describe('two books that hold the same My voice', () => {
  it.each([
    ['no uuid in either', {}, {}],
    ['a uuid only in book one', { voiceUuid: 'u_one' }, {}],
    ['another uuid in book two', {}, { voiceUuid: 'u_other' }],
  ])('both read the new file after a design in book one (%s)', async (_label, first, second) => {
    writeBook('Book One', 1, one, myVoiceRow(first));
    writeBook('Book Two', 2, two, myVoiceRow(second));
    designed(await design(one));
    const a = readRow('Book One');
    const b = readRow('Book Two');
    expect(await keyOf(a)).toBe(a.overrideTtsVoices.qwen.name);
    expect(await keyOf(b)).toBe(await keyOf(a));
    expect(existsSync(join(qwenDir(), `${await keyOf(b)}.pt`))).toBe(true);
  });
});

describe('an emotion variant and My voices', () => {
  it('is refused on a My voice row, before anything is designed', async () => {
    writeBook('Book One', 1, one, myVoiceRow());
    const before = readRow('Book One');
    const res = await variant(one);
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('My voices');
    expect(designCalls()).toHaveLength(0);
    expect(readRow('Book One')).toEqual(before);
  });

  it('is refused by the cast design, before anything is designed', async () => {
    writeBook('Book One', 1, one, myVoiceRow());
    const before = readRow('Book One');
    const res = await request(app)
      .post(`/api/books/${one}/cast/design`)
      .send({ scope: 'variants', variantTasks: [{ characterId: 'wren', emotions: ['angry'] }], modelKey: QWEN_KEY });
    expect(res.text).toContain('character_failed');
    expect(res.text).toContain('My voices');
    expect(designCalls()).toHaveLength(0);
    expect(readRow('Book One')).toEqual(before);
  });

  const seedVariantBooks = () => {
    const slot = { qwen: { name: 'qwen-u_old' } };
    writeBook('Book One', 1, one, seriesRow({ ttsEngine: 'qwen', overrideTtsVoices: slot }));
    writeBook('Book Two', 2, two, myVoiceRow({ voiceUuid: 'u_old' }));
    mkdirSync(qwenDir(), { recursive: true });
    writeFileSync(join(qwenDir(), 'qwen-u_old.pt'), Buffer.from('PT'));
    writeFileSync(join(qwenDir(), 'qwen-u_old.json'), JSON.stringify({ instruct: 'persona', rev: 'r1' }));
  };

  it('designed in book one leaves a My voice row of book two alone', async () => {
    seedVariantBooks();
    const before = readRow('Book Two');
    expect((await variant(one)).status).toBe(200);
    expect(readRow('Book One').overrideTtsVoices.qwen.variants.angry.name).toBe('qwen-u_old__angry');
    expect(readRow('Book Two')).toEqual(before);
  });

  /* A My voice assigned while the variant rendered. */
  it.each([['series'], ['book']])('is not recorded on a row that took a My voice meanwhile (%s)', async (scope) => {
    writeBook('Book One', 1, one, myVoiceRow({ voiceUuid: 'u_old' }));
    const before = readRow('Book One');
    const { persistEmotionVariant } = await import('./qwen-voice.js');
    const outcome = await persistEmotionVariant(
      bookDir('Book One'),
      'wren',
      'angry',
      'qwen-u_old__angry',
      scope === 'series' ? { author: AUTHOR, series: SERIES } : undefined,
    );
    expect(outcome).toBe('skippedMyVoice');
    expect(readRow('Book One')).toEqual(before);
  });
});

/* #4948, #6867 -- a My voice slot takes no variant, also when a cast save copied it from the linked
   source: the variant would be saved under the row's own key, and the render asks for the My voice's. */
describe('an emotion variant on a row linked to an earlier book', () => {
  const linkedRow = () => myVoiceRow(linkedTo(one));

  const other = { qwen: { name: 'qwen-L2', libraryUuid: 'L2', provenance: 'designed' } };
  it.each([
    ['the source holds the same My voice', () => writeBook('Book One', 1, one, myVoiceRow()), {}],
    ['the source holds another My voice', () => writeBook('Book One', 1, one, wren({ overrideTtsVoices: other })), {}],
    ['the source book is not there', () => {}, {}],
    ['the source character is not there', () => writeBook('Book One', 1, one, myVoiceRow({ id: 'gone' })), {}],
    ['the row has the shared-voice mark', () => writeBook('Book One', 1, one, myVoiceRow()), { sharedVoiceId: 'v_wren' }],
  ])('is refused when %s', async (_label, seedSource, extra) => {
    seedSource();
    writeBook('Book Two', 2, two, { ...linkedRow(), ...extra });
    const before = readRow('Book Two');
    const res = await variant(two);
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('My voices');
    expect(designCalls()).toHaveLength(0);
    expect(readRow('Book Two')).toEqual(before);
  });
});

/* #4948 -- the drawer's Save sends the NAME of a My voices entry through the write a design uses.
   It is not a new design: another book's row on a different My voice keeps it, and no row takes the
   entry's uuid as its own (a later design there would write the entry's file). */
describe("a drawer Save naming a My voices entry, beside a book on another My voice", () => {
  const ptPath = (id: string) => join(qwenDir(), `qwen-${id}.pt`);

  async function assignPlain(entries: Array<[string, string]>) {
    const vl = await import('../workspace/voice-library.js');
    const { voiceLibraryRouter } = await import('./voice-library.js');
    const library = express();
    library.use(express.json());
    library.use('/api/voice-library', voiceLibraryRouter);
    mkdirSync(qwenDir(), { recursive: true });
    for (const [uuid, bookId] of entries) {
      await vl.writeEntry({
        voiceUuid: uuid,
        name: uuid,
        provenance: 'designed',
        tags: [],
        pinned: false,
        engines: {},
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
      writeFileSync(ptPath(uuid), Buffer.from(`PT-${uuid}`));
      const res = await request(library)
        .post(`/api/voice-library/${uuid}/assign`)
        .send({ bookId, characterId: 'wren', modelKey: QWEN_KEY });
      expect(res.status).toBe(200);
    }
    return library;
  }

  async function seed(bookTwo: Record<string, unknown> = {}) {
    writeBook('Book One', 1, one, wren());
    writeBook('Book Two', 2, two, wren(bookTwo));
    await assignPlain([
      ['L1', one],
      ['L2', two],
    ]);
  }

  it.each([
    ['series scope', { scope: 'series' }, {}],
    ['no scope', {}, {}],
    ['series scope, the other row with a uuid of its own', { scope: 'series' }, { voiceUuid: 'u_two' }],
    ['no scope, the other row with a uuid of its own', {}, { voiceUuid: 'u_two' }],
  ])('keeps the other My voice until that book designs (%s)', async (_label, extra, bookTwo) => {
    await seed(bookTwo);
    const before = readRow('Book Two');
    expect(before.overrideTtsVoices.qwen.libraryUuid).toBe('L2');

    const res = await put({ engine: 'qwen', name: 'qwen-L1' }, { ...extra, bookId: one });
    expect(res.status).toBeLessThan(300);
    expect(readRow('Book Two')).toEqual(before);
    expect(readRow('Book One').voiceUuid).not.toBe('L1');

    designed(await design(two));
    const after = readRow('Book Two');
    expect(['L1', 'L2']).not.toContain(after.voiceUuid);
    expect(['qwen-L1', 'qwen-L2']).not.toContain(await keyOf(after));
    expect(readFileSync(ptPath('L1'), 'utf8')).toBe('PT-L1');
    expect(readFileSync(ptPath('L2'), 'utf8')).toBe('PT-L2');
  });

  it('leaves a My voice row with no uuid alone on a request without bookId', async () => {
    await seed();
    const before = readRow('Book Two');
    expect((await put({ engine: 'qwen', name: 'qwen-L1' })).status).toBeLessThan(300);
    expect(readRow('Book Two')).toEqual(before);
  });

  it('switches the saved row itself to the entry, and keeps its own uuid', async () => {
    await seed({ voiceUuid: 'u_two' });
    expect((await put({ engine: 'qwen', name: 'qwen-L1' }, { bookId: two })).status).toBeLessThan(300);
    const row = readRow('Book Two');
    expect(row.overrideTtsVoices.qwen.libraryUuid).toBe('L1');
    expect(row.voiceUuid).toBe('u_two');
  });

  it('answers 404 when the saved row itself was left on its other voice', async () => {
    await seed();
    const before = readRow('Book Two');
    const res = await put({ engine: 'qwen', name: 'qwen-L1' }, { bookId: two });
    expect(res.status).toBe(404);
    expect(readRow('Book Two')).toEqual(before);
  });

  it.each([
    ['no uuid', {}],
    ['the uuid of its link', { voiceUuid: 'u_link' }],
  ])('gives a saved row that only follows a link the My voice (%s)', async (_label, extra) => {
    writeBook('Book One', 1, one, wren());
    writeBook('Book Two', 2, two, wren({ matchedFrom: { bookId: one, characterId: 'wren' }, ...extra }));
    await assignPlain([['L1', one]]);
    /* The drawer's preset pick: this book only, by the character's own id. */
    const pick = await request(app)
      .put('/api/voices/wren/override')
      .send({ override: { engine: 'kokoro', name: 'bm_george' }, scope: 'book', bookId: two });
    expect(pick.status).toBeLessThan(300);
    expect((await put({ engine: 'qwen', name: 'qwen-L1' }, { bookId: two })).status).toBeLessThan(300);
    const row = readRow('Book Two');
    expect(row.overrideTtsVoices.qwen).toMatchObject({ name: 'qwen-L1', libraryUuid: 'L1' });
  });

  it('gives it to such a row by its own id, for this book only', async () => {
    const olya = { id: 'olya', name: 'Olya', voiceId: 'wren', voiceUuid: 'u_link' };
    writeBook('Book One', 1, one, wren());
    writeBook('Book Two', 2, two, wren({ ...olya, matchedFrom: { bookId: one, characterId: 'wren' } }));
    await assignPlain([['L1', one]]);
    const res = await request(app)
      .put('/api/voices/olya/override')
      .send({ override: { engine: 'qwen', name: 'qwen-L1' }, scope: 'book', bookId: two });
    expect(res.status).toBeLessThan(300);
    expect(readRow('Book Two').overrideTtsVoices?.qwen).toMatchObject({ libraryUuid: 'L1' });
  });

  it('"All books" does not spread a uuid that names an entry', async () => {
    writeBook('Book One', 1, one, wren());
    writeBook('Book Two', 2, two, wren());
    const library = await assignPlain([
      ['L1', one],
      ['L2', two],
    ]);
    /* The bad state #6456 describes: the picked row already carries an entry's uuid. */
    writeBook('Book One', 1, one, { ...readRow('Book One'), voiceUuid: 'L1' });
    const send = (confirm: Record<string, unknown>) =>
      request(library)
        .post('/api/voice-library/L2/assign')
        .send({ bookId: one, characterId: 'wren', modelKey: QWEN_KEY, confirm });

    const asked = await send({});
    expect(asked.status).toBe(409);
    const res = await send({ replace: true, series: 'all', seriesDigest: asked.body.seriesDigest });
    expect(res.status).toBe(200);
    const uuid = readRow('Book One').voiceUuid;
    expect(uuid).toBeTruthy();
    expect(['L1', 'L2']).not.toContain(uuid);
    expect(readRow('Book Two').voiceUuid).toBe(uuid);
  });

  it('"All books", then a new design in another book, reaches every book', async () => {
    const titles = ['Book One', 'Book Two', 'Book Three'];
    [one, two, three].forEach((id, i) => writeBook(titles[i], i + 1, id, wren({ voiceUuid: 'u_old' })));
    const library = await assignPlain([['L1', one]]);
    const send = (confirm: Record<string, unknown>) =>
      request(library)
        .post('/api/voice-library/L1/assign')
        .send({ bookId: one, characterId: 'wren', modelKey: QWEN_KEY, confirm });
    const asked = await send({});
    expect(asked.status).toBe(409);
    const assigned = await send({ replace: true, series: 'all', seriesDigest: asked.body.seriesDigest });
    expect(assigned.status).toBe(200);
    for (const t of titles) expect(readRow(t).overrideTtsVoices.qwen.libraryUuid).toBe('L1');

    designed(await design(two));
    const key = await keyOf(readRow('Book Two'));
    expect(key).not.toBe('qwen-L1');
    for (const t of titles) {
      expect(await keyOf(readRow(t))).toBe(key);
      expect(readRow(t).overrideTtsVoices.qwen).toEqual({ name: key });
    }
    expect(existsSync(join(qwenDir(), `${key}.pt`))).toBe(true);
    expect(readFileSync(ptPath('L1'), 'utf8')).toBe('PT-L1');
  });
});

/* #4948 -- a write that reaches one book has nothing to learn from the others. */
describe('a write to one book, while another author folder cannot be listed', () => {
  let undo: () => void = () => {};
  afterEach(() => undo());

  async function blindElsewhere() {
    const elsewhere = join(workspaceRoot, 'books', 'Other Author');
    mkdirSync(join(elsewhere, 'Other Series'), { recursive: true });
    const real = (await vi.importActual<typeof import('node:fs')>('node:fs')).readdirSync;
    vi.mocked(fs.readdirSync).mockImplementation(((p: string, o: never) => {
      if (String(p) === elsewhere) throw Object.assign(new Error('EPERM: injected'), { code: 'EPERM' });
      return real(p, o);
    }) as unknown as typeof fs.readdirSync);
    undo = () => void vi.mocked(fs.readdirSync).mockImplementation(real);
  }

  const alone = (extra: Record<string, unknown>) => {
    writeBook('Book One', 1, one, seriesRow());
    const path = join(bookDir('Book One'), '.audiobook', 'state.json');
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), ...extra }));
  };

  describe.each([
    ['a standalone book', { isStandalone: true }],
    ['an unconfirmed book', { castConfirmed: false }],
  ])('%s', (_label, state) => {
    /* The write a design job makes for one book. A whole design is still refused by the scan for
       rows that left the voice (#6429), which reads every folder. */
    it("takes a design job's write", async () => {
      alone(state);
      await blindElsewhere();
      const { applyOverrideToCastFiles } = await import('./voices.js');
      const out = await applyOverrideToCastFiles(
        'v_wren',
        { engine: 'kokoro', name: 'af_sky' },
        undefined,
        bookDir('Book One'),
        undefined,
        { bookDir: bookDir('Book One'), characterId: 'wren' },
      );
      expect(out.updated).toBe(1);
    });

    it.each(['series', 'book'])("takes the drawer's Save (scope %s)", async (scope) => {
      alone(state);
      await blindElsewhere();
      const voiceId = scope === 'book' ? 'wren' : 'v_wren';
      const res = await request(app)
        .put(`/api/voices/${voiceId}/override`)
        .send({ override: { engine: 'kokoro', name: 'af_sky' }, scope, bookId: one });
      expect(res.status).toBeLessThan(300);
      expect(readRow('Book One').overrideTtsVoices.kokoro.name).toBe('af_sky');
    });
  });
});

describe('a later book that borrows from a separated row', () => {
  it('reads the same file as that row after a new design there', async () => {
    await seedApart();
    writeBook('Book Three', 3, three, wren({ voiceUuid: 'u_old', ...linkedTo(one) }));
    designed(await design(one));
    const { hydrateCastReusedVoices } = await import('../tts/hydrate-reused-voice-workspace.js');
    const [borrower] = await hydrateCastReusedVoices([readRow('Book Three') as any]);
    expect(await keyOf(borrower as Record<string, any>)).toBe(await keyOf(readRow('Book One')));
  });
});

/* #4948 Task 3 — the separation the assign route's "Only this book" writes, through later writes. */
describe('after "Only this book" from My voices', () => {
  let picked: Record<string, any>;

  async function assignOnlyInBookOne(extraBooks: () => void = () => {}, positionOfOne = 1) {
    const vl = await import('../workspace/voice-library.js');
    const { voiceLibraryRouter } = await import('./voice-library.js');
    await vl.writeEntry({
      voiceUuid: 'lib-new',
      name: 'Card',
      provenance: 'designed',
      tags: [],
      pinned: false,
      engines: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    mkdirSync(qwenDir(), { recursive: true });
    writeFileSync(join(qwenDir(), 'qwen-lib-new.pt'), Buffer.from('PT'));
    const own = seriesRow({ ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-u_old' } } });
    writeBook('Book One', positionOfOne, one, own);
    writeBook('Book Two', 2, two, own);
    extraBooks();
    const library = express();
    library.use(express.json());
    library.use('/api/voice-library', voiceLibraryRouter);
    const res = await request(library)
      .post('/api/voice-library/lib-new/assign')
      .send({ bookId: one, characterId: 'wren', modelKey: QWEN_KEY, confirm: { replace: true, series: 'book' } });
    expect(res.status).toBe(200);
    picked = readRow('Book One');
  }

  it('a design in the other book leaves this row alone', async () => {
    await assignOnlyInBookOne();
    designed(await design(two));
    expect(readRow('Book One')).toEqual(picked);
  });

  it('a later book that borrowed keeps her voice when a new design is made here', async () => {
    await assignOnlyInBookOne(() =>
      writeBook('Book Three', 3, three, wren({ voiceUuid: 'u_old', ...linkedTo(one) })),
    );
    const kept = readRow('Book Three');
    designed(await design(one));
    const { hydrateCastReusedVoices } = await import('../tts/hydrate-reused-voice-workspace.js');
    const [borrower] = await hydrateCastReusedVoices([readRow('Book Three') as any]);
    /* #6391 -- "Only this book" stored the voice on her as her own. */
    expect(await keyOf(borrower as Record<string, any>)).toBe('qwen-u_old');
    expect(await keyOf(readRow('Book One'))).not.toBe('qwen-u_old');
    expect(readRow('Book Three')).toEqual(kept);
    expect(readRow('Book One').voiceUuid).toBe(picked.voiceUuid);
  });

  const kept = (row: Record<string, any>) => ({
    voiceUuid: row.voiceUuid,
    declinedVoiceUuids: row.declinedVoiceUuids,
    declinedVoiceFrom: row.declinedVoiceFrom,
  });

  /* Book One is the later book here, so Book Two is marked on it. */
  it('a cast save keeps the separation', async () => {
    await assignOnlyInBookOne(undefined, 3);
    expect(picked.declinedVoiceFrom).toEqual([two]);
    const { bookStateRouter } = await import('./book-state.js');
    const state = express();
    state.use(express.json());
    state.use('/api/books', bookStateRouter);
    /* What a browser holds: the row without the server-owned separation fields. */
    const stale = { ...picked };
    for (const key of Object.keys(kept(picked))) delete stale[key];
    const res = await request(state)
      .put(`/api/books/${one}/state`)
      .send({ slice: 'cast', patch: { characters: [stale] } });
    expect(res.status).toBe(200);
    expect(kept(readRow('Book One'))).toEqual(kept(picked));
  });

  it('a re-analysis keeps the separation', async () => {
    await assignOnlyInBookOne(undefined, 3);
    const { persistPlannedCast } = await import('../workspace/analysis-cast-io.js');
    await persistPlannedCast({
      bookDir: bookDir('Book One'),
      bookId: one,
      plan: { version: 1, runToken: 'run', decisions: {} },
      roster: [{ id: 'wren', name: 'Wren', role: 'supporting', color: 'sky' } as any],
      sentences: [],
      ledger: {},
      runSuggestions: [],
      runAddedPairs: [],
      driftRefused: false,
    });
    expect(kept(readRow('Book One'))).toEqual(kept(picked));
    expect(picked.declinedVoiceFrom).toEqual([two]);
  });
});

/* PR #6738 review pass 3: the drawer names the character it is open on, so the write starts at her
   row and not at the first row of the book on her link id. Two characters of Book Two are linked to
   Olga in Book One, and the second of them, Olya, is open. */
describe('a write from the second of two characters on one link id (#6604)', () => {
  type Row = Record<string, any>;
  const PETROVNA = 'olga-petrovna';
  const kokoro = { engine: 'kokoro', name: 'am_adam' };
  const mark = (bookId: string, characterId: string) => ({ notLinkedTo: [{ bookId, characterId, origin: 'user' }] });
  function seed({ olga = {}, petrovna = {}, olya = {} }: { olga?: Row; petrovna?: Row; olya?: Row } = {}) {
    const linked = { voiceId: 'olga', matchedFrom: { bookId: one, characterId: 'olga', confidence: 1 } };
    writeBook('Book One', 1, one, { ...wren(), id: 'olga', name: 'Olga', voiceId: undefined, ...olga });
    writeBook('Book Two', 2, two, {});
    const characters = [
      { ...wren(), id: PETROVNA, name: 'Olga Petrovna', ...linked, ...petrovna },
      { ...wren(), id: 'olya', name: 'Olya', ...linked, ...olya },
    ];
    writeFileSync(castPath('Book Two'), JSON.stringify({ characters }));
  }
  const rows = (): Record<string, Row> =>
    Object.fromEntries(
      ['Book One', 'Book Two'].flatMap((t) =>
        JSON.parse(readFileSync(castPath(t), 'utf8')).characters.map((c: Row) => [c.id, c]),
      ),
    );
  const send = (override: object | null, extra: Row = { characterId: 'olya' }) =>
    request(app)
      .put('/api/voices/olga/override')
      .send({ override, bookId: two, ...extra });
  const onAdam = () =>
    Object.values(rows())
      .filter((c) => c.overrideTtsVoices?.kokoro?.name === 'am_adam')
      .map((c) => c.id);
  const notEachOther = { petrovna: mark('', 'olya'), olya: mark('', PETROVNA) };
  beforeEach(() => {
    notEachOther.petrovna = mark(two, 'olya');
    notEachOther.olya = mark(two, PETROVNA);
  });

  it.each([
    ['a pick', {}],
    ['a Save', { scope: 'series' }],
  ])('%s reaches her, and not the first one she is marked different from', async (_what, extra) => {
    seed(notEachOther);
    const before = rows();
    expect((await send(kokoro, { characterId: 'olya', ...extra })).status).toBeLessThan(300);
    expect(onAdam()).toEqual(['olga', 'olya']);
    expect(rows()[PETROVNA]).toEqual(before[PETROVNA]);
  });

  it('a clear reaches her, and not the first one she is marked different from', async () => {
    const voice = { overrideTtsVoices: { kokoro: { name: 'af_sky' } } };
    seed({ petrovna: { ...notEachOther.petrovna, ...voice }, olya: { ...notEachOther.olya, ...voice } });
    expect((await send(null)).status).toBeLessThan(300);
    expect(rows().olya.overrideTtsVoices).toBeUndefined();
    expect(rows()[PETROVNA].overrideTtsVoices).toEqual(voice.overrideTtsVoices);
  });

  it('a Save of her own design is not refused because the first one has another voice', async () => {
    const plays = (uuid: string) => ({
      voiceUuid: uuid,
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: `qwen-${uuid}` } },
    });
    seed({
      olga: plays('u_olga'),
      petrovna: { ...notEachOther.petrovna, ...plays('u_petrovna') },
      olya: { ...notEachOther.olya, ...plays('u_olya') },
    });
    const res = await send({ engine: 'qwen', name: 'qwen-u_olya' }, { characterId: 'olya', scope: 'series' });
    expect(res.status).toBe(204);
  });

  it('a mark between the first one and Book One does not stop her pick', async () => {
    seed({ petrovna: mark(one, 'olga') });
    expect((await send(kokoro)).status).toBeLessThan(300);
    expect(onAdam()).toEqual(['olga', PETROVNA, 'olya']);
  });

  it('her own mark against Book One holds for her pick', async () => {
    seed({ olya: mark(one, 'olga') });
    const before = rows();
    expect((await send(kokoro)).status).toBeLessThan(300);
    /* Olga Petrovna speaks through her link to Book One, so she stays with it. */
    expect(onAdam()).toEqual(['olya']);
    expect(rows().olga).toEqual(before.olga);
  });

  it.each([PETROVNA, 'olya'])('two linked characters nobody marked still change together, opened on %s', async (characterId) => {
    seed();
    expect((await send(kokoro, { characterId })).status).toBeLessThan(300);
    expect(onAdam()).toEqual(['olga', PETROVNA, 'olya']);
  });

  it.each([
    ['no character id', {}],
    ['one that is not in the book', { characterId: 'gone' }],
    ['one that is not a string', { characterId: 7 }],
  ])('a request with %s starts at the first one, as before', async (_what, extra) => {
    seed(notEachOther);
    expect((await send(kokoro, extra)).status).toBeLessThan(300);
    expect(onAdam()).toEqual(['olga', PETROVNA]);
  });
});
