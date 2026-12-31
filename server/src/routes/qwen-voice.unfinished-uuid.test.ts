/* #6901 -- a first design that failed to save (or a crash there) leaves its row on a voice id with
   no voice file. A later design of the same person elsewhere in the series takes that id, so the
   series ends on one voice. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

/* The sidecar writes the staged .pt it was given, each design other bytes; `save.fails` makes it
   answer without writing, so the landing fails after the row got its voice id. */
const save = vi.hoisted(() => ({
  fails: false,
  renders: 0,
  ptPath: null as null | ((n: string) => string),
}));
vi.mock('undici', async (importOriginal) => ({
  ...(await importOriginal<typeof import('undici')>()),
  fetch: async (url: unknown, init?: { body?: string }) => {
    if (/design-voice/.test(String(url)) && !save.fails) {
      const { writeFileSync: write, mkdirSync: mkdir } = await import('node:fs');
      const pt = save.ptPath!(JSON.parse(init?.body ?? '{}').voiceId);
      mkdir(dirname(pt), { recursive: true });
      write(pt, `DESIGN-${++save.renders}`);
    }
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'Content-Type': 'audio/L16', 'X-Sample-Rate': '24000' }),
      arrayBuffer: async () => new Uint8Array(24_000 * 2 * 0.3).buffer,
      json: async () => ({}),
    };
  },
}));
/* No test here listens to an audition, and each one would start ffmpeg. */
vi.mock('../tts/mp3.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tts/mp3.js')>()),
  encodePcmToAudio: async () => Buffer.from('an audition'),
}));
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
  withGpuLoad: async (fn: () => Promise<unknown>) => fn(),
  GpuBusyError: class GpuBusyError extends Error {
    code = 'GPU_BUSY';
  },
}));

/* Run at each look for a voice file of an unfinished id, before the look. */
const onLook = vi.hoisted(() => ({ run: null as null | ((path: string) => void) }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const stat = (async (...args: Parameters<typeof actual.stat>) => {
    onLook.run?.(String(args[0]));
    return actual.stat(...args);
  }) as typeof actual.stat;
  return { ...actual, default: { ...actual, stat }, stat };
});

/* Fails the planning read of the series. */
const lookup = vi.hoisted(() => ({ fails: false }));
vi.mock('../workspace/voice-uuid-fork.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/voice-uuid-fork.js')>();
  return {
    ...actual,
    voiceUuidHolderBooks: async (...args: Parameters<typeof actual.voiceUuidHolderBooks>) => {
      if (lookup.fails) throw new Error('the series could not be read');
      return actual.voiceUuidHolderBooks(...args);
    },
  };
});

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const ONE = 'Book One';
const TWO = 'Book Two';
const THREE = 'Book Three';
const OLD = 'unfinished';

type Row = Record<string, any>;

let workspaceRoot: string;
let app: Express;
let makeBookId: (a: string, s: string, t: string) => string;
let qwenVoicePtPath: (name: string) => string;

const bookDir = (t: string) => join(workspaceRoot, 'books', AUTHOR, SERIES, t);
const bookId = (t: string) => makeBookId(AUTHOR, SERIES, t);
const castPath = (t: string) => join(bookDir(t), '.audiobook', 'cast.json');
const readRows = (t: string): Row[] => JSON.parse(readFileSync(castPath(t), 'utf8')).characters;
const readRow = (t: string, id = 'wren'): Row => readRows(t).find((c) => c.id === id)!;
const readPt = (name: string) => readFileSync(qwenVoicePtPath(name), 'utf8');
const voiceFiles = () =>
  existsSync(dirname(qwenVoicePtPath('x')))
    ? readdirSync(dirname(qwenVoicePtPath('x')))
        .filter((f) => f.endsWith('.pt'))
        .sort()
    : [];

function writeBook(t: string, position: number, rows: Row[], state: Row = {}) {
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
      castConfirmed: true,
      chapters: [],
      language: 'en',
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...state,
    }),
  );
  writeFileSync(join(bookDir(t), 'manuscript.txt'), 'placeholder');
  writeFileSync(castPath(t), JSON.stringify({ characters: rows }));
}

function writePt(name: string, bytes: string) {
  mkdirSync(dirname(qwenVoicePtPath(name)), { recursive: true });
  writeFileSync(qwenVoicePtPath(name), bytes);
}

const row = (id: string, extra: Row = {}): Row => ({
  id,
  name: 'Wren',
  role: 'supporting',
  color: 'sky',
  voiceStyle: 'a bright voice',
  evidence: [{ quote: '"Hello there."' }],
  ...extra,
});
/* What a crash after the voice id was stamped leaves. */
const unfinished = (extra: Row = {}, id = 'wren'): Row => row(id, { voiceUuid: OLD, ...extra });

const design = (t: string, id = 'wren') =>
  request(app)
    .post(`/api/books/${bookId(t)}/cast/${id}/design-voice`)
    .send({ modelKey: 'qwen3-tts-0.6b', sampleVoiceId: id });
const designJob = (t: string) =>
  request(app)
    .post(`/api/books/${bookId(t)}/cast/design`)
    .send({ characterIds: ['wren'], modelKey: 'qwen3-tts-0.6b' });

const routes: Array<[string, (t: string) => Promise<void>]> = [
  [
    'the design route',
    async (t) => {
      const res = await design(t);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    },
  ],
  [
    'the full-cast design',
    async (t) => {
      const res = await designJob(t);
      expect(res.text).not.toContain('character_failed');
      /* Designed, or skipped because the job had already given this row the series voice. */
      expect(readRow(t).overrideTtsVoices?.qwen?.name).toBe(`qwen-${readRow(t).voiceUuid}`);
    },
  ],
];

/** One voice id on each of `titles`, with the only voice file. */
function expectOneVoice(titles: string[]) {
  const uuid = readRow(titles[0]).voiceUuid;
  expect(uuid).toBeTruthy();
  for (const t of titles) expect(readRow(t).voiceUuid, t).toBe(uuid);
  expect(voiceFiles()).toEqual([`qwen-${uuid}.pt`]);
}

beforeAll(async () => {
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-unfinished-uuid-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.VOICE_SAMPLE_AUDIO_DIR = join(workspaceRoot, 'samples');
  process.env.USER_SETTINGS_FILE = join(workspaceRoot, 'user-settings.json');
  const { qwenVoiceRouter } = await import('./qwen-voice.js');
  const { castDesignRouter } = await import('./cast-design.js');
  ({ makeBookId, qwenVoicePtPath } = await import('../workspace/paths.js'));
  save.ptPath = qwenVoicePtPath;
  app = express();
  app.use(express.json());
  app.use('/api/books', castDesignRouter);
  app.use('/api/books', qwenVoiceRouter);
});

beforeEach(async () => {
  /* The My voices entry one test makes; it does not live in the folders below. */
  await (await import('../workspace/voice-library.js')).removeEntryDir(OLD);
  for (const dir of ['books', 'voices']) {
    rmSync(join(workspaceRoot, dir), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
  save.fails = false;
  save.renders = 0;
  onLook.run = null;
  lookup.fails = false;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.VOICE_SAMPLE_AUDIO_DIR;
  delete process.env.USER_SETTINGS_FILE;
});

describe('a voice id whose first design left no file (#6901)', () => {
  describe.each(routes)('through %s', (_name, run) => {
    it('is taken by the other book after a failed save, and kept by the first one', async () => {
      writeBook(ONE, 1, [row('wren')]);
      writeBook(TWO, 2, [row('wren')]);
      save.fails = true;
      await design(ONE);
      const first = readRow(ONE).voiceUuid;
      expect(first).toBeTruthy();
      expect(voiceFiles()).toEqual([]);
      save.fails = false;

      await run(TWO);
      expect(readRow(TWO).voiceUuid).toBe(first);
      await run(ONE);
      expectOneVoice([ONE, TWO]);
    });

    it('is taken after a crash, by three books', async () => {
      writeBook(ONE, 1, [unfinished()]);
      writeBook(TWO, 2, [row('wren')]);
      writeBook(THREE, 3, [row('wren')]);

      await run(TWO);
      expect(readRow(TWO).voiceUuid).toBe(OLD);
      /* The landing shares it with the book that had none. */
      expectOneVoice([ONE, TWO, THREE]);
      await run(THREE);
      await run(ONE);
      expectOneVoice([ONE, TWO, THREE]);
    });
  });

  it('takes the same one of two unfinished ids whichever of the two books comes first', async () => {
    for (const [a, b] of [
      ['aaa', 'zzz'],
      ['zzz', 'aaa'],
    ]) {
      writeBook(ONE, 1, [row('wren', { voiceUuid: a })]);
      writeBook(TWO, 2, [row('wren', { voiceUuid: b })]);
      writeBook(THREE, 3, [row('wren')]);
      expect((await design(THREE)).status).toBe(200);
      expect(readRow(THREE).voiceUuid).toBe('aaa');
      rmSync(dirname(qwenVoicePtPath('x')), {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
  });

  it('takes none while another id of the same person has a voice', async () => {
    writePt('qwen-done', 'DONE-VOICE');
    writeBook(ONE, 1, [unfinished()]);
    writeBook(TWO, 2, [row('wren', { voiceUuid: 'done' })]);
    writeBook(THREE, 3, [row('wren')]);

    expect((await design(THREE)).status).toBe(200);
    expect([OLD, 'done']).not.toContain(readRow(THREE).voiceUuid);
    expect(readPt('qwen-done')).toBe('DONE-VOICE');
  });

  /* A slot naming the id's own key is written only once its file has landed. */
  it('takes none while an id of the same person is named by a voice slot, its file missing', async () => {
    writeBook(ONE, 1, [
      row('wren', { voiceUuid: 'zzz', overrideTtsVoices: { qwen: { name: 'qwen-zzz' } } }),
    ]);
    writeBook(TWO, 2, [row('wren')]);
    writeBook(THREE, 3, [unfinished()]);

    expect((await design(TWO)).status).toBe(200);
    expect([OLD, 'zzz']).not.toContain(readRow(TWO).voiceUuid);
  });

  it('does not take for unfinished an id whose file is hidden for one look', async () => {
    writeBook(ONE, 1, [unfinished()]);
    writeBook(TWO, 2, [row('wren')]);
    let looked = 0;
    /* Absent at the first look, back before the second. */
    onLook.run = (path) => {
      if (path === qwenVoicePtPath(`qwen-${OLD}`) && ++looked === 1)
        setImmediate(() => writePt(`qwen-${OLD}`, 'HIDDEN-VOICE'));
    };

    expect((await design(TWO)).status).toBe(200);
    expect(looked).toBeGreaterThan(1);
    expect(readRow(TWO).voiceUuid).not.toBe(OLD);
    expect(readPt(`qwen-${OLD}`)).toBe('HIDDEN-VOICE');
  });

  it('follows a design still running on the unfinished id in the other book', async () => {
    writeBook(ONE, 1, [unfinished()]);
    writeBook(TWO, 2, [row('wren')]);
    const both = await Promise.all([design(ONE), design(TWO)]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expectOneVoice([ONE, TWO]);
  });

  const apart = (t: string): Row => ({ notLinkedTo: [{ bookId: bookId(t), characterId: 'wren' }] });
  const slot = (extra: Row): Row => ({
    overrideTtsVoices: { qwen: { name: 'qwen-lib-1', ...extra } },
  });
  /* [what, Book One's rows, Book Two's row, Book One's state] */
  const apartCases: Array<[string, () => Row[], () => Row, Row?]> = [
    [
      'somebody else on the link id',
      () => [unfinished({ name: 'Bob', voiceId: 'wren' }, 'bob')],
      () => row('wren'),
    ],
    [
      'a row that declined the designing book',
      () => [unfinished({ declinedVoiceFrom: [bookId(TWO)] })],
      () => row('wren'),
    ],
    [
      'a designing row that declined that book',
      () => [unfinished()],
      () => row('wren', { declinedVoiceFrom: [bookId(ONE)] }),
    ],
    [
      'a row marked "Not the same character" there',
      () => [unfinished(apart(TWO))],
      () => row('wren'),
    ],
    [
      'a row marked "Not the same character" here',
      () => [unfinished()],
      () => row('wren', apart(ONE)),
    ],
    [
      'a row in an unconfirmed book',
      () => [unfinished()],
      () => row('wren'),
      { castConfirmed: false },
    ],
    [
      'a row on a My voices voice',
      () => [unfinished(slot({ libraryUuid: 'lib-1', provenance: 'designed' }))],
      () => row('wren'),
    ],
    [
      'a row on a cloned voice',
      () => [unfinished(slot({ libraryUuid: 'lib-1', provenance: 'cloned' }))],
      () => row('wren'),
    ],
    [
      'a row on a clone of another engine',
      () => [
        unfinished({
          overrideTtsVoices: {
            coqui: { name: 'xtts-lib-1', libraryUuid: 'lib-1', provenance: 'cloned' },
          },
        }),
      ],
      () => row('wren'),
    ],
    [
      'a row that declined another book',
      () => [unfinished({ declinedVoiceFrom: [bookId(THREE)] })],
      () => row('wren'),
    ],
    [
      'a designing row that declined another book',
      () => [unfinished()],
      () => row('wren', { declinedVoiceFrom: [bookId(THREE)] }),
    ],
    [
      'a row with a borrowed link',
      () => [unfinished({ voiceId: 'wren', ownVoiceId: 'wren' }, 'wren_2')],
      () => row('wren'),
    ],
  ];
  it.each(apartCases)('leaves %s on its own id', async (_what, one, two, state) => {
    writeBook(ONE, 1, one(), state);
    writeBook(TWO, 2, [two()]);
    const before = readRows(ONE);

    expect((await design(TWO)).status).toBe(200);
    expect(readRow(TWO).voiceUuid).toBeTruthy();
    expect(readRow(TWO).voiceUuid).not.toBe(OLD);
    expect(readRows(ONE)).toEqual(before);
  });

  it('takes none that a row kept apart is on as well', async () => {
    writeBook(ONE, 1, [unfinished()]);
    writeBook(TWO, 2, [row('wren')]);
    writeBook(THREE, 3, [unfinished(apart(TWO))]);

    expect((await design(TWO)).status).toBe(200);
    expect(readRow(TWO).voiceUuid).not.toBe(OLD);
  });

  it.each(['"Don\'t reuse"', 'a design before Confirm'])('takes none that %s made', async (by) => {
    const { recordSeparatedVoice, UNNAMED_OWN_STAMP } =
      await import('../workspace/separated-voices.js');
    await recordSeparatedVoice(OLD, by === '"Don\'t reuse"' ? undefined : UNNAMED_OWN_STAMP);
    writeBook(ONE, 1, [unfinished()]);
    writeBook(TWO, 2, [row('wren')]);

    expect((await design(TWO)).status).toBe(200);
    expect(readRow(TWO).voiceUuid).not.toBe(OLD);
  });

  it('takes none from a row linked to one marked "Not the same character"', async () => {
    writeBook(ONE, 1, [
      unfinished({ matchedFrom: { bookId: bookId(THREE), characterId: 'wren' } }),
    ]);
    writeBook(TWO, 2, [row('wren')]);
    writeBook(THREE, 3, [row('wren', apart(TWO))]);

    expect((await design(TWO)).status).toBe(200);
    expect(readRow(TWO).voiceUuid).not.toBe(OLD);
  });

  /* Its id sorts before the one of the eligible row, so it would be taken first. */
  it.each([
    [
      'somebody else on the link id',
      () => unfinished({ name: 'Bob', voiceId: 'wren' }, 'bob'),
      undefined,
    ],
    [
      'a row linked to one marked "Not the same character"',
      () => unfinished({ matchedFrom: { bookId: bookId(THREE), characterId: 'wren' } }),
      () => row('wren', apart(TWO)),
    ],
  ])('takes the id of the same person, not that of %s', async (_what, excluded, marked) => {
    writeBook(ONE, 1, [excluded()]);
    writeBook(TWO, 2, [row('wren')]);
    if (marked) writeBook(THREE, 3, [marked()]);
    writeBook('Book Four', 4, [row('wren', { voiceUuid: 'zzz' })]);

    expect((await design(TWO)).status).toBe(200);
    expect(readRow(TWO).voiceUuid).toBe('zzz');
  });

  it('takes no id that is a My voices entry', async () => {
    const { writeEntry } = await import('../workspace/voice-library.js');
    await writeEntry({
      voiceUuid: OLD,
      name: 'Library Voice',
      provenance: 'designed',
      tags: [],
      pinned: false,
      engines: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    writeBook(ONE, 1, [unfinished()]);
    writeBook(TWO, 2, [row('wren')]);

    expect((await design(TWO)).status).toBe(200);
    expect(readRow(TWO).voiceUuid).not.toBe(OLD);
  });

  it('designs on an id of its own when the series cannot be searched', async () => {
    writeBook(ONE, 1, [unfinished()]);
    writeBook(TWO, 2, [row('wren')]);
    lookup.fails = true;

    expect((await design(TWO)).status).toBe(200);
    expect(readRow(TWO).voiceUuid).toBeTruthy();
    expect(readRow(TWO).voiceUuid).not.toBe(OLD);
  });

  it('designs as before when a book of the series cannot be read', async () => {
    writeBook(ONE, 1, [unfinished()]);
    writeBook(TWO, 2, [row('wren')]);
    writeBook(THREE, 3, []);
    writeFileSync(castPath(THREE), '{ not json');

    expect((await design(TWO)).status).toBe(200);
    expect(readRow(TWO).voiceUuid).toBe(OLD);
  });
});
