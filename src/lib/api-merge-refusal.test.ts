/* #6933 — both merge routes pass on what the page needs from an answer and from a refusal. */
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function realApi(status: number, body: object) {
  vi.stubEnv('VITE_USE_MOCKS', 'false');
  vi.resetModules();
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async () => new Response(JSON.stringify(body), { status })),
  );
  const { api } = await import('./api');
  return api;
}

type Api = Awaited<ReturnType<typeof realApi>>;

describe.each([
  ['mergeCharacters', (api: Api) => api.mergeCharacters({ bookId: 'b', sourceId: 'a', targetId: 'c' })],
  ['acceptMergeSuggestion', (api: Api) => api.acceptMergeSuggestion('b', 'a', 'c')],
])('api.%s', (_, send) => {
  it('passes sentencesRenumbered on from an answer', async () => {
    const api = await realApi(200, { characters: [], sentencesRenumbered: true });
    await expect(send(api)).resolves.toMatchObject({ sentencesRenumbered: true });
  });

  it('passes the sentence, the code and sentencesRenumbered on from a refusal', async () => {
    const api = await realApi(409, {
      error: 'Nothing was changed.',
      code: 'sentences_unreadable',
      sentencesRenumbered: true,
    });
    await expect(send(api)).rejects.toMatchObject({
      message: 'Nothing was changed.',
      code: 'sentences_unreadable',
      sentencesRenumbered: true,
    });
  });
});
