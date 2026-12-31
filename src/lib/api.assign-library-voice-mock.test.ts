/* #4948 — the mock's confirming mode: it asks what the route asks, and writes
   the mock books so a later read shows the voice. */

import { beforeEach, describe, expect, it } from 'vitest';
import {
  _resetMockBookStates,
  _resetMockVoiceLibrary,
  mockAssignLibraryVoice,
  mockGetBookState,
  mockPutBookState,
  mockSetVoiceOverride,
} from './api';
import type { Character } from './types';

const VOICE = 'lib-cloned-demo';
const zed = (extra: Partial<Character> = {}): Character => ({
  id: 'zed',
  name: 'Zed',
  role: 'role',
  color: 'zed',
  ttsEngine: 'kokoro',
  voiceUuid: 'zed-uuid',
  overrideTtsVoices: { qwen: { name: 'qwen-zed-uuid' } },
  ...extra,
});

async function seed(bookId: string, character: Character) {
  await mockPutBookState(bookId, { slice: 'cast', patch: { characters: [character] } });
}
const read = async (bookId: string) =>
  (await mockGetBookState(bookId))!.cast!.characters.find((c) => c.id === 'zed')!;

const assign = (confirm: Parameters<typeof mockAssignLibraryVoice>[1]['confirm']) =>
  mockAssignLibraryVoice(VOICE, { bookId: 'sb', characterId: 'zed', confirm });

beforeEach(async () => {
  _resetMockBookStates();
  _resetMockVoiceLibrary();
  await seed('sb', zed());
  await seed('ns', zed({ voiceUuid: 'zed-uuid-2' }));
});

describe('mockAssignLibraryVoice with confirm', () => {
  it('asks for replace, switch_engine and series, and writes nothing', async () => {
    await expect(assign({})).rejects.toMatchObject({
      code: 'confirm_needed',
      needs: ['replace', 'switch_engine', 'series'],
      engine: 'kokoro',
      seriesBooks: [
        {
          bookId: 'ns',
          state: 'differs',
          replaces: 'designed',
          switchEngine: true,
          borrows: false,
        },
      ],
    });
    expect(await read('sb')).toEqual(zed());
  });

  it('writes only the picked book for "book", and keeps it apart', async () => {
    const res = await assign({ replace: true, switchEngine: true, series: 'book' });
    const row = await read('sb');
    expect(res.character).toEqual(row);
    expect(row.ttsEngine).toBe('qwen');
    expect(row.voiceState).toBe('tuned');
    expect(row.overrideTtsVoices?.qwen?.libraryUuid).toBe(VOICE);
    expect(row.voiceUuid).not.toBe('zed-uuid');
    expect(row.declinedVoiceUuids).toEqual(['zed-uuid']);
    expect(await read('ns')).toEqual(zed({ voiceUuid: 'zed-uuid-2' }));
  });

  const assignAll = async () => {
    const listed = await assign({}).catch((e: { seriesDigest?: string }) => e.seriesDigest);
    return assign({
      replace: true,
      switchEngine: true,
      series: 'all',
      seriesDigest: listed as string,
    });
  };

  it('writes every differing book for "all", and reports each', async () => {
    const res = await assignAll();
    expect(res.books?.map((b) => [b.bookId, b.outcome])).toEqual([
      ['sb', 'assigned'],
      ['ns', 'assigned'],
    ]);
    const [sb, ns] = [await read('sb'), await read('ns')];
    expect(ns.overrideTtsVoices?.qwen?.libraryUuid).toBe(VOICE);
    expect(ns.voiceUuid).toBe(sb.voiceUuid);
  });

  it('asks nothing when there is nothing to confirm', async () => {
    await seed('sb', { id: 'zed', name: 'Zed', role: 'role', color: 'zed' });
    await seed('ns', { id: 'other', name: 'Other', role: 'role', color: 'other' });
    await expect(assign({})).resolves.toMatchObject({ updated: 1, written: ['qwen', 'coqui'] });
    expect((await read('sb')).overrideTtsVoices?.coqui?.libraryUuid).toBe(VOICE);
  });

  it('leaves the book alone without confirm, as before', async () => {
    await mockAssignLibraryVoice(VOICE, { bookId: 'sb', characterId: 'zed' });
    expect(await read('sb')).toEqual(zed());
  });

  it('asks again when "all" comes without the digest, or with an old one', async () => {
    const all = { replace: true, switchEngine: true, series: 'all' } as const;
    await expect(assign(all)).rejects.toMatchObject({
      needs: ['replace', 'switch_engine', 'series'],
    });
    await expect(assign({ ...all, seriesDigest: 'old' })).rejects.toMatchObject({
      listChanged: true,
    });
    expect(await read('sb')).toEqual(zed());
  });

  it('says what the picked row holds, and asks "book" again when it took another voice', async () => {
    const answer = { replace: true, switchEngine: true, series: 'book' } as const;
    const asked = (await assign({}).catch((e: unknown) => e)) as { seriesDigest: string; picked: unknown };
    expect(asked.picked).toEqual({
      hasVoice: true,
      switchEngine: true,
      overrideTtsVoices: zed().overrideTtsVoices,
    });
    const later = zed({ overrideTtsVoices: { qwen: { name: 'qwen-later' } } });
    await seed('sb', later);
    await expect(assign({ ...answer, seriesDigest: asked.seriesDigest })).rejects.toMatchObject({
      listChanged: true,
      message: expect.stringContaining('changed voice while you were choosing'),
    });
    expect(await read('sb')).toEqual(later);
  });

  it('keeps a later book apart by the new uuid alone, without a mark on it', async () => {
    /* 'sb' is first in the series and 'ns' second, so 'ns' is later. */
    await assign({ replace: true, switchEngine: true, series: 'book' });
    expect((await read('sb')).declinedVoiceFrom).toBeUndefined();
  });

  it('says a book on a separated voice is kept different', async () => {
    await assign({ replace: true, switchEngine: true, series: 'book' });
    await expect(
      mockAssignLibraryVoice(VOICE, { bookId: 'ns', characterId: 'zed', confirm: {} }),
    ).rejects.toMatchObject({ seriesBooks: [{ bookId: 'sb', state: 'kept_different' }] });
  });

  it('counts a book with no stated language as another language', async () => {
    const state = (await mockGetBookState('ns'))!.state;
    const language = state.language;
    delete state.language;
    try {
      await expect(assign({})).rejects.toMatchObject({
        seriesBooks: [{ bookId: 'ns', state: 'other_language' }],
      });
    } finally {
      state.language = language;
    }
  });

  it('takes the marks against the books written off every row for "all"', async () => {
    await seed('cc', zed({ voiceUuid: 'zed-uuid-3', declinedVoiceUuids: ['zed-uuid-2', 'gone'] }));
    await assignAll();
    expect((await read('cc')).declinedVoiceUuids).toEqual(['gone']);
  });

  it('reports a book that already had the voice as unchanged', async () => {
    await mockAssignLibraryVoice(VOICE, {
      bookId: 'ns',
      characterId: 'zed',
      confirm: { replace: true, switchEngine: true, series: 'book' },
    });
    await seed('ns', zed({ ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: `qwen-${VOICE}`, libraryUuid: VOICE } } }));
    const res = await assignAll();
    expect(res.books?.[1]).toMatchObject({ bookId: 'ns', outcome: 'unchanged' });
  });
});

/* PR #6738 review pass 3 -- two characters of one book on one voice id, marked different. */
describe('mockSetVoiceOverride', () => {
  const adam = { engine: 'kokoro', name: 'am_adam' } as const;
  const mark = (characterId: string) => ({ notLinkedTo: [{ bookId: 'sb', characterId }] });
  const picked = async (first: Partial<Character>, characterId?: string) => {
    const characters = [zed({ voiceId: 'v', ...first }), zed({ id: 'olya', voiceId: 'v' })];
    await mockPutBookState('sb', { slice: 'cast', patch: { characters } });
    const { castVoices } = await mockSetVoiceOverride('v', adam, { bookId: 'sb', characterId });
    return castVoices!.filter((c) => c.overrideTtsVoices?.kokoro).map((c) => c.id);
  };

  it('starts at the character given, and leaves out one marked different from it', async () => {
    expect(await picked(mark('olya'), 'olya')).toEqual(['olya']);
    expect(await picked(mark('olya'), 'zed')).toEqual(['zed']);
    expect(await picked({}, 'olya')).toEqual(['zed', 'olya']);
  });
});
