/* Integration tests for the "Design full cast" bulk-design route.

   Seeds one confirmed book with several speaking characters and drives the
   server-owned SSE job end to end (real ffmpeg encodes the audition; `global.fetch`
   mocks the sidecar; `generateVoiceStylePersona` is mocked so the persona-fallback
   path doesn't need a Gemini key). Asserts:
     - the serial loop emits progress → character_designed → idle in order, and
       persists `overrideTtsVoices.qwen.name` per character (series scope)
     - a persona-less character triggers the Gemini fallback + persists voiceStyle
     - FRESHNESS-SKIP: a character that already has a Qwen voice is skipped
       (no sidecar call) and counted as skipped
     - a single-character failure is recorded and the loop CONTINUES
     - MUTUAL EXCLUSION: starting a design while analysis is busy → 409; the
       single-design route 409s while a design job is busy
     - status + pause + bare-resubscribe(idle) endpoints. */

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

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


const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const BOOK = 'The Hollow Tide';
const QWEN_KEY = 'qwen3-tts-0.6b';

let workspaceRoot: string;
let audioDir: string;
let bookDir: string;
let app: Express;
let bookId: string;

const fetchMock = vi.fn();
/* #4028 — the sidecar calls a design makes, without the bounded evicts that follow its landing. */
const sidecarDesignCalls = () => fetchMock.mock.calls.filter((c) => !String(c[0]).includes('evict'));
const { personaMock, personaSharesGpuMock } = vi.hoisted(() => ({
  personaMock: vi.fn(),
  /* Default false (a Gemini persona) so the pre-pass is a no-op for all the existing tests
     that have nothing to do with the shared-GPU persona path (#3084 W4: local Ollama, or an
     endpoint on the Qwen card). */
  personaSharesGpuMock: vi.fn().mockReturnValue(false),
}));

vi.mock('../analyzer/voice-style.js', () => ({
  generateVoiceStylePersona: personaMock,
  personaSharesGpu: personaSharesGpuMock,
  resolvePersonaSelection: () => ({ engine: 'gemini', model: 'test-model' }),
}));

/* Passthrough mock — persona-gpu-plan.preparePersonaBatch so the pre-pass
   doesn't try to reach a real sidecar or GPU during existing tests.  The
   personaSharesGpuMock defaults to false so preparePersonaBatch is never
   reached in the existing tests anyway, but the mock is here as a safety net
   and is overridden per-test in the pre-pass describe block. */
vi.mock('../tts/persona-gpu-plan.js', () => ({
  preparePersonaBatch: vi.fn().mockResolvedValue({ onCpu: false, keepAlive: 0 }),
  resolvePersonaGpuPlan: vi.fn().mockReturnValue({ onCpu: false, evict: false, keepAlive: 0 }),
}));

/* Passthrough mock — keeps withGpuLoad a no-op in tests so the unit boundary
   stays at the sidecar fetch and doesn't try to evict a real Ollama. */
vi.mock('../gpu/gpu-load.js', () => ({
  withGpuLoad: async (fn: () => Promise<unknown>) => fn(),
  GpuBusyError: class GpuBusyError extends Error {
    code = 'GPU_BUSY';
    constructor(m: string) { super(m); this.name = 'GpuBusyError'; }
  },
}));

const characters = [
  { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
  {
    id: 'aria',
    name: 'Aria',
    role: 'supporting',
    color: 'lilac',
    voiceId: 'v_aria',
    /* srv-43: pre-seed voiceUuid so ensureCharacterVoiceUuid is idempotent and
       qwenStorageKey returns a deterministic key for test assertions. */
    voiceUuid: 'v_aria',
    voiceStyle: 'a poised, confident teenage girl, clear and warm',
    evidence: [{ quote: '”We have to tell the Council before the others wake.”' }],
  },
  {
    id: 'brann',
    name: 'Brann',
    role: 'supporting',
    color: 'teal',
    voiceId: 'v_brann',
    /* srv-43: pre-seed voiceUuid for deterministic storage key. */
    voiceUuid: 'v_brann',
    voiceStyle: 'a calm, assured young man, steady and warm',
    evidence: [{ quote: '”Trust me — we can do this together.”' }],
  },
  /* No persona → exercises the Gemini fallback. */
  /* srv-43: hart has no voiceId, so fallback id is 'hart' → voiceUuid 'hart'
     gives storage key qwen-hart, matching the assertion. */
  {
    id: 'hart',
    name: 'Hart',
    role: 'supporting',
    color: 'amber',
    voiceUuid: 'hart',
    evidence: [{ quote: '”I built it myself, you know.”' }],
  },
  /* Already designed → freshness-skip. */
  {
    id: 'wren',
    name: 'Wren',
    role: 'lead',
    color: 'rose',
    voiceId: 'v_wren',
    voiceStyle: 'a determined, earnest teenage girl',
    overrideTtsVoices: { qwen: { name: 'qwen-v_wren' } },
  },
  /* GATE 2 fix-lane-1b — cloned on coqui, no qwen slot at all: the exact
     shape a bulk qwen design sweep must skip rather than retarget. */
  {
    id: 'zara',
    name: 'Zara',
    role: 'supporting',
    color: 'gold',
    voiceId: 'v_zara',
    voiceStyle: 'a sly, low-voiced smuggler',
    ttsEngine: 'coqui',
    overrideTtsVoices: {
      coqui: { name: 'xtts-zara-uuid', libraryUuid: 'zara-uuid', provenance: 'cloned' },
    },
  },
];

function writeBookOnDisk(chars: object[]) {
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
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
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
  writeFileSync(join(bookDir, '.audiobook', 'cast.json'), JSON.stringify({ characters: chars }));
}

function readCast(): { characters: Array<Record<string, any>> } {
  return JSON.parse(readFileSync(join(bookDir, '.audiobook', 'cast.json'), 'utf8'));
}
function charById(id: string) {
  return readCast().characters.find((c) => c.id === id);
}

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
function badSidecarResponse() {
  /* #1720 Task 7 — postDesignAndCache now routes its fetch through
     withCapacityRetry, which calls `.clone()` on any non-ok response to peek
     at the body before deciding whether it's a noCapacity 503 (this one is a
     plain 500, so parseNoCapacity bails on the status check without reading
     the clone further). A real Response has `.clone()`; this fixture is a
     plain object standing in for one, so it needs its own — returning the
     same fake is sufficient since nothing reads the clone's body here. */
  const response = {
    ok: false,
    status: 500,
    statusText: 'Internal Server Error',
    headers: new Headers(),
    arrayBuffer: async () => new ArrayBuffer(0),
    json: async () => ({ detail: 'model exploded' }),
  };
  return Object.assign(response, { clone: () => response });
}

/** Parse an SSE response body into the list of JSON `data:` events. */
function parseSse(text: string): Array<Record<string, any>> {
  return text
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6)));
}

let designLock: typeof import('../tts/design-lock.js');
let qwenVoiceMod: typeof import('./qwen-voice.js');
let ensureMod: typeof import('../tts/ensure-sidecar-loaded.js');
let MAX_RECYCLE_RIDEOUTS: number;
let voicesMod: typeof import('./voices.js');

/* Turn VRAM sampling off so the new /health probe doesn't inflate fetch-mock call counts. */
beforeAll(() => { process.env.CASTWRIGHT_VRAM_SAMPLE = '0'; });
afterAll(() => { delete process.env.CASTWRIGHT_VRAM_SAMPLE; });

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-cast-design-test-'));
  audioDir = mkdtempSync(join(tmpdir(), 'audiobook-cast-design-audio-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
  vi.stubGlobal('fetch', fetchMock);

  const [castDesign, qwenVoice, { makeBookId }, lock, ensure] = await Promise.all([
    import('./cast-design.js'),
    import('./qwen-voice.js'),
    import('../workspace/paths.js'),
    import('../tts/design-lock.js'),
    import('../tts/ensure-sidecar-loaded.js'),
  ]);
  const { castDesignRouter } = castDesign;
  MAX_RECYCLE_RIDEOUTS = castDesign.MAX_RECYCLE_RIDEOUTS;
  qwenVoiceMod = qwenVoice;
  designLock = lock;
  ensureMod = ensure;
  bookId = makeBookId(AUTHOR, SERIES, BOOK);
  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK);

  app = express();
  app.use(express.json());
  app.use('/api/books', castDesignRouter);
  app.use('/api/books', qwenVoice.qwenVoiceRouter);
  app.use('/api/books', (await import('./book-state.js')).bookStateRouter);
  voicesMod = await import('./voices.js');
});

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(okSidecarResponse());
  personaMock.mockReset();
  personaMock.mockResolvedValue('a bright, quick-witted teenage boy');
  for (const f of readdirSync(audioDir)) rmSync(join(audioDir, f), { force: true });
  rmSync(join(workspaceRoot, 'voices'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  writeBookOnDisk(characters);
});

afterEach(() => {
  /* Defensive — clear any manually-set busy flags so tests stay isolated. */
  designLock.clearDesignBusy(bookDir);
  designLock.clearAnalysisBusy(bookDir);
  /* #1981 fix-round sweep — restoration MUST NOT depend on a test reaching
     its own last statement. Several tests below spy on
     ensureSidecarEngineReady / designQwenVoiceForCharacter and restored via
     a trailing `spy.mockRestore()` with nothing covering an earlier
     assertion throw; that leaves the spy live for every later test in the
     file. Same shape and same fix as cast-lock.test.ts's #1981 fix round
     Finding 1. */
  vi.restoreAllMocks();
});

afterAll(() => {
  vi.unstubAllGlobals();
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (audioDir) rmSync(audioDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.VOICE_SAMPLE_AUDIO_DIR;
});

describe('POST /api/books/:bookId/cast/design', () => {
  it('designs each character in order and persists the qwen override (series scope)', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['aria', 'brann'], modelKey: QWEN_KEY });

    expect(res.status).toBe(200);
    const events = parseSse(res.text);
    const designed = events.filter((e) => e.type === 'character_designed').map((e) => e.characterId);
    expect(designed).toEqual(['aria', 'brann']);
    const idle = events.find((e) => e.type === 'idle');
    expect(idle).toMatchObject({ done: 2, total: 2, skipped: 0 });
    expect(idle?.failures).toEqual([]);

    expect(charById('aria')?.overrideTtsVoices?.qwen?.name).toBe('qwen-v_aria');
    expect(charById('brann')?.overrideTtsVoices?.qwen?.name).toBe('qwen-v_brann');
    expect(sidecarDesignCalls()).toHaveLength(2);
  });

  it('bug #1411 code-review follow-up: caches a voiceId-less character\'s sample under the book-scoped scope', async () => {
    /* narrator has no voiceId, so its sample-cache scope must match
       sample-scope.ts's / voices.ts's book-scoped fallback (`char-<bookId>__<id>`)
       — otherwise the Voices Library's aggregateVoices check (which uses that
       same book-scoped scope) never finds the file this design just cached,
       and shows "Not sampled" for a voice that was just designed. */
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['narrator'], modelKey: QWEN_KEY });

    expect(res.status).toBe(200);
    const events = parseSse(res.text);
    expect(events.some((e) => e.type === 'character_designed' && e.characterId === 'narrator')).toBe(
      true,
    );
    const files = readdirSync(audioDir);
    expect(files.some((f) => f.startsWith(`char-${bookId}__narrator-${QWEN_KEY}-`))).toBe(true);
    expect(files.some((f) => f.startsWith(`char-narrator-${QWEN_KEY}-`))).toBe(false);
  });

  it('persona fallback: a persona-less character gets a Gemini persona persisted + designed', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['hart'], modelKey: QWEN_KEY });

    expect(res.status).toBe(200);
    expect(personaMock).toHaveBeenCalledTimes(1);
    expect(charById('hart')?.voiceStyle).toBe('a bright, quick-witted teenage boy');
    expect(charById('hart')?.overrideTtsVoices?.qwen?.name).toBe('qwen-hart');
  });

  it('freshness-skip: an already-designed character is skipped (no sidecar call)', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['wren'], modelKey: QWEN_KEY });

    const events = parseSse(res.text);
    expect(events.some((e) => e.type === 'character_skipped' && e.characterId === 'wren')).toBe(true);
    expect(events.some((e) => e.type === 'character_designed')).toBe(false);
    expect(events.find((e) => e.type === 'idle')).toMatchObject({ done: 0, skipped: 1 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  /* GATE 2 fix-lane-1b — a bulk qwen design sweep must skip (not retarget) a
     character already cloned on coqui: applyOverrideToCastFiles pins
     ttsEngine = 'qwen' unconditionally, which would otherwise silently
     route the character off its coqui clone while the clone marker stays
     intact on disk. */
  it('GATE 2 fix-lane-1b: skips a coqui-cloned character instead of retargeting it, and reports it', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['zara', 'aria'], modelKey: QWEN_KEY });

    expect(res.status).toBe(200);
    const events = parseSse(res.text);
    expect(events.some((e) => e.type === 'character_designed' && e.characterId === 'zara')).toBe(false);
    expect(
      events.some(
        (e) =>
          e.type === 'character_skipped' &&
          e.characterId === 'zara' &&
          e.reason === 'already_cloned' &&
          e.name === 'Zara',
      ),
    ).toBe(true);
    // Only the untouched character was designed — the sidecar call count proves
    // the sweep never even attempted zara.
    expect(events.some((e) => e.type === 'character_designed' && e.characterId === 'aria')).toBe(true);
    expect(sidecarDesignCalls()).toHaveLength(1);

    const idle = events.find((e) => e.type === 'idle');
    expect(idle).toMatchObject({ done: 1, total: 2, skipped: 1 });
    expect(idle?.clonedSkips).toEqual([{ characterId: 'zara', name: 'Zara' }]);

    /* The actual defect: `ttsEngine` must be UNCHANGED, not merely that the
       coqui slot survived (slot survival alone is what the bug already
       produced, so asserting only that would be a placebo). */
    const zara = charById('zara');
    expect(zara?.ttsEngine).toBe('coqui');
    expect(zara?.overrideTtsVoices?.coqui).toEqual({
      name: 'xtts-zara-uuid',
      libraryUuid: 'zara-uuid',
      provenance: 'cloned',
    });
    expect(zara?.overrideTtsVoices?.qwen).toBeUndefined();
  });

  describe('base-voice path: series-wide clone veto (#2006 Task 4)', () => {
    const SIBLING_BOOK = 'The Salt Line';
    let siblingBookDir: string;

    function writeSiblingBookOnDisk(chars: object[]) {
      siblingBookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, SIBLING_BOOK);
      mkdirSync(join(siblingBookDir, '.audiobook'), { recursive: true });
      writeFileSync(
        join(siblingBookDir, '.audiobook', 'state.json'),
        JSON.stringify({
          bookId: `sibling_${bookId}`,
          manuscriptId: `m_sibling_${bookId}`,
          title: SIBLING_BOOK,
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
      writeFileSync(join(siblingBookDir, 'manuscript.txt'), 'placeholder');
      writeFileSync(join(siblingBookDir, '.audiobook', 'cast.json'), JSON.stringify({ characters: chars }));
    }

    beforeEach(() => {
      writeBookOnDisk([
        ...characters,
        {
          id: 'linked',
          name: 'Linked',
          role: 'supporting',
          color: 'blue',
          voiceId: 'v_linked',
          voiceUuid: 'v_linked',
          voiceStyle: 'a measured, patient older man',
          evidence: [{ quote: '”We wait for the tide.”' }],
        },
      ]);
      writeSiblingBookOnDisk([
        {
          id: 'linked-sibling',
          name: 'Linked Sibling',
          voiceId: 'v_linked',
          ttsEngine: 'coqui',
          overrideTtsVoices: {
            coqui: { name: 'xtts-linked-uuid', libraryUuid: 'linked-uuid', provenance: 'cloned' },
          },
        },
      ]);
    });

    afterEach(() => {
      if (siblingBookDir) rmSync(siblingBookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    it('a series-wide clone (sibling book) is reported through clonedSkips instead of silently "designed"', async () => {
      const res = await request(app)
        .post(`/api/books/${bookId}/cast/design`)
        .send({ characterIds: ['linked'], modelKey: QWEN_KEY });

      expect(res.status).toBe(200);
      const events = parseSse(res.text);
      expect(events.some((e) => e.type === 'character_designed' && e.characterId === 'linked')).toBe(
        false,
      );
      expect(
        events.some(
          (e) =>
            e.type === 'character_skipped' &&
            e.characterId === 'linked' &&
            e.reason === 'already_cloned',
        ),
      ).toBe(true);
      const idle = events.find((e) => e.type === 'idle');
      expect(idle?.clonedSkips).toContainEqual({ characterId: 'linked', name: 'Linked' });
      expect(charById('linked')?.overrideTtsVoices?.qwen).toBeUndefined();
    });

    it('upfront: a series-wide clone (sibling book) is reported before any sidecar call, not after', async () => {
      const res = await request(app)
        .post(`/api/books/${bookId}/cast/design`)
        .send({ characterIds: ['linked'], modelKey: QWEN_KEY });

      expect(res.status).toBe(200);
      const events = parseSse(res.text);
      expect(
        events.some(
          (e) =>
            e.type === 'character_skipped' &&
            e.characterId === 'linked' &&
            e.reason === 'already_cloned',
        ),
      ).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it('a per-character failure is recorded and the loop continues', async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(badSidecarResponse()); // aria fails
    fetchMock.mockResolvedValue(okSidecarResponse()); // brann ok

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['aria', 'brann'], modelKey: QWEN_KEY });

    const events = parseSse(res.text);
    expect(events.some((e) => e.type === 'character_failed' && e.characterId === 'aria')).toBe(true);
    expect(events.some((e) => e.type === 'character_designed' && e.characterId === 'brann')).toBe(true);
    const idle = events.find((e) => e.type === 'idle');
    expect(idle).toMatchObject({ done: 1, total: 2 });
    expect(idle?.failures).toHaveLength(1);
    expect(charById('brann')?.overrideTtsVoices?.qwen?.name).toBe('qwen-v_brann');
  });

  /* #3027 second half — a per-character exception during the PERSONA step
     (the Gemini `generateVoiceStylePersona` call at cast-design.ts:515) must
     be a per-character failure, not a job-wide halt. The persona fallback sits
     in the OUTER try (heartbeat-clear only, no catch) rather than the inner
     ride-out loop's per-item catch, so a throw there used to escape the loop
     entirely and land in the route handler's backstop `endJob({type:'error'})`
     -> client `halt` (a bare "Halted" with no designed/failed/skipped
     summary). This test simulates exactly that: two characters, the first
     being persona-less (triggers Gemini fallback), generating a persona
     throws, and asserts the job still moves on to the NEXT character and ends
     in `idle` with a per-character failure recorded — never a bare error. */
  it('#3027/2: a persona-generation failure is a per-character failure, not a bare Halted', async () => {
    personaSharesGpuMock.mockReturnValue(false);
    personaMock.mockReset();
    personaMock.mockRejectedValueOnce(new Error('Gemini quota exceeded'));

    /* aria (first) drives the design; hart still gets designed because the
       persona failure only fails hart's own step. Both must hit the outer
       loop. Order: [hart, aria] so the persona failure occurs first and, if
       it wrongly halts, aria is never designed. */
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['hart', 'aria'], modelKey: QWEN_KEY });

    expect(res.status).toBe(200);
    const events = parseSse(res.text);

    /* The persona-failure character is reported, not the whole run. */
    expect(events.some((e) => e.type === 'character_failed' && e.characterId === 'hart')).toBe(true);
    /* the run continues to design the NEXT character */
    expect(events.some((e) => e.type === 'character_designed' && e.characterId === 'aria')).toBe(true);
    const idle = events.find((e) => e.type === 'idle');
    expect(idle).toBeDefined();
    expect(idle).toMatchObject({ done: 1, total: 2 });
    expect(idle?.failures).toHaveLength(1);
    expect(idle?.failures?.[0].characterId).toBe('hart');
    /* there is NO terminal error event — the bare "Halted" shape */
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(charById('aria')?.overrideTtsVoices?.qwen?.name).toBe('qwen-v_aria');
  });

  /* #4236 -- the persona step's per-character reason: a node fs error's message embeds an absolute path. */
  it('#4236: a persona-generation fs error is reported as a path-free sentence', async () => {
    personaSharesGpuMock.mockReturnValue(false);
    personaMock.mockReset();
    const abs = 'C:\\Users\\someone\\Castwright\\books\\The Quota\\.audiobook\\cast.json';
    personaMock.mockRejectedValueOnce(
      Object.assign(new Error(`EPERM: operation not permitted, rename '${abs}.tmp' -> '${abs}'`), {
        code: 'EPERM',
        syscall: 'rename',
        path: abs,
      }),
    );

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['hart', 'aria'], modelKey: QWEN_KEY });

    const events = parseSse(res.text);
    const failedEvent = events.find((e) => e.type === 'character_failed' && e.characterId === 'hart');
    expect(failedEvent?.errorReason).toBe('Files could not be read or written right now. Try again.');
    const idle = events.find((e) => e.type === 'idle');
    expect(idle?.failures?.[0].error).toBe('Files could not be read or written right now. Try again.');
    expect(JSON.stringify(events)).not.toContain('Quota');
  });

  /* M4 (#4980): a persona call on an OpenAI-compatible endpoint can 404 on a Base URL without /v1. */
  it('a persona-generation endpoint 404 carries the Base URL hint', async () => {
    const { AnalyzerHttpError, ENDPOINT_404_BASE_URL_HINT } = await import('../analyzer/errors.js');
    personaSharesGpuMock.mockReturnValue(false);
    personaMock.mockReset();
    personaMock.mockRejectedValueOnce(new AnalyzerHttpError('openai', 404, '404 page not found', 'Endpoint m returned 404: 404 page not found'));
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['hart', 'aria'], modelKey: QWEN_KEY });
    const idle = parseSse(res.text).find((e) => e.type === 'idle');
    expect(idle?.failures?.[0].error).toBe(`Endpoint m returned 404: 404 page not found ${ENDPOINT_404_BASE_URL_HINT}`);
  });
  it('rides out a mid-bulk sidecar recycle: waits for respawn, retries the character, and completes', async () => {
    /* A recycle (committed/VRAM ceiling) mid-bulk makes ONE design fail with an
       "unreachable" error while the supervisor respawns. The job must wait for
       the sidecar to come back (ensureSidecarEngineReady) and RETRY that
       character — NOT halt the whole run. This is the core robustness fix:
       bulk design survives the recycles it is statistically guaranteed to hit. */
    const ensureSpy = vi
      .spyOn(ensureMod, 'ensureSidecarEngineReady')
      .mockResolvedValue(undefined); // sidecar is back immediately
    const designSpy = vi
      .spyOn(qwenVoiceMod, 'designQwenVoiceForCharacter')
      .mockRejectedValueOnce(new Error('TTS sidecar (http://localhost:9000) is unreachable'))
      .mockResolvedValue({ voiceId: 'qwen-v_aria' } as Awaited<
        ReturnType<typeof qwenVoiceMod.designQwenVoiceForCharacter>
      >);

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['aria'], modelKey: QWEN_KEY });

    expect(res.status).toBe(200);
    const events = parseSse(res.text);
    expect(events.find((e) => e.type === 'error')).toBeUndefined(); // NOT halted
    expect(events.some((e) => e.type === 'character_designed' && e.characterId === 'aria')).toBe(
      true,
    );
    expect(events.find((e) => e.type === 'idle')).toMatchObject({ done: 1, total: 1 });
    expect(ensureSpy).toHaveBeenCalled(); // rode out the respawn
    expect(designSpy).toHaveBeenCalledTimes(2); // initial failure + one retry
  });

  it('halts with sidecar_unavailable only after the ride-out retries are exhausted', async () => {
    /* If the sidecar never returns (genuinely dead, not a transient recycle),
       the job must still stop rather than grind forever — but only AFTER it has
       given the supervisor a bounded number of respawn-and-retry attempts. */
    const ensureSpy = vi
      .spyOn(ensureMod, 'ensureSidecarEngineReady')
      .mockResolvedValue(undefined);
    const designSpy = vi
      .spyOn(qwenVoiceMod, 'designQwenVoiceForCharacter')
      .mockRejectedValue(
        new Error(
          'TTS sidecar (http://localhost:9000) stopped responding to /health during voice design.',
        ),
      );

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['aria', 'brann'], modelKey: QWEN_KEY });

    expect(res.status).toBe(200);
    const events = parseSse(res.text);
    const errorEvent = events.find((e) => e.type === 'error');
    expect(errorEvent?.code).toBe('sidecar_unavailable');
    expect(events.some((e) => e.type === 'character_designed')).toBe(false);
    /* One initial attempt + the bounded ride-out retries, then halt — and it
       gave up on the FIRST character (didn't grind through brann too). */
    expect(designSpy).toHaveBeenCalledTimes(1 + MAX_RECYCLE_RIDEOUTS);
    expect(ensureSpy).toHaveBeenCalledTimes(MAX_RECYCLE_RIDEOUTS);
  });

  it('rides out the recycling drain-fence message too (widened SIDECAR_DOWN_RE)', async () => {
    /* Pre-existing gap found during spec review: "Voice engine is recycling to
       free memory; retry shortly." never matched the old SIDECAR_DOWN_RE, so
       this transient case was ALSO wrongly treated as an ordinary per-character
       failure before this fix. */
    const ensureSpy = vi
      .spyOn(ensureMod, 'ensureSidecarEngineReady')
      .mockResolvedValue(undefined);
    vi.spyOn(qwenVoiceMod, 'designQwenVoiceForCharacter')
      .mockRejectedValueOnce(new Error('Voice engine is recycling to free memory; retry shortly.'))
      .mockResolvedValue({ voiceId: 'qwen-v_aria' } as Awaited<
        ReturnType<typeof qwenVoiceMod.designQwenVoiceForCharacter>
      >);

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['aria'], modelKey: QWEN_KEY });

    const events = parseSse(res.text);
    expect(events.find((e) => e.type === 'error')).toBeUndefined();
    expect(events.find((e) => e.type === 'idle')).toMatchObject({ done: 1, total: 1 });
    expect(ensureSpy).toHaveBeenCalled();
  });

  it('rides out a gpu_poisoned sidecar response via the health-poll wait, then completes', async () => {
    const ensureSpy = vi
      .spyOn(ensureMod, 'ensureSidecarEngineReady')
      .mockResolvedValue(undefined); // sidecar reports ready again
    const designSpy = vi
      .spyOn(qwenVoiceMod, 'designQwenVoiceForCharacter')
      .mockRejectedValueOnce(
        Object.assign(new Error('GPU is out of memory — likely another job is using it.'), {
          code: 'gpu_poisoned',
          status: 503,
        }),
      )
      .mockResolvedValue({ voiceId: 'qwen-v_aria' } as Awaited<
        ReturnType<typeof qwenVoiceMod.designQwenVoiceForCharacter>
      >);

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['aria'], modelKey: QWEN_KEY });

    const events = parseSse(res.text);
    expect(events.find((e) => e.type === 'error')).toBeUndefined();
    expect(events.find((e) => e.type === 'idle')).toMatchObject({ done: 1, total: 1 });
    expect(ensureSpy).toHaveBeenCalled(); // used the health-poll wait, not a raw sleep
    expect(designSpy).toHaveBeenCalledTimes(2);
  });

  it('halts with gpu_contention (not sidecar_unavailable) after a GPU_BUSY ride-out is exhausted', async () => {
    const ensureSpy = vi.spyOn(ensureMod, 'ensureSidecarEngineReady');
    const designSpy = vi
      .spyOn(qwenVoiceMod, 'designQwenVoiceForCharacter')
      .mockRejectedValue(
        Object.assign(new Error('GPU busy with analysis — try again once it finishes.'), {
          code: 'GPU_BUSY',
        }),
      );

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['aria', 'brann'], modelKey: QWEN_KEY });

    const events = parseSse(res.text);
    const errorEvent = events.find((e) => e.type === 'error');
    expect(errorEvent?.code).toBe('gpu_contention');
    expect(errorEvent?.message).toContain('0 of 2 designed');
    expect(events.some((e) => e.type === 'character_designed')).toBe(false);
    expect(designSpy).toHaveBeenCalledTimes(1 + MAX_RECYCLE_RIDEOUTS);
    /* GPU_BUSY uses the new bounded sleep, NOT the sidecar health-poll wait —
       ensureSidecarEngineReady must never be called for this class. */
    expect(ensureSpy).not.toHaveBeenCalled();
  }, 10_000);

  it('base17-unavailable is NOT treated as systemic — records a per-character failure and continues', async () => {
    const ensureSpy = vi.spyOn(ensureMod, 'ensureSidecarEngineReady');
    const designSpy = vi
      .spyOn(qwenVoiceMod, 'designQwenVoiceForCharacter')
      .mockRejectedValueOnce(
        Object.assign(new Error("Qwen 1.7B-Base unavailable (not-installed)."), {
          code: 'base17-unavailable',
          status: 503,
        }),
      )
      .mockResolvedValue({ voiceId: 'qwen-v_brann' } as Awaited<
        ReturnType<typeof qwenVoiceMod.designQwenVoiceForCharacter>
      >);

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['aria', 'brann'], modelKey: QWEN_KEY });

    const events = parseSse(res.text);
    expect(events.find((e) => e.type === 'error')).toBeUndefined();
    expect(events.some((e) => e.type === 'character_failed' && e.characterId === 'aria')).toBe(true);
    expect(events.some((e) => e.type === 'character_designed' && e.characterId === 'brann')).toBe(true);
    /* No ride-out attempted for a permanent condition. */
    expect(designSpy).toHaveBeenCalledTimes(2); // one failed attempt (aria) + one success (brann)
    expect(ensureSpy).not.toHaveBeenCalled();
  });

  it('regression: a non-abort error during the sidecar-restart wait retries instead of silently dropping the character', async () => {
    /* Bug found during spec review: the OLD code's `catch { break }` around
       ensureSidecarEngineReady treated ANY thrown error there as a clean
       pause and silently exited without recording done/skipped/failures.
       ensureSidecarEngineReady wraps withGpuLoad, which CAN throw
       GpuBusyError (analysis contention) during the wait itself — that must
       NOT be treated as a run-level abort. */
    vi.spyOn(ensureMod, 'ensureSidecarEngineReady')
      .mockRejectedValueOnce(
        Object.assign(new Error('GPU busy with analysis — try again once it finishes.'), {
          code: 'GPU_BUSY',
        }),
      )
      .mockResolvedValue(undefined); // second ride-out's wait succeeds
    vi.spyOn(qwenVoiceMod, 'designQwenVoiceForCharacter')
      .mockRejectedValueOnce(new Error('TTS sidecar (http://localhost:9000) is unreachable'))
      .mockResolvedValue({ voiceId: 'qwen-v_aria' } as Awaited<
        ReturnType<typeof qwenVoiceMod.designQwenVoiceForCharacter>
      >);

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['aria'], modelKey: QWEN_KEY });

    const events = parseSse(res.text);
    const idle = events.find((e) => e.type === 'idle');
    /* The character must be accounted for — either designed here (this test's
       retry path succeeds) or, at minimum, never silently vanish from
       done+skipped+failures. */
    expect(idle).toBeDefined();
    expect((idle!.done as number) + (idle!.skipped as number) + (idle!.failures as unknown[]).length).toBe(1);
  });

  it('mutual exclusion: refuses to start while analysis is busy (409)', async () => {
    designLock.markAnalysisBusy(bookDir);
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['aria'], modelKey: QWEN_KEY });
    expect(res.status).toBe(409);
    designLock.clearAnalysisBusy(bookDir);
  });

  it('answers a curated 500 when the design job throws before it responds (#3711 review)', async () => {
    const { LockAcquisitionTimeoutError, LOCK_CONTENTION_REQUEST_ERROR } = await import('../workspace/file-lock.js');
    vi.spyOn(designLock, 'isAnalysisBusy').mockImplementation(() => {
      throw new LockAcquisitionTimeoutError('cast:C:/Users/real-name/books/x/.audiobook/cast.json', 10_000);
    });
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['aria'], modelKey: QWEN_KEY });
    expect(res.status).toBe(500);
    expect(res.body.error).toBe(LOCK_CONTENTION_REQUEST_ERROR);
    expect(JSON.stringify(res.body)).not.toContain('real-name');
  });

  it('bare POST with no live job replays idle and ends', async () => {
    const res = await request(app).post(`/api/books/${bookId}/cast/design`).send({});
    expect(res.status).toBe(200);
    expect(parseSse(res.text).find((e) => e.type === 'idle')).toBeTruthy();
  });
});

describe('GET /status + POST /pause', () => {
  it('status is inactive when no job is running; pause is a no-op', async () => {
    const status = await request(app).get(`/api/books/${bookId}/cast/design/status`);
    expect(status.body).toEqual({ active: false });
    const pause = await request(app).post(`/api/books/${bookId}/cast/design/pause`).send({});
    expect(pause.body).toMatchObject({ ok: true, cancelled: false });
  });
});

describe('single-design mutual exclusion', () => {
  it('the single design-voice route 409s while a bulk design is busy', async () => {
    designLock.markDesignBusy(bookDir);
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/aria/design-voice`)
      .send({ sampleVoiceId: 'v_aria', modelKey: QWEN_KEY });
    expect(res.status).toBe(409);
    designLock.clearDesignBusy(bookDir);
  });

  it('bulk design 409s while a single voice design is in progress', async () => {
    designLock.markDesignBusy(bookDir, 'single');
    try {
      const res = await request(app)
        .post(`/api/books/${bookId}/cast/design`)
        .send({ characterIds: ['aria'], modelKey: QWEN_KEY });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(/single voice design/i);
    } finally {
      designLock.clearDesignBusy(bookDir);
    }
  });
});

describe('scope + variantTasks (fs-25)', () => {
  /* Seed a character that already has a base Qwen voice — ready for variant design. */
  const charWithBase = {
    id: 'marlow',
    name: 'Marlow',
    role: 'supporting',
    color: 'sky',
    voiceId: 'v_marlow',
    voiceStyle: 'a charismatic, quick-witted young man, playful with an undercurrent of emotion',
    overrideTtsVoices: { qwen: { name: 'qwen-v_marlow' } },
  };

  /* Seed a character that has NO base Qwen voice yet. */
  const charNoBase = {
    id: 'maerin',
    name: 'Maerin',
    role: 'supporting',
    color: 'pink',
    voiceId: 'v_maerin',
    voiceStyle: 'a graceful, perceptive young woman, polished but warm',
  };

  /* #1954 — CLONED on qwen. The slot carries a `name`, so the variant branch's
     only pre-existing gate (`overrideTtsVoices?.qwen?.name` present) reads
     "base is designed, go ahead" — which is exactly how a cloned character
     reached the wrong-anchor mint. */
  const charClonedOnQwen = {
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
  };

  beforeEach(() => {
    /* Write a cast file with both variant-test characters (plus the standard
       set so the other tests keep working when they run in isolation). */
    writeBookOnDisk([...characters, charWithBase, charNoBase, charClonedOnQwen]);
  });

  /* #1954 — the variant branch gets the same clone gate the base branch has
     had since GATE 2 fix-lane-1b, and reports through the same `clonedSkips`
     channel the UI already renders ("already cloned: …"). */
  it('#1954: scope:variants skips a CLONED character instead of minting a mis-anchored variant', async () => {
    /* Each design answers its own character's mood: another's would be put on nobody (#6715). */
    const spy = vi.spyOn(qwenVoiceMod, 'designQwenVoiceForCharacter').mockImplementation(async (p) => ({
      voiceId: `qwen-v_${p.characterId}__angry`,
      url: `/voice-samples/qwen-v_${p.characterId}__angry.mp3`,
    }));

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({
        modelKey: QWEN_KEY,
        scope: 'variants',
        characterIds: [],
        variantTasks: [
          { characterId: 'lyra', emotions: ['angry'] },
          { characterId: 'marlow', emotions: ['angry'] },
        ],
      });

    expect(res.status).toBe(200);
    const events = parseSse(res.text);

    expect(
      events.some(
        (e) =>
          e.type === 'character_skipped' &&
          e.characterId === 'lyra' &&
          e.reason === 'already_cloned' &&
          e.name === 'Lyra',
      ),
    ).toBe(true);
    expect(events.some((e) => e.type === 'variant_designed' && e.characterId === 'lyra')).toBe(false);

    /* One cloned character must not block the rest of the sweep — the same
       "skip and report, don't refuse the whole run" call the base branch makes. */
    expect(events.some((e) => e.type === 'variant_designed' && e.characterId === 'marlow')).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0].characterId).toBe('marlow');

    const idle = events.find((e) => e.type === 'idle');
    expect(idle).toMatchObject({ done: 1, total: 2, skipped: 1 });
    expect(idle?.clonedSkips).toEqual([{ characterId: 'lyra', name: 'Lyra' }]);

    /* THE defect, not a proxy for it: no variant slot was written onto the
       clone. Pre-fix this held `{ name: 'qwen-v_lyra__angry' }` — a key the
       render path (which resolves a cloned qwen slot to `qwen-<libraryUuid>`)
       never looks up. */
    const lyra = readCast().characters.find((c) => c.id === 'lyra');
    expect(lyra?.overrideTtsVoices?.qwen).toEqual({
      name: 'qwen-lyra-lib-uuid',
      libraryUuid: 'lyra-lib-uuid',
      provenance: 'cloned',
    });
  });

  it('scope:variants designs the requested emotion and persists the variant slot', async () => {
    vi.spyOn(qwenVoiceMod, 'designQwenVoiceForCharacter').mockResolvedValue({
      voiceId: 'qwen-v_marlow__angry',
      url: '/voice-samples/qwen-v_marlow__angry.mp3',
    });

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({
        modelKey: QWEN_KEY,
        scope: 'variants',
        characterIds: [],
        variantTasks: [{ characterId: 'marlow', emotions: ['angry'] }],
      });

    expect(res.status).toBe(200);
    const events = parseSse(res.text);
    const variantEvent = events.find((e) => e.type === 'variant_designed');
    expect(variantEvent).toBeDefined();
    expect(variantEvent).toMatchObject({ characterId: 'marlow', emotion: 'angry' });

    const cast = readCast();
    const marlow = cast.characters.find((c) => c.id === 'marlow');
    expect(marlow?.overrideTtsVoices?.qwen?.variants?.angry).toBeDefined();
  });

  /* #3992 — the bulk variant path forks a declined, shared uuid, exactly as the
     single route does: the variant lands on the fork's key and the earlier book's
     row keeps the shared one. #4028: the real core runs (the separation is inside
     it), against the stubbed sidecar. */
  it('#3992: scope:variants on a declined row designs under a forked uuid, not the earlier book’s', async () => {
    const prequelDir = join(workspaceRoot, 'books', AUTHOR, SERIES, 'The Prequel');
    try {
      const shared = { ...charWithBase, voiceUuid: 'u_marlow_shared' };
      writeBookOnDisk([...characters, { ...shared, declinedVoiceFrom: ['prequel-id'] }]);
      mkdirSync(join(prequelDir, '.audiobook'), { recursive: true });
      writeFileSync(
        join(prequelDir, '.audiobook', 'state.json'),
        JSON.stringify({
          bookId: 'prequel-id',
          manuscriptId: 'm_prequel',
          title: 'The Prequel',
          author: AUTHOR,
          series: SERIES,
          seriesPosition: 0,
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
      writeFileSync(
        join(prequelDir, '.audiobook', 'cast.json'),
        JSON.stringify({ characters: [{ ...shared }] }),
      );
      const res = await request(app)
        .post(`/api/books/${bookId}/cast/design`)
        .send({
          modelKey: QWEN_KEY,
          scope: 'variants',
          characterIds: [],
          variantTasks: [{ characterId: 'marlow', emotions: ['angry'] }],
        });
      expect(res.status).toBe(200);

      const designedUuid = charById('marlow')?.voiceUuid;
      expect(designedUuid).toBeTruthy();
      expect(designedUuid).not.toBe('u_marlow_shared');
      const variant = parseSse(res.text).find((e) => e.type === 'variant_designed');
      expect(variant?.voiceId).toBe(`qwen-${designedUuid}__angry`);
      const prequel = JSON.parse(readFileSync(join(prequelDir, '.audiobook', 'cast.json'), 'utf8'));
      expect(prequel.characters[0].voiceUuid).toBe('u_marlow_shared');
    } finally {
      rmSync(prequelDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  /* #4040 — a variant designed against an earlier base (its `baseRev` ≠ the base's
     current `rev`) is stale, i.e. not designed: the full-cast sweep re-mints it.
     A current one is skipped. Drives the "already designed" check in the variants
     branch; the stale-marking itself lives in workspace/variant-base-rev.ts. */
  describe('#4040: stale variants in the full-cast sweep', () => {
    const seedVariant = (uuid: string, baseRev: string, variantBaseRev: string) => {
      const dir = join(workspaceRoot, 'voices', 'qwen');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `qwen-${uuid}.json`), JSON.stringify({ rev: baseRev }));
      writeFileSync(join(dir, `qwen-${uuid}__angry.json`), JSON.stringify({ baseRev: variantBaseRev }));
      writeBookOnDisk([
        ...characters,
        {
          ...charWithBase,
          voiceUuid: uuid,
          overrideTtsVoices: {
            qwen: { name: `qwen-${uuid}`, variants: { angry: { name: `qwen-${uuid}__angry` } } },
          },
        },
      ]);
    };
    const runVariants = () =>
      request(app)
        .post(`/api/books/${bookId}/cast/design`)
        .send({
          modelKey: QWEN_KEY,
          scope: 'variants',
          characterIds: [],
          variantTasks: [{ characterId: 'marlow', emotions: ['angry'] }],
        });

    it('re-designs a variant whose baseRev no longer matches the base rev', async () => {
      seedVariant('u_stale4040', 'rev-new', 'rev-old');
      const spy = vi.spyOn(qwenVoiceMod, 'designQwenVoiceForCharacter').mockResolvedValue({
        voiceId: 'qwen-u_stale4040__angry',
        url: '/voice-samples/qwen-u_stale4040__angry.mp3',
      });

      const res = await runVariants();

      expect(res.status).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][0].characterId).toBe('marlow');
      expect(parseSse(res.text).some((e) => e.type === 'variant_designed' && e.characterId === 'marlow')).toBe(true);
    });

    it('control: skips a variant whose baseRev matches the base rev', async () => {
      seedVariant('u_current4040', 'rev-same', 'rev-same');
      const spy = vi.spyOn(qwenVoiceMod, 'designQwenVoiceForCharacter').mockResolvedValue({
        voiceId: 'qwen-u_current4040__angry',
        url: '/voice-samples/qwen-u_current4040__angry.mp3',
      });

      const res = await runVariants();

      expect(res.status).toBe(200);
      expect(spy).not.toHaveBeenCalled();
      expect(parseSse(res.text).some((e) => e.type === 'character_skipped' && e.characterId === 'marlow')).toBe(true);
    });
  });

  it('scope:variants skips a variant whose base voice is missing', async () => {
    const spy = vi.spyOn(qwenVoiceMod, 'designQwenVoiceForCharacter').mockResolvedValue({
      voiceId: 'qwen-v_maerin__angry',
      url: '/voice-samples/qwen-v_maerin__angry.mp3',
    });

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({
        modelKey: QWEN_KEY,
        scope: 'variants',
        characterIds: [],
        variantTasks: [{ characterId: 'maerin', emotions: ['angry'] }],
      });

    expect(res.status).toBe(200);
    const events = parseSse(res.text);
    expect(events.some((e) => e.type === 'character_skipped' && e.characterId === 'maerin')).toBe(true);
    expect(events.some((e) => e.type === 'variant_designed')).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  it('marks variant_designed viaFallback when the mint fell back', async () => {
    vi.spyOn(qwenVoiceMod, 'designQwenVoiceForCharacter').mockResolvedValue({
      voiceId: 'qwen-v_marlow__angry',
      url: '/u',
      fellBackToDesignVoice: true,
      fallbackReason: 'not-installed',
    });

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({
        modelKey: QWEN_KEY,
        scope: 'variants',
        characterIds: [],
        variantTasks: [{ characterId: 'marlow', emotions: ['angry'] }],
      });

    expect(res.status).toBe(200);
    const events = parseSse(res.text);
    const ev = events.find((e) => e.type === 'variant_designed');
    expect(ev).toBeDefined();
    expect(ev).toMatchObject({ viaFallback: true, fallbackReason: 'not-installed' });
  });

  it('variant_designed without fallback does NOT include viaFallback/fallbackReason fields', async () => {
    vi.spyOn(qwenVoiceMod, 'designQwenVoiceForCharacter').mockResolvedValue({
      voiceId: 'qwen-v_marlow__angry',
      url: '/u',
    });

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({
        modelKey: QWEN_KEY,
        scope: 'variants',
        characterIds: [],
        variantTasks: [{ characterId: 'marlow', emotions: ['angry'] }],
      });

    expect(res.status).toBe(200);
    const events = parseSse(res.text);
    const ev = events.find((e) => e.type === 'variant_designed');
    expect(ev).toBeDefined();
    expect(ev).not.toHaveProperty('viaFallback');
    expect(ev).not.toHaveProperty('fallbackReason');
  });

  describe('variant path: series-wide clone veto (#2006 Task 8)', () => {
    const SIBLING_BOOK = 'The Salt Line';
    let siblingBookDir: string;

    function writeVariantSiblingBookOnDisk(chars: object[]) {
      siblingBookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, SIBLING_BOOK);
      mkdirSync(join(siblingBookDir, '.audiobook'), { recursive: true });
      writeFileSync(
        join(siblingBookDir, '.audiobook', 'state.json'),
        JSON.stringify({
          bookId: `sibling_${bookId}`,
          manuscriptId: `m_sibling_${bookId}`,
          title: SIBLING_BOOK,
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
      writeFileSync(join(siblingBookDir, 'manuscript.txt'), 'placeholder');
      writeFileSync(join(siblingBookDir, '.audiobook', 'cast.json'), JSON.stringify({ characters: chars }));
    }

    beforeEach(() => {
      writeBookOnDisk([
        ...characters,
        charWithBase,
        charNoBase,
        charClonedOnQwen,
        {
          id: 'quill',
          name: 'Quill',
          role: 'supporting',
          color: 'moss',
          voiceId: 'v_quill',
          voiceUuid: 'v_quill',
          voiceStyle: 'a dry, watchful older woman',
          overrideTtsVoices: { qwen: { name: 'qwen-v_quill' } },
        },
      ]);
      writeVariantSiblingBookOnDisk([
        {
          id: 'quill-sibling',
          name: 'Quill Sibling',
          voiceId: 'v_quill',
          ttsEngine: 'coqui',
          overrideTtsVoices: {
            coqui: { name: 'xtts-quill-uuid', libraryUuid: 'quill-uuid', provenance: 'cloned' },
          },
        },
      ]);
    });

    afterEach(() => {
      if (siblingBookDir) rmSync(siblingBookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    it('variant upfront: a series-wide clone (sibling book) is reported before any GPU call, not after', async () => {
      const spy = vi.spyOn(qwenVoiceMod, 'designQwenVoiceForCharacter');

      const res = await request(app)
        .post(`/api/books/${bookId}/cast/design`)
        .send({
          modelKey: QWEN_KEY,
          scope: 'variants',
          characterIds: [],
          variantTasks: [{ characterId: 'quill', emotions: ['angry'] }],
        });

      expect(res.status).toBe(200);
      const events = parseSse(res.text);
      expect(
        events.some(
          (e) =>
            e.type === 'character_skipped' &&
            e.characterId === 'quill' &&
            e.reason === 'already_cloned',
        ),
      ).toBe(true);
      expect(events.some((e) => e.type === 'variant_designed' && e.characterId === 'quill')).toBe(false);
      expect(spy).not.toHaveBeenCalled();
    });

    it('variant write-time: persistEmotionVariant resolving skippedClone reports through the same clonedSkips channel', async () => {
      vi.spyOn(qwenVoiceMod, 'designQwenVoiceForCharacter').mockResolvedValue({
        voiceId: 'qwen-v_marlow__angry',
        url: '/voice-samples/qwen-v_marlow__angry.mp3',
      });
      vi.spyOn(qwenVoiceMod, 'persistEmotionVariant').mockResolvedValueOnce('skippedClone');

      const res = await request(app)
        .post(`/api/books/${bookId}/cast/design`)
        .send({
          modelKey: QWEN_KEY,
          scope: 'variants',
          characterIds: [],
          variantTasks: [{ characterId: 'marlow', emotions: ['angry'] }],
        });

      expect(res.status).toBe(200);
      const events = parseSse(res.text);
      expect(
        events.some(
          (e) =>
            e.type === 'character_skipped' &&
            e.characterId === 'marlow' &&
            e.reason === 'already_cloned',
        ),
      ).toBe(true);
      expect(events.some((e) => e.type === 'variant_designed' && e.characterId === 'marlow')).toBe(false);
      const idle = events.find((e) => e.type === 'idle');
      expect(idle?.clonedSkips).toContainEqual({ characterId: 'marlow', name: 'Marlow' });
    });
  });

  it('scope:both designs base then its variants in order for one character', async () => {
    /* maerin has no base yet — scope:both should design the base first, then the variant. */
    const designedIds: string[] = [];
    vi.spyOn(qwenVoiceMod, 'designQwenVoiceForCharacter').mockImplementation(
      async (p) => {
        const id = p.emotion ? `qwen-v_maerin__${p.emotion}` : 'qwen-v_maerin';
        designedIds.push(id);
        /* Simulate a base voice being persisted so the variant skip-check passes. */
        if (!p.emotion) {
          /* Manually write the base into cast.json so the variant freshness check
             sees it (mirrors what applyOverrideToCastFiles would do). */
          const cast = readCast();
          const ch = cast.characters.find((c) => c.id === 'maerin');
          if (ch) {
            ch.overrideTtsVoices = { ...(ch.overrideTtsVoices ?? {}), qwen: { name: 'qwen-v_maerin' } };
            writeFileSync(
              join(bookDir, '.audiobook', 'cast.json'),
              JSON.stringify(cast),
            );
          }
        }
        return { voiceId: id, url: `/voice-samples/${id}.mp3` };
      },
    );

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({
        modelKey: QWEN_KEY,
        scope: 'both',
        characterIds: ['maerin'],
        variantTasks: [{ characterId: 'maerin', emotions: ['whisper'] }],
      });

    expect(res.status).toBe(200);
    const events = parseSse(res.text);

    const baseIdx = events.findIndex((e) => e.type === 'character_designed' && e.characterId === 'maerin');
    const variantIdx = events.findIndex((e) => e.type === 'variant_designed' && e.characterId === 'maerin');
    expect(baseIdx).toBeGreaterThanOrEqual(0);
    expect(variantIdx).toBeGreaterThanOrEqual(0);
    expect(baseIdx).toBeLessThan(variantIdx);
  });
});

// ── Task 9: persona pre-pass ────────────────────────────────────────────────
describe('cast-design persona pre-pass', () => {
  /* Each test imports the modules under test dynamically so vi.spyOn can
     intercept the cross-module calls.  We reuse the shared `job`-construction
     infrastructure by driving the full HTTP POST but with all heavy dependencies
     mocked at the module level. */

  afterEach(() => {
    vi.restoreAllMocks();
    // Clear all mock call counts so spies in later tests don't inherit accumulated
    // history from the shared module-level vi.fn() mocks (vi.restoreAllMocks resets
    // implementations but not call counts; vi.clearAllMocks resets counts).
    vi.clearAllMocks();
    // Reset the hoisted mock return values to defaults so tests are fully isolated.
    personaSharesGpuMock.mockReturnValue(false);
    personaMock.mockReset();
    personaMock.mockResolvedValue('a bright, quick-witted teenage boy');
  });

  it('local: all personas generated before the first designQwenVoiceForCharacter; variants skipped', async () => {
    // Use the hoisted mock directly — avoids spy ordering issues between tests.
    personaSharesGpuMock.mockReturnValue(true);

    const plan = await import('../tts/persona-gpu-plan.js');
    vi.spyOn(plan, 'preparePersonaBatch').mockResolvedValue({ onCpu: false, keepAlive: '5m' });

    const vs = await import('../analyzer/voice-style.js');
    const callOrder: string[] = [];
    vi.spyOn(vs, 'generateVoiceStylePersona').mockImplementation(async (c: any) => {
      callOrder.push(`persona:${c.id}`);
      return 'A persona.';
    });

    const qwen = await import('./qwen-voice.js');
    vi.spyOn(qwen, 'designQwenVoiceForCharacter').mockImplementation(async (a: any) => {
      callOrder.push(`design:${a.characterId}`);
      return { voiceId: `qwen-${a.characterId}`, url: `/v/${a.characterId}.mp3` };
    });

    /* Two base tasks + one variant-only character.
       We send: aria (base, has voiceStyle → idempotent skip in pre-pass),
       hart (base, no voiceStyle → persona needed), and a variant task for aria
       (emotion: 'angry').  Scope 'both' produces tasks: [base:aria, base:hart,
       variant:aria@angry].  Pre-pass baseIds = ['aria','hart'].  aria already
       has voiceStyle → skipped in the pre-pass (idempotent).  hart has none →
       persona generated.  The design loop runs after. */
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({
        modelKey: QWEN_KEY,
        scope: 'both',
        characterIds: ['aria', 'hart'],
        variantTasks: [{ characterId: 'aria', emotions: ['angry'] }],
      });

    expect(res.status).toBe(200);

    // preparePersonaBatch must have been called exactly once (one GPU decision for the whole batch)
    expect(plan.preparePersonaBatch).toHaveBeenCalledTimes(1);

    // hart (no voiceStyle) must have got a persona call; aria (has voiceStyle) must not
    expect(callOrder.filter((s) => s.startsWith('persona:'))).toContain('persona:hart');
    expect(callOrder.filter((s) => s.startsWith('persona:'))).not.toContain('persona:aria');

    // ALL persona calls must appear BEFORE the FIRST design call
    const firstDesignIdx = callOrder.findIndex((s) => s.startsWith('design:'));
    const lastPersonaIdx = [...callOrder].reverse().findIndex((s) => s.startsWith('persona:'));
    const lastPersonaPos = lastPersonaIdx === -1 ? -1 : callOrder.length - 1 - lastPersonaIdx;
    if (firstDesignIdx !== -1 && lastPersonaPos !== -1) {
      expect(lastPersonaPos).toBeLessThan(firstDesignIdx);
    }

    // variant-only task (aria@angry) must NOT trigger a pre-pass persona call
    // (pre-pass is base-tasks-only; variants are filtered out)
    expect(callOrder.filter((s) => s === 'persona:aria')).toHaveLength(0);
  });

  it('busy box: preparePersonaBatch returns CPU args, threaded into persona calls', async () => {
    personaSharesGpuMock.mockReturnValue(true);

    const plan = await import('../tts/persona-gpu-plan.js');
    vi.spyOn(plan, 'preparePersonaBatch').mockResolvedValue({ onCpu: true, keepAlive: 0 });

    const vs = await import('../analyzer/voice-style.js');
    const genSpy = vi.spyOn(vs, 'generateVoiceStylePersona').mockResolvedValue('A persona.');

    const qwen = await import('./qwen-voice.js');
    vi.spyOn(qwen, 'designQwenVoiceForCharacter').mockResolvedValue({
      voiceId: 'qwen-hart',
      url: '/v/hart.mp3',
    });

    /* hart has no voiceStyle, so it gets a persona call; the CPU args must be forwarded. */
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ modelKey: QWEN_KEY, characterIds: ['hart'] });

    expect(res.status).toBe(200);

    // generateVoiceStylePersona must have been called with the CPU plan args from preparePersonaBatch
    expect(genSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'hart' }),
      { onCpu: true, keepAlive: 0, signal: expect.any(AbortSignal) },
      { engine: 'gemini', model: 'test-model' },
    );

    // design must still run (pre-pass does not abort the design)
    const events = parseSse(res.text);
    expect(events.some((e) => e.type === 'character_designed' && e.characterId === 'hart')).toBe(true);
  });

  it('no shared GPU (gemini, or an endpoint on no card): pre-pass returns early — preparePersonaBatch NOT called', async () => {
    // personaSharesGpuMock is already reset to false by afterEach; make it explicit.
    personaSharesGpuMock.mockReturnValue(false);

    const plan = await import('../tts/persona-gpu-plan.js');
    // Wrap the module-level mock in a fresh spy so we can count calls in THIS test only.
    const prepSpy = vi.spyOn(plan, 'preparePersonaBatch').mockResolvedValue({ onCpu: false, keepAlive: 0 });

    const qwen = await import('./qwen-voice.js');
    vi.spyOn(qwen, 'designQwenVoiceForCharacter').mockResolvedValue({
      voiceId: 'qwen-v_aria',
      url: '/v/aria.mp3',
    });

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ modelKey: QWEN_KEY, characterIds: ['aria'] });

    expect(res.status).toBe(200);
    // personaSharesGpu() is false → pre-pass returns immediately.
    // preparePersonaBatch must NOT have been called at all by the pre-pass.
    expect(prepSpy).not.toHaveBeenCalled();
    // personaSharesGpuMock must have been called (confirms the guard ran)
    expect(personaSharesGpuMock).toHaveBeenCalled();
  });

  it('heartbeat is emitted during pre-pass before the first character_designed event', async () => {
    /* Verify the setInterval inside runPersonaPrePass fires a { type: 'heartbeat' }
       event before any design work begins.

       Strategy: hold generateVoiceStylePersona pending behind a deferred promise so
       the pre-pass is "stuck" while we advance fake timers past PERSONA_HEARTBEAT_MS
       (6 000 ms), then release the promise and let the run complete.  We capture
       all SSE events from the response body and assert the heartbeat appears before
       the first character_designed event.

       supertest buffers the full SSE body after res.end(), so we need the run to
       complete before asserting order.  The sequence is:
         1. POST starts, pre-pass begins, persona promise pends.
         2. We advance fake timers by 6 000 ms → heartbeat fires.
         3. Release the persona promise → pre-pass finishes → design loop runs →
            character_designed fires → idle → response ends.
       Because supertest awaits the full response, we interleave step 2 inside
       the persona mock (the mock is called during the await of the POST, so we
       advance timers from within the mock implementation). */
    personaSharesGpuMock.mockReturnValue(true);

    const plan = await import('../tts/persona-gpu-plan.js');
    vi.spyOn(plan, 'preparePersonaBatch').mockResolvedValue({ onCpu: false, keepAlive: '5m' });

    /* Only the heartbeat's interval: a design's own short waits (#6665) stay real. */
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });

    const vs = await import('../analyzer/voice-style.js');
    vi.spyOn(vs, 'generateVoiceStylePersona').mockImplementation(async () => {
      // Advance timers past PERSONA_HEARTBEAT_MS while the pre-pass is mid-flight.
      await vi.advanceTimersByTimeAsync(7000);
      return 'A persona.';
    });

    const qwen = await import('./qwen-voice.js');
    vi.spyOn(qwen, 'designQwenVoiceForCharacter').mockResolvedValue({
      voiceId: 'qwen-hart',
      url: '/v/hart.mp3',
    });

    // Run with hart (no voiceStyle → triggers pre-pass persona call).
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ modelKey: QWEN_KEY, characterIds: ['hart'] });

    vi.useRealTimers();

    expect(res.status).toBe(200);
    const events = parseSse(res.text);

    // There must be at least one heartbeat event.
    const heartbeatIdx = events.findIndex((e) => e.type === 'heartbeat');
    expect(heartbeatIdx).toBeGreaterThanOrEqual(0);

    // The heartbeat must come BEFORE the first character_designed event.
    const designedIdx = events.findIndex((e) => e.type === 'character_designed');
    expect(designedIdx).toBeGreaterThanOrEqual(0);
    expect(heartbeatIdx).toBeLessThan(designedIdx);
  });

  it('abort mid-pre-pass (signal.aborted) stops the loop before designQwenVoiceForCharacter runs', async () => {
    /* Verify the `if (job.controller.signal.aborted) return;` guard at the top of
       the per-character loop in runPersonaPrePass.

       The AbortController lives on the internal DesignJob which is unreachable from
       test code directly.  We trigger the abort by hitting the pause endpoint from
       inside the generateVoiceStylePersona mock — the mock is called while the HTTP
       request is still in flight (supertest hasn't received res.end() yet), and the
       pause endpoint calls job.controller.abort() synchronously.  After the mock
       returns, the pre-pass loop checks signal.aborted and exits — so
       designQwenVoiceForCharacter must never be called. */
    personaSharesGpuMock.mockReturnValue(true);

    const plan = await import('../tts/persona-gpu-plan.js');
    vi.spyOn(plan, 'preparePersonaBatch').mockResolvedValue({ onCpu: false, keepAlive: '5m' });

    const vs = await import('../analyzer/voice-style.js');
    vi.spyOn(vs, 'generateVoiceStylePersona').mockImplementation(async () => {
      // Abort the running job via the pause endpoint while we are inside the pre-pass.
      await request(app).post(`/api/books/${bookId}/cast/design/pause`).send({});
      return 'A persona.';
    });

    const qwen = await import('./qwen-voice.js');
    const designSpy = vi.spyOn(qwen, 'designQwenVoiceForCharacter').mockResolvedValue({
      voiceId: 'qwen-hart',
      url: '/v/hart.mp3',
    });

    // Use two persona-less characters so there is a second iteration that would
    // run IF the abort guard were missing.
    const extraChar2 = { id: 'orin', name: 'Orin', role: 'supporting', color: 'green', voiceUuid: 'orin' };
    writeBookOnDisk([...characters, extraChar2]);

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ modelKey: QWEN_KEY, characterIds: ['hart', 'orin'] });

    expect(res.status).toBe(200);

    // The design loop must never have been entered.
    expect(designSpy).not.toHaveBeenCalled();

    const events = parseSse(res.text);
    // The job should end (idle or error) — not hang.
    expect(events.some((e) => e.type === 'idle' || e.type === 'error')).toBe(true);

    // Restore cast.json for subsequent tests.
    writeBookOnDisk(characters);
  });

  it('I1/I2 skip guard: LOCAL pre-pass failure does NOT retry in design loop (no un-evicted OOM call)', async () => {
    /* Locks the OOM seam (plan-108): when the pre-pass's generateVoiceStylePersona
       throws a non-LocalUnreachableError for character A (e.g. empty persona), the
       design loop must NOT call generateVoiceStylePersona or designQwenVoiceForCharacter
       for A a second time.  Character B (whose pre-pass succeeds) must still be designed.

       Assertions:
         - generateVoiceStylePersona called ONCE total (pre-pass only for A; B has a
           voiceStyle so the pre-pass skips it idempotently — total = 1 call for A).
         - designQwenVoiceForCharacter NOT called for A (skip guard prevents the retry).
         - designQwenVoiceForCharacter IS called for B (the healthy path is unaffected). */
    personaSharesGpuMock.mockReturnValue(true);

    const plan = await import('../tts/persona-gpu-plan.js');
    vi.spyOn(plan, 'preparePersonaBatch').mockResolvedValue({ onCpu: false, keepAlive: '5m' });

    // hart (no voiceStyle) will be character A — pre-pass throws a transient error.
    // aria (has voiceStyle) will be character B — pre-pass skips (idempotent), design runs.
    const vs = await import('../analyzer/voice-style.js');
    vi.spyOn(vs, 'generateVoiceStylePersona').mockImplementation(async (c: any) => {
      if (c.id === 'hart') throw new Error('empty persona'); // non-LocalUnreachableError
      return 'A persona.'; // should never be called for aria (has voiceStyle)
    });

    const qwen = await import('./qwen-voice.js');
    const designSpy = vi.spyOn(qwen, 'designQwenVoiceForCharacter').mockResolvedValue({
      voiceId: 'qwen-v_aria',
      url: '/v/aria.mp3',
    });

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ modelKey: QWEN_KEY, characterIds: ['hart', 'aria'] });

    expect(res.status).toBe(200);

    // generateVoiceStylePersona must have been called exactly ONCE (for hart in pre-pass only).
    // The design loop must NOT retry hart — that would be the OOM call.
    const personaCalls = (vs.generateVoiceStylePersona as ReturnType<typeof vi.fn>).mock.calls;
    expect(personaCalls).toHaveLength(1);
    expect((personaCalls[0][0] as any).id).toBe('hart');

    // designQwenVoiceForCharacter must NOT have been called for hart (skipped by guard).
    const designCalls = designSpy.mock.calls;
    const hartDesign = designCalls.filter((c) => (c[0] as any).characterId === 'hart');
    expect(hartDesign).toHaveLength(0);

    // designQwenVoiceForCharacter MUST have been called for aria (healthy path unaffected).
    const ariaDesign = designCalls.filter((c) => (c[0] as any).characterId === 'aria');
    expect(ariaDesign.length).toBeGreaterThanOrEqual(1);

    const events = parseSse(res.text);
    // hart must appear in failures (recorded by the pre-pass), aria must be designed.
    const idle = events.find((e) => e.type === 'idle');
    expect(idle?.failures?.some((f: any) => f.characterId === 'hart')).toBe(true);
    expect(events.some((e) => e.type === 'character_designed' && e.characterId === 'aria')).toBe(true);
  });

  it('LocalUnreachableError in pre-pass propagates and stops designs; heartbeat interval is cleared', async () => {
    /* This test covers two contracts from the brief:
       1. A LocalUnreachableError in generateVoiceStylePersona propagates wholesale
          (the job ends with an error event, no character_designed fires).
       2. By implication the finally{clearInterval(beat)} guard runs (no leaked
          timer — we can't directly assert that, but the test exercises the path). */
    personaSharesGpuMock.mockReturnValue(true);

    const plan = await import('../tts/persona-gpu-plan.js');
    vi.spyOn(plan, 'preparePersonaBatch').mockResolvedValue({ onCpu: false, keepAlive: '5m' });

    const vs = await import('../analyzer/voice-style.js');
    const { LocalUnreachableError } = await import('../analyzer/ollama.js');
    vi.spyOn(vs, 'generateVoiceStylePersona').mockRejectedValue(
      new LocalUnreachableError('Ollama is down'),
    );

    const qwen = await import('./qwen-voice.js');
    const designSpy = vi.spyOn(qwen, 'designQwenVoiceForCharacter').mockResolvedValue({
      voiceId: 'qwen-hart',
      url: '/v/hart.mp3',
    });

    // Use two persona-less characters to ensure a real pre-pass runs.
    const extraChar = { id: 'nova', name: 'Nova', role: 'supporting', color: 'blue', voiceUuid: 'nova' };
    writeBookOnDisk([...characters, extraChar]);

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ modelKey: QWEN_KEY, characterIds: ['hart', 'nova'] });

    expect(res.status).toBe(200);
    const events = parseSse(res.text);

    // LocalUnreachableError must propagate → the job ends with an error event.
    const errorEvent = events.find((e) => e.type === 'error');
    expect(errorEvent).toBeDefined();

    // No design must have run (the pre-pass threw before the design loop could start).
    expect(designSpy).not.toHaveBeenCalled();

    // Restore the cast.json for subsequent tests.
    writeBookOnDisk(characters);
  });

  it('an endpoint unreachable error in the pre-pass ends the job wholesale, like Ollama\'s', async () => {
    /* #3084 W4 — AnalyzerUnreachableError from any transport (LocalUnreachableError is its Ollama
       subclass) would fail every remaining character identically: one terminal error, no designs. */
    personaSharesGpuMock.mockReturnValue(true);

    const plan = await import('../tts/persona-gpu-plan.js');
    vi.spyOn(plan, 'preparePersonaBatch').mockResolvedValue({ onCpu: false, keepAlive: 0 });

    const vs = await import('../analyzer/voice-style.js');
    const { AnalyzerUnreachableError } = await import('../analyzer/errors.js');
    vi.spyOn(vs, 'generateVoiceStylePersona').mockRejectedValue(
      new AnalyzerUnreachableError('Endpoint Lab at http://127.0.0.1:18080 is unreachable', 'openai'),
    );

    const qwen = await import('./qwen-voice.js');
    const designSpy = vi.spyOn(qwen, 'designQwenVoiceForCharacter').mockResolvedValue({
      voiceId: 'qwen-hart',
      url: '/v/hart.mp3',
    });

    const extraChar = { id: 'nova', name: 'Nova', role: 'supporting', color: 'blue', voiceUuid: 'nova' };
    writeBookOnDisk([...characters, extraChar]);

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ modelKey: QWEN_KEY, characterIds: ['hart', 'nova'] });

    expect(res.status).toBe(200);
    const events = parseSse(res.text);
    const errorEvent = events.find((e) => e.type === 'error');
    expect(errorEvent?.message).toContain('Endpoint Lab at http://127.0.0.1:18080 is unreachable');
    expect(events.some((e) => e.type === 'character_failed')).toBe(false);
    expect(designSpy).not.toHaveBeenCalled();

    writeBookOnDisk(characters);
  });

  it.each<[string, string, () => Promise<Error>]>([
    ['AnalyzerEndpointMissingError', 'analyzer-endpoint-missing', async () => {
      const { AnalyzerEndpointMissingError } = await import('../analyzer/errors.js');
      return new AnalyzerEndpointMissingError('lab', 'persona');
    }],
    ['AnalyzerKeyOriginError', 'auth', async () => {
      const { AnalyzerKeyOriginError } = await import('../analyzer/errors.js');
      return new AnalyzerKeyOriginError('lab', 'Lab');
    }],
    ['AnalyzerHttpError 401', 'auth', async () => {
      const { AnalyzerHttpError } = await import('../analyzer/errors.js');
      return new AnalyzerHttpError('openai', 401, 'invalid api key', 'Endpoint qwen3 returned 401: invalid api key');
    }],
    ['AnalyzerHttpError 403', 'auth', async () => {
      const { AnalyzerHttpError } = await import('../analyzer/errors.js');
      return new AnalyzerHttpError('openai', 403, 'forbidden', 'Endpoint qwen3 returned 403: forbidden');
    }],
    /* Owner decision B2: Google's OpenAI-compatible endpoint answers a bad key with a 400 whose body matches
       GEMINI_KEY_REJECTED; the taxonomy codes it `auth`, so it is a whole-job error too. */
    ['AnalyzerHttpError 400 (Google rejected the key)', 'auth', async () => {
      const { AnalyzerHttpError } = await import('../analyzer/errors.js');
      return new AnalyzerHttpError('openai', 400, 'API key not valid. Please pass a valid API key. [API_KEY_INVALID]', 'Endpoint qwen3 returned 400: API_KEY_INVALID');
    }],
    ['AnalyzerTimeoutError', 'analyzer-timeout', async () => {
      const { AnalyzerTimeoutError } = await import('../analyzer/errors.js');
      return new AnalyzerTimeoutError('openai', 'qwen3', 1_800_000, 'ceiling');
    }],
    /* The error the Ollama persona transport throws when its free-text budget expires on a connected but
       silent daemon (ollama-timeout.test.ts pins the transport side). */
    ['AnalyzerTimeoutError (local Ollama persona budget)', 'analyzer-timeout', async () => {
      const { AnalyzerTimeoutError } = await import('../analyzer/errors.js');
      return new AnalyzerTimeoutError('ollama', 'qwen3.5:9b', 600_000, 'ceiling');
    }],
  ])('a %s in the pre-pass ends the job once (code %s) instead of failing every character', async (_name, code, makeErr) => {
    personaSharesGpuMock.mockReturnValue(true);

    const plan = await import('../tts/persona-gpu-plan.js');
    vi.spyOn(plan, 'preparePersonaBatch').mockResolvedValue({ onCpu: false, keepAlive: 0 });

    const vs = await import('../analyzer/voice-style.js');
    const err = await makeErr();
    vi.spyOn(vs, 'generateVoiceStylePersona').mockRejectedValue(err);

    const qwen = await import('./qwen-voice.js');
    const designSpy = vi.spyOn(qwen, 'designQwenVoiceForCharacter').mockResolvedValue({
      voiceId: 'qwen-hart',
      url: '/v/hart.mp3',
    });

    const extraChar = { id: 'nova', name: 'Nova', role: 'supporting', color: 'blue', voiceUuid: 'nova' };
    writeBookOnDisk([...characters, extraChar]);

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ modelKey: QWEN_KEY, characterIds: ['hart', 'nova'] });

    const events = parseSse(res.text);
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(events.find((e) => e.type === 'error')?.code).toBe(code);
    expect(events.some((e) => e.type === 'character_failed')).toBe(false);
    expect(events.some((e) => e.type === 'idle')).toBe(false);
    expect(designSpy).not.toHaveBeenCalled();

    writeBookOnDisk(characters);
  });

  it('a stored persona reasoning level no longer offered ends the design job once (#3084 wave 5, P17)', async () => {
    personaSharesGpuMock.mockReturnValue(true);

    const plan = await import('../tts/persona-gpu-plan.js');
    vi.spyOn(plan, 'preparePersonaBatch').mockResolvedValue({ onCpu: false, keepAlive: 0 });

    const vs = await import('../analyzer/voice-style.js');
    const { AnalyzerReasoningUnavailableError } = await import('../analyzer/errors.js');
    vi.spyOn(vs, 'generateVoiceStylePersona').mockRejectedValue(
      new AnalyzerReasoningUnavailableError('qwen3.5:9b', 'low', 'local'),
    );

    const qwen = await import('./qwen-voice.js');
    const designSpy = vi.spyOn(qwen, 'designQwenVoiceForCharacter').mockResolvedValue({ voiceId: 'qwen-hart', url: '/v/hart.mp3' });

    const extraChar = { id: 'nova', name: 'Nova', role: 'supporting', color: 'blue', voiceUuid: 'nova' };
    writeBookOnDisk([...characters, extraChar]);

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ modelKey: QWEN_KEY, characterIds: ['hart', 'nova'] });

    const events = parseSse(res.text);
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(events.some((e) => e.type === 'character_failed')).toBe(false);
    expect(designSpy).not.toHaveBeenCalled();

    writeBookOnDisk(characters);
  });

  it('a Test-rejected persona reasoning level ends the design job once (5.4-D1)', async () => {
    personaSharesGpuMock.mockReturnValue(true);

    const plan = await import('../tts/persona-gpu-plan.js');
    vi.spyOn(plan, 'preparePersonaBatch').mockResolvedValue({ onCpu: false, keepAlive: 0 });

    const vs = await import('../analyzer/voice-style.js');
    const { AnalyzerCapabilityRejectedError } = await import('../analyzer/errors.js');
    vi.spyOn(vs, 'generateVoiceStylePersona').mockRejectedValue(
      new AnalyzerCapabilityRejectedError('qwen3.5:9b', 'reasoning', 'on', '2026-09-11T10:00:00.000Z'),
    );

    const qwen = await import('./qwen-voice.js');
    const designSpy = vi.spyOn(qwen, 'designQwenVoiceForCharacter').mockResolvedValue({ voiceId: 'qwen-hart', url: '/v/hart.mp3' });

    const extraChar = { id: 'nova', name: 'Nova', role: 'supporting', color: 'blue', voiceUuid: 'nova' };
    writeBookOnDisk([...characters, extraChar]);

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ modelKey: QWEN_KEY, characterIds: ['hart', 'nova'] });

    const events = parseSse(res.text);
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(events.some((e) => e.type === 'character_failed')).toBe(false);
    expect(designSpy).not.toHaveBeenCalled();

    writeBookOnDisk(characters);
  });

  it('a non-auth HTTP error (500) in the pre-pass stays a per-character failure', async () => {
    personaSharesGpuMock.mockReturnValue(true);

    const plan = await import('../tts/persona-gpu-plan.js');
    vi.spyOn(plan, 'preparePersonaBatch').mockResolvedValue({ onCpu: false, keepAlive: 0 });

    const vs = await import('../analyzer/voice-style.js');
    const { AnalyzerHttpError } = await import('../analyzer/errors.js');
    vi.spyOn(vs, 'generateVoiceStylePersona').mockRejectedValue(
      new AnalyzerHttpError('openai', 500, 'boom', 'Endpoint qwen3 returned 500: boom'),
    );

    const qwen = await import('./qwen-voice.js');
    vi.spyOn(qwen, 'designQwenVoiceForCharacter').mockResolvedValue({ voiceId: 'qwen-hart', url: '/v/hart.mp3' });

    const extraChar = { id: 'nova', name: 'Nova', role: 'supporting', color: 'blue', voiceUuid: 'nova' };
    writeBookOnDisk([...characters, extraChar]);

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ modelKey: QWEN_KEY, characterIds: ['hart', 'nova'] });

    const events = parseSse(res.text);
    expect(events.filter((e) => e.type === 'character_failed')).toHaveLength(2);
    expect(events.some((e) => e.type === 'error')).toBe(false);

    writeBookOnDisk(characters);
  });

  it('the pre-pass hands the job abort signal to each persona call; a pause mid-call records no failure', async () => {
    /* #3084 W4 — with Task 4.5's real-HTTP proof (`aborting the caller signal aborts an in-flight
       endpoint persona call`), this shows pausing a design job cancels an in-flight persona request. */
    personaSharesGpuMock.mockReturnValue(true);

    const plan = await import('../tts/persona-gpu-plan.js');
    vi.spyOn(plan, 'preparePersonaBatch').mockResolvedValue({ onCpu: false, keepAlive: 0 });

    const vs = await import('../analyzer/voice-style.js');
    const { AnalysisAbortedError } = await import('../analyzer/errors.js');
    let seen: AbortSignal | undefined;
    vi.spyOn(vs, 'generateVoiceStylePersona').mockImplementation(async (_character, opts) => {
      seen = opts?.signal;
      await request(app).post(`/api/books/${bookId}/cast/design/pause`).send({});
      throw new AnalysisAbortedError('Endpoint qwen3 call aborted (paused or client disconnected).');
    });

    const qwen = await import('./qwen-voice.js');
    const designSpy = vi.spyOn(qwen, 'designQwenVoiceForCharacter').mockResolvedValue({ voiceId: 'qwen-hart', url: '/v/hart.mp3' });

    const res = await request(app).post(`/api/books/${bookId}/cast/design`).send({ modelKey: QWEN_KEY, characterIds: ['hart'] });

    const events = parseSse(res.text);
    expect(seen).toBeInstanceOf(AbortSignal);
    expect(seen!.aborted).toBe(true);
    expect(events.some((e) => e.type === 'character_failed')).toBe(false);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(designSpy).not.toHaveBeenCalled();
  });

  it('the lazy persona call gets the job abort signal; a pause mid-call ends the job idle, not with an error', async () => {
    personaSharesGpuMock.mockReturnValue(false);

    const vs = await import('../analyzer/voice-style.js');
    const { AnalysisAbortedError } = await import('../analyzer/errors.js');
    let seen: AbortSignal | undefined;
    vi.spyOn(vs, 'generateVoiceStylePersona').mockImplementation(async (_character, opts) => {
      seen = opts?.signal;
      await request(app).post(`/api/books/${bookId}/cast/design/pause`).send({});
      throw new AnalysisAbortedError('Endpoint qwen3 call aborted (paused or client disconnected).');
    });

    const qwen = await import('./qwen-voice.js');
    vi.spyOn(qwen, 'designQwenVoiceForCharacter').mockResolvedValue({ voiceId: 'qwen-hart', url: '/v/hart.mp3' });

    const res = await request(app).post(`/api/books/${bookId}/cast/design`).send({ modelKey: QWEN_KEY, characterIds: ['hart'] });

    const events = parseSse(res.text);
    expect(seen).toBeInstanceOf(AbortSignal);
    expect(seen!.aborted).toBe(true);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events.some((e) => e.type === 'idle')).toBe(true);
    /* #3084 W4 — the load-bearing half. The lazy call sits inside the per-character catch
       `6222e483` added, which would otherwise record the abort as a failure against the
       character the user paused on; the job would still end `idle` with no `error`, so the
       two assertions above pass either way. These two are what actually fail without the
       abort check at the top of that catch. */
    expect(events.some((e) => e.type === 'character_failed')).toBe(false);
    expect(events.find((e) => e.type === 'idle')?.failures).toHaveLength(0);
  });

  it('a lazy persona failure stays a per-character failure with its reason string — a reasoning overflow included (#3027/2, #3230)', async () => {
    /* #3084 W4 — CHARACTERISATION, green before and after this PR. `6222e483` (second half of
       #3027) gave the lazy call its own try/catch, so its error is
       recorded per character and the loop moves on; it never reaches the route backstop, so no
       FailureCode is written for it. P20's voice-design carve-out keeps exactly this behaviour,
       and this case is what stops Task 4.5's move of the call into runFreeText (and the new
       `signal` argument) from silently turning it back into a job halt. */
    personaSharesGpuMock.mockReturnValue(false);

    const vs = await import('../analyzer/voice-style.js');
    const { AnalyzerReasoningOverflowError } = await import('../analyzer/errors.js');
    const overflow = new AnalyzerReasoningOverflowError('openai', 'openai:lab::qwen3', 900);
    vi.spyOn(vs, 'generateVoiceStylePersona').mockRejectedValueOnce(overflow);

    const qwen = await import('./qwen-voice.js');
    const designSpy = vi.spyOn(qwen, 'designQwenVoiceForCharacter').mockResolvedValue({ voiceId: 'qwen-nova', url: '/v/nova.mp3' });

    /* hart has no voiceStyle, so the lazy fallback fires and throws; nova HAS one, so it designs
       normally. Order [hart, nova] puts the failure first — a job halt would leave nova undesigned. */
    const extraChar = { id: 'nova', name: 'Nova', role: 'supporting', color: 'blue', voiceUuid: 'nova', voiceStyle: 'a dry, clipped baritone' };
    writeBookOnDisk([...characters, extraChar]);

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ modelKey: QWEN_KEY, characterIds: ['hart', 'nova'] });

    const events = parseSse(res.text);
    /* Per character, not job-wide: no terminal error event at all. */
    expect(events.some((e) => e.type === 'error')).toBe(false);
    const failed = events.find((e) => e.type === 'character_failed' && e.characterId === 'hart');
    expect(failed).toBeDefined();
    /* itemFailureReason passes a non-lock error's message through verbatim — a reason STRING, no code. */
    expect(failed?.errorReason).toBe(overflow.message);
    expect(failed).not.toHaveProperty('code');
    /* The run continues to the next character and ends idle with the failure listed. */
    expect(events.some((e) => e.type === 'character_designed' && e.characterId === 'nova')).toBe(true);
    expect(designSpy).toHaveBeenCalledTimes(1);
    const idle = events.find((e) => e.type === 'idle');
    expect(idle?.failures).toHaveLength(1);
    expect(idle?.failures?.[0].characterId).toBe('hart');

    writeBookOnDisk(characters);
  });

  it('a design job marks no endpoint run, so VoiceDesign can still evict a same-card persona endpoint (#3084 P1)', async () => {
    personaSharesGpuMock.mockReturnValue(true);

    const conc = await import('../analyzer/analyzer-concurrency.js');
    const mark = vi.spyOn(conc, 'markEndpointRunActive');

    const plan = await import('../tts/persona-gpu-plan.js');
    vi.spyOn(plan, 'preparePersonaBatch').mockResolvedValue({ onCpu: false, keepAlive: 0 });

    const vs = await import('../analyzer/voice-style.js');
    vi.spyOn(vs, 'generateVoiceStylePersona').mockResolvedValue('A persona.');

    const qwen = await import('./qwen-voice.js');
    vi.spyOn(qwen, 'designQwenVoiceForCharacter').mockResolvedValue({ voiceId: 'qwen-hart', url: '/v/hart.mp3' });

    const res = await request(app).post(`/api/books/${bookId}/cast/design`).send({ modelKey: QWEN_KEY, characterIds: ['hart'] });

    expect(res.status).toBe(200);
    expect(mark).not.toHaveBeenCalled();
  });

  it('variants-only run on a shared-GPU persona engine designs from the base json persona and reports a character with none', async () => {
    personaSharesGpuMock.mockReturnValue(true);

    const plan = await import('../tts/persona-gpu-plan.js');
    vi.spyOn(plan, 'preparePersonaBatch').mockResolvedValue({ onCpu: false, keepAlive: 0 });

    const vs = await import('../analyzer/voice-style.js');
    const genSpy = vi.spyOn(vs, 'generateVoiceStylePersona').mockResolvedValue('A persona.');

    const qwen = await import('./qwen-voice.js');
    const designSpy = vi
      .spyOn(qwen, 'designQwenVoiceForCharacter')
      .mockImplementation(async (p) => ({ voiceId: `qwen-v_${p.characterId}__angry`, url: '/v/m.mp3' }));

    /* quill: base voice designed, voiceStyle empty. scope:variants gives the pre-pass no base task,
       so nothing else would ever record it. marlow: designed base + persona, designs normally. */
    const quill = { id: 'quill', name: 'Quill', role: 'supporting', color: 'sky', voiceId: 'v_quill', voiceStyle: '', overrideTtsVoices: { qwen: { name: 'qwen-v_quill' } } };
    /* quill's base design stored its persona on the voice json (F4); reed has no json at all. */
    mkdirSync(join(workspaceRoot, 'voices', 'qwen'), { recursive: true });
    writeFileSync(join(workspaceRoot, 'voices', 'qwen', 'qwen-v_quill.json'), JSON.stringify({ instruct: 'a dry archivist' }));
    const reed = { id: 'reed', name: 'Reed', role: 'supporting', color: 'sky', voiceId: 'v_reed', voiceStyle: '', overrideTtsVoices: { qwen: { name: 'qwen-v_reed' } } };
    const marlow = { id: 'marlow', name: 'Marlow', role: 'supporting', color: 'sky', voiceId: 'v_marlow', voiceStyle: 'a quick-witted young man', overrideTtsVoices: { qwen: { name: 'qwen-v_marlow' } } };
    writeBookOnDisk([...characters, quill, reed, marlow]);

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({
        modelKey: QWEN_KEY,
        scope: 'variants',
        characterIds: [],
        variantTasks: [
          { characterId: 'quill', emotions: ['angry'] },
          { characterId: 'reed', emotions: ['angry'] },
          { characterId: 'marlow', emotions: ['angry'] },
        ],
      });

    expect(res.status).toBe(200);
    const events = parseSse(res.text);
    const failed = events.filter((e) => e.type === 'character_failed' && e.characterId === 'reed');
    expect(failed).toHaveLength(1);
    expect(failed[0].errorReason).toBeTruthy();
    expect(events.filter((e) => e.type === 'character_failed' && e.characterId === 'quill')).toHaveLength(0);
    expect(genSpy).not.toHaveBeenCalled(); // no lazy persona-gen on the shared card
    expect(designSpy).toHaveBeenCalledTimes(2); // quill (base json persona) and marlow
    expect(designSpy.mock.calls.find(([p]) => p.characterId === 'quill')?.[0].persona).toBe('a dry archivist');

    const idle = events.find((e) => e.type === 'idle');
    expect(idle?.failures).toHaveLength(1);
    expect(idle?.failures?.[0].characterId).toBe('reed');
    // Every character is accounted for: done + skipped + failed === total === characters.
    expect((idle?.done ?? 0) + (idle?.skipped ?? 0) + (idle?.failures?.length ?? 0)).toBe(3);
    expect(idle?.total).toBe(3);

    writeBookOnDisk(characters);
  });

  it('a torn base json fails only that variant task; the rest of the run still designs and ends idle', async () => {
    personaSharesGpuMock.mockReturnValue(true);
    const plan = await import('../tts/persona-gpu-plan.js');
    vi.spyOn(plan, 'preparePersonaBatch').mockResolvedValue({ onCpu: false, keepAlive: 0 });
    const qwen = await import('./qwen-voice.js');
    const designSpy = vi.spyOn(qwen, 'designQwenVoiceForCharacter').mockResolvedValue({ voiceId: 'qwen-v_marlow__angry', url: '/v/m.mp3' });
    mkdirSync(join(workspaceRoot, 'voices', 'qwen'), { recursive: true });
    writeFileSync(join(workspaceRoot, 'voices', 'qwen', 'qwen-v_torn.json'), '{ "instruct": ');
    const torn = { id: 'torn', name: 'Torn', role: 'supporting', color: 'sky', voiceId: 'v_torn', voiceStyle: '', overrideTtsVoices: { qwen: { name: 'qwen-v_torn' } } };
    const marlow = { id: 'marlow', name: 'Marlow', role: 'supporting', color: 'sky', voiceId: 'v_marlow', voiceStyle: 'a quick-witted young man', overrideTtsVoices: { qwen: { name: 'qwen-v_marlow' } } };
    writeBookOnDisk([...characters, torn, marlow]);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({
        modelKey: QWEN_KEY,
        scope: 'variants',
        characterIds: [],
        variantTasks: [
          { characterId: 'torn', emotions: ['angry'] },
          { characterId: 'marlow', emotions: ['angry'] },
        ],
      });
    errSpy.mockRestore();

    expect(res.status).toBe(200);
    const events = parseSse(res.text);
    expect(events.filter((e) => e.type === 'character_failed')).toHaveLength(1);
    expect(events.find((e) => e.type === 'character_failed')?.characterId).toBe('torn');
    expect(designSpy).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === 'idle')).toBe(true);

    writeBookOnDisk(characters);
  });

  it('decides personaSharesGpu once per job: a mid-job flip cannot desync the pre-pass from the lazy skip', async () => {
    /* First call (the job's one decision) says shared; any later call would say not shared and send
       the loop down the lazy Gemini-style path — generating a persona with VoiceDesign resident. */
    personaSharesGpuMock.mockReset();
    personaSharesGpuMock.mockReturnValueOnce(true).mockReturnValue(false);

    const plan = await import('../tts/persona-gpu-plan.js');
    vi.spyOn(plan, 'preparePersonaBatch').mockResolvedValue({ onCpu: false, keepAlive: 0 });

    const vs = await import('../analyzer/voice-style.js');
    const genSpy = vi.spyOn(vs, 'generateVoiceStylePersona').mockResolvedValue('A persona.');

    const qwen = await import('./qwen-voice.js');
    vi.spyOn(qwen, 'designQwenVoiceForCharacter').mockResolvedValue({ voiceId: 'qwen-v_quill__angry', url: '/v/q.mp3' });

    const quill = { id: 'quill', name: 'Quill', role: 'supporting', color: 'sky', voiceId: 'v_quill', voiceStyle: '', overrideTtsVoices: { qwen: { name: 'qwen-v_quill' } } };
    writeBookOnDisk([...characters, quill]);

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ modelKey: QWEN_KEY, scope: 'variants', characterIds: [], variantTasks: [{ characterId: 'quill', emotions: ['angry'] }] });

    expect(res.status).toBe(200);
    expect(personaSharesGpuMock).toHaveBeenCalledTimes(1);
    expect(genSpy).not.toHaveBeenCalled();
    const events = parseSse(res.text);
    expect(events.some((e) => e.type === 'character_failed' && e.characterId === 'quill')).toBe(true);

    writeBookOnDisk(characters);
  });
});

/* #1981 — cast-design.ts can't use the self-vs-self race shape every other
   module in this sweep uses: `inFlightByBook` means a second concurrent POST
   for the same book attaches to the running job's SSE stream instead of
   starting a second one (see cast-design.ts's `inFlightByBook.get` gate) —
   there is only ever one design writer per book. So this races the design
   job's `writeVoiceStylePersona` write helper (the locked fresh-read-through-
   write span both design call sites share) DIRECTLY against a different
   module's writer (cast-aliases' add-alias) on the same book, per the #1981
   plan's note for this file. Driving the helper directly (not the route)
   sidesteps having to time a real SSE job's internal write against another
   request — the job runs detached from the request that started it, so a
   route-level race here can't be made deterministic. */
describe('#1981 — cross-writer race: cast-design write helper vs cast-aliases add-alias', () => {
  it('keeps both writes when a design persona write and an add-alias call for one book overlap', async () => {
    const { writeVoiceStylePersona } = await import('./cast-design.js');
    const { castAliasesRouter } = await import('./cast-aliases.js');
    const aliasApp = express();
    aliasApp.use(express.json());
    aliasApp.use('/api/books', castAliasesRouter);

    const [, resAlias] = await Promise.all([
      writeVoiceStylePersona(bookDir, 'hart', 'a race persona for hart'),
      request(aliasApp)
        .post(`/api/books/${bookId}/cast/add-alias`)
        .send({ characterId: 'brann', aliasName: 'Race Alias' }),
    ]);
    expect(resAlias.status).toBe(200);

    const cast = readCast();
    expect(cast.characters.find((c) => c.id === 'hart')?.voiceStyle).toBe(
      'a race persona for hart',
    );
    expect(cast.characters.find((c) => c.id === 'brann')?.aliases).toContain('Race Alias');
  });
});

/* #2292 (owner decision) — a lock timeout on ONE character's persist reports
 * contention, not a failed design.
 *
 * The bulk-design loop's per-character `catch` covers real synthesis failures
 * AND the persist steps that follow them — `applyOverrideToCastFiles`,
 * `persistEmotionVariant`, `ensureCharacterVoiceUuid`, all of which take the
 * cast lock. On a timeout the voice WAS designed and only the write was
 * blocked, so "Voice design failed" described the opposite of what happened.
 *
 * The per-character shape is unchanged (one contended character must not fail
 * the other N, and the loop continuing is what the existing "a per-character
 * failure is recorded and the loop continues" test pins), and the same string
 * has to reach BOTH surfaces — the live `character_failed` broadcast and the
 * terminal `idle` event's `failures` list — or the toast and the summary
 * disagree.
 *
 * Two-directional: an ordinary synthesis failure at the same site keeps its
 * own message.
 */
describe('cast-design — per-character reason on a lock timeout (#2292)', () => {
  async function designWithThrowOnAria(toThrow: unknown) {
    const voices = await import('./voices.js');
    const original = voices.applyOverrideToCastFiles;
    const spy = vi
      .spyOn(voices, 'applyOverrideToCastFiles')
      .mockImplementation(
        async (
          matchKey: Parameters<typeof original>[0],
          override: Parameters<typeof original>[1],
          seriesFilter: Parameters<typeof original>[2],
          dir: Parameters<typeof original>[3],
        ) => {
          if (matchKey === 'v_aria') throw toThrow;
          return original(matchKey, override, seriesFilter, dir);
        },
      );
    try {
      return await request(app)
        .post(`/api/books/${bookId}/cast/design`)
        .send({ characterIds: ['aria', 'brann'], modelKey: QWEN_KEY });
    } finally {
      spy.mockRestore();
    }
  }

  it('reports contention on both surfaces and still designs the other character', async () => {
    const { LockAcquisitionTimeoutError, LOCK_CONTENTION_ITEM_REASON } = await import(
      '../workspace/file-lock.js'
    );
    const res = await designWithThrowOnAria(
      new LockAcquisitionTimeoutError('cast:/w/hollow-tide', 10_000),
    );

    expect(res.status).toBe(200);
    const events = parseSse(res.text);

    /* The live broadcast the user sees first... */
    const failedEvent = events.find((e) => e.type === 'character_failed' && e.characterId === 'aria');
    expect(failedEvent).toBeDefined();
    expect(failedEvent?.errorReason).toBe(LOCK_CONTENTION_ITEM_REASON);

    /* ...and the terminal summary, which must agree with it. */
    const idle = events.find((e) => e.type === 'idle');
    expect(idle?.failures).toHaveLength(1);
    expect(idle?.failures?.[0].characterId).toBe('aria');
    expect(idle?.failures?.[0].error).toBe(LOCK_CONTENTION_ITEM_REASON);
    expect(idle?.failures?.[0].error).not.toContain('withKeyLock');

    /* Not escalated: the loop carried on and the other character landed. */
    expect(idle?.done).toBe(1);
    expect(charById('brann')?.overrideTtsVoices?.qwen?.name).toBe('qwen-v_brann');
  });

  it('an ordinary failure at the same site keeps its own message', async () => {
    const res = await designWithThrowOnAria(new Error('model exploded'));

    const events = parseSse(res.text);
    const idle = events.find((e) => e.type === 'idle');
    expect(idle?.failures).toHaveLength(1);
    expect(idle?.failures?.[0].error).toBe('model exploded');
  });
});

/* PR #3161 review finding #1 — the Gemini persona-fallback catch (cast-design.ts
   ~line 528-541, the same site the #3027/2 test above exercises) used to ship
   `(e as Error).message` verbatim to the client. A `LockAcquisitionTimeoutError`
   out of `writeVoiceStylePersona`'s `withCastLock` embeds the absolute
   filesystem path to cast.json in its message — a disclosure bug over LAN
   HTTPS. Must route through `itemFailureReason` like the sibling ride-out-loop
   site (#2292, asserted at line ~1615 above) already does. */
/* pr-review-gate re-review finding N1 (PR #3161) — `ensureCharacterVoiceUuid`
   is called BEFORE the per-character ride-out loop's `try` block (cast-design.ts
   ~line 573-575, pre-fix), so a throw out of it escaped the same per-character
   catch that already covers `applyOverrideToCastFiles`/`persistEmotionVariant`/
   `writeVoiceStylePersona` — despite the catch's own comment (~line 706-714)
   claiming it was covered. One contended/failing character's
   `ensureCharacterVoiceUuid` call used to halt the WHOLE bulk-design job with a
   bare terminal `error` event instead of recording a per-character failure and
   continuing — exactly the "one failure halts everything" shape #3027 exists to
   fix, reachable through this second call site. */
describe('cast-design — ensureCharacterVoiceUuid failure is per-character, not job-halting (PR #3161 N1)', () => {
  it('records a curated character_failed for the first character and still designs the second', async () => {
    const qwenVoiceMod = await import('./qwen-voice.js');
    const original = qwenVoiceMod.designQwenVoiceForCharacter;
    const { LockAcquisitionTimeoutError, LOCK_CONTENTION_ITEM_REASON } = await import(
      '../workspace/file-lock.js'
    );
    /* #4028 — the uuid step runs inside the design core, so its lock timeout
       surfaces from there. */
    const spy = vi
      .spyOn(qwenVoiceMod, 'designQwenVoiceForCharacter')
      .mockImplementation(async (params) => {
        if (params.characterId === 'aria') {
          throw new LockAcquisitionTimeoutError('cast:/w/hollow-tide', 10_000);
        }
        return original(params);
      });

    let res;
    try {
      res = await request(app)
        .post(`/api/books/${bookId}/cast/design`)
        .send({ characterIds: ['aria', 'brann'], modelKey: QWEN_KEY });
    } finally {
      spy.mockRestore();
    }

    expect(res.status).toBe(200);
    const events = parseSse(res.text);

    /* The live broadcast: aria fails with the curated reason, not the raw
       lock-timeout message (which embeds an absolute workspace path). */
    const failedEvent = events.find((e) => e.type === 'character_failed' && e.characterId === 'aria');
    expect(failedEvent).toBeDefined();
    expect(failedEvent?.errorReason).toBe(LOCK_CONTENTION_ITEM_REASON);
    expect(failedEvent?.errorReason).not.toContain('withKeyLock');

    /* No bare job-halting terminal `error` event — the run reaches its normal
       `idle` summary. */
    expect(events.some((e) => e.type === 'error')).toBe(false);
    const idle = events.find((e) => e.type === 'idle');
    expect(idle).toBeDefined();
    expect(idle?.failures).toHaveLength(1);
    expect(idle?.failures?.[0].characterId).toBe('aria');
    expect(idle?.failures?.[0].error).toBe(LOCK_CONTENTION_ITEM_REASON);

    /* The second character was still attempted and completed normally — the
       loop did not halt on aria's failure. */
    expect(idle?.done).toBe(1);
    expect(charById('brann')?.overrideTtsVoices?.qwen?.name).toBe('qwen-v_brann');
  });
});

describe('cast-design — a character that vanishes mid-fork fails alone and is never designed (#3992)', () => {
  it('records character_failed for it and still designs the next character', async () => {
    /* #4028 — the race's observable shape: the core (uuid step and landing)
       throws CharacterGoneError for a row it can no longer find. */
    const spy = vi
      .spyOn(qwenVoiceMod, 'designQwenVoiceForCharacter')
      .mockImplementation(async (params) => {
        if (params.characterId === 'aria') throw new qwenVoiceMod.CharacterGoneError();
        return { voiceId: 'qwen-x', url: '/u' };
      });
    let res;
    try {
      res = await request(app)
        .post(`/api/books/${bookId}/cast/design`)
        .send({ characterIds: ['aria', 'hart'], modelKey: QWEN_KEY });
    } finally {
      spy.mockRestore();
    }
    const events = parseSse(res.text);
    const failed = events.find((e) => e.type === 'character_failed' && e.characterId === 'aria');
    expect(failed?.errorReason).toBe('Character no longer exists.');
    expect(events.some((e) => e.type === 'character_designed' && e.characterId === 'hart')).toBe(true);
  });
});

describe('cast-design — a node fs error out of a character’s design is curated, not leaked (#3992)', () => {
  it('reports the path-free fs sentence as the character’s failure reason', async () => {
    const castLockMod = await import('../workspace/cast-lock.js');
    const { FS_FAILURE_REQUEST_ERROR } = await import('../workspace/file-lock.js');
    /* aria has a voiceStyle, so the first cast lock is the design's own mint. */
    const spy = vi.spyOn(castLockMod, 'withCastLock').mockImplementationOnce(async () => {
      throw Object.assign(
        new Error("EBUSY: resource busy or locked, copyfile 'C:\\Users\\real-name\\voices\\qwen\\qwen-u.pt'"),
        { code: 'EBUSY', syscall: 'copyfile', path: 'C:\\Users\\real-name\\voices\\qwen\\qwen-u.pt' },
      );
    });
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let res;
    try {
      res = await request(app)
        .post(`/api/books/${bookId}/cast/design`)
        .send({ characterIds: ['aria'], modelKey: QWEN_KEY });
    } finally {
      spy.mockRestore();
      consoleErrorSpy.mockRestore();
    }

    const events = parseSse(res.text);
    const failed = events.find((e) => e.type === 'character_failed' && e.characterId === 'aria');
    expect(failed).toBeDefined();
    expect(failed?.errorReason).toBe(FS_FAILURE_REQUEST_ERROR);
    expect(failed?.errorReason).not.toContain('real-name');
  });
});

describe('cast-design — #4236: the shared-GPU persona pre-pass and the sidecar-down regex never leak an fs path', () => {
  const ABS = 'C:\\Users\\someone\\Castwright\\books\\The Quota\\.audiobook\\cast.json';
  const FS_SENTENCE = 'Files could not be read or written right now. Try again.';
  const fsErr = (p: string) =>
    Object.assign(new Error(`EPERM: operation not permitted, rename '${p}.tmp' -> '${p}'`), {
      code: 'EPERM',
      syscall: 'rename',
      path: p,
    });
  afterEach(() => {
    personaSharesGpuMock.mockReturnValue(false);
    personaMock.mockReset();
    personaMock.mockResolvedValue('a bright, quick-witted teenage boy');
  });

  it('shared-GPU: a persona-generation fs error is a path-free per-character reason', async () => {
    personaSharesGpuMock.mockReturnValue(true);
    personaMock.mockReset();
    personaMock.mockRejectedValueOnce(fsErr(ABS));
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['hart', 'aria'], modelKey: QWEN_KEY });
    const events = parseSse(res.text);
    const failed = events.find((e) => e.type === 'character_failed' && e.characterId === 'hart');
    expect(failed?.errorReason).toBe(FS_SENTENCE);
    expect(events.find((e) => e.type === 'idle')?.failures?.[0].error).toBe(FS_SENTENCE);
    expect(JSON.stringify(events)).not.toContain('Quota');
  });

  it('shared-GPU: an fs error in the persona WRITE fails that character and the run continues', async () => {
    personaSharesGpuMock.mockReturnValue(true);
    personaMock.mockResolvedValue('A persona.');
    const castLockMod = await import('../workspace/cast-lock.js');
    vi.spyOn(castLockMod, 'withCastLock').mockImplementationOnce(async () => {
      throw fsErr(ABS);
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['hart', 'aria'], modelKey: QWEN_KEY });
    errSpy.mockRestore();
    const events = parseSse(res.text);
    expect(events.find((e) => e.type === 'error')).toBeUndefined();
    expect(events.find((e) => e.type === 'character_failed' && e.characterId === 'hart')?.errorReason).toBe(FS_SENTENCE);
    expect(events.some((e) => e.type === 'character_designed' && e.characterId === 'aria')).toBe(true);
    expect(JSON.stringify(events)).not.toContain('Quota');
  });

  it('a wholesale pre-pass failure that is an fs error reaches the terminal event path-free', async () => {
    personaSharesGpuMock.mockReturnValue(true);
    const planMod = await import('../tts/persona-gpu-plan.js');
    vi.mocked(planMod.preparePersonaBatch).mockRejectedValueOnce(fsErr(ABS));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['hart', 'aria'], modelKey: QWEN_KEY });
    errSpy.mockRestore();
    const events = parseSse(res.text);
    const terminal = events.find((e) => e.type === 'error');
    expect(terminal?.message).toBe(FS_SENTENCE);
    expect(JSON.stringify(events)).not.toContain('Quota');
  });

  it('an fs error on a path holding "Unreachable" is a per-character failure, not a sidecar restart', async () => {
    const p = 'C:\\Users\\someone\\Castwright\\books\\Della Renwick\\The Unreachable\\The Unreachable\\.audiobook\\cast.json';
    const ensureSpy = vi.spyOn(ensureMod, 'ensureSidecarEngineReady').mockResolvedValue(undefined);
    const designSpy = vi.spyOn(qwenVoiceMod, 'designQwenVoiceForCharacter').mockRejectedValue(fsErr(p));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['aria', 'brann'], modelKey: QWEN_KEY });
    errSpy.mockRestore();
    const events = parseSse(res.text);
    expect(events.find((e) => e.type === 'error')).toBeUndefined();
    expect(ensureSpy).not.toHaveBeenCalled();
    expect(designSpy).toHaveBeenCalledTimes(2);
    expect(events.filter((e) => e.type === 'character_failed').map((e) => e.errorReason)).toEqual([FS_SENTENCE, FS_SENTENCE]);
    expect(JSON.stringify(events)).not.toContain('Unreachable');
  });

  it('a lock timeout keyed on a path holding "Unreachable" is per-character contention, not a sidecar restart (#4236)', async () => {
    const { LockAcquisitionTimeoutError, LOCK_CONTENTION_ITEM_REASON } = await import(
      '../workspace/file-lock.js'
    );
    const key = 'C:\\Users\\someone\\Castwright\\books\\Della Renwick\\The Unreachable\\The Unreachable\\.audiobook\\cast.json';
    const ensureSpy = vi.spyOn(ensureMod, 'ensureSidecarEngineReady').mockResolvedValue(undefined);
    const designSpy = vi
      .spyOn(qwenVoiceMod, 'designQwenVoiceForCharacter')
      .mockRejectedValue(new LockAcquisitionTimeoutError(key, 10_000));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['aria', 'brann'], modelKey: QWEN_KEY });
    errSpy.mockRestore();
    const events = parseSse(res.text);
    expect(events.find((e) => e.type === 'error')).toBeUndefined();
    expect(ensureSpy).not.toHaveBeenCalled();
    expect(designSpy).toHaveBeenCalledTimes(2);
    expect(events.filter((e) => e.type === 'character_failed').map((e) => e.errorReason)).toEqual([
      LOCK_CONTENTION_ITEM_REASON,
      LOCK_CONTENTION_ITEM_REASON,
    ]);
    expect(events.some((e) => e.type === 'idle')).toBe(true);
    expect(JSON.stringify(events)).not.toContain('Unreachable');
  });
});

describe('cast-design — persona-write lock timeout is curated, not leaked (PR #3161)', () => {
  it('reports the curated contention reason, not the raw lock-timeout message, on a persona-write lock timeout', async () => {
    personaSharesGpuMock.mockReturnValue(false);
    personaMock.mockReset();
    personaMock.mockResolvedValueOnce('A brand new persona for hart.');

    const castLockMod = await import('../workspace/cast-lock.js');
    const { LockAcquisitionTimeoutError, LOCK_CONTENTION_ITEM_REASON } = await import(
      '../workspace/file-lock.js'
    );
    /* Only the FIRST withCastLock call in this run is hart's persona write —
       hart (no voiceStyle) hits it before any design/apply step; aria (has a
       voiceStyle already) skips straight to design, whose own withCastLock
       call (via voices.ts's applyOverrideToCastFiles) must go through
       unmocked so aria still lands normally. */
    const spy = vi
      .spyOn(castLockMod, 'withCastLock')
      .mockImplementationOnce(async () => {
        throw new LockAcquisitionTimeoutError('cast:/w/hollow-tide', 10_000);
      });

    let res;
    try {
      res = await request(app)
        .post(`/api/books/${bookId}/cast/design`)
        .send({ characterIds: ['hart', 'aria'], modelKey: QWEN_KEY });
    } finally {
      spy.mockRestore();
    }

    expect(res.status).toBe(200);
    const events = parseSse(res.text);

    const failedEvent = events.find((e) => e.type === 'character_failed' && e.characterId === 'hart');
    expect(failedEvent).toBeDefined();
    expect(failedEvent?.errorReason).toBe(LOCK_CONTENTION_ITEM_REASON);
    expect(failedEvent?.errorReason).not.toContain('withKeyLock');
    expect(failedEvent?.errorReason).not.toContain('cast:/w/hollow-tide');

    const idle = events.find((e) => e.type === 'idle');
    expect(idle?.failures).toHaveLength(1);
    expect(idle?.failures?.[0].characterId).toBe('hart');
    expect(idle?.failures?.[0].error).toBe(LOCK_CONTENTION_ITEM_REASON);
    expect(idle?.failures?.[0].error).not.toContain('withKeyLock');
    expect(idle?.failures?.[0].error).not.toContain('cast:/w/hollow-tide');

    /* Not escalated: the loop carried on and designed the other character. */
    expect(idle?.done).toBe(1);
    expect(charById('aria')?.overrideTtsVoices?.qwen?.name).toBe('qwen-v_aria');
  });
});

describe('cast-design — bulk design never overwrites a voice picked mid-synthesis (#4031 Task 10)', () => {
  const USER_PICK = 'qwen-user-pick';

  /** The whole-slice cast PUT the client makes, setting aria's qwen slot. */
  async function userPicksVoiceForAria(): Promise<void> {
    const cast = readCast();
    const characters = cast.characters.map((c) =>
      c.id === 'aria' ? { ...c, overrideTtsVoices: { qwen: { name: USER_PICK } } } : c,
    );
    const put = await request(app).put(`/api/books/${bookId}/state`).send({ slice: 'cast', patch: { characters } });
    expect(put.status).toBe(200);
  }

  async function waitFor(pred: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + 5000;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  it('a slot picked while the sidecar synthesises is kept, and the character is reported skipped', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    fetchMock.mockImplementation(async (url: unknown) => {
      if (!String(url).includes('evict')) await gate;
      return okSidecarResponse();
    });
    const run = request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['aria'], modelKey: QWEN_KEY })
      .then((r) => r);
    await waitFor(() => sidecarDesignCalls().length === 1, 'the design call to block');
    await userPicksVoiceForAria();
    release();
    const res = await run;

    expect(res.status).toBe(200);
    const events = parseSse(res.text);
    const skip = events.find((e) => e.type === 'character_skipped' && e.characterId === 'aria');
    expect(skip).toBeDefined();
    expect(skip).not.toHaveProperty('name');
    expect(events.some((e) => e.type === 'character_designed' && e.characterId === 'aria')).toBe(false);
    expect(charById('aria')?.overrideTtsVoices?.qwen?.name).toBe(USER_PICK);
    /* The landing itself declined: the staged render was discarded, never moved onto the key. */
    const { qwenVoicePtPath } = await import('../workspace/paths.js');
    expect(existsSync(qwenVoicePtPath('qwen-v_aria'))).toBe(false);
  });

  it('a slot picked after the landing, before the series-wide override, is kept too', async () => {
    const real = voicesMod.applyOverrideToCastFiles;
    vi.spyOn(voicesMod, 'applyOverrideToCastFiles').mockImplementationOnce(async (...args) => {
      await userPicksVoiceForAria();
      return real(...args);
    });
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['aria'], modelKey: QWEN_KEY });

    expect(res.status).toBe(200);
    const events = parseSse(res.text);
    const skip = events.find((e) => e.type === 'character_skipped' && e.characterId === 'aria');
    expect(skip).toBeDefined();
    expect(skip).not.toHaveProperty('name');
    expect(charById('aria')?.overrideTtsVoices?.qwen?.name).toBe(USER_PICK);
  });
});

/* F8 (#4096), review pass 1 — the bulk job ("Design full cast") propagates a base
   design's qwen slot series-wide only when the design core shared it, i.e. only
   in a book whose cast is confirmed. */
describe('F8 — Design full cast in an unconfirmed book keeps the slot in that book', () => {
  const otherDir = () => join(workspaceRoot, 'books', AUTHOR, SERIES, 'Book Zero');
  function writeOtherBook() {
    mkdirSync(join(otherDir(), '.audiobook'), { recursive: true });
    writeFileSync(
      join(otherDir(), '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: 'b_zero', manuscriptId: 'm_b_zero', title: 'Book Zero', author: AUTHOR, series: SERIES,
        seriesPosition: 0, isStandalone: false, manuscriptFile: 'manuscript.txt', castConfirmed: true,
        chapters: [], language: 'en', coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(join(otherDir(), 'manuscript.txt'), 'placeholder');
    /* The same character, linked by voiceId, never designed (no uuid, no slot). */
    writeFileSync(
      join(otherDir(), '.audiobook', 'cast.json'),
      JSON.stringify({ characters: [{ id: 'aria', name: 'Aria', role: 'lead', color: 'rose', voiceId: 'v_aria' }] }),
    );
  }
  const setConfirmed = (confirmed: boolean) => {
    const p = join(bookDir, '.audiobook', 'state.json');
    writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, 'utf8')), castConfirmed: confirmed }));
  };
  const otherSlot = () =>
    JSON.parse(readFileSync(join(otherDir(), '.audiobook', 'cast.json'), 'utf8')).characters[0].overrideTtsVoices;
  afterEach(() => rmSync(otherDir(), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  it('unconfirmed: the linked row in a confirmed book takes no slot', async () => {
    writeOtherBook();
    setConfirmed(false);
    const res = await request(app).post(`/api/books/${bookId}/cast/design`).send({ characterIds: ['aria'], modelKey: QWEN_KEY });
    expect(res.status).toBe(200);
    expect(parseSse(res.text).filter((e) => e.type === 'character_designed').map((e) => e.characterId)).toEqual(['aria']);
    expect(charById('aria')?.overrideTtsVoices?.qwen?.name).toBe('qwen-v_aria');
    expect(otherSlot()).toBeUndefined();
  });

  it('control: confirmed, the linked row takes the slot as before', async () => {
    writeOtherBook();
    const res = await request(app).post(`/api/books/${bookId}/cast/design`).send({ characterIds: ['aria'], modelKey: QWEN_KEY });
    expect(res.status).toBe(200);
    expect(otherSlot()?.qwen?.name).toBe('qwen-v_aria');
  });
});

/* F8 (#4096), review pass 2 — the same scope for the bulk job's EMOTION variants: the
   take propagates series-wide only when the design core shared the design (a book
   whose cast is confirmed). */
describe('F8 — Design full cast emotion variants follow the core\'s sharing decision', () => {
  const marlow = {
    id: 'marlow',
    name: 'Marlow',
    role: 'supporting',
    color: 'sky',
    voiceId: 'v_marlow',
    voiceStyle: 'a charismatic, quick-witted young man',
    overrideTtsVoices: { qwen: { name: 'qwen-v_marlow' } },
  };
  const otherDir = () => join(workspaceRoot, 'books', AUTHOR, SERIES, 'Book Zero');
  /* The same character in another book of the series, on the same (legacy) base. */
  function writeOtherBook() {
    mkdirSync(join(otherDir(), '.audiobook'), { recursive: true });
    writeFileSync(
      join(otherDir(), '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: 'b_zero', manuscriptId: 'm_b_zero', title: 'Book Zero', author: AUTHOR, series: SERIES,
        seriesPosition: 0, isStandalone: false, manuscriptFile: 'manuscript.txt', castConfirmed: true,
        chapters: [], language: 'en', coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(join(otherDir(), 'manuscript.txt'), 'placeholder');
    writeFileSync(join(otherDir(), '.audiobook', 'cast.json'), JSON.stringify({ characters: [{ ...marlow }] }));
  }
  const otherSlot = () =>
    JSON.parse(readFileSync(join(otherDir(), '.audiobook', 'cast.json'), 'utf8')).characters[0].overrideTtsVoices.qwen;
  beforeEach(() => {
    writeBookOnDisk([...characters, marlow]);
    writeOtherBook();
  });
  afterEach(() => rmSync(otherDir(), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const runVariant = () =>
    request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ modelKey: QWEN_KEY, scope: 'variants', characterIds: [], variantTasks: [{ characterId: 'marlow', emotions: ['angry'] }] });

  it('the core did not share the design (an unconfirmed book): the linked row in another book takes no take', async () => {
    vi.spyOn(qwenVoiceMod, 'designQwenVoiceForCharacter').mockResolvedValue({
      voiceId: 'qwen-v_marlow__angry',
      url: '/voice-samples/qwen-v_marlow__angry.mp3',
      seriesShared: false,
    });
    expect((await runVariant()).status).toBe(200);
    expect(charById('marlow')?.overrideTtsVoices?.qwen?.variants?.angry?.name).toBe('qwen-v_marlow__angry');
    expect(otherSlot().variants).toBeUndefined();
  });

  it('control: the core shared the design, the linked row takes the take as before', async () => {
    vi.spyOn(qwenVoiceMod, 'designQwenVoiceForCharacter').mockResolvedValue({
      voiceId: 'qwen-v_marlow__angry',
      url: '/voice-samples/qwen-v_marlow__angry.mp3',
      seriesShared: true,
    });
    expect((await runVariant()).status).toBe(200);
    expect(otherSlot().variants?.angry?.name).toBe('qwen-v_marlow__angry');
  });
});
