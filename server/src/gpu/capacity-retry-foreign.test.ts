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
  it('endpoint unload -> waits (<=3 s) for driverFreeMb to rise -> re-posts opted in (K not allowed) -> admitted, then K backs off', async () => {
    vi.useFakeTimers();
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
    // Every phase that ran for K starts its back-off, a successful one included: the next call sends Allow
    const next = scripted([ok]);
    await withCapacityRetry(next.doPost, opts());
    expect(next.posts[0].headers).toEqual({ [REFUSE]: 'refuse', [ALLOW]: K });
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
      '[gpu] qwen on cuda:0: about 3000 MB of this card is held outside Castwright and nothing more could be unloaded (Analyzer endpoint "X" shares this card.); loading anyway, as before — it may run slowly; not trying again on this card for 30 s.',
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
      '[gpu] qwen on cuda:0: about 1235 MB of this card is held outside Castwright and nothing more could be unloaded; loading anyway, as before — it may run slowly; not trying again on this card for 30 s.',
    );
  });

  it('a lever that reports success starts the back-off; a refusal of the re-post in the same call runs no second phase and ends in step 4', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const evictEndpointsForeign = vi.fn(async () => ({ attempted: 1, unloaded: 1 }));
    const { doPost, posts } = scripted([() => foreign(), () => foreign(), ok]);
    const p = withCapacityRetry(doPost, opts({ evictEndpointsForeign }));
    await vi.advanceTimersByTimeAsync(4_000);
    await p;
    expect(posts).toHaveLength(3); // refused, refused again after the unload, then headerless
    expect(posts[1].headers).toEqual({ [REFUSE]: 'refuse' }); // the re-post verifies the card: K not allowed
    expect(posts[2].headers).toBeUndefined();
    expect(evictEndpointsForeign).toHaveBeenCalledTimes(1); // the second refusal found K backing off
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
    __resetForeignCooldownForTest(); // one phase per card per back-off: each call here is its own scenario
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
    __resetForeignCooldownForTest();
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

  it('a SINGLE voice design (REST route; never calls the analyzer) does NOT block the Ollama unload', async () => {
    const evict = await evicted(() => {
      markDesignBusy('b', 'single');
      return () => clearDesignBusy('b', 'single');
    });
    expect(evict).toHaveBeenCalledTimes(1);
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

describe('back-off is per card', () => {
  it('a phase for one card does not back off another, and an admitted post clears nothing', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const both = { read: async () => [dev(0, 500), dev(1, 500)] };
    const seed = scripted([() => foreign('cuda:0'), ok]);
    await withCapacityRetry(seed.doPost, opts({ capacityProbe: both }));
    const next = scripted([ok]);
    await withCapacityRetry(next.doPost, opts({ capacityProbe: both }));
    expect(next.posts[0].headers).toEqual({ [REFUSE]: 'refuse', [ALLOW]: 'cuda:0' });
    // an opted-in post admitted for cuda:1 (no phase there) leaves cuda:0's back-off alone
    const again = scripted([ok]);
    await withCapacityRetry(again.doPost, opts({ capacityProbe: both }));
    expect(again.posts[0].headers).toEqual({ [REFUSE]: 'refuse', [ALLOW]: 'cuda:0' });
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
  it('the follower runs the levers itself, re-posts opted in, and logs no "nothing more" line (its own phase then starts the back-off)', async () => {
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
    expect(next.posts[0].headers).toEqual({ [REFUSE]: 'refuse', [ALLOW]: K }); // the follower's phase ran: back-off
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

describe('escalating per-card back-off (#4995 review S1)', () => {
  /** A sidecar that refuses advisorily unless the card is in the Allow list; a headerless post is the step-4 "load anyway". */
  function allowAware(card = K) {
    const posts: Post[] = [];
    const doPost = vi.fn(async (_s?: AbortSignal, headers?: Record<string, string>) => {
      posts.push({ headers });
      if (!headers) return ok();
      return (headers[ALLOW] ?? '').split(',').includes(card) ? ok() : foreign(card);
    });
    return { doPost, posts };
  }

  /** Drives a fake-timer call to completion in 250 ms steps (a counter, not a deadline). */
  async function drive<T>(p: Promise<T>): Promise<T> {
    let done = false;
    const watched = p.then(
      (v) => {
        done = true;
        return v;
      },
      (e) => {
        done = true;
        throw e;
      },
    );
    for (let i = 0; i < 2_000 && !done; i++) await vi.advanceTimersByTimeAsync(250);
    return watched;
  }

  /** A render of one-second sentences for `totalMs`, each its own withCapacityRetry call. Returns when each lever run began and ended. */
  async function renderWith(
    lever: () => Promise<{ attempted: number; unloaded: number }>,
    totalMs: number,
  ) {
    const t0 = Date.now();
    const starts: number[] = [];
    const ends: number[] = [];
    let allowedCalls = 0;
    const evictEndpointsForeign = vi.fn(async () => {
      starts.push(Date.now() - t0);
      const r = await lever();
      ends.push(Date.now() - t0);
      return r;
    });
    while (Date.now() - t0 < totalMs) {
      const s = allowAware();
      await drive(withCapacityRetry(s.doPost, opts({ evictEndpointsForeign })));
      if (s.posts[0].headers?.[ALLOW]) allowedCalls++;
      await vi.advanceTimersByTimeAsync(1_000);
    }
    return { starts, ends, evictEndpointsForeign, allowedCalls };
  }

  const LENGTHS = [30_000, 60_000, 120_000, 240_000, 480_000, 600_000];

  it('a hanging lever on a per-sentence render: phases at 0, then only after 30 s, 60 s, 120 s, ... (capped at 10 min)', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const hang = () => new Promise<{ attempted: number; unloaded: number }>((r) => setTimeout(() => r({ attempted: 2, unloaded: 0 }), 20_000));
    const { starts, ends, evictEndpointsForeign, allowedCalls } = await renderWith(hang, 1_300_000);
    expect(evictEndpointsForeign).toHaveBeenCalledTimes(6);
    expect(starts[0]).toBe(0);
    for (let i = 0; i < 5; i++) {
      const gap = starts[i + 1] - ends[i];
      expect(gap).toBeGreaterThanOrEqual(LENGTHS[i]);
      expect(gap).toBeLessThan(LENGTHS[i] + 3_000);
    }
    expect(allowedCalls).toBeGreaterThan(100); // everything between the phases rode the Allow list
  });

  it('a lever that reports an unload every time but whose re-post is refused again (the card stays full) escalates like a give-up, not one eviction per call', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reload = async () => ({ attempted: 1, unloaded: 1 });
    const { starts, ends, evictEndpointsForeign } = await renderWith(reload, 1_300_000);
    expect(evictEndpointsForeign).toHaveBeenCalledTimes(6);
    for (let i = 0; i < 5; i++) {
      // the phase's wait for the card (up to 3 s) sits between the lever's end and the back-off's start
      const gap = starts[i + 1] - ends[i];
      expect(gap).toBeGreaterThanOrEqual(LENGTHS[i]);
      expect(gap).toBeLessThan(LENGTHS[i] + 6_000);
    }
  });

  describe('with an injected clock', () => {
    function harness() {
      let clock = 1_000_000;
      const evictEndpointsForeign = vi.fn(async () => ({ attempted: 1, unloaded: 0 }));
      const call = async (card = K) => {
        const s = allowAware(card);
        await withCapacityRetry(s.doPost, opts({ now: () => clock, evictEndpointsForeign, capacityProbe: { read: async () => [dev(0, 500), dev(1, 500)] } }));
        return s.posts[0].headers;
      };
      return { call, evictEndpointsForeign, at: (ms: number) => (clock = 1_000_000 + ms), advance: (ms: number) => (clock += ms), now: () => clock };
    }

    it('10 quiet minutes after a back-off ended, the next phase is back to 30 s', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const h = harness();
      await h.call(); // phase 1: 30 s
      h.advance(31_000);
      await h.call(); // phase 2: 60 s
      h.advance(31_000);
      await h.call(); // still backing off
      expect(h.evictEndpointsForeign).toHaveBeenCalledTimes(2);
      h.advance(30_000 + 10 * 60_000 + 1_000); // past the end of the 60 s back-off by more than 10 minutes
      await h.call(); // phase 3: quiet long enough -> 30 s again
      expect(h.evictEndpointsForeign).toHaveBeenCalledTimes(3);
      h.advance(31_000);
      await h.call();
      expect(h.evictEndpointsForeign).toHaveBeenCalledTimes(4); // had it been 120 s, this would still be skipped
    });

    it('the back-off caps at 10 minutes', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const h = harness();
      for (let i = 0; i < 9; i++) {
        await h.call();
        h.advance(LENGTHS[Math.min(i, 5)] + 1_000);
      }
      await h.call(); // the 10th phase, its length capped
      expect(h.evictEndpointsForeign).toHaveBeenCalledTimes(10);
      h.advance(599_000);
      expect((await h.call())?.[ALLOW]).toBe(K); // still inside 10 min
      h.advance(2_000);
      expect((await h.call())?.[ALLOW]).toBeUndefined(); // 10 min and a second later it is over
    });

    it('a different card has its own schedule', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const h = harness();
      for (let i = 0; i < 3; i++) {
        await h.call('cuda:0');
        h.advance(LENGTHS[i] + 1_000);
      }
      await h.call('cuda:0'); // cuda:0 is now on its fourth phase (240 s)
      h.advance(31_000);
      const first = await h.call('cuda:1'); // cuda:1's first phase: 30 s
      expect(first?.[ALLOW]).toBe('cuda:0'); // cuda:0 is still backing off, cuda:1 is not yet
      h.advance(31_000);
      expect((await h.call('cuda:1'))?.[ALLOW]).toBe('cuda:0'); // cuda:1's 30 s is over; cuda:0's 240 s is not
      expect(h.evictEndpointsForeign).toHaveBeenCalledTimes(6); // 4 phases for cuda:0, 2 for cuda:1 (30 s, then its own 60 s)
    });
  });
});

describe('onOutsidePhase — the caller is told when time is spent in the outside-usage phase (#4995 review M5)', () => {
  it('start/end bracket every phase the call waits on, and nothing else', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const events: string[] = [];
    const { doPost } = scripted([() => foreign(), ok]);
    await withCapacityRetry(
      doPost,
      opts({
        onOutsidePhase: (s) => events.push(s),
        evictEndpointsForeign: vi.fn(async () => {
          events.push('lever');
          return { attempted: 0, unloaded: 0 };
        }),
      }),
    );
    expect(events).toEqual(['start', 'lever', 'end']);
  });

  it('a call with no advisory refusal never fires it', async () => {
    const onOutsidePhase = vi.fn();
    await withCapacityRetry(scripted([ok]).doPost, opts({ onOutsidePhase }));
    await withCapacityRetry(scripted([() => refusal(), ok]).doPost, opts({ onOutsidePhase }));
    expect(onOutsidePhase).not.toHaveBeenCalled();
  });

  it('a follower waiting on a shared phase is bracketed too, and an abort still ends it', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const leaderEvents: string[] = [];
    const followerEvents: string[] = [];
    const ctrl = new AbortController();
    const slow = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 100));
      return { attempted: 0, unloaded: 0 };
    });
    const leader = withCapacityRetry(scripted([() => foreign(), ok]).doPost, opts({ evictEndpointsForeign: slow, onOutsidePhase: (s) => leaderEvents.push(s) }));
    const follower = withCapacityRetry(scripted([() => foreign(), ok]).doPost, opts({ signal: ctrl.signal, evictEndpointsForeign: slow, onOutsidePhase: (s) => followerEvents.push(s) }));
    const followerRejects = expect(follower).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(10);
    ctrl.abort();
    await followerRejects;
    await vi.advanceTimersByTimeAsync(1_000);
    await leader;
    expect(leaderEvents).toEqual(['start', 'end']);
    expect(followerEvents).toEqual(['start', 'end']);
  });
});

describe('a successful unload is a flat 30 s back-off and clears the failure streak (#4995 review pass 2)', () => {
  type Step = 'give-up' | 'freed' | 'still-full';

  /** One card. Each call finds it full again (another program or client refilled it) unless the sidecar is told the card is allowed;
      a lever step decides what the phase does: nothing to unload, an unload that really frees the card, or one that does not. */
  function world(script: (phase: number) => Step) {
    let phase = 0;
    const steps: Step[] = [];
    const lever = vi.fn(async () => {
      const step = script(phase++);
      steps.push(step);
      current.freed = step === 'freed';
      return { attempted: 1, unloaded: step === 'give-up' ? 0 : 1 };
    });
    const current = { freed: false };
    // The driver figure rises as soon as the first unload is read back, so the 3 s wait ends at its first poll.
    const read = vi.fn(async () => [dev(0, current.freed ? 3_000 : 500)]);
    const posts: Array<Record<string, string> | undefined> = [];
    const render = async () => {
      current.freed = false;
      const doPost = vi.fn(async (_s?: AbortSignal, headers?: Record<string, string>) => {
        posts.push(headers);
        if (!headers) return ok();
        if ((headers[ALLOW] ?? '').split(',').includes(K)) return ok();
        return current.freed ? ok() : foreign();
      });
      const p = withCapacityRetry(doPost, opts({ evictEndpointsForeign: lever, capacityProbe: { read } }));
      let done = false;
      const watched = p.then(
        (r) => ((done = true), r),
        (e) => ((done = true), Promise.reject(e)),
      );
      for (let i = 0; i < 200 && !done; i++) await vi.advanceTimersByTimeAsync(250);
      await watched;
      return posts[posts.length - 1];
    };
    return { render, lever, steps };
  }
  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it('alternating analysis and render every 2 minutes with a lever that works: EVERY render is unloaded, for 30+ minutes', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const w = world(() => 'freed');
    for (let i = 0; i < 16; i++) {
      await w.render();
      await wait(120_000);
    }
    expect(w.lever).toHaveBeenCalledTimes(16);
  });

  it('another client reloading the model within seconds: at most one eviction per 30 s (flat), the accepted bound', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t0 = Date.now();
    let evictions = 0;
    const times: number[] = [];
    const lever = vi.fn(async () => {
      times.push(Date.now() - t0);
      evictions++;
      return { attempted: 1, unloaded: 1 };
    });
    // a world with this lever: the unload frees the card for the call that ran it
    const freed = { v: false };
    const read = async () => [dev(0, freed.v ? 3_000 : 500)];
    while (Date.now() - t0 < 1_200_000) {
      freed.v = false;
      const doPost = async (_s?: AbortSignal, h?: Record<string, string>) =>
        !h || (h[ALLOW] ?? '').split(',').includes(K) || freed.v ? ok() : foreign();
      const p = withCapacityRetry(
        doPost,
        opts({
          capacityProbe: { read },
          evictEndpointsForeign: async () => {
            const r = await lever();
            freed.v = true;
            return r;
          },
        }),
      );
      let done = false;
      void p.then(() => (done = true), () => (done = true));
      for (let i = 0; i < 200 && !done; i++) await vi.advanceTimersByTimeAsync(250);
      await p;
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(evictions).toBeGreaterThan(25);
    expect(evictions).toBeLessThan(45);
    for (let i = 1; i < times.length; i++) {
      expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(30_000);
      expect(times[i] - times[i - 1]).toBeLessThan(36_000); // flat: never doubled
    }
  });

  it('a failure streak at 240 s followed by one successful unload: the next failure starts again at 30 s', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const w = world((n) => (n === 4 ? 'freed' : 'give-up'));
    await w.render(); // give-up: 30 s
    await wait(31_000);
    await w.render(); // 60 s
    await wait(61_000);
    await w.render(); // 120 s
    await wait(121_000);
    await w.render(); // 240 s
    await wait(241_000);
    await w.render(); // freed: flat 30 s, streak cleared
    expect(w.steps).toEqual(['give-up', 'give-up', 'give-up', 'give-up', 'freed']);
    await wait(31_000);
    await w.render(); // phase 6: give-up, the first of a new streak: 30 s
    await wait(31_000);
    await w.render(); // had the streak survived this would still be backing off (480 s)
    expect(w.lever).toHaveBeenCalledTimes(7);
  });

  it('an unload the lever reports but whose re-post is refused again counts as unsuccessful and escalates', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const w = world(() => 'still-full');
    await w.render(); // 30 s
    await wait(31_000);
    await w.render(); // 60 s
    await wait(31_000);
    const third = await w.render(); // still inside the 60 s: sent as Allow, no phase
    expect(third).toEqual({ [REFUSE]: 'refuse', [ALLOW]: K });
    expect(w.lever).toHaveBeenCalledTimes(2);
    await wait(31_000);
    await w.render(); // 62 s after the second phase: it is over
    expect(w.lever).toHaveBeenCalledTimes(3);
  });

  it('followers of one shared phase end up with ONE back-off: three refused re-posts escalate once, not three times', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const w = world((n) => (n === 0 ? 'give-up' : 'still-full'));
    await w.render(); // 30 s
    await wait(31_000);
    const lever = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 100));
      return { attempted: 1, unloaded: 1 };
    });
    const calls = [1, 2, 3].map(() =>
      withCapacityRetry(
        async (_s?: AbortSignal, h?: Record<string, string>) => (!h || (h[ALLOW] ?? '').split(',').includes(K) ? ok() : foreign()),
        opts({ evictEndpointsForeign: lever }),
      ),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all(calls);
    expect(lever).toHaveBeenCalledTimes(1);
    await wait(61_000); // a single escalation is 60 s; three would be 240 s
    await w.render();
    expect(w.lever).toHaveBeenCalledTimes(2);
  });
});

describe('a call whose own re-check is refused logs for itself (#4995 review pass 3)', () => {
  it('two operations sharing a phase that frees room for only one: the larger one logs the load-on-top, the admitted one does not', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const lever = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 100));
      return { attempted: 1, unloaded: 1 };
    });
    let freed = false;
    const read = async () => [dev(0, freed ? 3_000 : 500)];
    const freeing = async () => {
      const r = await lever();
      freed = true;
      return r;
    };
    // The small op fits once the model is gone; the large one is still refused advisorily and ends in step 4.
    const small = withCapacityRetry(
      async (_s?: AbortSignal, h?: Record<string, string>) => (!h || freed ? ok() : foreign()),
      opts({ evictEndpointsForeign: freeing, capacityProbe: { read }, engine: 'kokoro' }),
    );
    const large = withCapacityRetry(
      async (_s?: AbortSignal, h?: Record<string, string>) => (!h ? ok() : foreign()),
      opts({ evictEndpointsForeign: freeing, capacityProbe: { read }, engine: 'qwen' }),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all([small, large]);
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('held outside Castwright'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('[gpu] qwen on cuda:0');
  });
});
