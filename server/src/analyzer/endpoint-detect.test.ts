import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { detectServedContext, propsUrl } from './endpoint-detect.js';

let server: Server | undefined;
let seen: Array<{ url: string; auth: string | undefined }> = [];

async function upstream(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  seen = [];
  server = createServer((req, res) => {
    seen.push({ url: req.url ?? '', auth: req.headers.authorization });
    handler(req, res);
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  return `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
}

afterEach(async () => {
  if (!server) return;
  server.closeAllConnections();
  await new Promise<void>((r) => server!.close(() => r()));
  server = undefined;
});

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

describe('detectServedContext (#3084 decision 3b)', () => {
  it('reads default_generation_settings.n_ctx from the server-root /props, never n_ctx_train', async () => {
    const origin = await upstream((_req, res) =>
      json(res, 200, { n_ctx_train: 262144, default_generation_settings: { n_ctx: 32768 } }),
    );
    const r = await detectServedContext({ baseUrl: `${origin}/v1`, flavor: 'llama.cpp', apiKey: null });
    expect(r).toEqual({ ok: true, contextTokens: 32768, source: 'llama.cpp /props' });
    expect(seen).toEqual([{ url: '/props', auth: undefined }]);
  });

  /* #4980 — router-mode llama-server answers GET /props with role "router" and n_ctx 0, and loads a
     model only for GET /props?model=<model>. */
  const routerProps = (req: IncomingMessage, res: ServerResponse) =>
    req.url?.includes('model=')
      ? json(res, 200, { role: 'model', default_generation_settings: { n_ctx: 16384 } })
      : json(res, 200, { role: 'router', default_generation_settings: { n_ctx: 0 } });

  it('a server without /props (404) says Detect reads llama.cpp /props and to type the size by hand, keeping upstreamStatus (#4980)', async () => {
    const origin = await upstream((_req, res) => json(res, 404, { error: 'nope' }));
    const r = await detectServedContext({ baseUrl: `${origin}/v1`, flavor: 'llama.cpp', apiKey: null });
    expect(r).toMatchObject({ ok: false, upstreamStatus: 404 });
    const error = (r as { error: string }).error;
    expect(error).toContain('/props returned 404');
    expect(error).toMatch(/Detect reads llama\.cpp's \/props.*other servers do not have.*type the context size/s);
  });

  it('a 200 /props without n_ctx that is not the router case gives the same advice (#4980)', async () => {
    const origin = await upstream((_req, res) => json(res, 200, { error: 'Unexpected endpoint or method. (GET /props)' }));
    const r = await detectServedContext({ baseUrl: `${origin}/v1`, flavor: 'llama.cpp', apiKey: null });
    expect(r).toMatchObject({ ok: false });
    expect((r as { error: string }).error).toMatch(/did not report default_generation_settings\.n_ctx.*type the context size/s);
  });

  it('llama.cpp router, no model named: fails saying a model must be chosen first, asking nothing but /props (#4980)', async () => {
    const origin = await upstream(routerProps);
    const r = await detectServedContext({ baseUrl: `${origin}/v1`, flavor: 'llama.cpp', apiKey: null });
    expect(r).toMatchObject({ ok: false, code: 'model-required' });
    expect((r as { error: string }).error).toMatch(/several models.*choose a model/i);
    expect(seen.map((s) => s.url)).toEqual(['/props']);
  });

  it('llama.cpp router, model named but the load not confirmed: asks for confirmation and loads nothing (#4980)', async () => {
    const origin = await upstream(routerProps);
    const r = await detectServedContext({ baseUrl: `${origin}/v1`, flavor: 'llama.cpp', model: 'testmodel', apiKey: null });
    expect(r).toMatchObject({ ok: false, code: 'model-load-confirmation-required' });
    expect(seen.map((s) => s.url)).toEqual(['/props']);
  });

  it('llama.cpp router, model named and the load confirmed: retries once with ?model= and returns that context (#4980)', async () => {
    const origin = await upstream(routerProps);
    const r = await detectServedContext({ baseUrl: `${origin}/v1`, flavor: 'llama.cpp', model: 'testmodel', allowModelLoad: true, apiKey: null });
    expect(r).toEqual({ ok: true, contextTokens: 16384, source: 'llama.cpp /props' });
    expect(seen.map((s) => s.url)).toEqual(['/props', '/props?model=testmodel']);
  });

  it('llama.cpp single-model server naming a model is untouched: one /props, no confirmation (#4980)', async () => {
    const origin = await upstream((_req, res) => json(res, 200, { default_generation_settings: { n_ctx: 8192 } }));
    const r = await detectServedContext({ baseUrl: `${origin}/v1`, flavor: 'llama.cpp', model: 'x', apiKey: null });
    expect(r).toEqual({ ok: true, contextTokens: 8192, source: 'llama.cpp /props' });
    expect(seen.map((s) => s.url)).toEqual(['/props']);
  });

  it.each([
    ['https://host/llm/v1', 'https://host/llm/props'],
    ['https://host/llm/v1/', 'https://host/llm/props'],
    ['https://host/llm', 'https://host/llm/props'],
    ['http://127.0.0.1:8080/v1', 'http://127.0.0.1:8080/props'],
    ['http://127.0.0.1:8080', 'http://127.0.0.1:8080/props'],
  ])('builds props relative to the base URL with a trailing /v1 removed (P25): %s → %s', (base, expected) => {
    expect(propsUrl(base).href).toBe(expected);
  });

  it('keeps a reverse-proxy path prefix on the wire (P25)', async () => {
    const origin = await upstream((_req, res) => json(res, 200, { default_generation_settings: { n_ctx: 8192 } }));
    const r = await detectServedContext({ baseUrl: `${origin}/llm/v1`, flavor: 'llama.cpp', apiKey: null });
    expect(r).toEqual({ ok: true, contextTokens: 8192, source: 'llama.cpp /props' });
    expect(seen).toEqual([{ url: '/llm/props', auth: undefined }]);
  });

  it('llama-swap passes the model as a query parameter and sends the key as a Bearer token', async () => {
    const origin = await upstream((_req, res) => json(res, 200, { default_generation_settings: { n_ctx: 65536 } }));
    const r = await detectServedContext({ baseUrl: `${origin}/v1`, flavor: 'llama-swap', model: 'qwen3:30b', apiKey: 'sk-detect-1234' });
    expect(r).toEqual({ ok: true, contextTokens: 65536, source: 'llama-swap /props' });
    expect(new URL(seen[0].url, 'http://x').pathname).toBe('/props');
    expect(new URL(seen[0].url, 'http://x').searchParams.get('model')).toBe('qwen3:30b');
    expect(seen[0].auth).toBe('Bearer sk-detect-1234');
  });

  it('reports an upstream HTTP error with its status', async () => {
    const origin = await upstream((_req, res) => json(res, 401, { error: 'bad key' }));
    const r = await detectServedContext({ baseUrl: origin, flavor: 'llama.cpp', apiKey: null });
    expect(r).toMatchObject({ ok: false, upstreamStatus: 401 });
  });

  it('refuses a response without a positive integer n_ctx', async () => {
    const origin = await upstream((_req, res) => json(res, 200, { n_ctx_train: 262144 }));
    const r = await detectServedContext({ baseUrl: origin, flavor: 'llama.cpp', apiKey: null });
    expect(r).toMatchObject({ ok: false });
    expect((r as { error: string }).error).toContain('default_generation_settings.n_ctx');
  });

  it('reports an unreachable server', async () => {
    const origin = await upstream((_req, res) => json(res, 200, {}));
    server!.closeAllConnections();
    await new Promise<void>((r) => server!.close(() => r()));
    server = undefined;
    const r = await detectServedContext({ baseUrl: origin, flavor: 'llama.cpp', apiKey: null });
    expect(r).toMatchObject({ ok: false });
    expect((r as { error: string }).error).toContain('Could not reach');
  });
});
