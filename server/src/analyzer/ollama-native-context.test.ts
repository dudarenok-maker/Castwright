/* #5801 step 1 — the native-context cache. Every network call goes through the injected fetchImpl
   and the injected clock; nothing reaches a live Ollama. */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import {
  _resetOllamaNativeContextForTest,
  getCachedOllamaNativeContext,
  parseNativeContext,
  servedNumCtx,
  warmOllamaNativeContext,
} from './ollama-native-context.js';
import { getResolvedOllamaUrl } from '../config/ollama-resolved.js';

const show = (info: Record<string, unknown>) => ({ model_info: info });
const okFetch = (body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));

let warnSpy: MockInstance<(...args: unknown[]) => void>;
let url: string;

beforeEach(() => {
  _resetOllamaNativeContextForTest();
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  url = getResolvedOllamaUrl();
});
afterEach(() => {
  warnSpy.mockRestore();
  _resetOllamaNativeContextForTest();
});

const fallbackLogs = () => warnSpy.mock.calls.filter((c) => String(c[0]).includes('falling back to the configured num_ctx'));

describe('parseNativeContext', () => {
  it('reads <arch>.context_length whatever the architecture prefix', () => {
    expect(parseNativeContext(show({ 'gemma2.context_length': 8192 }))).toBe(8192);
    expect(parseNativeContext(show({ 'phi3.context_length': 4096 }))).toBe(4096);
    expect(
      parseNativeContext(show({ 'general.parameter_count': 4000000000, 'qwen35.block_count': 32, 'qwen35.context_length': 262144 })),
    ).toBe(262144);
  });

  it('is undefined for anything that is not a positive integer context entry', () => {
    expect(parseNativeContext({})).toBeUndefined();
    expect(parseNativeContext(null)).toBeUndefined();
    expect(parseNativeContext({ model_info: null })).toBeUndefined();
    expect(parseNativeContext(show({ 'gemma2.context_length': '8192' }))).toBeUndefined();
    expect(parseNativeContext(show({ 'gemma2.context_length': 0 }))).toBeUndefined();
    expect(parseNativeContext(show({ 'gemma2.context_length': -1 }))).toBeUndefined();
    expect(parseNativeContext(show({ 'gemma2.context_length': 4096.5 }))).toBeUndefined();
    expect(parseNativeContext(show({ 'gemma2.context_length': null }))).toBeUndefined();
  });
});

describe('warm + read', () => {
  it('caches the native window, shares :latest, and clamps without ever raising', async () => {
    const fetchImpl = okFetch(show({ 'gemma2.context_length': 8192 }));
    await warmOllamaNativeContext(url, 'gemma2:2b', { fetchImpl });
    expect(getCachedOllamaNativeContext('gemma2:2b')).toBe(8192);
    expect(servedNumCtx('gemma2:2b', 32768)).toBe(8192);
    expect(servedNumCtx('gemma2:2b', 4096)).toBe(4096);
    expect(servedNumCtx('unknown:tag', 32768)).toBe(32768);

    await warmOllamaNativeContext(url, 'phi3', { fetchImpl: okFetch(show({ 'phi3.context_length': 4096 })) });
    expect(getCachedOllamaNativeContext('phi3:latest')).toBe(4096);

    await warmOllamaNativeContext(url, 'qwen3.5:4b', { fetchImpl: okFetch(show({ 'qwen35.context_length': 262144 })) });
    expect(servedNumCtx('qwen3.5:4b', 32768)).toBe(32768);
  });

  it('posts the model to /api/show', async () => {
    const fetchImpl = okFetch(show({ 'gemma2.context_length': 8192 }));
    await warmOllamaNativeContext(`${url}/`, 'gemma2:2b', { fetchImpl });
    const [target, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(target).toBe(`${url}/api/show`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ model: 'gemma2:2b' });
  });
});

describe('fallback', () => {
  const failures: Array<[string, () => Promise<Response>]> = [
    ['a non-200', async () => new Response('nope', { status: 500 })],
    [
      'a thrown fetch',
      async () => {
        throw new Error('ECONNREFUSED');
      },
    ],
    ['a body that is not JSON', async () => new Response('<html>', { status: 200 })],
    ['a body without a context entry', async () => new Response(JSON.stringify(show({ 'general.name': 'x' })), { status: 200 })],
  ];
  for (const [name, impl] of failures) {
    it(`${name}: caches nothing, resolves, logs once, backs off 60 s`, async () => {
      let t = 1_000_000;
      const fetchImpl = vi.fn(impl);
      const opts = { fetchImpl: fetchImpl as unknown as typeof fetch, now: () => t };
      await expect(warmOllamaNativeContext(url, 'gemma2:2b', opts)).resolves.toBeUndefined();
      expect(getCachedOllamaNativeContext('gemma2:2b')).toBeUndefined();
      expect(servedNumCtx('gemma2:2b', 32768)).toBe(32768);
      expect(fallbackLogs()).toHaveLength(1);
      expect(String(fallbackLogs()[0][0])).toContain('gemma2:2b');

      t += 30_000;
      await warmOllamaNativeContext(url, 'gemma2:2b', opts);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(fallbackLogs()).toHaveLength(1);

      t += 31_000;
      await warmOllamaNativeContext(url, 'gemma2:2b', opts);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    });
  }
});

describe('stale-while-revalidate', () => {
  it('serves the value past the TTL, re-warms, and keeps it when the re-warm fails', async () => {
    let t = 1_000_000;
    const good = okFetch(show({ 'gemma2.context_length': 8192 }));
    await warmOllamaNativeContext(url, 'gemma2:2b', { fetchImpl: good, now: () => t });
    t += 9 * 60_000;
    await warmOllamaNativeContext(url, 'gemma2:2b', { fetchImpl: good, now: () => t });
    expect(good).toHaveBeenCalledTimes(1);

    t += 2 * 60_000;
    expect(getCachedOllamaNativeContext('gemma2:2b')).toBe(8192);
    const bad = vi.fn(async () => new Response('x', { status: 503 }));
    await warmOllamaNativeContext(url, 'gemma2:2b', { fetchImpl: bad as unknown as typeof fetch, now: () => t });
    expect(bad).toHaveBeenCalledTimes(1);
    expect(getCachedOllamaNativeContext('gemma2:2b')).toBe(8192);
    expect(servedNumCtx('gemma2:2b', 32768)).toBe(8192);
  });
});

describe('concurrency and abort', () => {
  it('shares one request between simultaneous warms', async () => {
    const fetchImpl = okFetch(show({ 'gemma2.context_length': 8192 }));
    await Promise.all([
      warmOllamaNativeContext(url, 'gemma2:2b', { fetchImpl }),
      warmOllamaNativeContext(url, 'gemma2:2b', { fetchImpl }),
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(getCachedOllamaNativeContext('gemma2:2b')).toBe(8192);
  });

  it('an already-aborted signal resolves without a fetch and caches nothing', async () => {
    const fetchImpl = okFetch(show({ 'gemma2.context_length': 8192 }));
    await warmOllamaNativeContext(url, 'gemma2:2b', { fetchImpl, signal: AbortSignal.abort() });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(getCachedOllamaNativeContext('gemma2:2b')).toBeUndefined();
  });

  it('a caller abort releases only that caller; the other still learns the value', async () => {
    let release: (r: Response) => void = () => undefined;
    const fetchImpl = vi.fn(() => new Promise<Response>((resolve) => (release = resolve)));
    const ac = new AbortController();
    const a = warmOllamaNativeContext(url, 'gemma2:2b', { fetchImpl: fetchImpl as unknown as typeof fetch, signal: ac.signal });
    const b = warmOllamaNativeContext(url, 'gemma2:2b', { fetchImpl: fetchImpl as unknown as typeof fetch });
    ac.abort();
    await a;
    release(new Response(JSON.stringify(show({ 'gemma2.context_length': 8192 })), { status: 200 }));
    await b;
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(getCachedOllamaNativeContext('gemma2:2b')).toBe(8192);
  });

  /* "Every waiter left" is not a failed lookup: recording a 60 s backoff would make the resumed run size
     unclamped, so nothing is logged or backed off and the next warm asks again. */
  it('when every waiter leaves mid-lookup, nothing is logged or backed off, and the next warm asks again', async () => {
    const hang = vi.fn(
      (_u: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const ac = new AbortController();
    const first = warmOllamaNativeContext(url, 'gemma2:2b', { fetchImpl: hang as unknown as typeof fetch, signal: ac.signal });
    ac.abort();
    await first;
    await new Promise((r) => setTimeout(r, 0)); // let the cancelled lookup's own catch run
    expect(fallbackLogs()).toHaveLength(0);
    const fetchImpl = okFetch(show({ 'gemma2.context_length': 8192 }));
    await warmOllamaNativeContext(url, 'gemma2:2b', { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(getCachedOllamaNativeContext('gemma2:2b')).toBe(8192);
  });

  it('a fetch that never settles is released by the timeout and caches nothing', async () => {
    const fetchImpl = vi.fn(
      (_u: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    await warmOllamaNativeContext(url, 'gemma2:2b', { fetchImpl: fetchImpl as unknown as typeof fetch, timeoutMs: 20 });
    expect(getCachedOllamaNativeContext('gemma2:2b')).toBeUndefined();
  });
});
