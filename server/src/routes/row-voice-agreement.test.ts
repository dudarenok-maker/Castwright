/* #6259 -- for every cast row, the voice in its label, the voice Play asks for and the voice a
   render picks are the same, before and after a cast save. Runs the real routes on a temp
   workspace together with the client's own functions, which no other test does: each side's unit
   tests pass while the two disagree. */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import type { CastCharacter } from '../tts/synthesise-chapter.js';
import type { TtsEngine } from '../tts/index.js';

/* Rows cross the HTTP boundary as plain JSON. */
type Row = Record<string, any>;
type Engine = 'kokoro' | 'coqui' | 'qwen';

/* The client modules, by path: they are outside this package's rootDir, so tsc must not follow. */
const clientLib = (file: string) =>
  import(/* @vite-ignore */ new URL(`../../../src/lib/${file}`, import.meta.url).href);

interface ClientFns {
  resolveDisplayTtsVoice: (row: Row, card: Row | undefined, engine: Engine) => { name: string };
  rowSampleSubject: (base: Row, row: Row, engine: Engine) => Row;
  findVoiceForCharacter: (row: Row, cards: Row[], current: boolean) => Row | undefined;
  buildCharacterHint: (row: Row) => object;
  withSavedVoices: (now: Row[], before: Row[], saved: Row[]) => Row[];
  withoutBorrowedVoice: (row: Row) => Row;
  modelKeyForEngineChoice: (choice: string, session: string) => string;
}

let workspaceRoot: string;
let app: Express;
let client: ClientFns;
let writeEntry: typeof import('../workspace/voice-library.js').writeEntry;
let renderVoices: (rows: Row[], engine: Engine) => Promise<Record<string, string>>;
let playVoice: (row: Row, subject: Row, engine: Engine) => string;
const envBefore = { ws: process.env.WORKSPACE_DIR, us: process.env.USER_SETTINGS_FILE };

const AUTHOR = 'Agreement Author';
const idOf = (series: string, title: string) => `agree__${series}__${title}`;
const castFile = (series: string, title: string) =>
  join(workspaceRoot, 'books', AUTHOR, series, title, '.audiobook', 'cast.json');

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
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-row-voice-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.USER_SETTINGS_FILE = join(workspaceRoot, 'user-settings.json');
  const { voicesRouter } = await import('./voices.js');
  const { bookStateRouter } = await import('./book-state.js');
  const { castDeclineVoiceLinkRouter } = await import('./cast-decline-voice-link.js');
  const { seriesCastRouter } = await import('./series-cast.js');
  const { voiceLibraryRouter } = await import('./voice-library.js');
  ({ writeEntry } = await import('../workspace/voice-library.js'));
  const { withoutDeadSlots } = await import('../workspace/borrowed-voice-link.js');
  const { hydrateCastReusedVoices } = await import('../tts/hydrate-reused-voice-workspace.js');
  const { pickVoiceForEngine } = await import('../tts/voice-mapping.js');
  const { toVoiceLike, buildHintFromCast } = await import('../tts/synthesise-chapter.js');
  app = express();
  app.use(express.json());
  app.use('/api/voices', voicesRouter);
  app.use('/api/books', bookStateRouter);
  app.use('/api/books', castDeclineVoiceLinkRouter);
  app.use('/api/books', seriesCastRouter);
  app.use('/api/voice-library', voiceLibraryRouter);
  /* What generation.ts does to the rows on disk before it picks a voice. */
  renderVoices = async (rows, engine) => {
    const cast = await hydrateCastReusedVoices(await withoutDeadSlots(rows as CastCharacter[]));
    return Object.fromEntries(
      cast.map((c) => [
        c.id,
        pickVoiceForEngine((c.ttsEngine ?? engine) as TtsEngine, toVoiceLike(c), buildHintFromCast(c)),
      ]),
    );
  };
  playVoice = (row, subject, engine) =>
    pickVoiceForEngine(engine, subject as never, client.buildCharacterHint(row) as never);
  client = {
    ...(await clientLib('tts-voice-mapping.ts')),
    ...(await clientLib('voice-character-link.ts')),
    ...(await clientLib('build-character-hint.ts')),
    ...(await clientLib('saved-voices.ts')),
    ...(await clientLib('tts-models.ts')),
  } as ClientFns;
});

afterAll(() => {
  if (envBefore.ws === undefined) delete process.env.WORKSPACE_DIR;
  else process.env.WORKSPACE_DIR = envBefore.ws;
  if (envBefore.us === undefined) delete process.env.USER_SETTINGS_FILE;
  else process.env.USER_SETTINGS_FILE = envBefore.us;
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function openBook(series: string, title: string): Promise<Row[]> {
  const res = await request(app).get(`/api/books/${idOf(series, title)}/state`);
  expect(res.status).toBe(200);
  return res.body.cast.characters;
}

/** Label, Play and render of every row a tab holds; the three must agree. Returns the voices. */
async function voicesOf(series: string, title: string, held: Row[], engine: Engine) {
  const cards = await request(app).get(
    `/api/voices?engine=${engine}&currentBookId=${encodeURIComponent(idOf(series, title))}`,
  );
  expect(cards.status).toBe(200);
  const onDisk = JSON.parse(readFileSync(castFile(series, title), 'utf8')).characters as Row[];
  const render = await renderVoices(onDisk, engine);
  for (const row of held) {
    const card = client.findVoiceForCharacter(row, cards.body.voices, true);
    const rowEngine: Engine = row.ttsEngine ?? engine;
    const subject = client.rowSampleSubject(card ?? {}, row, rowEngine);
    expect(
      {
        label: client.resolveDisplayTtsVoice(row, card, engine).name,
        play: playVoice(row, subject, rowEngine),
      },
      `${title} / ${row.id}`,
    ).toEqual({ label: render[row.id], play: render[row.id] });
  }
  return render;
}

const eliza = (extra: Row = {}): Row => ({ id: 'eliza', name: 'Eliza', gender: 'female', ...extra });
const marcus = (extra: Row = {}): Row => ({
  id: 'marcus',
  name: 'Marcus',
  gender: 'male',
  voiceId: 'eliza',
  ...extra,
});
const linkTo = (series: string, title: string) => ({
  voiceId: 'eliza',
  matchedFrom: { bookId: idOf(series, title), characterId: 'eliza', bookTitle: title },
});
const pin = (engine: Engine, name: string) => ({
  ttsEngine: engine,
  overrideTtsVoices: { [engine]: { name } },
});
const design = { qwen: { name: 'qwen-u-src' } };

interface Case {
  name: string;
  engine: Engine;
  books: Array<[title: string, rows: Row[]]>;
  assign?: { title: string; id: string };
  /** The voice of rows the case is about; every other row only has to agree with itself. */
  expected: Record<string, string>;
}

const linkedTo = (name: string, engine: Engine, source: Row, voice: string): Case => ({
  name,
  engine,
  books: [
    ['Source', [eliza({ voiceId: 'eliza', voiceUuid: 'u-src', ...source })]],
    ['Later', [eliza(linkTo(name, 'Source'))]],
  ],
  expected: { 'Later/eliza': voice },
});

const CASES: Case[] = [
  {
    name: 'linked, Book Two assigned',
    engine: 'kokoro',
    books: [
      ['Book One', [eliza({ voiceId: 'eliza' })]],
      ['Book Two', [eliza(linkTo('linked, Book Two assigned', 'Book One'))]],
    ],
    assign: { title: 'Book Two', id: 'eliza' },
    expected: { 'Book Two/eliza': 'am_onyx' },
  },
  {
    name: 'linked, the assigned book sorts first',
    engine: 'kokoro',
    books: [
      ['Z Book', [eliza({ voiceId: 'eliza' })]],
      ['A Sequel', [eliza(linkTo('linked, the assigned book sorts first', 'Z Book'))]],
    ],
    assign: { title: 'A Sequel', id: 'eliza' },
    expected: { 'A Sequel/eliza': 'am_onyx' },
  },
  ...([false, true] as const).map((marcusFirst): Case => ({
    name: `borrowed id, ${marcusFirst ? 'Marcus' : 'Eliza'} first`,
    engine: 'kokoro',
    books: [['Book', marcusFirst ? [marcus(), eliza()] : [eliza(), marcus()]]],
    assign: { title: 'Book', id: 'marcus' },
    expected: { 'Book/marcus': 'am_onyx' },
  })),
  {
    name: 'borrowed id, Eliza has her own pick',
    engine: 'kokoro',
    books: [['Book', [eliza(pin('kokoro', 'bf_emma')), marcus()]]],
    assign: { title: 'Book', id: 'marcus' },
    expected: { 'Book/marcus': 'am_onyx', 'Book/eliza': 'bf_emma' },
  },
  {
    name: 'a pick in the old single field',
    engine: 'kokoro',
    books: [['Book', [eliza({ overrideTtsVoice: { engine: 'kokoro', name: 'bf_emma' } })]]],
    expected: { 'Book/eliza': 'bf_emma' },
  },
  linkedTo(
    'source on Kokoro beside a design',
    'kokoro',
    { ttsEngine: 'kokoro', overrideTtsVoices: { ...design, kokoro: { name: 'am_onyx' } } },
    'am_onyx',
  ),
  linkedTo(
    'source on Qwen, Kokoro project',
    'kokoro',
    { ttsEngine: 'qwen', overrideTtsVoices: design },
    'qwen-u-src',
  ),
  linkedTo(
    'source pinned to Kokoro, Qwen project',
    'qwen',
    { ttsEngine: 'kokoro', overrideTtsVoices: { ...design, kokoro: { name: 'bf_emma' } } },
    'bf_emma',
  ),
  linkedTo(
    'source pinned to Kokoro, Coqui project',
    'coqui',
    { ttsEngine: 'kokoro', overrideTtsVoices: { ...design, kokoro: { name: 'am_onyx' } } },
    'am_onyx',
  ),
];

describe('label, Play and render agree for every row (#6259)', () => {
  it.each(CASES)('$name', async ({ name, engine, books, assign, expected }) => {
    for (const [title, rows] of books) writeBook(name, title, rows);
    const held = new Map<string, Row[]>();
    for (const [title] of books) held.set(title, await openBook(name, title));

    const check = async () => {
      const seen: Record<string, string> = {};
      for (const [title, rows] of held) {
        const voices = await voicesOf(name, title, rows, engine);
        for (const [id, voice] of Object.entries(voices)) seen[`${title}/${id}`] = voice;
      }
      return seen;
    };
    const first = await check();

    if (assign) {
      expect(first[`${assign.title}/${assign.id}`]).not.toBe('am_onyx');
      const before = held.get(assign.title)!;
      const res = await request(app)
        .put(`/api/voices/${assign.id}/override`)
        .send({
          override: { engine: 'kokoro', name: 'am_onyx' },
          scope: 'book',
          bookId: idOf(name, assign.title),
        });
      expect(res.status).toBe(200);
      held.set(assign.title, client.withSavedVoices(before, before, res.body.castVoices));
      /* Only the assigned row changed its voice. */
      expect(await check()).toEqual({ ...first, [`${assign.title}/${assign.id}`]: 'am_onyx' });
    }

    /* A cast save, from the rows the tab holds, then a fresh open. */
    for (const [title, rows] of held) {
      const res = await request(app)
        .put(`/api/books/${idOf(name, title)}/state`)
        .send({ slice: 'cast', patch: { characters: rows } });
      expect(res.status).toBe(200);
      held.set(title, client.withSavedVoices(rows, rows, res.body.castVoices));
    }
    expect(await check()).toMatchObject(expected);
    for (const [title] of books) held.set(title, await openBook(name, title));
    expect(await check()).toMatchObject(expected);
  });
});

describe('the rows a voice route answers with (#6259)', () => {
  it('a save that links a row returns what the row renders with', async () => {
    const S = 'save-links';
    writeBook(S, 'Source', [
      eliza({ voiceId: 'eliza', voiceUuid: 'u-src', ttsEngine: 'qwen', overrideTtsVoices: design }),
    ]);
    writeBook(S, 'Later', [eliza()]);
    const linked = [eliza(linkTo(S, 'Source'))];
    const res = await request(app)
      .put(`/api/books/${idOf(S, 'Later')}/state`)
      .send({ slice: 'cast', patch: { characters: linked } });
    expect(res.status).toBe(200);
    const voice = { ttsEngine: 'qwen', voiceUuid: 'u-src', overrideTtsVoices: design };
    expect(res.body.castVoices).toEqual([{ id: 'eliza', voiceId: 'eliza', ...voice, borrowedVoice: voice }]);
    const now = client.withSavedVoices(linked, linked, res.body.castVoices);
    expect(await voicesOf(S, 'Later', now, 'kokoro')).toEqual({ eliza: 'qwen-u-src' });
  });

  /* Eliza's drawer writes by voice id. Marcus only borrowed it, so the route passes over him. */
  it.each([
    ['a pick', { engine: 'kokoro', name: 'am_onyx' }, 'am_onyx'],
    ['Auto', null, undefined],
  ])('%s in the drawer of Eliza leaves the pick of Marcus', async (_, override, picked) => {
    const S = `drawer-${override ? 'set' : 'clear'}`;
    const old = { overrideTtsVoice: { engine: 'kokoro', name: 'bf_emma' } };
    writeBook(S, 'Book', [
      eliza(old),
      marcus({ matchedFrom: { bookTitle: 'Elsewhere' }, ...pin('kokoro', 'bm_george') }),
    ]);
    const before = await openBook(S, 'Book');
    const res = await request(app)
      .put('/api/voices/eliza/override')
      .send({ override, bookId: idOf(S, 'Book') });
    expect(res.status).toBe(200);
    const now = client.withSavedVoices(before, before, res.body.castVoices);
    const voices = await voicesOf(S, 'Book', now, 'kokoro');
    expect(voices.marcus).toBe('bm_george');
    if (picked) expect(voices.eliza).toBe(picked);
    else expect(voices.eliza).not.toBe('bf_emma');
  });

  it('a clear of a linked row whose source keeps its voice says so', async () => {
    const S = 'clear-linked';
    writeBook(S, 'Source', [
      eliza({
        voiceId: 'eliza',
        voiceUuid: 'u-src',
        ttsEngine: 'kokoro',
        overrideTtsVoices: { ...design, kokoro: { name: 'bf_emma' } },
      }),
    ]);
    writeBook(S, 'Later', [eliza({ ...linkTo(S, 'Source'), ...pin('kokoro', 'am_onyx') })]);
    const before = await openBook(S, 'Later');
    const res = await request(app)
      .put('/api/voices/eliza/override')
      .send({ override: null, scope: 'book', bookId: idOf(S, 'Later') });
    expect(res.status).toBe(200);
    const now = client.withSavedVoices(before, before, res.body.castVoices);
    expect(await voicesOf(S, 'Later', now, 'kokoro')).toEqual({ eliza: 'bf_emma' });
  });

  /* The voice of the later row is the link's alone: its cast.json holds none. */
  const qwenLink = (S: string) => {
    writeBook(S, 'Source', [
      eliza({ voiceId: 'eliza', voiceUuid: 'u-src', ttsEngine: 'qwen', overrideTtsVoices: design }),
    ]);
    writeBook(S, 'Later', [eliza(linkTo(S, 'Source'))]);
  };

  it('"Don\'t reuse" answers with a row that lost the voice of the link', async () => {
    qwenLink('decline');
    const before = await openBook('decline', 'Later');
    expect(before[0].overrideTtsVoices).toEqual(design);
    const res = await request(app)
      .post(`/api/books/${idOf('decline', 'Later')}/cast/eliza/decline-voice-link`)
      .send({ fromBookId: idOf('decline', 'Source') });
    expect(res.status).toBe(200);
    const [row] = client.withSavedVoices(before, before, res.body.castVoices);
    /* Plan 317, "Don't reuse": she keeps the voice she played, on a file of her own. */
    const own = `qwen-${res.body.voiceUuid}`;
    expect(own).not.toBe('qwen-u-src');
    expect(row.overrideTtsVoices.qwen.name).toBe(own);
    const [stored] = JSON.parse(readFileSync(castFile('decline', 'Later'), 'utf8')).characters;
    expect(row.overrideTtsVoices.qwen).toEqual(stored.overrideTtsVoices.qwen);
    await voicesOf('decline', 'Later', [{ ...row, matchedFrom: undefined }], 'kokoro');
  });

  it('the series cast serves the rows of the other books the same way', async () => {
    qwenLink('series');
    const res = await request(app).get(`/api/books/${idOf('series', 'Source')}/series-cast`);
    expect(res.status).toBe(200);
    expect(res.body.characters).toEqual([
      expect.objectContaining({
        sourceBookId: idOf('series', 'Later'),
        ttsEngine: 'qwen',
        voiceUuid: 'u-src',
        overrideTtsVoices: design,
      }),
    ]);
  });

  /* The engine comes from the link alone, and a voice of the row's own cuts it off. */
  const assignMine = async (S: string, provenance: 'designed' | 'cloned') => {
    qwenLink(S);
    const before = await openBook(S, 'Later');
    expect(before[0].ttsEngine).toBe('qwen');
    const now = new Date().toISOString();
    const consent = { personName: 'Mum', relationship: 'family-with-permission', permittedUse: 'personal', attestedAt: now, attestedBy: 'Mum' } as const;
    await writeEntry({
      voiceUuid: S,
      name: 'Mine',
      provenance,
      tags: [],
      pinned: false,
      engines: { qwen: { status: 'ready' } },
      ...(provenance === 'cloned' ? { consent } : {}),
      createdAt: now,
      updatedAt: now,
    });
    /* What the Cast page sends (voice-library-panel.tsx). */
    const choice = client.withoutBorrowedVoice(before[0]).ttsEngine ?? 'default';
    const res = await request(app).post(`/api/voice-library/${S}/assign`).send({
      bookId: idOf(S, 'Later'),
      characterId: 'eliza',
      modelKey: client.modelKeyForEngineChoice(choice, 'kokoro-v1'),
    });
    return { before, res };
  };

  it('a My voices assign answers with a row that lost the engine of the link', async () => {
    const S = 'assign-mine';
    const { before, res } = await assignMine(S, 'designed');
    expect(res.status).toBe(200);
    const now = client.withSavedVoices(before, before, res.body.castVoices);
    expect(now[0].overrideTtsVoices.qwen.name).toBe(`qwen-${S}`);
    expect((await voicesOf(S, 'Later', now, 'kokoro')).eliza).not.toContain('qwen');
    /* The engine the user picks then is stored, though the link has the same one. */
    const saved = await request(app)
      .put(`/api/books/${idOf(S, 'Later')}/state`)
      .send({ slice: 'cast', patch: { characters: [{ ...now[0], ttsEngine: 'qwen' }] } });
    expect(saved.status).toBe(200);
    expect(await voicesOf(S, 'Later', await openBook(S, 'Later'), 'kokoro')).toEqual({ eliza: `qwen-${S}` });
  });

  it('a cloned My voices voice is refused for the engine that a render would use', async () => {
    const { res } = await assignMine('assign-clone', 'cloned');
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('this book is set to kokoro');
  });

  it('answers 204 with no book named', async () => {
    writeBook('no-book', 'Book', [eliza({ voiceId: 'no-book-voice' })]);
    const res = await request(app)
      .put('/api/voices/no-book-voice/override')
      .send({ override: { engine: 'kokoro', name: 'am_onyx' } });
    expect(res.status).toBe(204);
  });
});
