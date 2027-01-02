/* Integration tests for the Qwen design-voice proxy router (plan 108,
   Wave 4; reuse-as-sample optimisation).

   Seeds one book with a speaking character carrying a persona + evidence on
   disk and asserts:
     - the route proxies the sidecar's /qwen/design-voice with the derived
       voiceId + persona + a calibrationText drawn from the character's own
       longest evidence quote (so the audition speaks their line)
     - the audition MP3 is written into the voice-sample cache under the
       filename the /sample player computes, and the route returns JSON
       `{ voiceId, url }` pointing at it
     - ONE-PASS: after design, a /sample request for the same identity is a
       cache hit — the TTS provider is never invoked (no second synthesis)
     - the persona defaults to the character's voiceStyle; a body persona wins
     - 400 when neither a body persona nor a persisted voiceStyle exists
     - 400 when sampleVoiceId / modelKey are missing
     - the route does NOT persist the override (design only caches + previews)
     - a sidecar that's down → 502; unknown book / character → 404

   `global.fetch` is mocked (sidecar); selectTtsProvider is mocked so the
   /sample coherence check can assert the provider is untouched. Real ffmpeg
   encodes the audition (same boundary as voice-sample.ts). */

import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import { withCapacityRetry } from '../gpu/capacity-retry.js';
import { NoCapacityError } from '../tts/tts-errors.js';

/* Some calls this suite exercises moved to undici's fetch (they need a
   dispatcher so a legitimate multi-minute wait isn't cut off at undici's
   hidden 300s headersTimeout — see DERIVE_DISPATCHER / DESIGN_DISPATCHER),
   while others legitimately stay on the global one. Delegating undici's fetch
   to whatever this file stubs globally keeps every existing mock and
   assertion working across both transports, with no per-test changes.
   PR #4007 pass 12, Y2 — a design call also leaves the staged `.pt` the real
   sidecar writes (a landing without it now fails). */
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  const { writesStagedPt } = await import('../test-utils/staged-sidecar-fetch.js');
  return {
    ...actual,
    fetch: writesStagedPt((...args: unknown[]) =>
      (globalThis.fetch as unknown as (...a: unknown[]) => unknown)(...args),
    ),
  };
});


/* #1981 — hoisted `vi.mock` (NOT a runtime `vi.spyOn`) so the promote-voice-
   vs-assign race test far below can deterministically intercept
   qwen-voice.ts's OWN `readJson` call (bound at qwen-voice.ts's own
   module-load time, before any runtime spy could attach to it) — same
   rationale as book-state-preserve-voices.test.ts's own #1981 race test.
   Defaults to a plain passthrough, so every other test in this file behaves
   exactly as if this mock weren't here; only the one race test below
   overrides `mockImplementation` for the duration of its own `it`, then
   restores it. */
vi.mock('../workspace/state-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/state-io.js')>();
  return { ...actual, readJson: vi.fn(actual.readJson) };
});

/* #3773 — passthrough `vi.mock` of cast-lock so the cast-lock-alone race tests
   can count `withCastLock` entries for the book (the premise pin: the second
   writer reached the cast lock while the route was parked inside it). */
vi.mock('../workspace/cast-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/cast-lock.js')>();
  return { ...actual, withCastLock: vi.fn(actual.withCastLock) };
});

/* #6665 — passthrough unless a test names a file: `locked` fails its rename with
   EBUSY, `hidden` fails its first stat or rename with ENOENT (OneDrive). */
const { fsFault } = vi.hoisted(() => ({
  /* `destGone` counts refused renames that found nothing left at the destination. */
  fsFault: {
    locked: '',
    lockedTimes: 0,
    hidden: '',
    /* Let this many looks at the hidden file through first. */
    skip: 0,
    destGone: 0,
    hide(path: unknown): boolean {
      if (!this.hidden || !String(path).endsWith(this.hidden) || this.skip-- > 0) return false;
      this.hidden = '';
      return true;
    },
  },
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const existsSync = (path: Parameters<typeof actual.existsSync>[0]) =>
    actual.existsSync(path) && !fsFault.hide(path);
  const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
    const found = actual.readFileSync(...args);
    if (fsFault.hide(args[0])) throw Object.assign(new Error('mock ENOENT'), { code: 'ENOENT' });
    return found;
  }) as typeof actual.readFileSync;
  const statSync = ((...args: Parameters<typeof actual.statSync>) => {
    const found = actual.statSync(...args);
    if (fsFault.hide(args[0])) throw Object.assign(new Error('mock ENOENT'), { code: 'ENOENT' });
    return found;
  }) as typeof actual.statSync;
  return { ...actual, existsSync, readFileSync, statSync };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const fail = (code: string) => Object.assign(new Error(`mock ${code}`), { code });
  const hide = (path: unknown) => {
    if (fsFault.hide(path)) throw fail('ENOENT');
  };
  return {
    ...actual,
    stat: async (...args: Parameters<typeof actual.stat>) => {
      hide(args[0]);
      return actual.stat(...args);
    },
    copyFile: async (...args: Parameters<typeof actual.copyFile>) => {
      hide(args[0]);
      return actual.copyFile(...args);
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      hide(args[0]);
      if (fsFault.locked && String(args[0]).endsWith(fsFault.locked) && fsFault.lockedTimes-- > 0) {
        await actual.stat(args[1]).catch(() => fsFault.destGone++);
        throw fail('EBUSY');
      }
      return actual.rename(...args);
    },
  };
});

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const BOOK = 'The Hollow Tide';
const QWEN_KEY = 'qwen3-tts-0.6b';

/* Maerin's longest evidence quote, smart-quotes stripped — what buildSampleText
   picks and the audition therefore speaks. */
const MAERIN_LINE = 'We have to tell the Council, and we have to do it before the others wake.';

let workspaceRoot: string;
let audioDir: string;
let app: Express;
let bookId: string;
/* #4028 — maerin's own preview id (tagged with its book and character). */
let PREVIEW: string;

const fetchMock = vi.fn();
const mockWithCapacityRetry = vi.mocked(withCapacityRetry);
/* selectTtsProvider stub — the /sample coherence test asserts synthesize is
   NEVER called (the design route already wrote the file). */
const { synthesize } = vi.hoisted(() => ({ synthesize: vi.fn() }));

vi.mock('../tts/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/index.js')>();
  return { ...actual, selectTtsProvider: vi.fn(() => ({ synthesize })) };
});

const { withGpuLoadMock } = vi.hoisted(() => ({
  withGpuLoadMock: vi.fn(async (fn: () => Promise<unknown>, _onGpu?: boolean) => fn()), // default: passthrough
}));
vi.mock('../gpu/gpu-load.js', () => ({
  withGpuLoad: (fn: () => Promise<unknown>, onGpu?: boolean) => withGpuLoadMock(fn, onGpu),
  GpuBusyError: class GpuBusyError extends Error {
    code = 'GPU_BUSY';
    constructor(m: string) { super(m); this.name = 'GpuBusyError'; }
  },
}));

/* fs-45 v1 — spy on the TTS VRAM sampler so we can assert the design call site
   invokes it with 'qwen:design'. The whole function is replaced, so the call
   fires regardless of the suite-wide CASTWRIGHT_VRAM_SAMPLE='0' env gate (which
   lives inside the real function). */
const { maybeSampleSidecarEngineMock } = vi.hoisted(() => ({
  maybeSampleSidecarEngineMock: vi.fn(async (_key: string) => {}),
}));
vi.mock('../gpu/sidecar-vram-sample.js', () => ({
  maybeSampleSidecarEngine: (key: string) => maybeSampleSidecarEngineMock(key),
}));

/* #1720 Task 7 — withCapacityRetry is mocked wholesale rather than exercised
   for real (its retry/evict/exhaustion policy is already covered by
   server/src/gpu/capacity-retry.test.ts). The root beforeEach below resets
   it to a plain single-call passthrough so every PRE-EXISTING test in this
   file keeps exercising exactly the same single-fetch behavior it did before
   this wiring landed; the "capacity-aware retry wiring" describe block below
   overrides the implementation locally to pin the new behavior. */
vi.mock('../gpu/capacity-retry.js', () => ({ withCapacityRetry: vi.fn() }));

const characters = [
  { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
  {
    id: 'maerin',
    name: 'Maerin',
    role: 'supporting',
    color: 'lilac',
    voiceId: 'v_maerin',
    /* srv-43: pre-seed a known voiceUuid so the main test suite produces
       deterministic qwen-v_maerin storage keys (qwenStorageKey uses uuid first).
       Tests that exercise the auto-mint path use their own separate bookDirs. */
    voiceUuid: 'v_maerin',
    voiceStyle: 'a poised, confident teenage girl, clear and warm',
    evidence: [{ quote: `”${MAERIN_LINE}”` }, { quote: 'Wait.' }],
  },
  { id: 'nopersona', name: 'Nopersona', role: 'extra', color: 'amber' },
  /* Designed voice via an explicit per-character override (name diverges from
     the derived qwen-<voiceId>) — proves the persona GET resolves the override
     name, not the derived one. */
  {
    id: 'overridechar',
    name: 'Override Char',
    role: 'supporting',
    color: 'teal',
    voiceId: 'v_other',
    overrideTtsVoices: { qwen: { name: 'qwen-custom-name' } },
  },
  /* #1954 — CLONED on qwen (a voice-library clone assigned to this character).
     The slot carries a `name`, so every `overrideTtsVoices?.qwen?.name` check
     reads "already designed"; but the artifact lives at `qwen-<libraryUuid>`,
     which `qwenStorageKey` (voiceUuid/voiceId-derived) cannot produce. The
     divergence is deliberate here: `voiceUuid` and `libraryUuid` are different
     strings, exactly as the real /assign route leaves them (it writes
     `libraryUuid` onto the slot and never touches `character.voiceUuid`). */
  {
    id: 'lyra',
    name: 'Lyra',
    role: 'lead',
    color: 'rose',
    voiceId: 'v_lyra',
    voiceUuid: 'v_lyra',
    voiceStyle: 'a warm, low-voiced woman',
    ttsEngine: 'qwen',
    overrideTtsVoices: {
      qwen: { name: 'qwen-lyra-lib-uuid', libraryUuid: 'lyra-lib-uuid', provenance: 'cloned' },
    },
  },
  /* Task 7 (#2006) — clean on THIS book, no override at all. Used by the
     series-wide upfront/write-time tests below, which link them to a
     SIBLING book via a matching voiceId. */
  {
    id: 'linked-char',
    name: 'Linked Char',
    role: 'supporting',
    color: 'sky',
    voiceId: 'linked-char',
    voiceStyle: 'a dry, understated young man',
  },
  {
    id: 'c1',
    name: 'C One',
    role: 'supporting',
    color: 'sage',
    voiceId: 'c1',
    voiceStyle: 'a bright, quick-talking young woman',
  },
];

/** Write a designed-voice JSON sidecar under the workspace's voices/qwen dir. */
function writeQwenSidecar(name: string, instruct: unknown) {
  const dir = join(workspaceRoot, 'voices', 'qwen');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), JSON.stringify({ voiceId: name, instruct }));
}

function writeBookOnDisk(chars: object[]) {
  const dir = join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(dir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: `m_${bookId}`,
      title: BOOK,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: 1,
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
  writeFileSync(join(dir, 'manuscript.txt'), 'placeholder');
  writeFileSync(join(dir, '.audiobook', 'cast.json'), JSON.stringify({ characters: chars }));
}

function readCast(): { characters: Array<Record<string, unknown>> } {
  const path = join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK, '.audiobook', 'cast.json');
  return JSON.parse(readFileSync(path, 'utf8'));
}

/* A few hundred ms of silence so ffmpeg produces a real MP3 frame. */
function okSidecarResponse(pcm = new Uint8Array(24_000 * 2 * 0.3)) {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: new Headers({ 'Content-Type': 'audio/L16', 'X-Sample-Rate': '24000' }),
    arrayBuffer: async () => pcm.buffer,
    json: async () => ({}),
  };
}

function isMp3Magic(buf: Buffer): boolean {
  if (buf.length < 3) return false;
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return true; // ID3v2
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return true; // MPEG frame sync
  return false;
}

const designBody = { sampleVoiceId: 'v_maerin', modelKey: QWEN_KEY };

/* Turn VRAM sampling off so the new /health probe doesn't inflate fetch-mock call counts. */
beforeAll(() => { process.env.CASTWRIGHT_VRAM_SAMPLE = '0'; });
afterAll(() => { delete process.env.CASTWRIGHT_VRAM_SAMPLE; });

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-qwen-voice-test-'));
  audioDir = mkdtempSync(join(tmpdir(), 'audiobook-qwen-voice-audio-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
  vi.stubGlobal('fetch', fetchMock);

  /* #2083 — sequential awaits, not Promise.all: two import chains reaching
     the same to-be-mocked module (e.g. tts/index.js, mocked above) inside one
     Promise.all can race the async vi.mock factory, so whichever chain
     resolves first can bind the REAL module instead of the mock. See Lane
     4's server-wide sweep for the mutation proof (a 50ms delay injected into
     an async vi.mock factory went 15/15 red under Promise.all, 15/15 green
     under sequential awaits). */
  const { qwenVoiceRouter } = await import('./qwen-voice.js');
  const { voiceSampleRouter } = await import('./voice-sample.js');
  /* #1981 — castAliasesRouter and voiceLibraryRouter are mounted here (not
     in their own race describes' beforeAlls further down) so the shared
     `app` object is fully assembled once, up front, rather than mutated
     mid-file by a later describe. */
  const { castAliasesRouter } = await import('./cast-aliases.js');
  const { voiceLibraryRouter } = await import('./voice-library.js');
  const { makeBookId } = await import('../workspace/paths.js');
  bookId = makeBookId(AUTHOR, SERIES, BOOK);
  PREVIEW = (await import('./qwen-voice.js')).previewVoiceIdFor('qwen-v_maerin', bookId, 'maerin');

  app = express();
  app.use(express.json());
  app.use('/api/books', qwenVoiceRouter);
  app.use('/api/voices', voiceSampleRouter);
  app.use('/api/books', castAliasesRouter);
  app.use('/api/voice-library', voiceLibraryRouter);
  // Loading the route modules can outlast the 30 s hook limit on a slow Windows runner.
}, 120_000);

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(okSidecarResponse());
  synthesize.mockReset();
  synthesize.mockResolvedValue({ pcm: Buffer.alloc(24_000 * 2 * 0.3, 0), sampleRate: 24_000 });
  maybeSampleSidecarEngineMock.mockClear();
  mockWithCapacityRetry.mockReset();
  mockWithCapacityRetry.mockImplementation((doPost, opts) => doPost(opts.signal));
  for (const f of readdirSync(audioDir)) rmSync(join(audioDir, f), { force: true });
  /* Wipe designed-voice sidecars between tests so the persona GET cases stay
     isolated (a sidecar written by one test must not leak into the next). */
  rmSync(join(workspaceRoot, 'voices'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  writeBookOnDisk(characters);
});

afterAll(() => {
  vi.unstubAllGlobals();
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (audioDir) rmSync(audioDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.VOICE_SAMPLE_AUDIO_DIR;
});

describe('POST /api/books/:bookId/cast/:characterId/design-voice', () => {
  it('records a qwen:design VRAM sample at the design call site (fs-45 v1 wiring)', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send(designBody);

    expect(res.status).toBe(200);
    // The design site calls maybeSampleSidecarEngine('qwen:design') while
    // VoiceDesign is still resident (inside the withGpuLoad callback, before return).
    expect(maybeSampleSidecarEngineMock).toHaveBeenCalledWith('qwen:design');
  });

  it('passes engineDeviceIsGpu(\'qwen\') as withGpuLoad\'s second arg (W2.6 — no QWEN_DEVICE override, default "auto" is GPU)', async () => {
    withGpuLoadMock.mockClear(); // isolate from any prior test's accumulated call history
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send(designBody);

    expect(res.status).toBe(200);
    expect(withGpuLoadMock.mock.calls[0][1]).toBe(true);
  });

  it('forwards persona + a calibrationText from the character line, caches the MP3, returns {voiceId,url}', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send(designBody);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body.voiceId).toBe('qwen-v_maerin');
    expect(res.body.url).toMatch(/^\/audio\/voices\/v_maerin-qwen3-tts-0\.6b-[a-z0-9]+\.mp3$/);

    /* Sidecar called once with the right payload — including the character's
       own line as the audition calibration text. #4028: the render goes to a
       private staging key and lands on the row's key (the response's voiceId);
       the only other calls are the bounded evicts after the landing. */
    expect(fetchMock.mock.calls.filter(([u]) => !String(u).includes('evict'))).toHaveLength(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:9000/qwen/design-voice');
    const sent = JSON.parse(init.body);
    expect(sent).toEqual({
      voiceId: expect.stringMatching(/^qwen-staging-/),
      voiceUuid: 'v_maerin',
      instruct: 'a poised, confident teenage girl, clear and warm',
      language: 'English',
      calibrationText: MAERIN_LINE,
    });

    /* The cached file on disk is a real MP3 at the URL's filename. */
    const fileName = res.body.url.split('/').pop() as string;
    const fileBuf = readFileSync(join(audioDir, fileName));
    expect(isMp3Magic(fileBuf)).toBe(true);
  });

  it('ONE PASS: after design, /sample for the same identity is a cache hit (no provider call)', async () => {
    const design = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send(designBody);
    expect(design.status).toBe(200);

    /* The drawer / cast row would request the 12s sample with the designed
       voice pinned in overrideTtsVoices.qwen and the character's evidence as
       the hint — exactly the inputs that reproduce the cached filename. */
    const sample = await request(app)
      .post('/api/voices/v_maerin/sample')
      .send({
        modelKey: QWEN_KEY,
        voice: { id: 'v_maerin', overrideTtsVoices: { qwen: { name: 'qwen-v_maerin' } } },
        characterHint: { evidence: [`“${MAERIN_LINE}”`, 'Wait.'] },
      });

    expect(sample.status).toBe(200);
    expect(sample.body.cached).toBe(true);
    expect(sample.body.url).toBe(design.body.url);
    /* The whole point: the player never re-synthesised. */
    expect(synthesize).not.toHaveBeenCalled();
  });

  it('OVERWRITES the cached audition on re-design (an explicit regenerate must refresh the preview)', async () => {
    const first = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send(designBody);
    expect(first.status).toBe(200);
    const fileName = first.body.url.split('/').pop() as string;
    const firstBytes = readFileSync(join(audioDir, fileName));

    /* Re-designing produces a DIFFERENT audition (the freshly-designed voice).
       The cache filename is keyed on (text, voiceId) — unchanged across
       re-designs of the same character — so the route MUST overwrite the file.
       Before the fix an `existsSync` guard skipped the write, so "Play 12s"
       (and the drawer's post-design playback, which reads this same URL) kept
       serving the FIRST design's audio and the re-design looked like a no-op. */
    fetchMock.mockResolvedValue(okSidecarResponse(new Uint8Array(24_000 * 2).fill(0x40)));
    const second = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send(designBody);
    expect(second.status).toBe(200);
    expect(second.body.url).toBe(first.body.url); // same deterministic filename
    const secondBytes = readFileSync(join(audioDir, fileName));
    expect(secondBytes.equals(firstBytes)).toBe(false); // refreshed, not stale
  });

  it('defaults the persona to the character voiceStyle and lets the body override it', async () => {
    await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send({ ...designBody, persona: 'a gruff old sailor' });
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.instruct).toBe('a gruff old sailor');
  });

  it('does NOT persist the override (design only caches + previews)', async () => {
    await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send(designBody);
    const cast = readCast();
    const maerin = cast.characters.find((c) => c.id === 'maerin');
    expect(maerin?.overrideTtsVoices).toBeUndefined();
    expect(maerin?.ttsEngine).toBeUndefined();
  });

  it('400s when neither a body persona nor a persisted voiceStyle exists', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/nopersona/design-voice`)
      .send(designBody);
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('#F10b: the landed sidecar json carries the landed voiceId, not the staging key', async () => {
    /* The real sidecar writes `{ voiceId: <the key it was given>, instruct }` to the
       private staging key; the landing renames the file, so the field must follow. */
    fetchMock.mockImplementationOnce(async (_url: unknown, init: { body: string }) => {
      const sent = JSON.parse(init.body);
      const dir = join(workspaceRoot, 'voices', 'qwen');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${sent.voiceId}.json`), JSON.stringify({ voiceId: sent.voiceId, instruct: 'a poised, confident teenage girl', rev: 'r7', language: 'english' }));
      return okSidecarResponse();
    });
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send(designBody);
    expect(res.status).toBe(200);
    const landed = JSON.parse(
      readFileSync(join(workspaceRoot, 'voices', 'qwen', `${res.body.voiceId}.json`), 'utf8'),
    );
    expect(landed.voiceId).toBe(res.body.voiceId);
    expect(landed.instruct).toBe('a poised, confident teenage girl');
    expect(landed).toMatchObject({ rev: 'r7', language: 'english' });
  });

  /* #6665 — a straight design over an existing voice moves the same files. */
  it.each([
    ['manifest', '.json'],
    ['reference clip', '__master.wav'],
  ])('a briefly hidden staged %s is rechecked and lands', async (_what, suffix) => {
    const dir = join(workspaceRoot, 'voices', 'qwen');
    const real = (s: string) => join(dir, `qwen-v_maerin${s}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(real('.pt'), 'OLD-EMBEDDING');
    writeFileSync(real('.json'), JSON.stringify({ voiceId: 'qwen-v_maerin', instruct: 'old' }));
    writeFileSync(real('__master.wav'), 'OLD-CLIP');
    fetchMock.mockImplementationOnce(async (_url: unknown, init: { body: string }) => {
      const { voiceId } = JSON.parse(init.body);
      writeFileSync(join(dir, `${voiceId}.json`), JSON.stringify({ voiceId, instruct: 'new' }));
      writeFileSync(join(dir, `${voiceId}__master.wav`), 'NEW-CLIP');
      fsFault.hidden = `${voiceId}${suffix}`;
      return okSidecarResponse();
    });
    try {
      const res = await request(app)
        .post(`/api/books/${bookId}/cast/maerin/design-voice`)
        .send(designBody);
      expect(res.status).toBe(200);
      expect(res.body.voiceId).toBe('qwen-v_maerin');
      expect(fsFault.hidden).toBe(''); // the fault fired
      expect(JSON.parse(readFileSync(real('.json'), 'utf8')).instruct).toBe('new');
      expect(readFileSync(real('__master.wav'), 'utf8')).toBe('NEW-CLIP');
    } finally {
      fsFault.hidden = '';
    }
  });

  it('400s when sampleVoiceId is missing', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send({ modelKey: QWEN_KEY });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/sampleVoiceId/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('400s when modelKey is missing or invalid', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send({ sampleVoiceId: 'v_maerin', modelKey: 'nope' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/modelKey/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('502s with a clear message when the sidecar is unreachable', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send(designBody);
    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/unreachable/i);
  });

  /* #1801 — the route used to flatten EVERY sidecar failure to 502. It now
     maps the SidecarDesignError's own status through, so an upstream 500
     arrives as 500 (and the 503 below as 503). The status-0 unreachable case
     above still clamps to 502. */
  it('surfaces the sidecar status when it returns a non-OK status', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      headers: new Headers(),
      arrayBuffer: async () => new ArrayBuffer(0),
      json: async () => ({ error: 'qwen-tts not installed' }),
    });
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send(designBody);
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/qwen-tts not installed/);
  });

  /* The signal this whole fix exists for: a 503 means "no GPU capacity — free
     VRAM and retry", which is retryable. A flat 502 reads as "the gateway is
     broken" and gives a retry UI nothing to key off. */
  it('surfaces a sidecar 503 (free-VRAM-and-retry) instead of flattening to 502', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ detail: 'GPU is saturated' }), { status: 503 }),
    );
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send(designBody);
    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/GPU is saturated/);
  });

  it('surfaces the sidecar FastAPI {detail} field, not a bare "returned 500"', async () => {
    /* The sidecar reports failures as `{ detail }` (FastAPI), e.g. a CUDA
       "Cannot copy out of meta tensor" load error. The route used to read only
       `.error`, dropping the reason and showing a generic "returned 500" — so
       the user couldn't tell WHY the model failed to load. */
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      headers: new Headers(),
      arrayBuffer: async () => new ArrayBuffer(0),
      json: async () => ({ detail: 'Cannot copy out of meta tensor; no data!' }),
    });
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send(designBody);
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/meta tensor/);
    expect(res.body.error).not.toMatch(/returned 500/);
  });

  /* #5001 — the 409 names the design that is actually live. #5182 (option b): only a bulk
     design refuses this route now; a live single design does not (see below). */
  describe.each([
    ['bulk', /"Design full cast" run is in progress/],
  ] as const)('409s while a %s design is live', (kind, sentence) => {
    it('answers the sentence for that kind and never reaches the sidecar', async () => {
      const { markDesignBusy, clearDesignBusy } = await import('../tts/design-lock.js');
      const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK);
      markDesignBusy(bookDir, kind);
      try {
        const res = await request(app)
          .post(`/api/books/${bookId}/cast/maerin/design-voice`)
          .send(designBody);
        expect(res.status).toBe(409);
        expect(res.body.error).toMatch(sentence);
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        clearDesignBusy(bookDir);
      }
    });
  });

  /* #5182 (owner option b) — single designs queue behind each other on withDesignLock, so a live
     single design no longer refuses this route: it proceeds to the sidecar. */
  it('is not refused while a single design is live (proceeds to the sidecar)', async () => {
    const { markDesignBusy, clearDesignBusy, designBusyKind } = await import('../tts/design-lock.js');
    const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK);
    markDesignBusy(bookDir, 'single');
    try {
      const res = await request(app)
        .post(`/api/books/${bookId}/cast/maerin/design-voice`)
        .send(designBody);
      expect(res.status).toBe(200);
      expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/qwen/design-voice'))).toBe(true);
      expect(designBusyKind(bookDir)).toBe('single'); // the other design's count is left alone
    } finally {
      clearDesignBusy(bookDir);
    }
  });

  it('404s for an unknown bookId', async () => {
    const res = await request(app).post('/api/books/nope/cast/maerin/design-voice').send(designBody);
    expect(res.status).toBe(404);
  });

  it('404s for an unknown characterId', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/ghost/design-voice`)
      .send(designBody);
    expect(res.status).toBe(404);
  });

  /* fs-2 — the design proxy threads the BOOK's language to the sidecar so the
     designed voice is baked in the right language. */
  it("sends language:'Russian' to the sidecar for a 'ru' book", async () => {
    const statePath = join(
      workspaceRoot,
      'books',
      AUTHOR,
      SERIES,
      BOOK,
      '.audiobook',
      'state.json',
    );
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    writeFileSync(statePath, JSON.stringify({ ...state, language: 'ru' }));

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send(designBody);
    expect(res.status).toBe(200);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.language).toBe('Russian');
  });

  it("sends language:'English' for a book with no language field (legacy default)", async () => {
    /* beforeEach writes the book with no `language` — the seam defaults to 'en'
       → 'English', so legacy books keep designing English voices unchanged. */
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send(designBody);
    expect(res.status).toBe(200);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.language).toBe('English');
  });

  it('returns 409 when the GPU is busy with analysis (constrained card)', async () => {
    const { GpuBusyError } = await import('../gpu/gpu-load.js');
    withGpuLoadMock.mockImplementationOnce(() => {
      throw new GpuBusyError('GPU busy with analysis — try again once it finishes.');
    });
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send(designBody);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/GPU busy/i);
  });

  /* #3702 — a RetryableForkError is only ever built with a fixed, path-free sentence and no
     `code`/`syscall`, so the fs seam wrapped around it never curates it (inert by
     construction). Pin that the real sentence reaches the client unchanged. */
  it('answers a RetryableForkError with its own fixed sentence', async () => {
    const { RetryableForkError } = await import('../workspace/voice-uuid-fork.js');
    withGpuLoadMock.mockImplementationOnce(() => {
      throw new RetryableForkError('A book in this series changed while the voice was being separated; try again.');
    });
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send(designBody);
    expect(res.status).toBe(500);
    expect(res.body.error).toBe('A book in this series changed while the voice was being separated; try again.');
  });
});

describe('fs-25 — design-voice emotion variants (Wave 3)', () => {
  it('fs-55: routes emotion variant to /qwen/mint-variant with baseVoiceId + emotionInstruct (not full instruct)', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send({ ...designBody, emotion: 'angry' });

    expect(res.status).toBe(200);
    expect(res.body.voiceId).toBe('qwen-v_maerin__angry');

    // fs-55: variant design hits /qwen/mint-variant, not /qwen/design-voice.
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:9000/qwen/mint-variant');
    const sent = JSON.parse(init.body);
    // baseVoiceId is the real (non-preview, non-emotion) storage key.
    expect(sent.baseVoiceId).toBe('qwen-v_maerin');
    // #4028: the variant renders to a private staging key; it lands on
    // qwen-v_maerin__angry (the response's voiceId above).
    expect(sent.variantVoiceId).toMatch(/^qwen-staging-/);
    // emotionInstruct is the delivery clause ONLY — no persona re-description.
    expect(sent.emotionInstruct).toContain('rage');
    expect(sent.emotionInstruct).not.toContain('a poised, confident teenage girl');
    // no legacy `instruct` field on the mint-variant body.
    expect(sent.instruct).toBeUndefined();

    // the variant is persisted onto the character's qwen slot.
    const cast = readCast();
    const maerin = cast.characters.find((c) => c.id === 'maerin') as Record<string, any>;
    expect(maerin.overrideTtsVoices.qwen.variants.angry).toEqual({ name: 'qwen-v_maerin__angry' });
  });

  it('#F4: a variant with no body persona and no voiceStyle falls back to the persona recorded with the base design', async () => {
    writeQwenSidecar('qwen-nopersona', 'a gruff old sailor');
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/nopersona/design-voice`)
      .send({ ...designBody, emotion: 'angry' });
    expect(res.status).toBe(200);
    expect(res.body.voiceId).toBe('qwen-nopersona__angry');
  });

  it('#F4: the base persona is read from the uuid-keyed json, by derived key and by the slot name', async () => {
    const castPath = join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK, '.audiobook', 'cast.json');
    const cast = JSON.parse(readFileSync(castPath, 'utf8'));
    const row = cast.characters.find((c: { id: string }) => c.id === 'nopersona');
    row.voiceUuid = 'uuidAAA';
    writeFileSync(castPath, JSON.stringify(cast));
    writeQwenSidecar('qwen-uuidAAA', 'a gruff old sailor');
    const derived = await request(app)
      .post(`/api/books/${bookId}/cast/nopersona/design-voice`)
      .send({ ...designBody, emotion: 'angry' });
    expect(derived.status).toBe(200);
    row.overrideTtsVoices = { qwen: { name: 'qwen-uuidAAA' } };
    writeFileSync(castPath, JSON.stringify(cast));
    const slotted = await request(app)
      .post(`/api/books/${bookId}/cast/nopersona/design-voice`)
      .send({ ...designBody, emotion: 'sad' });
    expect(slotted.status).toBe(200);
  });

  it('#F4: a library-assigned slot reads the persona from the slot key, not the row own uuid', async () => {
    const castPath = join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK, '.audiobook', 'cast.json');
    const cast = JSON.parse(readFileSync(castPath, 'utf8'));
    const row = cast.characters.find((c: { id: string }) => c.id === 'nopersona');
    row.voiceUuid = 'ownUuid';
    row.overrideTtsVoices = { qwen: { name: 'qwen-lib1', libraryUuid: 'lib1' } };
    writeFileSync(castPath, JSON.stringify(cast));
    writeQwenSidecar('qwen-lib1', 'a library voice persona');
    const { resolveVariantPersona } = await import('./qwen-voice.js');
    await expect(resolveVariantPersona(row, 'nopersona', '', 'angry')).resolves.toBe('a library voice persona');
    /* #4948 -- the variant itself is refused on a My voice slot. */
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/nopersona/design-voice`)
      .send({ ...designBody, emotion: 'angry' });
    expect(res.status).toBe(409);
  });

  it('#F4: an unreadable base json answers a retryable 500, not "No persona"', async () => {
    const dir = join(workspaceRoot, 'voices', 'qwen');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'qwen-nopersona.json'), '{ "instruct": ');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/nopersona/design-voice`)
      .send({ ...designBody, emotion: 'angry' });
    errSpy.mockRestore();
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/try again/);
  });

  it('#F4: a variant still 400s when no persona exists anywhere', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/nopersona/design-voice`)
      .send({ ...designBody, emotion: 'angry' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/No persona to design from/);
  });

  it("fs-59 CJK: EMOTION_INSTRUCT is language-invariant — a 'zh' book gets the same clause as English, no crash", async () => {
    /* EMOTION_INSTRUCT is keyed purely by emotion, never by language, so the
       lookup can't return undefined for any book language. Documents the
       CJK deferral (Task 4a.2): the delivery clause deliberately stays
       English for zh/ja too, consistent with the Qwen VoiceDesign
       persona-stays-English won't-fix. */
    const statePath = join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK, '.audiobook', 'state.json');
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    writeFileSync(statePath, JSON.stringify({ ...state, language: 'zh' }));

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send({ ...designBody, emotion: 'angry' });

    expect(res.status).toBe(200);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.language).toBe('Chinese');
    // Same English delivery clause as the EN/RU 'angry' case above —
    // language never participates in the EMOTION_INSTRUCT lookup key.
    expect(sent.emotionInstruct).toContain('rage');
  });

  it('#1057: designing a VARIANT for a no-uuid character does NOT mint a uuid (would orphan the base .pt)', async () => {
    /* Strip maerin's pre-seeded uuid so it resolves via the legacy voiceId key
       (qwen-v_maerin), where its base .pt actually lives. Designing a VARIANT
       must anchor on that key WITHOUT minting a fresh uuid — minting would flip
       the base's storage key to qwen-<uuid> while the base .pt stays put,
       orphaning it (the bulk "Emotion variants" no-op bug). */
    const noUuid = characters.map((c) => (c.id === 'maerin' ? { ...c, voiceUuid: undefined } : c));
    writeBookOnDisk(noUuid);

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send({ ...designBody, emotion: 'angry' });

    expect(res.status).toBe(200);
    // Anchors on the legacy key, not a freshly-minted qwen-<uuid>.
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.baseVoiceId).toBe('qwen-v_maerin');
    // Crucially: no uuid was stamped onto the character.
    const maerin = readCast().characters.find((c) => c.id === 'maerin') as Record<string, unknown>;
    expect(maerin.voiceUuid).toBeUndefined();
  });

  it('rejects an out-of-enum / neutral emotion with 400', async () => {
    const bad = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send({ ...designBody, emotion: 'furious' });
    expect(bad.status).toBe(400);

    const neutral = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send({ ...designBody, emotion: 'neutral' });
    expect(neutral.status).toBe(400);
  });

  it('a base design (no emotion) leaves variants untouched', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send(designBody);
    expect(res.status).toBe(200);
    expect(res.body.voiceId).toBe('qwen-v_maerin');
    const cast = readCast();
    const maerin = cast.characters.find((c) => c.id === 'maerin') as Record<string, any>;
    expect(maerin.overrideTtsVoices?.qwen?.variants).toBeUndefined();
  });
});

/* #1954 — an emotion variant of a CLONED voice is refused, not anchored.

   Pre-fix, the variant path computed its anchor as `qwenStorageKey(character,
   characterId)`, which for `lyra` is `qwen-v_lyra` — while her actual cloned
   artifact lives at `qwen-lyra-lib-uuid`. So the mint either anchored to a
   DIFFERENT voice's `.pt` (whatever `qwen-v_lyra` happens to be) or to nothing,
   and the variant it wrote landed under a key the render path never looks up
   (`pickVoiceForEngine` resolves a cloned qwen slot to `qwen-<libraryUuid>`, so
   `pickEmotionVariantVoice` asks for `qwen-lyra-lib-uuid__angry`).

   The chosen resolution is REFUSAL rather than correct anchoring — see the
   guard's own comment in qwen-voice.ts. */
describe('#1954 — emotion variants for a CLONED voice', () => {
  it('refuses with 409 clone_protected, never calls the sidecar, and persists nothing', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/lyra/design-voice`)
      .send({ sampleVoiceId: 'v_lyra', modelKey: QWEN_KEY, emotion: 'angry' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('clone_protected');
    /* Actionable, not just a refusal: it names the character and says what to
       do instead. */
    expect(res.body.error).toContain('Lyra');
    expect(res.body.error).toMatch(/designed voice/i);

    /* No GPU work at all — the refusal lands before the sidecar is touched. */
    expect(fetchMock).not.toHaveBeenCalled();

    /* And nothing was written onto the cloned slot: no variants map, and the
       clone marker is byte-identical to what was seeded. */
    const lyra = readCast().characters.find((c) => c.id === 'lyra') as Record<string, any>;
    expect(lyra.overrideTtsVoices.qwen).toEqual({
      name: 'qwen-lyra-lib-uuid',
      libraryUuid: 'lyra-lib-uuid',
      provenance: 'cloned',
    });
  });

  it('the refusal lives at the shared design core, so every caller is covered', async () => {
    /* The route guard above is the UX; this is the load-bearing one. The bug
       was reachable precisely because the anchor computation had no guard of
       its own — a second caller (the bulk job, or any future one) reproduced
       it. Pinning the core means the wrong anchor can no longer be COMPUTED,
       not merely no longer offered. */
    const { designQwenVoiceForCharacter } = await import('./qwen-voice.js');
    const clonedCharacter = characters.find((c) => c.id === 'lyra')!;

    await expect(
      designQwenVoiceForCharacter({
        bookId,
        bookDir: join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK),
        character: clonedCharacter as never,
        characterId: 'lyra',
        persona: 'a warm, low-voiced woman',
        sampleVoiceId: 'v_lyra',
        modelKey: QWEN_KEY,
        language: 'English',
        emotion: 'angry',
      }),
    ).rejects.toThrow(/cloned voice/i);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does NOT refuse a BASE design for the same cloned character (variants only)', async () => {
    /* Scope discipline: this fix is about the variant anchor. A base design on
       this route writes `qwen-<voiceUuid>.pt` and persists nothing, so it never
       touches the clone — gating it too would be an unrelated behaviour change. */
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/lyra/design-voice`)
      .send({ sampleVoiceId: 'v_lyra', modelKey: QWEN_KEY });

    expect(res.status).toBe(200);
    expect(fetchMock.mock.calls.filter(([u]) => !String(u).includes('evict'))).toHaveLength(1);
    expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:9000/qwen/design-voice');
  });

  describe('series-wide (Task 7, v5 upfront fix + write-time integration)', () => {
    const siblingDirs: string[] = [];

    /* Sibling book in THIS suite's own AUTHOR/SERIES, confirmed-cast so both
       the upfront hasClonedSlotAmongMatches scan and persistEmotionVariant's
       own fresh scan see it. */
    function makeSiblingBook(title: string, chars: object[]): string {
      const dir = join(workspaceRoot, 'books', AUTHOR, SERIES, title);
      mkdirSync(join(dir, '.audiobook'), { recursive: true });
      writeFileSync(
        join(dir, '.audiobook', 'state.json'),
        JSON.stringify({
          bookId: `sibling-${title}`,
          manuscriptId: `m-sibling-${title}`,
          title,
          author: AUTHOR,
          series: SERIES,
          seriesPosition: 2,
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
      writeFileSync(join(dir, '.audiobook', 'cast.json'), JSON.stringify({ characters: chars }));
      siblingDirs.push(dir);
      return dir;
    }

    afterEach(() => {
      while (siblingDirs.length) {
        rmSync(siblingDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    });

    it('409s before any GPU design call when the character is cloned on a SIBLING book, not this one (v5 upfront fix)', async () => {
      makeSiblingBook('Sibling Cloned One', [
        {
          id: 'linked-char',
          voiceId: 'linked-char',
          overrideTtsVoices: { coqui: { name: 'clone-linked', provenance: 'cloned' } },
        },
      ]);

      const res = await request(app)
        .post(`/api/books/${bookId}/cast/linked-char/design-voice`)
        .send({ persona: 'x', sampleVoiceId: 'char-linked', modelKey: QWEN_KEY, emotion: 'angry' });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('clone_protected');
      /* No GPU work at all — the series-wide upfront check runs before the
         sidecar is ever touched, matching the book-local guard it replaces. */
      expect(fetchMock).not.toHaveBeenCalled();

      const linked = readCast().characters.find((c) => c.id === 'linked-char') as Record<
        string,
        any
      >;
      expect(linked.overrideTtsVoices).toBeUndefined();
    });

    it('write-time: a clone appearing on a linked book between the upfront check and the write reports 409 clone_protected', async () => {
      /* Clean at first read (the route's own upfront hasClonedSlotAmongMatches
         scan) — then, by the time persistEmotionVariant runs its own fresh
         series-wide re-check, a clone has appeared on the sibling. Same
         residual-window shape as Task 6's persistEmotionVariant test, applied
         here at the route's write-time integration instead. */
      const siblingBookDir = makeSiblingBook('Sibling Residual One', [{ id: 'c1', voiceId: 'c1' }]);

      const stateIo = await import('../workspace/state-io.js');
      const actual = await vi.importActual<typeof import('../workspace/state-io.js')>(
        '../workspace/state-io.js',
      );
      const { castJsonPath } = await import('../workspace/paths.js');
      const siblingCastPath = castJsonPath(siblingBookDir);

      let callsForSiblingPath = 0;
      const spy = vi.mocked(stateIo.readJson).mockImplementation(async (path: string) => {
        if (path !== siblingCastPath) return actual.readJson(path);
        callsForSiblingPath += 1;
        // Call #1: the route's upfront hasClonedSlotAmongMatches scan — clean.
        if (callsForSiblingPath === 1) return actual.readJson(path);
        // Call #2+: persistEmotionVariant's own fresh re-check — clone appears.
        return {
          characters: [
            {
              id: 'c1',
              voiceId: 'c1',
              overrideTtsVoices: { coqui: { name: 'clone-c1', provenance: 'cloned' } },
            },
          ],
        };
      });

      try {
        const res = await request(app)
          .post(`/api/books/${bookId}/cast/c1/design-voice`)
          .send({ persona: 'x', sampleVoiceId: 'char-c1', modelKey: QWEN_KEY, emotion: 'angry' });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('clone_protected');

        /* The design DID happen (it's the write-time check that refused), but
           nothing was persisted onto c1's cast entry. */
        const c1 = readCast().characters.find((c) => c.id === 'c1') as Record<string, any>;
        expect(c1.overrideTtsVoices?.qwen?.variants).toBeUndefined();
      } finally {
        spy.mockImplementation(actual.readJson);
      }
    });
  });
});

describe('GET /api/books/:bookId/cast/:characterId/designed-persona', () => {
  it('returns the sidecar instruct for a character whose voice was designed (derived voiceId)', async () => {
    writeQwenSidecar('qwen-v_maerin', 'a poised, confident teenage girl, clear and warm');
    const res = await request(app).get(`/api/books/${bookId}/cast/maerin/designed-persona`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ instruct: 'a poised, confident teenage girl, clear and warm' });
  });

  it('resolves the per-character override name, not the derived qwen-<voiceId>', async () => {
    /* overridechar.voiceId is v_other, but its override pins qwen-custom-name —
       the persona must come from the OVERRIDE sidecar. */
    writeQwenSidecar('qwen-custom-name', 'a gruff old sailor, weathered and slow');
    writeQwenSidecar('qwen-v_other', 'WRONG — derived name, should be ignored');
    const res = await request(app).get(`/api/books/${bookId}/cast/overridechar/designed-persona`);
    expect(res.status).toBe(200);
    expect(res.body.instruct).toBe('a gruff old sailor, weathered and slow');
  });

  it('returns an empty instruct (200, not 404) when no sidecar exists on disk', async () => {
    const res = await request(app).get(`/api/books/${bookId}/cast/maerin/designed-persona`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ instruct: '' });
  });

  it('returns an empty instruct when the sidecar exists but has no instruct key', async () => {
    writeQwenSidecar('qwen-v_maerin', undefined);
    const res = await request(app).get(`/api/books/${bookId}/cast/maerin/designed-persona`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ instruct: '' });
  });

  it('404s for an unknown bookId', async () => {
    const res = await request(app).get('/api/books/nope/cast/maerin/designed-persona');
    expect(res.status).toBe(404);
  });

  it('404s for an unknown characterId', async () => {
    const res = await request(app).get(`/api/books/${bookId}/cast/ghost/designed-persona`);
    expect(res.status).toBe(404);
  });
});

describe('Preview / promote / discard (plan 161 — non-destructive A/B)', () => {
  const qwenDir = () => join(workspaceRoot, 'voices', 'qwen');
  /* Stand in for what the (mocked) sidecar would write at design time. */
  function stagedPreviewArtifacts(previewId: string) {
    mkdirSync(qwenDir(), { recursive: true });
    writeFileSync(join(qwenDir(), `${previewId}.pt`), 'EMBEDDING');
    writeFileSync(
      join(qwenDir(), `${previewId}.json`),
      JSON.stringify({ voiceId: previewId, instruct: 'a brand new take' }),
    );
  }

  it('design-voice with preview:true stages under a -preview id (live voice untouched)', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send({ ...designBody, preview: true });
    expect(res.status).toBe(200);
    expect(res.body.voiceId).toBe(PREVIEW);
    /* #4028 — the sidecar renders to a private staging key, never the live id;
       the design then lands on the row's own preview id. */
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.voiceId).toMatch(/^qwen-staging-/);
  });

  it('promote-voice moves the preview onto the stable id, returns it, and evicts the sidecar cache', async () => {
    stagedPreviewArtifacts(PREVIEW);
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/promote-voice`)
      .send({ previewVoiceId: PREVIEW, sampleVoiceId: 'v_maerin', modelKey: QWEN_KEY });

    expect(res.status).toBe(200);
    expect(res.body.voiceId).toBe('qwen-v_maerin');
    expect(res.body.url).toMatch(/^\/audio\/voices\/v_maerin-qwen3-tts-0\.6b-[a-z0-9]+\.mp3$/);
    /* Files moved: real id now present, preview gone. */
    expect(existsSync(join(qwenDir(), 'qwen-v_maerin.pt'))).toBe(true);
    expect(existsSync(join(qwenDir(), 'qwen-v_maerin.json'))).toBe(true);
    expect(existsSync(join(qwenDir(), `${PREVIEW}.pt`))).toBe(false);
    /* The sidecar cache for the REAL id was evicted so the swap is seen. */
    const evictCall = fetchMock.mock.calls.find(([u]) => String(u).endsWith('/qwen/evict-voice'));
    expect(evictCall).toBeTruthy();
    expect(JSON.parse(evictCall![1].body).voiceId).toBe('qwen-v_maerin');
  });

  it('#F10b: promote-voice records the real key, not the preview key, in the moved json', async () => {
    stagedPreviewArtifacts(PREVIEW);
    writeFileSync(join(qwenDir(), `${PREVIEW}.json`), JSON.stringify({ voiceId: PREVIEW, instruct: 'x', rev: 'r7', language: 'english' }));
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/promote-voice`)
      .send({ previewVoiceId: PREVIEW, sampleVoiceId: 'v_maerin', modelKey: QWEN_KEY });
    expect(res.status).toBe(200);
    const landed = JSON.parse(readFileSync(join(qwenDir(), 'qwen-v_maerin.json'), 'utf8'));
    expect(landed.voiceId).toBe('qwen-v_maerin');
    expect(landed).toMatchObject({ rev: 'r7', language: 'english' });
  });

  it('#F10b: a first design lands with the voiceUuid the row ended up on, not the null the sidecar saw', async () => {
    const castPath = join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK, '.audiobook', 'cast.json');
    const cast = JSON.parse(readFileSync(castPath, 'utf8'));
    const row = cast.characters.find((c: { id: string }) => c.id === 'nopersona');
    row.voiceStyle = 'a gruff old sailor';
    writeFileSync(castPath, JSON.stringify(cast));
    fetchMock.mockImplementationOnce(async (_url: unknown, init: { body: string }) => {
      const sent = JSON.parse(init.body);
      const dir = join(workspaceRoot, 'voices', 'qwen');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${sent.voiceId}.json`), JSON.stringify({ voiceId: sent.voiceId, voiceUuid: null, instruct: 'x', rev: 'r7', language: 'english' }));
      return okSidecarResponse();
    });
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/nopersona/design-voice`)
      .send(designBody);
    expect(res.status).toBe(200);
    expect(res.body.voiceUuid).toBeTruthy();
    const landed = JSON.parse(readFileSync(join(workspaceRoot, 'voices', 'qwen', `${res.body.voiceId}.json`), 'utf8'));
    expect(landed.voiceUuid).toBe(res.body.voiceUuid);
    expect(landed).toMatchObject({ rev: 'r7', language: 'english', instruct: 'x' });
    expect(landed.voiceId).toBe(res.body.voiceId);
  });

  it('promote-voice renames the preview’s retained reference clip onto the real key (fix wave, §2.3 consent gap)', async () => {
    stagedPreviewArtifacts(PREVIEW);
    writeFileSync(join(qwenDir(), `${PREVIEW}__master.wav`), 'REF-CLIP');

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/promote-voice`)
      .send({ previewVoiceId: PREVIEW, sampleVoiceId: 'v_maerin', modelKey: QWEN_KEY });

    expect(res.status).toBe(200);
    expect(existsSync(join(qwenDir(), 'qwen-v_maerin__master.wav'))).toBe(true);
    expect(existsSync(join(qwenDir(), `${PREVIEW}__master.wav`))).toBe(false);
  });

  it('promote-voice still succeeds when the preview has no retained reference clip (pre-fix design, best-effort)', async () => {
    stagedPreviewArtifacts(PREVIEW);
    /* No `-preview__master.wav` seeded at all. */
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/promote-voice`)
      .send({ previewVoiceId: PREVIEW, sampleVoiceId: 'v_maerin', modelKey: QWEN_KEY });

    expect(res.status).toBe(200);
    expect(existsSync(join(qwenDir(), 'qwen-v_maerin__master.wav'))).toBe(false);
  });

  /* #6665 — Keep must ride out a briefly locked or hidden clip or manifest. */
  describe('promote-voice with a locked or hidden preview file (#6665)', () => {
    const real = (suffix: string) => join(qwenDir(), `qwen-v_maerin${suffix}`);
    function stageOldAndNew() {
      stagedPreviewArtifacts(PREVIEW);
      writeFileSync(join(qwenDir(), `${PREVIEW}__master.wav`), 'NEW-CLIP');
      writeFileSync(real('.pt'), 'OLD-EMBEDDING');
      writeFileSync(real('.json'), JSON.stringify({ voiceId: 'qwen-v_maerin', instruct: 'old' }));
      writeFileSync(real('__master.wav'), 'OLD-CLIP');
    }
    const keep = () =>
      request(app)
        .post(`/api/books/${bookId}/cast/maerin/promote-voice`)
        .send({ previewVoiceId: PREVIEW, sampleVoiceId: 'v_maerin', modelKey: QWEN_KEY });
    afterEach(() => {
      Object.assign(fsFault, { locked: '', lockedTimes: 0, hidden: '', destGone: 0 });
    });

    it('a briefly locked reference clip is retried and lands', async () => {
      stageOldAndNew();
      Object.assign(fsFault, { locked: `${PREVIEW}__master.wav`, lockedTimes: 2 });
      expect((await keep()).status).toBe(200);
      expect(readFileSync(real('__master.wav'), 'utf8')).toBe('NEW-CLIP');
      /* Renamed over the old clip: it was still there at every refused rename. */
      expect(fsFault.destGone).toBe(0);
    });

    it.each([
      ['manifest', '.json'],
      ['reference clip', '__master.wav'],
    ])('a briefly hidden %s is rechecked and lands', async (_what, suffix) => {
      stageOldAndNew();
      fsFault.hidden = `${PREVIEW}${suffix}`;
      expect((await keep()).status).toBe(200);
      expect(existsSync(join(qwenDir(), `${PREVIEW}${suffix}`))).toBe(false);
      expect(JSON.parse(readFileSync(real('.json'), 'utf8')).instruct).toBe('a brand new take');
      expect(readFileSync(real('__master.wav'), 'utf8')).toBe('NEW-CLIP');
    });

    it('a clip that stays locked takes the old voice’s clip with it, and Keep succeeds', async () => {
      stageOldAndNew();
      Object.assign(fsFault, { locked: `${PREVIEW}__master.wav`, lockedTimes: Infinity });
      expect((await keep()).status).toBe(200);
      expect(existsSync(real('__master.wav'))).toBe(false);
    }, 20_000);

    /* Deliberately unlike the clip: the old manifest stays (see the route). */
    it('a manifest that stays locked leaves the old one, and Keep succeeds', async () => {
      stageOldAndNew();
      Object.assign(fsFault, { locked: `${PREVIEW}.json`, lockedTimes: Infinity });
      expect((await keep()).status).toBe(200);
      expect(JSON.parse(readFileSync(real('.json'), 'utf8')).instruct).toBe('old');
      expect(readFileSync(real('.pt'), 'utf8')).toBe('EMBEDDING');
      expect(readFileSync(real('__master.wav'), 'utf8')).toBe('NEW-CLIP');
    }, 20_000);

    it('a preview with no clip and no manifest leaves none of the old voice’s behind', async () => {
      stageOldAndNew();
      rmSync(join(qwenDir(), `${PREVIEW}.json`));
      rmSync(join(qwenDir(), `${PREVIEW}__master.wav`));
      expect((await keep()).status).toBe(200);
      expect(existsSync(real('__master.wav'))).toBe(false);
      /* The route writes a fresh manifest afterwards; none of the old one survives. */
      const manifest = existsSync(real('.json')) ? readFileSync(real('.json'), 'utf8') : '';
      expect(manifest).not.toContain('"old"');
    });
  });

  it('promote-voice makes the redesigned character’s emotion variants stale (no cast.json write; files left for the startup sweep)', async () => {
    /* A redesign replaces the base embedding, so every variant minted from the
       OLD embedding is now stale. Seed maerin with a live base + two designed
       variants, stage a new preview, and promote it. #4040 — the promote gives the
       base a fresh `rev` and writes no cast.json: the slots stay on disk but are
       stale (dropStaleVariants removes them from every read), base preserved.
       #4026 — the variant files stay on disk; sweepOrphanVariantFiles removes
       them at the next startup once nothing names them. */
    stagedPreviewArtifacts(PREVIEW);
    writeFileSync(join(qwenDir(), 'qwen-v_maerin.pt'), 'OLD-BASE'); // a redesign, not a first file
    for (const id of ['qwen-v_maerin__angry', 'qwen-v_maerin__sad']) {
      writeFileSync(join(qwenDir(), `${id}.pt`), 'STALE');
      writeFileSync(join(qwenDir(), `${id}.json`), JSON.stringify({ voiceId: id }));
    }
    const withVariants = characters.map((c) =>
      c.id === 'maerin'
        ? {
            ...c,
            overrideTtsVoices: {
              qwen: {
                name: 'qwen-v_maerin',
                variants: {
                  angry: { name: 'qwen-v_maerin__angry' },
                  sad: { name: 'qwen-v_maerin__sad' },
                },
              },
            },
          }
        : c,
    );
    writeFileSync(
      join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK, '.audiobook', 'cast.json'),
      JSON.stringify({ characters: withVariants }),
    );

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/promote-voice`)
      .send({ previewVoiceId: PREVIEW, sampleVoiceId: 'v_maerin', modelKey: QWEN_KEY });

    expect(res.status).toBe(200);
    /* No cast.json write: the slots are still on disk, and stale (the badge
       clears, since the GET serves the stale-dropped cast); base intact. */
    const maerin = readCast().characters.find((c) => c.id === 'maerin')!;
    const qwen = maerin.overrideTtsVoices as { qwen: { name: string; variants?: unknown } };
    expect(Object.keys(qwen.qwen.variants as object)).toEqual(['angry', 'sad']);
    expect(qwen.qwen.name).toBe('qwen-v_maerin');
    const { dropStaleVariants } = await import('../workspace/variant-base-rev.js');
    const [served] = await dropStaleVariants([maerin]);
    expect((served.overrideTtsVoices as { qwen: { variants?: unknown } }).qwen.variants).toBeUndefined();
    expect(JSON.parse(readFileSync(join(qwenDir(), 'qwen-v_maerin.json'), 'utf8')).rev).toEqual(expect.any(String));
    /* #4026 — the variant files are not deleted by the promote. */
    expect(existsSync(join(qwenDir(), 'qwen-v_maerin__angry.pt'))).toBe(true);
    expect(existsSync(join(qwenDir(), 'qwen-v_maerin__angry.json'))).toBe(true);
    expect(existsSync(join(qwenDir(), 'qwen-v_maerin__sad.pt'))).toBe(true);
    /* The base is evicted from the sidecar cache (its embedding was replaced). */
    const evicted = fetchMock.mock.calls
      .filter(([u]) => String(u).endsWith('/qwen/evict-voice'))
      .map(([, init]) => JSON.parse((init as { body: string }).body).voiceId);
    expect(evicted).toContain('qwen-v_maerin');
  });

  /* #2127 — the evict fetch had no AbortSignal, so a sidecar that accepts the
     TCP connection but never responds (blocked mid model load/recycle — routine
     on this box) hung the triggering request for up to undici's ~300s default,
     even though cast.json and the files were already written. A sidecar mock
     that never settles on its own must still let the promote respond, bounded
     by EVICT_FETCH_TIMEOUT_MS. The mock settles only via the real AbortSignal
     the route passes, so this passes only if the signal is wired through. (It
     was pinned on the variant DELETE until #4026 removed that route's evict.) */
  it('#2127 — a sidecar evict that never responds does not hang promote-voice past the eviction timeout', async () => {
    stagedPreviewArtifacts(PREVIEW);
    const { EVICT_FETCH_TIMEOUT_MS } = await import('./qwen-voice.js');
    fetchMock.mockImplementation((url: unknown, init?: unknown) => {
      if (String(url).endsWith('/qwen/evict-voice')) {
        return new Promise((_resolve, reject) => {
          const signal = (init as { signal?: AbortSignal } | undefined)?.signal;
          signal?.addEventListener('abort', () => {
            const err = new Error('The operation was aborted.');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      return Promise.resolve({ ok: true });
    });

    const start = Date.now();
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/promote-voice`)
      .send({ previewVoiceId: PREVIEW, sampleVoiceId: 'v_maerin', modelKey: QWEN_KEY });
    const elapsed = Date.now() - start;

    expect(res.status).toBe(200);
    expect(elapsed).toBeGreaterThanOrEqual(EVICT_FETCH_TIMEOUT_MS - 200);
    expect(elapsed).toBeLessThan(EVICT_FETCH_TIMEOUT_MS + 2_000);
    expect(existsSync(join(qwenDir(), 'qwen-v_maerin.pt'))).toBe(true);
  });

  it('promote-voice 409s when nothing was staged', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/promote-voice`)
      .send({ previewVoiceId: PREVIEW, sampleVoiceId: 'v_maerin', modelKey: QWEN_KEY });
    expect(res.status).toBe(409);
    /* PR #3714 review -- the stat error's absolute preview path stays out of the body. */
    expect(res.body.error).toBe('No staged preview voice to promote.');
    expect(JSON.stringify(res.body)).not.toMatch(/ENOENT|\.pt\b/);
  });

  it('promote-voice 409s WITHOUT deleting the live .pt on a double-promote (#1804 data-loss guard)', async () => {
    mkdirSync(qwenDir(), { recursive: true });
    writeFileSync(join(qwenDir(), 'qwen-v_maerin.pt'), 'LIVE');
    // No preview `.pt` staged — mirrors a double-promote (second click after
    // the first already consumed the preview).

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/promote-voice`)
      .send({ previewVoiceId: PREVIEW, sampleVoiceId: 'v_maerin', modelKey: QWEN_KEY });

    expect(res.status).toBe(409);
    expect(existsSync(join(qwenDir(), 'qwen-v_maerin.pt'))).toBe(true); // live artifact must survive
    expect(readFileSync(join(qwenDir(), 'qwen-v_maerin.pt'), 'utf8')).toBe('LIVE');
  });

  it('promote-voice 400s on a previewVoiceId that is not this character’s preview', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/promote-voice`)
      .send({ previewVoiceId: 'qwen-someone-else-preview', sampleVoiceId: 'v_maerin', modelKey: QWEN_KEY });
    expect(res.status).toBe(400);
  });

  it('discard-voice removes the staged preview and never touches the live voice', async () => {
    stagedPreviewArtifacts(PREVIEW);
    /* A live voice exists alongside the preview — it must survive. */
    writeFileSync(join(qwenDir(), 'qwen-v_maerin.pt'), 'LIVE');
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/discard-voice`)
      .send({ previewVoiceId: PREVIEW, sampleVoiceId: 'v_maerin', modelKey: QWEN_KEY });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(existsSync(join(qwenDir(), `${PREVIEW}.pt`))).toBe(false);
    expect(existsSync(join(qwenDir(), `${PREVIEW}.json`))).toBe(false);
    expect(readFileSync(join(qwenDir(), 'qwen-v_maerin.pt'), 'utf8')).toBe('LIVE');
  });

  it('discard-voice also erases the preview’s retained reference clip (fix wave, §2.3 consent gap)', async () => {
    stagedPreviewArtifacts(PREVIEW);
    writeFileSync(join(qwenDir(), `${PREVIEW}__master.wav`), 'REF-CLIP');

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/discard-voice`)
      .send({ previewVoiceId: PREVIEW, sampleVoiceId: 'v_maerin', modelKey: QWEN_KEY });

    expect(res.status).toBe(200);
    expect(existsSync(join(qwenDir(), `${PREVIEW}__master.wav`))).toBe(false);
  });
});

/* #1981, Task 7 — promote-voice's stale-variants teardown write races
   POST /voice-library/:voiceUuid/assign for a DIFFERENT character of the same
   book. Pre-#3711 history (the #3773 paragraph below says what the /assign
   variant still proves): unlocked, each side's own `readJson` could land
   before the other side's write, so whichever side wrote LAST replayed a
   `characters` snapshot that predated the other's write and silently dropped
   it — which side lost depended on interleaving (measured: promote-voice's
   own teardown was the one lost, not assign's), so both survival assertions
   below matter, not just one. Locked, promote-voice re-reads fresh cast.json
   inside `withCastLock`, so both mutations survive regardless of interleaving.

   #1981 race-hardening round (Aug 2026) — a bare `Promise.all` of the two
   requests (the original shape of this test) does NOT interleave reliably:
   measured at ~50% per-trial detection (15 red / 30 external runs,
   `withCastLock` mutated to a pass-through, `--retry=0`) — the prior header
   comment's "interleaves deterministically" claim did not hold up under
   measurement. Every OTHER race test hardened in this same round measured
   20/20 deterministic on this box (see the hardening report's table), so
   this one is a genuine outlier: promote-voice's handler does several real
   file renames plus a sidecar-evict `fetch` between its OWN two `readJson`
   calls, which is enough async distance for the interleaving to go either
   way depending on OS/fs scheduling.

   A naive fix — loop the bare-`Promise.all` trial N times and require every
   trial to pass — does NOT work here either, and was tried first: repeating
   the trial WITHIN one vitest process is not independent sampling. Diagnostic
   instrumentation across 25 in-process repeats showed only the FIRST trial
   ever caught the miss; trials 2–25 consistently "passed" once the process's
   JIT/fs-thread-pool state settled — a process-level correlation invisible to
   a per-trial probability model. 25 external re-runs of that loop-based
   version still went green 9/20 times, i.e. no better than the original
   single-trial test.

   The fix that actually reproduces the bug on demand: SCRIPT the
   interleaving deterministically, the same technique
   book-state-preserve-voices.test.ts's own #1981 race test uses for its
   asymmetric-preamble PUT-vs-assign race. Intercept the in-lock call to
   `readJson` for this book's cast.json (since #4028 its only one) — promote-voice's own "fresh read"
   inside its (real) `withCastLock` span, the one whose snapshot the
   teardown write is based on — read the real bytes immediately (so the read
   genuinely happens-before assign's write, matching the bug's precondition)
   but hold the JS-visible resolution open behind a manually-released gate.
   The second writer then gets a generous one-directional head start: it
   completes fully when unlocked (the bug window) or queues behind
   promote-voice's still-held lock when locked (the fix) — either way nothing depends on
   tuning a tight timing window. This lands a single trial, deterministically,
   in the same 200-of-200-class category the cast-lock.ts docstring cites for
   the base primitive — no in-process repetition needed, and none of the
   process-correlation risk that repetition carries. Confirmed empirically
   pre-#3711, with /assign as the second writer: 20/20 external re-runs went
   red against the `withCastLock` pass-through (see the hardening report).
   That no longer holds for /assign (below); the cast-lock-alone test is the
   one that still goes red under that mutation.

   #3773 — the route-level /assign race below is NOT cast-lock proof: both
   promote-voice and /assign hold `book-op:<bookId>` (#3711), which serialises
   them on its own, so that test stays green with `withCastLock` replaced by a
   no-op (confirmed: no-op cast lock green; no-op cast lock AND book-op red;
   no-op book-op alone green). The cast-lock proof drives the second writer
   through `persistEmotionVariant`, which takes the cast lock and no book-op.

   #4040 — promote-voice no longer writes cast.json (the variants it used to
   drop are marked stale through the base's `rev`), so there is no teardown
   write left to race: both tests now pin that none comes back. */
describe('#1981 — promote-voice races a concurrent cast writer for a different character', () => {
  let vl: typeof import('../workspace/voice-library.js');
  let castJsonPath: typeof import('../workspace/paths.js').castJsonPath;
  let persistEmotionVariant: typeof import('./qwen-voice.js').persistEmotionVariant;

  beforeAll(async () => {
    persistEmotionVariant = (await import('./qwen-voice.js')).persistEmotionVariant;
    /* voiceLibraryRouter itself is mounted in the file's top-level beforeAll,
       alongside the other routers this file shares — this describe still
       needs the workspace module + castJsonPath for its own test body. */
    const [voiceLibMod, { castJsonPath: cjp }] = await Promise.all([
      import('../workspace/voice-library.js'),
      import('../workspace/paths.js'),
    ]);
    vl = voiceLibMod;
    castJsonPath = cjp;
  });

  /* Shared scaffold for both race tests below. Seeds maerin with a variants
     map, then scripts the interleaving: promote-voice's cast.json
     `readJson` (its fresh, in-lock read; its only one since #4028) is held open behind a gate while
     `startSecondWriter` runs for a generous head start. `startSecondWriter`
     is only called once promote-voice is parked INSIDE its cast-lock span. */
  async function racePromoteVoiceAgainst(
    startSecondWriter: (bookDir: string) => Promise<unknown>,
    /* Opt-in premise pin (#3773): assert the second writer entered the cast
       lock while promote-voice was parked. A writer serialised by
       book-op (e.g. /assign) legitimately fails it, so only the cast-lock-
       alone test sets it. */
    opts: { requireSecondWriterRead?: boolean } = {},
  ): Promise<{ resPromote: request.Response; second: unknown }> {
    const qwenDir = () => join(workspaceRoot, 'voices', 'qwen');
    mkdirSync(qwenDir(), { recursive: true });
    writeFileSync(join(qwenDir(), `${PREVIEW}.pt`), 'EMBEDDING');
    writeFileSync(
      join(qwenDir(), `${PREVIEW}.json`),
      JSON.stringify({ voiceId: PREVIEW, instruct: 'a brand new take' }),
    );
    /* maerin carries a `variants` map: before #4040 the promote rewrote
       cast.json to drop it (the teardown write these races pinned); since
       #4040 the map is left on disk, stale, and nothing is written. */
    const withVariants = characters.map((c) =>
      c.id === 'maerin'
        ? {
            ...c,
            overrideTtsVoices: {
              qwen: {
                name: 'qwen-v_maerin',
                variants: { angry: { name: 'qwen-v_maerin__angry' } },
              },
            },
          }
        : c,
    );
    const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK);
    writeFileSync(
      join(bookDir, '.audiobook', 'cast.json'),
      JSON.stringify({ characters: withVariants }),
    );

    /* Script the interleaving: hold promote-voice's in-lock `readJson` call
       for this book's cast.json (its fresh, in-lock read) open until the
       second writer has had a generous chance to write. See this describe's
       header comment for the full rationale. */
    const stateIo = await import('../workspace/state-io.js');
    const actual = await vi.importActual<typeof import('../workspace/state-io.js')>(
      '../workspace/state-io.js',
    );
    const raceCastPath = castJsonPath(bookDir);
    const castLock = await import('../workspace/cast-lock.js');
    const castLockEntries = () =>
      vi.mocked(castLock.withCastLock).mock.calls.filter(([dir]) => dir === bookDir).length;
    const entriesBefore = castLockEntries();
    let released!: () => void;
    const gate = new Promise<void>((resolve) => {
      released = resolve;
    });
    let interceptedSecondRead = false;
    let signalSecondRead!: () => void;
    const secondReadReached = new Promise<void>((resolve) => {
      signalSecondRead = resolve;
    });
    const spy = vi.mocked(stateIo.readJson).mockImplementation(async (path: string) => {
      if (path !== raceCastPath) return actual.readJson(path);
      /* #4028 — promote-voice's in-lock cast.json read (the read, the preview-id
         check, the moves and the teardown write all sit inside the cast lock); the
         second writer only starts once it is parked. It is the first read made once
         promote-voice has entered the cast lock: the lock-free reads before it
         (does Keep have a row to move, or holders to move) come and go. */
      if (!interceptedSecondRead && castLockEntries() > entriesBefore) {
        interceptedSecondRead = true;
        signalSecondRead();
        const value = await actual.readJson(path); // real bytes, now — happens-before the second writer's write
        await gate; // hold the RESOLUTION open until released below
        return value;
      }
      return actual.readJson(path);
    });

    let resPromote: request.Response;
    let second: unknown;
    let promotePromise: request.Test | undefined;
    let secondPromise: Promise<unknown> | undefined;
    try {
      promotePromise = request(app)
        .post(`/api/books/${bookId}/cast/maerin/promote-voice`)
        .send({ previewVoiceId: PREVIEW, sampleVoiceId: 'v_maerin', modelKey: QWEN_KEY });
      promotePromise.catch(() => {}); // supertest is lazy — force real dispatch now
      // Let promote-voice reach (and get stuck behind) its in-lock, intercepted
      // read. Order-based, not a fixed sleep:
      // the 8 s race is a hang detector only, never an assertion about speed.
      let reachTimer!: ReturnType<typeof setTimeout>;
      try {
        await Promise.race([
          secondReadReached,
          new Promise<never>((_, rej) => {
            reachTimer = setTimeout(
              () => rej(new Error('HANG: promote-voice never reached its in-lock cast.json read')),
              8_000,
            );
          }),
        ]);
      } finally {
        clearTimeout(reachTimer);
      }
      expect(interceptedSecondRead).toBe(true);

      secondPromise = startSecondWriter(bookDir);
      secondPromise.catch(() => {}); // force dispatch now (see above)
      // Generous head start: completes fully when unlocked (the bug window)
      // or queues behind promote-voice's still-held lock when locked. Not a
      // tight window either way.
      await new Promise((r) => setTimeout(r, 50));

      /* Premise: promote-voice's entry plus the second writer's own means the
         second writer reached the cast lock while promote-voice was parked
         inside it. A book-op span anywhere before the lock would hold it back
         and this stays at 1 (a read count cannot see that: the writer's
         lock-free early-out read comes first). */
      if (opts.requireSecondWriterRead) {
        expect(castLockEntries() - entriesBefore).toBeGreaterThanOrEqual(2);
      }

      released();
      [resPromote, second] = await Promise.all([promotePromise, secondPromise]);
    } finally {
      // Idempotent — a throw ANYWHERE above still releases a held `readJson`
      // rather than leaving it stuck on `await gate` forever.
      released();
      // Not `mockRestore()` — this is a `vi.fn()` wrapper (from the hoisted
      // `vi.mock` factory), not a `vi.spyOn` spy — restore its default
      // passthrough behaviour explicitly.
      spy.mockImplementation(actual.readJson);
      // Don't return while either writer is still in flight against fixtures
      // `afterAll` is about to delete.
      await Promise.allSettled([promotePromise, secondPromise]);
    }
    return { resPromote, second };
  }

  it('#3773 / #4040 — promote-voice writes no cast.json, so a cast-lock-only writer on a different character survives it', async () => {
    /* The second writer is `persistEmotionVariant` called directly: it takes
       the cast lock and NO book-op, so book-op cannot serialise it against
       promote-voice (which holds book-op across its whole handler). Until
       #4040 the promote rewrote cast.json to drop maerin's variants, and only
       `withCastLock` kept that write from replaying a stale snapshot over this
       one (#3773). #4040 marks the variants stale through the base's `rev`
       instead, so the promote writes no cast.json at all: this pins that no
       write comes back (a promote that rewrote the file from its held read
       would lose nopersona's variant without the lock). */
    const { resPromote, second } = await racePromoteVoiceAgainst(
      (bookDir) => persistEmotionVariant(bookDir, 'nopersona', 'angry', 'qwen-nopersona__angry'),
      { requireSecondWriterRead: true },
    );
    expect(resPromote.status).toBe(200);
    expect(second).toBe('applied');

    const cast = readCast();
    const maerin = cast.characters.find((c) => c.id === 'maerin')!;
    const nopersona = cast.characters.find((c) => c.id === 'nopersona')!;
    const maerinQwen = maerin.overrideTtsVoices as { qwen: { name: string; variants?: unknown } };
    /* promote-voice wrote no cast.json: maerin's (now stale) slot is as seeded. */
    expect(Object.keys(maerinQwen.qwen.variants as object)).toEqual(['angry']);
    expect(maerinQwen.qwen.name).toBe('qwen-v_maerin');
    /* the second writer's own mutation survived — the lost-update this
       test pins. */
    const nopersonaQwen = nopersona.overrideTtsVoices as
      | { qwen?: { variants?: Record<string, { name: string }> } }
      | undefined;
    expect(nopersonaQwen?.qwen?.variants?.angry).toEqual({ name: 'qwen-nopersona__angry' });
  });

  it('#1981 — promote-voice and a concurrent /assign on a different character both survive (end-to-end through book-op AND the cast lock)', async () => {
    /* Route-level coverage only: BOTH handlers hold `book-op:<bookId>`, which
       by itself serialises them — this stays green with a no-op cast lock
       (#3773), so it does NOT prove the cast lock; the test above does. It
       pins that the real stack, as wired, keeps both edits. */
    const raceVoiceUuid = 'race-assign-promote-1';
    await vl.writeEntry({
      voiceUuid: raceVoiceUuid,
      name: 'Race Assign Voice',
      provenance: 'imported',
      tags: [],
      pinned: false,
      engines: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const { resPromote, second } = await racePromoteVoiceAgainst(
      (_bookDir) =>
        request(app)
          .post(`/api/voice-library/${raceVoiceUuid}/assign`)
          .send({ bookId, characterId: 'nopersona' }) as unknown as Promise<request.Response>,
    );
    const resAssign = second as request.Response;
    expect(resPromote.status).toBe(200);
    expect(resAssign.status).toBe(200);

    const cast = readCast();
    const maerin = cast.characters.find((c) => c.id === 'maerin')!;
    const nopersona = cast.characters.find((c) => c.id === 'nopersona')!;
    const maerinQwen = maerin.overrideTtsVoices as { qwen: { name: string; variants?: unknown } };
    /* promote-voice wrote no cast.json (#4040): maerin's slot is as seeded. */
    expect(Object.keys(maerinQwen.qwen.variants as object)).toEqual(['angry']);
    expect(maerinQwen.qwen.name).toBe('qwen-v_maerin');
    /* assign's own mutation survived too. */
    const nopersonaQwen = nopersona.overrideTtsVoices as { qwen?: { libraryUuid?: string } } | undefined;
    expect(nopersonaQwen?.qwen?.libraryUuid).toBe(raceVoiceUuid);
  });
});

describe('#1981 — ensureCharacterVoiceUuid races a non-design cast writer', () => {
  /* ensureCharacterVoiceUuid's whole book-scoped body sits inside
     `withDesignLock(bookDir)`, which serialises it only against OTHER
     design-lock holders (other designs on this book). It does nothing
     against a writer that never takes the design lock at all — cast-aliases'
     add-alias, which takes only the cast lock. Before this task's fix, the
     uuid mint reads cast.json once (no cast lock), so a concurrent add-alias
     that lands between that read and the eventual write is silently
     clobbered when the mint's own writeJsonAtomic replays the stale
     snapshot. Race it directly (not via HTTP) against the real add-alias
     route on the SAME book, a DIFFERENT character, so the two writes don't
     collide on which character index changes — only on whether the whole
     file survives intact. castAliasesRouter is mounted in the file's
     top-level beforeAll, alongside the other routers this file shares. */
  it('#1981 — an add-alias write on a different character survives a concurrent voiceUuid mint on this book', async () => {
    const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK);

    const { ensureCharacterVoiceUuid: ensureFn } = await import('./qwen-voice.js');
    const stateIo = await import('../workspace/state-io.js');
    const actual = await vi.importActual<typeof import('../workspace/state-io.js')>(
      '../workspace/state-io.js',
    );
    const { castJsonPath } = await import('../workspace/paths.js');
    const raceCastPath = castJsonPath(bookDir);

    let released!: () => void;
    const gate = new Promise<void>((resolve) => {
      released = resolve;
    });
    let callsForCastPath = 0;
    let intercepted = false;
    const spy = vi.mocked(stateIo.readJson).mockImplementation(async (path: string) => {
      if (path !== raceCastPath) return actual.readJson(path);
      callsForCastPath += 1;
      /* Call #1 is the outer early-out read (lets it through — it's the
         optimisation, not the write's basis). Call #2 is the fresh,
         in-lock read the mint's own write is based on — hold it open so
         add-alias gets a real chance to run underneath. Any later call
         (add-alias's own read) passes straight through. */
      if (callsForCastPath === 2) {
        intercepted = true;
        const value = await actual.readJson(path); // real bytes, now — happens-before add-alias's write
        await gate; // hold the RESOLUTION open until released below
        return value;
      }
      return actual.readJson(path);
    });

    let uuidPromise: Promise<string | undefined> | undefined;
    let aliasPromise: request.Test | undefined;
    let aliasRes: request.Response;
    try {
      uuidPromise = ensureFn(bookDir, 'nopersona');
      uuidPromise.catch(() => {});
      const deadline = Date.now() + 2000;
      while (!intercepted && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(intercepted).toBe(true);

      aliasPromise = request(app)
        .post(`/api/books/${bookId}/cast/add-alias`)
        .send({ characterId: 'maerin', aliasName: 'The Wanderer' });
      aliasPromise.catch(() => {});
      // Generous head start: completes fully when unlocked, queues harmlessly
      // behind the held lock when locked. Not a tight window either way.
      await new Promise((r) => setTimeout(r, 50));

      released();
      [, aliasRes] = await Promise.all([uuidPromise, aliasPromise]);
    } finally {
      // Idempotent — also fires here so a throw ANYWHERE above still releases
      // a held `readJson` rather than leaving it stuck on `await gate` forever.
      released();
      // Not `mockRestore()` — this is a `vi.fn()` wrapper (from the hoisted
      // `vi.mock` factory above), not a `vi.spyOn` spy, so restore its
      // default passthrough behaviour explicitly.
      spy.mockImplementation(actual.readJson);
      // On the failure path (an assertion above threw) these are still
      // in-flight — await them so the test can't return while the mint is
      // still running against fixtures `afterAll` is about to delete.
      await Promise.allSettled([uuidPromise, aliasPromise]);
    }

    expect(aliasRes.status).toBe(200);
    const cast = readCast();
    const maerin = cast.characters.find((c) => c.id === 'maerin')!;
    /* add-alias's own mutation survived — the lost-update this test pins. */
    expect(maerin.aliases).toContain('The Wanderer');
    /* the mint's own write survived too — read back from disk, not merely
       inferred from the race not throwing (a silent no-op write would still
       pass every assertion above). */
    const nopersona = cast.characters.find((c) => c.id === 'nopersona')!;
    expect(nopersona.voiceUuid).toBeTruthy();
  });
});

describe('DELETE /api/books/:bookId/cast/:characterId/emotion-variant/:emotion (fs-34)', () => {
  const qwenDir = () => join(workspaceRoot, 'voices', 'qwen');

  /* Seed maerin with TWO designed variants (angry + sad) on cast.json + disk,
     alongside the base voice — so a delete can be shown to drop exactly one. */
  function seedVariants() {
    mkdirSync(qwenDir(), { recursive: true });
    for (const id of ['qwen-v_maerin', 'qwen-v_maerin__angry', 'qwen-v_maerin__sad']) {
      writeFileSync(join(qwenDir(), `${id}.pt`), 'EMBEDDING');
      writeFileSync(join(qwenDir(), `${id}.json`), JSON.stringify({ voiceId: id }));
    }
    const withVariants = characters.map((c) =>
      c.id === 'maerin'
        ? {
            ...c,
            overrideTtsVoices: {
              qwen: {
                name: 'qwen-v_maerin',
                variants: {
                  angry: { name: 'qwen-v_maerin__angry' },
                  sad: { name: 'qwen-v_maerin__sad' },
                },
              },
            },
          }
        : c,
    );
    writeFileSync(
      join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK, '.audiobook', 'cast.json'),
      JSON.stringify({ characters: withVariants }),
    );
  }

  it('drops the variant from cast.json, leaving base + siblings intact; deletes no file and calls no sidecar (#4026)', async () => {
    seedVariants();
    fetchMock.mockClear();
    const res = await request(app).delete(`/api/books/${bookId}/cast/maerin/emotion-variant/angry`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, removed: 'angry', castVoices: expect.any(Array) });

    const maerin = readCast().characters.find((c) => c.id === 'maerin')!;
    const qwen = maerin.overrideTtsVoices as { qwen: { name: string; variants?: Record<string, unknown> } };
    expect(qwen.qwen.variants).toEqual({ sad: { name: 'qwen-v_maerin__sad' } });
    expect(qwen.qwen.name).toBe('qwen-v_maerin'); // base untouched

    /* #4026 — the variant's files stay (another row may still name them; the
       startup sweep removes them once nothing does), and with no file deleted
       there is nothing to evict: the route makes no sidecar call at all, so it
       never holds a lock across one (the C1 / #2127 concern on this route). */
    expect(existsSync(join(qwenDir(), 'qwen-v_maerin__angry.pt'))).toBe(true);
    expect(existsSync(join(qwenDir(), 'qwen-v_maerin__angry.json'))).toBe(true);
    expect(existsSync(join(qwenDir(), 'qwen-v_maerin__sad.pt'))).toBe(true);
    expect(existsSync(join(qwenDir(), 'qwen-v_maerin.pt'))).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('clears the whole variants map (and badge) when the last variant is removed', async () => {
    mkdirSync(qwenDir(), { recursive: true });
    writeFileSync(join(qwenDir(), 'qwen-v_maerin__angry.pt'), 'E');
    const onlyAngry = characters.map((c) =>
      c.id === 'maerin'
        ? { ...c, overrideTtsVoices: { qwen: { name: 'qwen-v_maerin', variants: { angry: { name: 'qwen-v_maerin__angry' } } } } }
        : c,
    );
    writeFileSync(
      join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK, '.audiobook', 'cast.json'),
      JSON.stringify({ characters: onlyAngry }),
    );

    const res = await request(app).delete(`/api/books/${bookId}/cast/maerin/emotion-variant/angry`);
    expect(res.status).toBe(200);
    const qwen = readCast().characters.find((c) => c.id === 'maerin')!.overrideTtsVoices as {
      qwen: { name: string; variants?: unknown };
    };
    expect(qwen.qwen.variants).toBeUndefined();
    expect(qwen.qwen.name).toBe('qwen-v_maerin');
  });

  it('400s on an emotion outside the variant enum (incl. neutral)', async () => {
    seedVariants();
    expect((await request(app).delete(`/api/books/${bookId}/cast/maerin/emotion-variant/furious`)).status).toBe(400);
    expect((await request(app).delete(`/api/books/${bookId}/cast/maerin/emotion-variant/neutral`)).status).toBe(400);
  });

  it('404s for an unknown book or character', async () => {
    seedVariants();
    expect((await request(app).delete(`/api/books/nope/cast/maerin/emotion-variant/angry`)).status).toBe(404);
    expect((await request(app).delete(`/api/books/${bookId}/cast/ghost/emotion-variant/angry`)).status).toBe(404);
  });

  it('is idempotent — removing an absent variant still returns 200', async () => {
    // maerin has no variants in the default cast (beforeEach wrote it).
    const res = await request(app).delete(`/api/books/${bookId}/cast/maerin/emotion-variant/excited`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, removed: 'excited', castVoices: expect.any(Array) });
  });

  /* #3773 — cast-lock-alone proof for the DELETE route. The route-level race
     below (two DELETEs) is NOT cast-lock proof: both handlers hold
     `book-op:<bookId>` (#3711), which serialises them on its own, so it stays
     green with `withCastLock` replaced by a no-op (confirmed: no-op cast lock
     green; no-op cast lock AND book-op red; no-op book-op alone green). Here
     the real DELETE is parked at its in-lock cast.json read while the second
     writer, `persistEmotionVariant` (cast lock, NO book-op), runs directly. */
  async function raceDeleteAgainst(
    startSecondWriter: (bookDir: string) => Promise<unknown>,
  ): Promise<{ resDelete: request.Response; second: unknown }> {
    const stateIo = await import('../workspace/state-io.js');
    const actual = await vi.importActual<typeof import('../workspace/state-io.js')>(
      '../workspace/state-io.js',
    );
    const { castJsonPath } = await import('../workspace/paths.js');
    const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK);
    const raceCastPath = castJsonPath(bookDir);
    const castLock = await import('../workspace/cast-lock.js');
    const castLockEntries = () =>
      vi.mocked(castLock.withCastLock).mock.calls.filter(([dir]) => dir === bookDir).length;
    const entriesBefore = castLockEntries();
    let released!: () => void;
    const gate = new Promise<void>((resolve) => {
      released = resolve;
    });
    let intercepted = false;
    let signalRead!: () => void;
    const readReached = new Promise<void>((resolve) => {
      signalRead = resolve;
    });
    /* The DELETE handler's FIRST cast.json read is the in-lock one (it has no
       upfront lock-free read): hold its resolution open behind the gate. */
    const spy = vi.mocked(stateIo.readJson).mockImplementation(async (path: string) => {
      if (path !== raceCastPath) return actual.readJson(path);
      if (intercepted) return actual.readJson(path);
      intercepted = true;
      signalRead();
      const value = await actual.readJson(path); // real bytes, now — happens-before the second writer's write
      await gate;
      return value;
    });

    let resDelete: request.Response;
    let second: unknown;
    let deletePromise: request.Test | undefined;
    let secondPromise: Promise<unknown> | undefined;
    try {
      deletePromise = request(app).delete(`/api/books/${bookId}/cast/maerin/emotion-variant/angry`);
      deletePromise.catch(() => {}); // supertest is lazy — force real dispatch now
      let reachTimer!: ReturnType<typeof setTimeout>;
      try {
        await Promise.race([
          readReached,
          new Promise<never>((_, rej) => {
            reachTimer = setTimeout(
              () => rej(new Error('HANG: DELETE emotion-variant never reached its in-lock cast.json read')),
              8_000,
            );
          }),
        ]);
      } finally {
        clearTimeout(reachTimer);
      }
      expect(intercepted).toBe(true);

      secondPromise = startSecondWriter(bookDir);
      secondPromise.catch(() => {}); // force dispatch now (see above)
      // Generous head start: completes fully when unlocked (the bug window)
      // or queues behind the DELETE's still-held lock when locked.
      await new Promise((r) => setTimeout(r, 50));

      /* Premise: the DELETE's entry plus the second writer's own means the
         second writer reached the cast lock while the DELETE was parked inside
         it. A book-op span before the lock leaves this at 1 (a read count
         cannot see that: the writer's lock-free early-out read comes first). */
      expect(castLockEntries() - entriesBefore).toBeGreaterThanOrEqual(2);

      released();
      [resDelete, second] = await Promise.all([deletePromise, secondPromise]);
    } finally {
      released(); // idempotent — a throw above still releases the held read
      spy.mockImplementation(actual.readJson);
      await Promise.allSettled([deletePromise, secondPromise]);
    }
    return { resDelete, second };
  }

  it('#3773 — cast lock alone: a DELETE emotion-variant and a cast-lock-only writer on a different character both survive', async () => {
    seedVariants();
    const { persistEmotionVariant } = await import('./qwen-voice.js');
    const { resDelete, second } = await raceDeleteAgainst((bookDir) =>
      persistEmotionVariant(bookDir, 'nopersona', 'angry', 'qwen-nopersona__angry'),
    );
    expect(resDelete.status).toBe(200);
    expect(second).toBe('applied');

    const cast = readCast();
    const maerin = cast.characters.find((c) => c.id === 'maerin')!;
    const nopersona = cast.characters.find((c) => c.id === 'nopersona')!;
    const maerinQwen = maerin.overrideTtsVoices as { qwen: { variants?: Record<string, unknown> } };
    /* the DELETE's own mutation survived: angry removed, sad kept. */
    expect(maerinQwen.qwen.variants).toEqual({ sad: { name: 'qwen-v_maerin__sad' } });
    /* the second writer's own mutation survived too — the lost-update this
       test pins. */
    const nopersonaQwen = nopersona.overrideTtsVoices as
      | { qwen?: { variants?: Record<string, { name: string }> } }
      | undefined;
    expect(nopersonaQwen?.qwen?.variants?.angry).toEqual({ name: 'qwen-nopersona__angry' });
  });

  /* #1981 — two concurrent DELETE emotion-variant calls for DIFFERENT
     characters in the SAME book race that book's cast.json. Pre-#3711, with
     the cast lock as the only guard, both requests' readJson resolved before
     either writeJsonAtomic landed, so the later write replayed a `characters`
     snapshot taken before the earlier write happened and silently dropped it.
     Since #3711 book-op serialises the two DELETEs on its own — the
     cast-lock-alone test above is the cast-lock proof. `nopersona` gets its own qwen override
     here (it has none by default) purely so it has a second, independent
     variant to delete; the route touches no variant file (#4026), so this
     doesn't need matching .pt/.json fixtures on disk. */
  it('#1981 — keeps both deletions when two emotion-variant deletes for one book overlap (end-to-end through book-op AND the cast lock)', async () => {
    /* Route-level coverage only: BOTH handlers hold `book-op:<bookId>`, which
       by itself serialises them — this stays green with a no-op cast lock
       (#3773), so it does NOT prove the cast lock; the test above does. It
       pins that the real stack, as wired, keeps both deletions. */
    seedVariants();
    const withSecond = readCast().characters.map((c) =>
      c.id === 'nopersona'
        ? {
            ...c,
            overrideTtsVoices: {
              qwen: {
                name: 'qwen-nopersona',
                variants: { sad: { name: 'qwen-nopersona__sad' } },
              },
            },
          }
        : c,
    );
    writeFileSync(
      join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK, '.audiobook', 'cast.json'),
      JSON.stringify({ characters: withSecond }),
    );

    const [resMaerin, resNopersona] = await Promise.all([
      request(app).delete(`/api/books/${bookId}/cast/maerin/emotion-variant/angry`),
      request(app).delete(`/api/books/${bookId}/cast/nopersona/emotion-variant/sad`),
    ]);
    expect(resMaerin.status).toBe(200);
    expect(resNopersona.status).toBe(200);

    const cast = readCast();
    const maerin = cast.characters.find((c) => c.id === 'maerin')!;
    const nopersona = cast.characters.find((c) => c.id === 'nopersona')!;
    const maerinQwen = maerin.overrideTtsVoices as { qwen: { variants?: Record<string, unknown> } };
    const nopersonaQwen = nopersona.overrideTtsVoices as {
      qwen: { variants?: Record<string, unknown> };
    };
    /* maerin: angry removed, sad survives. */
    expect(maerinQwen.qwen.variants).toEqual({ sad: { name: 'qwen-v_maerin__sad' } });
    /* nopersona: its only variant (sad) removed → whole map cleaned up. */
    expect(nopersonaQwen.qwen.variants).toBeUndefined();
  });
});

describe('persistEmotionVariant', () => {
  /* These tests import persistEmotionVariant and exercise it directly against a
     temp bookDir — isolated from the supertest Express fixture above so they do
     not depend on WORKSPACE_DIR or the sidecar mock. */
  let bookDir: string;
  /* A second temp dir whose character has NO pre-existing qwen override slot —
     exercises the bootstrap-from-derived-base-id default branch. */
  let bookDirFresh: string;
  let persistEmotionVariantFn: typeof import('./qwen-voice.js').persistEmotionVariant;
  let deriveQwenVoiceIdFn: typeof import('./qwen-voice.js').deriveQwenVoiceId;

  beforeAll(async () => {
    ({ persistEmotionVariant: persistEmotionVariantFn, deriveQwenVoiceId: deriveQwenVoiceIdFn } =
      await import('./qwen-voice.js'));
  });

  beforeEach(async () => {
    const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises');
    bookDir = await mkdtemp(join(tmpdir(), 'cast-'));
    await mkdir(join(bookDir, '.audiobook'), { recursive: true });
    await writeFile(
      join(bookDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          { id: 'wren', voiceId: 'wren', overrideTtsVoices: { qwen: { name: 'qwen-wren' } } },
        ],
      }),
    );

    bookDirFresh = await mkdtemp(join(tmpdir(), 'cast-fresh-'));
    await mkdir(join(bookDirFresh, '.audiobook'), { recursive: true });
    await writeFile(
      join(bookDirFresh, '.audiobook', 'cast.json'),
      JSON.stringify({
        /* No overrideTtsVoices at all — exercises the slot-bootstrap path. */
        characters: [{ id: 'fresh', voiceId: 'fresh_voice' }],
      }),
    );
  });

  afterEach(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(bookDirFresh, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('book-scoped: no clone — returns applied and records the variant', async () => {
    const outcome = await persistEmotionVariantFn(bookDir, 'wren', 'angry', 'qwen-wren__angry');
    expect(outcome).toBe('applied');
  });

  it('book-scoped: clone present at call time — returns skippedClone and does not mutate the field', async () => {
    const { readFile, writeFile } = await import('node:fs/promises');
    await writeFile(
      join(bookDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          {
            id: 'wren',
            voiceId: 'wren',
            overrideTtsVoices: { coqui: { name: 'clone-x', provenance: 'cloned' } },
          },
        ],
      }),
    );
    const outcome = await persistEmotionVariantFn(bookDir, 'wren', 'angry', 'qwen-wren__angry');
    expect(outcome).toBe('skippedClone');
    const cast = JSON.parse(await readFile(join(bookDir, '.audiobook', 'cast.json'), 'utf8'));
    expect(cast.characters[0].overrideTtsVoices.qwen).toBeUndefined();
  });

  it('is a no-op returning notFound for an unknown character', async () => {
    const outcome = await persistEmotionVariantFn(bookDir, 'ghost', 'angry', 'x');
    expect(outcome).toBe('notFound');
  });

  it('records the variant slot without clobbering the base name', async () => {
    const { readFile } = await import('node:fs/promises');
    await persistEmotionVariantFn(bookDir, 'wren', 'angry', 'qwen-wren__angry');
    const cast = JSON.parse(await readFile(join(bookDir, '.audiobook', 'cast.json'), 'utf8'));
    expect(cast.characters[0].overrideTtsVoices.qwen.name).toBe('qwen-wren');
    expect(cast.characters[0].overrideTtsVoices.qwen.variants.angry).toEqual({
      name: 'qwen-wren__angry',
    });
  });

  it('preserves a sibling variant when adding another', async () => {
    const { readFile } = await import('node:fs/promises');
    await persistEmotionVariantFn(bookDir, 'wren', 'angry', 'qwen-wren__angry');
    await persistEmotionVariantFn(bookDir, 'wren', 'sad', 'qwen-wren__sad');
    const cast = JSON.parse(await readFile(join(bookDir, '.audiobook', 'cast.json'), 'utf8'));
    expect(Object.keys(cast.characters[0].overrideTtsVoices.qwen.variants).sort()).toEqual([
      'angry',
      'sad',
    ]);
  });

  it('is a no-op for an unknown character', async () => {
    const { readFile } = await import('node:fs/promises');
    await persistEmotionVariantFn(bookDir, 'ghost', 'angry', 'x');
    const cast = JSON.parse(await readFile(join(bookDir, '.audiobook', 'cast.json'), 'utf8'));
    expect(cast.characters[0].overrideTtsVoices.qwen.variants).toBeUndefined();
  });

  it('bootstraps the qwen slot with the derived base name when absent', async () => {
    const { readFile } = await import('node:fs/promises');
    /* The character has no overrideTtsVoices at all — the helper must derive the
       base voiceId and bootstrap `{ name: <derived> }` before recording the variant. */
    const expectedBaseName = deriveQwenVoiceIdFn({ id: 'fresh', voiceId: 'fresh_voice' } as any, 'fresh');
    const variantVoiceId = `${expectedBaseName}__angry`;
    await persistEmotionVariantFn(bookDirFresh, 'fresh', 'angry', variantVoiceId);
    const cast = JSON.parse(await readFile(join(bookDirFresh, '.audiobook', 'cast.json'), 'utf8'));
    expect(cast.characters[0].overrideTtsVoices.qwen.name).toBe(expectedBaseName);
    expect(cast.characters[0].overrideTtsVoices.qwen.variants.angry).toEqual({ name: variantVoiceId });
  });

  it('#1981 — two concurrent variant writes for the same character both survive (no design lock covers this path)', async () => {
    /* Unlike ensureCharacterVoiceUuid, persistEmotionVariant carries NO design
       lock at all — so the ordinary self-vs-self shape is a valid race here:
       two concurrent book-scoped calls for the SAME character (different
       emotions) is a classic read-modify-write collision if neither takes the
       cast lock. Script the interleaving: hold the FIRST call's read open
       until the second call's write has landed, then release — pre-fix, the
       first call's writeJsonAtomic replays a stale snapshot (no 'sad' slot);
       post-fix its cast-lock body re-reads fresh and merges both. */
    const stateIo = await import('../workspace/state-io.js');
    const actual = await vi.importActual<typeof import('../workspace/state-io.js')>(
      '../workspace/state-io.js',
    );
    const { castJsonPath } = await import('../workspace/paths.js');
    const raceCastPath = castJsonPath(bookDir);

    let released!: () => void;
    const gate = new Promise<void>((resolve) => {
      released = resolve;
    });
    let callsForCastPath = 0;
    let intercepted = false;
    const spy = vi.mocked(stateIo.readJson).mockImplementation(async (path: string) => {
      if (path !== raceCastPath) return actual.readJson(path);
      callsForCastPath += 1;
      /* Call #1 is 'angry''s outer early-out read (lets it through — it's
         the optimisation, not the write's basis). Call #2 is 'angry''s
         fresh, in-lock read the write is based on — hold it open so 'sad'
         gets a real chance to run underneath. Any later call ('sad''s own
         read) passes straight through. */
      if (callsForCastPath === 2) {
        intercepted = true;
        const value = await actual.readJson(path); // real bytes, now — happens-before 'sad''s write
        await gate; // hold the RESOLUTION open until released below
        return value;
      }
      return actual.readJson(path);
    });

    let angryPromise: ReturnType<typeof persistEmotionVariantFn> | undefined;
    let sadPromise: ReturnType<typeof persistEmotionVariantFn> | undefined;
    try {
      angryPromise = persistEmotionVariantFn(bookDir, 'wren', 'angry', 'qwen-wren__angry');
      angryPromise.catch(() => {});
      const deadline = Date.now() + 2000;
      while (!intercepted && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(intercepted).toBe(true);

      sadPromise = persistEmotionVariantFn(bookDir, 'wren', 'sad', 'qwen-wren__sad');
      sadPromise.catch(() => {});
      // Generous head start: completes fully when unlocked, queues harmlessly
      // behind the held lock when locked. Not a tight window either way.
      await new Promise((r) => setTimeout(r, 50));

      released();
      await Promise.all([angryPromise, sadPromise]);
    } finally {
      // Idempotent — also fires here so a throw ANYWHERE above still releases
      // a held `readJson` rather than leaving it stuck on `await gate` forever.
      released();
      // Not `mockRestore()` — this is a `vi.fn()` wrapper (from the hoisted
      // `vi.mock` factory above), not a `vi.spyOn` spy, so restore its
      // default passthrough behaviour explicitly.
      spy.mockImplementation(actual.readJson);
      // On the failure path (an assertion above threw) these are still
      // in-flight — await them so the test can't return while a write is
      // still running against the fixture `afterEach` is about to delete.
      await Promise.allSettled([angryPromise, sadPromise]);
    }

    const { readFile } = await import('node:fs/promises');
    const cast = JSON.parse(await readFile(join(bookDir, '.audiobook', 'cast.json'), 'utf8'));
    const variants = cast.characters[0].overrideTtsVoices.qwen.variants;
    /* Both writers' own mutations survived — the lost-update this test pins. */
    expect(variants.angry).toEqual({ name: 'qwen-wren__angry' });
    expect(variants.sad).toEqual({ name: 'qwen-wren__sad' });
  });

  describe('series-scoped:', () => {
    /* Unlike the book-scoped tests above (isolated temp dirs), the series
       branch's fresh check + walk scan the shared workspace by author/series,
       so these books must live under the module's own workspaceRoot/books
       tree — same wiring #2088's series test and the srv-43 collision test
       above use, adapted from writeBookOnDisk/writeStandaloneBook for a
       SECOND linked (non-standalone) book in AUTHOR/SERIES. */
    const seriesFilter = { author: AUTHOR, series: SERIES };
    const createdDirs: string[] = [];

    function makeSeriesBook(title: string, chars: object[]): string {
      const dir = join(workspaceRoot, 'books', AUTHOR, SERIES, title);
      mkdirSync(join(dir, '.audiobook'), { recursive: true });
      writeFileSync(
        join(dir, '.audiobook', 'state.json'),
        JSON.stringify({
          bookId: `series-${title}`,
          manuscriptId: `m-series-${title}`,
          title,
          author: AUTHOR,
          series: SERIES,
          seriesPosition: 2,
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
      writeFileSync(join(dir, '.audiobook', 'cast.json'), JSON.stringify({ characters: chars }));
      createdDirs.push(dir);
      return dir;
    }

    afterEach(() => {
      while (createdDirs.length) {
        const dir = createdDirs.pop()!;
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    });

    it('two linked books, no clones anywhere — both get the variant, returns applied', async () => {
      const wrenChar = { id: 'wren', voiceId: 'wren', overrideTtsVoices: { qwen: { name: 'qwen-wren' } } };
      const book1 = makeSeriesBook('Series Book One', [wrenChar]);
      const book2 = makeSeriesBook('Series Book Two', [wrenChar]);

      const outcome = await persistEmotionVariantFn(
        book1,
        'wren',
        'angry',
        'qwen-wren__angry',
        seriesFilter,
      );
      expect(outcome).toBe('applied');

      const cast1 = JSON.parse(readFileSync(join(book1, '.audiobook', 'cast.json'), 'utf8'));
      const cast2 = JSON.parse(readFileSync(join(book2, '.audiobook', 'cast.json'), 'utf8'));
      expect(cast1.characters[0].overrideTtsVoices.qwen.variants.angry).toEqual({
        name: 'qwen-wren__angry',
      });
      expect(cast2.characters[0].overrideTtsVoices.qwen.variants.angry).toEqual({
        name: 'qwen-wren__angry',
      });
    });

    it('clone on a DIFFERENT linked book — skippedClone, and NO book (including uncloned ones) gets the variant', async () => {
      const wrenChar = { id: 'wren', voiceId: 'wren', overrideTtsVoices: { qwen: { name: 'qwen-wren' } } };
      const clonedWrenChar = {
        id: 'wren',
        voiceId: 'wren',
        overrideTtsVoices: { coqui: { name: 'clone-x', provenance: 'cloned' } },
      };
      const book1 = makeSeriesBook('Series Clone One', [wrenChar]);
      const book2 = makeSeriesBook('Series Clone Two', [clonedWrenChar]);

      const outcome = await persistEmotionVariantFn(
        book1,
        'wren',
        'angry',
        'qwen-wren__angry',
        seriesFilter,
      );
      expect(outcome).toBe('skippedClone');

      const cast1 = JSON.parse(readFileSync(join(book1, '.audiobook', 'cast.json'), 'utf8'));
      const cast2 = JSON.parse(readFileSync(join(book2, '.audiobook', 'cast.json'), 'utf8'));
      /* book1 pre-seeds a qwen base slot (mirrors the book-scoped fixture above) —
         the veto must refuse the whole propagation, so no book gains the NEW
         variant, but book1's pre-existing base slot is untouched either way. */
      expect(cast1.characters[0].overrideTtsVoices.qwen.variants).toBeUndefined();
      expect(cast2.characters[0].overrideTtsVoices.qwen).toBeUndefined();
    });

    it('no confirmed-cast book matches at all — returns notFound, distinct from applied', async () => {
      const wrenChar = { id: 'wren', voiceId: 'wren', overrideTtsVoices: { qwen: { name: 'qwen-wren' } } };
      const book1 = makeSeriesBook('Series NotFound Book', [wrenChar]);

      const outcome = await persistEmotionVariantFn(book1, 'wren', 'angry', 'qwen-wren__angry', {
        author: 'nonexistent-author',
        series: 'nonexistent-series',
      });
      expect(outcome).toBe('notFound');
    });

    it('residual-window skip on one linked book still returns applied (other books updated) and logs a warning', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const wrenChar = { id: 'wren', voiceId: 'wren', overrideTtsVoices: { qwen: { name: 'qwen-wren' } } };
      const book1 = makeSeriesBook('Series Residual One', [wrenChar]);
      const book2 = makeSeriesBook('Series Residual Two', [wrenChar]);

      const stateIo = await import('../workspace/state-io.js');
      const actual = await vi.importActual<typeof import('../workspace/state-io.js')>(
        '../workspace/state-io.js',
      );
      const { castJsonPath } = await import('../workspace/paths.js');
      const residualCastPath = castJsonPath(book2);

      let callsForResidualPath = 0;
      const spy = vi.mocked(stateIo.readJson).mockImplementation(async (path: string) => {
        if (path !== residualCastPath) return actual.readJson(path);
        callsForResidualPath += 1;
        /* Calls #1 and #2 are the pre-walk scan of this book (its #4948 origin
           snapshot, then hasClonedSlotAmongMatches) and #3 is the walk's origin
           snapshot — let them through clean, so the series-wide check passes.
           Call #4 is forEachMatchingCastCharacter's own read once its walk
           reaches this book — return data with a clone injected, simulating one
           appearing in the window between the scan and the walk. */
        if (callsForResidualPath === 4) {
          return {
            characters: [
              {
                id: 'wren',
                voiceId: 'wren',
                overrideTtsVoices: { coqui: { name: 'clone-x', provenance: 'cloned' } },
              },
            ],
          };
        }
        return actual.readJson(path);
      });

      try {
        const outcome = await persistEmotionVariantFn(
          book1,
          'wren',
          'angry',
          'qwen-wren__angry',
          seriesFilter,
        );
        expect(outcome).toBe('applied'); // the OTHER matched book still got it
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('residual-window skip'));

        const cast1 = JSON.parse(readFileSync(join(book1, '.audiobook', 'cast.json'), 'utf8'));
        const cast2 = JSON.parse(readFileSync(join(book2, '.audiobook', 'cast.json'), 'utf8'));
        expect(cast1.characters[0].overrideTtsVoices.qwen.variants.angry).toEqual({
          name: 'qwen-wren__angry',
        });
        /* #6609: a book none of whose rows changed is not rewritten, so the file keeps what it had. */
        expect(cast2).toEqual({ characters: [wrenChar] });
      } finally {
        spy.mockImplementation(actual.readJson);
        warnSpy.mockRestore();
      }
    });

    it('residual-window skip on EVERY linked book returns skippedClone, not notFound', async () => {
      /* Same shape as the partial case above, but the injected clone hits
         BOTH matched books' second (walk-time) cast read — nothing is ever
         written, and the caller (qwen-voice.ts's design route) must see
         'skippedClone' (→ 409) rather than 'notFound' (→ 200 fallthrough,
         the pre-existing "genuinely no match" disposition). Before the fix,
         `updated > 0 ? 'applied' : 'notFound'` couldn't tell "nothing
         matched" apart from "everything matched but was declined". */
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const wrenChar = { id: 'wren', voiceId: 'wren', overrideTtsVoices: { qwen: { name: 'qwen-wren' } } };
      const book1 = makeSeriesBook('Series Residual All One', [wrenChar]);
      const book2 = makeSeriesBook('Series Residual All Two', [wrenChar]);

      const stateIo = await import('../workspace/state-io.js');
      const actual = await vi.importActual<typeof import('../workspace/state-io.js')>(
        '../workspace/state-io.js',
      );
      const { castJsonPath } = await import('../workspace/paths.js');
      const clonedRead = () => ({
        characters: [
          {
            id: 'wren',
            voiceId: 'wren',
            overrideTtsVoices: { coqui: { name: 'clone-x', provenance: 'cloned' } },
          },
        ],
      });
      /* persistEmotionVariant reads its OWN `bookDir` (book1) once, up front.
         The upfront scan and the walk each read the #4948 origin row (book1) and
         a snapshot of every book before reading the casts themselves — so book1's
         cast.json is read SEVEN times and book2's FOUR. The walk is always the
         LAST read of each, so triggering on each path's own final expected count
         (not a shared constant) is what actually targets the walk. */
      const castReads: Record<string, number> = {
        [castJsonPath(book1)]: 0,
        [castJsonPath(book2)]: 0,
      };
      const walkReadIndex: Record<string, number> = {
        [castJsonPath(book1)]: 7,
        [castJsonPath(book2)]: 4,
      };
      const spy = vi.mocked(stateIo.readJson).mockImplementation(async (path: string) => {
        if (!(path in castReads)) return actual.readJson(path);
        castReads[path] += 1;
        if (castReads[path] === walkReadIndex[path]) return clonedRead();
        return actual.readJson(path);
      });

      try {
        const outcome = await persistEmotionVariantFn(
          book1,
          'wren',
          'angry',
          'qwen-wren__angry',
          seriesFilter,
        );
        expect(castReads[castJsonPath(book1)]).toBe(7);
        expect(castReads[castJsonPath(book2)]).toBe(4);
        expect(outcome).toBe('skippedClone');
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('residual-window skip'));

        const cast1 = JSON.parse(readFileSync(join(book1, '.audiobook', 'cast.json'), 'utf8'));
        const cast2 = JSON.parse(readFileSync(join(book2, '.audiobook', 'cast.json'), 'utf8'));
        expect(cast1.characters[0].overrideTtsVoices?.qwen?.variants).toBeUndefined();
        expect(cast2.characters[0].overrideTtsVoices?.qwen?.variants).toBeUndefined();
      } finally {
        spy.mockImplementation(actual.readJson);
        warnSpy.mockRestore();
      }
    });
  });
});

describe('evaluateDesignLiveness', () => {
  /* Import dynamically to avoid loading qwen-voice.ts (and its workspace/paths
     transitive dep) at test-module parse time — paths.ts captures WORKSPACE_DIR
     once at load, so a static top-level import here would race beforeAll's env setup. */
  let evaluateDesignLiveness: typeof import('./qwen-voice.js').evaluateDesignLiveness;
  beforeAll(async () => {
    ({ evaluateDesignLiveness } = await import('./qwen-voice.js'));
  });

  const T0 = 1_000_000;
  it('continues while the sidecar is reachable and under the ceiling', () => {
    expect(
      evaluateDesignLiveness({ startedAt: T0, now: T0 + 200_000, health: 'reachable', absoluteMaxMs: 600_000 }),
    ).toEqual({ action: 'continue' });
  });
  it('aborts as unreachable when the sidecar /health is down', () => {
    expect(
      evaluateDesignLiveness({ startedAt: T0, now: T0 + 200_000, health: 'unreachable', absoluteMaxMs: 600_000 }),
    ).toEqual({ action: 'abort', reason: 'unreachable' });
  });
  it('aborts on the absolute ceiling even if the sidecar still pings', () => {
    expect(
      evaluateDesignLiveness({ startedAt: T0, now: T0 + 600_001, health: 'reachable', absoluteMaxMs: 600_000 }),
    ).toEqual({ action: 'abort', reason: 'absolute' });
  });
  it('prefers unreachable over absolute when both conditions are true', () => {
    /* A sidecar that disappears exactly at the ceiling should report the more
       informative 'unreachable' reason, not the generic 'absolute' ceiling. */
    expect(
      evaluateDesignLiveness({ startedAt: T0, now: T0 + 600_001, health: 'unreachable', absoluteMaxMs: 600_000 }),
    ).toEqual({ action: 'abort', reason: 'unreachable' });
  });
});

describe('qwenVoicePtPath containment', () => {
  it('rejects a poisoned voice name', async () => {
    const { qwenVoicePtPath } = await import('./qwen-voice.js');
    expect(() => qwenVoicePtPath('../../evil')).toThrow();
  });
});

describe('SidecarDesignError', () => {
  /* Call designQwenVoiceForCharacter directly so we can assert on the thrown
     error object — the HTTP route maps it to a 502, losing the shape. */
  let designQwenVoiceForCharacter: typeof import('./qwen-voice.js').designQwenVoiceForCharacter;
  let sdeBookDir: string;
  /* #4028 — the core lands the render under the book's book-op, so the book is a
     real one in the workspace (its own series, so no other suite book links to it). */
  let sdeBookId: string;

  beforeAll(async () => {
    ({ designQwenVoiceForCharacter } = await import('./qwen-voice.js'));
    sdeBookId = (await import('../workspace/paths.js')).makeBookId(AUTHOR, 'SDE Series', 'SDE Book');
  });

  beforeEach(async () => {
    const { mkdir, writeFile } = await import('node:fs/promises');
    sdeBookDir = join(workspaceRoot, 'books', AUTHOR, 'SDE Series', 'SDE Book');
    await mkdir(join(sdeBookDir, '.audiobook'), { recursive: true });
    await writeFile(
      join(sdeBookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: sdeBookId,
        manuscriptId: `m_${sdeBookId}`,
        title: 'SDE Book',
        author: AUTHOR,
        series: 'SDE Series',
        seriesPosition: 1,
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
    await writeFile(join(sdeBookDir, 'manuscript.txt'), 'placeholder');
    await writeFile(
      join(sdeBookDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          {
            id: 'char1',
            name: 'Char One',
            voiceId: 'v_char1',
            voiceUuid: 'uuid-char1',
            voiceStyle: 'a warm narrator',
            evidence: [{ quote: '"Hello there."' }],
          },
        ],
      }),
    );
  });

  afterEach(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(sdeBookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function makeVariantParams(opts: { persona?: string } = {}): import('./qwen-voice.js').DesignQwenVoiceParams {
    return {
      bookId: sdeBookId,
      bookDir: sdeBookDir,
      character: {
        id: 'char1',
        name: 'Char One',
        voiceId: 'v_char1',
        voiceUuid: 'uuid-char1',
        voiceStyle: 'a warm narrator',
        evidence: [{ quote: '"Hello there."' }],
        role: 'supporting',
      },
      characterId: 'char1',
      persona: opts.persona !== undefined ? opts.persona : 'a warm narrator',
      sampleVoiceId: 'v_char1',
      modelKey: QWEN_KEY,
      language: 'English',
      emotion: 'angry',
    };
  }

  it('throws SidecarDesignError carrying status/code/reason on a 503 (non-fallback code)', async () => {
    /* A 503 with a code that is NOT 'base17-unavailable' propagates as-is —
       no fallback is attempted. This tests the SidecarDesignError shape. */
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ code: 'sidecar-overloaded', reason: 'busy', detail: 'x' }), { status: 503 }),
    );
    await expect(
      designQwenVoiceForCharacter(makeVariantParams()),
    ).rejects.toMatchObject({ name: 'SidecarDesignError', status: 503, code: 'sidecar-overloaded' });
  });

  it('falls back to design-voice on 503 not-installed (no retry)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 'base17-unavailable', reason: 'not-installed', detail: 'x' }), { status: 503 }))
      .mockResolvedValueOnce(new Response(Buffer.from([0, 0]), { status: 200, headers: { 'X-Sample-Rate': '24000' } }));
    const r = await designQwenVoiceForCharacter(makeVariantParams({ persona: 'a warm narrator' }));
    expect(r.fellBackToDesignVoice).toBe(true);
    expect(r.fallbackReason).toBe('not-installed');
    // exactly two fetches: mint (503) + design-voice (200) — NO retry
    const calls = fetchSpy.mock.calls.map((c) => String(c[0]));
    expect(calls.filter((u) => u.includes('/qwen/mint-variant'))).toHaveLength(1);
    const dvCall = fetchSpy.mock.calls.find((c) => String(c[0]).includes('/qwen/design-voice'))!;
    const sentBody = JSON.parse(String((dvCall[1] as RequestInit).body));
    // EMOTION_INSTRUCT is module-private; assert structurally instead of pasting
    // the (long, real) angry clause. The composed instruct is `${persona} ${clause}`.
    expect(sentBody.instruct.startsWith('a warm narrator ')).toBe(true);
    expect(sentBody.instruct.length).toBeGreaterThan('a warm narrator '.length);
    expect(sentBody.voiceId).toMatch(/^qwen-staging-/); // #4028: rendered privately
    expect(r.voiceId).toBe('qwen-uuid-char1__angry'); // and landed on the variant key
    expect(sentBody.mintMethod).toBe('design-voice-fallback');
  });

  it('falls back on 503 corrupt', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 'base17-unavailable', reason: 'corrupt', detail: 'x' }), { status: 503 }))
      .mockResolvedValueOnce(new Response(Buffer.from([0, 0]), { status: 200, headers: { 'X-Sample-Rate': '24000' } }));
    const r = await designQwenVoiceForCharacter(makeVariantParams({ persona: 'a warm narrator' }));
    expect(r.fallbackReason).toBe('corrupt');
  });

  it('does NOT fall back on a generic 500 (OOM)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'Internal error.' }), { status: 500 }));
    await expect(designQwenVoiceForCharacter(makeVariantParams({ persona: 'p' }))).rejects.toThrow();
    expect(fetchSpy.mock.calls.some((c) => String(c[0]).includes('/qwen/design-voice'))).toBe(false);
  });

  it('declines the fallback when no persona is recoverable', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 'base17-unavailable', reason: 'not-installed', detail: 'x' }), { status: 503 }));
    // readJson stubbed to return no instruct (see setup)
    await expect(designQwenVoiceForCharacter(makeVariantParams({ persona: '' }))).rejects.toThrow(/no persona on disk/i);
  });

  it('empty persona but base .json HAS instruct → fallback uses it', async () => {
    // Write a sidecar JSON for the base voice with an instruct field
    const { mkdirSync: mkdirSyncSync, writeFileSync: wfs } = await import('node:fs');
    const { join: joinPath } = await import('node:path');
    const qwenDir = joinPath(workspaceRoot, 'voices', 'qwen');
    mkdirSyncSync(qwenDir, { recursive: true });
    // baseVoiceName = qwenStorageKey(character, characterId) = qwen-uuid-char1 (voiceUuid wins)
    // character has voiceUuid: 'uuid-char1', voiceId: 'v_char1' → qwen-uuid-char1
    wfs(joinPath(qwenDir, 'qwen-uuid-char1.json'), JSON.stringify({ voiceId: 'qwen-uuid-char1', instruct: 'a warm narrator from disk' }));

    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 'base17-unavailable', reason: 'not-installed', detail: 'x' }), { status: 503 }))
      .mockResolvedValueOnce(new Response(Buffer.from([0, 0]), { status: 200, headers: { 'X-Sample-Rate': '24000' } }));
    const r = await designQwenVoiceForCharacter(makeVariantParams({ persona: '' }));
    expect(r.fellBackToDesignVoice).toBe(true);
    const dvCall = fetchSpy.mock.calls.find((c) => String(c[0]).includes('/qwen/design-voice'))!;
    const sentBody = JSON.parse(String((dvCall[1] as RequestInit).body));
    expect(sentBody.instruct.startsWith('a warm narrator from disk ')).toBe(true);
  });

  describe('capacity-aware retry wiring (#1720 Task 7)', () => {
    /* withCapacityRetry is mocked wholesale rather than exercised for real
       (its retry/evict/exhaustion policy is already covered by
       server/src/gpu/capacity-retry.test.ts). The file-level beforeEach
       resets it back to a plain single-call passthrough; these tests
       override that locally to pin postDesignAndCache's wiring. */
    function makeBaseParams(opts: { persona?: string } = {}): import('./qwen-voice.js').DesignQwenVoiceParams {
      return {
        bookId: sdeBookId,
        bookDir: sdeBookDir,
        character: {
          id: 'char1',
          name: 'Char One',
          voiceId: 'v_char1',
          voiceUuid: 'uuid-char1',
          voiceStyle: 'a warm narrator',
          evidence: [{ quote: '"Hello there."' }],
          role: 'supporting',
        },
        characterId: 'char1',
        persona: opts.persona !== undefined ? opts.persona : 'a warm narrator',
        sampleVoiceId: 'v_char1',
        modelKey: QWEN_KEY,
        language: 'English',
      };
    }

    it('wraps the design POST in withCapacityRetry(engine: "qwen")', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(Buffer.from([0, 0]), { status: 200, headers: { 'X-Sample-Rate': '24000' } }),
      );
      mockWithCapacityRetry.mockImplementation(async (doPost, opts) => {
        expect(opts.engine).toBe('qwen');
        return doPost(opts.signal);
      });

      const r = await designQwenVoiceForCharacter(makeBaseParams());

      expect(r.voiceId).toBeTruthy();
      expect(mockWithCapacityRetry).toHaveBeenCalledTimes(1);
    });

    it('a doPost that returns a noCapacity 503 once then ok succeeds after the (simulated) evict/retry', async () => {
      let calls = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (u) => {
        if (String(u).includes('evict')) return new Response(null, { status: 200 }); // #4028: post-landing evicts
        calls += 1;
        return calls === 1
          ? new Response(JSON.stringify({ noCapacity: true, neededMb: 4_000, deviceKey: 'cuda:0' }), {
              status: 503,
            })
          : new Response(Buffer.from([0, 0]), { status: 200, headers: { 'X-Sample-Rate': '24000' } });
      });
      // Stand-in mirroring withCapacityRetry's real evict-then-retry contract:
      // retry the SAME doPost once more on a non-ok first response.
      mockWithCapacityRetry.mockImplementation(async (doPost, opts) => {
        const first = await doPost(opts.signal);
        if (first.ok) return first;
        return doPost(opts.signal);
      });

      const r = await designQwenVoiceForCharacter(makeBaseParams());

      expect(calls).toBe(2);
      expect(r.voiceId).toBeTruthy();
    });

    it('a non-noCapacity 503 returned by withCapacityRetry still becomes a SidecarDesignError with the base17-unavailable code (fallback path untouched)', async () => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ code: 'base17-unavailable', reason: 'not-installed', detail: 'x' }), {
            status: 503,
          }),
        )
        .mockResolvedValueOnce(new Response(Buffer.from([0, 0]), { status: 200, headers: { 'X-Sample-Rate': '24000' } }));
      mockWithCapacityRetry.mockImplementation(async (doPost, opts) => doPost(opts.signal));

      const r = await designQwenVoiceForCharacter(makeVariantParams({ persona: 'a warm narrator' }));

      // Same assertion as the existing "falls back to design-voice on 503
      // not-installed" test above — proves withCapacityRetry's passthrough of
      // a non-noCapacity 503 doesn't disturb the mint→fallback flow.
      expect(r.fellBackToDesignVoice).toBe(true);
      expect(r.fallbackReason).toBe('not-installed');
      expect(fetchSpy.mock.calls.filter((c) => String(c[0]).includes('/qwen/mint-variant'))).toHaveLength(1);
    });

    it('maps a thrown NoCapacityError to a SidecarDesignError, carrying its own message through (#1839 finding 4)', async () => {
      // #1839 finding 4 — this used to be replaced with a generic
      // "GPU has no capacity for voice design" string, discarding the real
      // NoCapacityError message (and any named blocker) entirely.
      mockWithCapacityRetry.mockImplementation(async () => {
        throw new NoCapacityError('qwen', 5_000, 'cuda:0');
      });

      await expect(designQwenVoiceForCharacter(makeBaseParams())).rejects.toMatchObject({
        name: 'SidecarDesignError',
        status: 503,
        message: expect.stringMatching(/not enough gpu memory/i),
      });
    });

    it('threads a named VRAM blocker (e.g. Coqui) from NoCapacityError through to the SidecarDesignError message', async () => {
      mockWithCapacityRetry.mockImplementation(async () => {
        throw new NoCapacityError('qwen', 5_000, 'cuda:0', [
          { model: 'Coqui XTTS', remedy: 'Use its Stop button, at the top of the window.' },
        ]);
      });

      await expect(designQwenVoiceForCharacter(makeBaseParams())).rejects.toMatchObject({
        name: 'SidecarDesignError',
        status: 503,
        message: expect.stringContaining('Coqui XTTS is loaded'),
      });
    });
  });
});

describe('srv-43 — qwenStorageKey routing through design-voice', () => {
  /* These tests verify that the storage key used by designQwenVoiceForCharacter
     follows qwenStorageKey: uuid-backed voices go to qwen-<uuid>.pt; legacy
     (no uuid) voices go to qwen-<voiceId>.pt (behaviour-preserving). */

  it('character with pre-seeded voiceUuid designs at qwen-<uuid>.pt (idempotent — no re-mint)', async () => {
    /* Maerin has voiceUuid:'v_maerin' pre-seeded. The route calls ensureCharacterVoiceUuid
       which returns the existing uuid untouched (idempotent). The sidecar receives
       qwen-v_maerin (qwenStorageKey uses the uuid). */
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send(designBody);

    expect(res.status).toBe(200);
    /* Storage key is derived from voiceUuid:'v_maerin' → qwen-v_maerin. */
    expect(res.body.voiceId).toBe('qwen-v_maerin');
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.voiceId).toMatch(/^qwen-staging-/); // #4028: rendered privately, landed on the key above
    /* voiceUuid is unchanged on the character. */
    const cast = readCast();
    const maerin = cast.characters.find((c) => c.id === 'maerin');
    expect(maerin?.voiceUuid).toBe('v_maerin');
  });

  it('character with voiceUuid designs at qwen-<uuid>.pt', async () => {
    /* Temporarily write a character with voiceUuid set. */
    const uuid = 'V1StGXR8Z5';
    const charsWithUuid = characters.map((c) =>
      c.id === 'maerin' ? { ...c, voiceUuid: uuid } : c,
    );
    writeBookOnDisk(charsWithUuid);

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send(designBody);

    expect(res.status).toBe(200);
    expect(res.body.voiceId).toBe(`qwen-${uuid}`);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.voiceId).toMatch(/^qwen-staging-/); // #4028: rendered privately, landed on the key above
  });
});

describe('srv-43 mint + collision regression', () => {
  /* Unit tests for ensureCharacterVoiceUuid and the end-to-end collision
     regression: two standalone books with the same character id/voiceId must
     design to DIFFERENT .pt paths after srv-43 (on pre-srv-43 code both resolve
     to qwen-wren.pt). */

  let bookDirA: string;
  let bookDirB: string;
  let ensureCharacterVoiceUuidFn: typeof import('./qwen-voice.js').ensureCharacterVoiceUuid;
  let readJson: typeof import('../workspace/state-io.js').readJson;
  let castJsonPath: typeof import('../workspace/paths.js').castJsonPath;

  beforeAll(async () => {
    ({ ensureCharacterVoiceUuid: ensureCharacterVoiceUuidFn } = await import('./qwen-voice.js'));
    ({ readJson } = await import('../workspace/state-io.js'));
    ({ castJsonPath } = await import('../workspace/paths.js'));
  });

  beforeEach(async () => {
    const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises');
    /* Two independent standalone books each with {id:'wren', voiceId:'wren'} */
    bookDirA = await mkdtemp(join(tmpdir(), 'srv43-bookA-'));
    await mkdir(join(bookDirA, '.audiobook'), { recursive: true });
    await writeFile(
      join(bookDirA, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          { id: 'wren', voiceId: 'wren', voiceStyle: 'a bright voice', evidence: [{ quote: '"Hello."' }] },
        ],
      }),
    );

    bookDirB = await mkdtemp(join(tmpdir(), 'srv43-bookB-'));
    await mkdir(join(bookDirB, '.audiobook'), { recursive: true });
    await writeFile(
      join(bookDirB, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          { id: 'wren', voiceId: 'wren', voiceStyle: 'a bright voice', evidence: [{ quote: '"Hello."' }] },
        ],
      }),
    );
  });

  afterEach(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(bookDirA, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(bookDirB, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('mints a voiceUuid on the character and persists it', async () => {
    const uuid = await ensureCharacterVoiceUuidFn(bookDirA, 'wren');
    expect(uuid).toMatch(/.+/);
    const cast = await readJson<{ characters: Array<{ id: string; voiceUuid?: string }> }>(castJsonPath(bookDirA));
    expect(cast!.characters.find((c) => c.id === 'wren')!.voiceUuid).toBe(uuid);
  });

  it('is idempotent — a second call returns the same uuid, no re-mint', async () => {
    const a = await ensureCharacterVoiceUuidFn(bookDirA, 'wren');
    const b = await ensureCharacterVoiceUuidFn(bookDirA, 'wren');
    expect(b).toBe(a);
  });

  it('two same-named characters in different standalone books get distinct .pt paths (collision regression)', async () => {
    /* Marquee regression: on pre-srv-43 code both books design to qwen-wren.pt
       (colliding). After srv-43 each book mints a unique voiceUuid so the sidecar
       receives distinct storage keys. We drive the REAL design route for each book
       and capture the voiceId the sidecar fetch body carries — that is the .pt
       name. A passing test on pre-srv-43 code would see both equal 'qwen-wren'. */

    /* Create two standalone books inside the shared workspace so findBookByBookId
       can locate them. Different titles → different bookIds. Both carry 'wren'
       with no voiceUuid so ensureCharacterVoiceUuid mints fresh for each. */
    const { makeBookId } = await import('../workspace/paths.js');
    const wrenChar = {
      id: 'wren',
      voiceId: 'wren',
      voiceStyle: 'a bright voice',
      evidence: [{ quote: '"Hello."' }],
    };
    const designWrenBody = { sampleVoiceId: 'wren', modelKey: QWEN_KEY };

    function writeStandaloneBook(title: string, chars: object[]): string {
      const bId = makeBookId(AUTHOR, 'Standalones', title);
      const dir = join(workspaceRoot, 'books', AUTHOR, 'Standalones', title);
      mkdirSync(join(dir, '.audiobook'), { recursive: true });
      writeFileSync(
        join(dir, '.audiobook', 'state.json'),
        JSON.stringify({
          bookId: bId,
          manuscriptId: `m_${bId}`,
          title,
          author: AUTHOR,
          series: 'Standalones',
          seriesPosition: 0,
          isStandalone: true,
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
      writeFileSync(join(dir, '.audiobook', 'cast.json'), JSON.stringify({ characters: chars }));
      return bId;
    }

    const bookIdA = writeStandaloneBook('Collision Alpha', [wrenChar]);
    const bookIdB = writeStandaloneBook('Collision Beta', [wrenChar]);

    /* Design Book A — capture what voiceId the sidecar was asked for. */
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(okSidecarResponse());
    const resA = await request(app)
      .post(`/api/books/${bookIdA}/cast/wren/design-voice`)
      .send(designWrenBody);
    expect(resA.status).toBe(200);
    const sentA = JSON.parse(fetchMock.mock.calls[0][1].body);

    /* Design Book B — reset the mock so call[0] belongs to Book B. */
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(okSidecarResponse());
    const resB = await request(app)
      .post(`/api/books/${bookIdB}/cast/wren/design-voice`)
      .send(designWrenBody);
    expect(resB.status).toBe(200);
    const sentB = JSON.parse(fetchMock.mock.calls[0][1].body);

    /* The two sidecar storage keys must diverge (the whole point of srv-43). */
    expect(sentA.voiceId).toMatch(/^qwen-.+/);
    expect(sentB.voiceId).toMatch(/^qwen-.+/);
    expect(sentA.voiceId).not.toBe(sentB.voiceId);

    /* Clean up the two extra books from the workspace. */
    rmSync(join(workspaceRoot, 'books', AUTHOR, 'Standalones'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
});

describe('#2088 — withDesignLock actually serializes ensureCharacterVoiceUuid on the series branch', () => {
  /* srv-85 (#2088) — CORRECTION (independent review of PR #2126, R3): the
     original issue and this file's earlier version of this comment claimed
     withDesignLock (tts/design-lock.ts) had ZERO test coverage. That is
     false — server/src/tts/design-lock.test.ts has existed on main since
     53a30df4 with three direct tests, one of which ("serializes overlapping
     designs for the SAME book") reddens on its own when the primitive is
     neutralised to `return fn();`. The accurate statement: qwen-voice.test.ts
     had NO coverage of it, and the series-branch double-mint property below
     was untested ANYWHERE (design-lock.test.ts's coverage is of the
     primitive in isolation, not of any real caller). Neutralising it to
     `return fn();` left every other test in this 1600-line file fully green
     (80/80 at the time the issue was filed) — which is still true and is
     what makes the new test below worth having.

     Why the SERIES branch specifically, not a self-vs-self race on the
     no-seriesFilter path used just above: ensureCharacterVoiceUuid's whole
     body already sits inside withDesignLock on BOTH branches, but the
     book-scoped branch's own body is one readJson + a tight synchronous loop
     + one write — almost no interleaving window for two racing calls even
     unlocked. The series branch instead hands off to
     forEachMatchingCastCharacter (routes/voices.ts), which does a
     workspace-wide walk with several `await`s (per-book state.json / cast.json
     reads) BEFORE its write — a real race window where two concurrent calls
     can both observe "no voiceUuid yet" and each mint a DIFFERENT uuid before
     either write lands. That is the double-mint #2088 describes: the series
     branch is where withDesignLock's serialization is load-bearing, and
     where the suite had no coverage.

     MUTATION-VERIFIED (not a placebo): with `withDesignLock`'s body
     temporarily reverted to `return fn();` (no locking at all), this test
     reddens — `b` comes back a DIFFERENT uuid than `a` (two mints for one
     character) — across repeated runs; restoring the real lock body makes it
     green again. See the #2088 PR body for the before/after run. */
  let ensureCharacterVoiceUuidRace: typeof import('./qwen-voice.js').ensureCharacterVoiceUuid;

  beforeAll(async () => {
    ({ ensureCharacterVoiceUuid: ensureCharacterVoiceUuidRace } = await import('./qwen-voice.js'));
  });

  it('two concurrent calls for the same book mint ONE uuid, not two', async () => {
    // 'nopersona' (from the shared `characters` fixture) carries no voiceId/
    // voiceUuid, and the root beforeEach rewrites cast.json fresh before this
    // test runs. AUTHOR/SERIES/BOOK is already a non-standalone series book
    // (isStandalone: false — see writeBookOnDisk), so this seriesFilter
    // routes ensureCharacterVoiceUuid through forEachMatchingCastCharacter's
    // workspace walk exactly as the real cast-review "design in a series"
    // flow does.
    const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK);
    const seriesFilter = { author: AUTHOR, series: SERIES };

    const [a, b] = await Promise.all([
      ensureCharacterVoiceUuidRace(bookDir, 'nopersona', seriesFilter),
      ensureCharacterVoiceUuidRace(bookDir, 'nopersona', seriesFilter),
    ]);

    expect(a).toMatch(/.+/);
    // The double-mint symptom: two concurrent callers must agree on ONE uuid.
    expect(b).toBe(a);
    // And exactly that uuid is what actually persisted to disk.
    const cast = readCast();
    expect(cast.characters.find((c) => c.id === 'nopersona')?.voiceUuid).toBe(a);
  });
});

describe('progress token threading (design-progress AR2)', () => {
  /* Verifies that progressToken + progressUrl are forwarded into BOTH sidecar
     request bodies (design-voice and mint-variant) when provided, and are absent
     when not provided. */

  it('threads progressToken + progressUrl into the design-voice body when both are present', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send({ ...designBody, progressToken: 'tok', progressUrl: 'http://127.0.0.1:8080/api/internal/design-progress' });

    expect(res.status).toBe(200);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.progressToken).toBe('tok');
    expect(sent.progressUrl).toBe('http://127.0.0.1:8080/api/internal/design-progress');
  });

  it('does NOT include progressToken / progressUrl in the design-voice body when omitted', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send(designBody);

    expect(res.status).toBe(200);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent).not.toHaveProperty('progressToken');
    expect(sent).not.toHaveProperty('progressUrl');
  });

  it('threads progressToken + progressUrl into the mint-variant body when both are present', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/maerin/design-voice`)
      .send({ ...designBody, emotion: 'angry', progressToken: 'tok2', progressUrl: 'http://127.0.0.1:8080/api/internal/design-progress' });

    expect(res.status).toBe(200);
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.progressToken).toBe('tok2');
    expect(sent.progressUrl).toBe('http://127.0.0.1:8080/api/internal/design-progress');
  });
});

/* #6665 -- one look at a voice file that finds nothing is not proof it is gone. Each case hides
   one file from the Nth look at it, for every N the route can reach. */
describe('#6665 -- a voice file hidden for one look', () => {
  const qwenDir = () => join(workspaceRoot, 'voices', 'qwen');
  const real = (s: string) => join(qwenDir(), `qwen-v_maerin${s}`);
  const designIt = () =>
    request(app).post(`/api/books/${bookId}/cast/maerin/design-voice`).send(designBody);
  const keepIt = () =>
    request(app)
      .post(`/api/books/${bookId}/cast/maerin/promote-voice`)
      .send({ previewVoiceId: PREVIEW, sampleVoiceId: 'v_maerin', modelKey: QWEN_KEY });
  const variantRow = {
    id: 'c1',
    voiceId: 'v_maerin',
    overrideTtsVoices: { qwen: { variants: { angry: { name: 'qwen-v_maerin__angry' } } } },
  };
  function seedOld() {
    mkdirSync(qwenDir(), { recursive: true });
    writeFileSync(real('.pt'), 'OLD-EMBEDDING');
    writeFileSync(real('.json'), JSON.stringify({ voiceId: 'qwen-v_maerin', instruct: 'old' }));
    writeFileSync(real('__angry.json'), JSON.stringify({ voiceId: 'qwen-v_maerin__angry' }));
  }
  function stagePreview() {
    writeFileSync(join(qwenDir(), `${PREVIEW}.pt`), 'EMBEDDING');
    writeFileSync(join(qwenDir(), `${PREVIEW}.json`), JSON.stringify({ voiceId: PREVIEW, instruct: 'new' }));
  }
  async function expectRedesigned() {
    const manifest = JSON.parse(readFileSync(real('.json'), 'utf8'));
    expect(manifest.instruct).toBe('new');
    expect(typeof manifest.rev).toBe('string');
    const { dropStaleVariants } = await import('../workspace/variant-base-rev.js');
    expect((await dropStaleVariants([variantRow]))[0].overrideTtsVoices.qwen.variants).toBeUndefined();
  }
  afterEach(() => {
    Object.assign(fsFault, { locked: '', lockedTimes: 0, hidden: '', skip: 0 });
  });

  const CASES = ['.pt', '.json'].flatMap((s) => [0, 1, 2, 3, 4].map((n) => [s, n] as const));

  it.each(CASES)('Keep: the live %s hidden at look %i still lands the redesign', async (suffix, n) => {
    seedOld();
    stagePreview();
    Object.assign(fsFault, { hidden: `qwen-v_maerin${suffix}`, skip: n });
    const res = await keepIt();
    fsFault.hidden = '';
    expect(res.status).toBe(200);
    expect(readFileSync(real('.pt'), 'utf8')).toBe('EMBEDDING');
    await expectRedesigned();
  });

  it.each(CASES)('design: the live %s hidden at look %i still lands the redesign', async (suffix, n) => {
    seedOld();
    fetchMock.mockImplementationOnce(async (_url: unknown, init: { body: string }) => {
      const { voiceId } = JSON.parse(init.body);
      writeFileSync(join(qwenDir(), `${voiceId}.json`), JSON.stringify({ voiceId, instruct: 'new' }));
      Object.assign(fsFault, { hidden: `qwen-v_maerin${suffix}`, skip: n });
      return okSidecarResponse();
    });
    const res = await designIt();
    fsFault.hidden = '';
    expect(res.status).toBe(200);
    await expectRedesigned();
  });

  it.each(['.pt', '.json', '__master.wav'])(
    'a staged %s that stays locked fails the design',
    async (suffix) => {
      seedOld();
      fetchMock.mockImplementationOnce(async (_url: unknown, init: { body: string }) => {
        const { voiceId } = JSON.parse(init.body);
        writeFileSync(join(qwenDir(), `${voiceId}.json`), JSON.stringify({ voiceId, instruct: 'new' }));
        writeFileSync(join(qwenDir(), `${voiceId}__master.wav`), 'NEW-CLIP');
        Object.assign(fsFault, { locked: `${voiceId}${suffix}`, lockedTimes: Infinity });
        return okSidecarResponse();
      });
      const res = await designIt();
      expect(res.status).toBeGreaterThanOrEqual(500);
      if (suffix === '.pt') expect(readFileSync(real('.pt'), 'utf8')).toBe('OLD-EMBEDDING');
    },
    20_000,
  );

  /* The page plays the URL the Keep answers with. */
  async function auditions() {
    const file = (res: { body: { url: string } }) => join(audioDir, res.body.url.split('/').pop() as string);
    const live = file(await designIt());
    const preview = file(
      await request(app)
        .post(`/api/books/${bookId}/cast/maerin/design-voice`)
        .send({ ...designBody, preview: true }),
    );
    writeFileSync(live, 'OLD-AUDITION');
    writeFileSync(preview, 'NEW-AUDITION');
    return { live, preview };
  }

  it('Keep: a preview audition hidden for one look still replaces the old one', async () => {
    const { live, preview } = await auditions();
    fsFault.hidden = basename(preview);
    expect((await keepIt()).status).toBe(200);
    expect(fsFault.hidden).toBe(''); // the fault fired
    expect(readFileSync(live, 'utf8')).toBe('NEW-AUDITION');
  });

  it('Keep: with no preview audition the old voice’s one is not left to be played', async () => {
    const { live, preview } = await auditions();
    rmSync(preview);
    expect((await keepIt()).status).toBe(200);
    expect(existsSync(live)).toBe(false);
  });

  it('the move of a waiting preview’s row is recorded though its manifest is hidden once', async () => {
    const { notePreviewRowMoved, previewVoiceIdFor } = await import('./qwen-voice.js');
    mkdirSync(qwenDir(), { recursive: true });
    const id = previewVoiceIdFor('qwen-a', bookId, 'maerin');
    const manifest = join(qwenDir(), `${id}.json`);
    writeFileSync(manifest, JSON.stringify({ instruct: 'waiting' }));
    fsFault.hidden = `${id}.json`;
    await notePreviewRowMoved('qwen-a', 'qwen-b', bookId, 'maerin');
    expect(fsFault.hidden).toBe('');
    expect(JSON.parse(readFileSync(manifest, 'utf8'))).toMatchObject({ instruct: 'waiting', rowMovedTo: 'qwen-b' });
  });

  it.each(
    ['qwen-v_maerin.pt', 'qwen-minted-1.pt', 'qwen-minted-1__angry.pt'].flatMap((name) =>
      [0, 1].map((n) => [name, n] as const),
    ),
  )('a mood follows a mint though %s is hidden at look %i', async (name, n) => {
    const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK);
    const castPath = join(bookDir, '.audiobook', 'cast.json');
    const cast = JSON.parse(readFileSync(castPath, 'utf8'));
    Object.assign(cast.characters.find((c: { id: string }) => c.id === 'maerin'), {
      voiceId: 'v_maerin',
      voiceUuid: 'minted-1',
    });
    writeFileSync(castPath, JSON.stringify(cast));
    mkdirSync(qwenDir(), { recursive: true });
    writeFileSync(real('.pt'), 'BASE');
    writeFileSync(join(qwenDir(), 'qwen-minted-1.pt'), 'BASE');
    writeFileSync(real('__angry.pt'), 'TAKE');
    const { persistEmotionVariant } = await import('./qwen-voice.js');
    Object.assign(fsFault, { hidden: name, skip: n });
    const outcome = await persistEmotionVariant(bookDir, 'maerin', 'angry', 'qwen-v_maerin__angry');
    fsFault.hidden = '';
    expect(outcome).toBe('applied');
  });

  /* maerin re-keyed to `qwen-minted-1` while a take of hers was rendering on the legacy key. */
  async function minted() {
    const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK);
    const castPath = join(bookDir, '.audiobook', 'cast.json');
    const cast = JSON.parse(readFileSync(castPath, 'utf8'));
    Object.assign(cast.characters.find((c: { id: string }) => c.id === 'maerin'), {
      voiceId: 'v_maerin',
      voiceUuid: 'minted-1',
    });
    writeFileSync(castPath, JSON.stringify(cast));
    mkdirSync(qwenDir(), { recursive: true });
    writeFileSync(real('.pt'), 'BASE');
    writeFileSync(join(qwenDir(), 'qwen-minted-1.pt'), 'BASE');
    writeFileSync(real('__angry.pt'), 'STALE');
    const { persistEmotionVariant } = await import('./qwen-voice.js');
    const run = () => persistEmotionVariant(bookDir, 'maerin', 'angry', 'qwen-v_maerin__angry');
    const dest = join(qwenDir(), 'qwen-minted-1__angry.pt');
    return { run, dest };
  }

  it.each(
    ['qwen-minted-1.json', 'qwen-minted-1__angry.json', 'qwen-minted-1__angry.pt'].flatMap((name) =>
      [0, 1].map((n) => [name, n] as const),
    ),
  )('a stale take does not replace the current one though %s is hidden at look %i', async (name, n) => {
    const { run, dest } = await minted();
    writeFileSync(join(qwenDir(), 'qwen-minted-1.json'), JSON.stringify({ rev: 'r2' }));
    writeFileSync(join(qwenDir(), 'qwen-minted-1__angry.json'), JSON.stringify({ baseRev: 'r2' }));
    writeFileSync(real('__angry.json'), JSON.stringify({ baseRev: 'r1' }));
    writeFileSync(dest, 'CURRENT');
    Object.assign(fsFault, { hidden: name, skip: n });
    await run();
    fsFault.hidden = '';
    expect(readFileSync(dest, 'utf8')).toBe('CURRENT');
  });

  it('a take is not written over a separated voice whose record is hidden once', async () => {
    const { run, dest } = await minted();
    const { recordSeparatedVoice, UNNAMED_OWN_STAMP } = await import('../workspace/separated-voices.js');
    await recordSeparatedVoice('minted-1', UNNAMED_OWN_STAMP);
    fsFault.hidden = join('separated', 'minted-1');
    await run();
    expect(fsFault.hidden).toBe(''); // the fault fired
    expect(existsSync(dest)).toBe(false);
  });
});
