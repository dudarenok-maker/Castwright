import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  evictEndpointsOnDevice,
  endpointUnloadNotes,
  __resetEndpointUnloadPausesForTest,
  type EndpointUnloadOutcome,
  ENDPOINT_UNLOAD_PAUSE_BASE_MS,
  ENDPOINT_UNLOAD_PAUSE_MAX_MS,
  ENDPOINT_UNLOAD_PAUSE_RESET_MS,
} from './endpoint-eviction.js';
import { analyzerEndpointSchema } from '../workspace/analyzer-endpoints.js';
import { DEFAULT_USER_SETTINGS, type UserSettings } from '../workspace/user-settings.js';
import { _resetEndpointBusyForTest } from '../analyzer/analyzer-concurrency.js';
import { _resetEndpointRuntimeForTest } from '../analyzer/transports/endpoint-runtime.js';

/* #4995 — the outside-usage restriction of evictEndpointsOnDevice: only endpoints pinned to the
   card (`any` only on request) and only per-model POSTs for models on record. */

beforeEach(() => {
  _resetEndpointBusyForTest();
  _resetEndpointRuntimeForTest();
  __resetEndpointUnloadPausesForTest();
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

describe('evictEndpointsOnDevice — a POST cut short by the phase budget is not a bad URL (#4995 review M1)', () => {
  afterEach(() => vi.restoreAllMocks());

  function clippedWorld(deadlineAfter: number) {
    let clock = 1_000;
    const timeouts: number[] = [];
    const real = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      timeouts.push(ms);
      return real(ms);
    });
    const hits: string[] = [];
    // Every server hangs: the POST "times out" after the budget it was given elapsed on the injected clock.
    const fetch = vi.fn(async (url: string) => {
      hits.push(url);
      clock += timeouts[timeouts.length - 1];
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = settings([
      ep('e1', 'cuda:0', 'http://127.0.0.1:8081/unload/{model}'),
      ep('e2', 'cuda:0', 'http://127.0.0.1:8082/unload/{model}'),
    ]);
    const outcomes = new Map();
    const attempted = new Set<string>();
    const run = () =>
      evictEndpointsOnDevice('cuda:0', {
        fetch: fetch as never,
        settings: () => s,
        servedModels: (id) => (id === 'e1' ? ['a', 'b'] : ['c']),
        isEndpointBusy: idle,
        forgetServedModel: () => {},
        endpointOutcomes: outcomes,
        attemptedEndpoints: attempted,
        outsideUsage: { allowAny: false },
        limits: { deadline: 1_000 + deadlineAfter, now: () => clock },
      });
    return { run, timeouts, hits, warn, outcomes, attempted };
  }

  it('the POST that the deadline clips is not recorded as a failure and gives its attempt slot back', async () => {
    const w = clippedWorld(25_000);
    const out = await w.run();
    expect(w.timeouts).toEqual([10_000, 10_000, 5_000]); // e2 got what was left of its budget
    expect(w.outcomes.get('e1')?.failed).toBe(2); // genuine 10 s timeouts stay failures
    expect(w.outcomes.get('e2')?.failed ?? 0).toBe(0); // clipped by the phase, not a bad URL
    expect([...w.attempted].some((k) => k.startsWith('e2::'))).toBe(false);
    expect(out).toEqual({ attempted: 2, unloaded: 0 });
    expect(w.warn.mock.calls.some((c) => String(c[0]).includes('"E2"'))).toBe(false);
  });

  it('with less than 2 s left no new POST is started at all', async () => {
    const w = clippedWorld(21_500);
    const out = await w.run();
    expect(w.hits).toHaveLength(2); // e1's two models; e2 had 1.5 s
    expect(w.timeouts).toEqual([10_000, 10_000]);
    expect(w.outcomes.get('e2')).toBeUndefined();
    expect(out.attempted).toBe(2);
  });

  describe('each half of the clipped-POST test is needed', () => {
    const run = async (fetch: (...a: never[]) => Promise<never>, clock: { v: number }) => {
      const outcomes = new Map();
      const attempted = new Set<string>();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await evictEndpointsOnDevice('cuda:0', {
        fetch: fetch as never,
        settings: () => settings([ep('e1', 'cuda:0', PER_MODEL)]),
        servedModels: () => ['a'],
        isEndpointBusy: idle,
        endpointOutcomes: outcomes,
        attemptedEndpoints: attempted,
        outsideUsage: { allowAny: false },
        limits: { deadline: 1_000 + 5_000, now: () => clock.v }, // 5 s left: the POST's timeout is clipped
      });
      return { failed: outcomes.get('e1')?.failed ?? 0, slots: attempted.size };
    };

    it('a timeout-shaped error is enough even when the injected clock is short of the deadline', async () => {
      const clock = { v: 1_000 };
      const r = await run(async () => {
        throw new DOMException('timeout', 'TimeoutError');
      }, clock);
      expect(r).toEqual({ failed: 0, slots: 0 });
    });

    it('a plain error is enough once the clock is at the deadline (the timeout fired but its error was wrapped)', async () => {
      const clock = { v: 1_000 };
      const r = await run(async () => {
        clock.v += 5_000;
        throw new Error('fetch failed');
      }, clock);
      expect(r).toEqual({ failed: 0, slots: 0 });
    });

    it('a plain error well before the deadline is still a failure (a refused connection is the endpoint own)', async () => {
      const clock = { v: 1_000 };
      const r = await run(async () => {
        throw new Error('connect ECONNREFUSED');
      }, clock);
      expect(r).toEqual({ failed: 1, slots: 1 });
    });
  });

  it('without the limits option a hanging POST is still a failure (today)', async () => {
    const fetch = vi.fn(async () => {
      throw new DOMException('timeout', 'TimeoutError');
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const outcomes = new Map();
    await evictEndpointsOnDevice('cuda:0', {
      fetch: fetch as never,
      settings: () => settings([ep('e1', 'cuda:0', PER_MODEL)]),
      servedModels: () => ['a'],
      isEndpointBusy: idle,
      endpointOutcomes: outcomes,
    });
    expect(outcomes.get('e1')?.failed).toBe(1);
  });
});

describe('endpointUnloadNotes — wording on the outside-usage path (#4995 review M2)', () => {
  const swap = settings([ep('swap', 'cuda:0', PER_MODEL)]);
  const noRecord = () => [] as string[];

  it('a {model} URL with nothing on record gives no advice to use a URL without {model}, only there', () => {
    const outside = endpointUnloadNotes('cuda:0', swap, noRecord, undefined, true).join(' ');
    expect(outside).toContain('had no model name to use');
    expect(outside).toContain('unload it on the server');
    expect(outside).not.toContain('without "{model}"');
    const ordinary = endpointUnloadNotes('cuda:0', swap, noRecord).join(' ');
    expect(ordinary).toContain('or use an Unload URL without "{model}"');
  });

  it('a busy endpoint reads as "was busy, so Castwright did not unload it", with no "whole wait" or "Let that finish"', () => {
    const busy = new Map([['swap', { freed: 0, failed: 0, notHeld: 0, noModelFailed: 0, paused: 0, busy: true }]]);
    const outside = endpointUnloadNotes('cuda:0', swap, noRecord, busy, true).join(' ');
    expect(outside).toContain('was busy, so Castwright did not unload it');
    expect(outside).not.toContain('whole wait');
    expect(outside).not.toContain('Let that finish');
    const ordinary = endpointUnloadNotes('cuda:0', swap, noRecord, busy).join(' ');
    expect(ordinary).toContain('was busy for the whole wait');
    expect(ordinary).toContain('Let that finish');
  });

  it('a busy endpoint with a paused model says both: busy, and its unload requests were not sent again (#5026)', () => {
    const both = new Map([['swap', { freed: 0, failed: 0, notHeld: 0, noModelFailed: 0, paused: 1, busy: true }]]);
    const note = endpointUnloadNotes('cuda:0', swap, noRecord, both, true).join(' ');
    expect(note).toContain('was busy, so Castwright did not unload it');
    expect(note).toContain('failed recently, so Castwright did not send those again');
    expect(note).toContain('Unload URL');
  });

  /* #5026 — two admissions 5 s apart on the injected clock. In the first, every model without an entry in `second`
     fails; the second admission therefore skips it, and the others answer as `second` says. Returns what the second
     admission learned. */
  async function secondAdmission(second: Record<string, 'ok' | 'notHeld'> = {}) {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    let clock = 1_000;
    let admission = 1;
    const fetch = vi.fn(async (_url: string, init?: unknown) => {
      const { model } = JSON.parse((init as { body: string }).body) as { model: string };
      if (admission === 1 || !second[model]) return new Response('boom', { status: 500 });
      return second[model] === 'ok' ? new Response('OK') : new Response('{"error":"model is not running"}', { status: 400 });
    });
    const models = ['a', 'b'];
    const run = async () => {
      const outcomes = new Map<string, EndpointUnloadOutcome>();
      await evictEndpointsOnDevice('cuda:0', {
        fetch: fetch as never,
        settings: () => swap,
        // On the first admission only the models that are to be paused are on record.
        servedModels: () => (admission === 1 ? models.filter((m) => !second[m]) : models),
        isEndpointBusy: idle,
        forgetServedModel: () => {},
        endpointOutcomes: outcomes,
        outsideUsage: { allowAny: false },
        limits: { deadline: clock + 25_000, now: () => clock },
      });
      return outcomes;
    };
    await run();
    clock += 5_000;
    admission = 2;
    const outcomes = await run();
    vi.restoreAllMocks();
    return { outcome: outcomes.get('swap'), notes: endpointUnloadNotes('cuda:0', swap, () => models, outcomes, true) };
  }

  it('an endpoint whose every model is paused says its unloads were not sent again and to check the URL (#5026)', async () => {
    const { outcome, notes } = await secondAdmission();
    expect(outcome?.paused).toBe(2);
    expect(notes).toEqual([
      'Analyzer endpoint "SWAP" shares this card, but its unload requests failed recently, so Castwright did not send them again this time — check its Unload URL and that the server is answering.',
    ]);
  });

  it('one model paused and one freed: the freed sentence names the request not sent (#5026)', async () => {
    const { outcome, notes } = await secondAdmission({ b: 'ok' });
    expect(outcome).toMatchObject({ freed: 1, paused: 1 });
    expect(notes).toEqual([
      'Analyzer endpoint "SWAP" shares this card; Castwright unloaded 1 model(s) on it and the card was still short of memory, but 1 unload request(s) not sent because earlier ones failed.',
    ]);
  });

  it('one model paused and one no longer held: the not-held sentence names the request not sent (#5026)', async () => {
    const { outcome, notes } = await secondAdmission({ b: 'notHeld' });
    expect(outcome).toMatchObject({ notHeld: 1, paused: 1 });
    expect(notes).toEqual([
      'Analyzer endpoint "SWAP" shares this card, but its server answered that it no longer holds 1 model(s) Castwright had on record; 1 unload request(s) not sent because earlier ones failed.',
    ]);
  });

  it('an endpoint with nothing paused gets the note it got before (#5026)', () => {
    const failed = new Map([['swap', { freed: 0, failed: 1, notHeld: 0, noModelFailed: 0, paused: 0, busy: false }]]);
    expect(endpointUnloadNotes('cuda:0', swap, () => ['a'], failed, true)).toEqual([
      'Analyzer endpoint "SWAP" shares this card, but every unload request Castwright sent it failed — check its Unload URL and that the server is answering.',
    ]);
  });
});

describe('evictEndpointsOnDevice — per-(endpoint, model) pause after a failed unload (#5026)', () => {
  afterEach(() => vi.restoreAllMocks());

  type Mode = 'ok' | '500' | 'throw' | 'notHeld' | 'clipped';

  /* One endpoint on the card; each model answers by its entry in `modes`. The fake fetch advances the injected
     clock by 1 s, so every pause is measured from when the failure was seen, not from when the call began. */
  function pauseWorld(models: string[] = ['a']) {
    let clock = 1_000;
    const modes: Record<string, Mode> = {};
    const sent: string[] = [];
    const urls: string[] = [];
    const fetch = vi.fn(async (url: string, init?: unknown) => {
      const { model } = JSON.parse((init as { body: string }).body) as { model: string };
      sent.push(model);
      urls.push(url);
      clock += 1_000;
      const mode = modes[model] ?? '500';
      if (mode === 'throw') throw new Error('connect ECONNREFUSED');
      if (mode === 'clipped') throw new DOMException('timeout', 'TimeoutError');
      if (mode === 'notHeld') return new Response('{"error":"model is not running"}', { status: 400 });
      return mode === 'ok' ? new Response('OK') : new Response('boom', { status: 500 });
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    let s = settings([ep('swap', 'cuda:0', PER_MODEL)]);
    const world = {
      modes,
      urls,
      /** Edit the endpoint's Unload URL, as a user fixing a typo would. */
      setUnloadUrl: (unloadUrl: string) => {
        s = settings([ep('swap', 'cuda:0', unloadUrl)]);
      },
      /** Save an API key for the endpoint, as a user pasting a corrected one would. */
      setApiKey: (key: string) => {
        s = { ...s, analyzerEndpointKeys: { swap: { key, origin: 'http://127.0.0.1:8080' } } };
      },
      busy: false,
      now: () => clock,
      setClock: (t: number) => {
        clock = t;
      },
      /** One call; returns the models it POSTed. */
      async call(opts: { outside?: boolean; budgetMs?: number } = {}) {
        sent.length = 0;
        const result = await evictEndpointsOnDevice('cuda:0', {
          fetch: fetch as never,
          settings: () => s,
          servedModels: () => models,
          isEndpointBusy: () => world.busy,
          forgetServedModel: () => {},
          ...(opts.outside === false ? {} : { outsideUsage: { allowAny: false } }),
          limits: { deadline: clock + (opts.budgetMs ?? 25_000), now: () => clock },
        });
        return { sent: [...sent], ...result };
      },
    };
    return world;
  }

  it('the pause bounds are 30 s, 10 minutes and 10 minutes', () => {
    expect([ENDPOINT_UNLOAD_PAUSE_BASE_MS, ENDPOINT_UNLOAD_PAUSE_MAX_MS, ENDPOINT_UNLOAD_PAUSE_RESET_MS]).toEqual([
      30_000, 600_000, 600_000,
    ]);
  });

  it.each(['500', 'throw'] as const)('a model whose POST failed (%s) is not POSTed 29 s later and is POSTed 31 s later', async (mode) => {
    const w = pauseWorld();
    w.modes.a = mode;
    expect((await w.call()).sent).toEqual(['a']);
    const failedAt = w.now();
    w.setClock(failedAt + 29_000);
    expect(await w.call()).toEqual({ sent: [], attempted: 0, unloaded: 0 });
    w.setClock(failedAt + 31_000);
    expect((await w.call()).sent).toEqual(['a']);
  });

  it('each further failure doubles the pause up to 600 s; after 10 minutes with no failure it is 30 s again', async () => {
    const w = pauseWorld();
    await w.call();
    let failedAt = w.now();
    const expectPause = async (seconds: number) => {
      w.setClock(failedAt + seconds * 1_000 - 1_000);
      expect((await w.call()).sent, `still paused 1 s before ${seconds} s`).toEqual([]);
      w.setClock(failedAt + seconds * 1_000 + 1_000);
      expect((await w.call()).sent, `sent again 1 s after ${seconds} s`).toEqual(['a']);
      failedAt = w.now();
    };
    for (const seconds of [30, 60, 120, 240, 480, 600, 600]) await expectPause(seconds);
    // The last failure's pause (600 s) ends, then 10 quiet minutes pass.
    w.setClock(failedAt + 600_000 + 600_000 + 1_000);
    expect((await w.call()).sent).toEqual(['a']);
    failedAt = w.now();
    await expectPause(30);
  });

  it('only the failing model of an endpoint is paused; the other is still POSTed every call', async () => {
    const w = pauseWorld(['bad', 'good']);
    w.modes.good = 'ok';
    expect((await w.call()).sent).toEqual(['bad', 'good']);
    expect(await w.call()).toEqual({ sent: ['good'], attempted: 1, unloaded: 1 });
    expect((await w.call()).sent).toEqual(['good']);
  });

  it.each(['ok', 'notHeld'] as const)('a %s answer clears the pause: the next failure starts at 30 s again', async (mode) => {
    const w = pauseWorld();
    await w.call();
    w.setClock(w.now() + 31_000);
    w.modes.a = mode;
    expect((await w.call()).sent).toEqual(['a']);
    w.modes.a = '500';
    expect((await w.call()).sent).toEqual(['a']);
    w.setClock(w.now() + 31_000); // a kept streak would pause 60 s or more here
    expect((await w.call()).sent).toEqual(['a']);
  });

  it('a fixed Unload URL is a different request: the pause of the old URL does not hold it back', async () => {
    const w = pauseWorld();
    expect((await w.call()).sent).toEqual(['a']);
    expect((await w.call()).sent, 'still paused on the old URL').toEqual([]);
    w.setUnloadUrl('http://127.0.0.1:8080/api/models/fixed/{model}');
    expect((await w.call()).sent).toEqual(['a']);
    expect(w.urls).toEqual(['http://127.0.0.1:8080/api/models/unload/a', 'http://127.0.0.1:8080/api/models/fixed/a']);
  });

  it('a corrected API key is a different request: the pause of the old key does not hold it back', async () => {
    const w = pauseWorld();
    w.setApiKey('stale-key-0001');
    expect((await w.call()).sent).toEqual(['a']);
    expect((await w.call()).sent, 'still paused with the old key').toEqual([]);
    w.setApiKey('fresh-key-0002');
    expect((await w.call()).sent).toEqual(['a']);
    w.setApiKey('fresh-key-0002');
    expect((await w.call()).sent, 'the new key failed too, so it is paused in turn').toEqual([]);
  });

  it('a busy skip starts no pause', async () => {
    const w = pauseWorld();
    w.busy = true;
    expect((await w.call()).sent).toEqual([]);
    w.busy = false;
    expect((await w.call()).sent).toEqual(['a']);
  });

  it('a POST clipped by the phase budget starts no pause', async () => {
    const w = pauseWorld();
    w.modes.a = 'clipped';
    expect((await w.call({ budgetMs: 5_000 })).sent).toEqual(['a']);
    expect((await w.call()).sent).toEqual(['a']);
  });

  it('without outsideUsage a failed model is POSTed again at once, and that path neither reads nor writes the pauses', async () => {
    const w = pauseWorld();
    expect((await w.call({ outside: false })).sent).toEqual(['a']);
    expect((await w.call({ outside: false })).sent).toEqual(['a']);
    // Nothing was written: the outside path still sends it.
    expect((await w.call()).sent).toEqual(['a']);
    // Now paused on the outside path: the other path ignores it, and its success does not clear it.
    w.modes.a = 'ok';
    expect((await w.call({ outside: false })).sent).toEqual(['a']);
    expect((await w.call()).sent).toEqual([]);
  });
});
