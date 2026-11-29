import { describe, it, expect, vi, afterEach } from 'vitest';
import { preflightQwenLoad, qwenPreflightModel } from './qwen-render-preflight.js';
import { NoCapacityError } from './tts-errors.js';
import { LOAD_TIMEOUT_MS } from '../routes/sidecar-health.js';

const URL_BASE = 'http://sidecar.test';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/* A fake sidecar: /health answers `health`, /load answers `load`. */
function fakeFetch(opts: { health?: () => Promise<Response>; load?: (init: RequestInit) => Promise<Response> }) {
  const calls: { path: string; init: RequestInit }[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const path = String(input).replace(URL_BASE, '');
    calls.push({ path, init });
    if (path === '/health') return opts.health ? opts.health() : json({ qwen_loaded: false });
    if (path === '/load') return opts.load ? opts.load(init) : json({ status: 'ready' });
    throw new Error(`unexpected ${path}`);
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

const unloaded = () => json({ qwen_loaded: false, qwen_base17_loaded: false, qwen_loading: false });

function run(model: '0.6b' | '1.7b', f: ReturnType<typeof fakeFetch>, extra: Record<string, unknown> = {}, signal?: AbortSignal) {
  const warn = vi.fn();
  const p = preflightQwenLoad(model, signal, { fetchFn: f.fn, sidecarUrl: URL_BASE, warn, ...extra });
  return { p, warn };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('preflightQwenLoad', () => {
  it('model not loaded -> one /load for qwen+model through withCapacityRetry (opt-in header reaches fetch)', async () => {
    const f = fakeFetch({ health: async () => unloaded() });
    const { p, warn } = run('1.7b', f);
    await p;
    const loads = f.calls.filter((c) => c.path === '/load');
    expect(loads).toHaveLength(1);
    expect(JSON.parse(String(loads[0].init.body))).toEqual({ engine: 'qwen', model: '1.7b' });
    expect((loads[0].init.headers as Record<string, string>)['X-Capacity-Foreign']).toBe('refuse');
    expect(warn).not.toHaveBeenCalled();
  });

  it('0.6b not loaded -> /load for 0.6b', async () => {
    const f = fakeFetch({ health: async () => unloaded() });
    await run('0.6b', f).p;
    const loads = f.calls.filter((c) => c.path === '/load');
    expect(JSON.parse(String(loads[0].init.body))).toEqual({ engine: 'qwen', model: '0.6b' });
  });

  it('model already loaded -> no /load (one health read)', async () => {
    const f = fakeFetch({ health: async () => json({ qwen_base17_loaded: true }) });
    await run('1.7b', f).p;
    expect(f.calls.map((c) => c.path)).toEqual(['/health']);
  });

  it('the OTHER tier being loaded does not count as loaded', async () => {
    const f = fakeFetch({ health: async () => json({ qwen_loaded: true, qwen_base17_loaded: false }) });
    await run('1.7b', f).p;
    expect(f.calls.map((c) => c.path)).toEqual(['/health', '/load']);
  });

  it('model currently loading -> no /load', async () => {
    const f = fakeFetch({ health: async () => json({ qwen_loaded: false, qwen_loading: true }) });
    await run('0.6b', f).p;
    expect(f.calls.map((c) => c.path)).toEqual(['/health']);
  });

  it('NoCapacityError from the load -> resolves, one warn naming only the error class', async () => {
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

  it('/load answers 500 -> resolves, one warn with the status', async () => {
    const f = fakeFetch({ health: async () => unloaded(), load: async () => json({ error: 'C:\\x\\y boom' }, 500) });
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
    expect(f.calls.map((c) => c.path)).toEqual(['/health']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).not.toContain('leak');
  });

  it('malformed health (non-ok / non-JSON) -> resolves, no /load, one warn', async () => {
    for (const health of [async () => json({}, 503), async () => new Response('not json', { status: 200 })]) {
      const f = fakeFetch({ health });
      const { p, warn } = run('0.6b', f);
      await expect(p).resolves.toBeUndefined();
      expect(f.calls.map((c) => c.path)).toEqual(['/health']);
      expect(warn).toHaveBeenCalledTimes(1);
    }
  });

  it('user abort during the pre-flight -> rejects with AbortError, no further sidecar calls', async () => {
    const ctrl = new AbortController();
    const f = fakeFetch({
      health: () =>
        new Promise<Response>((_res, rej) => {
          ctrl.signal.addEventListener('abort', () => rej(new DOMException('x', 'AbortError')));
        }),
    });
    const { p, warn } = run('1.7b', f, {}, ctrl.signal);
    ctrl.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.calls.map((c) => c.path)).toEqual(['/health']);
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

  it('N concurrent chapter starts -> one health read and one /load', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const f = fakeFetch({
      health: async () => unloaded(),
      load: async () => {
        await gate;
        return json({ status: 'ready' });
      },
    });
    const ps = [1, 2, 3, 4].map(() => run('1.7b', f).p);
    await new Promise((r) => setTimeout(r, 5));
    release();
    await Promise.all(ps);
    expect(f.calls.filter((c) => c.path === '/load')).toHaveLength(1);
    expect(f.calls.filter((c) => c.path === '/health')).toHaveLength(1);
  });

  it('a second wave after the first finished does a fresh health read', async () => {
    const f = fakeFetch({ health: async () => json({ qwen_base17_loaded: true }) });
    await run('1.7b', f).p;
    await run('1.7b', f).p;
    expect(f.calls.filter((c) => c.path === '/health')).toHaveLength(2);
  });

  it('cannot exceed its ceiling: a /load that never answers is abandoned at LOAD_TIMEOUT_MS', async () => {
    vi.useFakeTimers();
    const f = fakeFetch({
      health: async () => unloaded(),
      load: (init) =>
        new Promise<Response>((_res, rej) => {
          init.signal?.addEventListener('abort', () => rej(init.signal!.reason));
        }),
    });
    const { p, warn } = run('1.7b', f);
    let settled = false;
    void p.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(LOAD_TIMEOUT_MS - 1_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    await p;
    expect(settled).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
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
