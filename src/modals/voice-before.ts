/* #6609 — per tab: the Qwen voice a character had before the first change that has not reached
   her series yet. The server passes over a row on another voice than hers, so a Save has to say
   which one the others are still on. Her own row cannot: a Save whose series write failed, a Keep
   and an assigned My voice have changed it, also when the drawer was closed since. */

import type { Character } from '../lib/types';

/** The Qwen voice of a row, null for none. */
export type VoiceBefore = { voiceUuid?: string; libraryUuid?: string } | null;

interface Unsent {
  before: VoiceBefore;
  /** The voice names the row had from then on, the last one last. Null: no voice. */
  names: Array<string | null>;
}
const unsent = new Map<string, Unsent>();

/** A character of a book under the link she has: another link is another series group. */
export const voiceKey = (
  bookId: string | undefined,
  c: { id: string; matchedFrom?: { bookId?: string; characterId?: string } | null },
): string => JSON.stringify([bookId, c.id, c.matchedFrom?.bookId, c.matchedFrom?.characterId]);

/** The voice to send for a drawer that opened on `opened`. A row that opened with a voice this tab
    did not give it was changed elsewhere, and what is remembered no longer counts. */
export function voiceBeforeOf(key: string, opened: { name: string | null; voice: VoiceBefore }): VoiceBefore {
  const entry = unsent.get(key);
  return entry?.names.includes(opened.name) ? entry.before : opened.voice;
}

/** The drawer gives the row the voice `name`. */
export function noteVoiceChange(
  key: string,
  opened: { name: string | null; voice: VoiceBefore },
  name: string | null,
): void {
  const entry = unsent.get(key);
  if (entry?.names.includes(opened.name)) entry.names.push(name);
  else unsent.set(key, { before: opened.voice, names: [opened.name, name] });
}

/** A series save of `name`, on the row `saved`, worked. A change made since then starts from that
    voice. A slot can still have the id of the My voice it held before. */
export function noteSeriesSaved(key: string, name: string, saved: Pick<Character, 'voiceUuid' | 'overrideTtsVoices'>): void {
  const entry = unsent.get(key);
  const at = entry?.names.lastIndexOf(name) ?? -1;
  if (!entry || at < 0) return;
  const later = entry.names.slice(at);
  const library = saved.overrideTtsVoices?.qwen?.libraryUuid;
  const before = { voiceUuid: saved.voiceUuid, libraryUuid: name === `qwen-${library}` ? library : undefined };
  if (later.length > 1) unsent.set(key, { before, names: later });
  else unsent.delete(key);
}

/** Test-only. */
export const _resetVoiceBeforeForTests = (): void => unsent.clear();
