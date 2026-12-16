/* #3084 P23 — PUT /api/config refuses an endpoint model id for the phase-model
   knobs until PR 3d. Real express + supertest over a temp workspace, the same
   harness shape as routes/user-settings.test.ts. */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

let workspaceRoot: string;
let app: Express;
let settings: typeof import('../workspace/user-settings.js');

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-config-endpoint-ids-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  delete process.env.ANALYZER_PHASE0_MODEL;
  delete process.env.ANALYZER_PHASE1_MODEL;
  const [{ configRouter }, s] = await Promise.all([import('./config.js'), import('../workspace/user-settings.js')]);
  settings = s;
  settings._resetUserSettingsCache();
  app = express();
  app.use(express.json());
  app.use('/api/config', configRouter);
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  settings._resetUserSettingsCache();
});

describe('PUT /api/config — phase-model overrides (#3084 PR 3d)', () => {
  it.each(['analyzer.phase0.model', 'analyzer.phase1.model'])(
    'accepts an endpoint model id for %s and saves it',
    async (key) => {
      const res = await request(app).put('/api/config').send({ [key]: 'openai:lab::qwen3:30b' });
      expect(res.status).toBe(200);
      expect(res.body.applied).toEqual([key]);
      expect((await settings.readUserSettings()).configOverrides[key]).toBe('openai:lab::qwen3:30b');
    },
  );

  /* 3a's row, kept verbatim: analyzer.ollama.model is never lifted. */
  it('refuses an endpoint model id for analyzer.ollama.model and writes nothing', async () => {
    const res = await request(app).put('/api/config').send({ 'analyzer.ollama.model': 'openai:lab::qwen3:30b' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('analyzer.ollama.model: An OpenAI-compatible endpoint model cannot be used here: this setting is the Ollama model tag.');
    expect((await settings.readUserSettings()).configOverrides['analyzer.ollama.model']).toBeUndefined();
  });

  /* 3d.4a row 7 (#3707): the tag goes through the one PERMANENTLY refused knob —
     a plain Ollama tag is not an endpoint id, so it still saves; a broadened
     isEndpointId (v.includes(':')) refuses it here and this case goes red. */
  it('still saves an Ollama tag that starts with openai:', async () => {
    const res = await request(app).put('/api/config').send({ 'analyzer.ollama.model': 'openai:latest' });
    expect(res.status).toBe(200);
    expect(res.body.applied).toEqual(['analyzer.ollama.model']);
    expect((await settings.readUserSettings()).configOverrides['analyzer.ollama.model']).toBe('openai:latest');
  });
});
