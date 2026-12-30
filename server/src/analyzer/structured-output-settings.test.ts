/* End-to-end: the knob → analyzer constructor → runner → transport → wire.
   Ollama over a real local HTTP server (no fetch stub); Gemini through the
   same `@google/genai` module mock gemini.test.ts:57-63 uses. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const generateContentStream = vi.fn();
vi.mock('@google/genai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/genai')>();
  return {
    ...actual,
    GoogleGenAI: class {
      models = { generateContentStream };
    },
  };
});

const { OllamaAnalyzer } = await import('./ollama.js');
const { GeminiAnalyzer } = await import('./gemini.js');
const { geminiRateLimiter } = await import('./rate-limit.js');
const { _setUserSettingsCacheForTest, _resetUserSettingsCache } = await import('../workspace/user-settings.js');
const { AnalyzerInvalidOutputError, AnalyzerCapabilityRejectedError } = await import('./errors.js');
const { modelTestDepsFor } = await import('./model-test-deps.js');
const { runModelTest, assertAnalyzerTargetUsable } = await import('./capabilities.js');
const { DEFAULT_USER_SETTINGS } = await import('../workspace/user-settings.js');

const HANDOFF_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'handoff');
const ID = 'm_structured_output_settings';
const VALID = JSON.stringify({
  characters: [
    { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator', evidence: [{ quote: 'a' }, { quote: 'bb' }, { quote: 'ccc' }] },
  ],
});

let server: Server;
let url = '';
let bodies: Array<Record<string, unknown>> = [];
let ollamaReply = VALID;

beforeAll(async () => {
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  await mkdir(resolve(HANDOFF_ROOT, 'inbox'), { recursive: true });
  await mkdir(resolve(HANDOFF_ROOT, 'outbox'), { recursive: true });
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      /* #5801 — OllamaTransport.prepare() asks /api/show first; it is not a model call, so it is not recorded. */
      if (req.url === '/api/show') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      bodies.push(JSON.parse(raw) as Record<string, unknown>);
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write(JSON.stringify({ message: { role: 'assistant', content: ollamaReply }, done: false }) + '\n');
      res.end(JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop' }) + '\n');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  url = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});

afterAll(async () => {
  delete process.env.CASTWRIGHT_VRAM_SAMPLE;
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  for (const sub of ['inbox', 'outbox']) {
    const dir = resolve(HANDOFF_ROOT, sub);
    const names = await readdir(dir).catch(() => [] as string[]);
    await Promise.all(names.filter((n) => n.startsWith(ID)).map((n) => rm(resolve(dir, n), { force: true })));
  }
});

beforeEach(() => {
  bodies = [];
  ollamaReply = VALID;
  _setUserSettingsCacheForTest({});
  generateContentStream.mockReset();
  geminiRateLimiter._reset();
});

afterEach(() => {
  delete process.env.ANALYZER_OLLAMA_STRUCTURED_OUTPUT;
  delete process.env.ANALYZER_GEMINI_STRUCTURED_OUTPUT;
  _resetUserSettingsCache();
});

describe('analyzer.ollama.structuredOutput reaches the /api/chat body', () => {
  it('default (schema) sends the stage schema as format — today\'s request', async () => {
    await new OllamaAnalyzer({ url, model: 'qwen3.5:4b' }).runStage1Chapter(ID, 1, '# p', {});
    expect(bodies[0].format).toMatchObject({ type: 'object' });
  });
  it('json sends format "json"', async () => {
    process.env.ANALYZER_OLLAMA_STRUCTURED_OUTPUT = 'json';
    await new OllamaAnalyzer({ url, model: 'qwen3.5:4b' }).runStage1Chapter(ID, 1, '# p', {});
    expect(bodies[0].format).toBe('json');
  });
  it('off sends no format key at all', async () => {
    process.env.ANALYZER_OLLAMA_STRUCTURED_OUTPUT = 'off';
    await new OllamaAnalyzer({ url, model: 'qwen3.5:4b' }).runStage1Chapter(ID, 1, '# p', {});
    expect(bodies[0]).not.toHaveProperty('format');
  });
});

describe('analyzer.gemini.structuredOutput reaches generateContentStream config', () => {
  const stream = () =>
    (async function* () {
      yield {
        text: VALID,
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: VALID }] } }],
        usageMetadata: { promptTokenCount: 10 },
      };
    })();
  const config = () => (generateContentStream.mock.calls[0][0] as { config: Record<string, unknown> }).config;

  it('default (auto) sends responseMimeType only on a long call — today\'s request', async () => {
    generateContentStream.mockResolvedValue(stream());
    await new GeminiAnalyzer({ apiKey: 'k', model: 'gemini-3.5-flash-lite' }).runStage1Chapter(ID, 1, '# p', {});
    expect(config().responseMimeType).toBe('application/json');
    expect(config()).not.toHaveProperty('responseJsonSchema');
  });
  it('schema sends the Gemini-adapted schema (no $schema key)', async () => {
    process.env.ANALYZER_GEMINI_STRUCTURED_OUTPUT = 'schema';
    generateContentStream.mockResolvedValue(stream());
    await new GeminiAnalyzer({ apiKey: 'k', model: 'gemini-3.5-flash-lite' }).runStage1Chapter(ID, 1, '# p', {});
    expect(config().responseMimeType).toBe('application/json');
    expect(config().responseJsonSchema).toMatchObject({ type: 'object' });
    expect(config().responseJsonSchema).not.toHaveProperty('$schema');
  });
  it('off sends neither', async () => {
    process.env.ANALYZER_GEMINI_STRUCTURED_OUTPUT = 'off';
    generateContentStream.mockResolvedValue(stream());
    await new GeminiAnalyzer({ apiKey: 'k', model: 'gemini-3.5-flash-lite' }).runStage1Chapter(ID, 1, '# p', {});
    expect(config()).not.toHaveProperty('responseMimeType');
    expect(config()).not.toHaveProperty('responseJsonSchema');
  });
});

/* #6658 - the short stage-2 reply on a Gemini model goes out in schema mode unless a mode was chosen. */
describe('short stage-2 replies on Gemini (#6658)', () => {
  const UNITS = JSON.stringify({ u: [[1, 'Leave', 'oduvan']] });
  const FULL = JSON.stringify({ sentences: [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Leave.' }] });
  const MODEL = 'gemini-3.5-flash-lite';
  const reply = (text: string) =>
    generateContentStream.mockImplementation(async () =>
      (async function* () {
        yield {
          text,
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }],
          usageMetadata: { promptTokenCount: 10 },
        };
      })(),
    );
  const config = () => (generateContentStream.mock.calls[0][0] as { config: Record<string, unknown> }).config;
  const units = async (model = MODEL) => {
    reply(UNITS);
    await new GeminiAnalyzer({ apiKey: 'k', model }).runStage2ChapterUnits(ID, 1, '# p', {});
    return config();
  };
  const rejected = (level: string) => ({
    analyzerCapabilitiesByModel: {
      [MODEL]: {
        serverUrl: 'gemini',
        testedAt: '2026-09-11T10:00:00.000Z',
        control: { ok: true as const },
        structuredOutput: { schema: { [level]: 'rejected' as const } },
        reasoning: {},
      },
    },
  });

  it('sends the adapted schema by default', async () => {
    const sent = await units();
    expect(sent.responseMimeType).toBe('application/json');
    expect(sent.responseJsonSchema).toMatchObject({ type: 'object', properties: { u: { type: 'array' } } });
    expect(sent.responseJsonSchema).not.toHaveProperty('$schema');
  });

  it('leaves the long stage-2 call in json', async () => {
    reply(FULL);
    await new GeminiAnalyzer({ apiKey: 'k', model: MODEL }).runStage2Chapter(ID, 1, '# p', {});
    expect(config().responseMimeType).toBe('application/json');
    expect(config()).not.toHaveProperty('responseJsonSchema');
  });

  it('leaves a Gemma model in json', async () => {
    const sent = await units('gemma-4-31b-it');
    expect(sent.responseMimeType).toBe('application/json');
    expect(sent).not.toHaveProperty('responseJsonSchema');
  });

  it.each(['json', 'off'])('honours %s set in the environment', async (mode) => {
    process.env.ANALYZER_GEMINI_STRUCTURED_OUTPUT = mode;
    const sent = await units();
    expect(sent).not.toHaveProperty('responseJsonSchema');
    expect(sent.responseMimeType).toBe(mode === 'json' ? 'application/json' : undefined);
  });

  it.each(['json', 'off'])('honours %s saved as an override', async (mode) => {
    _setUserSettingsCacheForTest({ configOverrides: { 'analyzer.gemini.structuredOutput': mode } });
    const sent = await units();
    expect(sent).not.toHaveProperty('responseJsonSchema');
    expect(sent.responseMimeType).toBe(mode === 'json' ? 'application/json' : undefined);
  });

  it('falls back to json when schema was recorded rejected at the level in use', async () => {
    _setUserSettingsCacheForTest(rejected('model-default'));
    const sent = await units();
    expect(sent.responseMimeType).toBe('application/json');
    expect(sent).not.toHaveProperty('responseJsonSchema');
  });

  it('keeps schema when the rejection was recorded at another level', async () => {
    _setUserSettingsCacheForTest(rejected('high'));
    expect(await units()).toHaveProperty('responseJsonSchema');
  });

  it('names schema in the invalid-output error of a short call, json in a long one', async () => {
    reply('not json');
    const analyzer = new GeminiAnalyzer({ apiKey: 'k', model: MODEL });
    const short = await analyzer.runStage2ChapterUnits(ID, 1, '# p', {}).catch((e: unknown) => e);
    expect(short).toBeInstanceOf(AnalyzerInvalidOutputError);
    expect(short).toMatchObject({ structuredOutputMode: 'schema' });
    const long = await analyzer.runStage2Chapter(ID, 1, '# p', {}).catch((e: unknown) => e);
    expect(long).toMatchObject({ structuredOutputMode: 'json' });
  });

  it('treats auto set by hand like the unset default', async () => {
    process.env.ANALYZER_GEMINI_STRUCTURED_OUTPUT = 'auto';
    expect(await units()).toHaveProperty('responseJsonSchema');
    generateContentStream.mockReset();
    reply(FULL);
    await new GeminiAnalyzer({ apiKey: 'k', model: MODEL }).runStage2Chapter(ID, 1, '# p', {});
    expect(config().responseMimeType).toBe('application/json');
    expect(config()).not.toHaveProperty('responseJsonSchema');
  });

  it('a normal Test probes both modes; a refused schema keeps short replies on json, and the next Test probes it again', async () => {
    process.env.GEMINI_API_KEY = 'k';
    try {
      generateContentStream.mockImplementation(async (req: { config: Record<string, unknown> }) => {
        if (req.config.responseJsonSchema) throw Object.assign(new Error('schema refused'), { status: 400 });
        return (async function* () {
          yield {
            text: '{"ok": true}',
            candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"ok": true}' }] } }],
            usageMetadata: { promptTokenCount: 10 },
          };
        })();
      });
      const test = () => runModelTest({ modelId: MODEL, scope: 'configured' }, modelTestDepsFor(MODEL, DEFAULT_USER_SETTINGS));
      const record = await test();
      expect(record.structuredOutput).toEqual({ json: { 'model-default': 'accepted' }, schema: { 'model-default': 'rejected' } });
      _setUserSettingsCacheForTest({ analyzerCapabilitiesByModel: { [MODEL]: record as never } });
      generateContentStream.mockReset();
      expect(await units()).not.toHaveProperty('responseJsonSchema');
      expect(modelTestDepsFor(MODEL, DEFAULT_USER_SETTINGS).shortReplyMode).toBe('schema');
    } finally {
      delete process.env.GEMINI_API_KEY;
    }
  });

  it('refuses a run before it starts when json was recorded rejected, as before', () => {
    const settings = {
      ...DEFAULT_USER_SETTINGS,
      analyzerCapabilitiesByModel: {
        [MODEL]: {
          serverUrl: 'gemini',
          testedAt: '2026-09-11T10:00:00.000Z',
          control: { ok: true as const },
          structuredOutput: { json: { 'model-default': 'rejected' as const } },
          reasoning: {},
        },
      },
    };
    expect(() => assertAnalyzerTargetUsable({ modelId: MODEL, source: 'settings', engine: 'gemini' }, settings)).toThrow(AnalyzerCapabilityRejectedError);
  });

  it("does not change Ollama's short call", async () => {
    process.env.ANALYZER_OLLAMA_STRUCTURED_OUTPUT = 'json';
    ollamaReply = UNITS;
    await new OllamaAnalyzer({ url, model: 'qwen3.5:4b' }).runStage2ChapterUnits(ID, 1, '# p', {});
    expect(bodies[0].format).toBe('json');
  });
});
