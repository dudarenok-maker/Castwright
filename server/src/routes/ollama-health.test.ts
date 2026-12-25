/* GET /api/ollama/health — sanity checks the probe envelope. The probe
   uses the same 2 s AbortController + same status field shape as the sidecar
   probe, so any change here should mirror the sidecar-health pattern. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import {
  ollamaHealthRouter,
  detectOllamaDevice,
  detectOllamaDeviceDetailed,
  setOllamaBootstraps,
  _resetOllamaBootstraps,
  warmOllamaModel,
} from './ollama-health.js';
import { ANALYZER_DISPATCHER } from '../analyzer/ollama.js';
import { _resetUserSettingsCache, _setUserSettingsCacheForTest } from '../workspace/user-settings.js';
import { InstallBootstrap } from '../ollama/install-bootstrap.js';
import { PullBootstrap } from '../ollama/pull-bootstrap.js';
import { setLastKnownVram } from '../gpu/vram-state.js';
import { warmOllamaNativeContext, _resetOllamaNativeContextForTest } from '../analyzer/ollama-native-context.js';
import { resolveAnalyzerNumCtx } from '../analyzer/ollama-settings.js';
import { getResolvedOllamaUrl } from '../config/ollama-resolved.js';

/* Task 3 of the #2367 chain — detectOllamaGpuSplit mocked at the module
   boundary, same pattern as analyzer/ollama.test.ts's Task 2 mock, so this
   suite only pins the route's own JSON round-trip, not the detector. */
const { detectOllamaGpuSplitMock } = vi.hoisted(() => ({ detectOllamaGpuSplitMock: vi.fn() }));
vi.mock('../gpu/ollama-gpu-split.js', () => ({ detectOllamaGpuSplit: detectOllamaGpuSplitMock }));

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/ollama', ollamaHealthRouter);
  return app;
}

/* This router uses BOTH fetches: the warm POST to /api/generate goes through
   undici's (it carries ANALYZER_DISPATCHER so a long cold load isn't cut off
   at undici's hidden 300s headersTimeout), while the /api/ps and /api/tags
   probes stay on the global one — they run on 2s budgets where the cap can
   never bite. One shared mock serves both so every existing assertion on
   `fetchMock.mock.calls` keeps working regardless of which transport a given
   call used. */
const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return { ...actual, fetch: fetchMock };
});

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  _resetUserSettingsCache();
  detectOllamaGpuSplitMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  _resetOllamaBootstraps();
});

/* /api/ollama/health now fans out across /api/tags AND /api/ps so the
   probe can tell "pulled" from "resident in VRAM". The mock routes match
   on URL substring so the order of Promise.all resolution doesn't matter. */
function mockOllamaProbes(opts: { tags: Array<{ name: string }>; ps?: Array<{ name: string }> }) {
  fetchMock.mockImplementation((url: string) => {
    if (url.endsWith('/api/tags')) {
      return Promise.resolve(new Response(JSON.stringify({ models: opts.tags }), { status: 200 }));
    }
    if (url.endsWith('/api/ps')) {
      return Promise.resolve(
        new Response(JSON.stringify({ models: opts.ps ?? [] }), { status: 200 }),
      );
    }
    return Promise.resolve(new Response('', { status: 404 }));
  });
}

/* Shared /api/ps-only mock for the detectOllamaDevice/detectOllamaDeviceDetailed/
   GET-/device describe blocks below — all three exercise the same endpoint. */
function mockPs(models: unknown[] | null, status = 200) {
  fetchMock.mockImplementation((url: string) => {
    if (url.endsWith('/api/ps')) {
      return Promise.resolve(
        new Response(models === null ? 'nope' : JSON.stringify({ models }), { status }),
      );
    }
    return Promise.resolve(new Response('', { status: 404 }));
  });
}

describe('detectOllamaDevice (first-chapter ETA rate seed)', () => {
  it('reports cuda when a resident model has size_vram > 0', async () => {
    mockPs([{ name: 'qwen3.5:4b', size: 4_000_000_000, size_vram: 4_000_000_000 }]);
    expect(await detectOllamaDevice()).toBe('cuda');
  });
  it('reports cpu when the resident model has zero size_vram', async () => {
    mockPs([{ name: 'qwen3.5:4b', size: 4_000_000_000, size_vram: 0 }]);
    expect(await detectOllamaDevice()).toBe('cpu');
  });
  it('reports unknown when no model is resident', async () => {
    mockPs([]);
    expect(await detectOllamaDevice()).toBe('unknown');
  });
  it('reports unknown on a non-200 / unreachable daemon', async () => {
    mockPs(null, 500);
    expect(await detectOllamaDevice()).toBe('unknown');
  });
});

/* issue #1225 — the display-only probe used by the Advanced Configuration
   read-only row. Same /api/ps signal as detectOllamaDevice() above, but
   splits its collapsed 'unknown' into 'idle' (Ollama answered, nothing
   resident) vs. 'unreachable' (daemon didn't answer at all). */
describe('detectOllamaDeviceDetailed (Advanced Configuration display)', () => {
  it('reports cuda when a resident model has size_vram > 0', async () => {
    mockPs([{ name: 'qwen3.5:4b', size: 4_000_000_000, size_vram: 4_000_000_000 }]);
    expect(await detectOllamaDeviceDetailed()).toBe('cuda');
  });
  it('reports cpu when the resident model has zero size_vram', async () => {
    mockPs([{ name: 'qwen3.5:4b', size: 4_000_000_000, size_vram: 0 }]);
    expect(await detectOllamaDeviceDetailed()).toBe('cpu');
  });
  it('reports idle (not unknown) when Ollama answers with no model resident', async () => {
    mockPs([]);
    expect(await detectOllamaDeviceDetailed()).toBe('idle');
  });
  it('reports unreachable (not unknown) on a non-200 daemon response', async () => {
    mockPs(null, 500);
    expect(await detectOllamaDeviceDetailed()).toBe('unreachable');
  });
  it('reports unreachable when the fetch itself throws', async () => {
    fetchMock.mockImplementation(() => Promise.reject(new Error('ECONNREFUSED')));
    expect(await detectOllamaDeviceDetailed()).toBe('unreachable');
  });
});

/* Plan 2 §2.4 — Advanced Configuration's read-only analyzer-device row reads
   this endpoint. Thin proxy over detectOllamaDeviceDetailed(); the
   device-detection logic itself is already pinned by the describe block
   above. */
describe('GET /api/ollama/device', () => {
  it('returns { device: "cuda" } when a resident model has size_vram > 0', async () => {
    mockPs([{ name: 'qwen3.5:4b', size: 4_000_000_000, size_vram: 4_000_000_000 }]);
    const res = await request(makeApp()).get('/api/ollama/device');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ device: 'cuda' });
  });

  it('returns { device: "idle" } when Ollama answers with no model resident', async () => {
    mockPs([]);
    const res = await request(makeApp()).get('/api/ollama/device');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ device: 'idle' });
  });

  it('returns { device: "unreachable" } on an unreachable daemon', async () => {
    mockPs(null, 500);
    const res = await request(makeApp()).get('/api/ollama/device');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ device: 'unreachable' });
  });
});

/* Task 3 of the #2367 chain — thin proxy over Task 1's detectOllamaGpuSplit()
   (server/src/gpu/ollama-gpu-split.ts), backing the Advanced Configuration
   warning line. The detector itself is unit-tested in its own suite; this
   only pins that the route round-trips its result verbatim as JSON. */
describe('GET /api/ollama/gpu-split', () => {
  it('round-trips the detector result verbatim including dataUnavailable', async () => {
    const result = {
      reachable: true,
      split: true,
      deviceIndices: [0, 1],
      totalUsedMb: 9000,
      wouldFitSingleDevice: true,
      dataUnavailable: false,
    };
    detectOllamaGpuSplitMock.mockResolvedValue(result);
    const res = await request(makeApp()).get('/api/ollama/gpu-split');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(result);
  });

  it('passes through dataUnavailable: true when the detector reports it', async () => {
    const result = {
      reachable: true,
      split: false,
      deviceIndices: [],
      totalUsedMb: 0,
      wouldFitSingleDevice: false,
      dataUnavailable: true,
    };
    detectOllamaGpuSplitMock.mockResolvedValue(result);
    const res = await request(makeApp()).get('/api/ollama/gpu-split');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(result);
    expect(res.body.dataUnavailable).toBe(true);
  });
});

describe('GET /api/ollama/health', () => {
  it('returns reachable with the models array when the daemon answers 200', async () => {
    /* expectedModel mirrors DEFAULT_USER_SETTINGS.defaultAnalysisModel
       via getResolvedOllamaModel; the mocked /api/tags response must
       include that tag for modelPulled to come back true. */
    mockOllamaProbes({
      tags: [{ name: 'qwen3.5:4b' }, { name: 'llama3.1:8b' }],
      ps: [{ name: 'qwen3.5:4b' }],
    });

    const res = await request(makeApp()).get('/api/ollama/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('reachable');
    expect(res.body.models).toEqual(['qwen3.5:4b', 'llama3.1:8b']);
    expect(res.body.expectedModel).toBe('qwen3.5:4b');
    expect(res.body.modelPulled).toBe(true);
    expect(res.body.modelResident).toBe(true);
    expect(res.body.resident).toEqual(['qwen3.5:4b']);
  });

  it('includes the pullable install list (curated suggestions + allowlist)', async () => {
    mockOllamaProbes({ tags: [{ name: 'qwen3.5:4b' }], ps: [] });
    const res = await request(makeApp()).get('/api/ollama/health');
    expect(res.body.pullable).toEqual(
      expect.arrayContaining(['gemma-4-E4B-it-GGUF:UD-Q4_K_XL']),
    );
  });

  it('POST /refresh returns the same envelope shape including pullable', async () => {
    mockOllamaProbes({ tags: [{ name: 'qwen3.5:4b' }], ps: [] });
    const res = await request(makeApp()).post('/api/ollama/refresh');
    expect(res.body).toHaveProperty('status');
    expect(res.body.pullable).toEqual(
      expect.arrayContaining(['gemma-4-E4B-it-GGUF:UD-Q4_K_XL']),
    );
  });

  it('separates "pulled" from "resident" — pulled-but-not-loaded must NOT flip the pill to ready', async () => {
    /* This is the regression that surfaced as the "Try Again" loop: the
       Analysing pill was showing green because the model was pulled, but
       it wasn't actually warmed at the analyzer's num_ctx — Ollama
       reloaded mid-request and the SSE died. /api/ps is the source of
       truth for "is the weight actually in VRAM right now". */
    mockOllamaProbes({
      tags: [{ name: 'qwen3.5:4b' }],
      ps: [],
    });

    const res = await request(makeApp()).get('/api/ollama/health');
    expect(res.body.modelPulled).toBe(true);
    expect(res.body.modelResident).toBe(false);
    expect(res.body.resident).toEqual([]);
  });

  it('flags modelPulled=false when the configured model is absent from /api/tags', async () => {
    /* Mock /api/tags returns only llama — the expected qwen3.5:4b isn't
       pulled, so the endpoint should flag modelPulled: false. */
    mockOllamaProbes({ tags: [{ name: 'llama3.1:8b' }], ps: [] });

    const res = await request(makeApp()).get('/api/ollama/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('reachable');
    expect(res.body.modelPulled).toBe(false);
  });

  it('returns unreachable when the daemon responds non-2xx', async () => {
    fetchMock.mockResolvedValue(
      new Response('nope', { status: 503, statusText: 'Service Unavailable' }),
    );
    const res = await request(makeApp()).get('/api/ollama/health');
    expect(res.body.status).toBe('unreachable');
    expect(res.body.error).toMatch(/503/);
  });

  it('returns unreachable when fetch rejects (ECONNREFUSED)', async () => {
    fetchMock.mockRejectedValue(
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      }),
    );
    const res = await request(makeApp()).get('/api/ollama/health');
    expect(res.body.status).toBe('unreachable');
  });

  it('returns unreachable with a timeout-specific message when the probe aborts', async () => {
    fetchMock.mockImplementation((_url, init) => {
      return new Promise((_resolve, reject) => {
        const signal = init?.signal as AbortSignal | undefined;
        signal?.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      });
    });
    const res = await request(makeApp()).get('/api/ollama/health');
    expect(res.body.status).toBe('unreachable');
    expect(res.body.error).toMatch(/within \d+ms/);
  }, 10_000);
});

/* Part 2 added a cheap /api/tags reachability pre-check before the warm POST,
   so the warm POST is no longer fetchMock.mock.calls[0]. Grab it by URL. */
function generateCallBody(): Record<string, unknown> | undefined {
  const call = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/api/generate'));
  return call ? JSON.parse(call[1].body) : undefined;
}

describe('warmOllamaModel — the warm POST must outlive undici\'s hidden 300s cap', () => {
  /* The warm call is `stream: false` against /api/generate, so Ollama sends no
     response headers until the model is fully resident. Left on a
     dispatcher-less fetch it inherits undici's 300s `headersTimeout`, which
     silently preempts analyzer.ollama.warmTimeoutMs — a knob whose own help
     text invites raising it past 300s for a large model on a slow disk, and
     which registry.ts caps with `min: 1000` and NO max. The resulting
     `TypeError: fetch failed` is not an AbortError, so the route reports
     `connError` → "Can't reach Ollama … Is the daemon running?" about a
     daemon that is running and still loading, defeating the
     load_timeout-vs-unreachable split this function exists to make. */
  it('passes a dispatcher on the /api/generate warm POST, so the configured timeout is the only budget', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (String(url).endsWith('/api/tags')) {
        return Promise.resolve({ ok: true, json: async () => ({ models: [{ name: 'qwen3.5:9b' }] }) });
      }
      /* A real Response, not a bare `{ ok, json }` literal: production drains
         Ollama's NDJSON tail with `upstream.text()`, so a fixture without it
         throws inside the try and this test would silently be exercising the
         FAILURE path while its assertions still passed. */
      return Promise.resolve(new Response('', { status: 200 }));
    });

    const res = await warmOllamaModel('qwen3.5:9b');
    /* Pin the happy path explicitly, so the fixture can't rot back into a
       failure that the assertions below wouldn't notice. */
    expect(res.ok).toBe(true);

    const call = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/api/generate'));
    expect(call, 'the warm POST should have been issued').toBeDefined();
    const init = call![1] as { dispatcher?: unknown; signal?: AbortSignal };
    /* Identity, not mere presence: `toBeDefined()` would also pass for
       `new Agent({ headersTimeout: 1_000 })`, which reintroduces the exact bug.
       ANALYZER_DISPATCHER is exported for precisely this assertion. */
    expect(init.dispatcher, 'warm POST must carry ANALYZER_DISPATCHER').toBe(ANALYZER_DISPATCHER);
    /* And the route's own AbortController must still be the live budget — the
       dispatcher removes the hidden cap, it must not remove cancellation. */
    expect(init.signal).toBeDefined();
  });
});

describe('warmOllamaModel num_ctx matches the chat call (#5801)', () => {
  beforeEach(() => _resetOllamaNativeContextForTest());
  afterEach(() => _resetOllamaNativeContextForTest());

  it('sends the clamped 8192 for a warmed short-context model, the same number the chat call sends', async () => {
    const show = vi.fn(async () => new Response(JSON.stringify({ model_info: { 'gemma2.context_length': 8192 } }), { status: 200 }));
    await warmOllamaNativeContext(getResolvedOllamaUrl(), 'gemma2:2b', { fetchImpl: show as unknown as typeof fetch });
    fetchMock.mockResolvedValue(new Response('', { status: 200 }));
    const res = await warmOllamaModel('gemma2:2b');
    expect(res.ok).toBe(true);
    const sent = (generateCallBody()?.options as { num_ctx?: number })?.num_ctx;
    expect(sent).toBe(8192);
    expect(sent).toBe(resolveAnalyzerNumCtx('gemma2:2b'));
  });

  /* On a fresh process nothing has learned the served window yet. The warm-up must ask /api/show itself
     (the same cached lookup the transport's prepare() makes), or it loads the model at 32768 and the first
     chat sends 8192 — the warm/chat num_ctx mismatch the CRITICAL note above forbids (a full reload). */
  function mockShowAndGenerate(show: () => Response | Promise<Response>) {
    fetchMock.mockImplementation((url: string) =>
      String(url).endsWith('/api/show') ? Promise.resolve(show()) : Promise.resolve(new Response('', { status: 200 })),
    );
  }
  const show8192 = () => new Response(JSON.stringify({ model_info: { 'gemma2.context_length': 8192 } }), { status: 200 });

  it('learns the served window through /api/show on a cold cache and sends 8192, the same value the first chat sends', async () => {
    mockShowAndGenerate(show8192);
    const res = await warmOllamaModel('gemma2:2b');
    expect(res.ok).toBe(true);
    const sent = (generateCallBody()?.options as { num_ctx?: number })?.num_ctx;
    expect(sent).toBe(8192);
    /* The chat's num_ctx reads the same cache the warm filled: no second /api/show, no mismatch. */
    expect(resolveAnalyzerNumCtx('gemma2:2b')).toBe(sent);
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/api/show'))).toHaveLength(1);
  });

  it('the Load button (POST /api/ollama/load) sends the same num_ctx as the first chat on a cold cache', async () => {
    mockShowAndGenerate(show8192);
    const res = await request(makeApp()).post('/api/ollama/load').send({ model: 'gemma2:2b' });
    expect(res.status).toBe(200);
    expect((generateCallBody()?.options as { num_ctx?: number })?.num_ctx).toBe(resolveAnalyzerNumCtx('gemma2:2b'));
    expect(resolveAnalyzerNumCtx('gemma2:2b')).toBe(8192);
  });

  it('falls back to the configured 32768 when /api/show fails, and the chat then sends 32768 too', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockShowAndGenerate(() => new Response('nope', { status: 500 }));
    await warmOllamaModel('unwarmed:1b');
    const sent = (generateCallBody()?.options as { num_ctx?: number })?.num_ctx;
    expect(sent).toBe(32768);
    expect(resolveAnalyzerNumCtx('unwarmed:1b')).toBe(sent);
  });
});

describe('warmOllamaModel (Part 2 — patient warm)', () => {
  it('connection refusal → unreachable, reported fast (warm POST skipped)', async () => {
    fetchMock.mockRejectedValue(
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      }),
    );
    const res = await warmOllamaModel('qwen3.5:9b');
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.kind).toBe('unreachable');
      expect(res.status).toBe(503);
    }
    // Only the reachability probe fired — the (long-budget) warm POST was skipped.
    expect(fetchMock.mock.calls.some((c) => String(c[0]).endsWith('/api/generate'))).toBe(false);
  });

  it('reachable + successful warm → ok:true, POSTing the analyzer num_ctx/num_gpu', async () => {
    fetchMock.mockResolvedValue(new Response('', { status: 200 }));
    const res = await warmOllamaModel('qwen3.5:9b');
    expect(res.ok).toBe(true);
    const body = generateCallBody();
    expect(body?.model).toBe('qwen3.5:9b');
    // 30 = the flat fallback (no override) resolved via resolveKeepAliveSeconds
    // — no longer a hardcoded '5m'.
    expect(body?.keep_alive).toBe(30);
    expect(body?.prompt).toBe('');
    expect((body?.options as { num_ctx?: number })?.num_ctx).toBe(32768);
    expect((body?.options as { num_gpu?: number })?.num_gpu).toBe(999);
  });

  it('emits a loading heartbeat via onProgress while the warm POST is in flight', async () => {
    fetchMock.mockResolvedValue(new Response('', { status: 200 }));
    const ticks: number[] = [];
    const res = await warmOllamaModel('qwen3.5:9b', { onProgress: (ms) => ticks.push(ms) });
    expect(res.ok).toBe(true);
    // At minimum the initial 0ms tick fired (the panel switches to "Loading…").
    expect(ticks[0]).toBe(0);
  });

  it('reachable but the model never finishes loading → load_timeout (NOT unreachable)', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (String(url).endsWith('/api/tags')) return Promise.resolve(new Response('', { status: 200 }));
      // The warm POST aborts as if the budget timer fired.
      return Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    });
    const res = await warmOllamaModel('qwen3.5:9b');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.kind).toBe('load_timeout');
  });

  it('a cancel mid-warm → cancelled (not a model-load failure)', async () => {
    fetchMock.mockResolvedValue(new Response('', { status: 200 }));
    const controller = new AbortController();
    controller.abort();
    const res = await warmOllamaModel('qwen3.5:9b', { signal: controller.signal });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.kind).toBe('cancelled');
  });

  it('the load-timeout message reflects the analyzer.ollama.warmTimeoutMs registry knob', async () => {
    process.env.ANALYZER_OLLAMA_WARM_TIMEOUT_MS = '5000';
    try {
      fetchMock.mockImplementation((url: string) => {
        if (String(url).endsWith('/api/tags')) return Promise.resolve(new Response('', { status: 200 }));
        return Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
      const res = await warmOllamaModel('qwen3.5:9b');
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.kind).toBe('load_timeout');
        expect(res.error).toContain('5s');
      }
    } finally {
      delete process.env.ANALYZER_OLLAMA_WARM_TIMEOUT_MS;
    }
  });

  it('forwards opts.signal through to the underlying request', async () => {
    fetchMock.mockImplementation((_url: string, init: { signal?: AbortSignal }) => {
      expect(init.signal?.aborted).toBe(false);
      return Promise.resolve(new Response('', { status: 200 }));
    });
    const controller = new AbortController();
    const res = await warmOllamaModel('qwen3.5:9b', { signal: controller.signal });
    expect(res.ok).toBe(true);
  });

  it('warms with the model\'s configured keep-alive, not a hardcoded 5m', async () => {
    _setUserSettingsCacheForTest({
      analyzerKeepAliveByModel: { 'qwen36-castwright:latest': 1800 },
    });
    fetchMock.mockResolvedValue(new Response('', { status: 200 }));
    await warmOllamaModel('qwen36-castwright:latest');
    const body = generateCallBody();
    expect(body?.keep_alive).toBe(1800);
  });

  it('warms a custom local tag with the 30s fallback (no override, curated map removed → Load HOLDS, not evicts)', async () => {
    /* Regression that drove the whole keep-alive saga: qwen36-cw-* is a custom
       local tag with no user override. It used to fall through the (now-removed)
       curated map to 0 — Ollama's EVICT-now idiom — so the runtime chat path
       unloaded the model after every call and the Load button loaded-then-
       immediately-unloaded. resolveKeepAliveSeconds now returns the flat 30s
       fallback for any uncurated tag, so warm (and every runtime call) sends 30
       and the model stays resident through a run. */
    fetchMock.mockResolvedValue(new Response('', { status: 200 }));
    await warmOllamaModel('qwen36-cw-iq3-64k:latest');
    const body = generateCallBody();
    expect(body?.keep_alive).toBe(30);
  });

  it('floors a RAM-heavy model\'s warm keep_alive to 30s on CPU too — explicit Load overrides the runtime CPU clamp', async () => {
    /* The RAM_HEAVY-on-CPU clamp (keepAliveFor → 0) is a runtime-chat safety
       rail so a big model isn't pinned in system RAM for the whole hold window.
       On an EXPLICIT Load the user is asking to hold it, so the warm floor
       still applies (30s, not the runtime-chat 0) — a short, deliberate hold
       rather than a no-op Load. */
    setLastKnownVram({ totalMb: null }); // -> accelerator: 'cpu' (see vram-state.ts)
    try {
      fetchMock.mockResolvedValue(new Response('', { status: 200 }));
      await warmOllamaModel('qwen3.5:9b');
      const body = generateCallBody();
      expect(body?.keep_alive).toBe(30);
    } finally {
      setLastKnownVram(null); // reset to 'unknown' so later tests aren't affected
    }
  });

  it('does NOT clamp a RAM-heavy model\'s warm keep_alive on cuda/unknown (stays at the 30s fallback)', async () => {
    setLastKnownVram({ totalMb: 8188 }); // -> accelerator: 'cuda'
    try {
      fetchMock.mockResolvedValue(new Response('', { status: 200 }));
      await warmOllamaModel('qwen3.5:9b');
      const body = generateCallBody();
      expect(body?.keep_alive).toBe(30);
    } finally {
      setLastKnownVram(null); // reset to 'unknown'
    }
  });
});

describe('POST /api/ollama/load', () => {
  it('POSTs /api/generate with the resolved keep_alive, empty prompt, and the analyzer num_ctx → ready', async () => {
    fetchMock.mockResolvedValue(new Response('', { status: 200 }));

    const res = await request(makeApp()).post('/api/ollama/load');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ready' });
    /* Empty prompt is the warm-without-generating idiom — without it Ollama
       would actually run inference against the analyzer model. */
    const body = generateCallBody();
    expect(body?.prompt).toBe('');
    expect(body?.stream).toBe(false);
    // 30 = the flat DEFAULT_ANALYZER_KEEP_ALIVE_SECONDS fallback for the default
    // analysis model qwen3.5:4b (no override), resolved via resolveKeepAliveSeconds.
    expect(body?.keep_alive).toBe(30);
    /* CRITICAL: warming must use the same num_ctx AND num_gpu the
       analyzer's stage runner passes (ANALYZER_NUM_CTX, ANALYZER_NUM_GPU
       in server/src/analyzer/ollama-settings.ts). Either drifting triggers a
       full model reload on the first real analysis call and the SSE
       dies mid-stream — the "Try Again" infinite-loop bug. */
    expect((body?.options as { num_ctx?: number })?.num_ctx).toBe(32768);
    expect((body?.options as { num_gpu?: number })?.num_gpu).toBe(999);
  });

  it('non-2xx from a running daemon → error envelope carrying kind:error', async () => {
    fetchMock.mockResolvedValue(
      new Response('model not found', { status: 404, statusText: 'Not Found' }),
    );
    const res = await request(makeApp()).post('/api/ollama/load');
    expect(res.status).toBe(404);
    expect(res.body.status).toBe('error');
    expect(res.body.error).toMatch(/404/);
    expect(res.body.kind).toBe('error');
  });

  it('connection refused → 503 unreachable envelope', async () => {
    fetchMock.mockRejectedValue(
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      }),
    );
    const res = await request(makeApp()).post('/api/ollama/load');
    expect(res.status).toBe(503);
    expect(res.body.status).toBe('error');
    expect(res.body.kind).toBe('unreachable');
  });

  it('targets the model from the request body when provided, still threading num_ctx/num_gpu', async () => {
    fetchMock.mockResolvedValue(new Response('', { status: 200 }));

    const res = await request(makeApp())
      .post('/api/ollama/load')
      .send({ model: 'llama3.1:8b' });

    expect(res.status).toBe(200);
    const body = generateCallBody();
    expect(body?.model).toBe('llama3.1:8b');
    // 30 = the flat fallback (no override) for llama3.1:8b, via resolveKeepAliveSeconds.
    expect(body?.keep_alive).toBe(30);
    expect((body?.options as { num_ctx?: number })?.num_ctx).toBe(32768);
    expect((body?.options as { num_gpu?: number })?.num_gpu).toBe(999);
  });
});

describe('POST /api/ollama/unload', () => {
  it('evicts a single model with keep_alive: 0 when one is named in the body', async () => {
    fetchMock.mockResolvedValue(new Response('', { status: 200 }));

    const res = await request(makeApp()).post('/api/ollama/unload').send({ model: 'llama3.1:8b' });

    expect(res.status).toBe(200);
    /* keep_alive: 0 is the documented Ollama idiom for "drop this model from
       VRAM now" — see keepAliveFor in analyzer/ollama-settings.ts for the equivalent on real chat
       calls. If the literal 0 changes (e.g. to "0s") the eviction stops
       being immediate, which silently breaks auto-evict-before-TTS. */
    const genCalls = fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/api/generate'));
    expect(genCalls).toHaveLength(1);
    const body = JSON.parse(genCalls[0][1].body);
    expect(body.model).toBe('llama3.1:8b');
    expect(body.keep_alive).toBe(0);
    expect(body.prompt).toBe('');
  });

  it('with no model, evicts EVERY resident model reported by /api/ps', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (String(url).endsWith('/api/tags')) {
        return Promise.resolve(new Response(JSON.stringify({ models: [] }), { status: 200 }));
      }
      if (String(url).endsWith('/api/ps')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ models: [{ name: 'qwen3.5:4b' }, { name: 'llama3.1:8b' }] }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response('', { status: 200 })); // /api/generate
    });

    const res = await request(makeApp()).post('/api/ollama/unload');

    expect(res.status).toBe(200);
    const evicted = fetchMock.mock.calls
      .filter((c) => String(c[0]).endsWith('/api/generate'))
      .map((c) => JSON.parse(c[1].body).model);
    expect(evicted.sort()).toEqual(['llama3.1:8b', 'qwen3.5:4b']);
  });

  it('returns the upstream error when an explicit model eviction fails', async () => {
    fetchMock.mockRejectedValue(
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      }),
    );
    const res = await request(makeApp()).post('/api/ollama/unload').send({ model: 'qwen3.5:4b' });
    expect(res.status).toBe(503);
    expect(res.body.status).toBe('error');
    /* #3702: the upstream failure is an undici rejection (no fs shape), so the seam wrapped
       around it in the route passes the message through unchanged. */
    expect(res.body.error).toBe('fetch failed');
  });

  it('unloadResidentOllama() with no targets evicts EVERY resident with keep_alive: 0', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/api/ps')) {
        return new Response(JSON.stringify({ models: [{ name: 'qwen3.5:9b' }, { name: 'llama3.1:8b' }] }), { status: 200 });
      }
      return new Response('', { status: 200 }); // /api/tags + the /api/generate unload calls
    });
    const { unloadResidentOllama } = await import('./ollama-health.js');
    const evicted = await unloadResidentOllama();
    expect(evicted.sort()).toEqual(['llama3.1:8b', 'qwen3.5:9b']);
  });

  it('verifyOllamaEvicted() resolves true once /api/ps no longer lists a resident', async () => {
    let psProbes = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/api/ps')) {
        psProbes += 1;
        const models = psProbes === 1 ? [{ name: 'qwen3.5:9b' }] : []; // gone on the 2nd ps probe
        return new Response(JSON.stringify({ models }), { status: 200 });
      }
      return new Response(JSON.stringify({ models: [] }), { status: 200 }); // /api/tags
    });
    const { verifyOllamaEvicted } = await import('./ollama-health.js');
    await expect(verifyOllamaEvicted({ retries: 3, delayMs: 1 })).resolves.toBe(true);
  });
});

/* ============================================================
 * Plan 61 — install / pull / refresh
 * ============================================================ */

describe('GET /api/ollama/detect', () => {
  it('returns installed:true with the version when ollama is on PATH', async () => {
    setOllamaBootstraps({
      install: new InstallBootstrap({
        getPlatform: () => 'darwin',
        detectOllama: () => Promise.resolve('ollama version 0.5.4'),
      }),
    });
    const res = await request(makeApp()).get('/api/ollama/detect');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      installed: true,
      version: 'ollama version 0.5.4',
      canInstall: true,
    });
  });

  it('returns installed:false on linux when the server is stopped (#6138)', async () => {
    setOllamaBootstraps({
      install: new InstallBootstrap({
        getPlatform: () => 'linux',
        /* What `ollama -v` printed, with exit 0, while no server answered. */
        detectOllama: () =>
          Promise.resolve('Warning: could not connect to a running Ollama instance'),
        probeOllama: () => Promise.resolve(null),
      }),
    });
    const res = await request(makeApp()).get('/api/ollama/detect');
    expect(res.body).toEqual({ installed: false, version: null, canInstall: false });
  });

  it('returns installed:false when ollama is missing', async () => {
    setOllamaBootstraps({
      install: new InstallBootstrap({
        getPlatform: () => 'darwin',
        detectOllama: () => Promise.resolve(null),
        probeOllama: () => Promise.resolve(null),
      }),
    });
    const res = await request(makeApp()).get('/api/ollama/detect');
    expect(res.body).toEqual({ installed: false, version: null, canInstall: true });
  });
});

describe('POST /api/ollama/install', () => {
  it('answers 409 manual_install on linux and creates no job (#6138)', async () => {
    const httpFn = vi.fn();
    const spawnFn = vi.fn();
    const detectOllama = vi.fn(() => Promise.resolve(null));
    const install = new InstallBootstrap({
      getPlatform: () => 'linux',
      httpFn,
      spawnFn,
      detectOllama,
    });
    setOllamaBootstraps({ install });
    const res = await request(makeApp()).post('/api/ollama/install');
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error:
        "Castwright can't install Ollama on Linux. Install it with Ollama's own command, then check again.",
      code: 'manual_install',
    });
    expect(install.getActiveJob()).toBeNull();
    expect(detectOllama).not.toHaveBeenCalled();
    expect(httpFn).not.toHaveBeenCalled();
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('starts a job and returns 202 with the initial snapshot', async () => {
    setOllamaBootstraps({
      install: new InstallBootstrap({
        getPlatform: () => 'darwin',
        detectOllama: () => Promise.resolve('ollama version 0.5.4'),
      }),
    });
    const res = await request(makeApp()).post('/api/ollama/install');
    expect(res.status).toBe(202);
    expect(res.body.id).toBeTruthy();
    expect(['detecting', 'installed']).toContain(res.body.status);
  });

  it('GET /api/ollama/install/:id returns 404 for unknown id', async () => {
    setOllamaBootstraps({ install: new InstallBootstrap() });
    const res = await request(makeApp()).get('/api/ollama/install/does-not-exist');
    expect(res.status).toBe(404);
  });

  it('GET /api/ollama/install/:id returns the job snapshot for a real id', async () => {
    setOllamaBootstraps({
      install: new InstallBootstrap({
        getPlatform: () => 'darwin',
        detectOllama: () => Promise.resolve('ollama version 0.5.4'),
      }),
    });
    const post = await request(makeApp()).post('/api/ollama/install');
    const id = post.body.id;
    /* short-circuit means it might already be installed */
    await new Promise((r) => setImmediate(r));
    const get = await request(makeApp()).get(`/api/ollama/install/${id}`);
    expect(get.status).toBe(200);
    expect(get.body.id).toBe(id);
  });
});

describe('POST /api/ollama/pull', () => {
  it('400s on missing model body', async () => {
    setOllamaBootstraps({ pull: new PullBootstrap() });
    const res = await request(makeApp())
      .post('/api/ollama/pull')
      .send({})
      .set('Content-Type', 'application/json');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/model/);
  });

  it('400s on non-allowlisted model tag', async () => {
    setOllamaBootstraps({ pull: new PullBootstrap() });
    const res = await request(makeApp())
      .post('/api/ollama/pull')
      .send({ model: 'evil-narrator:13b' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/allowlist/);
  });

  it('starts a pull job and returns 202 with the initial snapshot', async () => {
    /* Stub fetch on the bootstrap so no real Ollama is needed. */
    const fakeFetch = vi.fn(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        statusText: 'OK',
        body: new ReadableStream({
          pull(controller) {
            controller.enqueue(new TextEncoder().encode('{"status":"success"}\n'));
            controller.close();
          },
        }),
        text: () => Promise.resolve(''),
      }),
    );
    setOllamaBootstraps({ pull: new PullBootstrap({ fetchFn: fakeFetch }) });
    const res = await request(makeApp())
      .post('/api/ollama/pull')
      .send({ model: 'qwen3.5:4b' });
    expect(res.status).toBe(202);
    expect(res.body.status).toBe('pulling');
    expect(res.body.model).toBe('qwen3.5:4b');
  });

  it('GET /api/ollama/pull/:id returns 404 for unknown id', async () => {
    setOllamaBootstraps({ pull: new PullBootstrap() });
    const res = await request(makeApp()).get('/api/ollama/pull/does-not-exist');
    expect(res.status).toBe(404);
  });
});

describe('POST /api/ollama/refresh', () => {
  it('returns the same envelope as GET /health when the daemon answers', async () => {
    mockOllamaProbes({
      tags: [{ name: 'qwen3.5:4b' }],
      ps: [{ name: 'qwen3.5:4b' }],
    });
    const res = await request(makeApp()).post('/api/ollama/refresh');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('reachable');
    expect(res.body.models).toEqual(['qwen3.5:4b']);
    expect(res.body.modelPulled).toBe(true);
    expect(res.body.modelResident).toBe(true);
  });

  it('returns unreachable when the daemon refuses connection', async () => {
    fetchMock.mockRejectedValue(
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      }),
    );
    const res = await request(makeApp()).post('/api/ollama/refresh');
    expect(res.body.status).toBe('unreachable');
  });
});
