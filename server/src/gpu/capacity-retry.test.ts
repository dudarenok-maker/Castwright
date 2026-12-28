import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  withCapacityRetry,
  getCapacityWaiterCount,
  parseNoCapacity,
  createHardTimeoutAbortReason,
} from './capacity-retry.js';
import { NoCapacityError } from '../tts/tts-errors.js';
import { setProbeSidecarHealthProvider } from './sidecar-health-gate.js';
import { registerEndpointCallInFlight } from '../analyzer/analyzer-concurrency.js';
import { evictIdleQwenBase } from './evict-idle-tts.js';

/* Free-function contract for the reusable no-capacity retry helper (Task 5,
   #1720). Unlike the old SidecarTtsProvider.postWithCapacityRetry, this
   RETURNS any non-`noCapacity` response (ok or failure) — the caller applies
   its own error handling. It only throws NoCapacityError after maxAttempts,
   or an abort rejection. */

function noCapacityResponse(neededMb: number, deviceKey: string): Response {
  return new Response(JSON.stringify({ noCapacity: true, neededMb, deviceKey }), {
    status: 503,
    statusText: 'Service Unavailable',
    headers: { 'content-type': 'application/json' },
  });
}

function okResponse(): Response {
  return new Response(Buffer.from([0x01, 0x02]), {
    status: 200,
    headers: { 'content-type': 'audio/L16;codec=pcm;rate=24000' },
  });
}

function fakeDevices(deviceKey: string, freeMb: number) {
  const [kind, indexStr] = deviceKey.split(':');
  return [
    {
      kind: kind as 'cuda' | 'rocm' | 'mps' | 'cpu',
      index: Number(indexStr),
      label: deviceKey,
      totalMb: 8_000,
      freeMb,
    },
  ];
}

describe('withCapacityRetry', () => {
  it('(a) first doPost returns ok → returned as-is, capacityProbe.read NOT called', async () => {
    const ok = okResponse();
    const doPost = vi.fn(async () => ok);
    const capacityProbeRead = vi.fn();

    const result = await withCapacityRetry(doPost, {
      engine: 'coqui',
      capacityProbe: { read: capacityProbeRead },
    });

    expect(result).toBe(ok);
    expect(doPost).toHaveBeenCalledTimes(1);
    expect(capacityProbeRead).not.toHaveBeenCalled();
  });

  it('(b) noCapacity 503 + eviction would help + analysis idle → evicts once, retries, succeeds', async () => {
    let calls = 0;
    const doPost = vi.fn(async () => {
      calls += 1;
      return calls === 1 ? noCapacityResponse(2_000, 'cuda:0') : okResponse();
    });
    const evictOllama = vi.fn(async () => {});
    const analyzerEvictWouldHelp = vi.fn(async () => true);

    const result = await withCapacityRetry(doPost, {
      engine: 'coqui',
      capacityProbe: { read: async () => fakeDevices('cuda:0', 500) },
      evictOllama,
      analyzerEvictWouldHelp,
      isAnalysisInFlight: () => false,
      pollMs: 1,
      maxAttempts: 5,
    });

    expect(calls).toBe(2);
    expect(evictOllama).toHaveBeenCalledTimes(1);
    expect(analyzerEvictWouldHelp).toHaveBeenCalledWith(2_000, 500);
    expect(result.ok).toBe(true);
  });

  it('(c) persistent noCapacity → throws NoCapacityError after maxAttempts', async () => {
    const doPost = vi.fn(async () => noCapacityResponse(4_000, 'cuda:0'));

    const err = await withCapacityRetry(doPost, {
      engine: 'qwen',
      capacityProbe: { read: async () => fakeDevices('cuda:0', 100) },
      evictOllama: vi.fn(async () => {}),
      analyzerEvictWouldHelp: async () => false,
      isAnalysisInFlight: () => false,
      pollMs: 0,
      maxAttempts: 3,
    }).then(
      () => null,
      (e) => e,
    );

    expect(err).toBeInstanceOf(NoCapacityError);
    expect(err.engine).toBe('qwen');
    expect(err.neededMb).toBe(4_000);
    expect(err.deviceKey).toBe('cuda:0');
    expect(doPost).toHaveBeenCalledTimes(3);
    expect(getCapacityWaiterCount()).toBe(0);
  });

  it('(d) CONTRACT: a 503 that is NOT noCapacity is returned, not thrown', async () => {
    const body = new Response(JSON.stringify({ detail: 'base17-unavailable' }), {
      status: 503,
      headers: { 'content-type': 'application/json' },
    });
    const doPost = vi.fn(async () => body);
    const capacityProbeRead = vi.fn();

    const result = await withCapacityRetry(doPost, {
      engine: 'qwen',
      capacityProbe: { read: capacityProbeRead },
    });

    expect(result).toBe(body);
    expect(result.status).toBe(503);
    expect(doPost).toHaveBeenCalledTimes(1);
    expect(capacityProbeRead).not.toHaveBeenCalled();
  });

  it('(e) a 500 response is returned, not thrown', async () => {
    const body = new Response('internal error', { status: 500 });
    const doPost = vi.fn(async () => body);
    const capacityProbeRead = vi.fn();

    const result = await withCapacityRetry(doPost, {
      engine: 'coqui',
      capacityProbe: { read: capacityProbeRead },
    });

    expect(result).toBe(body);
    expect(result.status).toBe(500);
    expect(capacityProbeRead).not.toHaveBeenCalled();
  });

  it('frees an idle TTS base before falling back to the poll', async () => {
    const evictIdleTts = vi.fn().mockResolvedValue(true);
    let calls = 0;
    const doPost = vi.fn(async () => {
      calls += 1;
      return calls === 1 ? noCapacityResponse(4000, 'cuda:0') : new Response('ok', { status: 200 });
    });

    const res = await withCapacityRetry(doPost, {
      engine: 'qwen',
      evictIdleTts,
      /* Analyzer lever off, so the TTS lever is the only thing that can rescue it. */
      analyzerEvictWouldHelp: async () => false,
      pollMs: 0,
    });

    expect(res.status).toBe(200);
    expect(evictIdleTts).toHaveBeenCalledTimes(1);
    expect(doPost).toHaveBeenCalledTimes(2); // refused, freed, retried OK
  });

  it('#4066: a declined auto-free re-arms the one-shot latch, so a later poll can still free', async () => {
    /* The lever declines while another design is resident on the card. That
       is a "not yet", not a "no": the latch must stay armed so the next poll
       asks again (a plain `false` keeps the one-shot behaviour above). */
    const evictIdleTts = vi.fn().mockResolvedValueOnce('declined').mockResolvedValueOnce(true);
    let calls = 0;
    const doPost = vi.fn(async () => {
      calls += 1;
      return calls < 3 ? noCapacityResponse(6144, 'cuda:0') : new Response('ok', { status: 200 });
    });

    const res = await withCapacityRetry(doPost, {
      engine: 'qwen',
      evictIdleTts,
      analyzerEvictWouldHelp: async () => false,
      evictEndpoints: async () => ({ attempted: 0, unloaded: 0 }),
      pollMs: 0,
      maxAttempts: 5,
    });

    expect(res.status).toBe(200);
    expect(evictIdleTts).toHaveBeenCalledTimes(2);
    expect(evictIdleTts).toHaveBeenCalledWith('cuda:0', expect.objectContaining({ sawRepair: false }));
  });

  it('#4079: a render-own Quality synth refused for capacity frees Kokoro once and retries at once', async () => {
    let calls = 0;
    const doPost = vi.fn(async () => {
      calls += 1;
      return calls < 2 ? noCapacityResponse(6144, 'cuda:0') : new Response('ok', { status: 200 });
    });
    const freeKokoroForRender = vi.fn(async () => true);

    const res = await withCapacityRetry(doPost, {
      engine: 'qwen',
      evictIdleTts: async () => false, // a render is in flight: the #4066 lever is inert
      freeKokoroForRender,
      analyzerEvictWouldHelp: async () => false,
      evictEndpoints: async () => ({ attempted: 0, unloaded: 0 }),
      pollMs: 10_000, // a poll wait would blow the test timeout: the retry must be immediate
      maxAttempts: 5,
    });

    expect(res.status).toBe(200);
    expect(freeKokoroForRender).toHaveBeenCalledTimes(1);
    expect(freeKokoroForRender).toHaveBeenCalledWith('cuda:0');
  });

  it('#4079: the Kokoro exception is one-shot per call and its failure falls through to the normal poll', async () => {
    let calls = 0;
    const doPost = vi.fn(async () => {
      calls += 1;
      return calls < 3 ? noCapacityResponse(6144, 'cuda:0') : new Response('ok', { status: 200 });
    });
    const freeKokoroForRender = vi.fn(async () => false);

    const res = await withCapacityRetry(doPost, {
      engine: 'qwen',
      evictIdleTts: async () => false,
      freeKokoroForRender,
      analyzerEvictWouldHelp: async () => false,
      evictEndpoints: async () => ({ attempted: 0, unloaded: 0 }),
      pollMs: 0,
      maxAttempts: 5,
    });

    expect(res.status).toBe(200);
    expect(freeKokoroForRender).toHaveBeenCalledTimes(1);
  });

  it('#4079: without the render-synth hook (a design, a preview, any other op) nothing extra is freed', async () => {
    const evictIdleTts = vi.fn(async () => false);
    let calls = 0;
    const doPost = vi.fn(async () => {
      calls += 1;
      return calls < 2 ? noCapacityResponse(6144, 'cuda:0') : new Response('ok', { status: 200 });
    });
    const res = await withCapacityRetry(doPost, {
      engine: 'qwen',
      evictIdleTts,
      analyzerEvictWouldHelp: async () => false,
      evictEndpoints: async () => ({ attempted: 0, unloaded: 0 }),
      pollMs: 0,
      maxAttempts: 5,
    });
    expect(res.status).toBe(200);
    expect(evictIdleTts).toHaveBeenCalledTimes(1); // and only the #4066 lever ran
  });

  it('#4075: a lever declining while a repair is active is re-asked on later polls, and frees once it ends', async () => {
    /* Behaviour pin on withCapacityRetry's 'declined' handling (the mock lever
       stands in for evictIdleQwenBase): a short repair holds the lever at
       'declined' (latch stays armed); when it ends the lever frees the base and
       admission succeeds. The real-lever test below is the regression test. */
    let generationActive = true;
    const evictIdleTts = vi.fn(async () => (generationActive ? ('declined' as const) : true));
    let calls = 0;
    const doPost = vi.fn(async () => {
      calls += 1;
      if (calls === 3) generationActive = false; // the repair ends during the third poll
      return calls < 4 ? noCapacityResponse(6144, 'cuda:0') : new Response('ok', { status: 200 });
    });
    const pollMs = 20;

    const start = Date.now();
    const res = await withCapacityRetry(doPost, {
      engine: 'qwen',
      evictIdleTts,
      analyzerEvictWouldHelp: async () => false,
      evictEndpoints: async () => ({ attempted: 0, unloaded: 0 }),
      pollMs,
      maxAttempts: 6,
    });
    const elapsed = Date.now() - start;

    expect(res.status).toBe(200);
    expect(evictIdleTts).toHaveBeenCalledTimes(3); // declined x2, then the real free
    expect(doPost).toHaveBeenCalledTimes(4);
    /* No tight loop: each declined attempt takes the poll wait (2 waits before the free). */
    expect(elapsed).toBeGreaterThanOrEqual(2 * pollMs - 10);
  });

  it('#4075: a design that hits NoCapacity during a repair is freed by the REAL lever once the repair ends', async () => {
    /* End to end through evictIdleQwenBase: a repair is in flight for the
       first denials, then ends. Before #4075 the lever answered `false` during
       the repair, the latch was spent, and the base was never freed - so
       admission is only granted here once a reconcile (an eviction) has run. */
    let repairActive = true;
    const reconcile = vi.fn(async () => true);
    let calls = 0;
    const doPost = vi.fn(async () => {
      calls += 1;
      if (calls === 3) repairActive = false;
      return reconcile.mock.calls.length > 0
        ? new Response('ok', { status: 200 })
        : noCapacityResponse(6144, 'cuda:0');
    });

    const res = await withCapacityRetry(doPost, {
      engine: 'qwen',
      evictIdleTts: (deviceKey, quiet) =>
        evictIdleQwenBase({
          modelKey: 'qwen3-tts-0.6b',
          purpose: 'design',
          deviceKey,
          quiet,
          _spliceEpoch: () => 0,
          _isAnyGenerationActive: () => repairActive,
          _isRepairOnlyKnownActive: () => repairActive,
          _probeHealth: async () => ({ status: 'ok', qwenLoaded: true }) as never,
          _reconcile: reconcile,
        }),
      analyzerEvictWouldHelp: async () => false,
      evictEndpoints: async () => ({ attempted: 0, unloaded: 0 }),
      pollMs: 0,
      maxAttempts: 6,
    });

    expect(res.status).toBe(200);
    expect(reconcile).toHaveBeenCalledTimes(1);
    /* Quiet-poll rule: the first idle poll (call 3) does NOT evict; the second
       (call 4) does, so admission is granted on call 5. */
    expect(doPost).toHaveBeenCalledTimes(5);
  });

  it('#4075: a splice-batch gap (idle, then the next chapter registers) does not evict; a real quiet streak does', async () => {
    /* Fix-audio batch: one splice POST per chapter, so the gate reads idle
       between chapters. Poll 3 is a gap (idle), poll 4 is chapter 2 (active),
       polls 5-6 are idle for good. Only the second consecutive idle poll may
       evict. */
    const activeByPoll = [true, true, false, true, false, false];
    const epoch = 0;
    let calls = 0;
    const reconcile = vi.fn(async () => true);
    const doPost = vi.fn(async () => {
      calls += 1;
      return reconcile.mock.calls.length > 0
        ? new Response('ok', { status: 200 })
        : noCapacityResponse(6144, 'cuda:0');
    });
    let evictedAtPoll = 0;

    const res = await withCapacityRetry(doPost, {
      engine: 'qwen',
      evictIdleTts: async (deviceKey, quiet) => {
        const active = activeByPoll[calls - 1] ?? false;
        const out = await evictIdleQwenBase({
          modelKey: 'qwen3-tts-0.6b',
          purpose: 'design',
          deviceKey,
          quiet,
          _spliceEpoch: () => epoch,
          _isAnyGenerationActive: () => active,
          _isRepairOnlyKnownActive: () => active,
          _probeHealth: async () => ({ status: 'ok', qwenLoaded: true }) as never,
          _reconcile: async () => {
            evictedAtPoll = calls;
            return reconcile();
          },
        });
        return out;
      },
      analyzerEvictWouldHelp: async () => false,
      evictEndpoints: async () => ({ attempted: 0, unloaded: 0 }),
      pollMs: 0,
      maxAttempts: 10,
    });

    expect(res.status).toBe(200);
    expect(evictedAtPoll).toBe(6);
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  it('#4075: a short chapter that splices wholly BETWEEN two polls (unseen by the gate) does not let poll 3 evict', async () => {
    /* Reviewer's repro: gap 1, an unseen short chapter, gap 2. The gate reads
       idle at every poll after the first, but the splice epoch moves between
       polls 2 and 3, so poll 3 restarts the streak; only poll 4 may evict. */
    let epoch = 0;
    let calls = 0;
    let evictedAtPoll = 0;
    const reconcile = vi.fn(async () => true);
    const doPost = vi.fn(async () => {
      calls += 1;
      if (calls === 3) epoch += 1; // chapter 2 registers and releases before poll 3's ask
      return reconcile.mock.calls.length > 0
        ? new Response('ok', { status: 200 })
        : noCapacityResponse(6144, 'cuda:0');
    });

    const res = await withCapacityRetry(doPost, {
      engine: 'qwen',
      evictIdleTts: async (deviceKey, quiet) => {
        const active = calls === 1;
        return evictIdleQwenBase({
          modelKey: 'qwen3-tts-0.6b',
          purpose: 'design',
          deviceKey,
          quiet,
          _spliceEpoch: () => epoch,
          _isAnyGenerationActive: () => active,
          _isRepairOnlyKnownActive: () => active,
          _probeHealth: async () => ({ status: 'ok', qwenLoaded: true }) as never,
          _reconcile: async () => {
            evictedAtPoll = calls;
            return reconcile();
          },
        });
      },
      analyzerEvictWouldHelp: async () => false,
      evictEndpoints: async () => ({ attempted: 0, unloaded: 0 }),
      pollMs: 0,
      maxAttempts: 10,
    });

    expect(res.status).toBe(200);
    expect(evictedAtPoll).toBe(4);
  });

  it('#4075: during a RENDER the real lever is consulted once (latch spent) and never re-asked, even after the render ends', async () => {
    /* A book render has a gap between one chapter's job deregistering and the
       next registering; a lever re-asked on every poll would land in it and
       unload the render's base. So a render answers `false` (spends the
       latch). The render "ends" on the third denial; the lever must NOT be
       asked again, so nothing is reconciled and admission is never granted. */
    let renderActive = true;
    const reconcile = vi.fn(async () => true);
    const leverCalls = vi.fn();
    let calls = 0;
    const doPost = vi.fn(async () => {
      calls += 1;
      if (calls === 3) renderActive = false;
      return reconcile.mock.calls.length > 0
        ? new Response('ok', { status: 200 })
        : noCapacityResponse(6144, 'cuda:0');
    });

    await expect(
      withCapacityRetry(doPost, {
        engine: 'qwen',
        evictIdleTts: (deviceKey) => {
          leverCalls();
          return evictIdleQwenBase({
            modelKey: 'qwen3-tts-0.6b',
            purpose: 'design',
            deviceKey,
            _isAnyGenerationActive: () => renderActive,
            _isRepairOnlyKnownActive: () => false,
            _probeHealth: async () => ({ status: 'ok', qwenLoaded: true }) as never,
            _reconcile: reconcile,
          });
        },
        analyzerEvictWouldHelp: async () => false,
        evictEndpoints: async () => ({ attempted: 0, unloaded: 0 }),
        pollMs: 0,
        maxAttempts: 5,
      }),
    ).rejects.toThrow(NoCapacityError);

    expect(leverCalls).toHaveBeenCalledTimes(1);
    expect(reconcile).not.toHaveBeenCalled();
  });

  it('#4075: a lever that keeps declining is bounded by maxAttempts, not retried in a tight loop', async () => {
    /* Behaviour pin on the retry loop with a mock lever (passes without #4075). */
    const evictIdleTts = vi.fn().mockResolvedValue('declined');
    const doPost = vi.fn(async () => noCapacityResponse(6144, 'cuda:0'));

    await expect(
      withCapacityRetry(doPost, {
        engine: 'qwen',
        evictIdleTts,
        analyzerEvictWouldHelp: async () => false,
        evictEndpoints: async () => ({ attempted: 0, unloaded: 0 }),
        pollMs: 0,
        maxAttempts: 3,
      }),
    ).rejects.toThrow(NoCapacityError);

    expect(doPost).toHaveBeenCalledTimes(3);
    expect(evictIdleTts).toHaveBeenCalledTimes(3);
  });

  it('#1839 finding 1: evictIdleTts reporting false does not burn an immediate no-op retry — it still takes the poll wait', async () => {
    /* Before the fix, evictIdleTts (evict-idle-tts.ts's evictIdleQwenBase)
       reported `true` whenever it was CALLED, even when it froze nothing —
       so `if (await evictIdleTts()) continue;` fired an immediate retry with
       no poll wait, wasting one of the limited maxAttempts on a guaranteed
       repeat 503. With the honest `false`, this attempt must instead fall
       through to the normal poll wait (measured via elapsed wall-clock time,
       since maxAttempts:2 leaves exactly one wait before giving up). */
    const evictIdleTts = vi.fn().mockResolvedValue(false); // ran, but froze nothing
    const doPost = vi.fn(async () => noCapacityResponse(4000, 'cuda:0'));
    const pollMs = 40;

    const start = Date.now();
    await expect(
      withCapacityRetry(doPost, {
        engine: 'qwen',
        evictIdleTts,
        analyzerEvictWouldHelp: async () => false,
        pollMs,
        maxAttempts: 2,
      }),
    ).rejects.toThrow(NoCapacityError);
    const elapsed = Date.now() - start;

    expect(evictIdleTts).toHaveBeenCalledTimes(1);
    expect(doPost).toHaveBeenCalledTimes(2);
    // A wasted immediate `continue` would finish in well under pollMs; a
    // real poll wait takes at least pollMs before the second doPost fires.
    expect(elapsed).toBeGreaterThanOrEqual(pollMs - 5);
  });

  it('does not retry the TTS eviction more than once', async () => {
    const evictIdleTts = vi.fn().mockResolvedValue(true);
    const doPost = vi.fn(async () => noCapacityResponse(4000, 'cuda:0'));

    await expect(
      withCapacityRetry(doPost, {
        engine: 'qwen',
        evictIdleTts,
        analyzerEvictWouldHelp: async () => false,
        pollMs: 0,
        maxAttempts: 3,
      }),
    ).rejects.toThrow(NoCapacityError);

    expect(evictIdleTts).toHaveBeenCalledTimes(1);
  });

  it('(f) getCapacityWaiterCount() reflects a parked waiter while polling, back to 0 after', async () => {
    expect(getCapacityWaiterCount()).toBe(0);
    let calls = 0;
    const doPost = vi.fn(async () => {
      calls += 1;
      if (calls === 2) {
        // The retry after the poll wait — the waiter count should already be up.
        expect(getCapacityWaiterCount()).toBe(1);
      }
      return calls === 1 ? noCapacityResponse(2_000, 'cuda:0') : okResponse();
    });

    await withCapacityRetry(doPost, {
      engine: 'coqui',
      capacityProbe: { read: async () => fakeDevices('cuda:0', 500) },
      evictOllama: vi.fn(async () => {}),
      analyzerEvictWouldHelp: async () => false, // force the poll wait, no eviction
      isAnalysisInFlight: () => false,
      pollMs: 1,
      maxAttempts: 5,
    });

    expect(calls).toBe(2);
    expect(getCapacityWaiterCount()).toBe(0);
  });
});

describe('withCapacityRetry — design-resident extended wait (#2678 Task 3)', () => {
  // #2678 review N5: several tests below register a fake sidecar-health
  // provider via `setProbeSidecarHealthProvider`. Without a reset, the
  // "unregistered → fails closed" test a few lines down only passed because
  // it happens to run FIRST in file/declaration order — a reorder (or a new
  // test inserted above it) would silently leak a fake provider into it.
  // Reset to the unregistered state after every test so isolation doesn't
  // depend on order.
  afterEach(() => {
    setProbeSidecarHealthProvider(null);
  });

  it('(1) isDesignResident true throughout → keeps polling past generic maxAttempts, up to the design budget', async () => {
    const doPost = vi.fn(async () => noCapacityResponse(4_000, 'cuda:0'));
    const isDesignResident = vi.fn().mockResolvedValue(true);

    const err = await withCapacityRetry(doPost, {
      engine: 'qwen',
      capacityProbe: { read: async () => fakeDevices('cuda:0', 100) },
      analyzerEvictWouldHelp: async () => false,
      isDesignResident,
      pollMs: 0,
      maxAttempts: 3,
      designMaxAttempts: 5,
    }).then(
      () => null,
      (e) => e,
    );

    expect(err).toBeInstanceOf(NoCapacityError);
    // 3 generic attempts, then 5 more under the design budget.
    expect(doPost).toHaveBeenCalledTimes(3 + 5);
    // Consulted exactly once, at the moment the generic bound was reached.
    expect(isDesignResident).toHaveBeenCalledTimes(1);
    expect(getCapacityWaiterCount()).toBe(0);
  });

  it('(2) doPost starts returning ok partway through the extended window → resolves with that response', async () => {
    let calls = 0;
    const doPost = vi.fn(async () => {
      calls += 1;
      // 3 generic attempts + 2 more under the design budget, then ok.
      return calls <= 5 ? noCapacityResponse(4_000, 'cuda:0') : okResponse();
    });
    const isDesignResident = vi.fn().mockResolvedValue(true);

    const result = await withCapacityRetry(doPost, {
      engine: 'qwen',
      capacityProbe: { read: async () => fakeDevices('cuda:0', 100) },
      analyzerEvictWouldHelp: async () => false,
      isDesignResident,
      pollMs: 0,
      maxAttempts: 3,
      designMaxAttempts: 10,
    });

    expect(result.ok).toBe(true);
    expect(calls).toBe(6);
    expect(isDesignResident).toHaveBeenCalledTimes(1);
    expect(getCapacityWaiterCount()).toBe(0);
  });

  it('(3) isDesignResident false throughout → NoCapacityError still thrown at the ORIGINAL maxAttempts bound', async () => {
    const doPost = vi.fn(async () => noCapacityResponse(4_000, 'cuda:0'));
    const isDesignResident = vi.fn().mockResolvedValue(false);

    const err = await withCapacityRetry(doPost, {
      engine: 'qwen',
      capacityProbe: { read: async () => fakeDevices('cuda:0', 100) },
      analyzerEvictWouldHelp: async () => false,
      isDesignResident,
      pollMs: 0,
      maxAttempts: 3,
      designMaxAttempts: 100,
    }).then(
      () => null,
      (e) => e,
    );

    expect(err).toBeInstanceOf(NoCapacityError);
    expect(doPost).toHaveBeenCalledTimes(3);
    expect(isDesignResident).toHaveBeenCalledTimes(1);
    expect(getCapacityWaiterCount()).toBe(0);
  });

  it('(4) isDesignResident rejects → treated as false (fail-closed), thrown at the original bound, no unhandled rejection', async () => {
    const doPost = vi.fn(async () => noCapacityResponse(4_000, 'cuda:0'));
    const isDesignResident = vi.fn().mockRejectedValue(new Error('probe exploded'));

    await expect(
      withCapacityRetry(doPost, {
        engine: 'qwen',
        capacityProbe: { read: async () => fakeDevices('cuda:0', 100) },
        analyzerEvictWouldHelp: async () => false,
        isDesignResident,
        pollMs: 0,
        maxAttempts: 3,
        designMaxAttempts: 100,
      }),
    ).rejects.toBeInstanceOf(NoCapacityError);

    expect(doPost).toHaveBeenCalledTimes(3);
    expect(getCapacityWaiterCount()).toBe(0);
  });

  it('(5) getCapacityWaiterCount() reflects the call as waiting for the entire extended window, then decrements to 0', async () => {
    expect(getCapacityWaiterCount()).toBe(0);
    let calls = 0;
    const doPost = vi.fn(async () => {
      calls += 1;
      if (calls > 3) {
        // Inside the extended design-budget window — waiter must already be up.
        expect(getCapacityWaiterCount()).toBe(1);
      }
      return calls <= 5 ? noCapacityResponse(4_000, 'cuda:0') : okResponse();
    });

    await withCapacityRetry(doPost, {
      engine: 'qwen',
      capacityProbe: { read: async () => fakeDevices('cuda:0', 100) },
      analyzerEvictWouldHelp: async () => false,
      isDesignResident: async () => true,
      pollMs: 0,
      maxAttempts: 3,
      designMaxAttempts: 10,
    });

    expect(calls).toBe(6);
    expect(getCapacityWaiterCount()).toBe(0);
  });

  it('PR-review finding: caller HARD-TIMEOUT abort mid-design-budget throws NoCapacityError, not a raw AbortError', async () => {
    /* Simulates /api/sidecar/load's own 90s AbortController firing before the
       ~200s extended design-wait budget completes. Before the fix, once
       usingDesignBudget flips true, abortableDelay's rejection (the caller's
       AbortError) propagated straight out of withCapacityRetry — the route's
       `e instanceof NoCapacityError` check missed it, and the caller reported
       a generic "stuck process" timeout instead of the real, well-classified
       capacity-contention diagnosis.

       Deterministic (no wall-clock race): the caller's AbortController fires
       on the FIRST doPost call made after the extended design budget has
       just been committed to (call #3, with maxAttempts:2) — mirroring the
       real route's 90s ceiling landing partway through the extended window.
       pollMs:0 keeps every wait a same-tick no-op except the one the abort
       lands on. The abort is marked via createHardTimeoutAbortReason() —
       exactly what /api/sidecar/load's route now does (#2678 re-review N3) —
       so this stays the ONLY abort shape withCapacityRetry converts. */
    const controller = new AbortController();
    let calls = 0;
    const doPost = vi.fn(async () => {
      calls += 1;
      if (calls === 3) {
        // The caller's own hard timeout fires here — after usingDesignBudget
        // has been committed to (set on call #2), but long before this call's
        // own designMaxAttempts could ever be reached.
        controller.abort(createHardTimeoutAbortReason('caller timeout'));
      }
      return noCapacityResponse(4_000, 'cuda:0');
    });
    const isDesignResident = vi.fn().mockResolvedValue(true);

    const err = await withCapacityRetry(doPost, {
      engine: 'qwen',
      capacityProbe: { read: async () => fakeDevices('cuda:0', 100) },
      analyzerEvictWouldHelp: async () => false,
      isDesignResident,
      signal: controller.signal,
      pollMs: 0,
      maxAttempts: 2,
      designMaxAttempts: 1_000,
    }).then(
      () => null,
      (e) => e,
    );

    expect(err).toBeInstanceOf(NoCapacityError);
    expect((err as InstanceType<typeof NoCapacityError>).engine).toBe('qwen');
    expect((err as InstanceType<typeof NoCapacityError>).neededMb).toBe(4_000);
    expect((err as InstanceType<typeof NoCapacityError>).deviceKey).toBe('cuda:0');
    expect(calls).toBe(3);
    expect(getCapacityWaiterCount()).toBe(0);
  });

  it('#2678 re-review N3: a user-pause/regen-displacement abort mid-design-budget passes through as a plain AbortError, not NoCapacityError', async () => {
    /* Mirrors the previous test exactly, EXCEPT the caller's AbortController
       fires with the same unmarked shape generation.ts's `chapterCtrl` uses
       (a bare `.abort()` — see generation.ts's `onParentAbort`/explicit-pause
       call sites) rather than createHardTimeoutAbortReason(). This is the
       signal shape a real user Pause or regen displacement produces on the
       synthesis path (server/src/tts/sidecar.ts shares the SAME
       withCapacityRetry call with /api/sidecar/load). Before the fix, ANY
       abort while usingDesignBudget was true — marked or not — was converted
       to NoCapacityError, which generation.ts's `name === 'AbortError'`
       pause-detector does not recognise, so it fell through to
       describeSynthesisError and surfaced as a fatal `vram-spill` instead of
       a clean pause. The fix must let this unmarked abort through unchanged:
       a plain AbortError, `.name === 'AbortError'`, not NoCapacityError. */
    const controller = new AbortController();
    let calls = 0;
    const doPost = vi.fn(async () => {
      calls += 1;
      if (calls === 3) {
        controller.abort(); // unmarked — exactly what a user Pause produces
      }
      return noCapacityResponse(4_000, 'cuda:0');
    });
    const isDesignResident = vi.fn().mockResolvedValue(true);

    const err = await withCapacityRetry(doPost, {
      engine: 'qwen',
      capacityProbe: { read: async () => fakeDevices('cuda:0', 100) },
      analyzerEvictWouldHelp: async () => false,
      isDesignResident,
      signal: controller.signal,
      pollMs: 0,
      maxAttempts: 2,
      designMaxAttempts: 1_000,
    }).then(
      () => null,
      (e) => e,
    );

    expect(err).not.toBeInstanceOf(NoCapacityError);
    expect((err as { name?: string })?.name).toBe('AbortError');
    expect(calls).toBe(3);
    expect(getCapacityWaiterCount()).toBe(0);
  });

  it('defaultIsDesignResident (via probeSidecarHealthIfRegistered) does not extend the wait when unregistered — same original bound', async () => {
    // No isDesignResident override, no sidecar-health registration in this
    // test process → probeSidecarHealthIfRegistered() resolves null →
    // defaultIsDesignResident fails closed to false.
    const doPost = vi.fn(async () => noCapacityResponse(4_000, 'cuda:0'));

    await expect(
      withCapacityRetry(doPost, {
        engine: 'qwen',
        capacityProbe: { read: async () => fakeDevices('cuda:0', 100) },
        analyzerEvictWouldHelp: async () => false,
        pollMs: 0,
        maxAttempts: 3,
      }),
    ).rejects.toBeInstanceOf(NoCapacityError);

    expect(doPost).toHaveBeenCalledTimes(3);
  });

  it('#2678 review finding: defaultIsDesignResident does NOT extend the wait when the resident design is on a DIFFERENT device than the one denied', async () => {
    // 2-GPU scenario: VoiceDesign resident on cuda:0, but THIS request was
    // denied capacity on cuda:1 — a different, unrelated card. Before the
    // fix, defaultIsDesignResident only read the global `qwenDesignResident`
    // flag and extended the wait anyway, wasting ~200s on a wait VoiceDesign
    // freeing cuda:0 could never resolve.
    setProbeSidecarHealthProvider(async () => ({
      qwenDesignResident: true,
      qwenDeviceKey: 'cuda:0',
    }));

    const doPost = vi.fn(async () => noCapacityResponse(4_000, 'cuda:1'));

    await expect(
      withCapacityRetry(doPost, {
        engine: 'coqui',
        capacityProbe: { read: async () => fakeDevices('cuda:1', 100) },
        analyzerEvictWouldHelp: async () => false,
        pollMs: 0,
        maxAttempts: 3,
      }),
    ).rejects.toBeInstanceOf(NoCapacityError);

    // No extension: gives up at the ORIGINAL maxAttempts bound, not the
    // (much larger) design budget.
    expect(doPost).toHaveBeenCalledTimes(3);
  });

  it('review finding: default isDesignResident + default describeBlockers share ONE sidecar-health probe on give-up, not two', async () => {
    // Both isDesignResident (false, so the call proceeds to give up) and
    // describeBlockers run at the SAME give-up decision, back-to-back, when
    // both are left at their defaults. Before the fix each called
    // probeSidecarHealthIfRegistered() independently — two full live
    // /health round-trips (each with its own timeout and disk-touching side
    // effects) for one give-up event. After the fix they share one probe.
    const probe = vi.fn(async () => ({
      qwenDesignResident: false,
      qwenDeviceKey: 'cuda:0',
      modelLoaded: false,
      kokoroLoaded: false,
      qwenLoaded: false,
      qwenBase17Loaded: false,
    }));
    setProbeSidecarHealthProvider(probe);

    const doPost = vi.fn(async () => noCapacityResponse(4_000, 'cuda:1'));

    await expect(
      withCapacityRetry(doPost, {
        engine: 'coqui',
        capacityProbe: { read: async () => fakeDevices('cuda:1', 100) },
        analyzerEvictWouldHelp: async () => false,
        pollMs: 0,
        maxAttempts: 3,
      }),
    ).rejects.toBeInstanceOf(NoCapacityError);

    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('#2678 review finding: defaultIsDesignResident DOES extend the wait when the resident design is on the SAME device as the one denied', async () => {
    setProbeSidecarHealthProvider(async () => ({
      qwenDesignResident: true,
      qwenDeviceKey: 'cuda:1',
    }));

    const doPost = vi.fn(async () => noCapacityResponse(4_000, 'cuda:1'));

    await expect(
      withCapacityRetry(doPost, {
        engine: 'coqui',
        capacityProbe: { read: async () => fakeDevices('cuda:1', 100) },
        analyzerEvictWouldHelp: async () => false,
        pollMs: 0,
        maxAttempts: 3,
        designMaxAttempts: 5,
      }),
    ).rejects.toBeInstanceOf(NoCapacityError);

    // Extended: 3 generic attempts + 5 more under the design budget.
    expect(doPost).toHaveBeenCalledTimes(3 + 5);
  });

  it('#2678 review finding: defaultDescribeBlockers forwards qwenDesignResident into the give-up error', async () => {
    // Same extended-wait-then-exhausted scenario as above, but this pins that
    // the FINAL NoCapacityError actually names the resident VoiceDesign as a
    // blocker — previously describeVramBlockers had no way to hear about it,
    // so the operator got a generic "free VRAM" message even though a
    // VoiceDesign was the exact, known cause.
    setProbeSidecarHealthProvider(async () => ({
      qwenDesignResident: true,
      qwenDeviceKey: 'cuda:1',
    }));

    const doPost = vi.fn(async () => noCapacityResponse(4_000, 'cuda:1'));

    await expect(
      withCapacityRetry(doPost, {
        engine: 'coqui',
        capacityProbe: { read: async () => fakeDevices('cuda:1', 100) },
        analyzerEvictWouldHelp: async () => false,
        pollMs: 0,
        maxAttempts: 3,
        designMaxAttempts: 5,
      }),
    ).rejects.toMatchObject({
      blockers: [
        {
          model: 'A voice design',
          remedy: 'Wait for the in-progress voice design to finish — it frees automatically once idle.',
        },
      ],
    });
  });

  it('#4533: a preview that gives up behind a live mint / design names the base that op holds', async () => {
    // Mid-mint the 0.6B + 1.7B are resident and VoiceDesign is gone, so the
    // old blocker list was empty and the error said only "free VRAM".
    setProbeSidecarHealthProvider(async () => ({ qwenLoaded: true, qwenBase17Loaded: true, qwenDeviceKey: 'cuda:0' }));
    const give = (live: { design: number; mint: number }) =>
      withCapacityRetry(vi.fn(async () => noCapacityResponse(3_584, 'cuda:0')), {
        engine: 'coqui',
        capacityProbe: { read: async () => fakeDevices('cuda:0', 100) },
        analyzerEvictWouldHelp: async () => false,
        pollMs: 0,
        maxAttempts: 2,
        inFlightDesignMint: () => live,
      });
    await expect(give({ design: 0, mint: 1 })).rejects.toThrow(
      /Quality Qwen voice model is loaded — It is in use by the voice variant being made — wait for the variant/,
    );
    await expect(give({ design: 1, mint: 0 })).rejects.toThrow(
      /standard Qwen voice model is loaded — It is in use by the voice design in progress — wait for the design/,
    );
    await expect(give({ design: 0, mint: 0 })).rejects.toThrow(
      'Not enough GPU memory for coqui (3584MB) — free VRAM or attach a second GPU.',
    );
  });

  it('#6417: a refused Qwen op names the other resident tier, only on the denied card', async () => {
    setProbeSidecarHealthProvider(async () => ({ qwenLoaded: true, qwenBase17Loaded: true, qwenDeviceKey: 'cuda:0' }));
    const give = (deviceKey: string) =>
      withCapacityRetry(vi.fn(async () => noCapacityResponse(6_144, deviceKey)), {
        engine: 'qwen',
        qwenTier: '1.7b',
        capacityProbe: { read: async () => fakeDevices(deviceKey, 100) },
        analyzerEvictWouldHelp: async () => false,
        pollMs: 0,
        maxAttempts: 2,
      });
    await expect(give('cuda:0')).rejects.toThrow(/standard Qwen voice model is loaded — .*press Stop on "Qwen"/);
    await expect(give('cuda:1')).rejects.toThrow(
      'Not enough GPU memory for qwen (6144MB) — free VRAM or attach a second GPU.',
    );
  });

  it("#4533: a mint / design that itself gives up is not told to wait for itself, and a base on another card is not named", async () => {
    setProbeSidecarHealthProvider(async () => ({ qwenLoaded: true, qwenBase17Loaded: true, qwenDeviceKey: 'cuda:0' }));
    const give = (
      live: { design: number; mint: number },
      purpose: 'design' | 'mint' | undefined,
      deviceKey = 'cuda:0',
    ) =>
      withCapacityRetry(vi.fn(async () => noCapacityResponse(3_584, deviceKey)), {
        engine: 'qwen',
        purpose,
        capacityProbe: { read: async () => fakeDevices(deviceKey, 100) },
        analyzerEvictWouldHelp: async () => false,
        pollMs: 0,
        maxAttempts: 2,
        inFlightDesignMint: () => live,
      });
    // The caller's own increment (design-voice-core.ts) is the only live op: nothing else to wait for.
    await expect(give({ design: 0, mint: 1 }, 'mint')).rejects.toThrow(
      'Not enough GPU memory for qwen (3584MB) — free VRAM or attach a second GPU.',
    );
    await expect(give({ design: 1, mint: 0 }, 'design')).rejects.toThrow(
      'Not enough GPU memory for qwen (3584MB) — free VRAM or attach a second GPU.',
    );
    // ...but another live op beside the caller is still named.
    await expect(give({ design: 0, mint: 2 }, 'mint')).rejects.toThrow(/voice variant being made/);
    // A base resident on a different card than the denied device is not named.
    await expect(give({ design: 0, mint: 1 }, undefined, 'cuda:1')).rejects.toThrow(
      'Not enough GPU memory for qwen (3584MB) — free VRAM or attach a second GPU.',
    );
  });

  it('#4533: a design that is both in flight and resident is listed once', async () => {
    setProbeSidecarHealthProvider(async () => ({
      qwenLoaded: true,
      qwenDesignResident: true,
      qwenDeviceKey: 'cuda:0',
    }));
    const err = await withCapacityRetry(vi.fn(async () => noCapacityResponse(3_584, 'cuda:0')), {
      engine: 'coqui',
      capacityProbe: { read: async () => fakeDevices('cuda:0', 100) },
      analyzerEvictWouldHelp: async () => false,
      pollMs: 0,
      maxAttempts: 2,
      designMaxAttempts: 2,
      inFlightDesignMint: () => ({ design: 1, mint: 0 }),
    }).catch((e) => e);
    expect((err as NoCapacityError).blockers).toHaveLength(1);
  });

  it('#2678 review finding F1: defaultDescribeBlockers does NOT name a design resident on a DIFFERENT device as a blocker', async () => {
    // Same 2-GPU repro as the isDesignResident test above (design resident on
    // cuda:0, this request denied on cuda:1) — but this pins the OTHER half:
    // before the fix, defaultDescribeBlockers forwarded the raw, unqualified
    // `qwenDesignResident` flag straight into describeVramBlockers regardless
    // of which device it named, so the final NoCapacityError still told the
    // operator to "wait for the in-progress voice design to finish" even
    // though that design runs on an unrelated card and can never free cuda:1.
    setProbeSidecarHealthProvider(async () => ({
      qwenDesignResident: true,
      qwenDeviceKey: 'cuda:0',
    }));

    const doPost = vi.fn(async () => noCapacityResponse(4_000, 'cuda:1'));

    const err = await withCapacityRetry(doPost, {
      engine: 'coqui',
      capacityProbe: { read: async () => fakeDevices('cuda:1', 100) },
      analyzerEvictWouldHelp: async () => false,
      pollMs: 0,
      maxAttempts: 3,
      designMaxAttempts: 5,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(NoCapacityError);
    // No extension (isDesignResident correctly says false for this device)...
    expect(doPost).toHaveBeenCalledTimes(3);
    // ...AND no misleading "wait for the voice design" blocker in the error.
    expect((err as NoCapacityError).blockers).toEqual([]);
  });

  it('defaultIsDesignResident does NOT extend the wait for qwenDesignEverLoaded — the process-lifetime latch is not current residency', async () => {
    // qwenDesignEverLoaded is a process-lifetime latch (server/tts-sidecar/main.py):
    // set once on first design use and never reset. If defaultIsDesignResident
    // read that field instead of (or in addition to) qwenDesignResident, every
    // future capacity denial for the rest of the process's life would extend to
    // the ~200s design budget even with no VoiceDesign resident right now. This
    // pins the distinction: everLoaded=true, resident=false/absent, matching
    // deviceKey, must still give up at the ORIGINAL maxAttempts bound.
    setProbeSidecarHealthProvider(async () => ({
      qwenDesignEverLoaded: true,
      qwenDesignResident: false,
      qwenDeviceKey: 'cuda:1',
    }));

    const doPost = vi.fn(async () => noCapacityResponse(4_000, 'cuda:1'));

    await expect(
      withCapacityRetry(doPost, {
        engine: 'coqui',
        capacityProbe: { read: async () => fakeDevices('cuda:1', 100) },
        analyzerEvictWouldHelp: async () => false,
        pollMs: 0,
        maxAttempts: 3,
        designMaxAttempts: 5,
      }),
    ).rejects.toBeInstanceOf(NoCapacityError);

    // No extension: gives up at the ORIGINAL maxAttempts bound, not 3 + 5.
    expect(doPost).toHaveBeenCalledTimes(3);
  });
});

describe('withCapacityRetry — analyzer endpoint eviction (#3084)', () => {
  it('an endpoint call on cuda:1 does not block Ollama eviction for a cuda:0 denial (Ollama gate unchanged)', async () => {
    const release = registerEndpointCallInFlight('other-card');
    try {
      let calls = 0;
      const doPost = vi.fn(async () => (++calls === 1 ? noCapacityResponse(2_000, 'cuda:0') : okResponse()));
      const evictOllama = vi.fn(async () => {});
      await withCapacityRetry(doPost, {
        engine: 'qwen',
        capacityProbe: { read: async () => fakeDevices('cuda:0', 500) },
        evictOllama,
        analyzerEvictWouldHelp: vi.fn(async () => true),
        // isAnalysisInFlight deliberately omitted: the default Ollama slot gate is under test
        evictEndpoints: vi.fn(async () => ({ attempted: 0, unloaded: 0 })),
        pollMs: 1,
        maxAttempts: 5,
      });
      expect(evictOllama).toHaveBeenCalledTimes(1);
    } finally {
      release();
    }
  });

  it('an Ollama call in flight blocks only Ollama eviction: endpoint unloads are still attempted', async () => {
    let calls = 0;
    const doPost = vi.fn(async () => (++calls === 1 ? noCapacityResponse(2_000, 'cuda:0') : okResponse()));
    const evictOllama = vi.fn(async () => {});
    const evictEndpoints = vi.fn(async () => ({ attempted: 1, unloaded: 1 }));
    await withCapacityRetry(doPost, {
      engine: 'qwen',
      capacityProbe: { read: async () => fakeDevices('cuda:0', 3_000) },
      evictOllama,
      analyzerEvictWouldHelp: vi.fn(async () => true),
      isAnalysisInFlight: () => true,
      evictEndpoints,
      pollMs: 1,
      maxAttempts: 5,
    });
    expect(evictEndpoints).toHaveBeenCalledWith('cuda:0');
    expect(evictOllama).not.toHaveBeenCalled();
  });

  it('unloads endpoints for the denied card even when evicting Ollama would not help', async () => {
    let calls = 0;
    const doPost = vi.fn(async () => (++calls === 1 ? noCapacityResponse(2_000, 'cuda:1') : okResponse()));
    const evictEndpoints = vi.fn(async () => ({ attempted: 1, unloaded: 1 }));
    const evictOllama = vi.fn(async () => {});
    await withCapacityRetry(doPost, {
      engine: 'qwen',
      capacityProbe: { read: async () => fakeDevices('cuda:1', 500) },
      evictOllama,
      analyzerEvictWouldHelp: vi.fn(async () => false),
      isAnalysisInFlight: () => false,
      evictEndpoints,
      pollMs: 1,
      maxAttempts: 5,
    });
    expect(evictEndpoints).toHaveBeenCalledWith('cuda:1');
    expect(evictOllama).not.toHaveBeenCalled();
  });

  /* N1 — the two levers must never act on one measurement, and neither latch may spend the
     other's chance. The three cases below use a realistic isAnalysisInFlight: the analyzer is
     mid-call when the denial arrives and its call ends WHILE the unload POST is out (llama-swap
     blocks until the model is gone), which is the sequence a shared latch got wrong. */
  it("Ollama busy at the denial and idle at the next one is still evicted: the endpoint lever never spends Ollama's chance", async () => {
    let calls = 0;
    const doPost = vi.fn(async () => (++calls <= 2 ? noCapacityResponse(2_000, 'cuda:0') : okResponse()));
    let ollamaBusy = true;
    const isAnalysisInFlight = vi.fn(() => ollamaBusy);
    const evictOllama = vi.fn(async () => {});
    /* The analyzer's chunk call finishes while this POST is out. */
    const evictEndpoints = vi.fn(async () => {
      ollamaBusy = false;
      return { attempted: 1, unloaded: 1 };
    });
    await withCapacityRetry(doPost, {
      engine: 'qwen',
      capacityProbe: { read: async () => fakeDevices('cuda:0', 500) },
      evictOllama,
      analyzerEvictWouldHelp: vi.fn(async () => true),
      isAnalysisInFlight,
      evictEndpoints,
      pollMs: 1,
      maxAttempts: 5,
    });
    expect(evictEndpoints).toHaveBeenCalledTimes(1);
    expect(evictOllama).toHaveBeenCalledTimes(1);
    /* Read once per iteration, immediately before evictOllama() — never once for two levers. */
    expect(isAnalysisInFlight).toHaveBeenCalledTimes(2);
  });

  it('an endpoint unload alone frees the card: Ollama, busy when the denial arrived, is never evicted', async () => {
    let calls = 0;
    const doPost = vi.fn(async () => (++calls === 1 ? noCapacityResponse(2_000, 'cuda:0') : okResponse()));
    let ollamaBusy = true;
    const evictOllama = vi.fn(async () => {});
    const evictEndpoints = vi.fn(async () => {
      ollamaBusy = false; // the analyzer goes idle during the unload
      return { attempted: 1, unloaded: 1 };
    });
    await withCapacityRetry(doPost, {
      engine: 'qwen',
      capacityProbe: { read: async () => fakeDevices('cuda:0', 500) },
      evictOllama,
      analyzerEvictWouldHelp: vi.fn(async () => true),
      isAnalysisInFlight: () => ollamaBusy,
      evictEndpoints,
      pollMs: 1,
      maxAttempts: 5,
    });
    expect(evictOllama).not.toHaveBeenCalled();
    expect(doPost).toHaveBeenCalledTimes(2);
  });

  it("a failed unload POST spends no Ollama chance: Ollama, idle at the second denial, is still evicted", async () => {
    let calls = 0;
    const doPost = vi.fn(async () => (++calls <= 3 ? noCapacityResponse(2_000, 'cuda:0') : okResponse()));
    let ollamaBusy = true;
    const evictOllama = vi.fn(async () => {});
    let unloadAttempts = 0;
    const evictEndpoints = vi.fn(async () => {
      unloadAttempts += 1;
      ollamaBusy = false; // the analyzer's call ends while the refused POST is out
      return { attempted: 1, unloaded: 0 }; // the server refused
    });
    await withCapacityRetry(doPost, {
      engine: 'qwen',
      capacityProbe: { read: async () => fakeDevices('cuda:0', 500) },
      evictOllama,
      analyzerEvictWouldHelp: vi.fn(async () => true),
      isAnalysisInFlight: () => ollamaBusy,
      evictEndpoints,
      evictIdleTts: vi.fn(async () => false),
      pollMs: 1,
      maxAttempts: 6,
    });
    /* Denial 1: Ollama busy → endpoints asked, refused. Denial 2: Ollama idle → evicted.
       Denial 3: Ollama's latch is spent → endpoints asked again (no endpoint latch). */
    expect(unloadAttempts).toBe(2);
    expect(evictOllama).toHaveBeenCalledTimes(1);
  });

  /* A1 — no latch: with the REAL evictEndpointsOnDevice behind the default closure, a realistic
     two-endpoint, multi-model, multi-poll admission. This is the sequence the deleted
     `endpointsUnloaded` latch got wrong, and no injected single-stub case can see it. */
  it('the default lever asks an endpoint that goes idle only at a later poll, after another endpoint already unloaded', async () => {
    const { _setUserSettingsCacheForTest, _resetUserSettingsCache } = await import('../workspace/user-settings.js');
    const { analyzerEndpointSchema } = await import('../workspace/analyzer-endpoints.js');
    const { noteEndpointModelUsed, _resetEndpointRuntimeForTest } = await import('../analyzer/transports/endpoint-runtime.js');
    const { markEndpointRunActive, _resetEndpointBusyForTest } = await import('../analyzer/analyzer-concurrency.js');
    _resetEndpointBusyForTest();
    _resetEndpointRuntimeForTest();
    /* A real unload server (Global Constraints: real sockets, not a stubbed fetch). */
    const { createServer } = await import('node:http');
    const sent: string[] = [];
    const server = createServer((req, res) => {
      sent.push(req.url ?? '');
      res.writeHead(200);
      res.end('OK');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
    const mk = (id: string, path: string) =>
      analyzerEndpointSchema.parse({ id, name: id.toUpperCase(), baseUrl: `${origin}/v1`, gpu: 'cuda:0', contextTokens: 8192, unloadUrl: `${origin}/${path}/{model}` });
    _setUserSettingsCacheForTest({ analyzerEndpoints: [mk('a', 'ua'), mk('b', 'ub')], analyzerEndpointKeys: {} });
    noteEndpointModelUsed('a', 'm1');
    noteEndpointModelUsed('b', 'm2');
    noteEndpointModelUsed('b', 'm3');
    let releaseB = markEndpointRunActive(['b']); // B is mid-run when the first denial arrives
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    let calls = 0;
    const doPost = vi.fn(async () => {
      calls += 1;
      if (calls === 4) releaseB(); // B's run ends between polls 4 and 5
      return calls <= 5 ? noCapacityResponse(2_000, 'cuda:0') : okResponse();
    });
    try {
      await withCapacityRetry(doPost, {
        engine: 'qwen',
        capacityProbe: { read: async () => fakeDevices('cuda:0', 500) },
        evictOllama: vi.fn(async () => {}),
        analyzerEvictWouldHelp: vi.fn(async () => false),
        isAnalysisInFlight: () => false,
        evictIdleTts: vi.fn(async () => false),
        describeBlockers: async () => [],
        isDesignResident: async () => false,
        pollMs: 1,
        maxAttempts: 10,
      });
      /* A once at poll 1; B's two models once each after its run ended — nothing latched B out,
         and m3 was not abandoned behind m2. Never a second POST for any (endpoint, model). */
      expect(sent).toEqual(['/ua/m1', '/ub/m2', '/ub/m3']);
    } finally {
      releaseB();
      releaseB = () => {};
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      info.mockRestore();
      _resetUserSettingsCache();
      _resetEndpointRuntimeForTest();
      _resetEndpointBusyForTest();
    }
  });

  it('the default give-up message names each sharing endpoint and its cause (A6)', async () => {
    const { _setUserSettingsCacheForTest, _resetUserSettingsCache } = await import('../workspace/user-settings.js');
    const { analyzerEndpointSchema } = await import('../workspace/analyzer-endpoints.js');
    const { noteEndpointModelUsed, _resetEndpointRuntimeForTest } = await import('../analyzer/transports/endpoint-runtime.js');
    const { markEndpointRunActive, _resetEndpointBusyForTest } = await import('../analyzer/analyzer-concurrency.js');
    _resetEndpointBusyForTest();
    _resetEndpointRuntimeForTest();
    /* A real server that drops every unload connection, so each POST throws. */
    const { createServer } = await import('node:http');
    let downHits = 0;
    const server = createServer((req) => {
      if (req.url?.startsWith('/ud/')) downHits += 1;
      req.socket.destroy();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
    const mk = (id: string, name: string, unloadUrl?: string) =>
      analyzerEndpointSchema.parse({ id, name, baseUrl: `${origin}/v1`, gpu: 'cuda:0', contextTokens: 8192, ...(unloadUrl ? { unloadUrl } : {}) });
    _setUserSettingsCacheForTest({
      analyzerEndpoints: [mk('busy', 'Busy lab', `${origin}/ub/{model}`), mk('down', 'Down lab', `${origin}/ud/{model}`), mk('nourl', 'No-URL lab')],
      analyzerEndpointKeys: {},
    });
    noteEndpointModelUsed('busy', 'm');
    noteEndpointModelUsed('down', 'm');
    const release = markEndpointRunActive(['busy']);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const err = await withCapacityRetry(vi.fn(async () => noCapacityResponse(2_000, 'cuda:0')), {
        engine: 'qwen',
        capacityProbe: { read: async () => fakeDevices('cuda:0', 500) },
        evictOllama: vi.fn(async () => {}),
        analyzerEvictWouldHelp: vi.fn(async () => false),
        isAnalysisInFlight: () => false,
        evictIdleTts: vi.fn(async () => false),
        describeBlockers: async () => [],
        isDesignResident: async () => false,
        pollMs: 1,
        maxAttempts: 3,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NoCapacityError);
      const message = (err as Error).message;
      expect(message).toMatch(/"Busy lab".*busy for the whole wait/);
      expect(message).toMatch(/"Down lab".*every unload request/);
      expect(message).toMatch(/"No-URL lab".*Unload URL/);
      expect(downHits).toBe(1); // "Down lab"'s one model, once, over three polls
    } finally {
      release();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      warn.mockRestore();
      info.mockRestore();
      _resetUserSettingsCache();
      _resetEndpointRuntimeForTest();
      _resetEndpointBusyForTest();
    }
  });

  it("a 2xx unload retries admission at once, and the next denial re-measures free memory before Ollama's lever", async () => {
    let calls = 0;
    const doPost = vi.fn(async () => (++calls <= 2 ? noCapacityResponse(2_000, 'cuda:0') : okResponse()));
    let probes = 0;
    const read = vi.fn(async () => fakeDevices('cuda:0', ++probes === 1 ? 500 : 3_000));
    const analyzerEvictWouldHelp = vi.fn(async () => false);
    const started = Date.now();
    await withCapacityRetry(doPost, {
      engine: 'qwen',
      capacityProbe: { read },
      evictOllama: vi.fn(async () => {}),
      analyzerEvictWouldHelp,
      isAnalysisInFlight: () => false,
      evictEndpoints: vi.fn(async () => ({ attempted: 1, unloaded: 1 })),
      evictIdleTts: vi.fn(async () => false),
      pollMs: 5_000,
      maxAttempts: 5,
    });
    /* Immediate retry (no 5 s poll wait), and Ollama's VRAM check saw the post-unload figure. */
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(analyzerEvictWouldHelp.mock.calls).toEqual([
      [2_000, 500],
      [2_000, 3_000],
    ]);
  });

  it('Ollama idle and helpful → evicted first, exactly as before, and the endpoints are never asked', async () => {
    let calls = 0;
    const doPost = vi.fn(async () => (++calls === 1 ? noCapacityResponse(2_000, 'cuda:0') : okResponse()));
    const read = vi.fn(async () => fakeDevices('cuda:0', 500));
    const evictIdleTts = vi.fn(async () => false);
    const evictEndpoints = vi.fn(async () => ({ attempted: 0, unloaded: 0 }));
    await withCapacityRetry(doPost, {
      engine: 'qwen',
      capacityProbe: { read },
      evictOllama: vi.fn(async () => {}),
      analyzerEvictWouldHelp: vi.fn(async () => true),
      isAnalysisInFlight: () => false,
      evictEndpoints,
      evictIdleTts,
      pollMs: 1,
      maxAttempts: 5,
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(evictEndpoints).not.toHaveBeenCalled();
    expect(evictIdleTts).not.toHaveBeenCalled();
  });

  it('the give-up message names the Unload URL setting for a sharing endpoint without one', async () => {
    const doPost = vi.fn(async () => noCapacityResponse(2_000, 'cuda:0'));
    const err = await withCapacityRetry(doPost, {
      engine: 'qwen',
      capacityProbe: { read: async () => fakeDevices('cuda:0', 500) },
      evictOllama: vi.fn(async () => {}),
      analyzerEvictWouldHelp: vi.fn(async () => false),
      isAnalysisInFlight: () => false,
      evictEndpoints: vi.fn(async () => ({ attempted: 0, unloaded: 0 })),
      endpointUnloadNotes: () => ['Analyzer endpoint "Lab" shares this card but has no Unload URL — set "Unload URL".'],
      describeBlockers: async () => [],
      isDesignResident: async () => false,
      pollMs: 1,
      maxAttempts: 2,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoCapacityError);
    expect((err as Error).message).toContain('Unload URL');
  });
});

describe('withCapacityRetry — #4066 give-up message and the auto-free lever', () => {
  afterEach(() => {
    setProbeSidecarHealthProvider(null);
  });

  async function giveUpMessage(opts: {
    health: Record<string, unknown>;
    kokoroPreload: boolean;
    generationActive: boolean;
    engine?: string;
    isRenderSynth?: boolean;
    repairOnly?: boolean;
    repairCount?: number;
  }): Promise<string> {
    setProbeSidecarHealthProvider(async () => opts.health);
    const err = await withCapacityRetry(async () => noCapacityResponse(6_144, 'cuda:0'), {
      engine: opts.engine ?? 'qwen',
      capacityProbe: { read: async () => fakeDevices('cuda:0', 100) },
      analyzerEvictWouldHelp: async () => false,
      evictEndpoints: async () => ({ attempted: 0, unloaded: 0 }),
      endpointUnloadNotes: () => [],
      evictIdleTts: async () => false,
      isKokoroPreloadOn: () => opts.kokoroPreload,
      isGenerationKnownActive: () => opts.generationActive,
      ...(opts.isRenderSynth ? { isRenderSynth: true } : {}),
      ...(opts.repairOnly ? { isRepairOnlyKnownActive: () => true, inFlightRepairCount: () => opts.repairCount ?? 1 } : {}),
      pollMs: 0,
      maxAttempts: 2,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoCapacityError);
    return (err as Error).message;
  }

  it('never says "Turn off Preload Kokoro" when Preload Kokoro is off — names the Stop control', async () => {
    const msg = await giveUpMessage({
      health: { kokoroLoaded: true, devices: { kokoro: 'cuda' } },
      kokoroPreload: false,
      generationActive: false,
    });
    expect(msg).not.toMatch(/Preload Kokoro/);
    expect(msg).toMatch(/Kokoro is loaded — Press "Stop Kokoro"/);
  });

  it('#5000: names a loaded Coqui XTTS in the give-up message', async () => {
    const msg = await giveUpMessage({
      health: { modelLoaded: true },
      kokoroPreload: false,
      generationActive: false,
    });
    expect(msg).toContain('Coqui XTTS is loaded');
  });

  it('#5000: a Coqui on the CPU holds no VRAM — not named, the generic free-VRAM line stays', async () => {
    const msg = await giveUpMessage({
      health: { modelLoaded: true, devices: { coqui: 'cpu' } },
      kokoroPreload: false,
      generationActive: false,
    });
    expect(msg).not.toContain('Coqui');
    expect(msg).toContain('free VRAM or attach a second GPU');
  });

  it('#5000: a refused Coqui op is never told to stop Coqui and is told to wait if it is busy', async () => {
    const msg = await giveUpMessage({
      health: { modelLoaded: true, devices: { coqui: 'cuda' } },
      kokoroPreload: false,
      generationActive: false,
      engine: 'coqui',
    });
    expect(msg).toContain('Coqui XTTS is loaded');
    expect(msg).not.toContain('Stop Coqui XTTS');
    expect(msg).toContain('wait for it to finish');
  });

  it('#5000: a refused Coqui op with Coqui idle still says to free memory used by other programs or attach a second GPU', async () => {
    const msg = await giveUpMessage({
      health: { modelLoaded: true, devices: { coqui: 'cuda' } },
      kokoroPreload: false,
      generationActive: false,
      engine: 'coqui',
    });
    expect(msg).toContain('Coqui XTTS is loaded');
    expect(msg).not.toContain('Stop Coqui XTTS');
    expect(msg).toContain('free graphics memory used by other programs');
    expect(msg).toContain('attach a second GPU');
  });

  it('#5000: a Coqui splice/QA repair refused for memory is not told to wait for itself', async () => {
    const msg = await giveUpMessage({
      health: { modelLoaded: true, devices: { coqui: 'cuda' } },
      kokoroPreload: false,
      generationActive: true,
      engine: 'coqui',
      isRenderSynth: true,
      repairOnly: true,
    });
    expect(msg).toContain('Coqui XTTS is loaded');
    expect(msg).not.toContain('repair is in progress');
    expect(msg).not.toContain('Stop Coqui XTTS');
    expect(msg).toContain('free graphics memory used by other programs');
  });

  it('#5180: a refused Kokoro op is never told to stop Kokoro, only to free memory or attach a second GPU', async () => {
    const msg = await giveUpMessage({
      health: { kokoroLoaded: true, devices: { kokoro: 'cuda' } },
      kokoroPreload: false,
      generationActive: false,
      engine: 'kokoro',
    });
    expect(msg).toContain('Kokoro is loaded');
    expect(msg).not.toContain('Stop Kokoro');
    expect(msg).toContain('free graphics memory used by other programs');
    expect(msg).toContain('attach a second GPU');
  });

  it('#5180: a refused Kokoro op with Preload Kokoro on is not told to turn it off', async () => {
    const msg = await giveUpMessage({
      health: { kokoroLoaded: true, devices: { kokoro: 'cuda' } },
      kokoroPreload: true,
      generationActive: false,
      engine: 'kokoro',
    });
    expect(msg).toContain('Kokoro is loaded');
    expect(msg).not.toContain('Preload Kokoro');
  });

  it('#5162: a splice/QA repair refused for memory with Kokoro on the GPU names Stop Kokoro, not a wait for itself', async () => {
    const msg = await giveUpMessage({
      health: { kokoroLoaded: true, devices: { kokoro: 'cuda' } },
      kokoroPreload: false,
      generationActive: true,
      isRenderSynth: true,
      repairOnly: true,
    });
    expect(msg).toMatch(/Kokoro is loaded — Press "Stop Kokoro"/);
    expect(msg).not.toContain('repair is in progress');
  });

  it('#5162: with two repairs registered, the refused repair is told to wait, not to Stop the Kokoro the other uses', async () => {
    const msg = await giveUpMessage({
      health: { kokoroLoaded: true, devices: { kokoro: 'cuda' } },
      kokoroPreload: false,
      generationActive: true,
      isRenderSynth: true,
      repairOnly: true,
      repairCount: 2,
    });
    expect(msg).toContain('A chapter repair is in progress');
    expect(msg).not.toContain('Stop Kokoro');
  });

  it('keeps the Preload Kokoro remedy when the setting really is on', async () => {
    const msg = await giveUpMessage({
      health: { kokoroLoaded: true, devices: { kokoro: 'cuda' } },
      kokoroPreload: true,
      generationActive: false,
    });
    expect(msg).toMatch(/Turn off "Preload Kokoro at startup"/);
  });

  it('a render in flight is named as what holds the standard Qwen model', async () => {
    const msg = await giveUpMessage({
      health: { qwenLoaded: true, kokoroLoaded: false },
      kokoroPreload: false,
      generationActive: true,
    });
    expect(msg).toMatch(/The standard Qwen voice model is loaded — It is in use by the chapter render in progress/);
  });

  it('#4075: a repair-only blocker is worded as a repair with no pause advice', async () => {
    setProbeSidecarHealthProvider(async () => ({ qwenLoaded: true, kokoroLoaded: false }));
    const err = await withCapacityRetry(async () => noCapacityResponse(6_144, 'cuda:0'), {
      engine: 'qwen',
      capacityProbe: { read: async () => fakeDevices('cuda:0', 100) },
      analyzerEvictWouldHelp: async () => false,
      evictEndpoints: async () => ({ attempted: 0, unloaded: 0 }),
      endpointUnloadNotes: () => [],
      evictIdleTts: async () => 'declined',
      isGenerationKnownActive: () => true,
      isRepairOnlyKnownActive: () => true,
      pollMs: 0,
      maxAttempts: 2,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoCapacityError);
    expect((err as Error).message).toMatch(/in use by the chapter repair in progress — wait for it to finish/);
    expect((err as Error).message).not.toMatch(/pause/);
  });

  it('does not blame the render for holding the model when the blocked op IS the render synth', async () => {
    setProbeSidecarHealthProvider(async () => ({ qwenLoaded: true, kokoroLoaded: false }));
    const err = await withCapacityRetry(async () => noCapacityResponse(6_144, 'cuda:0'), {
      engine: 'qwen',
      capacityProbe: { read: async () => fakeDevices('cuda:0', 100) },
      analyzerEvictWouldHelp: async () => false,
      evictEndpoints: async () => ({ attempted: 0, unloaded: 0 }),
      endpointUnloadNotes: () => [],
      evictIdleTts: async () => false,
      isGenerationKnownActive: () => true,
      isRenderSynth: true,
      pollMs: 0,
      maxAttempts: 2,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoCapacityError);
    expect((err as Error).message).not.toMatch(/in use by the chapter render/);
  });

  it('a request that fits never pulls the auto-free lever', async () => {
    const evictIdleTts = vi.fn(async () => true);
    const res = await withCapacityRetry(async () => okResponse(), {
      engine: 'qwen',
      evictIdleTts,
    });
    expect(res.ok).toBe(true);
    expect(evictIdleTts).not.toHaveBeenCalled();
  });
});

describe('parseNoCapacity', () => {
  it('returns the parsed shape for a 503 noCapacity body', async () => {
    const parsed = await parseNoCapacity(noCapacityResponse(1_234, 'cuda:1'));
    expect(parsed).toEqual({ neededMb: 1_234, deviceKey: 'cuda:1' });
  });

  it('returns null for a non-503 status', async () => {
    expect(await parseNoCapacity(okResponse())).toBeNull();
  });

  it('returns null for a 503 that is not a noCapacity shape', async () => {
    const r = new Response(JSON.stringify({ detail: 'nope' }), { status: 503 });
    expect(await parseNoCapacity(r)).toBeNull();
  });
});

describe('pinned engine refused while another card has room (#4997)', () => {
  const refusal = (extra: Record<string, unknown>) =>
    new Response(JSON.stringify({ noCapacity: true, neededMb: 6_000, deviceKey: 'cuda:0', ...extra }), {
      status: 503,
      headers: { 'content-type': 'application/json' },
    });
  const giveUp = (extra: Record<string, unknown>) =>
    withCapacityRetry(vi.fn(async () => refusal(extra)), {
      engine: 'qwen',
      capacityProbe: { read: async () => fakeDevices('cuda:0', 100) },
      analyzerEvictWouldHelp: async () => false,
      evictIdleTts: async () => false,
      evictEndpoints: async () => ({ attempted: 0, unloaded: 0 }),
      describeBlockers: async () => [],
      endpointUnloadNotes: () => [],
      pollMs: 0,
      maxAttempts: 2,
    }).then(
      () => null,
      (e: Error) => e,
    );

  it('parseNoCapacity keeps pinBlocked and roomDeviceKey, on both return shapes', async () => {
    const fields = { pinBlocked: true, roomDeviceKey: 'cuda:1' };
    expect(await parseNoCapacity(refusal(fields))).toEqual({ neededMb: 6_000, deviceKey: 'cuda:0', ...fields });
    expect(await parseNoCapacity(refusal({ ...fields, foreignOnly: true }))).toEqual({
      neededMb: 6_000,
      deviceKey: 'cuda:0',
      foreignOnly: true,
      ...fields,
    });
  });

  it.each([
    {},
    { pinBlocked: false, roomDeviceKey: null },
    { pinBlocked: 'yes', roomDeviceKey: '' },
    { pinBlocked: 1, roomDeviceKey: 2 },
  ])('parseNoCapacity omits absent or malformed pin fields: %j', async (extra) => {
    expect(await parseNoCapacity(refusal(extra))).toStrictEqual({ neededMb: 6_000, deviceKey: 'cuda:0' });
  });

  it('names both cards and the device setting, and does not advise attaching a second GPU', async () => {
    const err = await giveUp({ pinBlocked: true, roomDeviceKey: 'cuda:1' });
    expect(err).toBeInstanceOf(NoCapacityError);
    expect(err?.message).toBe(
      'Not enough GPU memory for qwen (6000MB). This engine is set to use cuda:0 only; cuda:1 has room. Change or clear its device setting to use it.',
    );
    expect(err?.message).not.toContain('attach a second GPU');
  });

  it('marks the thrown error as pin-blocked, and only that one', async () => {
    const pinned = await giveUp({ pinBlocked: true, roomDeviceKey: 'cuda:1' });
    expect((pinned as NoCapacityError).pinBlocked).toBe(true);
    const unpinned = await giveUp({ pinBlocked: false, roomDeviceKey: null });
    expect((unpinned as NoCapacityError).pinBlocked).toBe(false);
  });

  it('without pinBlocked the message is unchanged', async () => {
    const err = await giveUp({ pinBlocked: false, roomDeviceKey: null });
    expect(err?.message).toBe('Not enough GPU memory for qwen (6000MB) — free VRAM or attach a second GPU.');
  });
});

describe('withCapacityRetry — Kokoro exception on a card other than Kokoro (#4079)', () => {
  it('a refusal on any card asks the hook once and never loops, even when it unloads nothing', async () => {
    const freeKokoroForRender = vi.fn(async () => false);
    const doPost = vi.fn(async () => noCapacityResponse(2444, 'cuda:1'));
    await expect(
      withCapacityRetry(doPost, {
        engine: 'qwen',
        evictIdleTts: async () => false,
        freeKokoroForRender,
        analyzerEvictWouldHelp: async () => false,
        evictEndpoints: async () => ({ attempted: 0, unloaded: 0 }),
        describeBlockers: async () => [],
        pollMs: 0,
        maxAttempts: 4,
      }),
    ).rejects.toBeInstanceOf(NoCapacityError);
    expect(freeKokoroForRender).toHaveBeenCalledTimes(1);
    expect(freeKokoroForRender).toHaveBeenCalledWith('cuda:1');
    expect(doPost).toHaveBeenCalledTimes(4);
  });
});

/* #6417 pass 3 — refuse first, allow on retry: the sidecar admits a Qwen op
   beside the other resident Qwen tier only on a post carrying
   `X-Capacity-Retry: 1`, which Node sends once its levers have nothing more to
   free. */
describe('withCapacityRetry: the retry marker (#6417)', () => {
  const markerOf = (call: unknown[]) => (call[1] as Record<string, string> | undefined)?.['X-Capacity-Retry'];

  it('a first noCapacity runs the free-up, and the retry after it carries the marker', async () => {
    const answers = [noCapacityResponse(2_000, 'cuda:0'), noCapacityResponse(2_000, 'cuda:0'), okResponse()];
    const doPost = vi.fn(async (_s?: AbortSignal, _h?: Record<string, string>) => answers.shift()!);
    const evictOllama = vi.fn(async () => {});

    const result = await withCapacityRetry(doPost, {
      engine: 'qwen',
      capacityProbe: { read: async () => fakeDevices('cuda:0', 500) },
      evictOllama,
      analyzerEvictWouldHelp: async () => true,
      isAnalysisInFlight: () => false,
      evictEndpoints: async () => ({ attempted: 0, unloaded: 0 }),
      pollMs: 1,
      maxAttempts: 5,
    });

    expect(result.ok).toBe(true);
    expect(evictOllama).toHaveBeenCalledTimes(1);
    // The first post, and the one straight after freeing the analyzer (more
    // levers may still run), carry no marker; the post after the wait does.
    expect(doPost.mock.calls.map(markerOf)).toEqual([undefined, undefined, '1']);
  });

  it('with nothing to free, the first retry carries the marker, and every later one', async () => {
    const doPost = vi.fn(async (_s?: AbortSignal, _h?: Record<string, string>) => noCapacityResponse(4_000, 'cuda:0'));

    await withCapacityRetry(doPost, {
      engine: 'qwen',
      capacityProbe: { read: async () => fakeDevices('cuda:0', 100) },
      evictOllama: vi.fn(async () => {}),
      analyzerEvictWouldHelp: async () => false,
      isAnalysisInFlight: () => false,
      evictEndpoints: async () => ({ attempted: 0, unloaded: 0 }),
      pollMs: 0,
      maxAttempts: 3,
    }).catch(() => null);

    expect(doPost.mock.calls.map(markerOf)).toEqual([undefined, '1', '1']);
    // The outside-usage opt-in still rides along.
    expect(doPost.mock.calls[1][1]).toMatchObject({ 'X-Capacity-Foreign': 'refuse', 'X-Capacity-Retry': '1' });
  });
});
