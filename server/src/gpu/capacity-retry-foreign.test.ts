import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  withCapacityRetry,
  parseNoCapacity,
  createHardTimeoutAbortReason,
  __resetForeignCooldownForTest,
  type CapacityRetryOpts,
} from './capacity-retry.js';
import type { ComputeDevice } from './capacity-probe.js';
import {
  markReviewBusy,
  clearReviewBusy,
  markDesignBusy,
  clearDesignBusy,
} from '../tts/design-lock.js';

/* #4995 T4 — the outside-usage phase of withCapacityRetry: a `foreignOnly` advisory refusal means
   the card is full because of OTHER processes. Only the levers Castwright owns are tried; if none
   frees anything the call loads anyway, as before. An ordinary refusal is today's path, untouched. */

const K = 'cuda:0';
const REFUSE = 'X-Capacity-Foreign';
const ALLOW = 'X-Capacity-Foreign-Allow';

function refusal(extra: Record<string, unknown> = {}, deviceKey = K): Response {
  return new Response(JSON.stringify({ noCapacity: true, neededMb: 2_000, deviceKey, ...extra }), {
    status: 503,
    headers: { 'content-type': 'application/json' },
  });
}
const foreign = (deviceKey = K, foreignMb = 3_000) =>
  refusal({ foreignOnly: true, foreignMb }, deviceKey);
const ok = () => new Response(Buffer.from([1, 2]), { status: 200 });

function dev(
  index: number,
  driverFreeMb: number | null | undefined,
  freeMb = 6_000,
): ComputeDevice {
  return {
    kind: 'cuda',
    index,
    label: `cuda:${index}`,
    totalMb: 8_000,
    freeMb,
    ...(driverFreeMb === undefined ? {} : { driverFreeMb }),
  };
}

type Post = { headers: Record<string, string> | undefined };

/** doPost that answers from a script (the last answer repeats) and records the headers of every attempt. */
function scripted(answers: Array<() => Response>) {
  const posts: Post[] = [];
  const doPost = vi.fn(async (_signal?: AbortSignal, headers?: Record<string, string>) => {
    posts.push({ headers });
    return answers[Math.min(posts.length - 1, answers.length - 1)]();
  });
  return { doPost, posts };
}

const noOllama = async () => ({ totalVramMb: 0, models: [] as string[], reachable: true });
const someOllama = async () => ({ totalVramMb: 4_000, models: ['gemma'], reachable: true });

function opts(over: Partial<CapacityRetryOpts> = {}): CapacityRetryOpts {
  return {
    engine: 'qwen',
    pollMs: 0,
    maxAttempts: 3,
    capacityProbe: { read: async () => [dev(0, 500)] },
    isAnalysisInFlight: () => false,
    isAnalysisJobBusy: () => false,
    readOllamaResidency: noOllama,
    expectedAnalyzerDevice: () => '',
    evictOllama: vi.fn(async () => {}),
    analyzerEvictWouldHelp: async () => true,
    evictEndpoints: vi.fn(async () => ({ attempted: 0, unloaded: 0 })),
    evictEndpointsForeign: vi.fn(async () => ({ attempted: 0, unloaded: 0 })),
    endpointUnloadNotes: () => [],
    describeBlockers: async () => [],
    isDesignResident: async () => false,
    ...over,
  };
}

beforeEach(() => {
  __resetForeignCooldownForTest();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('opt-in header', () => {
  it('the first attempt carries X-Capacity-Foreign: refuse and no Allow', async () => {
    const { doPost, posts } = scripted([ok]);
    await withCapacityRetry(doPost, opts());
    expect(posts[0].headers).toEqual({ [REFUSE]: 'refuse' });
  });
});

describe("ordinary refusal is today's path (differential)", () => {
  /* The same scripted sequence of old-shape refusals, recorded as an ordered trace of every collaborator call. */
  async function trace(shape: Record<string, unknown>): Promise<string[]> {
    const t: string[] = [];
    const { doPost } = scripted([
      () => refusal(shape),
      () => refusal(shape),
      () => refusal(shape),
      ok,
    ]);
    const wrapped = vi.fn(async (s?: AbortSignal, h?: Record<string, string>) => {
      t.push('post');
      return doPost(s, h);
    });
    let helped = false;
    await withCapacityRetry(
      wrapped,
      opts({
        maxAttempts: 10,
        capacityProbe: {
          read: async () => {
            t.push('probe');
            return [dev(0, 100)];
          },
        },
        analyzerEvictWouldHelp: async () => {
          t.push('wouldHelp');
          const r = !helped;
          helped = true;
          return r;
        },
        evictOllama: async () => {
          t.push('evictOllama');
        },
        evictEndpoints: async () => {
          t.push('endpoints');
          return { attempted: 0, unloaded: 0 };
        },
        evictEndpointsForeign: async () => {
          t.push('FOREIGN-endpoints');
          return { attempted: 0, unloaded: 0 };
        },
        readOllamaResidency: async () => {
          t.push('FOREIGN-residency');
          return someOllama();
        },
        evictIdleTts: async () => {
          t.push('idleTts');
          return false;
        },
        freeKokoroForRender: async () => {
          t.push('kokoro');
          return false;
        },
      }),
    );
    return t;
  }

  const TODAY = [
    'post',
    'probe',
    'wouldHelp',
    'evictOllama', // refusal 1: Ollama evicted, retried at once
    'post',
    'probe',
    'endpoints',
    'idleTts',
    'kokoro', // refusal 2: levers, then the poll wait
    'post',
    'probe',
    'endpoints', // refusal 3: endpoints again (Ollama, idleTts and kokoro are one-shot)
    'post', // admitted
  ];

  it("an absent foreignOnly produces exactly today's call trace", async () => {
    expect(await trace({})).toEqual(TODAY);
  });
  it("foreignOnly:false (a new sidecar's ordinary refusal) produces the same trace", async () => {
    expect(await trace({ foreignOnly: false, foreignMb: 0 })).toEqual(TODAY);
  });
  it('an old sidecar omitting the new fields entirely is the same trace', async () => {
    expect(await trace({ deviceKey: K })).toEqual(TODAY);
  });
});

describe('outside-usage phase', () => {
  it('endpoint unload -> waits (<=3 s) for driverFreeMb to rise -> re-posts opted in -> admitted, no cool-down', async () => {
    vi.useFakeTimers();
    const unloadedAt = Date.now();
    let unloaded = false;
    let readsSinceUnload = 0;
    const evictEndpointsForeign = vi.fn(async () => {
      unloaded = true;
      return { attempted: 1, unloaded: 1 };
    });
    // The driver figure rises on the 3rd probe read after the unload (~750 ms of 250 ms polls).
    const read = vi.fn(async () => [dev(0, unloaded && ++readsSinceUnload >= 3 ? 3_000 : 500)]);
    const { doPost, posts } = scripted([() => foreign(), ok]);
    const p = withCapacityRetry(doPost, opts({ capacityProbe: { read }, evictEndpointsForeign }));
    await vi.advanceTimersByTimeAsync(1_500);
    await p;
    expect(posts).toHaveLength(2);
    expect(posts[1].headers).toEqual({ [REFUSE]: 'refuse' });
    expect(readsSinceUnload).toBe(3); // polled until the rise, then stopped
    expect(Date.now() - unloadedAt).toBeLessThanOrEqual(1_500);
    // K is not cooling down: the next call carries no Allow
    const next = scripted([ok]);
    await withCapacityRetry(next.doPost, opts());
    expect(next.posts[0].headers).toEqual({ [REFUSE]: 'refuse' });
  });

  it('the wait for the card is bounded at 3 s when driverFreeMb never rises', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const evictEndpointsForeign = vi.fn(async () => ({ attempted: 1, unloaded: 1 }));
    const { doPost, posts } = scripted([() => foreign(), ok]);
    const p = withCapacityRetry(doPost, opts({ evictEndpointsForeign }));
    await vi.advanceTimersByTimeAsync(5_000);
    await p;
    expect(posts).toHaveLength(2);
    expect(Date.now() - start).toBeGreaterThanOrEqual(3_000);
    expect(posts[1].headers).toEqual({ [REFUSE]: 'refuse' });
  });

  it('no lever available -> headerless re-post at once, no delay, no throw at maxAttempts 1, one log line, K cools down 30 s', async () => {
    vi.useFakeTimers(); // an abortableDelay would hang this test: no timer is ever advanced
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { doPost, posts } = scripted([() => foreign(K, 3_000), ok]);
    const res = await withCapacityRetry(
      doPost,
      opts({
        maxAttempts: 1,
        endpointUnloadNotes: () => ['Analyzer endpoint "X" shares this card.'],
      }),
    );
    expect(res.ok).toBe(true);
    expect(posts).toHaveLength(2);
    expect(posts[1].headers).toBeUndefined();
    const lines = warn.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.includes('held outside Castwright'));
    expect(lines).toEqual([
      '[gpu] qwen on cuda:0: about 3000 MB of this card is held outside Castwright and nothing more could be unloaded (Analyzer endpoint "X" shares this card.); loading anyway, as before — it may run slowly.',
    ]);

    // The NEXT call sends Allow: K and runs no levers.
    const lever = opts();
    const next = scripted([ok]);
    await withCapacityRetry(next.doPost, lever);
    expect(next.posts[0].headers).toEqual({ [REFUSE]: 'refuse', [ALLOW]: K });
    expect(lever.evictOllama).not.toHaveBeenCalled();
    expect(lever.evictEndpointsForeign).not.toHaveBeenCalled();

    // After 30 s it opts in again.
    vi.advanceTimersByTime(30_001);
    const later = scripted([ok]);
    await withCapacityRetry(later.doPost, opts());
    expect(later.posts[0].headers).toEqual({ [REFUSE]: 'refuse' });
  });

  it('N consecutive /synthesize-style calls inside one cool-down window cost exactly one phase and one log line', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const evictEndpointsForeign = vi.fn(async () => ({ attempted: 0, unloaded: 0 }));
    const N = 6;
    const firstPosts: Post[] = [];
    for (let i = 0; i < N; i++) {
      // A resident engine with no weights credit: the sidecar would refuse every call advisorily
      // unless the card is allowed. Only the first (un-allowed) post draws the refusal.
      const s = scripted(i === 0 ? [() => foreign(), ok] : [ok]);
      await withCapacityRetry(s.doPost, opts({ evictEndpointsForeign }));
      firstPosts.push(s.posts[0]);
      vi.advanceTimersByTime(1_000);
    }
    expect(evictEndpointsForeign).toHaveBeenCalledTimes(1);
    expect(
      warn.mock.calls.filter((c) => String(c[0]).includes('held outside Castwright')),
    ).toHaveLength(1);
    for (const p of firstPosts.slice(1))
      expect(p.headers).toEqual({ [REFUSE]: 'refuse', [ALLOW]: K });
  });

  it('the log line has no parenthetical when there are no endpoint notes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { doPost } = scripted([() => foreign(K, 1_234.6), ok]);
    await withCapacityRetry(doPost, opts());
    expect(warn.mock.calls.map((c) => String(c[0]))).toContain(
      '[gpu] qwen on cuda:0: about 1235 MB of this card is held outside Castwright and nothing more could be unloaded; loading anyway, as before — it may run slowly.',
    );
  });

  it('a lever that reports success followed by another foreignOnly refusal does NOT clear the cool-down and ends in step 4', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let n = 0;
    const evictEndpointsForeign = vi.fn(async () =>
      n++ === 0 ? { attempted: 1, unloaded: 1 } : { attempted: 0, unloaded: 0 },
    );
    const { doPost, posts } = scripted([() => foreign(), () => foreign(), ok]);
    // K is already cooling down from an earlier call, so a premature clear would be visible.
    const seed = scripted([() => foreign(), ok]);
    await withCapacityRetry(seed.doPost, opts());
    const p = withCapacityRetry(doPost, opts({ evictEndpointsForeign }));
    await vi.advanceTimersByTimeAsync(4_000);
    await p;
    expect(posts).toHaveLength(3); // refused, refused again after the unload, then headerless
    expect(posts[1].headers).toEqual({ [REFUSE]: 'refuse', [ALLOW]: K });
    expect(posts[2].headers).toBeUndefined();
    const next = scripted([ok]);
    await withCapacityRetry(next.doPost, opts());
    expect(next.posts[0].headers).toEqual({ [REFUSE]: 'refuse', [ALLOW]: K });
  });

  it('never calls evictIdleTts or freeKokoroForRender, and never counts against maxAttempts', async () => {
    const evictIdleTts = vi.fn(async () => true as const);
    const freeKokoroForRender = vi.fn(async () => true);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { doPost, posts } = scripted([() => foreign(), ok]);
    await withCapacityRetry(doPost, opts({ maxAttempts: 1, evictIdleTts, freeKokoroForRender }));
    expect(posts).toHaveLength(2);
    expect(evictIdleTts).not.toHaveBeenCalled();
    expect(freeKokoroForRender).not.toHaveBeenCalled();
  });

  it('an own-short refusal after step 4 follows the ordinary path (and can still throw)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { doPost, posts } = scripted([() => foreign(), () => refusal()]);
    await expect(
      withCapacityRetry(
        doPost,
        opts({ maxAttempts: 1, analyzerEvictWouldHelp: async () => false }),
      ),
    ).rejects.toMatchObject({ name: 'NoCapacityError' });
    expect(posts).toHaveLength(2);
  });

  it('lever budget (25 s) exceeded -> falls through to step 4 without trying the endpoint lever', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let clock = 1_000_000;
    const evictOllama = vi.fn(async () => {
      clock += 26_000;
    });
    const evictEndpointsForeign = vi.fn(async () => ({ attempted: 1, unloaded: 1 }));
    const { doPost, posts } = scripted([() => foreign(), ok]);
    await withCapacityRetry(
      doPost,
      opts({
        now: () => clock,
        readOllamaResidency: someOllama,
        capacityProbe: { read: async () => [dev(0, 500)] },
        evictOllama,
        evictEndpointsForeign,
      }),
    );
    expect(evictOllama).toHaveBeenCalledTimes(1);
    expect(evictEndpointsForeign).not.toHaveBeenCalled();
    expect(posts).toHaveLength(2);
    expect(posts[1].headers).toBeUndefined();
  });
});

describe('Ollama lever', () => {
  async function run(over: Partial<CapacityRetryOpts>) {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
    const evictOllama = vi.fn(async () => {});
    const { doPost } = scripted([() => foreign(K), ok]);
    const p = withCapacityRetry(
      doPost,
      opts({ readOllamaResidency: someOllama, evictOllama, ...over }),
    );
    await vi.advanceTimersByTimeAsync(4_000);
    await p;
    return evictOllama;
  }

  it('is NOT evicted while an analysis job is busy, even with zero calls in flight', async () => {
    const evict = await run({ isAnalysisJobBusy: () => true, isAnalysisInFlight: () => false });
    expect(evict).not.toHaveBeenCalled();
  });

  it('is evicted on a single-card box when idle and helpful on driverFreeMb', async () => {
    const helps = vi.fn(async () => true);
    const evict = await run({ analyzerEvictWouldHelp: helps });
    expect(evict).toHaveBeenCalledTimes(1);
    // K's driverFreeMb, not freeMb (6000); neededMb (2000) + the 512 MiB reserve-cushion margin
    expect(helps).toHaveBeenCalledWith(2_512, 500);
  });

  it('is NOT evicted when evicting would not help on the driver figure', async () => {
    const evict = await run({ analyzerEvictWouldHelp: async () => false });
    expect(evict).not.toHaveBeenCalled();
  });

  it('is NOT evicted on a two-CUDA-device probe without a matching expected-analyzer GPU', async () => {
    const two = { read: async () => [dev(0, 500), dev(1, 500)] };
    expect(
      await run({ capacityProbe: two, expectedAnalyzerDevice: () => '' }),
    ).not.toHaveBeenCalled();
    expect(
      await run({ capacityProbe: two, expectedAnalyzerDevice: () => '1' }),
    ).not.toHaveBeenCalled();
    expect(
      await run({ capacityProbe: two, expectedAnalyzerDevice: () => 'gpu0' }),
    ).not.toHaveBeenCalled();
  });

  it('is evicted on a two-card box when the expected-analyzer GPU is K', async () => {
    const two = { read: async () => [dev(0, 500), dev(1, 500)] };
    expect(
      await run({ capacityProbe: two, expectedAnalyzerDevice: () => '0' }),
    ).toHaveBeenCalledTimes(1);
  });

  it('is NOT evicted when Ollama holds no VRAM', async () => {
    expect(
      await run({
        readOllamaResidency: async () => ({
          totalVramMb: 0,
          models: ['cpu-model'],
          reachable: true,
        }),
      }),
    ).not.toHaveBeenCalled();
  });

  it('is NOT evicted when K reports no driverFreeMb (cannot judge)', async () => {
    expect(
      await run({ capacityProbe: { read: async () => [dev(0, null)] } }),
    ).not.toHaveBeenCalled();
  });
});

describe('endpoint lever scope', () => {
  async function allowAnyFor(devices: ComputeDevice[]) {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
    const evictEndpointsForeign = vi.fn(async (_k: string, _allowAny: boolean) => ({
      attempted: 0,
      unloaded: 0,
    }));
    const { doPost } = scripted([() => foreign(K), ok]);
    await withCapacityRetry(
      doPost,
      opts({ capacityProbe: { read: async () => devices }, evictEndpointsForeign }),
    );
    return evictEndpointsForeign;
  }

  it("'any' endpoints are allowed only on a single-CUDA-device box", async () => {
    expect((await allowAnyFor([dev(0, 500)])).mock.calls[0].slice(0, 2)).toEqual([K, true]);
    expect((await allowAnyFor([dev(0, 500), dev(1, 500)])).mock.calls[0].slice(0, 2)).toEqual([
      K,
      false,
    ]);
  });

  it('does not use the ordinary all-endpoints lever on this path', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const evictEndpoints = vi.fn(async () => ({ attempted: 1, unloaded: 1 }));
    const { doPost } = scripted([() => foreign(), ok]);
    await withCapacityRetry(doPost, opts({ evictEndpoints }));
    expect(evictEndpoints).not.toHaveBeenCalled();
  });
});

describe('abort during the phase', () => {
  it("rethrows the caller's abort and sends no further post", async () => {
    const ctrl = new AbortController();
    const evictEndpointsForeign = vi.fn(async () => {
      ctrl.abort();
      return { attempted: 1, unloaded: 1 };
    });
    const { doPost, posts } = scripted([() => foreign(), ok]);
    await expect(
      withCapacityRetry(doPost, opts({ signal: ctrl.signal, evictEndpointsForeign })),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(posts).toHaveLength(1);
  });

  it('a hard-timeout abort reason is rethrown as-is (not swallowed, not converted) outside the design budget', async () => {
    const ctrl = new AbortController();
    const reason = createHardTimeoutAbortReason();
    const evictEndpointsForeign = vi.fn(async () => {
      ctrl.abort(reason);
      return { attempted: 1, unloaded: 1 };
    });
    const { doPost, posts } = scripted([() => foreign(), ok]);
    await expect(
      withCapacityRetry(doPost, opts({ signal: ctrl.signal, evictEndpointsForeign })),
    ).rejects.toBe(reason);
    expect(posts).toHaveLength(1);
  });

  it('abort while waiting for the card rejects without a re-post', async () => {
    vi.useFakeTimers();
    const ctrl = new AbortController();
    const { doPost, posts } = scripted([() => foreign(), ok]);
    const p = withCapacityRetry(
      doPost,
      opts({
        signal: ctrl.signal,
        evictEndpointsForeign: async () => ({ attempted: 1, unloaded: 1 }),
      }),
    );
    const assertion = expect(p).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(300);
    ctrl.abort();
    await assertion;
    expect(posts).toHaveLength(1);
  });
});

describe('analyzer-job gate (default) — script review and voice design count as busy', () => {
  async function evicted(setup: () => () => void) {
    const undo = setup();
    try {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.useFakeTimers();
      const evictOllama = vi.fn(async () => {});
      const { doPost } = scripted([() => foreign(K), ok]);
      const p = withCapacityRetry(
        doPost,
        opts({ isAnalysisJobBusy: undefined, readOllamaResidency: someOllama, evictOllama }),
      );
      await vi.advanceTimersByTimeAsync(4_000);
      await p;
      return evictOllama;
    } finally {
      undo();
    }
  }

  it('a running SCRIPT REVIEW (zero calls in flight) blocks the Ollama unload', async () => {
    const evict = await evicted(() => {
      markReviewBusy('b');
      return () => clearReviewBusy('b');
    });
    expect(evict).not.toHaveBeenCalled();
  });

  it('a running voice-DESIGN job blocks the Ollama unload', async () => {
    const evict = await evicted(() => {
      markDesignBusy('b');
      return () => clearDesignBusy('b');
    });
    expect(evict).not.toHaveBeenCalled();
  });

  it('with nothing running the default gate lets it through', async () => {
    const evict = await evicted(() => () => {});
    expect(evict).toHaveBeenCalledTimes(1);
  });
});

describe('the phase never counts against maxAttempts', () => {
  it('no lever: [foreign -> headerless post answers an ordinary refusal -> ok] succeeds at maxAttempts 2', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { doPost, posts } = scripted([() => foreign(), () => refusal(), ok]);
    const res = await withCapacityRetry(
      doPost,
      opts({ maxAttempts: 2, analyzerEvictWouldHelp: async () => false }),
    );
    expect(res.ok).toBe(true);
    expect(posts).toHaveLength(3);
  });

  it('lever unloaded: [foreign -> opted-in re-post answers an ordinary refusal -> ok] succeeds at maxAttempts 2', async () => {
    vi.useFakeTimers();
    const { doPost, posts } = scripted([() => foreign(), () => refusal(), ok]);
    const p = withCapacityRetry(
      doPost,
      opts({
        maxAttempts: 2,
        analyzerEvictWouldHelp: async () => false,
        evictEndpointsForeign: async () => ({ attempted: 1, unloaded: 1 }),
      }),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await p).ok).toBe(true);
    expect(posts).toHaveLength(3);
    expect(posts[1].headers).toEqual({ [REFUSE]: 'refuse' });
  });
});

describe('Ollama one-shot latch', () => {
  it('two consecutive foreignOnly refusals in one call evict Ollama at most once', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const evictOllama = vi.fn(async () => {});
    const { doPost, posts } = scripted([() => foreign(), () => foreign(), ok]);
    const p = withCapacityRetry(doPost, opts({ readOllamaResidency: someOllama, evictOllama }));
    await vi.advanceTimersByTimeAsync(8_000);
    await p;
    expect(posts).toHaveLength(3);
    expect(evictOllama).toHaveBeenCalledTimes(1);
  });
});

describe('single-flight per card', () => {
  it('5 concurrent calls refused for the same card share one phase: levers once, one log line, all complete', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const evictEndpointsForeign = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 100));
      return { attempted: 0, unloaded: 0 };
    });
    const scripts = Array.from({ length: 5 }, () => scripted([() => foreign(), ok]));
    const all = Promise.all(
      scripts.map((s) => withCapacityRetry(s.doPost, opts({ evictEndpointsForeign }))),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    const results = await all;
    expect(results.every((r) => r.ok)).toBe(true);
    expect(evictEndpointsForeign).toHaveBeenCalledTimes(1);
    expect(
      warn.mock.calls.filter((c) => String(c[0]).includes('held outside Castwright')),
    ).toHaveLength(1);
    for (const s of scripts) {
      expect(s.posts).toHaveLength(2);
      expect(s.posts[1].headers).toBeUndefined();
    }
  });

  it('followers re-post opted in when the shared phase unloaded something', async () => {
    vi.useFakeTimers();
    const evictEndpointsForeign = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 100));
      return { attempted: 1, unloaded: 1 };
    });
    const scripts = Array.from({ length: 3 }, () => scripted([() => foreign(), ok]));
    const all = Promise.all(
      scripts.map((s) => withCapacityRetry(s.doPost, opts({ evictEndpointsForeign }))),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    await all;
    expect(evictEndpointsForeign).toHaveBeenCalledTimes(1);
    for (const s of scripts) expect(s.posts[1].headers).toEqual({ [REFUSE]: 'refuse' });
  });
});

describe('a lever failure that is not an abort falls through to step 4', () => {
  it('settings / served-models throwing loads anyway with a warning and no raw error text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const evictEndpointsForeign = vi.fn(async () => {
      throw new Error('boom C:\\secret\\path');
    });
    const { doPost, posts } = scripted([() => foreign(), ok]);
    const res = await withCapacityRetry(doPost, opts({ evictEndpointsForeign }));
    expect(res.ok).toBe(true);
    expect(posts).toHaveLength(2);
    expect(posts[1].headers).toBeUndefined();
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('failed') && l.includes('loading anyway'))).toBe(true);
    expect(lines.join('\n')).not.toContain('secret');
  });

  it('a throwing notes lookup drops the notes but still logs and loads', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { doPost } = scripted([() => foreign(), ok]);
    const res = await withCapacityRetry(
      doPost,
      opts({
        endpointUnloadNotes: () => {
          throw new Error('x');
        },
      }),
    );
    expect(res.ok).toBe(true);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('held outside Castwright'))).toBe(
      true,
    );
  });
});

describe('cool-down clearing is per card', () => {
  it('an admitted opted-in post clears only the card it was last refused for', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const both = { read: async () => [dev(0, 500), dev(1, 500)] };
    for (const k of ['cuda:0', 'cuda:1']) {
      const seed = scripted([() => foreign(k), ok]);
      await withCapacityRetry(seed.doPost, opts({ capacityProbe: both }));
    }
    const s = scripted([() => foreign('cuda:0'), () => foreign('cuda:1'), ok]);
    const p = withCapacityRetry(
      s.doPost,
      opts({
        capacityProbe: both,
        evictEndpointsForeign: async () => ({ attempted: 1, unloaded: 1 }),
      }),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    await p;
    expect(s.posts).toHaveLength(3);
    const next = scripted([ok]);
    await withCapacityRetry(next.doPost, opts({ capacityProbe: both }));
    expect(next.posts[0].headers).toEqual({ [REFUSE]: 'refuse', [ALLOW]: 'cuda:0' });
  });
});

describe("the lever is handed the phase deadline and the caller's signal", () => {
  it('deadline = start + 25 s, signal forwarded', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ctrl = new AbortController();
    const lever = vi.fn(
      async (
        _k: string,
        _a: boolean,
        _l: { deadline: number; signal?: AbortSignal; now: () => number },
      ) => ({ attempted: 0, unloaded: 0 }),
    );
    const { doPost } = scripted([() => foreign(), ok]);
    await withCapacityRetry(
      doPost,
      opts({ now: () => 5_000, signal: ctrl.signal, evictEndpointsForeign: lever }),
    );
    expect(lever.mock.calls[0][2].deadline).toBe(30_000);
    expect(lever.mock.calls[0][2].signal).toBe(ctrl.signal);
  });
});

describe('cool-down map', () => {
  it('only records well-formed device keys and stays bounded', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < 20; i++) {
      const { doPost } = scripted([() => foreign(`cuda:${i}`), ok]);
      await withCapacityRetry(doPost, opts({ capacityProbe: { read: async () => [dev(i, 500)] } }));
    }
    const { doPost } = scripted([() => foreign('not a key; drop table'), ok]);
    await withCapacityRetry(doPost, opts());
    const next = scripted([ok]);
    await withCapacityRetry(next.doPost, opts());
    const allow = next.posts[0].headers?.[ALLOW] ?? '';
    expect(allow.length).toBeLessThanOrEqual(128);
    expect(allow).not.toContain('drop');
    expect(allow.split(',').every((e) => /^(cuda|rocm):\d{1,2}$/.test(e))).toBe(true);
  });
});

describe('parseNoCapacity', () => {
  it('surfaces foreignOnly/foreignMb only when the sidecar sent a valid advisory', async () => {
    expect(await parseNoCapacity(foreign(K, 321))).toEqual({
      neededMb: 2_000,
      deviceKey: K,
      foreignOnly: true,
      foreignMb: 321,
    });
    expect(await parseNoCapacity(refusal())).toEqual({ neededMb: 2_000, deviceKey: K });
    expect(await parseNoCapacity(refusal({ foreignOnly: false, foreignMb: 5 }))).toEqual({
      neededMb: 2_000,
      deviceKey: K,
    });
    expect(await parseNoCapacity(refusal({ foreignOnly: 'yes' }))).toEqual({
      neededMb: 2_000,
      deviceKey: K,
    });
  });
});

describe('probeOnly — the check-only form of the outside-usage phase (#4995)', () => {
  const PROBE = { [REFUSE]: 'probe' };

  it('sends X-Capacity-Foreign: probe, and a 2xx ends the call with that response', async () => {
    const { doPost, posts } = scripted([ok]);
    const lever = opts({ probeOnly: true });
    const res = await withCapacityRetry(doPost, lever);
    expect(res?.ok).toBe(true);
    expect(posts).toEqual([{ headers: PROBE }]);
    expect(lever.evictEndpointsForeign).not.toHaveBeenCalled();
  });

  it('a cooling card is sent as Allow next to the probe header', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await withCapacityRetry(scripted([() => foreign(), ok]).doPost, opts());
    const { doPost, posts } = scripted([ok]);
    await withCapacityRetry(doPost, opts({ probeOnly: true }));
    expect(posts[0].headers).toEqual({ ...PROBE, [ALLOW]: K });
  });

  it('an advisory refusal runs the same levers, then re-posts the PROBE (not a load) and returns its answer', async () => {
    vi.useFakeTimers();
    const evictEndpointsForeign = vi.fn(async () => ({ attempted: 1, unloaded: 1 }));
    const { doPost, posts } = scripted([() => foreign(), ok]);
    const p = withCapacityRetry(doPost, opts({ probeOnly: true, evictEndpointsForeign }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await p)?.ok).toBe(true);
    expect(evictEndpointsForeign).toHaveBeenCalledTimes(1);
    expect(posts.map((x) => x.headers)).toEqual([PROBE, PROBE]);
  });

  it('when nothing more can be unloaded it logs once, starts the cool-down and returns null WITHOUT re-posting', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { doPost, posts } = scripted([() => foreign(K, 3_000), ok]);
    const res = await withCapacityRetry(doPost, opts({ probeOnly: true }));
    expect(res).toBeNull();
    expect(posts).toHaveLength(1);
    expect(
      warn.mock.calls.filter((c) => String(c[0]).includes('held outside Castwright')),
    ).toHaveLength(1);
    const next = scripted([ok]);
    await withCapacityRetry(next.doPost, opts());
    expect(next.posts[0].headers).toEqual({ [REFUSE]: 'refuse', [ALLOW]: K });
  });

  it('an ordinary (non-advisory) refusal is returned as it came: no levers, no wait, no probe read', async () => {
    const read = vi.fn(async () => [dev(0, 100)]);
    const lever = opts({ probeOnly: true, capacityProbe: { read } });
    const { doPost, posts } = scripted([() => refusal(), ok]);
    const res = await withCapacityRetry(doPost, lever);
    expect(res?.status).toBe(503);
    expect(posts).toHaveLength(1);
    expect(read).not.toHaveBeenCalled();
    expect(lever.evictOllama).not.toHaveBeenCalled();
    expect(lever.evictEndpoints).not.toHaveBeenCalled();
    expect(lever.evictEndpointsForeign).not.toHaveBeenCalled();
  });

  it('a non-503 failure is returned untouched', async () => {
    const { doPost } = scripted([() => new Response('x', { status: 500 })]);
    expect((await withCapacityRetry(doPost, opts({ probeOnly: true })))?.status).toBe(500);
  });

  it("the caller's abort rejects exactly as the default path does", async () => {
    const ctrl = new AbortController();
    const evictEndpointsForeign = vi.fn(async () => {
      ctrl.abort();
      return { attempted: 1, unloaded: 1 };
    });
    const { doPost, posts } = scripted([() => foreign(), ok]);
    await expect(
      withCapacityRetry(
        doPost,
        opts({ probeOnly: true, signal: ctrl.signal, evictEndpointsForeign }),
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(posts).toHaveLength(1);
  });

  it('concurrent probes for one card share one phase', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const evictEndpointsForeign = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 100));
      return { attempted: 0, unloaded: 0 };
    });
    const all = Promise.all(
      [1, 2, 3].map(() =>
        withCapacityRetry(
          scripted([() => foreign(), ok]).doPost,
          opts({ probeOnly: true, evictEndpointsForeign }),
        ),
      ),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await all).toEqual([null, null, null]);
    expect(evictEndpointsForeign).toHaveBeenCalledTimes(1);
  });

  it('probeOnly: undefined / false traces are identical to omitting it (the default path is untouched)', async () => {
    async function trace(extra: Partial<CapacityRetryOpts>): Promise<string[]> {
      const t: string[] = [];
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { doPost } = scripted([() => foreign(), () => refusal(), () => refusal(), ok]);
      const wrapped = vi.fn(async (s?: AbortSignal, h?: Record<string, string>) => {
        t.push(`post:${JSON.stringify(h ?? null)}`);
        return doPost(s, h);
      });
      await withCapacityRetry(
        wrapped,
        opts({
          maxAttempts: 10,
          capacityProbe: {
            read: async () => {
              t.push('probe');
              return [dev(0, 100)];
            },
          },
          analyzerEvictWouldHelp: async () => {
            t.push('wouldHelp');
            return false;
          },
          evictEndpoints: async () => {
            t.push('endpoints');
            return { attempted: 0, unloaded: 0 };
          },
          evictEndpointsForeign: async () => {
            t.push('foreign-endpoints');
            return { attempted: 0, unloaded: 0 };
          },
          evictIdleTts: async () => {
            t.push('idleTts');
            return false;
          },
          ...extra,
        }),
      );
      return t;
    }
    __resetForeignCooldownForTest();
    const base = await trace({});
    __resetForeignCooldownForTest();
    expect(await trace({ probeOnly: undefined })).toEqual(base);
    __resetForeignCooldownForTest();
    expect(await trace({ probeOnly: false })).toEqual(base);
    expect(base[0]).toBe(`post:${JSON.stringify({ [REFUSE]: 'refuse' })}`);
  });
});

describe('single-flight: a leader aborted mid-phase does not decide for its followers (B1, #4995)', () => {
  it('the follower runs the levers itself, re-posts opted in, and starts no cool-down or "nothing more" log', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const leaderCtrl = new AbortController();
    const leaderLever = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 100));
      return { attempted: 1, unloaded: 1 };
    });
    const followerLever = vi.fn(async () => ({ attempted: 1, unloaded: 1 }));
    const l = scripted([() => foreign(), ok]);
    const f = scripted([() => foreign(), ok]);
    const leader = withCapacityRetry(
      l.doPost,
      opts({ signal: leaderCtrl.signal, evictEndpointsForeign: leaderLever }),
    );
    const leaderRejects = expect(leader).rejects.toMatchObject({ name: 'AbortError' });
    const follower = withCapacityRetry(f.doPost, opts({ evictEndpointsForeign: followerLever }));
    await vi.advanceTimersByTimeAsync(50);
    leaderCtrl.abort();
    await vi.advanceTimersByTimeAsync(5_000);
    await leaderRejects;
    expect((await follower).ok).toBe(true);
    expect(leaderLever).toHaveBeenCalledTimes(1);
    expect(followerLever).toHaveBeenCalledTimes(1);
    expect(f.posts.map((x) => x.headers)).toEqual([{ [REFUSE]: 'refuse' }, { [REFUSE]: 'refuse' }]);
    expect(
      warn.mock.calls.filter((c) => String(c[0]).includes('held outside Castwright')),
    ).toHaveLength(0);
    const next = scripted([ok]);
    await withCapacityRetry(next.doPost, opts());
    expect(next.posts[0].headers).toEqual({ [REFUSE]: 'refuse' }); // no cool-down
  });

  it('a follower that aborts while the leader continues: only the follower rejects', async () => {
    vi.useFakeTimers();
    const followerCtrl = new AbortController();
    const leaderLever = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 100));
      return { attempted: 1, unloaded: 1 };
    });
    const l = scripted([() => foreign(), ok]);
    const f = scripted([() => foreign(), ok]);
    const leader = withCapacityRetry(l.doPost, opts({ evictEndpointsForeign: leaderLever }));
    const follower = withCapacityRetry(
      f.doPost,
      opts({
        signal: followerCtrl.signal,
        evictEndpointsForeign: vi.fn(async () => ({ attempted: 0, unloaded: 0 })),
      }),
    );
    const followerRejects = expect(follower).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(50);
    followerCtrl.abort();
    await vi.advanceTimersByTimeAsync(5_000);
    await followerRejects;
    expect((await leader).ok).toBe(true);
    expect(leaderLever).toHaveBeenCalledTimes(1);
    expect(l.posts).toHaveLength(2);
    expect(f.posts).toHaveLength(1);
  });
});
