/* #6867 -- a row that moves to a voice file of its own takes her other emotions with her. "Plays"
   is read from the bytes of the file the render asks for, as in qwen-voice.linked-emotion.test.ts. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import type { SynthesizeInput, SynthesizeOutput, TtsProvider } from '../tts/index.js';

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

/* The next `left` calls of `op` that meet a voice file named like `name` (a rename: its new name)
   fail with `code`, or for a listing do not name it. */
const fault = vi.hoisted(() => ({ op: '', name: /^$/, code: 'ENOENT', left: 0, then: undefined as undefined | (() => unknown) }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const hits = (op: string, path: unknown) => {
    if (fault.op !== op || fault.left <= 0 || !fault.name.test(String(path).split(/[\\/]/).pop()!)) return false;
    fault.left -= 1;
    return true;
  };
  const copyFile = async (...args: Parameters<typeof actual.copyFile>) => {
    if (!hits('copyFile', args[0])) return actual.copyFile(...args);
    fault.then?.();
    if (fault.code) throw Object.assign(new Error(`${fault.code}: mocked, copyfile`), { code: fault.code });
    return actual.copyFile(...args);
  };
  const readdir = (async (...args: unknown[]) => {
    const names = (await (actual.readdir as (...a: unknown[]) => Promise<unknown[]>)(...args)) as string[];
    if (!names.some((n) => typeof n === 'string' && fault.op === 'readdir' && fault.left > 0 && fault.name.test(n))) return names;
    fault.left -= 1;
    return names.filter((n) => !fault.name.test(n));
  }) as typeof actual.readdir;
  const rename = async (...args: Parameters<typeof actual.rename>) => {
    if (!hits('rename', args[1])) return actual.rename(...args);
    await fault.then?.();
    if (fault.code) throw Object.assign(new Error(`${fault.code}: mocked, rename`), { code: fault.code });
    return actual.rename(...args);
  };
  return { ...actual, default: { ...actual, copyFile, readdir, rename }, copyFile, readdir, rename };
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
/** Runs once, after a design landed and before its emotion is written on her row. */
let afterLanding: (() => Promise<unknown>) | undefined;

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
const linkTo = (t: string): Row => ({ matchedFrom: { bookId: bookId(t), characterId: 'wren' }, voiceState: 'reused' });

const design = (t: string, extra: Row) =>
  request(app)
    .post(`/api/books/${bookId(t)}/cast/wren/design-voice`)
    .send({ sampleVoiceId: 'wren', modelKey: QWEN_KEY, persona: 'a bright voice', ...extra });
const decline = (t: string, from: string) =>
  request(app).post(`/api/books/${bookId(t)}/cast/wren/decline-voice-link`).send({ fromBookId: bookId(from) });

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
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-keep-emotions-'));
  audioDir = mkdtempSync(join(tmpdir(), 'audiobook-keep-emotions-audio-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
  process.env.USER_SETTINGS_FILE = join(workspaceRoot, 'user-settings.json');
  vi.stubGlobal('fetch', fetchMock);
  const { qwenVoiceRouter } = await import('./qwen-voice.js');
  const { singleDesignRouter } = await import('./single-design.js');
  const { castDesignRouter } = await import('./cast-design.js');
  const { castDeclineVoiceLinkRouter } = await import('./cast-decline-voice-link.js');
  const { bookStateRouter } = await import('./book-state.js');
  ({ makeBookId, qwenVoicePtPath } = await import('../workspace/paths.js'));
  app = express();
  app.use(express.json());
  app.use('/api/books', qwenVoiceRouter);
  app.use('/api/books', singleDesignRouter);
  app.use('/api/books', castDesignRouter);
  app.use('/api/books', castDeclineVoiceLinkRouter);
  app.use('/api/books', bookStateRouter);
});

beforeEach(() => {
  for (const dir of ['books', 'voices', 'voice-library']) {
    rmSync(join(workspaceRoot, dir), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  duringRender = undefined;
  afterLanding = undefined;
  Object.assign(fault, { op: '', code: 'ENOENT', left: 0, then: undefined });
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
    if (String(url).includes('/qwen/evict-voice') && afterLanding) {
      const run = afterLanding;
      afterLanding = undefined;
      await run();
    }
    if (String(url).includes('/qwen/design-voice')) writePt(JSON.parse(init!.body!).voiceId, 'NEW-VOICE');
    if (!String(url).includes('/qwen/mint-variant')) return audio;
    const { baseVoiceId, variantVoiceId, emotionInstruct } = JSON.parse(init!.body!);
    if (!existsSync(qwenVoicePtPath(baseVoiceId))) {
      const detail = `base voice '${baseVoiceId}' not designed (no cached embedding).`;
      return new Response(JSON.stringify({ detail }), { status: 409, headers: { 'Content-Type': 'application/json' } });
    }
    writePt(variantVoiceId, `${/sadness/.test(emotionInstruct) ? 'SAD' : 'ANGRY'} ${readFileSync(qwenVoicePtPath(baseVoiceId), 'utf8')}`);
    duringRender?.();
    return audio;
  });
  writePt('qwen-k', 'K-VOICE');
  writePt('qwen-k__angry', 'ANGRY K-VOICE');
});

afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(audioDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.VOICE_SAMPLE_AUDIO_DIR;
  delete process.env.USER_SETTINGS_FILE;
});

/** Hers is Book Two's row; the voice of Book One is `qwen-k`, with an angry file. */
const withEmotions = (uuid: string, emotions: string[], extra: Row = {}): Row =>
  designed(uuid, {
    overrideTtsVoices: {
      qwen: { name: `qwen-${uuid}`, variants: Object.fromEntries(emotions.map((e) => [e, { name: `qwen-${uuid}__${e}` }])) },
    },
    ...extra,
  });
const writeJson = (name: string, json: Row) =>
  writeFileSync(qwenVoicePtPath(name).replace(/\.pt$/, '.json'), JSON.stringify(json));
const qwenFiles = (): Record<string, string> => {
  const dir = dirname(qwenVoicePtPath('x'));
  return Object.fromEntries(readdirSync(dir).sort().map((n) => [n, readFileSync(join(dir, n), 'utf8')]));
};
/** Everything of Book One: her cast file, and the files of her voice. */
const bookOne = () => ({
  cast: readFileSync(castPath('Book One'), 'utf8'),
  files: Object.fromEntries(Object.entries(qwenFiles()).filter(([n]) => /^qwen-k(\.|__)/.test(n))),
});
const variantsOf = (t: string) => Object.keys(readRow(t).overrideTtsVoices?.qwen?.variants ?? {}).sort();

/** The states of her row that play the linked voice and its emotions. */
const HERS: Record<string, () => Row> = {
  'a saved voice': () => withEmotions('k', ['angry'], linkTo('Book One')),
  'only the uuid of the linked voice': () => row({ ...linkTo('Book One'), voiceUuid: 'k' }),
  'nothing but the link': () => row(linkTo('Book One')),
};

describe('one emotion designed in a book whose cast is not confirmed (#6867)', () => {
  it.each(Object.keys(HERS))('%s: her other emotions stay, and Book One is untouched', async (state) => {
    writeBook('Book One', 1, [withEmotions('k', ['angry'])]);
    writeBook('Book Two', 2, [HERS[state]()], false);
    const before = bookOne();
    expect(await plays('Book Two', 'angry')).toBe('ANGRY K-VOICE');

    const res = await design('Book Two', { emotion: 'sad' });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await plays('Book Two')).toBe('K-VOICE');
    expect(await plays('Book Two', 'angry')).toBe('ANGRY K-VOICE');
    expect(await plays('Book Two', 'sad')).toBe('SAD K-VOICE');
    expect(bookOne()).toEqual(before);
    const key = `qwen-${readRow('Book Two').voiceUuid}`;
    expect(key).not.toBe('qwen-k');
    expect(readRow('Book Two').overrideTtsVoices.qwen).toEqual({
      name: key,
      variants: { angry: { name: `${key}__angry` }, sad: { name: `${key}__sad` } },
    });
  });

  it('designed again, an emotion she had is the new one, in her book only', async () => {
    writeBook('Book One', 1, [withEmotions('k', ['angry'])]);
    writeBook('Book Two', 2, [HERS['a saved voice']()], false);
    writePt('qwen-k__angry', 'OLD ANGRY');
    const before = bookOne();

    expect((await design('Book Two', { emotion: 'angry' })).status).toBe(200);

    expect(await plays('Book Two', 'angry')).toBe('ANGRY K-VOICE');
    expect(await plays('Book One', 'angry')).toBe('OLD ANGRY');
    expect(bookOne()).toEqual(before);
  });

  it('an emotion with no file does not stay', async () => {
    writeBook('Book One', 1, [withEmotions('k', ['angry', 'whisper'])]);
    writeBook('Book Two', 2, [withEmotions('k', ['angry', 'whisper'], linkTo('Book One'))], false);

    expect((await design('Book Two', { emotion: 'sad' })).status).toBe(200);

    expect(variantsOf('Book Two')).toEqual(['angry', 'sad']);
    expect(await plays('Book Two', 'whisper')).toBe('K-VOICE');
  });

  it('an emotion that is out of date stays out of date', async () => {
    writeJson('qwen-k', { rev: 'r2' });
    writeJson('qwen-k__angry', { baseRev: 'r1' });
    writeBook('Book One', 1, [designed('k')]);
    writeBook('Book Two', 2, [HERS['a saved voice']()], false);

    expect((await design('Book Two', { emotion: 'sad' })).status).toBe(200);

    const { dropStaleVariants } = await import('../workspace/variant-base-rev.js');
    const [hers] = await dropStaleVariants(readRows('Book Two'));
    expect(Object.keys(hers.overrideTtsVoices.qwen.variants)).toEqual(['sad']);
  });

  it('the kept emotion survives a cast save and the clean-up at start', async () => {
    const { sweepOrphanVariantFiles } = await import('./qwen-voice.js');
    writeBook('Book One', 1, [withEmotions('k', ['angry'])]);
    writeBook('Book Two', 2, [HERS['a saved voice']()], false);
    expect((await design('Book Two', { emotion: 'sad' })).status).toBe(200);

    const saved = await request(app)
      .put(`/api/books/${bookId('Book Two')}/state`)
      .send({ slice: 'cast', patch: { characters: readRows('Book Two') } });
    expect(saved.status).toBe(200);
    await sweepOrphanVariantFiles(0, Date.now() + 1000);

    expect(await plays('Book Two', 'angry')).toBe('ANGRY K-VOICE');
    expect(await plays('Book Two', 'sad')).toBe('SAD K-VOICE');
  });

  it('two emotions asked for at once: both land, and the older one stays', async () => {
    writePt('qwen-k__whisper', 'WHISPER K-VOICE');
    writeBook('Book One', 1, [withEmotions('k', ['whisper'])]);
    writeBook('Book Two', 2, [withEmotions('k', ['whisper'], linkTo('Book One'))], false);
    const before = bookOne();

    const answers = await Promise.all([design('Book Two', { emotion: 'sad' }), design('Book Two', { emotion: 'angry' })]);

    expect(answers.map((r) => r.status)).toEqual([200, 200]);
    expect(await plays('Book Two')).toBe('K-VOICE');
    expect(await plays('Book Two', 'whisper')).toBe('WHISPER K-VOICE');
    expect(await plays('Book Two', 'sad')).toBe('SAD K-VOICE');
    expect(await plays('Book Two', 'angry')).toBe('ANGRY K-VOICE');
    expect(bookOne()).toEqual(before);
  });

  it('through "Design full cast"', async () => {
    writeBook('Book One', 1, [withEmotions('k', ['angry'])]);
    writeBook('Book Two', 2, [HERS['a saved voice']()], false);
    const before = bookOne();

    const res = await request(app)
      .post(`/api/books/${bookId('Book Two')}/cast/design`)
      .send({ scope: 'variants', variantTasks: [{ characterId: 'wren', emotions: ['sad'] }], modelKey: QWEN_KEY });

    expect(res.status, res.text).toBe(200);
    expect(await plays('Book Two', 'sad'), res.text).toBe('SAD K-VOICE');
    expect(await plays('Book Two', 'angry')).toBe('ANGRY K-VOICE');
    expect(bookOne()).toEqual(before);
  });
});

describe('the other emotions cannot be copied right now (#6867)', () => {
  const start = () => {
    writeJson('qwen-k', { rev: 'r1' });
    writeJson('qwen-k__angry', { baseRev: 'r1' });
    writeBook('Book One', 1, [withEmotions('k', ['angry'])]);
    writeBook('Book Two', 2, [HERS['a saved voice']()], false);
  };

  it.each([/^qwen-k\.pt$/, /^qwen-k__angry\.pt$/, /^qwen-k__angry\.json$/])('a file that is busy (%s): nothing changes, and a second try works', async (name) => {
    start();
    const cast = readFileSync(castPath('Book Two'), 'utf8');
    const files = qwenFiles();
    const separated = () => {
      const dir = join(workspaceRoot, 'voices', 'separated');
      return existsSync(dir) ? readdirSync(dir) : [];
    };
    Object.assign(fault, { op: 'copyFile', name, code: 'EBUSY', left: 1 });

    const res = await design('Book Two', { emotion: 'sad' });

    expect(res.status).toBe(502);
    expect(res.body.error).not.toContain(workspaceRoot);
    expect(fault.left).toBe(0);
    expect(readFileSync(castPath('Book Two'), 'utf8')).toBe(cast);
    expect(qwenFiles()).toEqual(files);
    expect(separated()).toEqual([]);

    expect((await design('Book Two', { emotion: 'sad' })).status).toBe(200);
    expect(await plays('Book Two', 'angry')).toBe('ANGRY K-VOICE');
    expect(await plays('Book Two', 'sad')).toBe('SAD K-VOICE');
  });

  it.each([
    ['readdir', /^qwen-k__angry\.pt$/],
    ['readdir', /^qwen-k__angry\.json$/],
    ['copyFile', /^qwen-k__angry\.pt$/],
    ['copyFile', /^qwen-k__angry\.json$/],
    ['copyFile', /^qwen-k\.pt$/],
    ['copyFile', /^qwen-k\.json$/],
  ])('a file that is hidden for a moment (%s, %s): she keeps the emotion', async (op, name) => {
    start();
    Object.assign(fault, { op, name, left: 1 });

    expect((await design('Book Two', { emotion: 'sad' })).status).toBe(200);

    expect(fault.left).toBe(0);
    expect(await plays('Book Two')).toBe('K-VOICE');
    expect(await plays('Book Two', 'angry')).toBe('ANGRY K-VOICE');
    expect(await plays('Book Two', 'sad')).toBe('SAD K-VOICE');
  });

  it.each(['qwen-k', 'qwen-k__angry'])('another book is saving %s during the copy: refused, nothing changes', async (key) => {
    const { whileSaving } = await import('./qwen-voice.js');
    start();
    const cast = readFileSync(castPath('Book Two'), 'utf8');
    const files = qwenFiles();
    Object.assign(fault, { op: 'copyFile', name: /^qwen-k__angry\.pt$/, code: '', left: 1, then: () => void whileSaving(key, async () => {}) });

    const res = await design('Book Two', { emotion: 'sad' });

    expect(res.status).toBe(500);
    expect(res.body.error).toContain('is being saved right now; try again');
    expect(readFileSync(castPath('Book Two'), 'utf8')).toBe(cast);
    expect(qwenFiles()).toEqual(files);
  });
});

describe('a new base voice: the emotions of the old one go (#6867)', () => {
  const start = () => {
    writeBook('Book One', 1, [withEmotions('k', ['angry'])]);
    writeBook('Book Two', 2, [HERS['a saved voice']()], false);
  };
  const gone = async (before: ReturnType<typeof bookOne>) => {
    const { dropStaleVariants } = await import('../workspace/variant-base-rev.js');
    const [hers] = await dropStaleVariants(readRows('Book Two'));
    expect(hers.voiceUuid).not.toBe('k');
    expect(hers.overrideTtsVoices.qwen.variants).toBeUndefined();
    expect(bookOne()).toEqual(before);
    expect(await plays('Book One', 'angry')).toBe('ANGRY K-VOICE');
    /* An emotion designed next does not bring the old one back. */
    expect((await design('Book Two', { emotion: 'sad' })).status).toBe(200);
    const [next] = await dropStaleVariants(readRows('Book Two'));
    expect(Object.keys(next.overrideTtsVoices.qwen.variants)).toEqual(['sad']);
    expect(await plays('Book Two')).toBe('NEW-VOICE');
    expect(await plays('Book Two', 'sad')).toBe('SAD NEW-VOICE');
  };

  const WAYS: Record<string, () => Promise<{ status: number; text: string }>> = {
    'the design route': async () => design('Book Two', {}),
    'the drawer': async () =>
      request(app)
        .post(`/api/books/${bookId('Book Two')}/cast/wren/design-voice/stream`)
        .send({ persona: 'a bright voice', sampleVoiceId: 'wren', modelKey: QWEN_KEY }),
    'a preview and Keep': async () => {
      const preview = await design('Book Two', { preview: true });
      expect(readRow('Book Two').voiceUuid).toBe('k');
      return request(app)
        .post(`/api/books/${bookId('Book Two')}/cast/wren/promote-voice`)
        .send({ previewVoiceId: preview.body.voiceId, sampleVoiceId: 'wren', modelKey: QWEN_KEY });
    },
  };
  it('also when the file of the old voice is gone and only its emotion is left', async () => {
    start();
    rmSync(qwenVoicePtPath('qwen-k'));
    const { dropStaleVariants } = await import('../workspace/variant-base-rev.js');

    expect((await design('Book Two', {})).status).toBe(200);

    const [hers] = await dropStaleVariants(readRows('Book Two'));
    expect(hers.overrideTtsVoices.qwen.variants).toBeUndefined();
    expect(await plays('Book Two')).toBe('NEW-VOICE');
  });

  it.each(['the design route', 'a preview and Keep'])('in a confirmed book whose old voice has no file, through %s', async (way) => {
    writeJson('qwen-k', {});
    rmSync(qwenVoicePtPath('qwen-k'));
    writeBook('Book Two', 2, [withEmotions('k', ['angry'])]);

    const res = await WAYS[way]();

    expect(res.status, res.text).toBe(200);
    expect(readRow('Book Two').voiceUuid).toBe('k');
    for (const emotion of [undefined, 'angry']) expect(await plays('Book Two', emotion)).toBe('NEW-VOICE');
  });

  it.each(['the design route', 'a preview and Keep'])('a first voice is not marked as a new one, through %s', async (way) => {
    rmSync(qwenVoicePtPath('qwen-k'));
    rmSync(qwenVoicePtPath('qwen-k__angry'));
    writeBook('Book Two', 2, [designed('k')]);

    const res = await WAYS[way]();

    expect(res.status, res.text).toBe(200);
    expect(qwenFiles()).toEqual({ 'qwen-k.pt': 'NEW-VOICE' });
  });

  it.each(Object.keys(WAYS))('through %s', async (way) => {
    start();
    const before = bookOne();

    const res = await WAYS[way]();

    expect(res.status, res.text).toBe(200);
    await gone(before);
  });

  /* The emotions left the voice they were made from, but the record of that cannot be written. */
  it.each(
    Object.keys(WAYS).flatMap((way) => [true, false].map((recorded) => [way, recorded] as const)),
  )('through %s, also when the json of the new voice cannot be written (the old voice has one: %s)', async (way, recorded) => {
    start();
    if (recorded) {
      writeJson('qwen-k', { rev: 'r1' });
      writeJson('qwen-k__angry', { baseRev: 'r1' });
    }
    const before = bookOne();
    const jsonOfHerVoice = () => `qwen-${readRow('Book Two').voiceUuid}.json`;
    Object.assign(fault, { op: 'rename', name: { test: (n: string) => n === jsonOfHerVoice() }, code: 'ENOSPC', left: 1 });

    const res = await WAYS[way]();

    expect(res.status, res.text).toBe(200);
    expect(fault.left).toBe(0);
    /* Nothing is written for an emotion she never had. */
    expect(Object.keys(qwenFiles()).filter((n) => /__/.test(n.replace('__angry', '')))).toEqual([]);
    await gone(before);
  });

  it('also when the json of the design itself cannot be moved, and the design fails', async () => {
    start();
    writeJson('qwen-k', { rev: 'r1' });
    writeJson('qwen-k__angry', { baseRev: 'r1' });
    const usual = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: unknown, init?: { body?: string }) => {
      if (String(url).includes('/qwen/design-voice')) writeJson(JSON.parse(init!.body!).voiceId, { instruct: 'new' });
      return usual(url, init);
    });
    const jsonOfHerVoice = () => `qwen-${readRow('Book Two').voiceUuid}.json`;
    Object.assign(fault, { op: 'rename', name: { test: (n: string) => n === jsonOfHerVoice() }, code: 'ENOSPC', left: 1 });

    expect((await design('Book Two', {})).status).toBe(502);

    expect(fault.left).toBe(0);
    const { dropStaleVariants } = await import('../workspace/variant-base-rev.js');
    const [hers] = await dropStaleVariants(readRows('Book Two'));
    expect(await plays('Book Two')).toBe('NEW-VOICE');
    expect(hers.overrideTtsVoices.qwen.variants).toBeUndefined();
  });

  it('a design that never landed leaves her emotions', async () => {
    start();
    Object.assign(fault, {
      op: 'rename',
      name: { test: (n: string) => n === `qwen-${readRow('Book Two').voiceUuid}.pt` },
      code: 'ENOSPC',
      left: 1,
    });

    expect((await design('Book Two', {})).status).toBe(502);

    expect(fault.left).toBe(0);
    expect(await plays('Book Two')).toBe('K-VOICE');
    expect(await plays('Book Two', 'angry')).toBe('ANGRY K-VOICE');
  });
});

describe('"Don\'t reuse" while a preview renders in the drawer (#6867)', () => {
  it('the answer brings the emotions that moved with her', async () => {
    writeBook('Book One', 1, [withEmotions('k', ['angry'])]);
    writeBook('Book Two', 2, [HERS['a saved voice']()]);
    const usual = fetchMock.getMockImplementation()!;
    let declined = 0;
    fetchMock.mockImplementation(async (url: unknown, init?: { body?: string }) => {
      if (String(url).includes('/qwen/design-voice')) declined = (await decline('Book Two', 'Book One')).status;
      return usual(url, init);
    });

    const res = await request(app)
      .post(`/api/books/${bookId('Book Two')}/cast/wren/design-voice/stream`)
      .send({ persona: 'a bright voice', sampleVoiceId: 'wren', modelKey: QWEN_KEY, preview: true });

    expect(declined).toBe(200);
    const events = res.text.split('\n').flatMap((l) => (l.startsWith('data: ') ? [JSON.parse(l.slice(6))] : []));
    const ready = events.find((e) => e.type === 'preview_ready');
    const { voiceUuid, overrideTtsVoices } = readRow('Book Two');
    expect(ready, res.text).toMatchObject({ separated: true, voiceUuid });
    expect(Object.keys(overrideTtsVoices.qwen.variants)).toEqual(['angry']);
    expect(ready.castVoices).toEqual([expect.objectContaining({ id: 'wren', voiceUuid, overrideTtsVoices })]);
  });
});

describe('Keep in one book while another copies the voice (#6867)', () => {
  it.each([
    ['the move of its json', { instruct: 'new' }, 1],
    ['the mark that the emotions are old', undefined, 1],
  ])('before %s: refused, and a second try has the new voice alone', async (_label, json, left) => {
    writeJson('qwen-k', { rev: 'r1' });
    writeJson('qwen-k__angry', { baseRev: 'r1' });
    writeBook('Book One', 1, [withEmotions('k', ['angry'])]);
    writeBook('Book Two', 2, [HERS['a saved voice']()]);
    const cast = readFileSync(castPath('Book Two'), 'utf8');
    const preview = await design('Book One', { preview: true });
    if (json) writeJson(preview.body.voiceId, json);
    let meanwhile: { status: number; text: string } | undefined;
    Object.assign(fault, {
      op: 'rename',
      name: /^qwen-k\.json$/,
      code: '',
      left,
      then: async () => {
        meanwhile = await decline('Book Two', 'Book One');
      },
    });

    const kept = await request(app)
      .post(`/api/books/${bookId('Book One')}/cast/wren/promote-voice`)
      .send({ previewVoiceId: preview.body.voiceId, sampleVoiceId: 'wren', modelKey: QWEN_KEY });

    expect(kept.status, kept.text).toBe(200);
    expect(meanwhile?.status, meanwhile?.text).toBe(500);
    expect(meanwhile!.text).toContain('is being saved right now; try again');
    expect(readFileSync(castPath('Book Two'), 'utf8')).toBe(cast);
    expect((await decline('Book Two', 'Book One')).status).toBe(200);
    for (const emotion of [undefined, 'angry']) expect(await plays('Book Two', emotion)).toBe('NEW-VOICE');
  });
});

describe('"Don\'t reuse": the neutral voice stays, so her emotions stay (#6867)', () => {
  it('she and the character that follows her keep them', async () => {
    writeBook('Book One', 1, [withEmotions('k', ['angry'])]);
    writeBook('Book Two', 2, [withEmotions('k', ['angry'], linkTo('Book One'))]);
    writeBook('Book Three', 3, [withEmotions('k', ['angry'], linkTo('Book Two'))]);
    const before = bookOne();

    const res = await decline('Book Two', 'Book One');

    expect(res.body.separated, res.text).toBe(true);
    expect(res.body.castVoices.find((c: Row) => c.id === 'wren').overrideTtsVoices.qwen.variants).toEqual({
      angry: { name: `qwen-${res.body.voiceUuid}__angry` },
    });
    for (const t of ['Book Two', 'Book Three']) {
      expect(readRow(t).voiceUuid, t).toBe(res.body.voiceUuid);
      expect(await plays(t), t).toBe('K-VOICE');
      expect(await plays(t, 'angry'), t).toBe('ANGRY K-VOICE');
    }
    expect(bookOne()).toEqual(before);
  });
});

describe('a uuid that is only left over, and the persona of a voice of her own (#6867)', () => {
  it.each([false, true])('the analysis does not hand on a uuid with no file (the linked voice has a uuid: %s)', async (hasUuid) => {
    const { linkSeriesReuseAtAnalysis } = await import('../workspace/series-reuse-link.js');
    writePt('qwen-wren', 'NAMED-VOICE');
    writePt('qwen-wren__angry', 'ANGRY NAMED-VOICE');
    const named = { name: 'qwen-wren', variants: { angry: { name: 'qwen-wren__angry' } } };
    writeBook('Book One', 1, [hasUuid ? withEmotions('k', ['angry']) : row({ ttsEngine: 'qwen', overrideTtsVoices: { qwen: named } })]);
    writeBook('Book Two', 2, [row({ ...linkTo('Book One'), voiceUuid: 'left' })]);
    const voice = hasUuid ? 'K-VOICE' : 'NAMED-VOICE';
    expect(await plays('Book Two')).toBe(voice);
    const rows = [row({ voiceId: undefined, voiceStyle: undefined })];
    writeBook('Book Three', 3, rows, false);

    expect(await linkSeriesReuseAtAnalysis(bookId('Book Three'), rows as never)).toBe(1);
    writeBook('Book Three', 3, rows, false);

    expect(readRow('Book Three').matchedFrom.bookId).toBe(bookId('Book Two'));
    expect(readRow('Book Three').voiceUuid).toBe(hasUuid ? 'k' : undefined);
    expect(await plays('Book Three')).toBe(voice);
    expect(await plays('Book Three', 'angry')).toBe(`ANGRY ${voice}`);
  });

  const hers = (slot?: Row) => row({ ...linkTo('Book One'), voiceUuid: 'own', voiceStyle: undefined, ...slot });
  const start = (slot?: Row) => {
    writeJson('qwen-k', { instruct: 'a low voice' });
    writePt('qwen-own', 'OWN-VOICE');
    writeJson('qwen-own', { instruct: 'a bright voice' });
    writeBook('Book One', 1, [designed('k', { voiceStyle: 'a low voice' })]);
    writeBook('Book Two', 2, [hers(slot)]);
  };
  const SLOTS: Record<string, Row | undefined> = {
    'not in her slot yet': undefined,
    'in a slot with the name of the linked voice': { ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-k' } } },
  };

  it.each(Object.keys(SLOTS))('with no 1.7B model, an emotion for a voice of her own is made from that persona (%s)', async (slot) => {
    start(SLOTS[slot]);
    const usual = fetchMock.getMockImplementation()!;
    const asked: string[] = [];
    fetchMock.mockImplementation(async (url: unknown, init?: { body?: string }) => {
      if (String(url).includes('/qwen/mint-variant')) {
        return new Response(JSON.stringify({ code: 'base17-unavailable', reason: 'not-installed', detail: 'x' }), { status: 503 });
      }
      if (String(url).includes('/qwen/design-voice')) asked.push(JSON.parse(init!.body!).instruct);
      return usual(url, init);
    });

    const res = await design('Book Two', { emotion: 'sad', persona: undefined });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/^a bright voice /);
  });

  it.each(Object.keys(SLOTS))('the persona shown for her is that of her own voice (%s)', async (slot) => {
    start(SLOTS[slot]);
    const res = await request(app).get(`/api/books/${bookId('Book Two')}/cast/wren/designed-persona`);
    expect(res.body).toEqual({ instruct: 'a bright voice' });
  });
});

/* "Don't reuse" pressed between the landing of an emotion and the write of it on her row: she moves,
   and the new emotion is copied along with the others. */
describe('"Don\'t reuse" while an emotion is being saved (#6867)', () => {
  const byButton = () => design('Book Two', { emotion: 'sad' });
  const byFullCast = () =>
    request(app)
      .post(`/api/books/${bookId('Book Two')}/cast/design`)
      .send({ scope: 'variants', variantTasks: [{ characterId: 'wren', emotions: ['sad'] }], modelKey: QWEN_KEY });

  it.each([
    ['one emotion', byButton, 1],
    ['"Design full cast"', byFullCast, 1],
    ['one emotion, in a standalone book', byButton, 0],
  ])('%s: she keeps the new emotion on her new voice', async (_label, press, series) => {
    writeBook('Book One', 1, [withEmotions('k', ['angry'])]);
    writeBook('Book Two', 2, [HERS['a saved voice']()]);
    if (series) writeBook('Book Three', 3, [withEmotions('k', ['angry'], linkTo('Book Two'))]);
    if (!series) {
      const path = join(bookDir('Book Two'), '.audiobook', 'state.json');
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), isStandalone: true }));
    }
    const before = readRows('Book One');
    let declined = 0;
    afterLanding = async () => {
      declined = (await decline('Book Two', 'Book One')).status;
    };

    const res = await press();

    expect(declined).toBe(200);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(`qwen-${readRow('Book Two').voiceUuid}`).not.toBe('qwen-k');
    expect(await plays('Book Two')).toBe('K-VOICE');
    expect(await plays('Book Two', 'angry')).toBe('ANGRY K-VOICE');
    expect(await plays('Book Two', 'sad')).toBe('SAD K-VOICE');
    if (series) {
      expect(readRow('Book Three').voiceUuid).toBe(readRow('Book Two').voiceUuid);
      expect(await plays('Book Three', 'sad')).toBe('SAD K-VOICE');
    }
    expect(readRows('Book One')).toEqual(before);
  });

  it.each([
    ['another voice', 'qwen-x', 'X-VOICE'],
    ['another take of the emotion', 'qwen-x__sad', 'SAD X-VOICE'],
  ])('a row given %s meanwhile does not take it', async (_label, file, bytes) => {
    writePt('qwen-x', 'K-VOICE');
    writePt('qwen-x__sad', 'SAD K-VOICE');
    writePt(file, bytes);
    writeBook('Book One', 1, [withEmotions('k', ['angry'])]);
    writeBook('Book Two', 2, [HERS['a saved voice']()]);
    afterLanding = async () => writeFileSync(castPath('Book Two'), JSON.stringify({ characters: [designed('x')] }));

    await design('Book Two', { emotion: 'sad' });

    expect(readRow('Book Two')).toEqual(designed('x'));
  });
});

/* A voice from My voices that her link gives her: its file is not on her own key, where an emotion
   would be saved. */
describe('an emotion for a row that plays a My voice through her link (#6867)', () => {
  const my = { qwen: { name: 'qwen-lib', libraryUuid: 'lib', provenance: 'designed' } };
  const oneEmotion = () => design('Book Two', { emotion: 'sad' });
  const fullCast = () =>
    request(app)
      .post(`/api/books/${bookId('Book Two')}/cast/design`)
      .send({
        scope: 'variants',
        variantTasks: ['wren', 'finch'].map((characterId) => ({ characterId, emotions: ['sad'] })),
        modelKey: QWEN_KEY,
      });
  const rendered = () => fetchMock.mock.calls.filter((c) => /mint-variant|design-voice/.test(String(c[0])));

  const seed = (uuid: Row) => {
    writePt('qwen-lib', 'MY-VOICE');
    const saved = row({ ttsEngine: 'qwen', overrideTtsVoices: my, ...uuid });
    writeBook('Book One', 1, [saved]);
    writeBook('Book Two', 2, [{ ...saved, ...linkTo('Book One') }, designed('f', { id: 'finch', name: 'Finch', voiceId: 'finch' })]);
    writePt('qwen-f', 'FINCH');
  };
  const STATES: Array<[string, Row]> = [
    ['her source had a designed voice before', { voiceUuid: 'k' }],
    ['her source never had one', {}],
  ];

  it.each(STATES)('%s: refused, and nothing is made or saved', async (_label, uuid) => {
    seed(uuid);
    const before = { files: qwenFiles(), one: readRows('Book One'), two: readRows('Book Two') };

    const res = await oneEmotion();

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.error).toContain('"Wren" uses a voice from My voices');
    expect(rendered()).toHaveLength(0);
    expect({ files: qwenFiles(), one: readRows('Book One'), two: readRows('Book Two') }).toEqual(before);
    expect(await plays('Book Two', 'sad')).toBe('MY-VOICE');
  });

  it.each(STATES)('%s: "Design full cast" says why and goes on with the next character', async (_label, uuid) => {
    seed(uuid);
    const before = readRow('Book Two');

    const res = await fullCast();

    expect(res.status, res.text).toBe(200);
    expect(res.text).toContain('uses a voice from My voices');
    expect(rendered()).toHaveLength(1);
    expect(readRow('Book Two')).toEqual(before);
    expect(readRow('Book Two', 'finch').overrideTtsVoices.qwen.variants).toEqual({ sad: { name: 'qwen-f__sad' } });
  });

  it.each<[string, () => Row, Row]>([
    ['a designed voice of her own', () => ({}), {}],
    ['a designed voice of her own, on the 1.7B model', () => ({}), { modelKey: 'qwen3-tts-1.7b' }],
    ['a designed voice, while she is on a preset', () => ({ ttsEngine: 'kokoro' }), {}],
    ['a designed voice that her link gave her', () => linkTo('Book One'), {}],
  ])('%s: not refused', async (_label, extra, body) => {
    writeBook('Book One', 1, [designed('k')]);
    writeBook('Book Two', 2, [designed('k', extra())]);

    const res = await design('Book Two', { emotion: 'sad', ...body });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(readRow('Book Two').overrideTtsVoices.qwen.variants).toEqual({ sad: { name: 'qwen-k__sad' } });
  });
});
