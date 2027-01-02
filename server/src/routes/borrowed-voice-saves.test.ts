/* #6259 -- the browser gets a linked row with the voice of the earlier book filled in, and saves
   the whole roster back. `borrowedVoice` marks what was filled in, so that a save leaves cast.json
   as it was before rows were filled in. The yardstick here is that older client: the same routes,
   driven with the rows as they are on disk. Runs the real routes with the real client functions. */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import type { CastCharacter } from '../tts/synthesise-chapter.js';
import type { TtsEngine } from '../tts/index.js';

/* Set: once this cast.json is written, reading it back fails (a virus scan or a sync client holds it). */
const lockedAfterWrite = vi.hoisted(() => ({ title: '', written: false, bookToo: false }));
vi.mock('../workspace/book-op-lock.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/book-op-lock.js')>();
  return {
    ...real,
    peekBook: async (bookId: string) => {
      if (lockedAfterWrite.written && lockedAfterWrite.bookToo) throw new Error('EBUSY: state.json');
      return real.peekBook(bookId);
    },
  };
});
vi.mock('../workspace/state-io.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/state-io.js')>();
  const watched = (path: string) =>
    !!lockedAfterWrite.title && path.includes(lockedAfterWrite.title) && path.endsWith('cast.json');
  return {
    ...real,
    writeJsonAtomic: async (path: string, ...rest: [unknown]) => {
      await real.writeJsonAtomic(path, ...rest);
      if (watched(path)) lockedAfterWrite.written = true;
    },
    readJson: async (path: string, ...rest: []) => {
      if (lockedAfterWrite.written && watched(path)) {
        throw Object.assign(new Error(`EBUSY: ${path}`), { code: 'EBUSY', syscall: 'open', path });
      }
      return real.readJson(path, ...rest);
    },
  };
});

/* The sidecar of a variant design: every render succeeds and leaves its staged file. */
vi.mock('undici', async (importOriginal) => {
  const { writesStagedPt } = await import('../test-utils/staged-sidecar-fetch.js');
  const answer = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'Content-Type': 'audio/L16', 'X-Sample-Rate': '24000' }),
    arrayBuffer: async () => new Uint8Array(24_000).buffer,
    json: async () => ({}),
  });
  return { ...(await importOriginal<typeof import('undici')>()), fetch: writesStagedPt(answer) };
});
vi.mock('../gpu/gpu-load.js', () => ({
  withGpuLoad: async (fn: () => Promise<unknown>) => fn(),
  GpuBusyError: class GpuBusyError extends Error {},
}));

/* Rows cross the HTTP boundary as plain JSON. */
type Row = Record<string, any>;

/* The client modules, by path: they are outside this package's rootDir, so tsc must not follow. */
const clientModule = (file: string) =>
  import(/* @vite-ignore */ new URL(`../../../src/${file}`, import.meta.url).href);

let workspaceRoot: string;
let qwenVoicePtPath: (name: string) => string;
let app: Express;
let withSavedVoices: (now: Row[], before: Row[], saved: Row[] | undefined) => Row[];
let withoutBorrowedVoice: (row: Row) => Row;
let castSlice: { reducer: (s: any, a: any) => { characters: Row[] }; actions: Record<string, any> };
let renderVoice: (row: Row, engine: TtsEngine) => Promise<string>;
const envBefore = { ws: process.env.WORKSPACE_DIR, us: process.env.USER_SETTINGS_FILE };
const samplesBefore = process.env.VOICE_SAMPLE_AUDIO_DIR;

const AUTHOR = 'Borrow Author';
const idOf = (series: string, title: string) => `borrow__${series}__${title}`;
const castFile = (series: string, title: string) =>
  join(workspaceRoot, 'books', AUTHOR, series, title, '.audiobook', 'cast.json');
const onDisk = (series: string, title: string): Row[] =>
  JSON.parse(readFileSync(castFile(series, title), 'utf8')).characters;

function writeBook(series: string, title: string, characters: Row[]) {
  const dir = join(workspaceRoot, 'books', AUTHOR, series, title);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(dir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId: idOf(series, title),
      manuscriptId: `m_${idOf(series, title)}`,
      title,
      author: AUTHOR,
      series,
      seriesPosition: null,
      isStandalone: false,
      language: 'en',
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(dir, 'manuscript.txt'), 'placeholder');
  writeFileSync(castFile(series, title), JSON.stringify({ characters }));
}

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-borrowed-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.USER_SETTINGS_FILE = join(workspaceRoot, 'user-settings.json');
  process.env.VOICE_SAMPLE_AUDIO_DIR = join(workspaceRoot, 'samples');
  ({ qwenVoicePtPath } = await import('../workspace/paths.js'));
  const { voicesRouter } = await import('./voices.js');
  const { bookStateRouter } = await import('./book-state.js');
  const { castDeclineVoiceLinkRouter } = await import('./cast-decline-voice-link.js');
  const { castLinkPriorRouter } = await import('./cast-link-prior.js');
  const { qwenVoiceRouter } = await import('./qwen-voice.js');
  const { castDesignRouter } = await import('./cast-design.js');
  const { voiceLibraryRouter } = await import('./voice-library.js');
  const { withoutDeadSlots } = await import('../workspace/borrowed-voice-link.js');
  const { hydrateCastReusedVoices } = await import('../tts/hydrate-reused-voice-workspace.js');
  const { pickVoiceForEngine } = await import('../tts/voice-mapping.js');
  const { toVoiceLike, buildHintFromCast } = await import('../tts/synthesise-chapter.js');
  app = express();
  app.use(express.json());
  app.use('/api/voices', voicesRouter);
  app.use('/api/books', bookStateRouter);
  app.use('/api/books', castDeclineVoiceLinkRouter);
  app.use('/api/books', castLinkPriorRouter);
  app.use('/api/books', qwenVoiceRouter);
  app.use('/api/books', castDesignRouter);
  app.use('/api/voice-library', voiceLibraryRouter);
  /* What generation.ts does to a row on disk before it picks a voice. */
  renderVoice = async (row, engine) => {
    const [c] = await hydrateCastReusedVoices(await withoutDeadSlots([row as CastCharacter]));
    return pickVoiceForEngine((c.ttsEngine ?? engine) as TtsEngine, toVoiceLike(c), buildHintFromCast(c));
  };
  ({ withSavedVoices, withoutBorrowedVoice } = await clientModule('lib/saved-voices.ts'));
  ({ castSlice } = await clientModule('store/cast-slice.ts'));
});

afterAll(() => {
  if (envBefore.ws === undefined) delete process.env.WORKSPACE_DIR;
  else process.env.WORKSPACE_DIR = envBefore.ws;
  if (envBefore.us === undefined) delete process.env.USER_SETTINGS_FILE;
  else process.env.USER_SETTINGS_FILE = envBefore.us;
  if (samplesBefore === undefined) delete process.env.VOICE_SAMPLE_AUDIO_DIR;
  else process.env.VOICE_SAMPLE_AUDIO_DIR = samplesBefore;
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function openBook(series: string, title: string): Promise<Row[]> {
  const res = await request(app).get(`/api/books/${idOf(series, title)}/state`);
  expect(res.status).toBe(200);
  return res.body.cast.characters;
}

/** One cast save; returns the rows the tab holds afterwards. */
async function save(series: string, title: string, rows: Row[]): Promise<Row[]> {
  const res = await request(app)
    .put(`/api/books/${idOf(series, title)}/state`)
    .send({ slice: 'cast', patch: { characters: rows } });
  expect(res.body.error).toBeUndefined();
  expect(res.status).toBe(200);
  return withSavedVoices(rows, rows, res.body.castVoices);
}

/** The older client's save: it learned nothing from the answer. */
async function saveAsBefore(series: string, title: string, rows: Row[]): Promise<Row[]> {
  await save(series, title, rows);
  return rows;
}

const eliza = (extra: Row = {}): Row => ({ id: 'eliza', name: 'Eliza', gender: 'female', ...extra });
const link = (series: string, title: string) => ({
  voiceId: 'eliza',
  matchedFrom: { bookId: idOf(series, title), characterId: 'eliza', bookTitle: title },
});

/** `link` with the mark of a link an analysis made, which may still move. */
const analysisLink = (series: string, title: string) => ({
  ...link(series, title),
  linkedVoice: { from: { bookId: idOf(series, title), characterId: 'eliza' } },
});

/** What the earlier book's Eliza holds. */
const SOURCES: Record<string, Row> = {
  'a design': {
    voiceUuid: 'u-src',
    ttsEngine: 'qwen',
    voiceStyle: 'a calm alto',
    overrideTtsVoices: {
      qwen: { name: 'qwen-u-src', variants: { angry: { name: 'qwen-u-src__angry' } } },
    },
  },
  'an old design with no uuid': {
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: 'qwen-eliza' } },
  },
  'a design and presets, on Kokoro': {
    voiceUuid: 'u-src',
    ttsEngine: 'kokoro',
    overrideTtsVoices: { qwen: { name: 'qwen-u-src' }, kokoro: { name: 'bf_emma' }, coqui: { name: 'Ana Florence' } },
  },
  'a My voices design': {
    ttsEngine: 'qwen',
    overrideTtsVoices: {
      qwen: { name: 'qwen-lib', libraryUuid: 'lib', provenance: 'designed' },
      coqui: { name: 'xtts-lib', libraryUuid: 'lib', provenance: 'designed' },
    },
  },
  'a My voices design and a uuid': {
    voiceUuid: 'u-src',
    ttsEngine: 'coqui',
    overrideTtsVoices: {
      qwen: { name: 'qwen-lib', libraryUuid: 'lib', provenance: 'designed' },
      coqui: { name: 'xtts-lib', libraryUuid: 'lib', provenance: 'designed' },
    },
  },
  'a preset only': { ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'bf_emma' } } },
  'a clone': {
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: 'qwen-clone', libraryUuid: 'clone', provenance: 'cloned' } },
  },
};

/** What the later book's own row holds beside its link. */
const ROWS: Record<string, Row> = {
  nothing: {},
  'an empty map': { overrideTtsVoices: {} },
  'a Kokoro pick': { ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'am_onyx' } } },
  'a Kokoro pick, no engine': { overrideTtsVoices: { kokoro: { name: 'am_onyx' } } },
  'an engine and a persona': { ttsEngine: 'coqui', voiceStyle: 'brisk' },
  'a uuid': { voiceUuid: 'u-own' },
  'a design': { voiceUuid: 'u-own', ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-u-own' } } },
  'a pick in the old single field': { overrideTtsVoice: { engine: 'kokoro', name: 'am_onyx' } },
  'an old single Qwen pick': { overrideTtsVoice: { engine: 'qwen', name: 'qwen-old' } },
  'its own My voices slot': {
    overrideTtsVoices: { coqui: { name: 'xtts-own', libraryUuid: 'own', provenance: 'designed' } },
  },
  'a tuned voice': { voiceState: 'tuned' },
};

const OTHER: Row = {
  voiceUuid: 'u-other',
  ttsEngine: 'qwen',
  voiceStyle: 'a gruff bass',
  overrideTtsVoices: { qwen: { name: 'qwen-u-other' } },
};

/** What the user does between opening the book and the save, on the rows of either client. */
const EDITS: Record<string, (series: string, rows: Row[]) => Row[]> = {
  nothing: (_s, rows) => rows,
  'a rename': (_s, rows) => rows.map((r) => ({ ...r, name: 'Eliza B.' })),
  'another link': (s, rows) => rows.map((r) => ({ ...r, ...link(s, 'Other') })),
  'no link': (_s, rows) => rows.map((r) => ({ ...r, voiceId: undefined, matchedFrom: undefined })),
  /* The earlier book's voice moves on while the later book is open. */
  'a new voice in the earlier book': (s, rows) => {
    writeBook(s, 'Source', [eliza({ voiceId: 'eliza', ...OTHER })]);
    return rows;
  },
};

describe('a save leaves cast.json as it was before rows were filled in (#6259)', () => {
  const cases = Object.keys(SOURCES).flatMap((source) => Object.keys(EDITS).map((edit) => [source, edit]));
  it.each(cases)('from %s, the edit is %s', async (sourceName, editName) => {
    const edit = EDITS[editName];
    const n = cases.findIndex(([s, e]) => s === sourceName && e === editName);
    /* One row of each shape, by its shape's name. */
    const run = async (series: string, open: () => Promise<Row[]>, put: typeof save) => {
      writeBook(series, 'Source', [eliza({ voiceId: 'eliza', ...SOURCES[sourceName] })]);
      writeBook(series, 'Other', [eliza({ voiceId: 'eliza', ...OTHER })]);
      writeBook(
        series,
        'Later',
        Object.entries(ROWS).map(([id, row]) => ({ ...eliza(link(series, 'Source')), id, ...row })),
      );
      const look = async () => {
        const seen: Record<string, unknown> = {};
        for (const row of onDisk(series, 'Later')) {
          seen[row.id] = {
            kokoro: await renderVoice(row, 'kokoro'),
            qwen: await renderVoice(row, 'qwen'),
            /* The two series differ in the book ids of the links alone. */
            row: JSON.parse(JSON.stringify(row).replaceAll(series, 'S')),
          };
        }
        return seen;
      };
      const rows = await put(series, 'Later', edit(series, await open()));
      const first = await look();
      /* The next save of the same tab, with another edit. */
      await put(series, 'Later', EDITS['another link'](series, rows));
      return { first, second: await look() };
    };
    const before = await run(`before-${n}`, async () => onDisk(`before-${n}`, 'Later'), saveAsBefore);
    const after = await run(`after-${n}`, () => openBook(`after-${n}`, 'Later'), save);
    expect(after).toEqual(before);
  });
});

describe('a linked row whose voice comes from My voices (#6259)', () => {
  it('saves, and keeps the edit', async () => {
    const S = 'my-voices';
    writeBook(S, 'Source', [eliza({ voiceId: 'eliza', ...SOURCES['a My voices design'] })]);
    writeBook(S, 'Later', [eliza(link(S, 'Source')), { id: 'tom', name: 'Tom' }]);
    const rows = await openBook(S, 'Later');
    expect(rows[0].overrideTtsVoices.qwen.libraryUuid).toBe('lib');
    await save(S, 'Later', rows.map((r) => (r.id === 'tom' ? { ...r, name: 'Thomas' } : r)));
    const [saved, tom] = onDisk(S, 'Later');
    expect(tom.name).toBe('Thomas');
    expect(saved.borrowedVoice).toBeUndefined();
    expect(await renderVoice(saved, 'kokoro')).toBe('qwen-lib');
  });

  it('still refuses a My voices slot that the row does not borrow', async () => {
    const S = 'foreign';
    writeBook(S, 'Source', [eliza({ voiceId: 'eliza', ...SOURCES['a My voices design'] })]);
    writeBook(S, 'Later', [eliza(link(S, 'Source'))]);
    const [row] = await openBook(S, 'Later');
    const res = await request(app)
      .put(`/api/books/${idOf(S, 'Later')}/state`)
      .send({
        slice: 'cast',
        patch: {
          characters: [
            { ...row, overrideTtsVoices: { qwen: { name: 'qwen-victim', libraryUuid: 'victim', provenance: 'cloned' } } },
          ],
        },
      });
    expect(res.status).toBe(409);
  });
});

/** The rows a tab holds after an action of the cast slice. */
const reduce = (characters: Row[], action: unknown): Row[] =>
  castSlice.reducer({ characters }, action).characters;

/** What the page does with a link's answer: the voices first, then the link. */
const takeLink = (rows: Row[], body: { castVoices?: Row[] }): Row[] =>
  reduce(
    withSavedVoices(rows, rows, body.castVoices),
    castSlice.actions.applyManualMatch({ characterId: 'eliza', ...body }),
  );

describe('a changed link takes the voice of the new link (#6259)', () => {  const books = (S: string) => {
    writeBook(S, 'Source', [eliza({ voiceId: 'eliza', ...SOURCES['a design'] })]);
    writeBook(S, 'Other', [eliza({ voiceId: 'eliza', ...OTHER })]);
    writeBook(S, 'Later', [eliza(analysisLink(S, 'Source'))]);
  };

  it('on a manual link', async () => {
    const S = 'manual';
    books(S);
    const before = await openBook(S, 'Later');
    const res = await request(app)
      .post(`/api/books/${idOf(S, 'Later')}/cast/link-prior`)
      .send({ sourceCharacterId: 'eliza', targetBookId: idOf(S, 'Other'), targetCharacterId: 'eliza' });
    expect(res.status).toBe(200);
    const [linked] = onDisk(S, 'Later');
    const rows = takeLink(before, res.body);
    await save(S, 'Later', rows);
    /* The save after the link leaves the voice the route wrote. */
    const [saved] = onDisk(S, 'Later');
    for (const key of ['ttsEngine', 'overrideTtsVoices', 'voiceUuid']) expect(saved[key]).toEqual(linked[key]);
    expect(saved.overrideTtsVoices.qwen.name).toBe('qwen-u-other');
  });

  /* #6304 — the second link's copies are the row's own: what the first link only lent goes,
     so the save does not drop the new slots along with the old mark. */
  const nextVoice = {
    voiceUuid: 'u-other',
    ttsEngine: 'kokoro',
    overrideTtsVoices: { qwen: { name: 'qwen-u-other' }, kokoro: { name: 'am_onyx' } },
  };
  it.each([
    ['a design', {}, nextVoice],
    ['a design, beside a pick of its own', { overrideTtsVoices: { gemini: { name: 'Puck' } } }, nextVoice],
    [
      'a My voices design, beside a pick of its own',
      { overrideTtsVoices: { gemini: { name: 'Puck' } } },
      {
        ...nextVoice,
        voiceUuid: undefined,
        overrideTtsVoices: {
          qwen: { name: 'qwen-lib', libraryUuid: 'lib', provenance: 'designed' },
          kokoro: { name: 'am_onyx' },
        },
      },
    ],
  ])('on a manual link to %s that speaks a preset', async (name, own, other) => {
    const S = `manual-preset-${name}`.replaceAll(' ', '-').replaceAll(',', '');
    writeBook(S, 'Source', [
      eliza({
        voiceId: 'eliza',
        voiceUuid: 'u-src',
        overrideTtsVoices: { qwen: { name: 'qwen-u-src' }, kokoro: { name: 'bf_emma' } },
      }),
    ]);
    writeBook(S, 'Other', [eliza({ voiceId: 'eliza', ...other })]);
    writeBook(S, 'Later', [eliza({ ...link(S, 'Source'), ...own })]);
    const before = await openBook(S, 'Later');
    const res = await request(app)
      .post(`/api/books/${idOf(S, 'Later')}/cast/link-prior`)
      .send({ sourceCharacterId: 'eliza', targetBookId: idOf(S, 'Other'), targetCharacterId: 'eliza' });
    expect(res.status).toBe(200);
    const [linked] = onDisk(S, 'Later');
    await save(S, 'Later', takeLink(before, res.body));
    const [saved] = onDisk(S, 'Later');
    for (const key of ['ttsEngine', 'overrideTtsVoices', 'voiceUuid']) expect(saved[key]).toEqual(linked[key]);
    expect(await renderVoice(saved, 'kokoro')).toBe('am_onyx');
  });

  it('on a drawer save that drops the link', async () => {
    const S = 'drop';
    books(S);
    const [row] = await openBook(S, 'Later');
    expect(row.overrideTtsVoices.qwen.name).toBe('qwen-u-src');
    const [held] = await save(S, 'Later', [
      { ...row, voiceId: undefined, matchedFrom: undefined, matchFactors: undefined, voiceState: 'tuned' },
    ]);
    const [saved] = onDisk(S, 'Later');
    /* Plan 317, decision 17: the link goes and she keeps the voice, as her own. */
    expect(saved).toEqual(
      eliza({ voiceState: 'tuned', lines: saved.lines, voiceId: 'eliza', ownVoiceId: 'eliza', ...SOURCES['a design'] }),
    );
    expect(held.overrideTtsVoices.qwen.name).toBe('qwen-u-src');
    expect(await renderVoice(saved, 'kokoro')).toBe('qwen-u-src');
  });

  it('when the earlier book took a new voice meanwhile', async () => {
    const S = 'moved-on';
    books(S);
    const rows = await openBook(S, 'Later');
    writeBook(S, 'Source', [eliza({ voiceId: 'eliza', ...OTHER })]);
    const [held] = await save(S, 'Later', rows);
    expect(held.overrideTtsVoices.qwen.name).toBe('qwen-u-other');
    expect(await renderVoice(onDisk(S, 'Later')[0], 'kokoro')).toBe('qwen-u-other');
  });
});

const writePt = (name: string, bytes: string) => {
  mkdirSync(dirname(qwenVoicePtPath(name)), { recursive: true });
  writeFileSync(qwenVoicePtPath(name), bytes);
};
/** The bytes of the file a render of `row` would read. */
const playedBytes = async (row: Row) =>
  readFileSync(qwenVoicePtPath(await renderVoice(row, 'kokoro')), 'utf8');

/** Plan 317, decision 15: the match moved the link to `characterId` of `title`; the saved row
    still has that link, and nothing of its voice is lent by it. */
function hasOwnVoiceUnder(row: Row, series: string, title: string, characterId: string) {
  const to = { bookId: idOf(series, title), characterId };
  expect(row.matchedFrom).toMatchObject(to);
  expect(row.linkedVoice.from).toEqual(to);
  for (const lent of ['voiceUuid', 'ttsEngine', 'slots']) expect(row.linkedVoice).not.toHaveProperty(lent);
}

describe('the match moves a link and leaves the voice (#6391)', () => {
  it("keeps her voice on confirm's match", async () => {
    const S = 'confirm';
    writeBook(S, 'Source', [eliza({ voiceId: 'eliza', ...SOURCES['a design'] })]);
    writeBook(S, 'Other', [eliza({ voiceId: 'eliza', ...OTHER })]);
    writeBook(S, 'Later', [eliza(analysisLink(S, 'Source'))]);
    const rows = reduce(
      await openBook(S, 'Later'),
      castSlice.actions.applyVoiceMatches({
        matches: [
          {
            characterId: 'eliza',
            candidates: [
              { voiceId: 'eliza', fromBookId: idOf(S, 'Other'), fromCharacterId: 'eliza', fromBookTitle: 'Other', score: 1, factors: [] },
            ],
          },
        ],
      }),
    );
    const [held] = await save(S, 'Later', rows);
    expect(held.overrideTtsVoices.qwen.name).toBe('qwen-u-src');
    const [row] = onDisk(S, 'Later');
    expect(await renderVoice(row, 'kokoro')).toBe('qwen-u-src');
    hasOwnVoiceUnder(row, S, 'Other', 'eliza');
  });
});

describe('a design of a linked row is its own (#6259)', () => {
  /* The design wrote the row first; the tab mirrors it and saves the roster. */
  it.each([
    ['a design', undefined],
    ['a My voices design', undefined],
    ['a design', { kokoro: { name: 'am_onyx' } }],
  ])('over %s, beside %o', async (sourceName, own) => {
    const S = `design-${sourceName}-${own ? 1 : 0}`;
    writeBook(S, 'Source', [eliza({ voiceId: 'eliza', ...SOURCES[sourceName] })]);
    const row = eliza({ ...link(S, 'Source'), ...(own ? { overrideTtsVoices: own } : {}) });
    writeBook(S, 'Later', [row]);
    let rows = await openBook(S, 'Later');
    const designed = {
      ...row,
      voiceUuid: 'u-new',
      ttsEngine: 'qwen',
      overrideTtsVoices: { ...own, qwen: { name: 'qwen-eliza' } },
    };
    writeBook(S, 'Later', [designed]);
    rows = reduce(rows, castSlice.actions.setQwenOverrideName({ characterId: 'eliza', voiceId: 'qwen-eliza' }));
    rows = reduce(rows, castSlice.actions.setCharacterVoiceUuid({ characterId: 'eliza', voiceUuid: 'u-new' }));
    expect(rows[0]).toMatchObject({ voiceUuid: 'u-new', overrideTtsVoices: { qwen: { name: 'qwen-eliza' } } });
    await save(S, 'Later', rows);
    const [saved] = onDisk(S, 'Later');
    expect(saved.overrideTtsVoices).toEqual(designed.overrideTtsVoices);
    expect(saved).toMatchObject({ voiceUuid: 'u-new', ttsEngine: 'qwen' });
  });
});

describe('an emotion variant designed on a linked row (#6259)', () => {
  it('stays, beside a pick of its own, though the tab shows it on the borrowed slot', async () => {
    const S = 'variant-designed';
    writeBook(S, 'Source', [eliza({ voiceId: 'eliza', ...SOURCES['an old design with no uuid'] })]);
    const row = eliza({ ...link(S, 'Source'), overrideTtsVoices: { kokoro: { name: 'am_onyx' } } });
    writeBook(S, 'Later', [row]);
    const before = await openBook(S, 'Later');
    /* The design wrote the slot; the tab adds the variant to what it shows. */
    const qwen = { name: 'qwen-eliza', variants: { sad: { name: 'qwen-eliza__sad' } } };
    writeBook(S, 'Later', [{ ...row, overrideTtsVoices: { ...row.overrideTtsVoices, qwen } }]);
    const rows = reduce(
      before,
      castSlice.actions.setCharacterEmotionVariant({ characterId: 'eliza', emotion: 'sad', voiceId: 'qwen-eliza__sad' }),
    );
    await save(S, 'Later', rows);
    expect(onDisk(S, 'Later')[0].overrideTtsVoices).toEqual({ kokoro: { name: 'am_onyx' }, qwen });
  });
});

describe('an emotion variant designed after a cast save copied the linked voice (#6259)', () => {
  const sad = { name: 'qwen-eliza__sad' };
  const modelKey = 'qwen3-tts-0.6b';
  /* Each returns the rows that its answer carries. */
  const DESIGNS: Record<string, (url: string, refused?: unknown) => Promise<Row[] | undefined>> = {
    'the design route': async (url, refused) => {
      const res = await request(app)
        .post(`${url}/cast/eliza/design-voice`)
        .send({ sampleVoiceId: 'eliza', modelKey, emotion: 'sad' });
      if (refused) return void expect([res.status, res.body.error]).toEqual([409, refused]);
      expect(res.body.error).toBeUndefined();
      return res.body.castVoices;
    },
    'the full-cast job': async (url, refused) => {
      const res = await request(app)
        .post(`${url}/cast/design`)
        .send({ characterIds: [], modelKey, scope: 'variants', variantTasks: [{ characterId: 'eliza', emotions: ['sad'] }] });
      const events = res.text.split('\n').flatMap((l) => (l.startsWith('data: ') ? [JSON.parse(l.slice(6))] : []));
      const designed = events.find((e) => e.type === 'variant_designed');
      if (refused) {
        expect(designed).toBeUndefined();
        return void expect(events.find((e) => e.type === 'character_failed')?.errorReason).toEqual(refused);
      }
      expect(designed).toBeDefined();
      return designed.castVoices;
    },
  };
  /** Open, save a cast edit, design the variant: the rows the tab holds then. */
  const designed = async (S: string, how: string, source: Row, refused?: unknown): Promise<Row[]> => {
    const { qwenVoicePtPath } = await import('../workspace/paths.js');
    mkdirSync(dirname(qwenVoicePtPath('qwen-eliza')), { recursive: true });
    writeFileSync(qwenVoicePtPath('qwen-eliza'), 'base'); // the voice the emotion is made from (#6821)
    writeBook(S, 'Source', [eliza({ voiceId: 'eliza', voiceStyle: 'a calm alto', ...source })]);
    writeBook(S, 'Later', [eliza(link(S, 'Source'))]);
    const rows = await save(S, 'Later', (await openBook(S, 'Later')).map((r) => ({ ...r, name: 'Eliza B.' })));
    const castVoices = await DESIGNS[how](`/api/books/${idOf(S, 'Later')}`, refused);
    if (refused) {
      expect(onDisk(S, 'Later')[0].overrideTtsVoices.qwen.variants).toBeUndefined();
      return rows;
    }
    expect(onDisk(S, 'Later')[0].overrideTtsVoices.qwen.variants).toEqual({ sad });
    return reduce(
      withSavedVoices(rows, rows, castVoices),
      castSlice.actions.setCharacterEmotionVariant({ characterId: 'eliza', emotion: 'sad', voiceId: sad.name }),
    );
  };

  it.each(Object.keys(DESIGNS))('%s: a drawer Save on Qwen keeps the variant', async (how) => {
    const S = `drawer-variant-${Object.keys(DESIGNS).indexOf(how)}`;
    const qwen = { name: 'qwen-eliza' };
    const [row] = await designed(S, how, {
      ttsEngine: 'kokoro',
      overrideTtsVoices: { qwen, kokoro: { name: 'bf_emma' } },
    });
    /* What Save changes writes for a picked Qwen voice (profile-drawer.tsx). */
    const own = withoutBorrowedVoice(row);
    const slots = { ...own.overrideTtsVoices, qwen: { ...own.overrideTtsVoices?.qwen, ...qwen } };
    await save(S, 'Later', [{ ...own, ttsEngine: 'qwen', overrideTtsVoices: slots }]);
    expect(onDisk(S, 'Later')[0].overrideTtsVoices.qwen).toEqual({ ...qwen, variants: { sad } });
  });

  /* #6867 -- with a My voice in the Qwen slot the emotion is refused; the Coqui voice stays all the same. */
  const my = SOURCES['a My voices design'].overrideTtsVoices;
  const QWEN_SLOTS: Record<string, [Row, unknown?]> = {
    'beside a design': [{ name: 'qwen-eliza' }],
    'beside a My voice, which refuses it': [my.qwen, expect.stringContaining('uses a voice from My voices')],
  };
  it.each(
    Object.keys(DESIGNS).flatMap((how) => Object.keys(QWEN_SLOTS).map((slot) => [how, slot] as const)),
  )('%s, %s: the next cast save keeps the Coqui voice', async (how, slot) => {
    const S = `coqui-variant-${Object.keys(DESIGNS).indexOf(how)}-${Object.keys(QWEN_SLOTS).indexOf(slot)}`;
    const [qwen, refused] = QWEN_SLOTS[slot];
    const source: Row = { ttsEngine: 'coqui', overrideTtsVoices: { ...my, qwen } };
    const rows = await designed(S, how, source, refused);
    await save(S, 'Later', rows.map((r) => ({ ...r, name: 'Eliza C.' })));
    const [saved] = onDisk(S, 'Later');
    expect(saved.overrideTtsVoices.coqui).toEqual(source.overrideTtsVoices.coqui);
    expect(await renderVoice(saved, 'kokoro')).toBe('xtts-lib');
  });
});

describe('removing an emotion variant that a linked row borrows (#6259)', () => {
  const remove = (S: string, emotion = 'angry') =>
    request(app).delete(`/api/books/${idOf(S, 'Later')}/cast/eliza/emotion-variant/${emotion}`);
  const variants = { angry: { name: 'qwen-u-src__angry' }, sad: { name: 'qwen-u-src__sad' } };
  const source = { ...SOURCES['a design'], overrideTtsVoices: { qwen: { name: 'qwen-u-src', variants } } };

  it.each([
    ['nothing of its own', {}],
    ['a Kokoro pick', { overrideTtsVoices: { kokoro: { name: 'am_onyx' } } }],
  ])('takes it off a row with %s, and leaves the earlier book', async (name, own) => {
    const S = `variant-${name}`;
    writeBook(S, 'Source', [eliza({ voiceId: 'eliza', ...source })]);
    writeBook(S, 'Later', [eliza({ ...link(S, 'Source'), ...own })]);
    const before = await openBook(S, 'Later');
    expect(before[0].overrideTtsVoices.qwen.variants).toEqual(variants);

    const res = await remove(S);
    expect(res.status).toBe(200);
    const held = withSavedVoices(before, before, res.body.castVoices);
    const left = { name: 'qwen-u-src', variants: { sad: variants.sad } };
    expect(held[0].overrideTtsVoices.qwen).toEqual(left);
    expect(onDisk(S, 'Later')[0].overrideTtsVoices.qwen).toEqual(left);
    /* It stays removed: after the next save, and on a fresh open. */
    await save(S, 'Later', held);
    expect((await openBook(S, 'Later'))[0].overrideTtsVoices.qwen).toEqual(left);
    expect(await renderVoice(onDisk(S, 'Later')[0], 'qwen')).toBe('qwen-u-src');
    expect(onDisk(S, 'Source')[0].overrideTtsVoices.qwen.variants).toEqual(variants);
  });

  it('writes nothing for an emotion the row does not have', async () => {
    const S = 'variant-absent';
    writeBook(S, 'Source', [eliza({ voiceId: 'eliza', ...source })]);
    writeBook(S, 'Later', [eliza(link(S, 'Source'))]);
    const bytes = readFileSync(castFile(S, 'Later'), 'utf8');
    expect((await remove(S, 'whisper')).status).toBe(200);
    expect(readFileSync(castFile(S, 'Later'), 'utf8')).toBe(bytes);
  });
});

describe('a change is saved, but cast.json cannot be read back (#6259)', () => {
  const book = (id: string) => `/api/books/${idOf('locked', id)}`;
  const cases: Record<string, (title: string) => Promise<request.Response>> = {
    'a pick': (title) =>
      request(app)
        .put('/api/voices/eliza/override')
        .send({ override: { engine: 'kokoro', name: 'am_onyx' }, scope: 'book', bookId: idOf('locked', title) }),
    "a Don't reuse": (title) =>
      request(app)
        .post(`${book(title)}/cast/eliza/decline-voice-link`)
        .send({ fromBookId: idOf('locked', 'Source') }),
    'a removed variant': (title) => request(app).delete(`${book(title)}/cast/eliza/emotion-variant/angry`),
    'a cast save': (title) =>
      request(app)
        .put(`${book(title)}/state`)
        .send({ slice: 'cast', patch: { characters: [eliza({ ...link('locked', 'Source'), name: 'E.' })] } }),
  };
  it.each(Object.keys(cases))('%s succeeds, without the voices', async (name) => {
    const title = `Held-${Object.keys(cases).indexOf(name)}`;
    writeBook('locked', 'Source', [eliza({ voiceId: 'eliza', ...SOURCES['a design'] })]);
    writeBook('locked', title, [eliza(link('locked', 'Source'))]);
    const bytes = readFileSync(castFile('locked', title), 'utf8');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    lockedAfterWrite.title = title;
    try {
      const res = await cases[name](title);
      expect(lockedAfterWrite.written).toBe(true);
      expect(res.status).toBeLessThan(300);
      expect(res.body.castVoices).toBeUndefined();
      expect(log.mock.calls.some(([m]) => String(m).startsWith('[cast-voices]'))).toBe(true);
    } finally {
      Object.assign(lockedAfterWrite, { title: '', written: false });
      log.mockRestore();
    }
    expect(readFileSync(castFile('locked', title), 'utf8')).not.toBe(bytes);
  });

  it('a pick succeeds when the book itself cannot be found again', async () => {
    writeBook('locked', 'Gone', [eliza()]);
    Object.assign(lockedAfterWrite, { title: 'Gone', bookToo: true });
    try {
      expect((await cases['a pick']('Gone')).status).toBe(204);
      expect(lockedAfterWrite.written).toBe(true);
    } finally {
      Object.assign(lockedAfterWrite, { title: '', written: false, bookToo: false });
    }
    expect(onDisk('locked', 'Gone')[0].overrideTtsVoices).toEqual({ kokoro: { name: 'am_onyx' } });
  });
});

/* #6386 — the first save copies the linked voice onto the row; the tab still holds it as borrowed. */
describe('a later save from the same tab keeps the voice an earlier save copied (#6386)', () => {
  const KOKORO: Row = SOURCES['a design and presets, on Kokoro'];
  const COQUI: Row = { ...KOKORO, ttsEngine: 'coqui' };
  const books = (S: string, source: Row, own: Row) => {
    writeBook(S, 'Source', [eliza({ voiceId: 'eliza', ...source })]);
    writeBook(S, 'Other', [eliza({ voiceId: 'eliza', ...OTHER })]);
    writeBook(S, 'Later', [eliza({ ...analysisLink(S, 'Source'), ...own })]);
  };
  const saved = (S: string) => onDisk(S, 'Later')[0];
  const rename = (S: string, rows: Row[], n: number) =>
    save(S, 'Later', rows.map((r) => ({ ...r, name: `Eliza ${n}` })));

  it('after Unassign, over two more edits', async () => {
    const S = 'again-unassign';
    const lib = { libraryUuid: 'lib', provenance: 'designed' };
    books(S, KOKORO, {
      overrideTtsVoices: { qwen: { name: 'qwen-lib', ...lib }, coqui: { name: 'xtts-lib', ...lib } },
    });
    const res = await request(app).delete(
      `/api/voice-library/lib/assign?bookId=${idOf(S, 'Later')}&characterId=eliza`,
    );
    expect(res.status).toBe(200);
    /* A remove on a linked row takes her back to the linked voice at once (plan 317). */
    expect(saved(S).overrideTtsVoices).toEqual(KOKORO.overrideTtsVoices);
    let rows = await openBook(S, 'Later');
    for (const n of [1, 2, 3]) {
      rows = await rename(S, rows, n);
      expect(saved(S).overrideTtsVoices).toEqual(KOKORO.overrideTtsVoices);
      expect(await renderVoice(saved(S), 'kokoro')).toBe('bf_emma');
      /* Still borrowed in the tab, so that a new link replaces it. */
      expect(rows[0].borrowedVoice.overrideTtsVoices).toEqual(KOKORO.overrideTtsVoices);
    }
  });

  const OWN: Record<string, Row> = {
    'an empty map': {},
    'a Gemini pick': { gemini: { name: 'Puck' } },
    'a Kokoro pick': { kokoro: { name: 'am_onyx' } },
    'a Coqui pick': { coqui: { name: 'Craig Gutsy' } },
  };
  const cases = [KOKORO, COQUI].flatMap((source) =>
    Object.keys(OWN).map((name) => [source.ttsEngine as string, name] as const),
  );
  it.each(cases)('from a %s source, beside %s', async (engine, name) => {
    const S = `again-${engine}-${name}`.replaceAll(' ', '-');
    const source = engine === 'coqui' ? COQUI : KOKORO;
    books(S, source, { overrideTtsVoices: OWN[name] });
    const slots = { ...source.overrideTtsVoices, ...OWN[name] };
    let rows = await openBook(S, 'Later');
    for (const n of [1, 2, 3]) {
      rows = await rename(S, rows, n);
      expect(saved(S).overrideTtsVoices).toEqual(slots);
      expect(saved(S)).toMatchObject({ voiceUuid: 'u-src', ttsEngine: engine });
      expect(await renderVoice(saved(S), 'kokoro')).toBe(slots[engine].name);
    }
  });

  it('leaves a slot as cast.json has it now, changed or removed', async () => {
    const S = 'again-removed-on-disk';
    books(S, KOKORO, { overrideTtsVoices: {} });
    let rows = await rename(S, await openBook(S, 'Later'), 1);
    /* Another tab or route took the Coqui voice off the row and picked another Kokoro voice;
       this tab still shows what it had. */
    const { coqui: _gone, ...others } = saved(S).overrideTtsVoices;
    const left = { ...others, kokoro: { name: 'am_onyx' } };
    writeBook(S, 'Later', [{ ...saved(S), overrideTtsVoices: left }]);
    for (const n of [2, 3]) {
      rows = await rename(S, rows, n);
      expect(saved(S).overrideTtsVoices).toEqual(left);
    }
  });

  it('leaves out a borrowed slot that the tab no longer sends', async () => {
    const S = 'again-removed-in-tab';
    books(S, KOKORO, { overrideTtsVoices: {} });
    let rows = await rename(S, await openBook(S, 'Later'), 1);
    const { coqui: _gone, ...left } = rows[0].overrideTtsVoices;
    rows = [{ ...rows[0], overrideTtsVoices: left }];
    for (const n of [2, 3]) {
      rows = await rename(S, rows, n);
      expect(saved(S).overrideTtsVoices).toEqual(left);
    }
  });

  /* Another tab, or the earlier book, picks a voice on an engine this tab holds nothing for. */
  const pick = async (S: string, engine: string, name: string, row: { characterId?: string } = {}) => {
    const res = await request(app)
      .put('/api/voices/eliza/override')
      .send({ override: { engine, name }, scope: 'series', bookId: idOf(S, 'Later'), ...row });
    expect(res.status).toBeLessThan(300);
    expect(saved(S).overrideTtsVoices[engine]).toEqual({ name });
  };
  it.each([
    ['a design', 'kokoro', 'am_onyx'],
    ['a design', 'coqui', 'Craig Gutsy'],
    ['a design', 'gemini', 'Zephyr'],
    ['a design and presets, on Kokoro', 'gemini', 'Zephyr'],
    ['a My voices design', 'kokoro', 'am_onyx'],
  ])('keeps a voice picked elsewhere, from %s, on %s', async (source, engine, name) => {
    const S = `again-elsewhere-${engine}-${source}`.replaceAll(' ', '-').replaceAll(',', '');
    books(S, SOURCES[source], {});
    let rows = await rename(S, await openBook(S, 'Later'), 1);
    await pick(S, engine, name);
    const picked = saved(S).overrideTtsVoices;
    for (const n of [2, 3]) {
      rows = await rename(S, rows, n);
      expect(saved(S).overrideTtsVoices).toEqual(picked);
      expect(await renderVoice(saved(S), 'kokoro')).toBe(name);
    }
  });

  it('keeps a voice picked elsewhere, beside a pick of its own, from a source with no uuid', async () => {
    const S = 'again-elsewhere-own-map';
    books(S, SOURCES['an old design with no uuid'], { overrideTtsVoices: { gemini: { name: 'Puck' } } });
    let rows = await rename(S, await openBook(S, 'Later'), 1);
    /* Her Gemini pick makes her a row with a voice of her own, which a pick by voice id passes over
       unless it names her, as the drawer does (#6604). */
    await pick(S, 'coqui', 'Craig Gutsy', { characterId: 'eliza' });
    const picked = saved(S).overrideTtsVoices;
    for (const n of [2, 3]) {
      rows = await rename(S, rows, n);
      expect(saved(S).overrideTtsVoices).toEqual(picked);
    }
  });

  /* The save keeps what it was never told of, so a slot cleared here has to leave cast.json
     first: Unassign writes it. */
  it('does not bring back a voice of its own that this tab cleared', async () => {
    const S = 'again-cleared';
    const own = { name: 'xtts-own', libraryUuid: 'own', provenance: 'designed' };
    books(S, SOURCES['a design'], {});
    let rows = await rename(S, await openBook(S, 'Later'), 1);
    /* Assigned in this tab after the copy: what the assign route writes, and the tab's mirror. */
    writeBook(S, 'Later', [{ ...saved(S), overrideTtsVoices: { ...saved(S).overrideTtsVoices, coqui: own } }]);
    rows = reduce(
      rows,
      castSlice.actions.setOverrideVoiceName({ characterId: 'eliza', engine: 'coqui', ...own }),
    );
    rows = await rename(S, rows, 2);
    expect(saved(S).overrideTtsVoices.coqui).toEqual(own);
    const res = await request(app).delete(
      `/api/voice-library/own/assign?bookId=${idOf(S, 'Later')}&characterId=eliza`,
    );
    expect(res.status).toBe(200);
    rows = reduce(
      rows,
      castSlice.actions.clearOverrideVoiceSlot({ characterId: 'eliza', engine: 'coqui', libraryUuid: 'own' }),
    );
    for (const n of [3, 4]) {
      rows = await rename(S, rows, n);
      expect(saved(S).overrideTtsVoices.coqui).toBeUndefined();
    }
  });

  /* A manual link takes the lent slots off the tab's row itself. The route leaves the old link on
     disk, so the next save is one of a changed link. */
  const linkByHand = async (S: string, title: string) => {
    books(S, KOKORO, { overrideTtsVoices: {} });
    let rows = await rename(S, await openBook(S, 'Later'), 1);
    const res = await request(app)
      .post(`/api/books/${idOf(S, 'Later')}/cast/link-prior`)
      .send({ sourceCharacterId: 'eliza', targetBookId: idOf(S, title), targetCharacterId: 'eliza' });
    expect(res.status).toBe(200);
    rows = takeLink(rows, res.body);
    await rename(S, rows, 2);
  };

  it('does not bring the copied presets back after a manual link to another character', async () => {
    await linkByHand('again-manual', 'Other');
    expect(Object.keys(saved('again-manual').overrideTtsVoices)).toEqual(['qwen']);
  });

  it('keeps the copied presets after a manual link to the same character', async () => {
    await linkByHand('again-manual-same', 'Source');
    expect(saved('again-manual-same').overrideTtsVoices).toEqual(KOKORO.overrideTtsVoices);
  });

  it('keeps a pick made in the tab after the copy', async () => {
    const S = 'again-new-pick';
    books(S, KOKORO, { overrideTtsVoices: {} });
    let rows = await rename(S, await openBook(S, 'Later'), 1);
    rows = reduce(
      rows,
      castSlice.actions.setOverrideVoiceName({ characterId: 'eliza', engine: 'kokoro', name: 'am_onyx' }),
    );
    for (const n of [2, 3]) {
      rows = await rename(S, rows, n);
      expect(saved(S).overrideTtsVoices).toEqual({ ...KOKORO.overrideTtsVoices, kokoro: { name: 'am_onyx' } });
    }
  });

  it('keeps her voice when the match moves the link to another character of the same book', async () => {
    const S = 'again-relink-twin';
    books(S, SOURCES['an old design with no uuid'], { overrideTtsVoices: {} });
    writeBook(S, 'Source', [
      eliza({ voiceId: 'eliza', ...SOURCES['an old design with no uuid'] }),
      { ...eliza({ voiceId: 'twin', ...OTHER }), id: 'twin' },
    ]);
    writePt('qwen-eliza', 'eliza');
    writePt('qwen-u-other', 'other');
    const rows = await rename(S, await openBook(S, 'Later'), 1);
    await save(
      S,
      'Later',
      rows.map((r) => ({ ...r, voiceId: 'twin', matchedFrom: { ...r.matchedFrom, characterId: 'twin' } })),
    );
    expect(await playedBytes(saved(S))).toBe('eliza');
    hasOwnVoiceUnder(saved(S), S, 'Source', 'twin');
  });

  /* A source with no uuid: nothing else holds the old voice on the row. */
  /* A My voices slot goes by its entry, so its name says which file plays. A design with no uuid
     gets a copy of the file under a name of her own, so its bytes say it. */
  const moveToOther = async (S: string, source: Row) => {
    books(S, source, { overrideTtsVoices: {} });
    const rows = await rename(S, await openBook(S, 'Later'), 1);
    await save(S, 'Later', rows.map((r) => ({ ...r, ...link(S, 'Other') })));
    hasOwnVoiceUnder(saved(S), S, 'Other', 'eliza');
  };

  it('keeps her voice when the match moves the link, from a My voices design', async () => {
    const S = 'again-relink-lib';
    await moveToOther(S, SOURCES['a My voices design']);
    expect(await renderVoice(saved(S), 'kokoro')).toBe('qwen-lib');
  });

  it('keeps her voice when the match moves the link, from an old design with no uuid', async () => {
    const S = 'again-relink-no-uuid';
    writePt('qwen-eliza', 'eliza');
    writePt('qwen-u-other', 'other');
    await moveToOther(S, SOURCES['an old design with no uuid']);
    expect(await playedBytes(saved(S))).toBe('eliza');
  });
});
