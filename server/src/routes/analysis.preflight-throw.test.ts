/* #5202 — both analysis POSTs call `preflightTargets` for the digest read after the SSE headers
   are flushed and the keep-alive timer is running. A throw there must still end the stream with a
   coded `error` frame and clear the timer. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { putManuscript, removeManuscript, type ChapterHint } from '../store/manuscripts.js';
import { _resetUserSettingsCache, _setUserSettingsCacheForTest } from '../workspace/user-settings.js';

const { preflightThrow } = vi.hoisted(() => ({ preflightThrow: { on: false } }));

vi.mock('../analyzer/preflight.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../analyzer/preflight.js')>();
  return {
    ...actual,
    preflightTargets: (...args: Parameters<typeof actual.preflightTargets>) => {
      if (preflightThrow.on) throw new Error('boom from preflightTargets');
      return actual.preflightTargets(...args);
    },
  };
});

/* An installed-digest read resolves undefined (fail-open), so no case here waits on a real Ollama. */
vi.mock('../analyzer/ollama-digest.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../analyzer/ollama-digest.js')>();
  return { ...actual, ollamaModelDigest: async (): Promise<string | undefined> => undefined };
});

const { analysisRouter, snapshotInFlightAnalysis } = await import('./analysis.js');

const MANUSCRIPT_ID = 'm_preflight_throw';
const KEEP_ALIVE_MS = 15_000;
const keepAliveHandles: Array<ReturnType<typeof setInterval>> = [];

afterEach(() => {
  preflightThrow.on = false;
  vi.restoreAllMocks();
  /* A failing case leaves its route's timer running; clear it so it cannot outlive the test. */
  for (const handle of keepAliveHandles.splice(0)) clearInterval(handle);
  removeManuscript(MANUSCRIPT_ID);
  _resetUserSettingsCache();
});

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/manuscripts', analysisRouter);
  return app;
}

function seedManuscript() {
  const chapterHints = [{ id: 1, title: 'Chapter One', body: 'The lamp guttered.' }] as unknown as ChapterHint[];
  putManuscript({
    manuscriptId: MANUSCRIPT_ID, format: 'plaintext', title: 'Stub', wordCount: 3, byteSize: 100,
    uploadedAt: new Date().toISOString(), sourceText: 'The lamp guttered.', chapterHints,
  });
}

function parseSse(body: string): Array<Record<string, unknown>> {
  return body.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice('data: '.length)));
}

describe('analysis POSTs — a preflightTargets throw after the headers are flushed (#5202)', () => {
  it.each([
    { route: 'analysis', body: {}, tag: '[analysis]' },
    { route: 'analysis/chapters', body: { chapterIds: [1] }, tag: '[analysis-subset]' },
  ])('POST /:id/$route sends a coded error frame, clears the keep-alive, logs the throw and registers no job', async ({ route, body, tag }) => {
    seedManuscript();
    _setUserSettingsCacheForTest({ analyzerEndpoints: [] });
    preflightThrow.on = true;
    const realSetInterval = globalThis.setInterval;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((...args: Parameters<typeof setInterval>) => {
      const handle = realSetInterval(...args);
      if (args[1] === KEEP_ALIVE_MS) keepAliveHandles.push(handle);
      return handle;
    }) as typeof setInterval);
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await request(makeApp())
      .post(`/api/manuscripts/${MANUSCRIPT_ID}/${route}`)
      .send(body)
      .timeout(5_000);

    const errors = parseSse(res.text).filter((e) => e.kind === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].code).toEqual(expect.any(String));
    expect(keepAliveHandles).toHaveLength(1);
    expect(clearSpy).toHaveBeenCalledWith(keepAliveHandles[0]);
    expect(snapshotInFlightAnalysis(MANUSCRIPT_ID)).toBeNull();
    /* Express's default handler no longer sees the throw, so the catch is the only server-side trace. */
    expect(errorSpy).toHaveBeenCalledWith(`${tag} preflight read failed`, expect.objectContaining({ message: 'boom from preflightTargets' }));
  });
});
