/* fs-38 Wave 1, Task 9 — the scope-agnostic voice-design core.

   `runVoiceDesign` is the character-less lift of `qwen-voice.ts`'s
   `postDesignAndCache` closure: it POSTs the sidecar `/qwen/design-voice`,
   warms the audition sample cache, and returns the public URL — keyed purely
   off a `storageKey`/`displayName`/`persona`, with no book/cast coupling.

   Mocks mirror routes/qwen-voice.test.ts: `global.fetch` is the sidecar,
   `withCapacityRetry` is a single-call passthrough (its retry policy is
   covered by gpu/capacity-retry.test.ts), and the VRAM sampler is a spy.
   Real ffmpeg encodes the audition (same boundary as voice-sample-cache). */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, readdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withCapacityRetry } from '../gpu/capacity-retry.js';
import type { QuietPollState } from '../gpu/active-generation-gate.js';
import { evictIdleQwenBase } from '../gpu/evict-idle-tts.js';
import { NoCapacityError } from './tts-errors.js';

let workspaceRoot: string;
let audioDir: string;
let runVoiceDesign: typeof import('./design-voice-core.js').runVoiceDesign;

/* runVoiceDesign's POST to /qwen/design-voice moved to undici's fetch — it
   needs DESIGN_DISPATCHER so the 600s ceiling and the liveness-extension
   watchdog aren't preempted by undici's hidden 300s cap. Stubbing only the
   global no longer intercepts it. `importOriginal` keeps the real `Agent`,
   which the module constructs at import time. */
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return { ...actual, fetch: (...args: unknown[]) => fetchMock(...args) };
});

const fetchMock = vi.fn();
const mockWithCapacityRetry = vi.mocked(withCapacityRetry);
const mockEvictIdleQwenBase = vi.mocked(evictIdleQwenBase);

vi.mock('../gpu/capacity-retry.js', () => ({ withCapacityRetry: vi.fn() }));
/* #1839 finding 4 — design used to call withCapacityRetry with no
   `evictIdleTts` lever at all, so an idle base held VRAM through the whole
   ~60s poll-then-fail. Mock the lever so a test can assert the route now
   passes one, and that it delegates to the same evictIdleQwenBase the
   /synthesize path uses (tts/sidecar.ts). */
vi.mock('../gpu/evict-idle-tts.js', () => ({ evictIdleQwenBase: vi.fn(async () => false) }));

const { maybeSampleSidecarEngineMock } = vi.hoisted(() => ({
  maybeSampleSidecarEngineMock: vi.fn(async (_key: string) => {}),
}));
vi.mock('../gpu/sidecar-vram-sample.js', () => ({
  maybeSampleSidecarEngine: (key: string) => maybeSampleSidecarEngineMock(key),
}));

/* ~0.3s of silence so ffmpeg produces a real MP3 frame. */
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

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-design-core-test-'));
  audioDir = mkdtempSync(join(tmpdir(), 'audiobook-design-core-audio-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  vi.stubGlobal('fetch', fetchMock);
  ({ runVoiceDesign } = await import('./design-voice-core.js'));
});

afterAll(() => {
  vi.unstubAllGlobals();
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (audioDir) rmSync(audioDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.VOICE_SAMPLE_AUDIO_DIR;
  delete process.env.CASTWRIGHT_VRAM_SAMPLE;
});

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(okSidecarResponse());
  maybeSampleSidecarEngineMock.mockClear();
  mockWithCapacityRetry.mockReset();
  mockWithCapacityRetry.mockImplementation((doPost, opts) => doPost(opts.signal));
  mockEvictIdleQwenBase.mockReset();
  mockEvictIdleQwenBase.mockResolvedValue(false);
  for (const f of readdirSync(audioDir)) rmSync(join(audioDir, f), { force: true });
});

describe('runVoiceDesign', () => {
  it('designs under the storageKey, warms the sample cache, returns the audition previewUrl', async () => {
    const out = await runVoiceDesign({
      storageKey: 'qwen-abc123',
      displayName: 'Nova',
      persona: 'a calm, measured narrator',
    });

    expect(out.storageKey).toBe('qwen-abc123');
    expect(out.previewUrl).toMatch(/^\/audio\/voices\/qwen-abc123-qwen3-tts-0\.6b-[a-z0-9]+\.mp3$/);

    /* Sidecar POSTed once with the design body: voiceId == storageKey,
       persona forwarded as instruct, a non-empty calibrationText. */
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:9000/qwen/design-voice');
    const sent = JSON.parse(init.body);
    expect(sent.voiceId).toBe('qwen-abc123');
    expect(sent.instruct).toBe('a calm, measured narrator');
    expect(sent.language).toBe('English');
    expect(typeof sent.calibrationText).toBe('string');
    expect(sent.calibrationText.length).toBeGreaterThan(0);

    /* A real MP3 landed at the returned URL's filename. */
    const fileName = out.previewUrl!.split('/').pop() as string;
    expect(isMp3Magic(readFileSync(join(audioDir, fileName)))).toBe(true);
  });

  it('preview:true stages under a `<storageKey>-preview` voice id (distinct cache file)', async () => {
    const live = await runVoiceDesign({
      storageKey: 'qwen-xyz',
      displayName: 'Nova',
      persona: 'a warm voice',
    });
    const preview = await runVoiceDesign({
      storageKey: 'qwen-xyz',
      displayName: 'Nova',
      persona: 'a warmer voice',
      preview: true,
    });

    /* The preview POST addresses `<storageKey>-preview`. */
    const previewBody = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(previewBody.voiceId).toBe('qwen-xyz-preview');

    /* Both share the storageKey cache-scope prefix but are distinct files
       (the voiceName folds into the hash), so the live audition survives. */
    expect(preview.previewUrl).not.toBe(live.previewUrl);
    expect(preview.previewUrl).toMatch(/^\/audio\/voices\/qwen-xyz-qwen3-tts-0\.6b-[a-z0-9]+\.mp3$/);
    expect(existsSync(join(audioDir, live.previewUrl!.split('/').pop() as string))).toBe(true);
  });

  it('#4995: forwards the capacity headers withCapacityRetry hands it onto the design request', async () => {
    mockWithCapacityRetry.mockImplementation((doPost, opts) =>
      doPost(opts.signal, { 'X-Capacity-Foreign': 'refuse', 'X-Capacity-Foreign-Allow': 'cuda:0' }),
    );
    await runVoiceDesign({ storageKey: 'qwen-hdr', displayName: 'Nova', persona: 'a calm voice' });
    const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
    expect(headers['X-Capacity-Foreign']).toBe('refuse');
    expect(headers['X-Capacity-Foreign-Allow']).toBe('cuda:0');
    expect(headers['Content-Type']).toBe('application/json');
  });

  it('rejects with a SidecarDesignError when the sidecar returns a non-OK status', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      headers: new Headers(),
      json: async () => ({ detail: 'design blew up' }),
      arrayBuffer: async () => new ArrayBuffer(0),
    });

    await expect(
      runVoiceDesign({ storageKey: 'qwen-boom', displayName: 'X', persona: 'p' }),
    ).rejects.toMatchObject({ name: 'SidecarDesignError', status: 500 });
  });

  it('#1839 finding 4 — passes withCapacityRetry an evictIdleTts lever that frees an idle Qwen base for THIS design\'s own tier', async () => {
    let capturedOpts: { evictIdleTts?: (deviceKey: string, quiet: QuietPollState) => Promise<boolean | 'declined'> } | undefined;
    mockWithCapacityRetry.mockImplementation((doPost, opts) => {
      capturedOpts = opts;
      return doPost(opts.signal);
    });

    await runVoiceDesign({
      storageKey: 'qwen-lever',
      displayName: 'Nova',
      persona: 'a calm voice',
      modelKey: 'qwen3-tts-1.7b',
    });

    // The old bug: no evictIdleTts at all, so withCapacityRetry's internal
    // default (`async () => false`) ran instead — an idle base never got a
    // chance to free VRAM before the ~60s poll-then-fail.
    expect(capturedOpts?.evictIdleTts).toBeTypeOf('function');
    mockEvictIdleQwenBase.mockClear();
    const q: QuietPollState = { minGapMs: 0, sawRepair: false, idleSince: null, epoch: null };
    await capturedOpts!.evictIdleTts!('cuda:0', q);
    expect(mockEvictIdleQwenBase).toHaveBeenCalledWith(
      expect.objectContaining({ modelKey: 'qwen3-tts-1.7b', deviceKey: 'cuda:0' }),
    );
    // #4075: the admission's own quiet state is forwarded by identity, or the quiet-poll rule is dead.
    expect(mockEvictIdleQwenBase.mock.calls[0][0].quiet).toBe(q);
  });

  it('#4066 — tells the lever this is a voice DESIGN, so it frees the standard Qwen base even on a 0.6B book', async () => {
    let capturedOpts: { evictIdleTts?: (deviceKey: string, quiet: QuietPollState) => Promise<boolean | 'declined'> } | undefined;
    mockWithCapacityRetry.mockImplementation((doPost, opts) => {
      capturedOpts = opts;
      return doPost(opts.signal);
    });

    await runVoiceDesign({
      storageKey: 'qwen-lever-06',
      displayName: 'Nova',
      persona: 'a calm voice',
      modelKey: 'qwen3-tts-0.6b',
    });

    mockEvictIdleQwenBase.mockClear();
    const q: QuietPollState = { minGapMs: 0, sawRepair: false, idleSince: null, epoch: null };
    await capturedOpts!.evictIdleTts!('cuda:0', q);
    expect(mockEvictIdleQwenBase).toHaveBeenCalledWith(
      expect.objectContaining({ modelKey: 'qwen3-tts-0.6b', purpose: 'design' }),
    );
    expect(mockEvictIdleQwenBase.mock.calls[0][0].quiet).toBe(q);
  });

  it('#4102 — a mint target hands the lever purpose "mint" (keeps the 1.7B-Base); the default stays "design"', async () => {
    const { postDesignAndCacheAudition } = await import('./design-voice-core.js');
    const seen: Array<string | undefined> = [];
    mockWithCapacityRetry.mockImplementation(async (_doPost, opts) => {
      mockEvictIdleQwenBase.mockClear();
      const q: QuietPollState = { minGapMs: 0, sawRepair: false, idleSince: null, epoch: null };
      await opts.evictIdleTts!('cuda:0', q);
      seen.push(mockEvictIdleQwenBase.mock.calls[0][0].purpose);
      throw new Error('stop');
    });
    const base = {
      target: 'http://sidecar/qwen/mint-variant',
      fetchBody: '{}',
      outVoiceId: 'v',
      cacheScope: 's',
      modelKey: 'qwen3-tts-1.7b' as const,
      calibrationText: 't',
      sidecarUrl: 'http://sidecar',
      logContext: 'x',
    };
    await expect(postDesignAndCacheAudition({ ...base, purpose: 'mint' })).rejects.toBeTruthy();
    await expect(postDesignAndCacheAudition(base)).rejects.toBeTruthy();
    expect(seen).toEqual(['mint', 'design']);
  });

  it("#1839 finding 4 — a capacity failure's own message (naming the blocking model) reaches the caller, not a generic fallback", async () => {
    const blockers = [{ model: 'Coqui XTTS', remedy: 'Use its Stop button, at the top of the window.' }];
    mockWithCapacityRetry.mockRejectedValue(
      new NoCapacityError('qwen', 4096, 'cuda:0', blockers),
    );

    await expect(
      runVoiceDesign({ storageKey: 'qwen-blocked', displayName: 'X', persona: 'p' }),
    ).rejects.toMatchObject({
      name: 'SidecarDesignError',
      status: 503,
      message: expect.stringContaining('Coqui XTTS is loaded'),
    });
  });

  it('#4445 — a design / mint is counted at the leaf gate while in flight and released when it settles (success or throw)', async () => {
    const { postDesignAndCacheAudition } = await import('./design-voice-core.js');
    const gate = await import('../gpu/active-generation-gate.js');
    const base = {
      target: 'http://sidecar/qwen/x',
      fetchBody: '{}',
      outVoiceId: 'v',
      cacheScope: 's',
      modelKey: 'qwen3-tts-1.7b' as const,
      calibrationText: 't',
      sidecarUrl: 'http://sidecar',
      logContext: 'x',
    };
    for (const purpose of ['design', 'mint'] as const) {
      const seen: boolean[] = [];
      mockWithCapacityRetry.mockImplementationOnce(async () => {
        seen.push(gate.isDesignOrMintActive());
        throw new Error('stop');
      });
      expect(gate.isDesignOrMintActive()).toBe(false);
      await expect(postDesignAndCacheAudition({ ...base, purpose })).rejects.toBeTruthy();
      expect(seen).toEqual([true]);
      expect(gate.isDesignOrMintActive()).toBe(false);
    }
  });

  it('#4533 — each purpose lands in ITS OWN count bucket while in flight (the lever subtracts the caller by purpose)', async () => {
    const { postDesignAndCacheAudition } = await import('./design-voice-core.js');
    const gate = await import('../gpu/active-generation-gate.js');
    const base = {
      target: 'http://sidecar/qwen/x',
      fetchBody: '{}',
      outVoiceId: 'v',
      cacheScope: 's',
      modelKey: 'qwen3-tts-1.7b' as const,
      calibrationText: 't',
      sidecarUrl: 'http://sidecar',
      logContext: 'x',
    };
    const seen: Record<string, { design: number; mint: number }> = {};
    for (const purpose of ['design', 'mint'] as const) {
      mockWithCapacityRetry.mockImplementationOnce(async () => {
        seen[purpose] = gate.inFlightDesignMintCounts();
        throw new Error('stop');
      });
      await expect(postDesignAndCacheAudition({ ...base, purpose })).rejects.toBeTruthy();
    }
    expect(seen).toEqual({ design: { design: 1, mint: 0 }, mint: { design: 0, mint: 1 } });
  });

  it('#4445 — a design that SUCCEEDS is released too (fresh module state, so a leaked count from an earlier test cannot mask it)', async () => {
    /* The throw-path test above would stay green if only the inner catch decremented. Re-import the
       core and the leaf gate so this test owns its counters: whatever earlier tests left behind is
       gone, and a decrement that is skipped on success shows up as a count that never returns to 0. */
    vi.resetModules();
    const { postDesignAndCacheAudition } = await import('./design-voice-core.js');
    const gate = await import('../gpu/active-generation-gate.js');
    const seen: boolean[] = [];
    mockWithCapacityRetry.mockImplementationOnce(async (doPost, opts) => {
      seen.push(gate.isDesignOrMintActive());
      return doPost(opts.signal);
    });
    expect(gate.isDesignOrMintActive()).toBe(false);
    const out = await postDesignAndCacheAudition({
      target: 'http://sidecar/qwen/x',
      fetchBody: '{}',
      outVoiceId: 'v-ok',
      cacheScope: 's',
      modelKey: 'qwen3-tts-1.7b',
      calibrationText: 't',
      sidecarUrl: 'http://sidecar',
      logContext: 'x',
    });
    expect(out.voiceId).toBe('v-ok');
    expect(seen).toEqual([true]);
    expect(gate.isDesignOrMintActive()).toBe(false);
  });
});
