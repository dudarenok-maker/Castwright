/* Task 3 — cast-design API: scope/variantTasks payload + variant_designed event.
   Tests `realStartCastDesign` (POST body) and `readCastDesignStream` (event
   parsing) via the exported internals, following the same fetch-stub pattern
   as api-detect-emotions.test.ts and api-stream-reconnect.test.ts. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function idleResponse(): Response {
  const encoder = new TextEncoder();
  const frame = JSON.stringify({ type: 'idle', done: 0, total: 0, skipped: 0, failures: [] });
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(`data: ${frame}\n\n`));
      controller.close();
    },
  });
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    body: stream,
    json: () => Promise.resolve({}),
  } as unknown as Response;
}

function sseResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(`data: ${frame}\n\n`));
      controller.close();
    },
  });
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    body: stream,
    json: () => Promise.resolve({}),
  } as unknown as Response;
}

describe('realStartCastDesign', () => {
  it('forwards scope + variantTasks in the POST body', async () => {
    fetchMock.mockResolvedValueOnce(idleResponse());
    const { realStartCastDesign } = await import('./api');
    await realStartCastDesign(
      'book-1',
      {
        characterIds: ['a'],
        modelKey: 'qwen3-tts-0.6b',
        scope: 'both',
        variantTasks: [{ characterId: 'a', emotions: ['angry'] }],
      },
      {},
    );
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body).toMatchObject({
      characterIds: ['a'],
      modelKey: 'qwen3-tts-0.6b',
      scope: 'both',
      variantTasks: [{ characterId: 'a', emotions: ['angry'] }],
    });
  });
});

describe('readCastDesignStream', () => {
  it('maps variant_designed to onVariantDesigned', async () => {
    const got: unknown[] = [];
    const res = sseResponse([
      JSON.stringify({
        type: 'variant_designed',
        characterId: 'a',
        emotion: 'angry',
        voiceId: 'qwen-a__angry',
      }),
      JSON.stringify({ type: 'idle', done: 1, total: 1, skipped: 0, failures: [] }),
    ]);
    const { readCastDesignStream } = await import('./api');
    await readCastDesignStream(res, { onVariantDesigned: (e) => got.push(e) });
    expect(got).toEqual([{ characterId: 'a', emotion: 'angry', voiceId: 'qwen-a__angry' }]);
  });

  it('forwards castVoices on variant_designed (#6259)', async () => {
    const got: unknown[] = [];
    const event = { characterId: 'a', emotion: 'angry', voiceId: 'qwen-a__angry', castVoices: [{ id: 'a' }] };
    const { readCastDesignStream } = await import('./api');
    await readCastDesignStream(sseResponse([JSON.stringify({ type: 'variant_designed', ...event })]), {
      onVariantDesigned: (e) => got.push(e),
    });
    expect(got).toEqual([event]);
  });

  /* #4067 — a single design's `designed` / `preview_ready` carry the voiceUuid and
     whether the server separated the row; the parser must forward both. */
  it('forwards voiceUuid and separated on designed and preview_ready', async () => {
    const designed: unknown[] = [];
    const previews: unknown[] = [];
    const res = sseResponse([
      JSON.stringify({ type: 'designed', characterId: 'a', voiceId: 'qwen-u1', voiceUuid: 'u1', separated: true }),
      JSON.stringify({
        type: 'preview_ready',
        characterId: 'a',
        name: 'Aria',
        previewVoiceId: 'qwen-u1-preview',
        previewUrl: '/x.mp3',
        persona: 'warm',
        voiceUuid: 'u1',
        separated: true,
      }),
      JSON.stringify({ type: 'idle', done: 1, total: 1, skipped: 0, failures: [] }),
    ]);
    const { readCastDesignStream } = await import('./api');
    await readCastDesignStream(res, {
      onCharacterDesigned: (e) => designed.push(e),
      onPreviewReady: (e) => previews.push(e),
    });
    expect(designed).toEqual([{ characterId: 'a', voiceId: 'qwen-u1', voiceUuid: 'u1', separated: true }]);
    expect(previews).toEqual([
      {
        characterId: 'a',
        name: 'Aria',
        previewVoiceId: 'qwen-u1-preview',
        previewUrl: '/x.mp3',
        persona: 'warm',
        voiceUuid: 'u1',
        separated: true,
      },
    ]);
  });

  it('forwards castVoices on preview_ready and error (#6867)', async () => {
    const got: unknown[] = [];
    const take = (e: { castVoices?: unknown }) => got.push(e.castVoices);
    const castVoices = [{ id: 'a' }];
    const preview = { characterId: 'a', previewVoiceId: 'p', previewUrl: '/x.mp3' };
    const { readCastDesignStream } = await import('./api');
    await readCastDesignStream(
      sseResponse([
        JSON.stringify({ type: 'preview_ready', ...preview, castVoices }),
        JSON.stringify({ type: 'error', code: 'clone_protected', message: 'x', castVoices }),
      ]),
      { onPreviewReady: take, onError: take },
    );
    expect(got).toEqual([castVoices, castVoices]);
  });
});
