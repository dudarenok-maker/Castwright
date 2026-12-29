/* #6396 — a portable bundle imported beside its original gets its own voices
   (plan 316 section 4), end to end through the export, import and design routes.
   Real voice files in a temp workspace; the sidecar is a mock that writes
   distinct bytes per design. */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  renameSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import * as yauzl from 'yauzl';
import { ZipFile } from 'yazl';
import { withCapacityRetry } from '../gpu/capacity-retry.js';

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return {
    ...actual,
    fetch: (...args: unknown[]) =>
      (globalThis.fetch as unknown as (...a: unknown[]) => unknown)(...args),
  };
});
vi.mock('../tts/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/index.js')>();
  return { ...actual, selectTtsProvider: vi.fn(() => ({ synthesize: vi.fn() })) };
});
vi.mock('../gpu/gpu-load.js', () => ({
  withGpuLoad: (fn: () => Promise<unknown>) => fn(),
  GpuBusyError: class GpuBusyError extends Error {
    code = 'GPU_BUSY';
  },
}));
vi.mock('../gpu/sidecar-vram-sample.js', () => ({ maybeSampleSidecarEngine: async () => {} }));
vi.mock('../gpu/capacity-retry.js', () => ({ withCapacityRetry: vi.fn() }));

/* Runs under the path claim, before the importer asks its question again. */
const claim = vi.hoisted(() => ({ before: null as null | (() => void) }));
vi.mock('../workspace/book-op-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/book-op-lock.js')>();
  const withBookPathClaim: typeof actual.withBookPathClaim = (fn) =>
    actual.withBookPathClaim(async () => {
      claim.before?.();
      return fn();
    });
  return { ...actual, withBookPathClaim };
});

/* While set, a rename onto a path ending in it fails with EBUSY. */
const failRename = vi.hoisted(() => ({ suffix: null as null | string }));
vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  return {
    ...actual,
    rename: (async (from: string, to: string) => {
      if (failRename.suffix !== null && to.endsWith(failRename.suffix)) {
        throw Object.assign(new Error('EBUSY: injected'), { code: 'EBUSY' });
      }
      return actual.rename(from, to);
    }) as typeof actual.rename,
  };
});

const AUTHOR = 'Della Renwick';
const SERIES = 'Standalones';
const TITLE = 'Book One';
const QWEN_KEY = 'qwen3-tts-0.6b';
const SAVING = 'That voice is being saved right now; try again.';
const CHANGED = 'The library changed while this book was being imported; try again.';

let root: string;
let app: Express;
let qwen: typeof import('./qwen-voice.js');
let originalId: string;
let counter = 0;
const fetchMock = vi.fn();

const qwenDir = () => join(root, 'voices', 'qwen');
const listDir = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort() : []);
const voices = () =>
  Object.fromEntries(
    listDir(qwenDir()).map((n) => [n, readFileSync(join(qwenDir(), n), 'latin1')]),
  );
const records = () => listDir(join(root, 'voices', 'separated'));
const bookDir = (title: string) => join(root, 'books', AUTHOR, SERIES, title);
const books = () => listDir(join(root, 'books', AUTHOR, SERIES));
const file = (title: string, name: string) => join(bookDir(title), '.audiobook', name);
const rowsOf = (title: string, name = 'cast.json') =>
  Object.fromEntries(
    (JSON.parse(readFileSync(file(title, name), 'utf8')).characters as any[]).map((r) => [r.id, r]),
  ) as Record<string, any>;

const person = {
  role: 'supporting',
  color: 'sky',
  voiceStyle: 'a bright voice',
  evidence: [{ quote: '"Hello there."' }],
  gender: 'female',
  ageRange: 'adult',
};
const designed = (id: string, uuid: string) => ({
  ...person,
  id,
  name: id,
  voiceUuid: uuid,
  overrideTtsVoices: { qwen: { name: `qwen-${uuid}` } },
});
const ROWS = [
  designed('designed', 'u_uuid'),
  designed('second', 'u_two'),
  { ...person, id: 'fresh', name: 'fresh', voiceId: 'fresh' },
];
const CAST = JSON.stringify({ characters: ROWS });

/** The original book: its state, its voice files and the given `.audiobook` files. */
function seed(files: Record<string, string> = { 'cast.json': CAST }) {
  mkdirSync(join(bookDir(TITLE), '.audiobook'), { recursive: true });
  writeFileSync(
    file(TITLE, 'state.json'),
    JSON.stringify({
      bookId: originalId,
      manuscriptId: 'mns_original',
      title: TITLE,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [],
      language: 'en',
      coverGradient: ['#000', '#fff'],
      createdAt: '2025-01-01T00:00:00Z',
      updatedAt: '2025-01-01T00:00:00Z',
    }),
  );
  writeFileSync(join(bookDir(TITLE), 'manuscript.txt'), 'placeholder');
  for (const [name, text] of Object.entries(files)) writeFileSync(file(TITLE, name), text);
  mkdirSync(qwenDir(), { recursive: true });
  for (const uuid of ['u_uuid', 'u_two']) {
    writeFileSync(join(qwenDir(), `qwen-${uuid}.pt`), `PT-${uuid}`);
  }
}

/** Two rendered chapters of the original, spoken in the two designed voices. */
function render() {
  const slugs = ['01-one', '02-two'];
  const state = JSON.parse(readFileSync(file(TITLE, 'state.json'), 'utf8'));
  writeFileSync(
    file(TITLE, 'state.json'),
    JSON.stringify({
      ...state,
      chapters: slugs.map((slug, i) => ({
        id: i + 1,
        title: slug,
        slug,
        uuid: `u-${slug}`,
        duration: '00:10',
      })),
    }),
  );
  mkdirSync(join(bookDir(TITLE), 'audio'), { recursive: true });
  const snapshot = (voice: string) => ({
    gender: 'female',
    ageRange: 'adult',
    voiceEngine: 'qwen',
    modelKey: QWEN_KEY,
    resolvedVoiceName: voice,
    renderedAt: '2025-06-01T00:00:00Z',
  });
  slugs.forEach((slug, i) => {
    writeFileSync(join(bookDir(TITLE), 'audio', `${slug}.mp3`), 'mp3');
    writeFileSync(
      join(bookDir(TITLE), 'audio', `${slug}.segments.json`),
      JSON.stringify({
        chapterId: i + 1,
        chapterTitle: slug,
        synthesizedAt: '2025-06-01T00:00:00Z',
        segments: [
          { characterId: 'designed', voiceName: 'qwen-u_uuid' },
          { characterId: 'second', voiceName: 'qwen-u_two' },
        ],
        characterSnapshots: {
          designed: snapshot('qwen-u_uuid'),
          second: snapshot('qwen-u_two'),
        },
      }),
    );
  });
}

/** Gives the rendered chapters audio a real volume change can rewrite. */
async function renderAudio(): Promise<void> {
  const rate = 24_000;
  const pcm = Buffer.alloc(rate * 2 * 2);
  for (let i = 0; i < pcm.length / 2; i += 1) {
    pcm.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 180 * i) / rate)), i * 2);
  }
  const { encodePcmToAudio } = await import('../tts/mp3.js');
  const mp3 = await encodePcmToAudio(pcm, rate, { format: 'mp3', quality: 2 });
  for (const slug of ['01-one', '02-two']) {
    const path = join(bookDir(TITLE), 'audio', slug);
    writeFileSync(`${path}.mp3`, mp3);
    const file = JSON.parse(readFileSync(`${path}.segments.json`, 'utf8'));
    writeFileSync(
      `${path}.segments.json`,
      JSON.stringify({
        ...file,
        bookId: originalId,
        durationSec: 2,
        sampleRate: rate,
        modelKey: QWEN_KEY,
        segments: [
          { characterId: 'designed', voiceName: 'qwen-u_uuid' },
          { characterId: 'second', voiceName: 'qwen-u_two' },
        ].map((segment, i) => ({
          ...segment,
          groupIndex: i,
          resolvedCharacterId: segment.characterId,
          sentenceIds: [i + 1],
          startSec: i,
          endSec: i + 1,
        })),
      }),
    );
  }
}

/** The characters the book reports as changed since a chapter was rendered. */
async function driftedIn(bookId: string): Promise<string[]> {
  const res = await request(app).get(`/api/books/${bookId}/revisions`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body.drift as { characterId: string }[]).map((d) => d.characterId).sort();
}

const exportBundle = async (): Promise<Buffer> => {
  const res = await request(app)
    .get(`/api/books/${originalId}/export/portable`)
    .buffer(true)
    .parse((response, callback) => {
      const chunks: Buffer[] = [];
      response.on('data', (c: Buffer) => chunks.push(c));
      response.on('end', () => callback(null, Buffer.concat(chunks)));
    });
  expect(res.status).toBe(200);
  return res.body as Buffer;
};
const importBundle = async (bundle: Buffer, onConflict = 'rename') =>
  await request(app)
    .post(`/api/import/portable?onConflict=${onConflict}`)
    .attach('file', bundle, 'book.zip');

/** `bundle` with one more top-level entry. */
function withEntry(bundle: Buffer, name: string, text: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(bundle, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return reject(err);
      const out = new ZipFile();
      const chunks: Buffer[] = [];
      out.outputStream.on('data', (c: Buffer) => chunks.push(c));
      out.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
      zip.on('entry', (entry) => {
        zip.openReadStream(entry, (e, stream) => {
          if (e || !stream) return reject(e);
          const parts: Buffer[] = [];
          stream.on('data', (c: Buffer) => parts.push(c));
          stream.on('end', () => {
            out.addBuffer(Buffer.concat(parts), entry.fileName);
            zip.readEntry();
          });
        });
      });
      zip.on('end', () => {
        out.addBuffer(Buffer.from(text), name);
        out.end();
      });
      zip.readEntry();
    });
  });
}

/* The original out of the library and back, so its bookId is free or taken. */
const away = () => join(root, 'away');
const hideOriginal = () => renameSync(bookDir(TITLE), away());
const showOriginal = () => renameSync(away(), bookDir(TITLE));

beforeAll(async () => {
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  root = mkdtempSync(join(tmpdir(), 'castwright-portable-copy-'));
  process.env.WORKSPACE_DIR = root;
  process.env.USER_SETTINGS_FILE = join(root, 'user-settings.json');
  vi.stubGlobal('fetch', fetchMock);
  qwen = await import('./qwen-voice.js');
  const routes = await import('./exports-portable.js');
  originalId = (await import('../workspace/paths.js')).makeBookId(AUTHOR, SERIES, TITLE);
  app = express();
  app.use(express.json());
  app.use('/api/books', qwen.qwenVoiceRouter);
  app.use('/api/books', routes.portableExportRouter);
  app.use('/api/import', routes.portableImportRouter);
  app.use('/api/voices', (await import('./voices.js')).voicesRouter);
  app.use('/api/books', (await import('./revisions.js')).revisionsRouter);
  app.use('/api/books', (await import('./chapter-splice.js')).chapterSpliceRouter);
}, 120_000);

beforeEach(() => {
  claim.before = null;
  failRename.suffix = null;
  for (const dir of ['books', 'voices', 'away']) {
    rmSync(join(root, dir), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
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
      writeFileSync(join(qwenDir(), `${voiceId}.pt`), `DESIGN-${++counter}`);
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
});

afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.USER_SETTINGS_FILE;
});

describe('a portable bundle imported beside its original (#6396)', () => {
  const COPY = `${TITLE} (imported)`;

  it.each(['original', 'copy'])('a design in the %s leaves the other book as it was', async (from) => {
    seed();
    const res = await importBundle(await exportBundle());
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const [mine, theirs] = from === 'copy' ? [COPY, TITLE] : [TITLE, COPY];
    const myId = from === 'copy' ? (res.body.bookId as string) : originalId;
    const theirCast = readFileSync(file(theirs, 'cast.json'), 'utf8');
    const theirKey = rowsOf(theirs).designed.overrideTtsVoices.qwen.name as string;
    const theirBytes = voices()[`${theirKey}.pt`];

    const design = await request(app)
      .post(`/api/books/${myId}/cast/designed/design-voice`)
      .send({ sampleVoiceId: 'v_designed', modelKey: QWEN_KEY });
    expect(design.status, JSON.stringify(design.body)).toBe(200);

    expect(readFileSync(file(theirs, 'cast.json'), 'utf8')).toBe(theirCast);
    expect(voices()[`${theirKey}.pt`]).toBe(theirBytes);
    const myKey = rowsOf(mine).designed.overrideTtsVoices.qwen.name as string;
    expect(myKey).not.toBe(theirKey);
    expect(voices()[`${myKey}.pt`]).toMatch(/^DESIGN-/);
  });

  it('reports no changed voice in the copy until a voice is designed there', async () => {
    seed();
    render();
    const res = await importBundle(await exportBundle());
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const copyId = res.body.bookId as string;
    expect(rowsOf(COPY).designed.voiceUuid).not.toBe('u_uuid');
    expect(await driftedIn(copyId)).toEqual([]);

    const design = await request(app)
      .post(`/api/books/${copyId}/cast/designed/design-voice`)
      .send({ sampleVoiceId: 'v_designed', modelKey: QWEN_KEY });
    expect(design.status, JSON.stringify(design.body)).toBe(200);
    expect(await driftedIn(copyId)).toEqual(['designed', 'designed']);
    expect(await driftedIn(originalId)).toEqual([]);
  });

  it('reports no changed voice in the copy after one character is made louder there', async () => {
    seed();
    render();
    await renderAudio();
    const res = await importBundle(await exportBundle());
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const copyId = res.body.bookId as string;
    const segmentsPath = join(bookDir(COPY), 'audio', '02-two.segments.json');

    const splice = await request(app)
      .post(`/api/books/${copyId}/chapters/2/splice`)
      .send({ mode: 'remix', characterId: 'designed', gainDb: 3 });
    expect(splice.status, splice.text).toBe(200);
    const written = JSON.parse(readFileSync(segmentsPath, 'utf8'));
    /* A partial write: the chapter's time moves, no character's full render does. */
    expect(written.synthesizedAt, splice.text).not.toBe('2025-06-01T00:00:00Z');
    expect(written.characterSnapshots.designed.renderedAt).toBe('2025-06-01T00:00:00Z');
    expect(await driftedIn(copyId)).toEqual([]);

    /* A full render after the copy that still used the original's voice is reported. */
    written.characterSnapshots.second.renderedAt = '2999-01-01T00:00:00Z';
    writeFileSync(segmentsPath, JSON.stringify(written));
    expect(await driftedIn(copyId)).toEqual(['second']);
  }, 60_000);

  it.each([
    ['chapters rendered before v1.15.0', ['designed', 'second']],
    ['a character who entered through a re-record', ['second']],
  ])('reports no changed voice after a partial write in a copy of %s', async (_, undated) => {
    seed();
    render();
    await renderAudio();
    for (const slug of ['01-one', '02-two']) {
      const path = join(bookDir(TITLE), 'audio', `${slug}.segments.json`);
      const chapter = JSON.parse(readFileSync(path, 'utf8'));
      for (const id of undated) delete chapter.characterSnapshots[id].renderedAt;
      writeFileSync(path, JSON.stringify(chapter));
    }
    const res = await importBundle(await exportBundle());
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const copyId = res.body.bookId as string;

    const splice = await request(app)
      .post(`/api/books/${copyId}/chapters/2/splice`)
      .send({ mode: 'remix', characterId: 'designed', gainDb: 3 });
    expect(splice.status, splice.text).toBe(200);
    const written = JSON.parse(
      readFileSync(join(bookDir(COPY), 'audio', '02-two.segments.json'), 'utf8'),
    );
    expect(written.synthesizedAt, splice.text).not.toBe('2025-06-01T00:00:00Z');
    for (const id of undated) expect(written.characterSnapshots[id].renderedAt).toBeUndefined();
    expect(await driftedIn(copyId)).toEqual([]);
  }, 60_000);

  it('lists the rendered voices of the copy as generated, until a voice is designed there', async () => {
    seed();
    render();
    const res = await importBundle(await exportBundle());
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const copyId = res.body.bookId as string;
    const generatedInCopy = async () => {
      const list = await request(app).get('/api/voices?engine=qwen');
      expect(list.status, JSON.stringify(list.body)).toBe(200);
      return (list.body.voices as { bookId: string; id: string; generated?: boolean }[])
        .filter((v) => v.bookId === copyId && v.generated)
        .map((v) => v.id)
        .sort();
    };
    expect(await generatedInCopy()).toEqual(['designed', 'second']);

    /* A voice of its own was never rendered. */
    const design = await request(app)
      .post(`/api/books/${copyId}/cast/designed/design-voice`)
      .send({ sampleVoiceId: 'v_designed', modelKey: QWEN_KEY });
    expect(design.status, JSON.stringify(design.body)).toBe(200);
    expect(await generatedInCopy()).toEqual(['second']);
  });

  it('places the cast byte for byte when the original is not in the library', async () => {
    const odd = `\uFEFF${CAST}\n`;
    seed({ 'cast.json': odd });
    const bundle = await exportBundle();
    hideOriginal();
    const before = voices();
    expect((await importBundle(bundle)).status).toBe(201);
    expect(readFileSync(file(TITLE, 'cast.json'))).toEqual(Buffer.from(odd));
    expect(voices()).toEqual(before);
    expect(records()).toEqual([]);
  });

  it.each([
    ['no cast.json', {}],
    ['a cast.json without characters', { 'cast.json': '{"characters": []}' }],
  ])('gives the carryover rows their own voices when there is %s', async (_, cast) => {
    const carry = 'cast-reuse-carryover.json';
    seed({ ...(cast as Record<string, string>), [carry]: CAST });
    const res = await importBundle(await exportBundle());
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const row = rowsOf(COPY, carry).designed;
    expect(row.voiceUuid).not.toBe('u_uuid');
    expect(row.declinedVoiceFrom).toEqual([originalId]);
    expect(voices()[`qwen-${row.voiceUuid}.pt`]).toBe('PT-u_uuid');
    expect(readFileSync(file(TITLE, carry), 'utf8')).toBe(CAST);
    if ('cast.json' in cast) {
      expect(readFileSync(file(COPY, 'cast.json'), 'utf8')).toBe('{"characters": []}');
    }
  });

  it('answers 409 while a voice is being saved, placing no book and leaving no copies', async () => {
    seed();
    const bundle = await exportBundle();
    const before = voices();
    const res = await qwen.whileSaving('qwen-u_two', () => importBundle(bundle));
    expect(res.status).toBe(409);
    expect(res.body.message).toBe(SAVING);
    expect(books()).toEqual([TITLE]);
    expect(voices()).toEqual(before);
    expect(records()).toEqual([]);
  });

  it('leaves no copies when the import fails after they were made', async () => {
    seed();
    const bundle = await exportBundle();
    const before = voices();
    let made = 0;
    claim.before = () => {
      made = Object.keys(voices()).length;
    };
    const res = await importBundle(bundle, 'fail');
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('bundle_conflict');
    expect(made).toBeGreaterThan(Object.keys(before).length);
    expect(voices()).toEqual(before);
    expect(records()).toEqual([]);
  });

  it('starts over when the original arrives before the claim', async () => {
    seed();
    const bundle = await exportBundle();
    const before = voices();
    hideOriginal();
    let claims = 0;
    claim.before = () => {
      claims += 1;
      if (claims === 1) showOriginal();
    };
    const res = await importBundle(bundle);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(claims).toBe(2);
    expect(rowsOf(COPY).designed.voiceUuid).not.toBe('u_uuid');
    /* One set of copies: designed and second. */
    expect(Object.keys(voices()).filter((n) => n.endsWith('.pt'))).toHaveLength(
      Object.keys(before).length + 2,
    );
    expect(records()).toHaveLength(3);
  });

  it('starts over when the original leaves before the claim, removing the copies', async () => {
    seed();
    const bundle = await exportBundle();
    const before = voices();
    let claims = 0;
    claim.before = () => {
      claims += 1;
      if (claims === 1) hideOriginal();
    };
    const res = await importBundle(bundle);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(claims).toBe(2);
    expect(readFileSync(file(TITLE, 'cast.json'), 'utf8')).toBe(CAST);
    expect(voices()).toEqual(before);
    expect(records()).toEqual([]);
  });

  it('refuses with "try again" when the library changes twice', async () => {
    seed();
    const bundle = await exportBundle();
    const before = voices();
    let claims = 0;
    claim.before = () => {
      claims += 1;
      if (claims === 1) hideOriginal();
      else showOriginal();
    };
    const res = await importBundle(bundle);
    expect(res.status).toBe(409);
    expect(res.body.message).toBe(CHANGED);
    expect(claims).toBe(2);
    expect(books()).toEqual([TITLE]);
    expect(voices()).toEqual(before);
    expect(records()).toEqual([]);
  });

  /* Plan 316 §5: the overwritten book keeps its own id while the original is
     still in the library under the bundle's. */
  const OTHER = 'della-renwick__standalones__other';
  const MOVED = 'Book One moved';
  /** The bundle of the original, which then moves aside for another book in its folder. */
  async function overwritten(rendered = false): Promise<Buffer> {
    seed();
    if (rendered) render();
    const bundle = await exportBundle();
    renameSync(bookDir(TITLE), bookDir(MOVED));
    seed({});
    const state = JSON.parse(readFileSync(file(TITLE, 'state.json'), 'utf8'));
    writeFileSync(
      file(TITLE, 'state.json'),
      JSON.stringify({ ...state, bookId: OTHER, manuscriptId: 'mns_other' }),
    );
    return bundle;
  }

  it('gives an overwritten book that keeps another id its own voices', async () => {
    const bundle = await overwritten();
    const res = await importBundle(bundle, 'overwrite');
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.bookId).toBe(OTHER);
    const row = rowsOf(TITLE).designed;
    expect(row.voiceUuid).not.toBe('u_uuid');
    expect(row.declinedVoiceFrom).toEqual([originalId]);
    expect(voices()[`qwen-${row.voiceUuid}.pt`]).toBe('PT-u_uuid');
    expect(readFileSync(file(MOVED, 'cast.json'), 'utf8')).toBe(CAST);
  });

  it('reports no changed voice in an overwritten book that got its own voices', async () => {
    const bundle = await overwritten(true);
    const res = await importBundle(bundle, 'overwrite');
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(rowsOf(TITLE).designed.voiceUuid).not.toBe('u_uuid');
    expect(await driftedIn(OTHER)).toEqual([]);
  });

  it('removes the copies when an overwrite fails before the cast is placed', async () => {
    const bundle = await overwritten();
    const before = voices();
    let made = 0;
    claim.before = () => {
      made = Object.keys(voices()).length;
    };
    failRename.suffix = 'manuscript.txt';
    expect((await importBundle(bundle, 'overwrite')).status).toBeGreaterThanOrEqual(400);
    expect(made).toBeGreaterThan(Object.keys(before).length);
    expect(voices()).toEqual(before);
    expect(records()).toEqual([]);
  });

  it('keeps the copies the placed cast names when an overwrite fails after it', async () => {
    const bundle = await overwritten();
    failRename.suffix = 'cast-merges.json';
    writeFileSync(file(TITLE, 'cast-merges.json'), '{}');
    const withMerges = await withEntry(bundle, 'cast-merges.json', '{}');
    expect((await importBundle(withMerges, 'overwrite')).status).toBeGreaterThanOrEqual(400);
    const row = rowsOf(TITLE).designed;
    expect(voices()[`qwen-${row.voiceUuid}.pt`]).toBe('PT-u_uuid');
    expect(row.voiceUuid).not.toBe('u_uuid');
  });

  it('asks again under the claim when an overwrite finds the original gone', async () => {
    const bundle = await overwritten();
    const before = voices();
    let claims = 0;
    claim.before = () => {
      claims += 1;
      if (claims === 1) renameSync(bookDir(MOVED), away());
    };
    const res = await importBundle(bundle, 'overwrite');
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(claims).toBe(2);
    expect(readFileSync(file(TITLE, 'cast.json'), 'utf8')).toBe(CAST);
    expect(voices()).toEqual(before);
    expect(records()).toEqual([]);
  });
});
