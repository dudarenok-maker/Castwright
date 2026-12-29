import { describe, it, expect, vi, afterEach } from 'vitest';
import { evictIdleQwenBase } from './evict-idle-tts.js';
import { withCapacityRetry } from './capacity-retry.js';
import { reconcileResidentQwenTiers } from '../tts/ensure-sidecar-loaded.js';

/* #6417 (owner decision, 2026-12-28) — the two Qwen tiers never evict each
   other, anywhere. The reachable case: another op holds a booking on the card,
   so the sidecar's kept-tier admission refuses a Qwen op, and this lever must
   not then unload the other tier. Real retry loop, real lever, real reconcile
   against a fetch-mocked sidecar. */

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return {
    ...actual,
    fetch: (...args: unknown[]) => (globalThis.fetch as unknown as (...a: unknown[]) => unknown)(...args),
  };
});

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
  vi.restoreAllMocks();
});

function sidecar(health: Record<string, unknown>) {
  const unloads: Array<Record<string, unknown>> = [];
  global.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/health')) return { ok: true, json: async () => health };
    if (url.endsWith('/unload')) {
      unloads.push(JSON.parse((init?.body as string) ?? '{}'));
      return { ok: true, json: async () => ({}) };
    }
    throw new Error(`unexpected ${url}`);
  }) as unknown as typeof fetch;
  return unloads;
}

/** One refusal (the booking), then the retry succeeds (the booking released). */
async function refusedOnce(
  modelKey: 'qwen3-tts-0.6b' | 'qwen3-tts-1.7b',
  health: Record<string, unknown>,
  purpose?: 'mint',
) {
  let calls = 0;
  const res = await withCapacityRetry(
    async () => {
      calls += 1;
      return calls === 1
        ? new Response(JSON.stringify({ noCapacity: true, neededMb: 6144, deviceKey: 'cuda:0' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          })
        : new Response('ok', { status: 200 });
    },
    {
      engine: 'qwen',
      analyzerEvictWouldHelp: async () => false,
      evictEndpoints: async () => ({ attempted: 0, unloaded: 0 }),
      isDesignResident: async () => false,
      describeBlockers: async () => [],
      pollMs: 0,
      evictIdleTts: (deviceKey, quiet) =>
        evictIdleQwenBase({
          modelKey,
          purpose,
          deviceKey,
          quiet,
          _isAnyGenerationActive: () => false,
          _probeHealth: async () => health,
          _reconcile: (keep, signal, out) => reconcileResidentQwenTiers(keep, signal, out),
        }),
    },
  );
  expect(res.status).toBe(200);
}

const BOTH = { qwen_loaded: true, qwen_base17_loaded: true, kokoro_loaded: false };

describe('the two Qwen tiers never evict each other (#6417)', () => {
  it('a refused Quality (1.7B) op never unloads the 0.6B', async () => {
    const unloads = sidecar(BOTH);
    await refusedOnce('qwen3-tts-1.7b', { qwenLoaded: true, kokoroLoaded: false });
    expect(unloads).toEqual([]);
  });

  it('a refused Standard (0.6B) op never unloads the 1.7B', async () => {
    const unloads = sidecar(BOTH);
    await refusedOnce('qwen3-tts-0.6b', { qwenLoaded: true, kokoroLoaded: false });
    expect(unloads).toEqual([]);
  });

  it('a refused variant mint (a 1.7B-Base op) never unloads the 0.6B', async () => {
    const unloads = sidecar(BOTH);
    await refusedOnce('qwen3-tts-0.6b', { qwenLoaded: true, kokoroLoaded: false }, 'mint');
    expect(unloads).toEqual([]);
  });

  it('a refused Quality op still unloads an on-GPU Kokoro, and only that', async () => {
    const unloads = sidecar({ ...BOTH, kokoro_loaded: true });
    await refusedOnce('qwen3-tts-1.7b', {
      qwenLoaded: true,
      kokoroLoaded: true,
      devices: { kokoro: 'cuda' },
    });
    expect(unloads).toEqual([{ engine: 'kokoro' }]);
  });
});
