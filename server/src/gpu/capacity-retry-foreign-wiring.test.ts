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

import { withCapacityRetry, __resetForeignCooldownForTest, type CapacityRetryOpts } from './capacity-retry.js';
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
