import { describe, it, expect, vi, beforeEach } from 'vitest';
import { evictEndpointsOnDevice } from './endpoint-eviction.js';
import { analyzerEndpointSchema } from '../workspace/analyzer-endpoints.js';
import { DEFAULT_USER_SETTINGS, type UserSettings } from '../workspace/user-settings.js';
import { _resetEndpointBusyForTest } from '../analyzer/analyzer-concurrency.js';
import { _resetEndpointRuntimeForTest } from '../analyzer/transports/endpoint-runtime.js';

/* #4995 — the outside-usage restriction of evictEndpointsOnDevice: only endpoints pinned to the
   card (`any` only on request) and only per-model POSTs for models on record. */

beforeEach(() => {
  _resetEndpointBusyForTest();
  _resetEndpointRuntimeForTest();
});

const ep = (id: string, gpu: string, unloadUrl?: string) =>
  analyzerEndpointSchema.parse({
    id,
    name: id.toUpperCase(),
    baseUrl: 'http://127.0.0.1:8080/v1',
    gpu,
    contextTokens: 8192,
    ...(unloadUrl ? { unloadUrl } : {}),
  });
const settings = (endpoints: ReturnType<typeof ep>[]): UserSettings => ({
  ...DEFAULT_USER_SETTINGS,
  analyzerEndpoints: endpoints,
});
const idle = () => false;
const ALL = 'http://127.0.0.1:8080/models/unload';
const PER_MODEL = 'http://127.0.0.1:8080/api/models/unload/{model}';

describe('evictEndpointsOnDevice — outsideUsage restriction (#4995)', () => {
  it('never sends the model-less {} POST: nothing on record means no request', async () => {
    const fetch = vi.fn(async () => new Response('OK'));
    const s = settings([ep('all', 'cuda:0', ALL)]);
    const out = await evictEndpointsOnDevice('cuda:0', {
      fetch: fetch as never,
      settings: () => s,
      servedModels: () => [],
      isEndpointBusy: idle,
      outsideUsage: { allowAny: false },
    });
    expect(out).toEqual({ attempted: 0, unloaded: 0 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('still sends a per-model POST for a model on record', async () => {
    const fetch = vi.fn(async (_url: string, _init?: unknown) => new Response('OK'));
    const s = settings([ep('all', 'cuda:0', ALL)]);
    const out = await evictEndpointsOnDevice('cuda:0', {
      fetch: fetch as never,
      settings: () => s,
      servedModels: () => ['m1'],
      isEndpointBusy: idle,
      forgetServedModel: () => {},
      outsideUsage: { allowAny: false },
    });
    expect(out).toEqual({ attempted: 1, unloaded: 1 });
    expect(JSON.parse((fetch.mock.calls[0][1] as { body: string }).body)).toEqual({ model: 'm1' });
  });

  it("an 'any' endpoint is untouched unless allowAny; an endpoint pinned to another card never is", async () => {
    const fetch = vi.fn(async (_url: string, _init?: unknown) => new Response('OK'));
    const s = settings([
      ep('anyep', 'any', PER_MODEL),
      ep('own', 'cuda:0', PER_MODEL),
      ep('other', 'cuda:1', PER_MODEL),
    ]);
    const deps = {
      fetch: fetch as never,
      settings: () => s,
      servedModels: () => ['m1'],
      isEndpointBusy: idle,
      forgetServedModel: () => {},
    };
    await evictEndpointsOnDevice('cuda:0', { ...deps, outsideUsage: { allowAny: false } });
    expect(fetch.mock.calls.map((c) => c[0])).toEqual([
      'http://127.0.0.1:8080/api/models/unload/m1',
    ]);
    fetch.mockClear();
    await evictEndpointsOnDevice('cuda:0', { ...deps, outsideUsage: { allowAny: true } });
    expect(fetch).toHaveBeenCalledTimes(2); // 'any' + own, never 'other'
  });

  it('the LM Studio instance_id retry works on the restricted path: one retry, one unload', async () => {
    const fetch = vi.fn(async (_url: string, init?: unknown) => {
      const body = JSON.parse((init as { body: string }).body) as Record<string, string>;
      return 'instance_id' in body
        ? new Response('{"ok":true}', { status: 200 })
        : new Response(
            JSON.stringify({ error: { message: 'instance_id is required', param: 'instance_id' } }),
            { status: 400 },
          );
    });
    const s = settings([ep('lm', 'cuda:0', ALL)]);
    const out = await evictEndpointsOnDevice('cuda:0', {
      fetch: fetch as never,
      settings: () => s,
      servedModels: () => ['m1'],
      isEndpointBusy: idle,
      forgetServedModel: () => {},
      outsideUsage: { allowAny: false },
    });
    expect(out).toEqual({ attempted: 1, unloaded: 1 });
    expect(fetch.mock.calls.map((c) => JSON.parse((c[1] as { body: string }).body))).toEqual([
      { model: 'm1' },
      { instance_id: 'm1' },
    ]);
  });

  it('limits: each POST timeout is capped to the time left, and once the deadline passes no further POST is sent (3 hanging models)', async () => {
    let clock = 1_000;
    const timeouts: number[] = [];
    const real = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      timeouts.push(ms);
      return real(ms);
    });
    // A hanging server: the POST "times out" after the budget it was given elapsed on the injected clock.
    const fetch = vi.fn(async () => {
      clock += timeouts[timeouts.length - 1];
      throw new Error('timeout');
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = settings([ep('swap', 'cuda:0', PER_MODEL)]);
    const out = await evictEndpointsOnDevice('cuda:0', {
      fetch: fetch as never,
      settings: () => s,
      servedModels: () => ['a', 'b', 'c'],
      isEndpointBusy: idle,
      forgetServedModel: () => {},
      outsideUsage: { allowAny: false },
      limits: { deadline: 1_000 + 25_000, now: () => clock },
    });
    expect(timeouts).toEqual([10_000, 10_000, 5_000]);
    expect(clock - 1_000).toBeLessThanOrEqual(25_000);
    expect(out.unloaded).toBe(0);
    vi.restoreAllMocks();
    // Already past the deadline: nothing is sent at all.
    const f2 = vi.fn(async () => new Response('OK'));
    const none = await evictEndpointsOnDevice('cuda:0', {
      fetch: f2 as never,
      settings: () => s,
      servedModels: () => ['a'],
      isEndpointBusy: idle,
      outsideUsage: { allowAny: false },
      limits: { deadline: 5, now: () => 10 },
    });
    expect(none).toEqual({ attempted: 0, unloaded: 0 });
    expect(f2).not.toHaveBeenCalled();
  });

  it('limits: an abort mid-POST rejects with the abort reason, counts no failure and sends no further POST', async () => {
    const ctrl = new AbortController();
    const fetch = vi.fn(
      (_url: string, init?: unknown) =>
        new Promise<Response>((_res, rej) => {
          (init as { signal: AbortSignal }).signal.addEventListener(
            'abort',
            () => rej(new Error('aborted fetch')),
            { once: true },
          );
          queueMicrotask(() => ctrl.abort());
        }),
    );
    const outcomes = new Map();
    const s = settings([ep('swap', 'cuda:0', PER_MODEL)]);
    await expect(
      evictEndpointsOnDevice('cuda:0', {
        fetch: fetch as never,
        settings: () => s,
        servedModels: () => ['a', 'b'],
        isEndpointBusy: idle,
        endpointOutcomes: outcomes,
        outsideUsage: { allowAny: false },
        limits: { deadline: Date.now() + 25_000, signal: ctrl.signal },
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(outcomes.get('swap')?.failed ?? 0).toBe(0);
  });

  it('limits: a first POST that answers after the deadline sends no instance_id retry, records nothing and hands the slot back (#4995)', async () => {
    let clock = 1_000;
    const fetch = vi.fn(async (_url: string, _init?: unknown) => {
      clock += 26_000; // the 400 arrives after the phase budget (deadline = 1_000 + 25_000) is spent
      return new Response(
        JSON.stringify({ error: { message: 'instance_id is required', param: 'instance_id' } }),
        { status: 400 },
      );
    });
    const outcomes = new Map();
    const attempted = new Set<string>();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = settings([ep('lm', 'cuda:0', ALL)]);
    const out = await evictEndpointsOnDevice('cuda:0', {
      fetch: fetch as never,
      settings: () => s,
      servedModels: () => ['m1'],
      isEndpointBusy: idle,
      forgetServedModel: () => {},
      endpointOutcomes: outcomes,
      attemptedEndpoints: attempted,
      outsideUsage: { allowAny: false },
      limits: { deadline: 1_000 + 25_000, now: () => clock },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(out).toEqual({ attempted: 0, unloaded: 0 });
    expect(attempted.size).toBe(0);
    expect(outcomes.get('lm')?.failed ?? 0).toBe(0);
    expect(warn).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('without the limits option the instance_id retry is unchanged (no budget to run out of)', async () => {
    const fetch = vi.fn(async (_url: string, init?: unknown) => {
      const body = JSON.parse((init as { body: string }).body) as Record<string, string>;
      return 'instance_id' in body
        ? new Response('{"ok":true}', { status: 200 })
        : new Response(
            JSON.stringify({ error: { message: 'instance_id is required', param: 'instance_id' } }),
            { status: 400 },
          );
    });
    const s = settings([ep('lm', 'cuda:0', ALL)]);
    const out = await evictEndpointsOnDevice('cuda:0', {
      fetch: fetch as never,
      settings: () => s,
      servedModels: () => ['m1'],
      isEndpointBusy: idle,
      forgetServedModel: () => {},
    });
    expect(out).toEqual({ attempted: 1, unloaded: 1 });
  });

  it("without the option, today's behaviour: model-less POST and any-endpoint both still happen", async () => {
    const fetch = vi.fn(async () => new Response('OK'));
    const s = settings([ep('all', 'any', ALL)]);
    const out = await evictEndpointsOnDevice('cuda:0', {
      fetch: fetch as never,
      settings: () => s,
      servedModels: () => [],
      isEndpointBusy: idle,
    });
    expect(out).toEqual({ attempted: 1, unloaded: 1 });
  });
});
