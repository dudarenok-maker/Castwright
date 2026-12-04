import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  preflightQwenLoad,
  qwenPreflightModel,
  PREFLIGHT_CEILING_MS,
} from './qwen-render-preflight.js';
import { NoCapacityError } from './tts-errors.js';
import { withCapacityRetry, __resetForeignCooldownForTest } from '../gpu/capacity-retry.js';

/* The server test setup stubs the pre-flight for every suite (test-setup.ts); this one tests it. */
vi.unmock('./qwen-render-preflight.js');

const URL_BASE = 'http://sidecar.test';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/* A fake sidecar: /health answers `health`, /load answers `load`. */
function fakeFetch(opts: {
  health?: () => Promise<Response>;
  load?: (init: RequestInit) => Promise<Response>;
}) {
  const calls: { path: string; init: RequestInit }[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const path = String(input).replace(URL_BASE, '');
    calls.push({ path, init });
    if (path === '/health') return opts.health ? opts.health() : json({ qwen_loaded: false });
    if (path === '/load')
      return opts.load ? opts.load(init) : json({ status: 'probe', wouldRefuse: false });
    throw new Error(`unexpected ${path}`);
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

/* A sidecar that advertises the probe, with nothing loaded. */
const unloaded = (extra: Record<string, unknown> = {}) =>
  json({
    capacity_foreign_probe: true,
    qwen_loaded: false,
    qwen_base17_loaded: false,
    qwen_loading: false,
    ...extra,
  });

function run(
  model: '0.6b' | '1.7b',
  f: ReturnType<typeof fakeFetch>,
  extra: Record<string, unknown> = {},
  signal?: AbortSignal,
) {
  const warn = vi.fn();
  const p = preflightQwenLoad(model, signal, {
    fetchFn: f.fn,
    sidecarUrl: URL_BASE,
    warn,
    ...extra,
  });
  return { p, warn };
}

const paths = (f: ReturnType<typeof fakeFetch>) => f.calls.map((c) => c.path);
const never = (init: RequestInit) =>
  new Promise<Response>((_res, rej) => {
    init.signal?.addEventListener('abort', () => rej(init.signal!.reason));
  });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  __resetForeignCooldownForTest();
});

describe('preflightQwenLoad (check-only)', () => {
  it('model not loaded -> one probe /load for qwen+model; the probe header reaches fetch, never `refuse`', async () => {
    const f = fakeFetch({ health: async () => unloaded() });
    const { p, warn } = run('1.7b', f);
    await p;
    const loads = f.calls.filter((c) => c.path === '/load');
    expect(loads).toHaveLength(1);
    expect(JSON.parse(String(loads[0].init.body))).toEqual({ engine: 'qwen', model: '1.7b' });
    expect((loads[0].init.headers as Record<string, string>)['X-Capacity-Foreign']).toBe('probe');
    expect(warn).not.toHaveBeenCalled();
  });

  it('0.6b not loaded -> probe for 0.6b', async () => {
    const f = fakeFetch({ health: async () => unloaded() });
    await run('0.6b', f).p;
    const loads = f.calls.filter((c) => c.path === '/load');
    expect(JSON.parse(String(loads[0].init.body))).toEqual({ engine: 'qwen', model: '0.6b' });
  });

  it('a sidecar that does not advertise capacity_foreign_probe is never sent /load (an old one would REALLY load)', async () => {
    for (const body of [
      { qwen_loaded: false, qwen_loading: false },
      { capacity_foreign_probe: false, qwen_loaded: false },
      { capacity_foreign_probe: 'yes', qwen_loaded: false },
    ]) {
      const f = fakeFetch({ health: async () => json(body) });
      const { p, warn } = run('1.7b', f);
      await p;
      expect(paths(f)).toEqual(['/health']);
      expect(warn).not.toHaveBeenCalled();
    }
  });

  it('0.6b loaded -> no request beyond /health', async () => {
    const f = fakeFetch({ health: async () => unloaded({ qwen_loaded: true }) });
    await run('0.6b', f).p;
    expect(paths(f)).toEqual(['/health']);
  });

  it('1.7b loaded -> no request beyond /health', async () => {
    const f = fakeFetch({ health: async () => unloaded({ qwen_base17_loaded: true }) });
    await run('1.7b', f).p;
    expect(paths(f)).toEqual(['/health']);
  });

  it('the OTHER tier being loaded does not count as loaded', async () => {
    const f = fakeFetch({ health: async () => unloaded({ qwen_loaded: true }) });
    await run('1.7b', f).p;
    expect(paths(f)).toEqual(['/health', '/load']);
    const g = fakeFetch({ health: async () => unloaded({ qwen_base17_loaded: true }) });
    await run('0.6b', g).p;
    expect(paths(g)).toEqual(['/health', '/load']);
  });

  it('model currently loading -> no probe', async () => {
    const f = fakeFetch({ health: async () => unloaded({ qwen_loading: true }) });
    await run('0.6b', f).p;
    expect(paths(f)).toEqual(['/health']);
  });

  it.each([
    ['recycle_pending', { recycle_pending: true }],
    ['poisoned', { poisoned: true }],
    ['qwen_package_installed === false', { qwen_package_installed: false }],
  ])('skip guard: %s -> no probe', async (_name, extra) => {
    const f = fakeFetch({ health: async () => unloaded(extra) });
    const { p, warn } = run('1.7b', f);
    await p;
    expect(paths(f)).toEqual(['/health']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('NoCapacityError from the probe -> resolves, one warn naming only the error class', async () => {
    const f = fakeFetch({ health: async () => unloaded() });
    const withCapacity = vi.fn(async () => {
      throw new NoCapacityError('qwen', 4000, 'cuda:0', [], ['C:\\secret\\path']);
    });
    const { p, warn } = run('1.7b', f, { withCapacity });
    await expect(p).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('NoCapacityError');
    expect(String(warn.mock.calls[0][0])).not.toContain('secret');
  });

  it('the capacity phase giving up (null) -> resolves quietly, nothing else is sent', async () => {
    const f = fakeFetch({ health: async () => unloaded() });
    const withCapacity = vi.fn(async () => null);
    const { p, warn } = run('1.7b', f, { withCapacity });
    await expect(p).resolves.toBeUndefined();
    expect(paths(f)).toEqual(['/health']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('asks withCapacityRetry for the CHECK-ONLY mode', async () => {
    const f = fakeFetch({ health: async () => unloaded() });
    const withCapacity = vi.fn(async (_doPost: unknown, _opts: unknown) =>
      json({ status: 'probe', wouldRefuse: false }),
    );
    await run('0.6b', f, { withCapacity }).p;
    expect(withCapacity.mock.calls[0][1]).toMatchObject({ engine: 'qwen', probeOnly: true });
  });

  it('/load answers 500 -> resolves, one warn with the status', async () => {
    const f = fakeFetch({
      health: async () => unloaded(),
      load: async () => json({ error: 'C:\\x\\y boom' }, 500),
    });
    const { p, warn } = run('0.6b', f);
    await expect(p).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('500');
    expect(String(warn.mock.calls[0][0])).not.toContain('boom');
  });

  it('health read fails -> resolves, no /load, one warn', async () => {
    const f = fakeFetch({
      health: async () => {
        throw new TypeError('fetch failed C:\\leak');
      },
    });
    const { p, warn } = run('0.6b', f);
    await expect(p).resolves.toBeUndefined();
    expect(paths(f)).toEqual(['/health']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).not.toContain('leak');
  });

  it('malformed health (non-ok / non-JSON) -> resolves, no /load, one warn', async () => {
    for (const health of [
      async () => json({}, 503),
      async () => new Response('not json', { status: 200 }),
    ]) {
      const f = fakeFetch({ health });
      const { p, warn } = run('0.6b', f);
      await expect(p).resolves.toBeUndefined();
      expect(paths(f)).toEqual(['/health']);
      expect(warn).toHaveBeenCalledTimes(1);
    }
  });

  it('a throwing url resolver (setup inside the guarded region) -> resolves with one warn, never rejects', async () => {
    vi.resetModules();
    vi.doMock('../workspace/user-settings.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../workspace/user-settings.js')>()),
      getResolvedSidecarUrl: () => {
        throw new Error('settings exploded C:\\secret');
      },
    }));
    const mod = await import('./qwen-render-preflight.js');
    const warn = vi.fn();
    await expect(mod.preflightQwenLoad('0.6b', undefined, { warn })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).not.toContain('secret');
    vi.doUnmock('../workspace/user-settings.js');
    vi.resetModules();
  });

  it('consumes or cancels the body of every response it does not read', async () => {
    const cancel = vi.fn(async () => {});
    const withBody = (status: number) =>
      ({
        ok: status < 400,
        status,
        body: { cancel },
        json: async () => ({}),
      }) as unknown as Response;
    const f1 = fakeFetch({ health: async () => withBody(503) });
    await run('0.6b', f1).p;
    expect(cancel).toHaveBeenCalledTimes(1);
    const f2 = fakeFetch({ health: async () => unloaded() });
    const withCapacity = vi.fn(async () => withBody(200));
    await run('1.7b', f2, { withCapacity }).p;
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  describe('abort', () => {
    it('user abort during the pre-flight -> rejects with AbortError', async () => {
      const ctrl = new AbortController();
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const slow = fakeFetch({
        health: async () => {
          await gate;
          return unloaded();
        },
      });
      const { p, warn } = run('1.7b', slow, {}, ctrl.signal);
      ctrl.abort();
      await expect(p).rejects.toMatchObject({ name: 'AbortError' });
      release(); // the shared flight is not cancelled by one caller's abort; it finishes on its own
      await new Promise((r) => setTimeout(r, 5));
      expect(warn).not.toHaveBeenCalled();
    });

    it('already-aborted signal -> rejects with AbortError without touching the sidecar', async () => {
      const ctrl = new AbortController();
      ctrl.abort();
      const f = fakeFetch({});
      const { p } = run('1.7b', f, {}, ctrl.signal);
      await expect(p).rejects.toMatchObject({ name: 'AbortError' });
      expect(f.calls).toHaveLength(0);
    });

    it('the STARTER aborts -> it rejects with its abort, the joiners still get the pre-flight result', async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const f = fakeFetch({
        health: async () => {
          await gate;
          return unloaded();
        },
      });
      const starter = new AbortController();
      const a = run('1.7b', f, {}, starter.signal);
      const b = run('1.7b', f);
      const c = run('1.7b', f, {}, new AbortController().signal);
      const aRejects = expect(a.p).rejects.toMatchObject({ name: 'AbortError' });
      starter.abort();
      await aRejects;
      release();
      await expect(b.p).resolves.toBeUndefined();
      await expect(c.p).resolves.toBeUndefined();
      // the shared flight was not cancelled: one health read and the probe completed for the joiners
      expect(f.calls.filter((x) => x.path === '/health')).toHaveLength(1);
      expect(f.calls.filter((x) => x.path === '/load')).toHaveLength(1);
      expect(b.warn).not.toHaveBeenCalled();
    });

    it('a JOINER aborts -> only that joiner rejects; the starter and the others complete', async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const f = fakeFetch({
        health: async () => {
          await gate;
          return unloaded();
        },
      });
      const joiner = new AbortController();
      const a = run('1.7b', f);
      const b = run('1.7b', f, {}, joiner.signal);
      const c = run('1.7b', f);
      const bRejects = expect(b.p).rejects.toMatchObject({ name: 'AbortError' });
      joiner.abort();
      await bRejects;
      release();
      await expect(a.p).resolves.toBeUndefined();
      await expect(c.p).resolves.toBeUndefined();
      expect(f.calls.filter((x) => x.path === '/load')).toHaveLength(1);
    });
  });

  describe('the flight is stopped when its LAST waiter has aborted (#4995 review M3)', () => {
    const gated = () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      return { gate, release };
    };

    it('every waiter aborted -> the flight is aborted: nothing more is sent after the health read, and it logs nothing', async () => {
      const { gate, release } = gated();
      const f = fakeFetch({
        health: async () => {
          await gate;
          return unloaded();
        },
      });
      const a = new AbortController();
      const b = new AbortController();
      const first = run('1.7b', f, {}, a.signal);
      const second = run('1.7b', f, {}, b.signal);
      const rejects = Promise.all([
        expect(first.p).rejects.toMatchObject({ name: 'AbortError' }),
        expect(second.p).rejects.toMatchObject({ name: 'AbortError' }),
      ]);
      a.abort();
      b.abort();
      await rejects;
      release();
      await new Promise((r) => setTimeout(r, 5));
      expect(paths(f)).toEqual(['/health']); // no /load, no lever POST after the pause
      expect(first.warn).not.toHaveBeenCalled();
    });

    it("the flight's signal reaches withCapacityRetry and is aborted only when the LAST waiter leaves", async () => {
      const f = fakeFetch({ health: async () => unloaded() });
      let flightSignal: AbortSignal | undefined;
      let finish!: () => void;
      const withCapacity = vi.fn(async (_doPost: unknown, o: { signal?: AbortSignal }) => {
        flightSignal = o.signal;
        await new Promise<void>((r) => (finish = r));
        return null;
      });
      const a = new AbortController();
      const b = new AbortController();
      const first = run('1.7b', f, { withCapacity }, a.signal);
      const second = run('1.7b', f, { withCapacity }, b.signal);
      await new Promise((r) => setTimeout(r, 5));
      const firstRejects = expect(first.p).rejects.toMatchObject({ name: 'AbortError' });
      a.abort();
      await firstRejects;
      expect(flightSignal?.aborted).toBe(false); // one waiter left, the other still wants it
      const secondRejects = expect(second.p).rejects.toMatchObject({ name: 'AbortError' });
      b.abort();
      await secondRejects;
      expect(flightSignal?.aborted).toBe(true);
      finish();
      expect(withCapacity).toHaveBeenCalledTimes(1);
    });

    it('one of two waiters aborts -> the flight completes for the other (one probe, no warn)', async () => {
      const { gate, release } = gated();
      const f = fakeFetch({
        health: async () => {
          await gate;
          return unloaded();
        },
      });
      const a = new AbortController();
      const first = run('1.7b', f, {}, a.signal);
      const second = run('1.7b', f);
      const rejects = expect(first.p).rejects.toMatchObject({ name: 'AbortError' });
      a.abort();
      await rejects;
      release();
      await expect(second.p).resolves.toBeUndefined();
      expect(paths(f)).toEqual(['/health', '/load']);
      expect(second.warn).not.toHaveBeenCalled();
    });

    it('a chapter that starts after the flight was stopped gets a fresh flight', async () => {
      const { gate, release } = gated();
      const f = fakeFetch({
        health: async () => {
          await gate;
          return unloaded();
        },
      });
      const a = new AbortController();
      const first = run('1.7b', f, {}, a.signal);
      const rejects = expect(first.p).rejects.toMatchObject({ name: 'AbortError' });
      a.abort();
      await rejects;
      const later = run('1.7b', f);
      release();
      await expect(later.p).resolves.toBeUndefined();
      expect(f.calls.filter((c) => c.path === '/health')).toHaveLength(2);
      expect(f.calls.filter((c) => c.path === '/load')).toHaveLength(1);
    });
  });

  it('N concurrent chapter starts -> one health read and one probe', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const f = fakeFetch({
      health: async () => unloaded(),
      load: async () => {
        await gate;
        return json({ status: 'probe', wouldRefuse: false });
      },
    });
    const ps = [1, 2, 3, 4].map(() => run('1.7b', f).p);
    await new Promise((r) => setTimeout(r, 5));
    release();
    await Promise.all(ps);
    expect(f.calls.filter((c) => c.path === '/load')).toHaveLength(1);
    expect(f.calls.filter((c) => c.path === '/health')).toHaveLength(1);
  });

  it('the single-flight key includes the model: two tiers -> two flights', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const f = fakeFetch({
      health: async () => {
        await gate;
        return unloaded();
      },
    });
    const ps = [run('0.6b', f).p, run('1.7b', f).p];
    await new Promise((r) => setTimeout(r, 5));
    release();
    await Promise.all(ps);
    expect(f.calls.filter((c) => c.path === '/health')).toHaveLength(2);
    expect(f.calls.filter((c) => c.path === '/load')).toHaveLength(2);
  });

  it('a second wave after the first finished does a fresh health read', async () => {
    const f = fakeFetch({ health: async () => unloaded({ qwen_base17_loaded: true }) });
    await run('1.7b', f).p;
    await run('1.7b', f).p;
    expect(f.calls.filter((c) => c.path === '/health')).toHaveLength(2);
  });

  describe('ceiling', () => {
    it('is the literal bound: a probe that never answers is abandoned at PREFLIGHT_CEILING_MS', async () => {
      vi.useFakeTimers();
      const f = fakeFetch({ health: async () => unloaded(), load: never });
      const { p, warn } = run('1.7b', f);
      let settled = false;
      void p.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(PREFLIGHT_CEILING_MS - 1_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(2_000);
      await p;
      expect(settled).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('timed out');
    });

    it('holds even when the underlying work ignores every signal (Promise.race, not just signal observation)', async () => {
      vi.useFakeTimers();
      const f = fakeFetch({ health: async () => unloaded() });
      const withCapacity = vi.fn(() => new Promise<Response | null>(() => {})); // never settles, never looks at a signal
      const { p, warn } = run('1.7b', f, { withCapacity, ceilingMs: 1_000 });
      await vi.advanceTimersByTimeAsync(1_001);
      await expect(p).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it("is not the 90 s load budget: it is the pre-flight's own 35 s", () => {
      expect(PREFLIGHT_CEILING_MS).toBe(35_000);
    });

    it('the timer is cleared once the flight is done (no timer left to fire later)', async () => {
      vi.useFakeTimers();
      const f = fakeFetch({ health: async () => unloaded({ qwen_loaded: true }) });
      await run('0.6b', f).p;
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

describe('through the real withCapacityRetry', () => {
  it('an outside-usage refusal that no lever can clear logs once, resolves, and never sends a headerless (real) load', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const posts: Array<Record<string, string> | undefined> = [];
    const f = fakeFetch({
      health: async () => unloaded(),
      load: async (init) => {
        posts.push(init.headers as Record<string, string>);
        return new Response(
          JSON.stringify({
            noCapacity: true,
            neededMb: 2000,
            deviceKey: 'cuda:0',
            foreignOnly: true,
            foreignMb: 3000,
          }),
          { status: 503 },
        );
      },
    });
    const withCapacity = ((doPost, opts) =>
      withCapacityRetry(doPost, {
        ...opts,
        capacityProbe: {
          read: async () => [
            {
              kind: 'cuda',
              index: 0,
              label: 'cuda:0',
              totalMb: 8000,
              freeMb: 6000,
              driverFreeMb: 500,
            },
          ],
        },
        isAnalysisJobBusy: () => false,
        isAnalysisInFlight: () => false,
        readOllamaResidency: async () => ({ totalVramMb: 0, models: [], reachable: true }),
        expectedAnalyzerDevice: () => '',
        evictEndpointsForeign: async () => ({ attempted: 0, unloaded: 0 }),
        endpointUnloadNotes: () => [],
      })) as NonNullable<Parameters<typeof preflightQwenLoad>[2]>['withCapacity'];
    const { p, warn } = run('1.7b', f, { withCapacity });
    await expect(p).resolves.toBeUndefined();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toEqual({ 'Content-Type': 'application/json', 'X-Capacity-Foreign': 'probe' });
    expect(warn).not.toHaveBeenCalled();
    expect(
      warnSpy.mock.calls.filter((c) => String(c[0]).includes('held outside Castwright')),
    ).toHaveLength(1);
  });
});

describe('qwenPreflightModel', () => {
  const key06 = 'qwen3-tts-0.6b' as const;
  const key17 = 'qwen3-tts-1.7b' as const;
  it('picks the single needed tier', () => {
    expect(qwenPreflightModel({ keep06: true, keep17: false }, key17)).toBe('0.6b');
    expect(qwenPreflightModel({ keep06: false, keep17: true }, key06)).toBe('1.7b');
  });
  it('both tiers needed -> the run default; neither -> null', () => {
    expect(qwenPreflightModel({ keep06: true, keep17: true }, key17)).toBe('1.7b');
    expect(qwenPreflightModel({ keep06: true, keep17: true }, key06)).toBe('0.6b');
    expect(qwenPreflightModel({ keep06: false, keep17: false }, key06)).toBeNull();
  });
});
