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
  analyzerEndpointSchema.parse({ id, name: id.toUpperCase(), baseUrl: 'http://127.0.0.1:8080/v1', gpu, contextTokens: 8192, ...(unloadUrl ? { unloadUrl } : {}) });
const settings = (endpoints: ReturnType<typeof ep>[]): UserSettings => ({ ...DEFAULT_USER_SETTINGS, analyzerEndpoints: endpoints });
const idle = () => false;
const ALL = 'http://127.0.0.1:8080/models/unload';
const PER_MODEL = 'http://127.0.0.1:8080/api/models/unload/{model}';

describe('evictEndpointsOnDevice — outsideUsage restriction (#4995)', () => {
  it('never sends the model-less {} POST: nothing on record means no request', async () => {
    const fetch = vi.fn(async () => new Response('OK'));
    const s = settings([ep('all', 'cuda:0', ALL)]);
    const out = await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, servedModels: () => [], isEndpointBusy: idle, outsideUsage: { allowAny: false } });
    expect(out).toEqual({ attempted: 0, unloaded: 0 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('still sends a per-model POST for a model on record', async () => {
    const fetch = vi.fn(async (_url: string, _init?: unknown) => new Response('OK'));
    const s = settings([ep('all', 'cuda:0', ALL)]);
    const out = await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, servedModels: () => ['m1'], isEndpointBusy: idle, forgetServedModel: () => {}, outsideUsage: { allowAny: false } });
    expect(out).toEqual({ attempted: 1, unloaded: 1 });
    expect(JSON.parse((fetch.mock.calls[0][1] as { body: string }).body)).toEqual({ model: 'm1' });
  });

  it("an 'any' endpoint is untouched unless allowAny; an endpoint pinned to another card never is", async () => {
    const fetch = vi.fn(async (_url: string, _init?: unknown) => new Response('OK'));
    const s = settings([ep('anyep', 'any', PER_MODEL), ep('own', 'cuda:0', PER_MODEL), ep('other', 'cuda:1', PER_MODEL)]);
    const deps = { fetch: fetch as never, settings: () => s, servedModels: () => ['m1'], isEndpointBusy: idle, forgetServedModel: () => {} };
    await evictEndpointsOnDevice('cuda:0', { ...deps, outsideUsage: { allowAny: false } });
    expect(fetch.mock.calls.map((c) => c[0])).toEqual(['http://127.0.0.1:8080/api/models/unload/m1']);
    fetch.mockClear();
    await evictEndpointsOnDevice('cuda:0', { ...deps, outsideUsage: { allowAny: true } });
    expect(fetch).toHaveBeenCalledTimes(2); // 'any' + own, never 'other'
  });

  it('without the option, today\'s behaviour: model-less POST and any-endpoint both still happen', async () => {
    const fetch = vi.fn(async () => new Response('OK'));
    const s = settings([ep('all', 'any', ALL)]);
    const out = await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, servedModels: () => [], isEndpointBusy: idle });
    expect(out).toEqual({ attempted: 1, unloaded: 1 });
  });
});
