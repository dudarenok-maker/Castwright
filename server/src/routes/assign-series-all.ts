/* #4948 (plan 312) — "All books in the series": the plan made before the locks, the row
   each book gets, and a write that lands in every planned book or in none. */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { nanoid } from 'nanoid';
import type { TtsEngine } from '../tts/index.js';
import type { CastCharacter } from '../tts/synthesise-chapter.js';
import {
  asRejoining,
  borrowsVoiceLink,
  withoutDeadSlots,
  withoutVoiceLink,
  voiceLinkId,
  type BorrowableRow,
} from '../workspace/borrowed-voice-link.js';
import { qwenStorageKey } from '../tts/voice-mapping.js';
import { castJsonPath } from '../workspace/paths.js';
import { onRecheck } from '../workspace/rename-optional.js';
import { isSeparatedVoice } from '../workspace/separated-voices.js';
import { assignGroup, seriesGroupKey, sourceChain, type ChainRow } from '../workspace/series-voice-group.js';
import { readJson, writeTextAtomic } from '../workspace/state-io.js';
import { isLibraryVoiceUuidOnRecheck } from '../workspace/voice-library.js';
import { voiceFileRenderedOutside } from '../workspace/voice-uuid-fork.js';
import type { SeriesBooks } from './assign-series-books.js';
import { mintVoiceCopy, VoiceFilesMissingError, type VoiceCopy } from './qwen-voice.js';
import { normaliseCastCharacter } from './voices.js';

export const SERIES_CHANGED_MESSAGE =
  'The series changed while the voice was being assigned, so nothing was changed. Please try again.';

type Row = BorrowableRow & {
  declinedVoiceFrom?: string[];
  declinedVoiceUuids?: string[];
};

/** The one link id and uuid every written row takes. `kept`: the uuid is the picked row's own;
    otherwise it is a fresh one. */
export interface SharedIdentity {
  voiceId: string;
  voiceUuid: string;
  kept: boolean;
}

/** Everything the plan decided on: a difference inside the locks means it is stale. */
export const seriesFingerprint = (pickedRow: unknown, series: SeriesBooks, to: SharedIdentity): string =>
  JSON.stringify([pickedRow, series.books, to.voiceId, to.kept ? to.voiceUuid : null]);

export const hashOf = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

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

/** The identity of "all": the rebaseline's key rule (`seriesGroupKey`, #6597), and the picked
    row's uuid. A lent or separated uuid is not spread, nor one that names a My voices entry
    (#6456), nor one whose file a row this write leaves alone renders (#6597). */
export async function sharedIdentity(a: {
  bookDir: string;
  bookId: string;
  /** The picked book's rows. */
  rows: Row[];
  characterId: string;
  series: SeriesBooks;
}): Promise<SharedIdentity> {
  const picked = a.rows.find((r) => r.id === a.characterId)!;
  const rows = a.rows as ChainRow[];
  const chain = await sourceChain({ row: picked as ChainRow, bookId: a.bookId, bookDir: a.bookDir, rows });
  const person = await assignGroup(chain.seriesBooks, resolve(a.bookDir), a.characterId, chain.chainOf);

  /* The rows "all" writes: inside the group, also one the picked row's own "Don't reuse" mark
     calls `apart`, as the write drops that mark. */
  const writes = new Map<string, string[]>([[a.bookId, [a.characterId]]]);
  for (const book of writtenBooks(a.series)) {
    writes.set(
      book.entry.bookId,
      book.rows.filter((r) => r.state === 'same' || r.state === 'differs').map((r) => r.id),
    );
  }
  const voiceId = seriesGroupKey<ChainRow>(chain.top.row, {
    linkId: voiceLinkId(asRejoining(picked), a.rows),
    books: chain.seriesBooks,
    linkIdOf: (row, inRows) => voiceLinkId(asRejoining(row), inRows),
    isMember: (row, bookId, inRows) =>
      !!writes.get(bookId)?.includes(row.id) || person.membership(row, { dir: '', bookId, rows: inRows }) === 'in',
  });

  const lent = borrowsVoiceLink(asRejoining(picked), a.rows);
  const own = lent ? undefined : picked.voiceUuid;
  const kept =
    !!own &&
    !(await isLibraryVoiceUuidOnRecheck(own)) &&
    !(await onRecheck(() => isSeparatedVoice(own))) && // #6665
    !(await voiceFileRenderedOutside(a.bookDir, rows, picked as ChainRow, writes));
  return { voiceId, voiceUuid: kept ? own : nanoid(), kept };
}

export interface KeptDesigns {
  /** The identity to write: its uuid is the first copy's when a copy was made. */
  to: SharedIdentity;
  /** By book folder and character id: the copy a row's designed Qwen voice moves to. */
  rows: Map<string, { fromKey: string; copy: VoiceCopy }>;
  undo: () => Promise<void>;
}

/* #6597 -- a row that already plays the library voice keeps its designed Qwen slot. That file is
   named after the row's uuid, so on another uuid it needs a copy (#6592). One file per uuid: rows
   on the first file share the series uuid, a row on another file gets a uuid of its own. When the
   picked row's uuid is kept, its own file is that first one and is not copied. A file that is gone
   has nothing to take along. */
export async function copyKeptDesigns(series: SeriesBooks, to: SharedIdentity): Promise<KeptDesigns> {
  const bySource = new Map<string, VoiceCopy>();
  const rows: KeptDesigns['rows'] = new Map();
  const undo = async (): Promise<void> => {
    for (const copy of bySource.values()) await copy.undo();
  };
  let voiceUuid = to.voiceUuid;
  try {
    for (const book of writtenBooks(series)) {
      for (const r of book.rows) {
        const stored = r.stored as Row;
        const qwen = stored.overrideTtsVoices?.qwen;
        if (r.state !== 'same' || !qwen?.name || qwen.libraryUuid) continue;
        const fromKey = qwenStorageKey(stored, r.id);
        if (to.kept && fromKey === `qwen-${to.voiceUuid}`) continue;
        let copy = bySource.get(fromKey);
        if (!copy) {
          try {
            copy = await mintVoiceCopy(fromKey, true, true);
          } catch (e) {
            if (e instanceof VoiceFilesMissingError) continue;
            throw e;
          }
          if (!to.kept && bySource.size === 0) voiceUuid = copy.voiceUuid;
          bySource.set(fromKey, copy);
        }
        rows.set(`${book.bookDir}|${r.id}`, { fromKey, copy });
      }
    }
  } catch (e) {
    await undo();
    throw e;
  }
  return { to: { ...to, voiceUuid }, rows, undo };
}

/* #6585 -- `qwen`, with each name under the key left behind on the copy's. A variant the copy
   does not carry goes. */
export function onCopy<T extends object>(
  qwen: T,
  { fromKey, copy }: { fromKey: string; copy?: VoiceCopy },
): T {
  const slot = { ...qwen } as T & { name?: string; variants?: Record<string, { name: string }> };
  if (slot.name === fromKey) slot.name = copy!.key;
  const variants = Object.entries(slot.variants ?? {}).flatMap(([emotion, v]) => {
    if (!v.name.startsWith(`${fromKey}__`)) return [[emotion, v] as const];
    return copy!.emotions.includes(emotion) ? [[emotion, { ...v, name: `${copy!.key}__${emotion}` }] as const] : [];
  });
  if (variants.length) slot.variants = Object.fromEntries(variants);
  else delete slot.variants;
  return slot;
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
  { to, rows: copies }: KeptDesigns,
  withVoice: (row: T, engine: TtsEngine) => T,
  withoutMarks: (row: T) => T,
  /** The `linkedVoice` mark of a written row, made from the row as it was. */
  marked: (was: T, next: T, bookDir: string) => T,
): Promise<CastWrite[]> {
  return Promise.all(
    writtenBooks(series).map(async ({ entry, bookDir, rows }) => {
      const cast = await readJson<{ characters: T[] }>(castJsonPath(bookDir));
      if (!cast) throw new Error(SERIES_CHANGED_MESSAGE);
      const live = await withoutDeadSlots(cast.characters);
      const characters = cast.characters.map((stored, i) => {
        const planned = rows.find((r) => r.id === stored.id);
        if (planned?.state === 'same') {
          const next = onSharedVoice(withoutMarks(stored), to);
          const moved = copies.get(`${bookDir}|${stored.id}`);
          if (!moved) return marked(stored, next, bookDir);
          return marked(stored, {
            ...next,
            /* A row on another file than the first keeps to its own copy. */
            voiceUuid: moved.copy.voiceUuid,
            overrideTtsVoices: {
              ...next.overrideTtsVoices,
              qwen: onCopy(next.overrideTtsVoices!.qwen as Parameters<typeof onCopy>[0], moved),
            },
          }, bookDir);
        }
        if (planned?.state !== 'differs') return stored;
        let base = normaliseCastCharacter(live[i] as unknown as CastCharacter) as unknown as T;
        /* #6243 — a borrowed link goes, as before any write of the row's own voice. */
        if (borrowsVoiceLink(asRejoining(stored), cast.characters)) base = withoutVoiceLink(base);
        return marked(stored, onSharedVoice(withVoice(withoutMarks(base), planned.engine), to), bookDir);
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
