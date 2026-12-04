import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  endpointsSharingDevice,
  evictEndpointsOnDevice,
  endpointUnloadNotes,
  ENDPOINT_UNLOAD_TIMEOUT_MS,
  type EndpointUnloadOutcome,
} from './endpoint-eviction.js';
import { analyzerEndpointSchema } from '../workspace/analyzer-endpoints.js';
import { DEFAULT_USER_SETTINGS, type UserSettings } from '../workspace/user-settings.js';
import { markEndpointRunActive, _resetEndpointBusyForTest } from '../analyzer/analyzer-concurrency.js';
import { noteEndpointModelUsed, servedModels, _resetEndpointRuntimeForTest } from '../analyzer/transports/endpoint-runtime.js';

/* The busy registry and the served set are module state; a leaked mark or model from one case
   would silently change the next case's answer. */
beforeEach(() => {
  _resetEndpointBusyForTest();
  _resetEndpointRuntimeForTest();
});

const ep = (id: string, gpu: string, unloadUrl?: string) =>
  analyzerEndpointSchema.parse({ id, name: id.toUpperCase(), baseUrl: `http://127.0.0.1:8080/v1`, gpu, contextTokens: 8192, ...(unloadUrl ? { unloadUrl } : {}) });

const settings = (endpoints: ReturnType<typeof ep>[], keys: UserSettings['analyzerEndpointKeys'] = {}): UserSettings => ({
  ...DEFAULT_USER_SETTINGS, analyzerEndpoints: endpoints, analyzerEndpointKeys: keys,
});

const idle = () => false;
const PER_MODEL = 'http://127.0.0.1:8080/api/models/unload/{model}';
const none = () => [] as string[];

describe('endpointsSharingDevice (#3084)', () => {
  it("matches 'any' and the exact device key, never 'none' or another card", () => {
    const list = [ep('a', 'any'), ep('b', 'cuda:0'), ep('c', 'cuda:1'), ep('d', 'none')];
    expect(endpointsSharingDevice(list, 'cuda:0').map((e) => e.id)).toEqual(['a', 'b']);
    expect(endpointsSharingDevice(list, 'cuda:1').map((e) => e.id)).toEqual(['a', 'c']);
  });
});

describe('evictEndpointsOnDevice (#3084)', () => {
  it('POSTs only matching endpoints with an unload URL, substituting {model}', async () => {
    const fetch = vi.fn(async (_url: string, _init?: unknown) => new Response('OK'));
    const s = settings([ep('swap0', 'cuda:0', PER_MODEL), ep('swap1', 'cuda:1', PER_MODEL), ep('nourl', 'cuda:0')]);
    const out = await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, servedModels: () => ['qwen3-30b'], isEndpointBusy: idle });
    expect(out).toEqual({ attempted: 1, unloaded: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe('http://127.0.0.1:8080/api/models/unload/qwen3-30b');
    expect((fetch.mock.calls[0][1] as { method: string }).method).toBe('POST');
  });

  it('sends the model id as a JSON body with a JSON content type, whether or not the URL has {model} (#4980)', async () => {
    const fetch = vi.fn(async (_url: string, _init?: unknown) => new Response('OK'));
    const s = settings([ep('swap', 'cuda:0', PER_MODEL), ep('router', 'cuda:0', 'http://127.0.0.1:8080/models/unload')], { swap: { origin: 'http://127.0.0.1:8080', key: 'sk-a' } });
    await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, servedModels: () => ['gemma3:12b'], isEndpointBusy: idle, forgetServedModel: () => {} });
    const inits = fetch.mock.calls.map((c) => c[1] as { body: string; headers: Record<string, string> });
    expect(inits).toHaveLength(2);
    for (const init of inits) {
      expect(init.headers['Content-Type']).toBe('application/json');
      expect(JSON.parse(init.body)).toEqual({ model: 'gemma3:12b' });
    }
    /* The key still rides along on the endpoint that has one. */
    expect(inits[0].headers.Authorization).toBe('Bearer sk-a');
  });

  it('an all-models URL with nothing served sends an empty JSON object, never a missing body (#4980)', async () => {
    const fetch = vi.fn(async (_url: string, _init?: unknown) => new Response('OK'));
    const s = settings([ep('all', 'cuda:0', 'http://127.0.0.1:8080/models/unload')]);
    await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, servedModels: none, isEndpointBusy: idle });
    const init = fetch.mock.calls[0][1] as { body: string; headers: Record<string, string> };
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(init.body)).toEqual({});
  });

  it('POSTs once per model whose request has been sent to the endpoint (P3, N2: a phase-0/phase-1 split on one endpoint)', async () => {
    const fetch = vi.fn(async (_url: string, _init?: unknown) => new Response('OK'));
    const s = settings([ep('swap', 'cuda:0', PER_MODEL)]);
    const out = await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, servedModels: () => ['qwen3-30b', 'gemma3:12b'], isEndpointBusy: idle });
    expect(out).toEqual({ attempted: 2, unloaded: 2 });
    expect(fetch.mock.calls.map((c) => c[0])).toEqual([
      'http://127.0.0.1:8080/api/models/unload/qwen3-30b',
      'http://127.0.0.1:8080/api/models/unload/gemma3%3A12b',
    ]);
  });

  it('skips a {model} URL when no model has been sent to the endpoint since server start', async () => {
    const fetch = vi.fn(async () => new Response('OK'));
    const s = settings([ep('swap0', 'any', PER_MODEL)]);
    expect(await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, servedModels: none, isEndpointBusy: idle })).toEqual({ attempted: 0, unloaded: 0 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('an unload URL without {model} is POSTed once when nothing has served, and once per served model otherwise (#4980)', async () => {
    const fetch = vi.fn(async (_url: string, _init?: unknown) => new Response('OK'));
    const s = settings([ep('all', 'cuda:0', 'http://127.0.0.1:8080/api/models/unload')]);
    expect(await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, servedModels: none, isEndpointBusy: idle, forgetServedModel: () => {} })).toEqual({ attempted: 1, unloaded: 1 });
    expect(await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, servedModels: () => ['a', 'b'], isEndpointBusy: idle, forgetServedModel: () => {} })).toEqual({ attempted: 2, unloaded: 2 });
    expect(fetch.mock.calls.map((c) => c[0])).toEqual(Array(3).fill('http://127.0.0.1:8080/api/models/unload'));
  });

  it('sends the key as a Bearer token only when its origin matches, and skips a mismatched key', async () => {
    const fetch = vi.fn(async (_url: string, _init?: unknown) => new Response('OK'));
    const url = 'http://127.0.0.1:8080/api/models/unload';
    await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => settings([ep('a', 'any', url)], { a: { origin: 'http://127.0.0.1:8080', key: 'sk-a' } }), servedModels: () => ['m'], isEndpointBusy: idle });
    expect((fetch.mock.calls[0][1] as { headers: Record<string, string> }).headers.Authorization).toBe('Bearer sk-a');
    fetch.mockClear();
    const out = await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => settings([ep('a', 'any', url)], { a: { origin: 'http://10.0.0.5:8080', key: 'sk-a' } }), servedModels: () => ['m'], isEndpointBusy: idle });
    expect(out).toEqual({ attempted: 0, unloaded: 0 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a failing POST is best-effort: counted as attempted, never as unloaded, logged, never thrown (N1)', async () => {
    const fetch = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = settings([ep('a', 'any', 'http://127.0.0.1:8080/unload'), ep('b', 'cuda:0', 'http://127.0.0.1:8080/unload')]);
    /* `unloaded: 0` is what keeps Task 3d.3's latch clear, so the next denial tries again. */
    await expect(evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, servedModels: () => ['m'], isEndpointBusy: idle })).resolves.toEqual({ attempted: 2, unloaded: 0 });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('a non-2xx answer counts as attempted but not unloaded (N1)', async () => {
    const fetch = vi.fn(async () => new Response('nope', { status: 503 }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = settings([ep('a', 'any', 'http://127.0.0.1:8080/unload')]);
    expect(await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, servedModels: none, isEndpointBusy: idle })).toEqual({ attempted: 1, unloaded: 0 });
    warn.mockRestore();
  });

  it('an unload endpoint that 500s echoing the key never logs it, even where the log truncates (P22)', async () => {
    const KEY = 'sk-lab-unload-secret-0001';
    /* A real server: the key travels in the real Authorization header and comes back in the 500 body.
       280 characters of padding put the echoed key across the log's 300-character cut. */
    const server = createServer((req, res) => {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(`${'x'.repeat(280)}${req.headers.authorization ?? ''}`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const lab = analyzerEndpointSchema.parse({ id: 'lab', name: 'LAB', baseUrl: `${origin}/v1`, gpu: 'cuda:0', contextTokens: 8192, unloadUrl: `${origin}/unload` });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const out = await evictEndpointsOnDevice('cuda:0', { settings: () => settings([lab], { lab: { origin, key: KEY } }), servedModels: none, isEndpointBusy: idle });
      expect(out).toEqual({ attempted: 1, unloaded: 0 });
      const logged = warn.mock.calls.flat().join('\n');
      expect(logged).toContain('returned 500');
      expect(logged).toContain('[redacted]');
      expect(logged).not.toContain(KEY);
      expect(logged).not.toContain(KEY.slice(0, 13));
    } finally {
      warn.mockRestore();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('a thrown unload error that carries the key is logged redacted (P22)', async () => {
    const KEY = 'sk-lab-unload-secret-0002';
    const fetch = vi.fn(async () => {
      throw new Error(`connect failed while sending Bearer ${KEY}`);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = settings([ep('a', 'any', 'http://127.0.0.1:8080/unload')], { a: { origin: 'http://127.0.0.1:8080', key: KEY } });
    await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, servedModels: none, isEndpointBusy: idle });
    const logged = warn.mock.calls.flat().join('\n');
    expect(logged).toContain('[redacted]');
    expect(logged).not.toContain(KEY);
    warn.mockRestore();
  });

  it('a busy endpoint is skipped; an idle endpoint on the same card is still unloaded (P1)', async () => {
    const fetch = vi.fn(async (_url: string, _init?: unknown) => new Response('OK'));
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const s = settings([ep('busy', 'cuda:0', 'http://127.0.0.1:8080/unload-busy'), ep('idle', 'any', 'http://127.0.0.1:8080/unload-idle')]);
    const out = await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, servedModels: none, isEndpointBusy: (id) => id === 'busy' });
    expect(out).toEqual({ attempted: 1, unloaded: 1 });
    expect(fetch.mock.calls.map((c) => c[0])).toEqual(['http://127.0.0.1:8080/unload-idle']);
    info.mockRestore();
  });

  it('logs "busy; not unloading" once per endpoint per admission, however many polls ask (N1)', async () => {
    const fetch = vi.fn(async () => new Response('OK'));
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const s = settings([ep('busy', 'cuda:0', 'http://127.0.0.1:8080/unload-busy')]);
    /* One set per withCapacityRetry call (Task 3d.3 creates it); the loop asks on every poll. */
    const loggedBusy = new Set<string>();
    const deps = { fetch: fetch as never, settings: () => s, servedModels: none, isEndpointBusy: () => true, loggedBusy };
    for (let i = 0; i < 5; i += 1) expect(await evictEndpointsOnDevice('cuda:0', deps)).toEqual({ attempted: 0, unloaded: 0 });
    const busyLines = info.mock.calls.map((c) => c.join(' ')).filter((l) => l.includes('busy; not unloading'));
    expect(busyLines).toHaveLength(1);
    /* A later admission gets its own set, and so its own line. */
    expect(await evictEndpointsOnDevice('cuda:0', { ...deps, loggedBusy: new Set<string>() })).toEqual({ attempted: 0, unloaded: 0 });
    expect(info.mock.calls.map((c) => c.join(' ')).filter((l) => l.includes('busy; not unloading'))).toHaveLength(2);
    info.mockRestore();
  });

  it('re-checks the busy state immediately before each POST: a run that starts during the first POST skips the second', async () => {
    let busy = false;
    const fetch = vi.fn(async () => {
      busy = true;
      return new Response('OK');
    });
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const s = settings([ep('swap', 'cuda:0', PER_MODEL)]);
    const out = await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, servedModels: () => ['qwen3-30b', 'gemma3:12b'], isEndpointBusy: () => busy });
    expect(out).toEqual({ attempted: 1, unloaded: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
    info.mockRestore();
  });

  it('with the real busy registry, a run between two chunk calls (no call in flight) blocks the unload', async () => {
    const fetch = vi.fn(async () => new Response('OK'));
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const s = settings([ep('swap', 'cuda:0', PER_MODEL)]);
    const release = markEndpointRunActive(['swap']);
    try {
      expect(await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, servedModels: () => ['qwen3-30b'] })).toEqual({ attempted: 0, unloaded: 0 });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      release();
      info.mockRestore();
    }
    expect(await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, servedModels: () => ['qwen3-30b'] })).toEqual({ attempted: 1, unloaded: 1 });
  });

  /* A1 — the attempt bound is per (endpoint, model), not per endpoint and not per admission.
     These cases drive what a real admission sees: several endpoints and several models over
     several polls, sharing ONE set of per-admission state exactly as Task 3d.3 wires it. A
     single-model, single-endpoint stub cannot tell the two keyings apart, which is how the
     original defect passed every earlier case. */
  const admission = () => ({ loggedBusy: new Set<string>(), attemptedEndpoints: new Set<string>(), endpointOutcomes: new Map<string, EndpointUnloadOutcome>() });

  it('endpoint B, busy at the first poll and idle at a later one, is unloaded after A was already unloaded (A1)', async () => {
    const fetch = vi.fn(async (_url: string, _init?: unknown) => new Response('OK'));
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const s = settings([ep('a', 'cuda:0', 'http://127.0.0.1:8080/unload-a/{model}'), ep('b', 'any', 'http://127.0.0.1:8080/unload-b/{model}')]);
    const state = admission();
    let bBusy = true;
    const deps = { fetch: fetch as never, settings: () => s, servedModels: (id: string) => (id === 'a' ? ['qwen3-30b'] : ['gemma3:12b']), isEndpointBusy: (id: string) => id === 'b' && bBusy, forgetServedModel: () => {}, ...state };
    /* Poll 1: A unloads, B is busy. */
    expect(await evictEndpointsOnDevice('cuda:0', deps)).toEqual({ attempted: 1, unloaded: 1 });
    /* Polls 2..9: B still busy; A's slot is spent, so nothing is sent. */
    for (let i = 0; i < 8; i += 1) expect(await evictEndpointsOnDevice('cuda:0', deps)).toEqual({ attempted: 0, unloaded: 0 });
    /* Poll 10: B goes idle and is asked — nothing latched it out. */
    bBusy = false;
    expect(await evictEndpointsOnDevice('cuda:0', deps)).toEqual({ attempted: 1, unloaded: 1 });
    expect(fetch.mock.calls.map((c) => c[0])).toEqual([
      'http://127.0.0.1:8080/unload-a/qwen3-30b',
      'http://127.0.0.1:8080/unload-b/gemma3%3A12b',
    ]);
    info.mockRestore();
  });

  it('a busy break part-way through one endpoint\'s models leaves models 2..N eligible on a later poll (A1)', async () => {
    let busy = false;
    const fetch = vi.fn(async (_url: string, _init?: unknown) => {
      busy = true; // a chunk call starts while model 1's POST is out
      return new Response('OK');
    });
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const s = settings([ep('swap', 'cuda:0', PER_MODEL)]);
    const deps = { fetch: fetch as never, settings: () => s, servedModels: () => ['m1', 'm2', 'm3'], isEndpointBusy: () => busy, forgetServedModel: () => {}, ...admission() };
    expect(await evictEndpointsOnDevice('cuda:0', deps)).toEqual({ attempted: 1, unloaded: 1 });
    /* The run ends; the same admission polls again. m2 and m3 were never attempted. */
    busy = false;
    fetch.mockImplementation(async () => new Response('OK'));
    expect(await evictEndpointsOnDevice('cuda:0', deps)).toEqual({ attempted: 2, unloaded: 2 });
    expect(fetch.mock.calls.map((c) => c[0])).toEqual([
      'http://127.0.0.1:8080/api/models/unload/m1',
      'http://127.0.0.1:8080/api/models/unload/m2',
      'http://127.0.0.1:8080/api/models/unload/m3',
    ]);
    info.mockRestore();
  });

  it('a hung POST is never retried for that (endpoint, model) in the same admission, but the endpoint\'s other model still is (A1)', async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/hangs')) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      return new Response('OK');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const s = settings([ep('swap', 'cuda:0', PER_MODEL)]);
    const state = admission();
    const deps = { fetch: fetch as never, settings: () => s, servedModels: () => ['hangs', 'ok'], isEndpointBusy: idle, forgetServedModel: () => {}, ...state };
    expect(await evictEndpointsOnDevice('cuda:0', deps)).toEqual({ attempted: 2, unloaded: 1 });
    /* The next 29 polls of the same admission send nothing: both slots are spent. */
    for (let i = 0; i < 29; i += 1) expect(await evictEndpointsOnDevice('cuda:0', deps)).toEqual({ attempted: 0, unloaded: 0 });
    expect(fetch).toHaveBeenCalledTimes(2);
    /* A fresh admission tries the hung model again. */
    expect(await evictEndpointsOnDevice('cuda:0', { ...deps, ...admission() })).toEqual({ attempted: 2, unloaded: 1 });
    expect(fetch).toHaveBeenCalledTimes(4);
    warn.mockRestore();
    info.mockRestore();
  });

  it('a busy endpoint is not an attempt: it is still reconsidered later and then unloaded', async () => {
    const fetch = vi.fn(async () => new Response('OK'));
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const s = settings([ep('busy', 'cuda:0', 'http://127.0.0.1:8080/unload-busy')]);
    let busy = true;
    const deps = { fetch: fetch as never, settings: () => s, servedModels: none, isEndpointBusy: () => busy, forgetServedModel: () => {}, ...admission() };
    /* Still busy on this poll: no attempt, so no slot is spent. */
    expect(await evictEndpointsOnDevice('cuda:0', deps)).toEqual({ attempted: 0, unloaded: 0 });
    expect(fetch).not.toHaveBeenCalled();
    /* Goes idle on a later poll of the SAME admission (same set): now it is attempted and unloaded. */
    busy = false;
    expect(await evictEndpointsOnDevice('cuda:0', deps)).toEqual({ attempted: 1, unloaded: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
    info.mockRestore();
  });

  /* The served set, with the real endpoint-runtime module (w3ab's forgetEndpointModel). */
  it('a 2xx unload removes that model from the served set; the next admission does not POST it again', async () => {
    const fetch = vi.fn(async () => new Response('OK'));
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    noteEndpointModelUsed('swap', 'qwen3-30b');
    noteEndpointModelUsed('swap', 'gemma3:12b');
    const s = settings([ep('swap', 'cuda:0', PER_MODEL)]);
    expect(await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, isEndpointBusy: idle, ...admission() })).toEqual({ attempted: 2, unloaded: 2 });
    expect(servedModels('swap')).toEqual([]);
    expect(await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, isEndpointBusy: idle, ...admission() })).toEqual({ attempted: 0, unloaded: 0 });
    expect(fetch).toHaveBeenCalledTimes(2);
    info.mockRestore();
  });

  it('a 404 is a failure like any other non-2xx: attempted, not unloaded, model kept in the served set, warned (#4980)', async () => {
    const fetch = vi.fn(async (url: string) => new Response('', { status: url.endsWith('/gone') ? 404 : 503 }));
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    noteEndpointModelUsed('swap', 'gone');
    noteEndpointModelUsed('swap', 'stuck');
    const s = settings([ep('swap', 'cuda:0', PER_MODEL)]);
    const state = admission();
    expect(await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, isEndpointBusy: idle, ...state })).toEqual({ attempted: 2, unloaded: 0 });
    expect(servedModels('swap')).toEqual(['gone', 'stuck']);
    expect(state.endpointOutcomes.get('swap')).toEqual({ freed: 0, failed: 2, notHeld: 0, noModelFailed: 0, paused: 0, busy: false });
    expect(warn.mock.calls.flat().join(' ')).toContain('returned 404');
    expect(info.mock.calls.flat().join(' ')).not.toContain('no longer holds');
    info.mockRestore();
    warn.mockRestore();
  });

  /* S1 (review pass 1): the server's own "that model is not loaded" answers mean it holds nothing, which is
     not a failed unload and not a freed one. Measured: router-mode llama-server 400 `model is not running`,
     LM Studio 404 `model_not_found … is not loaded`. */
  it.each([
    ['router-mode llama-server', 400, '{"error":{"code":400,"message":"model is not running","type":"invalid_request_error"}}'],
    ['LM Studio', 404, '{"error":{"type":"model_not_found","message":"Model with instance identifier \'m\' is not loaded."}}'],
    ['a string error', 400, '{"error":"Model is NOT RUNNING"}'],
  ])('%s: a non-2xx "not running / not loaded" answer forgets the model, counts as neither freed nor failed (S1)', async (_name, status, body) => {
    const fetch = vi.fn(async () => new Response(body, { status }));
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    noteEndpointModelUsed('router', 'm');
    const s = settings([ep('router', 'cuda:0', 'http://127.0.0.1:8080/models/unload')]);
    const state = admission();
    expect(await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, isEndpointBusy: idle, ...state })).toEqual({ attempted: 1, unloaded: 0 });
    expect(servedModels('router')).toEqual([]);
    expect(state.endpointOutcomes.get('router')).toEqual({ freed: 0, failed: 0, notHeld: 1, noModelFailed: 0, paused: 0, busy: false });
    expect(warn).not.toHaveBeenCalled();
    expect(info.mock.calls.flat().join(' ')).toContain('does not hold');
    /* The note is truthful: not "every unload request failed", and not "check its Unload URL". */
    const notes = endpointUnloadNotes('cuda:0', s, servedModels, state.endpointOutcomes);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/"ROUTER".*no longer holds/);
    expect(notes[0]).not.toContain('failed');
    expect(notes[0]).not.toContain('check its Unload URL');
    info.mockRestore();
    warn.mockRestore();
  });

  it.each([
    ['a model the server does not know', 400, '{"error":{"code":400,"message":"model is not found","type":"invalid_request_error"}}'],
    ['a bare route 404', 404, '404 page not found'],
    ['a FastAPI route 404', 404, '{"detail":"Not Found"}'],
  ])('%s stays a failure: kept in the served set, warned (S1, D3)', async (_name, status, body) => {
    const fetch = vi.fn(async () => new Response(body, { status }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    noteEndpointModelUsed('router', 'm');
    const s = settings([ep('router', 'cuda:0', 'http://127.0.0.1:8080/models/unload')]);
    const state = admission();
    expect(await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, isEndpointBusy: idle, ...state })).toEqual({ attempted: 1, unloaded: 0 });
    expect(servedModels('router')).toEqual(['m']);
    expect(state.endpointOutcomes.get('router')).toEqual({ freed: 0, failed: 1, notHeld: 0, noModelFailed: 0, paused: 0, busy: false });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('a "not running" answer from a body with no readable error never throws and is a plain failure (S1)', async () => {
    const fetch = vi.fn(async () => new Response('model is not running', { status: 400 }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    noteEndpointModelUsed('router', 'm');
    const s = settings([ep('router', 'cuda:0', 'http://127.0.0.1:8080/models/unload')]);
    const state = admission();
    await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, isEndpointBusy: idle, ...state });
    /* Only a JSON error message is read; free text is not guessed at. */
    expect(state.endpointOutcomes.get('router')?.failed).toBe(1);
    warn.mockRestore();
  });

  /* S1(b): nothing has served (a restart), so there is no model name to send. */
  it('a failed model-less POST is recorded as "no model to name", not as a wrong URL (S1b)', async () => {
    const fetch = vi.fn(async () => new Response('{"error":{"code":400,"message":"model name required"}}', { status: 400 }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = settings([ep('router', 'cuda:0', 'http://127.0.0.1:8080/models/unload')]);
    const state = admission();
    expect(await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, isEndpointBusy: idle, ...state })).toEqual({ attempted: 1, unloaded: 0 });
    expect(JSON.parse((fetch.mock.calls[0] as unknown as [string, { body: string }])[1].body)).toEqual({});
    expect(state.endpointOutcomes.get('router')).toEqual({ freed: 0, failed: 0, notHeld: 0, noModelFailed: 1, paused: 0, busy: false });
    const notes = endpointUnloadNotes('cuda:0', s, none, state.endpointOutcomes);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('has no model on record for it');
    expect(notes[0]).toContain('since Castwright started');
    expect(notes[0]).toContain('no model name to send');
    expect(notes[0]).not.toContain('check its Unload URL');
    warn.mockRestore();
  });

  /* N1 (review pass 2): an empty served set also follows a successful unload or a not-held answer, so the
     note may only claim that Castwright has no model on record, and must never advise running an analysis. */
  it('after an admission that freed the model, the refused model-less POST does not say no model ever answered or advise an analysis (N1)', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    noteEndpointModelUsed('router', 'A');
    const s = settings([ep('router', 'cuda:0', 'http://127.0.0.1:8080/models/unload')]);
    const ok = vi.fn(async () => new Response('{"success":true}', { status: 200 }));
    await evictEndpointsOnDevice('cuda:0', { fetch: ok as never, settings: () => s, isEndpointBusy: idle, ...admission() });
    expect(servedModels('router')).toEqual([]);
    const refuse = vi.fn(async () => new Response('{"error":{"code":400,"message":"model name required"}}', { status: 400 }));
    const second = admission();
    await evictEndpointsOnDevice('cuda:0', { fetch: refuse as never, settings: () => s, isEndpointBusy: idle, ...second });
    const notes = endpointUnloadNotes('cuda:0', s, servedModels, second.endpointOutcomes);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('no model name to send');
    expect(notes[0]).toContain('already unloaded or reported gone');
    expect(notes[0]).not.toContain('no model has answered');
    expect(notes[0]).not.toMatch(/run an analysis/i);
    info.mockRestore();
    warn.mockRestore();
  });

  it('the {model}-URL note after a successful unload does not claim no model has run, nor advise an analysis (N1)', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    noteEndpointModelUsed('swap', 'A');
    const s = settings([ep('swap', 'cuda:0', PER_MODEL)]);
    const ok = vi.fn(async () => new Response('OK'));
    await evictEndpointsOnDevice('cuda:0', { fetch: ok as never, settings: () => s, isEndpointBusy: idle, ...admission() });
    const notes = endpointUnloadNotes('cuda:0', s, servedModels, new Map());
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('has no model on record for it');
    expect(notes[0]).toContain('already unloaded or reported gone');
    expect(notes[0]).not.toContain('no model has run');
    expect(notes[0]).not.toMatch(/run an analysis/i);
    info.mockRestore();
  });

  /* N3: "something else is holding the card" only when not-held is the whole story. */
  it.each([
    ['another unload failed', { freed: 0, failed: 1, notHeld: 1, noModelFailed: 0, paused: 0, busy: false }, /1 other unload request\(s\) failed/],
    ['a later model was skipped as busy', { freed: 0, failed: 0, notHeld: 1, noModelFailed: 0, paused: 0, busy: true }, /was also busy/],
  ])('not-held with %s does not conclude that something else holds the card (N3)', (_name, outcome, extra) => {
    const notes = endpointUnloadNotes('cuda:0', settings([ep('swap', 'cuda:0', PER_MODEL)]), () => ['m'], new Map([['swap', outcome]]));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('no longer holds 1 model(s)');
    expect(notes[0]).toMatch(extra);
    expect(notes[0]).not.toContain('something else is holding the card');
  });

  /* P3-1: the notes are judged by the record WHEN THEY ARE WRITTEN, driven through two polls of one admission. */
  const polls = async (s: UserSettings, answer: (url: string, init: { body: string }, poll: number) => Response, busyAt: (poll: number) => boolean, n = 2) => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const state = admission();
    let poll = 0;
    for (; poll < n; poll += 1) {
      const p = poll;
      const fetch = vi.fn(async (url: string, init: { body: string }) => answer(url, init, p));
      await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, isEndpointBusy: () => busyAt(p), ...state });
    }
    info.mockRestore();
    warn.mockRestore();
    return endpointUnloadNotes('cuda:0', s, servedModels, state.endpointOutcomes);
  };
  const NOT_RUNNING = () => new Response('{"error":{"code":400,"message":"model is not running"}}', { status: 400 });
  const ROUTER = 'http://127.0.0.1:8080/models/unload';

  it('(a) busy at poll 1, then not-held at poll 2 with nothing left on record: no "did not try every model", still concludes (P3-1)', async () => {
    noteEndpointModelUsed('router', 'A');
    const notes = await polls(settings([ep('router', 'cuda:0', ROUTER)]), NOT_RUNNING, (p) => p === 0);
    expect(servedModels('router')).toEqual([]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).not.toContain('did not try every model');
    expect(notes[0]).toContain('something else is holding the card');
  });

  it('(b) a refused {} at poll 1, then a run records A and poll 2 skips it as busy: no "no model on record", no advice to unload on the server (P3-1)', async () => {
    const s = settings([ep('router', 'cuda:0', ROUTER)]);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const state = admission();
    const refuse = vi.fn(async () => new Response('{"error":{"message":"model name required"}}', { status: 400 }));
    await evictEndpointsOnDevice('cuda:0', { fetch: refuse as never, settings: () => s, isEndpointBusy: idle, ...state });
    noteEndpointModelUsed('router', 'A'); // a run starts
    await evictEndpointsOnDevice('cuda:0', { fetch: refuse as never, settings: () => s, isEndpointBusy: () => true, ...state });
    info.mockRestore();
    warn.mockRestore();
    expect(servedModels('router')).toEqual(['A']);
    const notes = endpointUnloadNotes('cuda:0', s, servedModels, state.endpointOutcomes);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('busy for the whole wait');
    expect(notes[0]).not.toContain('no model on record');
    expect(notes[0]).not.toContain('unload it on the server');
  });

  it('(c) A unloads, B gets a 500: the note mentions the failure and does not just say free VRAM elsewhere (P3-1)', async () => {
    noteEndpointModelUsed('swap', 'A');
    noteEndpointModelUsed('swap', 'B');
    const notes = await polls(
      settings([ep('swap', 'cuda:0', PER_MODEL)]),
      (url) => (url.endsWith('/B') ? new Response('boom', { status: 500 }) : new Response('OK')),
      () => false,
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('unloaded 1 model(s)');
    expect(notes[0]).toMatch(/1 unload request\(s\) failed/);
    expect(notes[0]).not.toContain('free VRAM elsewhere');
  });

  it('(c) A unloads and B is still on record because it was busy: the note says so and does not conclude (P3-1)', async () => {
    noteEndpointModelUsed('swap', 'A');
    noteEndpointModelUsed('swap', 'B');
    let busy = false;
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const state = admission();
    const s = settings([ep('swap', 'cuda:0', PER_MODEL)]);
    const fetch = vi.fn(async () => {
      busy = true; // a run starts while A's POST is out
      return new Response('OK');
    });
    await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, isEndpointBusy: () => busy, ...state });
    info.mockRestore();
    const notes = endpointUnloadNotes('cuda:0', s, servedModels, state.endpointOutcomes);
    expect(notes[0]).toContain('unloaded 1 model(s)');
    expect(notes[0]).toContain('busy');
    expect(notes[0]).not.toContain('free VRAM elsewhere');
  });

  it('(c) everything unloaded and nothing left on record keeps the plain conclusion (P3-1)', async () => {
    noteEndpointModelUsed('swap', 'A');
    const notes = await polls(settings([ep('swap', 'cuda:0', PER_MODEL)]), () => new Response('OK'), () => false, 1);
    expect(notes[0]).toContain('free VRAM elsewhere');
  });

  it('not-held alone still concludes that something else holds the card (N3)', () => {
    const notes = endpointUnloadNotes('cuda:0', settings([ep('swap', 'cuda:0', PER_MODEL)]), () => ['m'], new Map([['swap', { freed: 0, failed: 0, notHeld: 1, noModelFailed: 0, paused: 0, busy: false }]]));
    expect(notes[0]).toContain('something else is holding the card');
  });

  it('a model-less POST that succeeds (llama-swap unload-everything) is still a normal free (S1b)', async () => {
    const fetch = vi.fn(async () => new Response('OK'));
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const s = settings([ep('swap', 'cuda:0', 'http://127.0.0.1:8080/api/models/unload')]);
    const state = admission();
    expect(await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, isEndpointBusy: idle, ...state })).toEqual({ attempted: 1, unloaded: 1 });
    expect(state.endpointOutcomes.get('swap')).toEqual({ freed: 1, failed: 0, notHeld: 0, noModelFailed: 0, paused: 0, busy: false });
    info.mockRestore();
  });

  it('poll 2 of one admission does not spend the endpoint on a model-less POST after poll 1 freed its model (S1b)', async () => {
    const fetch = vi.fn(async (_url: string, _init?: unknown) => new Response('OK'));
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    noteEndpointModelUsed('router', 'B');
    const s = settings([ep('router', 'cuda:0', 'http://127.0.0.1:8080/models/unload')]);
    const deps = { fetch: fetch as never, settings: () => s, isEndpointBusy: idle, ...admission() };
    expect(await evictEndpointsOnDevice('cuda:0', deps)).toEqual({ attempted: 1, unloaded: 1 });
    expect(servedModels('router')).toEqual([]);
    /* Poll 2: the served set is empty now, and a `{}` POST would be a spurious failure. */
    expect(await evictEndpointsOnDevice('cuda:0', deps)).toEqual({ attempted: 0, unloaded: 0 });
    expect(fetch).toHaveBeenCalledTimes(1);
    /* A later admission, with nothing served, still sends the model-less POST. */
    expect(await evictEndpointsOnDevice('cuda:0', { ...deps, ...admission() })).toEqual({ attempted: 1, unloaded: 1 });
    expect(fetch).toHaveBeenCalledTimes(2);
    info.mockRestore();
  });

  it('readBounded stops reading a body at the size bound and cancels the stream (M5)', async () => {
    let pulls = 0;
    let cancelled = false;
    const chunk = new Uint8Array(4_096).fill(120);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(chunk); // never closes: an unbounded body
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetch = vi.fn(async () => new Response(stream, { status: 200 }));
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    noteEndpointModelUsed('swap', 'm');
    const s = settings([ep('swap', 'cuda:0', PER_MODEL)]);
    expect(await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, isEndpointBusy: idle, ...admission() })).toEqual({ attempted: 1, unloaded: 1 });
    /* 8192 bytes at 4096 per chunk is two reads; the stream's own look-ahead may pull a little more, never without end. */
    expect(pulls).toBeLessThan(6);
    expect(cancelled).toBe(true);
    info.mockRestore();
  });

  it.each([
    ['OK', true],
    ['', true],
    ['{"msg":"ok"}', true],
    ['{"success":true}', true],
    ['not json at all {', true],
    ['{"error":"Unexpected endpoint or method. (POST /api/models/unload)"}', false],
    ['{"error":{"message":"nope"}}', false],
  ])('a 200 unload answer %j counts as success=%s: only a top-level error key makes it a failure (#4980)', async (body, success) => {
    const fetch = vi.fn(async () => new Response(body, { status: 200 }));
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    noteEndpointModelUsed('swap', 'm');
    const s = settings([ep('swap', 'cuda:0', PER_MODEL)]);
    const state = admission();
    const out = await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, isEndpointBusy: idle, ...state });
    expect(out).toEqual({ attempted: 1, unloaded: success ? 1 : 0 });
    expect(servedModels('swap')).toEqual(success ? [] : ['m']);
    expect(state.endpointOutcomes.get('swap')).toEqual(success ? { freed: 1, failed: 0, notHeld: 0, noModelFailed: 0, paused: 0, busy: false } : { freed: 0, failed: 1, notHeld: 0, noModelFailed: 0, paused: 0, busy: false });
    expect(warn.mock.calls.length > 0).toBe(!success);
    info.mockRestore();
    warn.mockRestore();
  });

  it('a 2xx from an all-models URL clears the endpoint\'s whole served set', async () => {
    const fetch = vi.fn(async () => new Response('OK'));
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    noteEndpointModelUsed('all', 'a');
    noteEndpointModelUsed('all', 'b');
    const s = settings([ep('all', 'cuda:0', 'http://127.0.0.1:8080/api/models/unload')]);
    expect(await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, isEndpointBusy: idle, ...admission() })).toEqual({ attempted: 2, unloaded: 2 });
    expect(servedModels('all')).toEqual([]);
    info.mockRestore();
  });

  it('logs one info line per successful unload, naming the endpoint and model', async () => {
    const fetch = vi.fn(async () => new Response('OK'));
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const s = settings([ep('swap', 'cuda:0', PER_MODEL)]);
    await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, servedModels: () => ['qwen3-30b', 'gemma3:12b'], isEndpointBusy: idle, forgetServedModel: () => {}, ...admission() });
    const lines = info.mock.calls.map((c) => c.join(' ')).filter((l) => l.includes('no longer holds'));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('"SWAP"');
    expect(lines[0]).toContain('qwen3-30b');
    info.mockRestore();
  });

  it('records per-endpoint outcomes for the notes: freed, failed, busy (A6)', async () => {
    const fetch = vi.fn(async (url: string) => (url.includes('down') ? Promise.reject(new Error('ECONNREFUSED')) : new Response('OK')));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const s = settings([
      ep('ok', 'cuda:0', 'http://127.0.0.1:8080/unload-ok'),
      ep('down', 'cuda:0', 'http://127.0.0.1:8081/unload-down'),
      ep('busy', 'cuda:0', 'http://127.0.0.1:8082/unload-busy'),
    ]);
    const state = admission();
    await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, servedModels: none, isEndpointBusy: (id) => id === 'busy', forgetServedModel: () => {}, ...state });
    expect(Object.fromEntries(state.endpointOutcomes)).toEqual({
      ok: { freed: 1, failed: 0, notHeld: 0, noModelFailed: 0, paused: 0, busy: false },
      down: { freed: 0, failed: 1, notHeld: 0, noModelFailed: 0, paused: 0, busy: false },
      busy: { freed: 0, failed: 0, notHeld: 0, noModelFailed: 0, paused: 0, busy: true },
    });
    warn.mockRestore();
    info.mockRestore();
  });

  it('ENDPOINT_UNLOAD_TIMEOUT_MS is 10 s, not the 30 s a hanging endpoint used to be allowed', () => {
    expect(ENDPOINT_UNLOAD_TIMEOUT_MS).toBe(10_000);
  });
});

/* #4993: LM Studio's unload route wants `{"instance_id": …}` and answers the `{"model": …}` body with a 400
   that names it. Measured on LM Studio 0.4.29 (2026-11-29). */
describe('LM Studio instance_id retry (#4993)', () => {
  const LMS_URL = 'http://127.0.0.1:1234/api/v1/models/unload';
  const WANTS_INSTANCE = '{"error":{"message":"Missing required field \'instance_id\'","type":"invalid_request","code":"missing_required_parameter","param":"instance_id"}}';
  const NOT_LOADED = '{"error":{"type":"model_not_found","message":"Model with instance identifier \'m\' is not loaded."}}';
  const admission = () => ({ loggedBusy: new Set<string>(), attemptedEndpoints: new Set<string>(), endpointOutcomes: new Map<string, EndpointUnloadOutcome>() });
  type Init = { body: string; headers: Record<string, string> };
  /* Answers the first request with `first`, every later one with `second`. */
  const twoAnswers = (first: () => Response, second: () => Response | Promise<Response>) => {
    let n = 0;
    return vi.fn(async (_url: string, _init?: unknown) => (n++ === 0 ? first() : second()));
  };
  const quiet = () => ({ info: vi.spyOn(console, 'info').mockImplementation(() => {}), warn: vi.spyOn(console, 'warn').mockImplementation(() => {}) });
  const bodies = (fetch: ReturnType<typeof twoAnswers>) => fetch.mock.calls.map((c) => JSON.parse((c[1] as Init).body));

  it('retries once with {"instance_id"} after the measured 400: freed, one attempt, forgotten, no warning for the first 400', async () => {
    const { info, warn } = quiet();
    noteEndpointModelUsed('lms', 'qwen3-8b');
    const fetch = twoAnswers(() => new Response(WANTS_INSTANCE, { status: 400 }), () => new Response('{"instance_id":"qwen3-8b"}', { status: 200 }));
    const s = settings([ep('lms', 'cuda:0', LMS_URL)]);
    const state = admission();
    expect(await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, isEndpointBusy: idle, ...state })).toEqual({ attempted: 1, unloaded: 1 });
    expect(bodies(fetch)).toEqual([{ model: 'qwen3-8b' }, { instance_id: 'qwen3-8b' }]);
    for (const c of fetch.mock.calls) {
      expect(c[0]).toBe(LMS_URL);
      expect((c[1] as Init).headers['Content-Type']).toBe('application/json');
      expect(c[1] as Init & { method: string }).toMatchObject({ method: 'POST', signal: expect.any(AbortSignal) });
    }
    expect(servedModels('lms')).toEqual([]);
    expect(state.endpointOutcomes.get('lms')).toEqual({ freed: 1, failed: 0, notHeld: 0, noModelFailed: 0, paused: 0, busy: false });
    expect(warn).not.toHaveBeenCalled();
    const lines = info.mock.calls.map((c) => c.join(' '));
    expect(lines.some((l) => l.includes('"LMS"') && l.includes('instance_id') && l.includes('retrying'))).toBe(true);
    info.mockRestore();
    warn.mockRestore();
  });

  it.each([
    ['error.param', '{"error":{"param":"instance_id"}}'],
    ['a message naming it as required', '{"error":{"message":"instance_id is required"}}'],
    ['a string error', '{"error":"Missing required field instance_id"}'],
  ])('the retry fires on %s', async (_name, body) => {
    const { info, warn } = quiet();
    noteEndpointModelUsed('lms', 'm');
    const fetch = twoAnswers(() => new Response(body, { status: 400 }), () => new Response('{}'));
    await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => settings([ep('lms', 'cuda:0', LMS_URL)]), isEndpointBusy: idle, ...admission() });
    expect(bodies(fetch)).toEqual([{ model: 'm' }, { instance_id: 'm' }]);
    info.mockRestore();
    warn.mockRestore();
  });

  it('a retry answered 404 "is not loaded" is not-held: forgotten, not failed', async () => {
    const { info, warn } = quiet();
    noteEndpointModelUsed('lms', 'm');
    const fetch = twoAnswers(() => new Response(WANTS_INSTANCE, { status: 400 }), () => new Response(NOT_LOADED, { status: 404 }));
    const s = settings([ep('lms', 'cuda:0', LMS_URL)]);
    const state = admission();
    expect(await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, isEndpointBusy: idle, ...state })).toEqual({ attempted: 1, unloaded: 0 });
    expect(servedModels('lms')).toEqual([]);
    expect(state.endpointOutcomes.get('lms')).toEqual({ freed: 0, failed: 0, notHeld: 1, noModelFailed: 0, paused: 0, busy: false });
    expect(warn).not.toHaveBeenCalled();
    info.mockRestore();
    warn.mockRestore();
  });

  it('a retry that itself answers the instance_id 400 is not repeated: one failure, two requests', async () => {
    const { info, warn } = quiet();
    noteEndpointModelUsed('lms', 'm');
    const fetch = vi.fn(async (_url: string, _init?: unknown) => new Response(WANTS_INSTANCE, { status: 400 }));
    const state = admission();
    expect(await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => settings([ep('lms', 'cuda:0', LMS_URL)]), isEndpointBusy: idle, ...state })).toEqual({ attempted: 1, unloaded: 0 });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(state.endpointOutcomes.get('lms')).toEqual({ freed: 0, failed: 1, notHeld: 0, noModelFailed: 0, paused: 0, busy: false });
    info.mockRestore();
    warn.mockRestore();
  });

  it.each([
    ['a 500', () => new Response('boom', { status: 500 })],
    ['a throw', () => Promise.reject(new Error('ECONNRESET'))],
  ])('a retry answered with %s is one failure (not two) and the model stays on record', async (_name, second) => {
    const { info, warn } = quiet();
    noteEndpointModelUsed('lms', 'm');
    const fetch = twoAnswers(() => new Response(WANTS_INSTANCE, { status: 400 }), second);
    const s = settings([ep('lms', 'cuda:0', LMS_URL)]);
    const state = admission();
    expect(await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, isEndpointBusy: idle, ...state })).toEqual({ attempted: 1, unloaded: 0 });
    expect(state.endpointOutcomes.get('lms')).toEqual({ freed: 0, failed: 1, notHeld: 0, noModelFailed: 0, paused: 0, busy: false });
    expect(servedModels('lms')).toEqual(['m']);
    expect(fetch).toHaveBeenCalledTimes(2);
    info.mockRestore();
    warn.mockRestore();
  });

  it.each([
    ['llama-server "model is not running" (not-held)', 400, '{"error":{"code":400,"message":"model is not running","type":"invalid_request_error"}}', { freed: 0, failed: 0, notHeld: 1, noModelFailed: 0, paused: 0, busy: false }],
    ['llama-server "model is not found"', 400, '{"error":{"code":400,"message":"model is not found","type":"invalid_request_error"}}', { freed: 0, failed: 1, notHeld: 0, noModelFailed: 0, paused: 0, busy: false }],
    ['an unrelated 400', 400, '{"error":{"message":"bad request"}}', { freed: 0, failed: 1, notHeld: 0, noModelFailed: 0, paused: 0, busy: false }],
    ['a 400 that mentions instance_id without needing it', 400, '{"error":{"message":"unknown instance_id format"}}', { freed: 0, failed: 1, notHeld: 0, noModelFailed: 0, paused: 0, busy: false }],
    ['a 400 missing some other required field', 400, '{"error":{"message":"Missing required field \'name\'","type":"invalid_request"}}', { freed: 0, failed: 1, notHeld: 0, noModelFailed: 0, paused: 0, busy: false }],
    ['a 400 whose param is another field', 400, '{"error":{"message":"bad value","param":"model"}}', { freed: 0, failed: 1, notHeld: 0, noModelFailed: 0, paused: 0, busy: false }],
    ['a 404', 404, WANTS_INSTANCE, { freed: 0, failed: 1, notHeld: 0, noModelFailed: 0, paused: 0, busy: false }],
    ['a 415', 415, WANTS_INSTANCE, { freed: 0, failed: 1, notHeld: 0, noModelFailed: 0, paused: 0, busy: false }],
    ['a 500', 500, WANTS_INSTANCE, { freed: 0, failed: 1, notHeld: 0, noModelFailed: 0, paused: 0, busy: false }],
  ])('no retry for %s: one request', async (_name, status, body, expected) => {
    const { info, warn } = quiet();
    noteEndpointModelUsed('lms', 'm');
    const fetch = vi.fn(async (_url: string, _init?: unknown) => new Response(body, { status }));
    const state = admission();
    await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => settings([ep('lms', 'cuda:0', LMS_URL)]), isEndpointBusy: idle, ...state });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(state.endpointOutcomes.get('lms')).toEqual(expected);
    info.mockRestore();
    warn.mockRestore();
  });

  it('the model-less {} POST answered with the instance_id 400 is not retried: noModelFailed, one request', async () => {
    const { info, warn } = quiet();
    const fetch = vi.fn(async (_url: string, _init?: unknown) => new Response(WANTS_INSTANCE, { status: 400 }));
    const s = settings([ep('lms', 'cuda:0', LMS_URL)]);
    const state = admission();
    expect(await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, isEndpointBusy: idle, ...state })).toEqual({ attempted: 1, unloaded: 0 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse((fetch.mock.calls[0][1] as Init).body)).toEqual({});
    expect(state.endpointOutcomes.get('lms')).toEqual({ freed: 0, failed: 0, notHeld: 0, noModelFailed: 1, paused: 0, busy: false });
    info.mockRestore();
    warn.mockRestore();
  });

  it('the retry carries the same Bearer header as the first request', async () => {
    const { info, warn } = quiet();
    noteEndpointModelUsed('lms', 'm');
    const fetch = twoAnswers(() => new Response(WANTS_INSTANCE, { status: 400 }), () => new Response('{}'));
    const s = settings([ep('lms', 'cuda:0', LMS_URL)], { lms: { origin: 'http://127.0.0.1:1234', key: 'sk-lms' } });
    await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, isEndpointBusy: idle, ...admission() });
    expect(fetch.mock.calls.map((c) => (c[1] as Init).headers.Authorization)).toEqual(['Bearer sk-lms', 'Bearer sk-lms']);
    info.mockRestore();
    warn.mockRestore();
  });

  it('a key bound to a different origin sends nothing at all, so there is nothing to retry', async () => {
    noteEndpointModelUsed('lms', 'm');
    const fetch = vi.fn(async () => new Response(WANTS_INSTANCE, { status: 400 }));
    const s = settings([ep('lms', 'cuda:0', LMS_URL)], { lms: { origin: 'http://10.0.0.5:1234', key: 'sk-lms' } });
    expect(await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, isEndpointBusy: idle, ...admission() })).toEqual({ attempted: 0, unloaded: 0 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('busy between the two requests: no retry POST, no slot spent, no failure, one busy log line; a later poll probes again and then retries', async () => {
    const { info, warn } = quiet();
    noteEndpointModelUsed('lms', 'm');
    let busy = false;
    let firstProbe = true;
    /* Answers by body shape, not call order: the model body is always refused with the instance_id 400. */
    const fetch = vi.fn(async (_url: string, init?: unknown) => {
      const body = JSON.parse((init as Init).body) as Record<string, string>;
      if ('instance_id' in body) return new Response('{"instance_id":"m"}');
      if (firstProbe) {
        firstProbe = false;
        busy = true; // a run starts while the first probe is out
      }
      return new Response(WANTS_INSTANCE, { status: 400 });
    });
    const s = settings([ep('lms', 'cuda:0', LMS_URL)]);
    const state = admission();
    const deps = { fetch: fetch as never, settings: () => s, isEndpointBusy: () => busy, ...state };
    expect(await evictEndpointsOnDevice('cuda:0', deps)).toEqual({ attempted: 0, unloaded: 0 });
    expect(bodies(fetch)).toEqual([{ model: 'm' }]);
    expect(state.endpointOutcomes.get('lms')).toEqual({ freed: 0, failed: 0, notHeld: 0, noModelFailed: 0, paused: 0, busy: true });
    expect(warn).not.toHaveBeenCalled();
    expect(servedModels('lms')).toEqual(['m']);
    expect(info.mock.calls.map((c) => c.join(' ')).filter((l) => l.includes('busy; not unloading'))).toHaveLength(1);
    /* The run ends; the same admission polls again: the handed-back slot lets it probe (400) and then retry (200). */
    busy = false;
    expect(await evictEndpointsOnDevice('cuda:0', deps)).toEqual({ attempted: 1, unloaded: 1 });
    expect(bodies(fetch)).toEqual([{ model: 'm' }, { model: 'm' }, { instance_id: 'm' }]);
    expect(servedModels('lms')).toEqual([]);
    info.mockRestore();
    warn.mockRestore();
  });

  it('the give-up note after a success that left the card short reads truthfully', async () => {
    const { info, warn } = quiet();
    noteEndpointModelUsed('lms', 'm');
    const fetch = twoAnswers(() => new Response(WANTS_INSTANCE, { status: 400 }), () => new Response('{"instance_id":"m"}'));
    const s = settings([ep('lms', 'cuda:0', LMS_URL)]);
    const state = admission();
    await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, isEndpointBusy: idle, ...state });
    const notes = endpointUnloadNotes('cuda:0', s, servedModels, state.endpointOutcomes);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('unloaded 1 model(s)');
    expect(notes[0]).toContain('still short of memory');
    expect(notes[0]).not.toContain('failed');
    info.mockRestore();
    warn.mockRestore();
  });

  it('the give-up note after a failed retry says every request failed, and the model was counted as one failure of two requests', async () => {
    const { info, warn } = quiet();
    noteEndpointModelUsed('lms', 'm');
    const fetch = twoAnswers(() => new Response(WANTS_INSTANCE, { status: 400 }), () => new Response('boom', { status: 500 }));
    const s = settings([ep('lms', 'cuda:0', LMS_URL)]);
    const state = admission();
    await evictEndpointsOnDevice('cuda:0', { fetch: fetch as never, settings: () => s, isEndpointBusy: idle, ...state });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(state.endpointOutcomes.get('lms')).toEqual({ freed: 0, failed: 1, notHeld: 0, noModelFailed: 0, paused: 0, busy: false });
    const notes = endpointUnloadNotes('cuda:0', s, servedModels, state.endpointOutcomes);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('every unload request Castwright sent it failed');
    info.mockRestore();
    warn.mockRestore();
  });
});

describe('endpointUnloadNotes (#3084)', () => {
  it('names each sharing endpoint without an unload URL and the setting to fill in', () => {
    const notes = endpointUnloadNotes(
      'cuda:0',
      settings([ep('lab', 'cuda:0'), ep('other', 'cuda:1'), ep('ok', 'any', 'http://127.0.0.1:8080/unload')]),
      () => ['m'],
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('"LAB"');
    expect(notes[0]).toContain('Unload URL');
  });

  it('names a {model} endpoint that has nothing to unload because no model has run on it since Castwright started (N2)', () => {
    const notes = endpointUnloadNotes('cuda:0', settings([ep('swap', 'cuda:0', PER_MODEL), ep('other', 'cuda:1', PER_MODEL)]), none);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('"SWAP"');
    expect(notes[0]).toContain('since Castwright started');
    /* Once a model has run on it, the endpoint is unloadable and gets no note. */
    expect(endpointUnloadNotes('cuda:0', settings([ep('swap', 'cuda:0', PER_MODEL)]), () => ['qwen3-30b'])).toEqual([]);
  });

  it('names every cause, one note per sharing endpoint, each naming the endpoint (A6)', () => {
    const s = settings([
      ep('nourl', 'cuda:0'),
      ep('busy', 'cuda:0', PER_MODEL),
      ep('down', 'cuda:0', PER_MODEL),
      ep('spent', 'any', PER_MODEL),
      ep('fresh', 'cuda:0', PER_MODEL),
      ep('elsewhere', 'cuda:1', PER_MODEL),
    ]);
    const outcomes = new Map<string, EndpointUnloadOutcome>([
      ['busy', { freed: 0, failed: 0, notHeld: 0, noModelFailed: 0, paused: 0, busy: true }],
      ['down', { freed: 0, failed: 2, notHeld: 0, noModelFailed: 0, paused: 0, busy: false }],
      ['spent', { freed: 2, failed: 0, notHeld: 0, noModelFailed: 0, paused: 0, busy: false }],
    ]);
    const notes = endpointUnloadNotes('cuda:0', s, (id) => (id === 'fresh' ? [] : ['m']), outcomes);
    expect(notes).toHaveLength(5);
    expect(notes[0]).toMatch(/"NOURL".*Unload URL/);
    expect(notes[1]).toMatch(/"BUSY".*busy for the whole wait/);
    expect(notes[2]).toMatch(/"DOWN".*every unload request .* failed/);
    expect(notes[3]).toMatch(/"SPENT".*unloaded 2 model/);
    expect(notes[4]).toMatch(/"FRESH".*since Castwright started/);
  });

  it('an endpoint whose models were all just unloaded is never told "no model has run on it" (A6 precedence)', () => {
    const notes = endpointUnloadNotes('cuda:0', settings([ep('swap', 'cuda:0', PER_MODEL)]), none, new Map([['swap', { freed: 2, failed: 0, notHeld: 0, noModelFailed: 0, paused: 0, busy: false }]]));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('unloaded 2 model');
    expect(notes[0]).not.toContain('since Castwright started');
  });

  it('busy at one poll and then POSTed is not "busy throughout" (A6)', () => {
    const notes = endpointUnloadNotes('cuda:0', settings([ep('swap', 'cuda:0', PER_MODEL)]), () => ['m'], new Map([['swap', { freed: 0, failed: 1, notHeld: 0, noModelFailed: 0, paused: 0, busy: true }]]));
    expect(notes[0]).toContain('every unload request');
    expect(notes[0]).not.toContain('busy for the whole wait');
  });
});
