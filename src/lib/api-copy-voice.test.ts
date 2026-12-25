/* #6243 — the real copyVoice call keeps the server's code and sentence, and
   turns an unreachable server into the same plain next step as Don't reuse. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from './api';

afterEach(() => {
  vi.unstubAllGlobals();
});

const args = { bookId: 'b1', characterId: 'c1', sourceBookId: 'b0', sourceCharacterId: 's1' };

const failure = async () =>
  (await api.copyVoice(args).catch((e: unknown) => e)) as Error & { code?: string };

describe('api.copyVoice', () => {
  it('posts the source and replace flag to the copy-voice route and returns the answer', async () => {
    const answer = { copied: true, character: { id: 'c1' } };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(answer)));
    vi.stubGlobal('fetch', fetchMock);
    await expect(api.copyVoice({ ...args, replace: true })).resolves.toEqual(answer);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/books/b1/cast/c1/copy-voice');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      sourceBookId: 'b0',
      sourceCharacterId: 's1',
      replace: true,
    });
  });

  it("keeps the server's code and sentence", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: 'Already has a voice.', code: 'voice_exists' }), {
          status: 409,
        }),
      ),
    );
    const err = await failure();
    expect(err.message).toBe('Already has a voice.');
    expect(err.code).toBe('voice_exists');
  });

  it('gives a plain next step when the server sent no message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 502 })));
    expect((await failure()).message).toBe('Check the server is running, then try again.');
  });

  it('gives the same sentence when the server cannot be reached', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    expect((await failure()).message).toBe('Check the server is running, then try again.');
  });
});
