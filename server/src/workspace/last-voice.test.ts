/* Plan 317 part 5: `lastUse` on rows handed in. */
import { describe, it, expect } from 'vitest';
import { lastUse, type LastUseLibrary } from './last-voice.js';
import type { CastCharacter } from '../tts/synthesise-chapter.js';

const row = (id: string, uuid: string, slot: Record<string, unknown> = {}): CastCharacter =>
  ({
    id,
    name: id,
    voiceUuid: uuid,
    overrideTtsVoices: { qwen: { name: `qwen-${uuid}`, ...slot } },
  }) as unknown as CastCharacter;

const wren = { dir: 'one', characterId: 'wren' };
const library = (extra: Partial<LastUseLibrary> = {}): LastUseLibrary => ({
  books: [{ dir: 'one', rows: [row('wren', 'k')] }],
  waiting: [],
  unreadable: false,
  ...extra,
});

describe('lastUse', () => {
  it('names the designed file that no other row is on', () => {
    expect(lastUse([wren], library())).toEqual({ files: ['qwen-k'], unreadable: false });
  });

  it('counts another row as a user', () => {
    const books = [...library().books, { dir: 'two', rows: [row('wren', 'k')] }];
    expect(lastUse([wren], library({ books })).files).toEqual([]);
    expect(lastUse([wren, { dir: 'two', characterId: 'wren' }], library({ books })).files).toEqual([
      'qwen-k',
    ]);
  });

  it('counts a row in the reuse carryover as a user', () => {
    const waiting = [{ dir: 'three', rows: [row('twin', 'k')] }];
    expect(lastUse([wren], library({ waiting })).files).toEqual([]);
  });

  it('says when a book could not be read', () => {
    expect(lastUse([wren], library({ unreadable: true }))).toEqual({
      files: ['qwen-k'],
      unreadable: true,
    });
  });

  it.each([
    ['a My voice', { libraryUuid: 'lib' }],
    ['a clone', { provenance: 'cloned', libraryUuid: 'lib' }],
  ])('does not count %s as a designed voice that can be lost', (_n, slot) => {
    const books = [{ dir: 'one', rows: [row('wren', 'k', slot)] }];
    expect(lastUse([wren], library({ books })).files).toEqual([]);
  });
});
