/* #6391 -- Auto, a link by hand, a merge and an accepted merge suggestion: the 409
   `last_voice` comes back as a result, and the yes travels as `confirmLastVoice`. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _resetMockBookStates,
  api,
  mockAcceptMergeSuggestion,
  mockLinkPriorCharacter,
  mockMergeCharacters,
  mockPutBookState,
  mockSetVoiceOverride,
} from './api';
import type { Character } from './types';

const refusal = { error: 'No other character uses this voice.', code: 'last_voice', books: 3 };
const fetchMock = vi.fn();
const answer = (status: number, body: unknown) =>
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
const sent = () => JSON.parse(fetchMock.mock.calls[0][1].body as string) as Record<string, unknown>;

const CALLS = [
  [
    'Auto',
    (yes?: true) =>
      api.setVoiceOverride('v', null, yes ? { confirmLastVoice: true } : undefined),
  ],
  [
    'a hand link',
    (yes?: true) =>
      api.linkPriorCharacter({
        bookId: 'sb',
        sourceCharacterId: 'zed',
        targetBookId: 'ns',
        targetCharacterId: 'zed',
        ...(yes ? { confirmLastVoice: true } : {}),
      }),
  ],
  [
    'a merge',
    (yes?: true) =>
      api.mergeCharacters({
        bookId: 'sb',
        sourceId: 'zed',
        targetId: 'olya',
        ...(yes ? { confirmLastVoice: true } : {}),
      }),
  ],
  [
    'an accepted merge suggestion',
    (yes?: true) =>
      api.acceptMergeSuggestion('sb', 'zed', 'olya', yes ? { confirmLastVoice: true } : undefined),
  ],
] as const;

describe.each(CALLS)('the real call of %s', (_name, call) => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('turns 409 last_voice into a result', async () => {
    answer(409, refusal);
    expect(await call()).toEqual({ lastVoice: { books: 3 } });
    expect(sent()).not.toHaveProperty('confirmLastVoice');
  });

  it('carries the unreadable flag', async () => {
    answer(409, { ...refusal, unreadable: true });
    expect(await call()).toEqual({ lastVoice: { books: 3, unreadable: true } });
  });

  it('sends the yes', async () => {
    answer(200, {});
    await call(true);
    expect(sent().confirmLastVoice).toBe(true);
  });

  it('still throws for another 409', async () => {
    answer(409, { error: 'Busy.', code: 'book_busy' });
    await expect(call()).rejects.toThrow('Busy.');
  });
});

describe('the mock calls ask too', () => {
  const zed = (extra: Partial<Character> = {}): Character => ({
    id: 'zed',
    name: 'Zed',
    role: 'role',
    color: 'zed',
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: 'qwen-only-zed' } },
    ...extra,
  });
  const ask = { lastVoice: { books: 1 } };

  beforeEach(async () => {
    _resetMockBookStates();
    await mockPutBookState('sb', { slice: 'cast', patch: { characters: [zed()] } });
  });

  it('for Auto', async () => {
    const opts = { bookId: 'sb', scope: 'book' as const };
    expect(await mockSetVoiceOverride('zed', null, opts)).toEqual(ask);
    const yes = await mockSetVoiceOverride('zed', null, { ...opts, confirmLastVoice: true });
    expect(yes.castVoices?.[0].overrideTtsVoices).toBeUndefined();
  });

  it('for a hand link', async () => {
    const args = {
      bookId: 'sb',
      sourceCharacterId: 'zed',
      targetBookId: 'ns',
      targetCharacterId: 'nobody',
    };
    expect(await mockLinkPriorCharacter(args)).toEqual(ask);
    expect(await mockLinkPriorCharacter({ ...args, confirmLastVoice: true })).toHaveProperty(
      'matchedFrom',
    );
  });

  it('for a merge and an accepted suggestion', async () => {
    const args = { bookId: 'sb', sourceId: 'zed', targetId: 'olya' };
    expect(await mockMergeCharacters(args)).toEqual(ask);
    expect(await mockMergeCharacters({ ...args, confirmLastVoice: true })).toHaveProperty(
      'characters',
    );
    expect(await mockAcceptMergeSuggestion('sb', 'zed', 'olya')).toEqual(ask);
    expect(
      await mockAcceptMergeSuggestion('sb', 'zed', 'olya', { confirmLastVoice: true }),
    ).toEqual({});
  });
});
