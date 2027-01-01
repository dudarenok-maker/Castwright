/* #6889 — which characters of a book have audio already. A merge gives an entry a known gender only
   while nobody has heard it: with audio, the change would mark the rendered chapters as out of date
   and could give the character another automatic voice. */

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { buildCastResolver } from '../store/cast-resolve.js';
import { loadCastIdHistoryRechecked, type CastIdHistoryReadResult } from '../store/cast-id-history.js';
import { audioDir } from '../workspace/paths.js';
import { readJson } from '../workspace/state-io.js';
import { CHAPTER_AUDIO_EXTS, TAKE_SIDECAR_SUFFIXES } from '../workspace/take-fields.js';
import type { SegmentsFile } from './segments-io.js';

export type HasAudio = (characterId: string) => boolean;

const SEGMENTS = `.${TAKE_SIDECAR_SUFFIXES.segments}`;
const AUDIO_NAME = new RegExp(`\\.(${CHAPTER_AUDIO_EXTS.join('|')})$`);

/** Reads every take in the book's `audio/` folder: the live ones, the kept earlier ones
    (`.previous.`) and the ones being installed (`.next-`). An id a merge has since retired counts
    for the character it now stands for. Whatever cannot be read (the folder, a segments file, a take
    without one, the merge history) makes every character count as heard. `cast` is the cast as
    it is on disk; a caller that writes from the answer asks inside its cast lock. */
export async function readCharacterAudio(
  bookDir: string,
  cast: ReadonlyArray<{ id: string }>,
  history: CastIdHistoryReadResult,
): Promise<HasAudio> {
  const everyone: HasAudio = () => true;
  const root = audioDir(bookDir);
  let names: string[];
  try {
    names = await readdir(root);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? () => false : everyone;
  }
  const segments = new Set(names.filter((n) => n.endsWith(SEGMENTS)));
  const takes = names.filter((n) => AUDIO_NAME.test(n));
  if (segments.size === 0 && takes.length === 0) return () => false;
  if (history.status === 'degraded') return everyone;
  if (takes.some((n) => !segments.has(n.replace(AUDIO_NAME, SEGMENTS)))) return everyone;

  const resolver = buildCastResolver(cast, history.history);
  const heard = new Set<string>();
  for (const name of segments) {
    const seg = await readJson<SegmentsFile>(join(root, name)).catch(() => null);
    if (!seg || (!Array.isArray(seg.segments) && !seg.characterSnapshots)) return everyone;
    const speakers = [
      ...Object.keys(seg.characterSnapshots ?? {}),
      ...(seg.segments ?? []).flatMap((s) => [s.characterId, s.resolvedCharacterId]),
    ];
    for (const id of speakers) {
      if (!id) continue;
      heard.add(id);
      const now = resolver.resolve(id);
      if (now) heard.add(now.character.id);
    }
  }
  return (id) => heard.has(id);
}

/** `decide` with the answer to "is there audio of this character?". Few callers get to that
    question, and the answer needs every segments file of the book, so it is read only when `decide`
    asked. `decide` must be pure: it then runs a second time. */
export async function withCharacterAudio<T>(
  bookDir: string,
  cast: ReadonlyArray<{ id: string }>,
  history: CastIdHistoryReadResult | undefined,
  decide: (hasAudio: HasAudio) => T,
): Promise<T> {
  let asked = false;
  const first = decide(() => {
    asked = true;
    return true;
  });
  if (!asked) return first;
  return decide(await readCharacterAudio(bookDir, cast, history ?? (await loadCastIdHistoryRechecked(bookDir))));
}
