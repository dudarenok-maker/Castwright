/* Plan 317 part 5, the last character on a designed voice. `lastUse` answers which designed files no
   row's slot would name after a change. It works on the rows it is handed and reads no disk. */
import { resolve } from 'node:path';
import { hasClonedProvenance } from '../tts/clone-engines.js';
import { normaliseCastCharacter } from '../tts/normalise-cast-character.js';
import type { CastCharacter } from '../tts/synthesise-chapter.js';
import { qwenStorageKey } from '../tts/voice-mapping.js';

export interface LastUseBook {
  dir: string;
  rows: readonly CastCharacter[];
}

export interface LastUseLibrary {
  /** Every readable cast, the book of the changed row included, confirmed or not. */
  books: readonly LastUseBook[];
  /** The books that wait to be analysed again, from the reuse carryover. */
  waiting: readonly LastUseBook[];
  /** A book could not be read, so it may hold a user. */
  unreadable: boolean;
}

export interface LeavingRow {
  dir: string;
  characterId: string;
}

/** What a change that would drop the last use of a designed voice asks. */
export interface LastVoice {
  /** The books the change would write, now or when their cast is confirmed. */
  books: number;
  unreadable?: true;
}

/** The body of the 409 that asks. Send `confirmLastVoice: true` to go through. */
export function lastVoiceBody({ books, unreadable }: LastVoice) {
  const first = unreadable
    ? 'Castwright could not read every book, so another character may use this voice.'
    : 'No other character uses this voice.';
  return {
    error: `${first} This changes ${books} ${books === 1 ? 'book' : 'books'}. Change it anyway?`,
    code: 'last_voice' as const,
    books,
    ...(unreadable ? { unreadable } : {}),
  };
}

/** Thrown before a write that has to ask first. */
export class LastVoiceError extends Error {
  constructor(readonly question: LastVoice) {
    super('a designed voice would lose its last character');
    this.name = 'LastVoiceError';
  }
}

/** The file of the Qwen voice stored on `row`, a My voice or a clone included. */
function storedFile(row: CastCharacter): string | undefined {
  const normalised = normaliseCastCharacter(row);
  const slot = normalised.overrideTtsVoices?.qwen;
  return slot?.name || slot?.libraryUuid ? qwenStorageKey(normalised, normalised.id) : undefined;
}

/** The same, for a designed voice only: a My voice is kept in the library, a clone is not ours. */
export function designedFile(row: CastCharacter): string | undefined {
  const normalised = normaliseCastCharacter(row);
  if (normalised.overrideTtsVoices?.qwen?.libraryUuid) return undefined;
  if (hasClonedProvenance(normalised, 'qwen')) return undefined;
  return storedFile(normalised);
}

/** The designed files of the `leaving` rows that no other row's slot names. `unreadable`: a book
    could not be read, so the answer may be wrong about "no other". */
export function lastUse(
  leaving: readonly LeavingRow[],
  library: LastUseLibrary,
): { files: string[]; unreadable: boolean } {
  const key = (dir: string, id: string) => `${resolve(dir)}|${id}`;
  const gone = new Set(leaving.map((row) => key(row.dir, row.characterId)));
  const left = new Set<string>();
  const used = new Set<string>();
  for (const book of [...library.books, ...library.waiting]) {
    for (const row of book.rows) {
      const leaves = gone.has(key(book.dir, row.id));
      const file = leaves ? designedFile(row) : storedFile(row);
      if (file) (leaves ? left : used).add(file);
    }
  }
  return { files: [...left].filter((file) => !used.has(file)), unreadable: library.unreadable };
}
