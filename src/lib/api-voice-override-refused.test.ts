/* #2718 review round 1 — VoiceOverrideRefusedError's hand-typed shape did not
   match the actual 409 body PUT /api/voices/:voiceId/override returns (which
   openapi.yaml documents correctly): `error` is always the server's own
   sentence, never the literal `'already_cloned'`, and `skipped` is present
   only on the write-time residual refusal, absent on the two upfront
   refusals. VoiceOverrideRefused's constructor also discarded that sentence
   in favour of a hardcoded generic message, so profile-drawer.tsx's
   `(err as Error).message` — the only consumer — showed the wrong text,
   losing the server's remediation guidance. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, VoiceOverrideRefused } from './api';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('api.setVoiceOverride — 409 refusal', () => {
  it("surfaces the server's own sentence, not a hardcoded generic message", async () => {
    const message =
      'Voice "shared-voice-id" has a consented cloned voice on a linked character, on a different ' +
      'engine — switching it to qwen would silently stop that voice rendering. Reassign that ' +
      'character directly instead.';
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(new Response(JSON.stringify({ error: message }), { status: 409 })),
      ),
    );

    const err = await api
      .setVoiceOverride('shared-voice-id', { engine: 'qwen', name: 'qwen-shared' })
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(VoiceOverrideRefused);
    expect((err as Error).message).toBe(message);
  });

  it('parses a body with no `skipped` field (the two upfront-refusal shapes)', async () => {
    const message = 'Voice "shared-voice-id" has a consented cloned voice on a linked character.';
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(new Response(JSON.stringify({ error: message }), { status: 409 })),
      ),
    );

    const err = (await api
      .setVoiceOverride('shared-voice-id', null)
      .catch((e: Error) => e)) as VoiceOverrideRefused;
    expect(err).toBeInstanceOf(VoiceOverrideRefused);
    expect(err.body.error).toBe(message);
    expect(err.body.skipped).toBeUndefined();
  });

  it('carries `skipped` through on the write-time residual-refusal shape', async () => {
    const message = 'Voice "shared-voice-id" has a consented cloned voice on a linked character.';
    const skipped = [{ bookDir: '(unknown)', characterId: 'shared-voice-id', reason: 'already_cloned' }];
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: message, skipped }), { status: 409 }),
        ),
      ),
    );

    const err = (await api
      .setVoiceOverride('shared-voice-id', { engine: 'qwen', name: 'qwen-shared' })
      .catch((e: Error) => e)) as VoiceOverrideRefused;
    expect(err.body.skipped).toEqual(skipped);
  });

  it('carries `code: scan_blind` through on the transient scan-blind refusal (#5426)', async () => {
    const message = 'A library folder could not be read. Try again.';
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: message, code: 'scan_blind' }), { status: 409 }),
        ),
      ),
    );

    const err = (await api
      .setVoiceOverride('shared-voice-id', { engine: 'qwen', name: 'qwen-shared' })
      .catch((e: Error) => e)) as VoiceOverrideRefused;
    expect(err).toBeInstanceOf(VoiceOverrideRefused);
    expect(err.body.code).toBe('scan_blind');
  });
});

/* PR #6738 review pass 3 -- two characters of a book can be on one voice id. */
describe('api.setVoiceOverride — the character it starts at (#6604)', () => {
  it('sends the character id', async () => {
    const fetchMock = vi.fn((_url: string, _init: RequestInit) => Promise.resolve(new Response(null, { status: 204 })));
    vi.stubGlobal('fetch', fetchMock);
    await api.setVoiceOverride('olga', null, { bookId: 'b2', characterId: 'olya' });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({
      override: null,
      bookId: 'b2',
      characterId: 'olya',
    });
  });
});

describe('api.setVoiceOverride — the voice she had before (#6609)', () => {
  it.each([[{ voiceUuid: 'wren-uuid' }], [null]])('sends voiceBefore %j', async (voiceBefore) => {
    const fetched = vi.fn((_url: string, _init: RequestInit) =>
      Promise.resolve(new Response(null, { status: 204 })),
    );
    vi.stubGlobal('fetch', fetched);
    const scope = { scope: 'series' as const, bookId: 'b1', characterId: 'wren' };
    await api.setVoiceOverride('bob', { engine: 'qwen', name: 'qwen-new' }, { ...scope, voiceBefore });
    expect(JSON.parse(fetched.mock.calls[0]![1].body as string)).toEqual({
      override: { engine: 'qwen', name: 'qwen-new' },
      ...scope,
      voiceBefore,
    });
  });
});

describe('api.setVoiceOverride — a deleted voice (#6891)', () => {
  it("marks the 404 and gives the server's sentence", async () => {
    const error = 'That voice was deleted, so it was not saved.';
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error, code: 'voice_deleted' }), { status: 404 }),
        ),
      ),
    );
    const err = await api
      .setVoiceOverride('wren', { engine: 'qwen', name: 'qwen-lib-1' })
      .catch((e: Error) => e);
    expect(err).toMatchObject({ code: 'voice_deleted', message: error });
  });
});

/* #6391 — the question for a pick is answered, not thrown. */
describe('api.setVoiceOverride — the question for a pick', () => {
  const answer = (body: unknown, status: number) => {
    const fetch = vi.fn((_url: string, _init: RequestInit) =>
      Promise.resolve(new Response(JSON.stringify(body), { status })),
    );
    vi.stubGlobal('fetch', fetch);
    return fetch;
  };
  const seriesBooks = [{ bookId: 'b0', title: 'Book One', state: 'differs' }];

  it('returns the 409 `confirm_needed` as a question', async () => {
    answer(
      { error: 'Choose.', code: 'confirm_needed', needs: ['series'], seriesBooks, seriesDigest: 'd' },
      409,
    );
    await expect(
      api.setVoiceOverride('wren', { engine: 'kokoro', name: 'af_heart' }),
    ).resolves.toEqual({
      question: { message: 'Choose.', seriesBooks, seriesDigest: 'd', listChanged: undefined },
    });
  });

  it('sends the choice with the digest', async () => {
    const fetch = answer({}, 200);
    await api.setVoiceOverride(
      'wren',
      { engine: 'kokoro', name: 'af_heart' },
      { scope: 'book', bookId: 'b1', series: 'all', seriesDigest: 'd' },
    );
    expect(JSON.parse(fetch.mock.calls[0][1].body as string)).toEqual({
      override: { engine: 'kokoro', name: 'af_heart' },
      scope: 'book',
      bookId: 'b1',
      series: 'all',
      seriesDigest: 'd',
    });
  });
});
