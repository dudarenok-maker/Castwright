/* #6396 — mintVoicesForBookCopy: the cast of a copied book stops sharing Qwen
   voices with the original (plan 316 section 4). Real voice files and cast.json in
   a temp workspace; the sidecar is a mock that writes distinct bytes per design. */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import { withCapacityRetry } from '../gpu/capacity-retry.js';
import type { CastCharacter } from '../tts/synthesise-chapter.js';

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return {
    ...actual,
    fetch: (...args: unknown[]) =>
      (globalThis.fetch as unknown as (...a: unknown[]) => unknown)(...args),
  };
});
const { synthesize } = vi.hoisted(() => ({ synthesize: vi.fn() }));
vi.mock('../tts/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/index.js')>();
  return { ...actual, selectTtsProvider: vi.fn(() => ({ synthesize })) };
});
vi.mock('../gpu/gpu-load.js', () => ({
  withGpuLoad: (fn: () => Promise<unknown>) => fn(),
  GpuBusyError: class GpuBusyError extends Error {
    code = 'GPU_BUSY';
  },
}));
vi.mock('../gpu/sidecar-vram-sample.js', () => ({ maybeSampleSidecarEngine: async () => {} }));
vi.mock('../gpu/capacity-retry.js', () => ({ withCapacityRetry: vi.fn() }));
/* #6665 -- the next look that would find this My voices entry's folder finds nothing. */
const entryFault = vi.hoisted(() => ({ uuid: '' }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const existsSync = (path: Parameters<typeof actual.existsSync>[0]) => {
    const found = actual.existsSync(path);
    const uuid = entryFault.uuid;
    if (!found || !uuid || !new RegExp(`voice-library[\\\\/]${uuid}$`).test(String(path))) return found;
    entryFault.uuid = '';
    return false;
  };
  return { ...actual, default: { ...actual, existsSync }, existsSync };
});
/* #6677 -- the first copy of the source file of this name does not see it (OneDrive). */
const hiddenCopy = vi.hoisted(() => ({ name: '' }));
/* #6677 -- the source files a copy tried, and how often a voice folder was listed. */
const looks = vi.hoisted(() => ({ copies: [] as string[], lists: 0 }));
/* A wait no other timer uses, so a test can count the recheck waits. */
const RECHECK_MS = vi.hoisted(() => {
  (globalThis as { castwrightAbsentRecheckMs?: number }).castwrightAbsentRecheckMs = 7;
  return 7;
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const copyFile: typeof actual.copyFile = async (src, dest, mode) => {
    looks.copies.push(String(src).replace(/.*[\\/]/, ''));
    if (hiddenCopy.name && String(src).endsWith(hiddenCopy.name)) {
      hiddenCopy.name = '';
      throw Object.assign(new Error('ENOENT: injected, copyfile'), { code: 'ENOENT' });
    }
    return actual.copyFile(src, dest, mode);
  };
  const readdir = ((...args: Parameters<typeof actual.readdir>) => {
    looks.lists++;
    return actual.readdir(...args);
  }) as typeof actual.readdir;
  return { ...actual, default: { ...actual, copyFile, readdir }, copyFile, readdir };
});
/* Pass-through, so a test can make one step of an undo throw. */
const { recordSpy, forgetSpy } = vi.hoisted(() => ({ recordSpy: vi.fn(), forgetSpy: vi.fn() }));
vi.mock('../workspace/separated-voices.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/separated-voices.js')>();
  recordSpy.mockImplementation(actual.recordSeparatedVoice);
  forgetSpy.mockImplementation(actual.forgetSeparatedVoice);
  return { ...actual, recordSeparatedVoice: recordSpy, forgetSeparatedVoice: forgetSpy };
});

const AUTHOR = 'Della Renwick';
const QWEN_KEY = 'qwen3-tts-0.6b';
const TITLES = ['Book One', 'Book One (copy)'] as const;
type Title = (typeof TITLES)[number];
const [ORIGINAL, COPY] = TITLES;

let root: string;
let audioDir: string;
let app: Express;
let qwen: typeof import('./qwen-voice.js');
let makeBookId: typeof import('../workspace/paths.js').makeBookId;
let counter = 0;
const fetchMock = vi.fn();

const qwenDir = () => join(root, 'voices', 'qwen');
const voiceFile = (name: string) => join(qwenDir(), name);
const listDir = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort() : []);
const voiceFiles = () => listDir(qwenDir());
const records = () => listDir(join(root, 'voices', 'separated'));
const snapshot = (names: string[]) =>
  Object.fromEntries(names.map((n) => [n, readFileSync(voiceFile(n)).toString('latin1')]));

const person = {
  role: 'supporting',
  color: 'sky',
  voiceStyle: 'a bright voice',
  evidence: [{ quote: '"Hello there."' }],
  gender: 'female',
  ageRange: 'adult',
};
const slot = (key: string, extra: Record<string, unknown> = {}) => ({
  overrideTtsVoices: { qwen: { name: key, ...extra } },
});
const make = (id: string, extra: Record<string, unknown> = {}): CastCharacter =>
  ({ ...person, id, name: id, ...extra }) as unknown as CastCharacter;

/* One row of every kind of the test plan of plan 316. */
const cast = (): CastCharacter[] => [
  make('uuidonly', {
    voiceUuid: 'u_uuid',
    ...slot('qwen-u_uuid', { variants: { angry: { name: 'qwen-u_uuid__angry' } } }),
  }),
  make('ownid', { voiceId: 'ownid', ...slot('qwen-ownid') }),
  make('neither', slot('qwen-neither')),
  make('follower', { voiceId: 'ownid', sharedVoiceId: 'ownid' }),
  make('myvoice', {
    voiceUuid: 'u_entry',
    ...slot('qwen-u_entry', { libraryUuid: 'u_entry', provenance: 'designed' }),
  }),
  make('entrynolib', { voiceUuid: 'u_entry2', ...slot('qwen-u_entry2') }),
  make('missing', { voiceUuid: 'u_missing', ...slot('qwen-u_missing') }),
  make('nobody', { voiceId: 'nobody' }),
  make('nobody2', { voiceId: 'nobody', sharedVoiceId: 'nobody' }),
];

const VOICES = ['qwen-u_uuid', 'qwen-u_uuid__angry', 'qwen-ownid', 'qwen-neither', 'qwen-u_entry', 'qwen-u_entry2'];

function seedVoices(names: string[] = VOICES) {
  mkdirSync(qwenDir(), { recursive: true });
  for (const n of names) writeFileSync(voiceFile(`${n}.pt`), Buffer.from(`PT-${n}`));
  for (const uuid of ['u_entry', 'u_entry2']) mkdirSync(join(root, 'voice-library', uuid), { recursive: true });
}

const byId = (rows: CastCharacter[]) =>
  Object.fromEntries(rows.map((r) => [r.id, r])) as unknown as Record<string, Record<string, any>>;

beforeAll(async () => {
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  root = mkdtempSync(join(tmpdir(), 'castwright-book-copy-'));
  audioDir = mkdtempSync(join(tmpdir(), 'castwright-book-copy-audio-'));
  process.env.WORKSPACE_DIR = root;
  process.env.USER_SETTINGS_FILE = join(root, 'user-settings.json');
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
  vi.stubGlobal('fetch', fetchMock);
  qwen = await import('./qwen-voice.js');
  makeBookId = (await import('../workspace/paths.js')).makeBookId;
  app = express();
  app.use(express.json());
  app.use('/api/books', qwen.qwenVoiceRouter);
}, 120_000);

beforeEach(() => {
  rmSync(join(root, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(join(root, 'voices'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(join(root, 'voice-library'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: unknown, init: { body?: string } | undefined) => {
    let voiceId: string | undefined;
    try {
      const b = JSON.parse(init?.body ?? '{}');
      voiceId = b.variantVoiceId ?? b.voiceId;
    } catch {
      /* not JSON */
    }
    if (voiceId && String(url).includes('/qwen/') && !String(url).includes('evict')) {
      mkdirSync(qwenDir(), { recursive: true });
      writeFileSync(voiceFile(`${voiceId}.pt`), Buffer.from(`DESIGN-${++counter}`));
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
  synthesize.mockReset();
  vi.mocked(withCapacityRetry).mockReset();
  vi.mocked(withCapacityRetry).mockImplementation((doPost, opts) => doPost(opts.signal));
});

afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(audioDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.USER_SETTINGS_FILE;
});

describe.each([
  { kind: 'series', series: 'The Hollow Tide', isStandalone: false },
  { kind: 'standalone', series: 'Standalones', isStandalone: true },
])('mintVoicesForBookCopy, $kind book', ({ series, isStandalone }) => {
  const bookId = (t: Title) => makeBookId(AUTHOR, series, t);
  const castPath = (t: Title) => join(root, 'books', AUTHOR, series, t, '.audiobook', 'cast.json');
  const writeBook = (t: Title, rows: CastCharacter[]) => {
    const dir = join(root, 'books', AUTHOR, series, t);
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    writeFileSync(
      join(dir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: bookId(t),
        manuscriptId: `m_${bookId(t)}`,
        title: t,
        author: AUTHOR,
        series,
        seriesPosition: isStandalone ? null : TITLES.indexOf(t) + 1,
        isStandalone,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        chapters: [],
        language: 'en',
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(join(dir, 'manuscript.txt'), 'placeholder');
    writeFileSync(castPath(t), JSON.stringify({ characters: rows }));
  };
  const run = () => qwen.mintVoicesForBookCopy(cast(), bookId(ORIGINAL));

  it('gives a designed voice its own files, with a new uuid and a slot that names it', async () => {
    seedVoices();
    const out = byId((await run()).rows);
    for (const id of ['uuidonly', 'ownid', 'neither']) {
      const uuid = out[id].voiceUuid as string;
      const before = byId(cast())[id].overrideTtsVoices.qwen.name as string;
      expect(uuid, id).toBeTruthy();
      expect(`qwen-${uuid}`, id).not.toBe(before);
      expect(out[id].overrideTtsVoices.qwen.name, id).toBe(`qwen-${uuid}`);
      expect(readFileSync(voiceFile(`qwen-${uuid}.pt`)).toString(), id).toBe(`PT-${before}`);
    }
    const u = out.uuidonly.voiceUuid as string;
    expect(out.uuidonly.overrideTtsVoices.qwen.variants).toEqual({ angry: { name: `qwen-${u}__angry` } });
    expect(readFileSync(voiceFile(`qwen-${u}__angry.pt`)).toString()).toBe('PT-qwen-u_uuid__angry');
  });

  it('gives rows that shared a voice the same new one, also a row without a slot', async () => {
    seedVoices();
    const out = byId((await run()).rows);
    expect(out.follower.voiceUuid).toBeTruthy();
    expect(out.follower.voiceUuid).toBe(out.ownid.voiceUuid);
    expect(out.follower.overrideTtsVoices).toBeUndefined();
    expect(out.follower.voiceId).toBe('ownid');
    expect(out.follower.sharedVoiceId).toBe('ownid');
  });

  it('gives a character nobody designed a new, recorded uuid', async () => {
    seedVoices();
    const out = byId((await run()).rows);
    const uuid = out.nobody.voiceUuid as string;
    expect(uuid).toBeTruthy();
    expect(out.nobody2.voiceUuid).toBe(uuid);
    expect(out.nobody.overrideTtsVoices).toBeUndefined();
    expect(records()).toContain(uuid);
  });

  it('keeps the voice of My voices rows and of a row whose file is missing, copying nothing of theirs', async () => {
    seedVoices();
    const out = byId((await run()).rows);
    const before = byId(cast());
    for (const id of ['myvoice', 'entrynolib', 'missing']) {
      expect(out[id].voiceUuid, id).toBe(before[id].voiceUuid);
      expect(out[id].overrideTtsVoices, id).toEqual(before[id].overrideTtsVoices);
    }
    /* uuidonly (base + angry), ownid and neither; nothing else is new. */
    expect(voiceFiles().filter((f) => f.endsWith('.pt'))).toHaveLength(VOICES.length + 4);
  });

  it('copies nothing of a My voices voice whose entry is hidden for one look (#6665)', async () => {
    seedVoices();
    entryFault.uuid = 'u_entry2';
    const out = byId((await run()).rows);
    expect(entryFault.uuid).toBe(''); // the fault fired
    expect(out.entrynolib.voiceUuid).toBe('u_entry2');
    expect(out.entrynolib.overrideTtsVoices).toEqual(byId(cast()).entrynolib.overrideTtsVoices);
    expect(voiceFiles().filter((f) => f.endsWith('.pt'))).toHaveLength(VOICES.length + 4);
  });

  it('waits once for every base file of a cast nobody designed, and lists no mood files (#6677)', async () => {
    seedVoices([]);
    const rows = ['a', 'b', 'c'].map((id) => make(id, { voiceId: id }));
    Object.assign(looks, { copies: [], lists: 0 });
    const timers = vi.spyOn(globalThis, 'setTimeout');
    try {
      await qwen.mintVoicesForBookCopy(rows, bookId(ORIGINAL));
      expect(timers.mock.calls.filter((c) => c[1] === RECHECK_MS)).toHaveLength(1);
    } finally {
      timers.mockRestore();
    }
    expect(looks.lists).toBe(0);
    expect(looks.copies.filter((n) => n === 'qwen-a.pt')).toHaveLength(1);
  });

  it.each([
    ['ownid', 'a row with a slot'],
    ['nobody', 'a designed voice not yet saved to its row'],
  ])('still gives %s (%s) its own voice when the base .pt is hidden for one look (#6677)', async (id) => {
    seedVoices([...VOICES, 'qwen-nobody']);
    hiddenCopy.name = `qwen-${id}.pt`;
    const out = byId((await run()).rows);
    expect(hiddenCopy.name).toBe(''); // the fault fired
    const uuid = out[id].voiceUuid as string;
    expect(uuid).toBeTruthy();
    expect(readFileSync(voiceFile(`qwen-${uuid}.pt`)).toString()).toBe(`PT-qwen-${id}`);
    if (out[id].overrideTtsVoices) expect(out[id].overrideTtsVoices.qwen.name).toBe(`qwen-${uuid}`);
  });

  it('never copies a clone, also through another row on its key', async () => {
    mkdirSync(qwenDir(), { recursive: true });
    writeFileSync(voiceFile('qwen-cl.pt'), 'CLONE');
    const rows = [
      make('clone', { voiceId: 'cl', ...slot('qwen-cl', { provenance: 'cloned' }) }),
      make('onclone', { voiceId: 'cl' }),
    ];
    const out = (await qwen.mintVoicesForBookCopy(rows, bookId(ORIGINAL))).rows;
    expect(out.map((r) => r.voiceUuid)).toEqual([undefined, undefined]);
    expect(voiceFiles()).toEqual(['qwen-cl.pt']);
  });

  it('marks every row as declined from the original and keeps shared links', async () => {
    seedVoices();
    const rows = cast();
    Object.assign(rows[0], { declinedVoiceFrom: ['earlier'] });
    const out = byId((await qwen.mintVoicesForBookCopy(rows, bookId(ORIGINAL))).rows);
    for (const r of rows) expect(out[r.id].declinedVoiceFrom, r.id).toContain(bookId(ORIGINAL));
    expect(out.uuidonly.declinedVoiceFrom).toEqual(['earlier', bookId(ORIGINAL)]);
    expect(out.follower.sharedVoiceId).toBe('ownid');
    expect(out.nobody2.sharedVoiceId).toBe('nobody');
  });

  it('leaves the rows it was given as they were', async () => {
    seedVoices();
    const rows = cast();
    await qwen.mintVoicesForBookCopy(rows, bookId(ORIGINAL));
    expect(rows).toEqual(cast());
  });

  it('undo removes every file and record it made and nothing else', async () => {
    seedVoices();
    mkdirSync(join(root, 'voices', 'separated'), { recursive: true });
    writeFileSync(join(root, 'voices', 'separated', 'u_keep'), '');
    const files = snapshot(voiceFiles());
    const { undo } = await run();
    expect(records().length).toBeGreaterThan(1);
    await undo();
    expect(snapshot(voiceFiles())).toEqual(files);
    expect(records()).toEqual(['u_keep']);
  });

  it('a refusal half way leaves nothing behind', async () => {
    seedVoices();
    const files = snapshot(voiceFiles());
    await qwen.whileSaving('qwen-neither', async () => {
      await expect(run()).rejects.toThrow('being saved right now');
    });
    expect(snapshot(voiceFiles())).toEqual(files);
    expect(records()).toEqual([]);
  });

  /* The record of the first copy cannot be removed: the first step of the undo throws. */
  const failFirstUndoStep = () => {
    const forget = forgetSpy.getMockImplementation() as (uuid: string) => Promise<void>;
    recordSpy.mockClear();
    forgetSpy.mockImplementation(async (uuid: string) => {
      if (uuid === recordSpy.mock.calls[0]?.[0]) throw new Error('the first undo step failed');
      await forget(uuid);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    return {
      warn,
      first: () => recordSpy.mock.calls[0][0] as string,
      restore: () => {
        forgetSpy.mockImplementation(forget);
        warn.mockRestore();
      },
    };
  };

  it('an undo step that throws is logged and the later ones still run', async () => {
    seedVoices();
    const files = snapshot(voiceFiles());
    const broken = failFirstUndoStep();
    try {
      const { undo } = await run();
      await undo();
      expect(snapshot(voiceFiles())).toEqual(files);
      expect(records()).toEqual([broken.first()]);
      expect(broken.warn).toHaveBeenCalled();
    } finally {
      broken.restore();
    }
  });

  it('a refusal keeps its own error when an undo step throws', async () => {
    seedVoices();
    const files = snapshot(voiceFiles());
    const broken = failFirstUndoStep();
    try {
      await qwen.whileSaving('qwen-neither', async () => {
        await expect(run()).rejects.toThrow('being saved right now');
      });
      expect(snapshot(voiceFiles())).toEqual(files);
      expect(records()).toEqual([broken.first()]);
    } finally {
      broken.restore();
    }
  });

  describe('with both books in place', () => {
    const design = (t: Title, id: string) =>
      request(app)
        .post(`/api/books/${bookId(t)}/cast/${id}/design-voice`)
        .send({ sampleVoiceId: `v_${id}`, modelKey: QWEN_KEY });
    const rowsOf = (t: Title) =>
      byId((JSON.parse(readFileSync(castPath(t), 'utf8')) as { characters: CastCharacter[] }).characters);

    const seedBooks = async () => {
      seedVoices(['qwen-u_uuid']);
      const original = [
        make('designed', { voiceUuid: 'u_uuid', ...slot('qwen-u_uuid') }),
        make('fresh', { voiceId: 'fresh' }),
      ];
      writeBook(ORIGINAL, original);
      writeBook(COPY, (await qwen.mintVoicesForBookCopy(original, bookId(ORIGINAL))).rows);
    };

    it.each([
      { from: ORIGINAL, other: COPY, id: 'designed' },
      { from: COPY, other: ORIGINAL, id: 'designed' },
      { from: ORIGINAL, other: COPY, id: 'fresh' },
      { from: COPY, other: ORIGINAL, id: 'fresh' },
    ])('a design of "$id" in $from leaves the other book as it was', async ({ from, other, id }) => {
      await seedBooks();
      const theirCast = readFileSync(castPath(other), 'utf8');
      const theirRow = rowsOf(other).designed;
      const theirKey = theirRow.overrideTtsVoices.qwen.name as string;
      const theirBytes = readFileSync(voiceFile(`${theirKey}.pt`), 'latin1');
      const theirFresh = `qwen-${rowsOf(other).fresh.voiceUuid ?? 'fresh'}`;

      const res = await design(from, id);
      expect(res.status, JSON.stringify(res.body)).toBe(200);

      expect(readFileSync(castPath(other), 'utf8')).toBe(theirCast);
      expect(readFileSync(voiceFile(`${theirKey}.pt`), 'latin1')).toBe(theirBytes);
      expect(existsSync(voiceFile(`${theirFresh}.pt`))).toBe(false);
    });
  });
});
