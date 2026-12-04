import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fetch as undiciFetch } from 'undici';

/* #4995 — the PRODUCTION wiring of the restricted endpoint lever: withCapacityRetry runs with its
   DEFAULT `evictEndpointsForeign` (only the seams below are replaced: the settings, the fetch used
   for the unload POST, the probe), so deleting `outsideUsage` from the default closure is caught. */
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return { ...actual, fetch: vi.fn() };
});
const settingsHolder = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('../workspace/user-settings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/user-settings.js')>();
  return { ...actual, getCachedUserSettings: () => settingsHolder.value ?? actual.getCachedUserSettings() };
});

import {
  withCapacityRetry,
  __resetForeignCooldownForTest,
  FOREIGN_BACKOFF_BASE_MS,
  OUTSIDE_WAIT_MS,
  type CapacityRetryOpts,
} from './capacity-retry.js';
import { ENDPOINT_UNLOAD_PAUSE_BASE_MS, ENDPOINT_UNLOAD_PAUSE_MAX_MS, ENDPOINT_UNLOAD_TIMEOUT_MS } from './endpoint-eviction.js';
import { analyzerEndpointSchema } from '../workspace/analyzer-endpoints.js';
import { DEFAULT_USER_SETTINGS } from '../workspace/user-settings.js';
import { _resetEndpointBusyForTest } from '../analyzer/analyzer-concurrency.js';
import { noteEndpointModelUsed, _resetEndpointRuntimeForTest } from '../analyzer/transports/endpoint-runtime.js';
import type { ComputeDevice } from './capacity-probe.js';

const mockFetch = vi.mocked(undiciFetch);
const K = 'cuda:0';
const ALL = 'http://127.0.0.1:8080/models/unload';
const PER_MODEL = 'http://127.0.0.1:8080/api/models/unload/{model}';

const ep = (id: string, gpu: string, unloadUrl: string) =>
  analyzerEndpointSchema.parse({ id, name: id.toUpperCase(), baseUrl: 'http://127.0.0.1:8080/v1', gpu, contextTokens: 8192, unloadUrl });
const useEndpoints = (...endpoints: ReturnType<typeof ep>[]) => {
  settingsHolder.value = { ...DEFAULT_USER_SETTINGS, analyzerEndpoints: endpoints };
};
const dev = (index: number): ComputeDevice => ({ kind: 'cuda', index, label: `cuda:${index}`, totalMb: 8_000, freeMb: 6_000, driverFreeMb: 500 });
const foreign = () =>
  new Response(JSON.stringify({ noCapacity: true, neededMb: 2_000, deviceKey: K, foreignOnly: true, foreignMb: 3_000 }), { status: 503 });
const ok = () => new Response(Buffer.from([1]), { status: 200 });

function opts(devices: ComputeDevice[], over: Partial<CapacityRetryOpts> = {}): CapacityRetryOpts {
  return {
    engine: 'qwen',
    pollMs: 0,
    maxAttempts: 3,
    capacityProbe: { read: async () => devices },
    isAnalysisInFlight: () => false,
    isAnalysisJobBusy: () => false,
    readOllamaResidency: async () => ({ totalVramMb: 0 }),
    describeBlockers: async () => [],
    isDesignResident: async () => false,
    ...over,
  };
}

async function run(devices: ComputeDevice[], over: Partial<CapacityRetryOpts> = {}) {
  let n = 0;
  const doPost = vi.fn(async (_s?: AbortSignal, _h?: Record<string, string>) => (n++ === 0 ? foreign() : ok()));
  const p = withCapacityRetry(doPost, opts(devices, over));
  await vi.advanceTimersByTimeAsync(5_000);
  await p;
  return doPost;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  __resetForeignCooldownForTest();
  _resetEndpointBusyForTest();
  _resetEndpointRuntimeForTest();
  mockFetch.mockReset();
  mockFetch.mockImplementation((async () => new Response('OK')) as unknown as typeof undiciFetch);
});
afterEach(() => {
  settingsHolder.value = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const bodies = () => mockFetch.mock.calls.map((c) => JSON.parse((c[1] as { body: string }).body));

describe('default restricted endpoint lever (#4995)', () => {
  it('sends no model-less {} POST when nothing is on record', async () => {
    useEndpoints(ep('all', K, ALL));
    await run([dev(0)]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('sends only per-model POSTs for models on record', async () => {
    useEndpoints(ep('all', K, ALL));
    noteEndpointModelUsed('all', 'm1');
    await run([dev(0)]);
    expect(bodies()).toEqual([{ model: 'm1' }]);
  });

  it("an 'any' endpoint is untouched on a two-CUDA-device probe", async () => {
    useEndpoints(ep('anyep', 'any', PER_MODEL));
    noteEndpointModelUsed('anyep', 'm1');
    await run([dev(0), dev(1)]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("an 'any' endpoint is used on a single-device probe", async () => {
    useEndpoints(ep('anyep', 'any', PER_MODEL));
    noteEndpointModelUsed('anyep', 'm1');
    await run([dev(0)]);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('an endpoint pinned to another card is untouched', async () => {
    useEndpoints(ep('other', 'cuda:1', PER_MODEL));
    noteEndpointModelUsed('other', 'm1');
    await run([dev(0), dev(1)]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('3 hanging models: each POST is capped to the time left, the phase stays within 25 s and falls through to step 4', async () => {
    useEndpoints(ep('swap', K, PER_MODEL));
    for (const m of ['a', 'b', 'c']) noteEndpointModelUsed('swap', m);
    let clock = 1_000_000;
    const timeouts: number[] = [];
    const real = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => { timeouts.push(ms); return real(ms); });
    mockFetch.mockImplementation((async () => { clock += timeouts[timeouts.length - 1]; throw new Error('timeout'); }) as unknown as typeof undiciFetch);
    const start = clock;
    const doPost = await run([dev(0)], { now: () => clock });
    expect(timeouts).toEqual([10_000, 10_000, 5_000]);
    expect(clock - start).toBeLessThanOrEqual(25_000);
    expect(doPost).toHaveBeenCalledTimes(2); // refused, then the headerless step-4 re-post
    expect(doPost.mock.calls[1][1]).toBeUndefined();
  });

  it('an abort mid-POST rejects with the abort reason, sends no further POST and no re-post', async () => {
    useEndpoints(ep('swap', K, PER_MODEL));
    for (const m of ['a', 'b']) noteEndpointModelUsed('swap', m);
    const ctrl = new AbortController();
    mockFetch.mockImplementation(((_u: string, init: { signal: AbortSignal }) => new Promise((_res, rej) => {
      init.signal.addEventListener('abort', () => rej(new Error('fetch aborted')), { once: true });
      queueMicrotask(() => ctrl.abort());
    })) as unknown as typeof undiciFetch);
    const doPost = vi.fn(async () => foreign());
    await expect(withCapacityRetry(doPost, opts([dev(0)], { signal: ctrl.signal }))).rejects.toMatchObject({ name: 'AbortError' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(doPost).toHaveBeenCalledTimes(1);
  });
});

/* #5026 — the issue's own render, replayed through the same production wiring: a per-sentence render, one
   withCapacityRetry call per sentence, on fake timers (so `Date.now`, the default `now`, drives the back-off, the
   3 s wait and the unload pauses together). */
describe('#5026 replay through the default restricted endpoint lever', () => {
  const SENTENCE_GAP_MS = 1_000;
  const MODELS = ['a', 'b'];

  /** A sidecar that is full of outside usage: a refuse-mode post without the card in the Allow list is admitted
      once if something just freed the card (the re-check), and refused otherwise (the card has filled again). */
  function reloadingSidecar() {
    const card = { freed: false };
    const doPost = async (_s?: AbortSignal, headers?: Record<string, string>) => {
      if (!headers || (headers['X-Capacity-Foreign-Allow'] ?? '').split(',').includes(K)) return ok();
      if (!card.freed) return foreign();
      card.freed = false;
      return ok();
    };
    return { card, doPost };
  }

  /** Drives a fake-timer call to completion in 250 ms steps (a counter, not a deadline). */
  async function drive<T>(p: Promise<T>): Promise<T> {
    let done = false;
    const watched = p.finally(() => {
      done = true;
    });
    for (let i = 0; i < 2_000 && !done; i++) await vi.advanceTimersByTimeAsync(250);
    return watched;
  }

  /** Renders sentences for `totalMs`. Returns the total time calls spent in the outside-usage phase. */
  async function render(totalMs: number, doPost: ReturnType<typeof reloadingSidecar>['doPost'], over: Partial<CapacityRetryOpts>, beforeSentence = () => {}) {
    const t0 = Date.now();
    let stalledMs = 0;
    let phaseStart = 0;
    const onOutsidePhase = (state: 'start' | 'end') => {
      if (state === 'start') phaseStart = Date.now();
      else stalledMs += Date.now() - phaseStart;
    };
    while (Date.now() - t0 < totalMs) {
      beforeSentence();
      await drive(withCapacityRetry(doPost, opts([dev(0)], { ...over, onOutsidePhase })));
      await vi.advanceTimersByTimeAsync(SENTENCE_GAP_MS);
    }
    return stalledMs;
  }

  const postsFor = (model: string) => bodies().filter((b) => b.model === model).length;

  it('#5026 replay: a reloading Ollama plus a hanging two-model endpoint stall a 10-minute per-sentence render for a bounded time', async () => {
    const TOTAL_MS = 600_000;
    useEndpoints(ep('swap', K, PER_MODEL));
    for (const m of MODELS) noteEndpointModelUsed('swap', m);
    /* Each unload POST hangs until its own timeout, then rejects, on the fake clock. */
    const timeouts: number[] = [];
    const real = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => { timeouts.push(ms); return real(ms); });
    mockFetch.mockImplementation((() => {
      const ms = timeouts[timeouts.length - 1];
      return new Promise((_res, rej) => {
        setTimeout(() => rej(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), ms);
      });
    }) as unknown as typeof undiciFetch);
    const { card, doPost } = reloadingSidecar();
    const evictOllama = vi.fn(async () => { card.freed = true; });

    const stalledMs = await render(TOTAL_MS, doPost, {
      readOllamaResidency: async () => ({ totalVramMb: 4_000 }),
      analyzerEvictWouldHelp: async () => true,
      evictOllama,
    });

    /* (a) A model's n-th POST cannot start before the n-1 earlier ones have each hung for ENDPOINT_UNLOAD_TIMEOUT_MS
       (10 s) and then sat out a pause that starts at ENDPOINT_UNLOAD_PAUSE_BASE_MS (30 s) and doubles up to
       ENDPOINT_UNLOAD_PAUSE_MAX_MS (600 s). Earliest starts: 0, 40, 110, 240, 490, 980 s — five fit in 600 s. */
    let maxPostsPerModel = 0;
    for (let at = 0, pause = ENDPOINT_UNLOAD_PAUSE_BASE_MS; at < TOTAL_MS; pause = Math.min(pause * 2, ENDPOINT_UNLOAD_PAUSE_MAX_MS)) {
      maxPostsPerModel++;
      at += ENDPOINT_UNLOAD_TIMEOUT_MS + pause;
    }
    expect(maxPostsPerModel).toBe(5);
    for (const m of MODELS) {
      expect.soft(postsFor(m), `unload POSTs for model ${m}`).toBeGreaterThan(0);
      expect.soft(postsFor(m), `unload POSTs for model ${m}`).toBeLessThanOrEqual(maxPostsPerModel);
    }

    /* (b) Stalled time is the hanging POSTs from (a), 2 models x 5 x 10 s = 100 s, plus OUTSIDE_WAIT_MS (3 s) in each
       Ollama phase. A phase is that 3 s at least and is followed by FOREIGN_BACKOFF_BASE_MS (30 s) with no phase,
       so at most floor(600 / 33) + 1 = 19 start in 600 s: 57 s. Bound 157 s; measured 145 s, 276 s with the pause skip disabled. */
    const maxPhases = Math.floor(TOTAL_MS / (OUTSIDE_WAIT_MS + FOREIGN_BACKOFF_BASE_MS)) + 1;
    const maxStalledMs = MODELS.length * maxPostsPerModel * ENDPOINT_UNLOAD_TIMEOUT_MS + maxPhases * OUTSIDE_WAIT_MS;
    expect.soft(stalledMs, 'ms stalled in the outside-usage phase').toBeLessThanOrEqual(maxStalledMs);

    /* (c) A working lever keeps the flat back-off: outside the stalled time, an eviction comes round every 30 s plus
       at most the 1 s between sentences. One fewer is allowed for the render's end. An escalating back-off
       (30, 60, 120, 240 s) would manage about five. */
    const flatCadenceEvictions = Math.floor((TOTAL_MS - stalledMs) / (FOREIGN_BACKOFF_BASE_MS + SENTENCE_GAP_MS));
    expect.soft(evictOllama.mock.calls.length, 'Ollama evictions').toBeGreaterThanOrEqual(flatCadenceEvictions - 1);
  });

  it('#5026 replay: the same endpoint with a working Unload URL keeps being unloaded at the flat cadence', async () => {
    const TOTAL_MS = 300_000;
    useEndpoints(ep('swap', K, PER_MODEL));
    const { card, doPost } = reloadingSidecar();
    const sentAt: number[] = [];
    mockFetch.mockImplementation((async () => {
      sentAt.push(Date.now());
      card.freed = true;
      return new Response('OK');
    }) as unknown as typeof undiciFetch);

    /* The models are used again between sentences, so they are back on record after every successful unload.
       No Ollama here: the endpoint is the only lever. */
    await render(TOTAL_MS, doPost, {}, () => {
      for (const m of MODELS) noteEndpointModelUsed('swap', m);
    });

    /* One phase every 3 s wait + 30 s back-off + at most 1 s between sentences, each unloading both models. A pause
       started for this working endpoint would stretch a gap past that. */
    const maxGapMs = OUTSIDE_WAIT_MS + FOREIGN_BACKOFF_BASE_MS + SENTENCE_GAP_MS;
    const phaseStarts = [...new Set(sentAt)];
    expect(phaseStarts.length).toBeGreaterThanOrEqual(Math.floor(TOTAL_MS / maxGapMs));
    for (let i = 1; i < phaseStarts.length; i++) expect(phaseStarts[i] - phaseStarts[i - 1]).toBeLessThanOrEqual(maxGapMs);
    for (const m of MODELS) expect(postsFor(m)).toBe(phaseStarts.length);
  });
});
