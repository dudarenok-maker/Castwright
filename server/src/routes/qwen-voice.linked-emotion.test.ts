/* #6821 -- an emotion designed for a character who speaks through her link. "Plays" is read from
   the bytes of the file the render asks for, with the row hydrated as the generation does. The
   sidecar mock mints from the base file and answers 409 without one, like the real one. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import type { SynthesizeInput, SynthesizeOutput, TtsProvider } from '../tts/index.js';
import { held } from '../test-utils/held-state.js';

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return {
    ...actual,
    fetch: (...args: unknown[]) => (globalThis.fetch as unknown as (...a: unknown[]) => unknown)(...args),
  };
});
vi.mock('../gpu/gpu-load.js', () => ({
  withGpuLoad: async (fn: () => Promise<unknown>) => fn(),
  GpuBusyError: class GpuBusyError extends Error {
    code = 'GPU_BUSY';
  },
}));

vi.mock('../workspace/state-migrate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/state-migrate.js')>();
  const { heldRead } = await import('../test-utils/held-state.js');
  return { ...actual, readStateJsonWithRecovery: heldRead(actual.readStateJsonWithRecovery) };
});

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const QWEN_KEY = 'qwen3-tts-0.6b';

type Row = Record<string, any>;

let workspaceRoot: string;
let audioDir: string;
let app: Express;
let makeBookId: (a: string, s: string, t: string) => string;
let qwenVoicePtPath: (name: string) => string;
const fetchMock = vi.fn();
/** Runs while the sidecar renders. */
let duringRender: (() => void) | undefined;

const bookDir = (t: string) => join(workspaceRoot, 'books', AUTHOR, SERIES, t);
const bookId = (t: string) => makeBookId(AUTHOR, SERIES, t);
const castPath = (t: string) => join(bookDir(t), '.audiobook', 'cast.json');
const readRows = (t: string): Row[] => JSON.parse(readFileSync(castPath(t), 'utf8')).characters;
const readRow = (t: string, id = 'wren'): Row => readRows(t).find((c) => c.id === id)!;

function writeBook(t: string, position: number, rows: Row[], castConfirmed = true) {
  mkdirSync(join(bookDir(t), '.audiobook'), { recursive: true });
  writeFileSync(
    join(bookDir(t), '.audiobook', 'state.json'),
    JSON.stringify({
      bookId: bookId(t),
      manuscriptId: `m_${position}`,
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
  writeFileSync(castPath(t), JSON.stringify({ characters: rows }));
}

function writePt(name: string, bytes: string) {
  mkdirSync(dirname(qwenVoicePtPath(name)), { recursive: true });
  writeFileSync(qwenVoicePtPath(name), bytes);
}

const row = (extra: Row = {}): Row => ({
  id: 'wren',
  name: 'Wren',
  role: 'supporting',
  color: 'sky',
  voiceId: 'wren',
  voiceStyle: 'a bright voice',
  evidence: [{ quote: '"Hello there."' }],
  ...extra,
});
const designed = (uuid: string, extra: Row = {}): Row =>
  row({ voiceUuid: uuid, ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: `qwen-${uuid}` } }, ...extra });
const onMyVoice = (): Row =>
  row({ ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-lib', libraryUuid: 'lib', provenance: 'designed' } } });
const linkTo = (t: string): Row => ({ matchedFrom: { bookId: bookId(t), characterId: 'wren' }, voiceState: 'reused' });

const angry = (t: string, extra: Row = {}) =>
  request(app)
    .post(`/api/books/${bookId(t)}/cast/wren/design-voice`)
    .send({ emotion: 'angry', sampleVoiceId: 'wren__angry', modelKey: QWEN_KEY, ...extra });

/** The voice `lib` in My voices. */
async function writeMyVoice(readable = true) {
  writePt('qwen-lib', 'LIB-VOICE');
  if (!readable) return;
  const { writeEntry } = await import('../workspace/voice-library.js');
  await writeEntry({
    voiceUuid: 'lib',
    name: 'Lib',
    provenance: 'designed',
    tags: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    pinned: false,
    engines: { qwen: { artifactPath: 'voices/qwen/qwen-lib.pt', model: 'qwen3-tts' } },
  } as never);
}

/** What a line of Wren's plays in a render of `t`, and on which engine. The project is on Kokoro,
    so a row that loses the engine of its link is heard. */
async function plays(t: string, emotion?: string): Promise<string> {
  const { synthesiseChapter } = await import('../tts/synthesise-chapter.js');
  const { hydrateCastReusedVoices } = await import('../tts/hydrate-reused-voice-workspace.js');
  const { withoutDeadSlots } = await import('../workspace/borrowed-voice-link.js');
  const calls: SynthesizeInput[] = [];
  const provider: TtsProvider = {
    async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
      calls.push(input);
      return { pcm: Buffer.alloc(2), sampleRate: 24000, mimeType: 'audio/pcm' };
    },
  };
  await synthesiseChapter({
    sentences: [{ id: 1, chapterId: 1, characterId: 'wren', text: 'Stop right there.', ...(emotion ? { emotion } : {}) }],
    cast: (await hydrateCastReusedVoices(await withoutDeadSlots(readRows(t) as never[]))) as never,
    provider,
    modelKey: 'kokoro-v1',
    engine: 'kokoro',
    resolveRoute: (engine: string) => ({ provider, modelKey: engine === 'qwen' ? QWEN_KEY : 'kokoro-v1', engine }),
  } as never);
  expect(calls).toHaveLength(1);
  const voice = calls[0].voiceName;
  if (!voice.startsWith('qwen-')) return `not Qwen: ${voice}`;
  return existsSync(qwenVoicePtPath(voice)) ? readFileSync(qwenVoicePtPath(voice), 'utf8') : `no file: ${voice}`;
}

beforeAll(async () => {
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-linked-emotion-'));
  audioDir = mkdtempSync(join(tmpdir(), 'audiobook-linked-emotion-audio-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
  process.env.USER_SETTINGS_FILE = join(workspaceRoot, 'user-settings.json');
  vi.stubGlobal('fetch', fetchMock);
  const { qwenVoiceRouter } = await import('./qwen-voice.js');
  const { bookStateRouter } = await import('./book-state.js');
  ({ makeBookId, qwenVoicePtPath } = await import('../workspace/paths.js'));
  app = express();
  app.use(express.json());
  app.use('/api/books', qwenVoiceRouter);
  app.use('/api/books', bookStateRouter);
});

beforeEach(() => {
  for (const dir of ['books', 'voices', 'voice-library']) {
    rmSync(join(workspaceRoot, dir), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  duringRender = undefined;
  held.clear();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: unknown, init?: { body?: string }) => {
    const audio = {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'Content-Type': 'audio/L16', 'X-Sample-Rate': '24000' }),
      arrayBuffer: async () => new Uint8Array(24_000 * 2 * 0.3).buffer,
      json: async () => ({}),
    };
    if (!String(url).includes('/qwen/mint-variant')) return audio;
    const { baseVoiceId, variantVoiceId } = JSON.parse(init!.body!);
    if (!existsSync(qwenVoicePtPath(baseVoiceId))) {
      const detail = `base voice '${baseVoiceId}' not designed (no cached embedding).`;
      return new Response(JSON.stringify({ detail }), { status: 409, headers: { 'Content-Type': 'application/json' } });
    }
    writePt(variantVoiceId, `ANGRY ${readFileSync(qwenVoicePtPath(baseVoiceId), 'utf8')}`);
    duringRender?.();
    return audio;
  });
  writePt('qwen-k', 'K-VOICE');
});

afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(audioDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.VOICE_SAMPLE_AUDIO_DIR;
  delete process.env.USER_SETTINGS_FILE;
});

describe('an emotion for a character who speaks through her link (#6821)', () => {
  /** The states of her row on disk; each plays K through the link. */
  const HERS: Record<string, () => Row> = {
    'nothing of her own': () => row(linkTo('Book One')),
    'the uuid of the linked voice': () => row({ ...linkTo('Book One'), voiceUuid: 'k' }),
    'a mark that she shares the voice of another character': () => row({ ...linkTo('Book One'), voiceId: 'cal', sharedVoiceId: 'cal' }),
    'a mark that she has a voice of her own': () => row({ ...linkTo('Book One'), voiceId: 'cal', ownVoiceId: 'cal' }),
    'no persona of her own': () => row({ ...linkTo('Book One'), voiceStyle: undefined }),
  };

  it.each(Object.keys(HERS))('%s: her neutral lines stay, her angry lines are made from that voice', async (state) => {
    writeBook('Book One', 1, [designed('k')]);
    writeBook('Book Two', 2, [HERS[state]()]);
    expect(await plays('Book Two')).toBe('K-VOICE');

    const res = await angry('Book Two');

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await plays('Book Two')).toBe('K-VOICE');
    expect(await plays('Book Two', 'angry')).toBe('ANGRY K-VOICE');
    expect(await plays('Book One')).toBe('K-VOICE');
    expect(readFileSync(qwenVoicePtPath('qwen-k'), 'utf8')).toBe('K-VOICE');
  });

  it('an older file under her voice id is not taken for her voice', async () => {
    writePt('qwen-wren', 'OLD-VOICE');
    writeBook('Book One', 1, [designed('k')]);
    writeBook('Book Two', 2, [row(linkTo('Book One'))]);

    expect((await angry('Book Two')).status).toBe(200);

    expect(await plays('Book Two')).toBe('K-VOICE');
    expect(await plays('Book Two', 'angry')).toBe('ANGRY K-VOICE');
  });

  it('a linked voice with no uuid', async () => {
    writePt('qwen-wren', 'NAMED-VOICE');
    writeBook('Book One', 1, [row({ ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-wren' } } })]);
    writeBook('Book Two', 2, [row(linkTo('Book One'))]);

    expect((await angry('Book Two')).status).toBe(200);

    expect(await plays('Book Two')).toBe('NAMED-VOICE');
    expect(await plays('Book Two', 'angry')).toBe('ANGRY NAMED-VOICE');
  });

  it('through a second linked character with no voice of her own', async () => {
    writeBook('Book One', 1, [designed('k')]);
    writeBook('Book Two', 2, [row(linkTo('Book One'))]);
    writeBook('Book Three', 3, [row(linkTo('Book Two'))]);

    expect((await angry('Book Three')).status).toBe(200);

    for (const t of ['Book One', 'Book Two', 'Book Three']) expect(await plays(t), t).toBe('K-VOICE');
    expect(await plays('Book Three', 'angry')).toBe('ANGRY K-VOICE');
  });

  /** The linked book gives no voice. */
  const SILENT: Record<string, () => void> = {
    'the linked book is gone': () => {},
    'the linked book waits for its new analysis': () => {
      writeBook('Book One', 1, []);
      rmSync(castPath('Book One'));
    },
    'the linked book cannot be read': () => {
      writeBook('Book One', 1, []);
      writeFileSync(castPath('Book One'), '{"characters": [');
    },
    'the linked character is gone': () => writeBook('Book One', 1, []),
    'the linked character has no voice': () => writeBook('Book One', 1, [row()]),
  };
  const NO_LINKED_VOICE = '"Wren" is linked to a character whose voice cannot be found right now';

  it.each(Object.keys(SILENT))('%s: refused, and she gets the linked voice again when it is back', async (state) => {
    writePt('qwen-wren', 'OLD-VOICE');
    SILENT[state]();
    writeBook('Book Two', 2, [row({ ...linkTo('Book One'), voiceStyle: undefined })]);
    const before = readRow('Book Two');
    const neutral = await plays('Book Two');

    for (const extra of [{}, { persona: 'a bright voice' }, { persona: 'a bright voice', preview: true }]) {
      const res = await angry('Book Two', extra);
      expect(res.status).toBe(500);
      expect(res.body.error).toContain(NO_LINKED_VOICE);
    }

    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/qwen/mint-variant'))).toEqual([]);
    expect(readRow('Book Two')).toEqual(before);
    expect(await plays('Book Two')).toBe(neutral);
    writeBook('Book One', 1, [designed('k')]);
    expect(await plays('Book Two')).toBe('K-VOICE');
  });

  it('is refused when the linked book is analysed again during the render', async () => {
    writeBook('Book One', 1, [designed('k')]);
    writeBook('Book Two', 2, [row({ ...linkTo('Book One'), voiceUuid: 'k' })]);
    const before = readRow('Book Two');
    duringRender = () => rmSync(castPath('Book One'));

    const res = await angry('Book Two');

    expect(res.status).toBe(500);
    expect(res.body.error).toContain(NO_LINKED_VOICE);
    expect(readRow('Book Two')).toEqual(before);
    expect(existsSync(qwenVoicePtPath('qwen-k__angry'))).toBe(false);
    writeBook('Book One', 1, [designed('k')]);
    expect(await plays('Book Two')).toBe('K-VOICE');
  });

  /* The render plays a pick in the old format while the link gives nothing. */
  const oldPick = () => row({ ...linkTo('Book One'), ttsEngine: 'qwen', overrideTtsVoice: { engine: 'qwen', name: 'qwen-wren' } });

  it.each(['the linked book is gone', 'the linked character is gone'])('%s, and she plays a voice of her own: made from that', async (state) => {
    writePt('qwen-wren', 'OWN-VOICE');
    SILENT[state]();
    writeBook('Book Two', 2, [oldPick()]);
    expect(await plays('Book Two')).toBe('OWN-VOICE');

    const res = await angry('Book Two');

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await plays('Book Two')).toBe('OWN-VOICE');
    expect(await plays('Book Two', 'angry')).toBe('ANGRY OWN-VOICE');
  });

  it.each([
    ...Object.keys(SILENT).filter((state) => !/^the linked (book|character) is gone$/.test(state)),
    'the linked book has no readable state',
  ])('%s, and she plays a voice of her own until it is back: refused', async (state) => {
    writePt('qwen-wren', 'OWN-VOICE');
    if (SILENT[state]) SILENT[state]();
    else {
      writeBook('Book One', 1, [designed('k')]);
      writeFileSync(join(bookDir('Book One'), '.audiobook', 'state.json'), '{"bookId": ');
    }
    writeBook('Book Two', 2, [oldPick()]);

    expect((await angry('Book Two')).body.error).toContain(NO_LINKED_VOICE);

    expect(await plays('Book Two')).toBe('OWN-VOICE');
    writeBook('Book One', 1, [designed('k')]);
    expect(await plays('Book Two')).toBe('K-VOICE');
  });

  it.each(['coqui', undefined])('a Coqui voice from My voices counts before the link: refused only when she is not on Coqui (%s)', async (ttsEngine) => {
    writePt('qwen-wren', 'OLD-VOICE');
    writeBook('Book One', 1, [designed('k')]);
    const coqui = { name: 'Own', libraryUuid: 'own', provenance: 'designed' };
    writeBook('Book Two', 2, [row({ ...linkTo('Book One'), ttsEngine, overrideTtsVoices: { coqui } })]);

    const res = await angry('Book Two');

    expect(res.status, JSON.stringify(res.body)).toBe(ttsEngine ? 200 : 500);
    if (!ttsEngine) expect(res.body.error).toContain('has a Coqui voice from My voices');
    expect(readRow('Book Two').ttsEngine).toBe(ttsEngine);
    expect(readRow('Book Two').overrideTtsVoices.coqui).toEqual(coqui);
  });

  it('a Coqui voice of her own, judged by the mark: an emotion lands as without one (#6391)', async () => {
    writePt('qwen-wren', 'OLD-VOICE');
    writeBook('Book One', 1, [designed('k')]);
    const coqui = { name: 'Own', libraryUuid: 'own', provenance: 'designed' };
    const linkedVoice = { from: linkTo('Book One').matchedFrom };
    writeBook('Book Two', 2, [
      row({ ...linkTo('Book One'), ttsEngine: 'coqui', overrideTtsVoices: { coqui }, linkedVoice }),
    ]);

    const res = await angry('Book Two');

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(readRow('Book Two').overrideTtsVoices.coqui).toEqual(coqui);
  });

  /* A row whose link lends no Qwen voice, so the route looks the linked book up once more. */
  const noVoiceToLend = () => {
    writeBook('Book One', 1, [{ id: 'wren', name: 'Wren', role: 'character', color: 'violet' }]);
    writeBook('Book Two', 2, [
      row({ ...linkTo('Book One'), ttsEngine: 'qwen', overrideTtsVoices: { coqui: { name: 'Ana' } } }),
    ]);
    return join(bookDir('Book One'), '.audiobook', 'state.json');
  };

  it('the re-voice check: held after the first read -> its usual refusal, never "in use" (#6919)', async () => {
    const state = noVoiceToLend();
    /* A slot in the old single-field form, which is what sends the check back to the linked book. */
    writeBook('Book Two', 2, [row({ ...linkTo('Book One'), overrideTtsVoice: { engine: 'qwen', name: 'qwen-old' } })]);
    const before = readRow('Book Two');
    held.from.set(state, 1);

    const res = await angry('Book Two');

    expect(res.status).not.toBe(503);
    expect(res.body.error).toContain('cannot be found');
    expect(readRow('Book Two')).toEqual(before);
  });

  it('the re-voice check: held at one look only -> its usual refusal (#6919)', async () => {
    const state = noVoiceToLend();
    held.once.add(state);

    const res = await angry('Book Two');

    expect(res.status).not.toBe(503);
    expect(res.body.error).toContain('cannot be found');
  });

  /* The clone check reads every book of the series itself and refuses when it cannot. */
  it('is refused, not answered "in use", while the linked book is held (#6919)', async () => {
    writeBook('Book One', 1, [designed('k')]);
    writeBook('Book Two', 2, [row({ ...linkTo('Book One'), overrideTtsVoice: { engine: 'qwen', name: 'qwen-old' } })]);
    const before = readRow('Book Two');
    held.always.add(join(bookDir('Book One'), '.audiobook', 'state.json'));

    const res = await angry('Book Two');

    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(readRow('Book Two')).toEqual(before);
  });

  it('on a Coqui voice from the catalogue, she still has the linked voice on Qwen: refused while that is missing', async () => {
    writePt('qwen-wren', 'OLD-VOICE');
    writeBook('Book Two', 2, [row({ ...linkTo('Book One'), ttsEngine: 'coqui', overrideTtsVoices: { coqui: { name: 'Ana Florence' } } })]);

    expect((await angry('Book Two')).body.error).toContain(NO_LINKED_VOICE);
  });

  it('with no link, a voice that is not in her slot yet still takes an emotion', async () => {
    writePt('qwen-own', 'OWN-VOICE');
    writeBook('Book Two', 2, [row({ voiceUuid: 'own', ttsEngine: 'qwen' })]);

    expect((await angry('Book Two')).status).toBe(200);

    expect(await plays('Book Two', 'angry')).toBe('ANGRY OWN-VOICE');
  });

  it('a clone of her own counts before the link: she is not told that a linked voice is missing', async () => {
    const coqui = { name: 'Real', libraryUuid: 'real', provenance: 'cloned' };
    writeBook('Book Two', 2, [row({ ...linkTo('Book One'), voiceStyle: undefined, overrideTtsVoices: { coqui } })]);

    expect((await angry('Book Two')).body.error).toContain('No persona to design from');
    expect((await angry('Book Two', { persona: 'a bright voice' })).body.code).toBe('clone_protected');
  });

  /* Her own-voice mark names the file her slot is on, and there is no such file. */
  const deadSlot = () =>
    row({ ...linkTo('Book One'), voiceId: 'cal', ownVoiceId: 'cal', ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-cal' } } });

  /** Her row names a voice whose file is missing; the last one is maybe only left over. */
  const FILE_MISSING: Record<string, () => Row> = {
    'a slot under her voice id': deadSlot,
    'a slot under her uuid': () => designed('own', linkTo('Book One')),
    'a voice that is not in her slot yet': () => row({ ...linkTo('Book One'), voiceUuid: 'own' }),
  };

  it.each(Object.keys(FILE_MISSING))('%s, whose file is missing: refused, and she has her own voice again when it is back', async (state) => {
    writeBook('Book One', 1, [designed('k')]);
    writeBook('Book Two', 2, [{ ...FILE_MISSING[state](), voiceStyle: undefined }]);
    const before = readRow('Book Two');

    for (const extra of [{}, { persona: 'a bright voice' }, { persona: 'a bright voice', preview: true }]) {
      const res = await angry('Book Two', extra);
      expect(res.status).toBe(500);
      expect(res.body.error).toContain('The voice file of "Wren" is missing');
    }

    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/qwen/mint-variant'))).toEqual([]);
    expect(readRow('Book Two')).toEqual(before);
    writePt(before.voiceUuid ? 'qwen-own' : 'qwen-cal', 'OWN-VOICE');
    expect(await plays('Book Two')).toBe('OWN-VOICE');
  });

  it('a voice of her own whose file goes missing during the render: refused', async () => {
    writeBook('Book One', 1, [designed('k')]);
    writePt('qwen-own', 'OWN-VOICE');
    writeBook('Book Two', 2, [row({ ...linkTo('Book One'), voiceUuid: 'own' })]);
    const before = readRow('Book Two');
    duringRender = () => rmSync(qwenVoicePtPath('qwen-own'));

    expect((await angry('Book Two')).body.error).toContain('The voice file of "Wren" is missing');

    expect(readRow('Book Two')).toEqual(before);
  });

  it('a new voice that is not in her slot yet, and a link that gives no voice: told to save her first', async () => {
    writePt('qwen-own', 'OWN-VOICE');
    writeBook('Book Two', 2, [row({ ...linkTo('Book One'), voiceUuid: 'own' })]);

    const res = await angry('Book Two');

    expect(res.status).toBe(500);
    expect(res.body.error).toContain('save this character first');
  });

  it.each(['straight', 'through a second linked character'])('the link leads to a cloned voice (%s), in a book whose cast is not confirmed: told so', async (way) => {
    writeBook('Book One', 1, [row({ overrideTtsVoices: { qwen: { name: 'qwen-real', libraryUuid: 'real', provenance: 'cloned' } } })]);
    if (way !== 'straight') writeBook('Book Two', 2, [row(linkTo('Book One'))]);
    writeBook('Book Three', 3, [row(linkTo(way === 'straight' ? 'Book One' : 'Book Two'))], false);

    const res = await angry('Book Three');

    expect(res.status).toBe(500);
    expect(res.body.error).toContain('is linked to a cloned voice');
  });

  /* Her row has the key of a copy, with the emotion's file there. */
  const saveCast = (t: string) =>
    request(app).put(`/api/books/${bookId(t)}/state`).send({ slice: 'cast', patch: { characters: readRows(t) } });
  const withAngry = (uuid: string): Row =>
    designed(uuid, { overrideTtsVoices: { qwen: { name: `qwen-${uuid}`, variants: { angry: { name: `qwen-${uuid}__angry` } } } } });

  it('in a copy of the book she keeps the emotions of the linked voice', async () => {
    const { mintVoicesForBookCopy, sweepOrphanVariantFiles } = await import('./qwen-voice.js');
    writePt('qwen-k__angry', 'ANGRY K-VOICE');
    writeBook('Book One', 1, [withAngry('k')]);
    writeBook('Book Two', 2, [row({ ...linkTo('Book One'), voiceUuid: 'k' })]);
    const { rows } = await mintVoicesForBookCopy(readRows('Book Two') as never[], bookId('Book Two'));
    writeBook('Book Two Copy', 3, rows);
    const key = `qwen-${readRow('Book Two Copy').voiceUuid}`;
    expect(key).not.toBe('qwen-k');
    writePt(key, 'COPY');
    writePt(`${key}__angry`, 'ANGRY COPY');
    expect(await plays('Book Two Copy', 'angry')).toBe('ANGRY COPY');

    expect((await saveCast('Book Two Copy')).status).toBe(200);
    await sweepOrphanVariantFiles(0, Date.now() + 1000);

    expect(readRow('Book Two Copy').overrideTtsVoices.qwen.variants).toEqual({ angry: { name: `${key}__angry` } });
    expect(await plays('Book Two Copy')).toBe('COPY');
    expect(await plays('Book Two Copy', 'angry')).toBe('ANGRY COPY');
  });

  it('left on the voice the linked character had before, she keeps the emotions of that voice', async () => {
    for (const [name, bytes] of [['k__angry', 'ANGRY K-VOICE'], ['m', 'M-VOICE'], ['m__angry', 'ANGRY M-VOICE']]) writePt(`qwen-${name}`, bytes);
    writeBook('Book One', 1, [withAngry('m')]);
    writeBook('Book Two', 2, [row({ ...linkTo('Book One'), voiceUuid: 'k' })]);
    expect(await plays('Book Two', 'angry')).toBe('ANGRY K-VOICE');

    expect((await saveCast('Book Two')).status).toBe(200);

    expect(await plays('Book Two')).toBe('K-VOICE');
    expect(await plays('Book Two', 'angry')).toBe('ANGRY K-VOICE');
  });

  it.each([false, true])('the analysis links a new book to a character with an unsaved voice: her angry lines have a file (own emotion: %s)', async (own) => {
    const { linkSeriesReuseAtAnalysis } = await import('../workspace/series-reuse-link.js');
    writePt('qwen-k__angry', 'ANGRY K-VOICE');
    writePt('qwen-own', 'OWN-VOICE');
    if (own) writePt('qwen-own__angry', 'ANGRY OWN-VOICE');
    writeBook('Book One', 1, [withAngry('k')]);
    writeBook('Book Two', 2, [row({ ...linkTo('Book One'), voiceUuid: 'own' })]);
    const rows = [row({ voiceId: undefined, voiceStyle: undefined })];
    writeBook('Book Three', 3, rows, false);

    expect(await linkSeriesReuseAtAnalysis(bookId('Book Three'), rows as never)).toBe(1);
    writeBook('Book Three', 3, rows, false);

    expect(readRow('Book Three').matchedFrom.bookId).toBe(bookId('Book Two'));
    expect(await plays('Book Three')).toBe('OWN-VOICE');
    expect(await plays('Book Three', 'angry')).toBe(own ? 'ANGRY OWN-VOICE' : 'OWN-VOICE');
  });

  it('with a new voice of her own that is not in her slot yet, she gets no emotion of the linked character', async () => {
    writeBook('Book One', 1, [
      designed('k', { overrideTtsVoices: { qwen: { name: 'qwen-k', variants: { sad: { name: 'qwen-k__sad' } } } } }),
    ]);
    writePt('qwen-k__sad', 'SAD K-VOICE');
    writePt('qwen-own', 'OWN-VOICE');
    writeBook('Book Two', 2, [row({ ...linkTo('Book One'), voiceUuid: 'own' })]);
    expect(await plays('Book Two')).toBe('OWN-VOICE');
    expect(await plays('Book Two', 'sad')).toBe('OWN-VOICE');

    expect((await angry('Book Two')).status).toBe(200);

    expect(Object.keys(readRow('Book Two').overrideTtsVoices.qwen.variants)).toEqual(['angry']);
    expect(await plays('Book Two')).toBe('OWN-VOICE');
    expect(await plays('Book Two', 'sad')).toBe('OWN-VOICE');
    expect(await plays('Book Two', 'angry')).toBe('ANGRY OWN-VOICE');
  });

  it('with the emotion deleted again she is as before', async () => {
    writeBook('Book One', 1, [designed('k')]);
    writeBook('Book Two', 2, [row(linkTo('Book One'))]);
    expect((await angry('Book Two')).status).toBe(200);

    const res = await request(app).delete(`/api/books/${bookId('Book Two')}/cast/wren/emotion-variant/angry`);

    expect(res.status).toBe(200);
    expect(await plays('Book Two')).toBe('K-VOICE');
    expect(await plays('Book Two', 'angry')).toBe('K-VOICE');
  });

  it('in a book whose cast is not confirmed, nothing changes for the other book', async () => {
    const one = [designed('k')];
    writeBook('Book One', 1, one);
    writeBook('Book Two', 2, [row(linkTo('Book One'))], false);

    expect((await angry('Book Two')).status).toBe(200);

    expect(await plays('Book Two')).toBe('K-VOICE');
    expect(await plays('Book Two', 'angry')).toBe('ANGRY K-VOICE');
    expect(readRows('Book One')).toEqual(one);
    expect(existsSync(qwenVoicePtPath('qwen-k__angry'))).toBe(false);
  });

  it('a design that fails in the render, and a preview, leave her row as it was', async () => {
    writeBook('Book One', 1, [designed('k')]);
    writeBook('Book Two', 2, [row(linkTo('Book One'))]);
    const before = readRow('Book Two');

    const preview = await angry('Book Two', { preview: true });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(readRow('Book Two')).toEqual(before);
    expect(readFileSync(qwenVoicePtPath(preview.body.voiceId), 'utf8')).toBe('ANGRY K-VOICE');

    fetchMock.mockRejectedValue(new Error('sidecar down'));
    expect((await angry('Book Two')).status).not.toBe(200);
    expect(readRow('Book Two')).toEqual(before);
  });

  it('is discarded when the linked character got another voice meanwhile', async () => {
    writePt('qwen-a', 'A-VOICE');
    writeBook('Book One', 1, [designed('k')]);
    writeBook('Book Two', 2, [row(linkTo('Book One'))]);
    duringRender = () => writeBook('Book One', 1, [designed('a')]);

    const res = await angry('Book Two');

    expect(res.status).toBe(500);
    expect(res.body.error).toContain('voice changed while it was being designed');
    expect(await plays('Book Two')).toBe('A-VOICE');
    expect(await plays('Book Two', 'angry')).toBe('A-VOICE');
  });

  it('is discarded when that happens just before her row is written', async () => {
    const { withCastLock } = await import('../workspace/cast-lock.js');
    writePt('qwen-a', 'A-VOICE');
    writeBook('Book One', 1, [designed('k')]);
    writeBook('Book Two', 2, [row(linkTo('Book One'))]);
    const before = readRow('Book Two');
    let held: Promise<void> | undefined;
    duringRender = () => {
      held = withCastLock(bookDir('Book Two'), async () => {
        await new Promise((done) => setTimeout(done, 1000));
        writeBook('Book One', 1, [designed('a')]);
      });
    };

    expect((await angry('Book Two')).status).toBe(500);

    await held;
    expect(readRow('Book Two')).toEqual(before);
    expect(await plays('Book Two')).toBe('A-VOICE');
  });

  it.each([false, true])('is refused when the link leads to a voice from My voices (entry readable: %s)', async (readable) => {
    await writeMyVoice(readable);
    writePt('qwen-wren', 'OLD-VOICE');
    writeBook('Book One', 1, [onMyVoice()]);
    writeBook('Book Two', 2, [row(linkTo('Book One'))]);
    const before = readRow('Book Two');

    const res = await angry('Book Two');

    expect(res.status).toBe(409);
    expect(res.body.error).toContain('uses a voice from My voices');
    expect(readRow('Book Two')).toEqual(before);
    expect(await plays('Book Two')).toBe('LIB-VOICE');
  });

  it.each([false, true])('is discarded when the linked character moved to a voice from My voices meanwhile (entry readable: %s)', async (readable) => {
    await writeMyVoice(readable);
    writeBook('Book One', 1, [designed('k')]);
    writeBook('Book Two', 2, [row({ ...linkTo('Book One'), voiceUuid: 'k' })]);
    const before = readRow('Book Two');
    duringRender = () => writeBook('Book One', 1, [{ ...onMyVoice(), voiceUuid: 'k' }]);

    expect((await angry('Book Two')).status).toBe(500);

    expect(readRow('Book Two')).toEqual(before);
    expect(await plays('Book Two')).toBe('LIB-VOICE');
  });

  /* The write reaches every row on the file, so also one that has its uuid and no slot. */
  it('designed for the linked character, it leaves a follower with no slot on her voice', async () => {
    writeBook('Book One', 1, [
      designed('k', { overrideTtsVoices: { qwen: { name: 'qwen-k', variants: { sad: { name: 'qwen-k__sad' } } } } }),
    ]);
    writePt('qwen-k__sad', 'SAD K-VOICE');
    writeBook('Book Two', 2, [row({ ...linkTo('Book One'), voiceUuid: 'k' })]);
    expect(await plays('Book Two', 'sad')).toBe('SAD K-VOICE');

    expect((await angry('Book One')).status).toBe(200);

    expect(await plays('Book Two')).toBe('K-VOICE');
    expect(await plays('Book Two', 'angry')).toBe('ANGRY K-VOICE');
    expect(await plays('Book Two', 'sad')).toBe('SAD K-VOICE');
  });

  it('it is still written to a follower with a slot, and to a row on her file with no link', async () => {
    writeBook('Book One', 1, [designed('k')]);
    writeBook('Book Two', 2, [designed('k', linkTo('Book One'))]);
    writeBook('Book Three', 3, [row({ voiceUuid: 'k' })]);

    expect((await angry('Book One')).status).toBe(200);

    for (const t of ['Book Two', 'Book Three']) {
      expect(readRow(t).overrideTtsVoices.qwen, t).toEqual({ name: 'qwen-k', variants: { angry: { name: 'qwen-k__angry' } } });
    }
    expect(await plays('Book Two', 'angry')).toBe('ANGRY K-VOICE');
  });

  it('designed for another character on that file, it leaves a row that speaks with another voice alone', async () => {
    await writeMyVoice();
    writePt('qwen-wren', 'NAMED-VOICE');
    writeBook('Book One', 1, [designed('k')]);
    writeBook('Book Two', 2, [onMyVoice()]);
    writeBook('Book Three', 3, [row(linkTo('Book One'))]);
    writeBook('Book Four', 4, [row(linkTo('Book Two'))]);
    writeBook('Book Five', 5, [row({ ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-wren' } } })]);
    const before = [readRow('Book Three'), readRow('Book Four')];

    expect((await angry('Book Five')).status).toBe(200);

    expect(await plays('Book Five', 'angry')).toBe('ANGRY NAMED-VOICE');
    expect([readRow('Book Three'), readRow('Book Four')]).toEqual(before);
    expect(await plays('Book Three')).toBe('K-VOICE');
    expect(await plays('Book Four')).toBe('LIB-VOICE');
  });
});
