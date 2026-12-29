/* #6601 — a refused series voice write throws the server's sentence, not the raw answer: the
   re-voice window shows it on the character's row. */

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.stubEnv('VITE_USE_MOCKS', 'false');
const { api } = await import('./api');

afterEach(() => {
  vi.unstubAllGlobals();
});

const answerWith = (body: string, status: number) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(new Response(body, { status }))),
  );

const save = () =>
  api
    .setVoiceOverrideLinked('book-1', 'wren', { engine: 'qwen', name: 'qwen-wren' })
    .then(() => 'no error')
    .catch((e: Error) => e.message);

describe('api.setVoiceOverrideLinked — a failed request', () => {
  it("throws exactly the server's sentence", async () => {
    answerWith(JSON.stringify({ error: 'The cast of this book cannot be read.' }), 409);
    expect(await save()).toBe('The cast of this book cannot be read.');
  });

  it('names the status when the answer has no sentence', async () => {
    answerWith('<html>boom</html>', 500);
    expect(await save()).toBe('The voice could not be saved (500).');
  });
});
