/* #4948 (plan 312) — "All books in the series": the plan made before the locks, the row
   each book gets, and a write that lands in every planned book or in none. */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { nanoid } from 'nanoid';
import type { TtsEngine } from '../tts/index.js';
import type { CastCharacter } from '../tts/synthesise-chapter.js';
import {
  asRejoining,
  borrowsVoiceLink,
  hasSlot,
  withoutDeadSlots,
  withoutVoiceLink,
  voiceLinkId,
  type BorrowableRow,
} from '../workspace/borrowed-voice-link.js';
import { castJsonPath } from '../workspace/paths.js';
import { isSeparatedVoice } from '../workspace/separated-voices.js';
import { voiceFileIsAnothers } from '../workspace/voice-uuid-fork.js';
import { readJson, writeTextAtomic } from '../workspace/state-io.js';
import { isLibraryVoiceUuid } from '../workspace/voice-library.js';
import type { SeriesBooks } from './assign-series-books.js';
import { normaliseCastCharacter } from './voices.js';

export const SERIES_CHANGED_MESSAGE =
  'The series changed while the voice was being assigned, so nothing was changed. Please try again.';

type Row = BorrowableRow & {
  declinedVoiceFrom?: string[];
  declinedVoiceUuids?: string[];
};

/** Everything the plan decided on: a difference inside the locks means it is stale. */
export const seriesFingerprint = (pickedRow: unknown, series: SeriesBooks): string =>
  JSON.stringify([pickedRow, series.books]);

const hashOf = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** What the question showed, in two parts: `<picked>.<list>`. The first names the voices the
    picked row holds (`heldVoices` of it) and binds every answer that sends it back. The second
    names the listed books and the voices "all" would replace: only "all" is bound to it, and
    has to send it. */
export const seriesDigest = (pickedHeld: unknown, series: SeriesBooks): string =>
  `${hashOf(pickedHeld)}.${hashOf(series.books.map((b) => [b.entry, b.rows.map((r) => [r.id, r.state, r.held])]))}`;

/** Did the picked row's voice change since the question that answered with `sent`? */
export const pickedRowChanged = (sent: string, digest: string): boolean =>
  sent.split('.')[0] !== digest.split('.')[0];

/** The books "all" writes. The others are left alone. */
export const writtenBooks = (series: SeriesBooks) =>
  series.books.filter((b) => b.entry.state === 'differs' || b.entry.state === 'same');

/** The one link id and uuid every written row takes. A lent or separated uuid is not spread,
    nor one that names a My voices entry (#6456). */
export async function sharedIdentity(
  bookDir: string,
  picked: Row,
  rows: Row[],
): Promise<{ voiceId: string; voiceUuid: string }> {
  const voiceId = voiceLinkId(asRejoining(picked), rows);
  const lent =
    borrowsVoiceLink(asRejoining(picked), rows) &&
    (!hasSlot(picked) || (await voiceFileIsAnothers(bookDir, rows, picked)));
  const own = lent ? undefined : picked.voiceUuid;
  const voiceUuid = own && !isLibraryVoiceUuid(own) && !(await isSeparatedVoice(own)) ? own : nanoid();
  return { voiceId, voiceUuid };
}

/** `row` on the shared voice, marked as #6283's series rebaseline marks it. */
export function onSharedVoice<T extends Row>(row: T, to: { voiceId: string; voiceUuid: string }): T {
  const next: T = { ...row, voiceId: to.voiceId, voiceUuid: to.voiceUuid };
  delete next.ownVoiceId;
  if (to.voiceId === row.id) delete next.sharedVoiceId;
  else next.sharedVoiceId = to.voiceId;
  return next;
}

/** Takes off a row the "Don't reuse" marks against what is about to share its voice: the
    picked book and voice, and every book and voice written with it. */
export function marksRemover(series: SeriesBooks, picked: { bookId: string; voiceUuid?: string }) {
  const written = writtenBooks(series);
  const bookIds = new Set([picked.bookId, ...written.map((b) => b.entry.bookId)]);
  const uuids = new Set([
    picked.voiceUuid,
    ...written.flatMap((b) => b.rows.map((r) => (r.stored as Row).voiceUuid)),
  ]);
  return <T extends Row>(row: T): T => {
    const next: T = { ...row };
    const from = row.declinedVoiceFrom?.filter((id) => !bookIds.has(id));
    const voices = row.declinedVoiceUuids?.filter((u) => !uuids.has(u));
    if (from?.length) next.declinedVoiceFrom = from;
    else delete next.declinedVoiceFrom;
    if (voices?.length) next.declinedVoiceUuids = voices;
    else delete next.declinedVoiceUuids;
    return next;
  };
}

export interface CastWrite {
  title: string;
  bookDir: string;
  cast: object;
}

/** The new cast of every other written book, from a read made inside its lock. */
export async function seriesCastWrites<T extends Row>(
  series: SeriesBooks,
  to: { voiceId: string; voiceUuid: string },
  withVoice: (row: T, engine: TtsEngine) => T,
  withoutMarks: (row: T) => T,
): Promise<CastWrite[]> {
  return Promise.all(
    writtenBooks(series).map(async ({ entry, bookDir, rows }) => {
      const cast = await readJson<{ characters: T[] }>(castJsonPath(bookDir));
      if (!cast) throw new Error(SERIES_CHANGED_MESSAGE);
      const live = await withoutDeadSlots(cast.characters);
      const characters = cast.characters.map((stored, i) => {
        const planned = rows.find((r) => r.id === stored.id);
        if (planned?.state === 'same') return onSharedVoice(withoutMarks(stored), to);
        if (planned?.state !== 'differs') return stored;
        let base = normaliseCastCharacter(live[i] as unknown as CastCharacter) as unknown as T;
        /* #6243 — a borrowed link goes, as before any write of the row's own voice. */
        if (borrowsVoiceLink(asRejoining(stored), cast.characters)) base = withoutVoiceLink(base);
        return onSharedVoice(withVoice(withoutMarks(base), planned.engine), to);
      });
      return { title: entry.title, bookDir, cast: { ...cast, characters } };
    }),
  );
}

/** All of them or none: a failed write puts the casts already written back byte for byte. */
export async function writeAllOrNone(
  writes: CastWrite[],
  /* Built by the caller inside its `withCastLocks` span. */
  writeCast: (bookDir: string, cast: object) => Promise<void>,
): Promise<void> {
  const before = await Promise.all(writes.map((w) => readFile(castJsonPath(w.bookDir))));
  let done = 0;
  try {
    for (const w of writes) {
      await writeCast(w.bookDir, w.cast);
      done += 1;
    }
  } catch (e) {
    const left: string[] = [];
    for (let i = done - 1; i >= 0; i--) {
      try {
        await writeTextAtomic(castJsonPath(writes[i].bookDir), before[i]);
      } catch (restoreError) {
        console.error('[voice-library] could not put a cast back', restoreError);
        left.push(`"${writes[i].title}"`);
      }
    }
    if (left.length === 0) throw e;
    console.error('[voice-library] series assign failed', e);
    throw new Error(
      `The voice could not be assigned in every book, and these books were left changed: ${left.join(', ')}. Check the character's voice there before you generate audio.`,
    );
  }
}
