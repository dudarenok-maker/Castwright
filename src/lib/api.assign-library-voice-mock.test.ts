/* #4948 — the mock's confirming mode: it asks what the route asks, and writes
   the mock books so a later read shows the voice. */

import { beforeEach, describe, expect, it } from 'vitest';
import {
  _resetMockBookStates,
  _resetMockVoiceLibrary,
  mockAssignLibraryVoice,
  mockGetBookState,
  mockPutBookState,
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

  it('writes every differing book for "all", and reports each', async () => {
    const res = await assign({ replace: true, switchEngine: true, series: 'all' });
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
});
