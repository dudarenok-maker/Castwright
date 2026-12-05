import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { FS_FAILURE_REQUEST_ERROR } from '../workspace/file-lock.js';
import { AnalysisAbortedError, AnalyzerEndpointMissingError, AnalyzerKeyOriginError } from '../analyzer/errors.js';

const h = vi.hoisted(() => ({
  buildAnalyzerCatalog: vi.fn(),
  previewEndpointModels: vi.fn(),
  modelTestDepsFor: vi.fn(),
  runModelTest: vi.fn(),
  writeAnalyzerCapabilityRecord: vi.fn(),
  readUserSettings: vi.fn(),
}));

vi.mock('../analyzer/catalog/analyzer-catalog.js', () => ({
  buildAnalyzerCatalog: h.buildAnalyzerCatalog,
  previewEndpointModels: h.previewEndpointModels,
}));
vi.mock('../analyzer/model-test-deps.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../analyzer/model-test-deps.js')>()),
  modelTestDepsFor: h.modelTestDepsFor,
}));
vi.mock('../analyzer/capabilities.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../analyzer/capabilities.js')>()),
  runModelTest: h.runModelTest,
}));
vi.mock('../workspace/user-settings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../workspace/user-settings.js')>()),
  readUserSettings: h.readUserSettings,
  writeAnalyzerCapabilityRecord: h.writeAnalyzerCapabilityRecord,
}));

const { testMarks, testReleases } = vi.hoisted(() => ({ testMarks: [] as string[][], testReleases: { count: 0 } }));

vi.mock('../analyzer/analyzer-concurrency.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../analyzer/analyzer-concurrency.js')>();
  return {
    ...actual,
    markEndpointRunActive: (ids: readonly string[]) => {
      testMarks.push([...ids]);
      const release = actual.markEndpointRunActive(ids);
      return () => {
        testReleases.count += 1;
        release();
      };
    },
  };
});

const { analyzerModelsRouter } = await import('./analyzer-models.js');
const { isEndpointBusy, _resetEndpointBusyForTest } = await import('../analyzer/analyzer-concurrency.js');
const { DEFAULT_USER_SETTINGS } = await import('../workspace/user-settings.js');
const { ModelTestControlFailedError, ModelTestInconclusiveError } = await import('../analyzer/capabilities.js');
const { ENDPOINT_404_BASE_URL_HINT } = await import('../analyzer/errors.js');

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/analyzer', analyzerModelsRouter);
  return app;
}

const RECORD = {
  serverUrl: 'http://127.0.0.1:8080/v1',
  testedAt: '2026-09-11T10:00:00.000Z',
  control: { ok: true },
  structuredOutput: { schema: { 'model-default': 'ignored' } },
  reasoning: {},
};

beforeEach(() => {
  for (const fn of Object.values(h)) fn.mockReset();
  h.readUserSettings.mockResolvedValue({
    ...DEFAULT_USER_SETTINGS,
    analyzerEndpoints: [],
    analyzerEndpointKeys: { lab: { origin: 'http://127.0.0.1:8080', key: 'sk-stored' } },
  });
});

describe('GET /api/analyzer/models', () => {
  it('passes refresh=1 through and returns the catalog', async () => {
    h.buildAnalyzerCatalog.mockResolvedValue({ groups: [] });
    const res = await request(makeApp()).get('/api/analyzer/models?refresh=1');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ groups: [] });
    expect(h.buildAnalyzerCatalog).toHaveBeenCalledWith({ refresh: true });
  });

  it('defaults refresh to false', async () => {
    h.buildAnalyzerCatalog.mockResolvedValue({ groups: [] });
    await request(makeApp()).get('/api/analyzer/models');
    expect(h.buildAnalyzerCatalog).toHaveBeenCalledWith({ refresh: false });
  });

  it('logs a catalog failure without a saved secret (P22)', async () => {
    process.env.GEMINI_API_KEY = 'gk-route-secret-0001';
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      h.buildAnalyzerCatalog.mockRejectedValue(new Error('boom gk-route-secret-0001'));
      const res = await request(makeApp()).get('/api/analyzer/models');
      expect(res.status).toBe(500);
      const logged = error.mock.calls.flat().map(String).join('\n');
      expect(logged).toContain('[redacted]');
      expect(logged).not.toContain('gk-route-secret-0001');
    } finally {
      error.mockRestore();
      delete process.env.GEMINI_API_KEY;
    }
  });
});

describe('POST /api/analyzer/models/test', () => {
  it('runs the test, persists the record and returns it', async () => {
    const deps = { transport: {} };
    h.modelTestDepsFor.mockReturnValue(deps);
    h.runModelTest.mockResolvedValue(RECORD);
    const res = await request(makeApp()).post('/api/analyzer/models/test').send({ modelId: 'openai:lab::m', scope: 'all' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(RECORD);
    expect(h.runModelTest).toHaveBeenCalledWith(
      { modelId: 'openai:lab::m', scope: 'all' },
      expect.objectContaining({ transport: deps.transport, signal: expect.any(AbortSignal) }),
    );
    expect(h.writeAnalyzerCapabilityRecord).toHaveBeenCalledWith('openai:lab::m', RECORD, expect.any(Function));
  });

  it('writes an Ollama Test under the canonical tag and merges into either tag form (N7)', async () => {
    h.modelTestDepsFor.mockReturnValue({ transport: {} });
    h.runModelTest.mockResolvedValue(RECORD);
    const res = await request(makeApp()).post('/api/analyzer/models/test').send({ modelId: 'qwen3:latest', scope: 'configured' });
    expect(res.status).toBe(200);
    expect(h.writeAnalyzerCapabilityRecord).toHaveBeenCalledWith('qwen3', RECORD, expect.any(Function));
    const sameModel = h.writeAnalyzerCapabilityRecord.mock.calls[0][2] as (savedKey: string) => boolean;
    expect(sameModel('qwen3:latest')).toBe(true);
    expect(sameModel('qwen3')).toBe(true);
    expect(sameModel('llama3')).toBe(false);
  });

  it('400 on a bad scope', async () => {
    const res = await request(makeApp()).post('/api/analyzer/models/test').send({ modelId: 'm', scope: 'everything' });
    expect(res.status).toBe(400);
  });

  it('404 analyzer-endpoint-missing for a deleted endpoint', async () => {
    h.modelTestDepsFor.mockImplementation(() => {
      throw new AnalyzerEndpointMissingError('gone', 'settings');
    });
    const res = await request(makeApp()).post('/api/analyzer/models/test').send({ modelId: 'openai:gone::m', scope: 'configured' });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('analyzer-endpoint-missing');
    expect(isEndpointBusy('gone')).toBe(false);
  });

  it('401 auth for a key bound to another host', async () => {
    h.modelTestDepsFor.mockImplementation(() => {
      throw new AnalyzerKeyOriginError('lab', 'Lab');
    });
    const res = await request(makeApp()).post('/api/analyzer/models/test').send({ modelId: 'openai:lab::m', scope: 'configured' });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('auth');
  });

  it('a failed control answers 502 outcome failed and keeps the previous record (nothing written)', async () => {
    h.modelTestDepsFor.mockReturnValue({});
    h.runModelTest.mockRejectedValue(new ModelTestControlFailedError('openai:lab::m', 'HTTP 503 loading model.'));
    const res = await request(makeApp()).post('/api/analyzer/models/test').send({ modelId: 'openai:lab::m', scope: 'configured' });
    expect(res.status).toBe(502);
    expect(res.body.outcome).toBe('failed');
    expect(res.body.error).toContain('control request');
    expect(h.writeAnalyzerCapabilityRecord).not.toHaveBeenCalled();
  });

  it('a failed control with a long model id and a long excerpt keeps the Base URL hint and the closing sentence whole (S3)', async () => {
    h.modelTestDepsFor.mockReturnValue({});
    const modelId = `openai:lab::${'m'.repeat(600)}`;
    h.runModelTest.mockRejectedValue(new ModelTestControlFailedError(modelId, `${'x'.repeat(500)} ${ENDPOINT_404_BASE_URL_HINT}`));
    const res = await request(makeApp()).post('/api/analyzer/models/test').send({ modelId: 'openai:lab::m', scope: 'configured' });
    expect(res.status).toBe(502);
    expect(res.body.error).toContain(ENDPOINT_404_BASE_URL_HINT);
    expect(res.body.error.endsWith('Nothing was recorded; any earlier test result is kept.')).toBe(true);
  });

  it('an inconclusive step answers 502 outcome inconclusive and writes nothing', async () => {
    h.modelTestDepsFor.mockReturnValue({});
    h.runModelTest.mockRejectedValue(new ModelTestInconclusiveError('openai:lab::m', 'schema', 'finish=length', { rerunHelps: false }));
    const res = await request(makeApp()).post('/api/analyzer/models/test').send({ modelId: 'openai:lab::m', scope: 'configured' });
    expect(res.status).toBe(502);
    expect(res.body.error).toContain('The Test sends the same request every time (temperature 0), so running it again is unlikely to change this.');
    expect(res.body.error).not.toContain('Run the test again');
    expect(res.body.outcome).toBe('inconclusive');
    expect(h.writeAnalyzerCapabilityRecord).not.toHaveBeenCalled();
  });

  it('a 502 never returns a saved key the provider echoed (P22)', async () => {
    h.modelTestDepsFor.mockReturnValue({});
    h.runModelTest.mockRejectedValue(new Error('upstream rejected Bearer sk-stored'));
    const res = await request(makeApp()).post('/api/analyzer/models/test').send({ modelId: 'openai:lab::m', scope: 'configured' });
    expect(res.status).toBe(502);
    expect(res.body.error).toContain('[redacted]');
    expect(res.body.error).not.toContain('sk-stored');
  });

  it('a node fs failure writing the capability record (the settings file write) answers the curated sentence (#3702)', async () => {
    h.modelTestDepsFor.mockReturnValue({});
    const fsErr = Object.assign(
      new Error("EPERM: operation not permitted, rename 'C:\\Users\\someone\\castwright-workspace\\x' -> 'y'"),
      { code: 'EPERM', syscall: 'rename', path: 'C:\\Users\\someone\\castwright-workspace\\x' },
    );
    h.runModelTest.mockResolvedValue(RECORD);
    h.writeAnalyzerCapabilityRecord.mockRejectedValueOnce(fsErr);
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(makeApp()).post('/api/analyzer/models/test').send({ modelId: 'openai:lab::m', scope: 'configured' });
    quiet.mockRestore();
    expect(res.status).toBe(502);
    expect(res.body.error).toBe(FS_FAILURE_REQUEST_ERROR);
    expect(JSON.stringify(res.body)).not.toContain('someone');
  });

  it('a client that disconnects aborts the running test, and nothing is written', async () => {
    h.modelTestDepsFor.mockReturnValue({ transport: {} });
    let seenSignal: AbortSignal | undefined;
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    h.runModelTest.mockImplementation((_input: unknown, d: { signal: AbortSignal }) => {
      seenSignal = d.signal;
      started();
      return new Promise((_resolve, reject) => d.signal.addEventListener('abort', () => reject(new AnalysisAbortedError('cancelled'))));
    });
    const server = makeApp().listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', () => r()));
    try {
      const { port } = server.address() as AddressInfo;
      const body = JSON.stringify({ modelId: 'openai:lab::m', scope: 'configured' });
      const clientReq = httpRequest({
        host: '127.0.0.1',
        port,
        path: '/api/analyzer/models/test',
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      });
      clientReq.on('error', () => {});
      clientReq.end(body);
      await running;
      clientReq.destroy();
      await vi.waitFor(() => expect(seenSignal?.aborted).toBe(true));
      await new Promise((r) => setImmediate(r));
      expect(h.writeAnalyzerCapabilityRecord).not.toHaveBeenCalled();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('#3084 P1 — a Test holds its endpoint busy for the whole ladder and releases it after', async () => {
    const busyDuringRun: boolean[] = [];
    h.modelTestDepsFor.mockReturnValue({ transport: {} });
    h.runModelTest.mockImplementation(async () => {
      busyDuringRun.push(isEndpointBusy('lab'));
      return RECORD;
    });
    testMarks.length = 0;
    testReleases.count = 0;
    const res = await request(makeApp()).post('/api/analyzer/models/test').send({ modelId: 'openai:lab::m', scope: 'configured' });
    expect(res.status).toBe(200);
    expect(testMarks).toEqual([['lab']]);
    expect(busyDuringRun).toEqual([true]);
    expect(testReleases.count).toBe(1);
    expect(isEndpointBusy('lab')).toBe(false);
  });

  it('#3084 P1 — a failed Test releases the mark, and a Gemini model marks nothing', async () => {
    h.modelTestDepsFor.mockReturnValue({ transport: {} });
    h.runModelTest.mockRejectedValue(new ModelTestControlFailedError('openai:lab::m', 'HTTP 503 loading model.'));
    testMarks.length = 0;
    testReleases.count = 0;
    await request(makeApp()).post('/api/analyzer/models/test').send({ modelId: 'openai:lab::m', scope: 'configured' });
    expect(testMarks).toEqual([['lab']]);
    expect(testReleases.count).toBe(1);
    expect(isEndpointBusy('lab')).toBe(false);
    h.runModelTest.mockResolvedValue(RECORD);
    testMarks.length = 0;
    await request(makeApp()).post('/api/analyzer/models/test').send({ modelId: 'gemini-3.6-flash', scope: 'configured' });
    expect(testMarks).toEqual([[]]);
    _resetEndpointBusyForTest(); // imported beside isEndpointBusy
  });
});

describe('POST /api/analyzer/models/preview', () => {
  it('uses the stored key only when its origin matches the previewed base URL', async () => {
    h.previewEndpointModels.mockResolvedValue({ status: 'ok', models: [] });
    await request(makeApp()).post('/api/analyzer/models/preview').send({ baseUrl: 'http://127.0.0.1:8080/v1', endpointId: 'lab' });
    expect(h.previewEndpointModels).toHaveBeenLastCalledWith({ baseUrl: 'http://127.0.0.1:8080/v1', apiKey: 'sk-stored' });
    await request(makeApp()).post('/api/analyzer/models/preview').send({ baseUrl: 'http://10.0.0.5:8080/v1', endpointId: 'lab' });
    expect(h.previewEndpointModels).toHaveBeenLastCalledWith({ baseUrl: 'http://10.0.0.5:8080/v1', apiKey: null });
  });

  it('a typed key wins and is never echoed back', async () => {
    h.previewEndpointModels.mockResolvedValue({ status: 'ok', models: [{ model: 'm', contextTokens: 8192 }], suggestedContextTokens: 8192 });
    const res = await request(makeApp()).post('/api/analyzer/models/preview').send({ baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-typed' });
    expect(h.previewEndpointModels).toHaveBeenLastCalledWith({ baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-typed' });
    expect(JSON.stringify(res.body)).not.toContain('sk-typed');
  });
});
