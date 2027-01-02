/* #4948 (plan 312) — the other books of a series that hold the person a My voice is
   being assigned to, and what assigning it in all of them would do to each. */

import { resolve } from 'node:path';
import type { CastCharacter } from '../tts/synthesise-chapter.js';
import type { TtsEngine } from '../tts/index.js';
import { isCloneEngine } from '../tts/clone-engines.js';
import { resolveCharacterEngine } from '../tts/per-character-engine.js';
import { resolveVoiceForCopy } from '../tts/resolve-voice-for-copy.js';
import { withoutDeadSlots } from '../workspace/borrowed-voice-link.js';
import { bookStateLanguageOrNull, type BookStateJson } from '../workspace/scan.js';
import { scanSeriesBooksStrict } from '../workspace/series-full-cast-scan.js';
import { assignGroup, sourceChain, type ChainRow, type GroupBook } from '../workspace/series-voice-group.js';
import { normaliseCastCharacter } from './voices.js';

export interface SeriesBookEntry {
  bookId: string;
  title: string;
  state: 'not_confirmed' | 'other_language' | 'kept_different' | 'same' | 'differs';
  replaces: 'designed' | 'my_voice' | 'clone' | null;
  switchEngine: boolean;
  borrows: boolean;
}

export interface SeriesBooks {
  seriesBooks: SeriesBookEntry[];
  /** The books "Only this book" marks the picked row as apart from. */
  declineBooks: string[];
  /** Server-side only: the matched rows of each entry's book, for "All books". */
  books: SeriesBookRows[];
}

export interface SeriesBookRows {
  entry: SeriesBookEntry;
  bookDir: string;
  rows: Array<{
    id: string;
    state: SeriesBookEntry['state'];
    engine: TtsEngine;
    stored: unknown;
    /** `heldVoices` of the row. */
    held: unknown;
  }>;
}

type Row = ChainRow & CastCharacter;
type Facts = Pick<SeriesBookEntry, 'replaces' | 'switchEngine'> & {
  plays: boolean;
  engine: TtsEngine;
  held: unknown;
};

/* Which voices an answer would replace on a row, by identity: its Qwen voice (its own, or
   the one its link gives it) and its Coqui slot. `copy` is `resolveVoiceForCopy(row)`. */
export function heldVoices(row: CastCharacter, copy: Awaited<ReturnType<typeof resolveVoiceForCopy<CastCharacter>>>) {
  const qwen = (copy.kind === 'voice' ? copy.row : row).overrideTtsVoices?.qwen;
  return [copy.kind, ...[qwen, row.overrideTtsVoices?.coqui].map((s) => [s?.name ?? null, s?.libraryUuid ?? null])];
}

/* What the row plays now, and what writing `voiceUuid` on it would replace. `row` has its
   dead slots left out. */
async function voiceFacts(
  row: Row,
  voiceUuid: string,
  writesCoqui: boolean,
  defaultEngine: TtsEngine,
): Promise<Facts> {
  const routed = resolveCharacterEngine(row, defaultEngine);
  const switchEngine = !isCloneEngine(routed) || (routed === 'coqui' && !writesCoqui);
  const copy = await resolveVoiceForCopy(row);
  const slots = row.overrideTtsVoices;
  let plays = false;
  if (!switchEngine && isCloneEngine(routed)) {
    const own = slots?.[routed];
    const held = own?.name || own?.libraryUuid || copy.kind !== 'voice' ? own : copy.row.overrideTtsVoices?.[routed];
    plays = held?.libraryUuid === voiceUuid;
  }
  const engine: TtsEngine = switchEngine ? 'qwen' : routed;
  const held = heldVoices(row, copy);
  if (plays) return { plays, switchEngine, engine, held, replaces: null };

  const found = new Set<SeriesBookEntry['replaces']>();
  if (slots?.qwen?.libraryUuid !== voiceUuid && copy.kind !== 'none') {
    if (copy.kind === 'cloned') found.add('clone');
    else if (copy.kind === 'voice') {
      const slot = copy.row.overrideTtsVoices?.qwen;
      found.add(!slot?.libraryUuid ? 'designed' : slot.provenance === 'cloned' ? 'clone' : 'my_voice');
    } else found.add('designed'); // a linked book could not be read: something may be there
  }
  const coqui = slots?.coqui;
  if (writesCoqui && coqui?.libraryUuid && coqui.libraryUuid !== voiceUuid) {
    found.add(coqui.provenance === 'cloned' ? 'clone' : 'my_voice');
  }
  const replaces = (['clone', 'my_voice', 'designed'] as const).find((k) => found.has(k)) ?? null;
  return { plays, switchEngine, engine, held, replaces };
}

/* The same for the pick of a ready-made voice (plan 317). Every engine slot is part of `held`, so a
   voice changed since the question is seen. */
async function pickFacts(
  row: Row,
  pick: { engine: TtsEngine; name: string },
  defaultEngine: TtsEngine,
): Promise<Facts> {
  const routed = resolveCharacterEngine(row, defaultEngine);
  const slots = row.overrideTtsVoices;
  const copy = await resolveVoiceForCopy(row);
  const held = [...heldVoices(row, copy), routed, Object.entries(slots ?? {}).map(([engine, s]) => [engine, s?.name ?? null]).sort()];
  const plays = playsPick(row, pick, defaultEngine);
  const qwen = slots?.qwen;
  const replaces = plays || !qwen ? null : qwen.provenance === 'cloned' ? 'clone' : qwen.libraryUuid ? 'my_voice' : 'designed';
  return { plays, switchEngine: routed !== pick.engine, engine: pick.engine, held, replaces };
}

export const playsPick = (row: CastCharacter, pick: { engine: TtsEngine; name: string }, defaultEngine: TtsEngine): boolean =>
  resolveCharacterEngine(row, defaultEngine) === pick.engine && row.overrideTtsVoices?.[pick.engine]?.name === pick.name;

export async function findSeriesBooks(a: {
  bookDir: string;
  bookId: string;
  state: BookStateJson;
  /** The picked book's rows, as read inside its cast lock. */
  rows: unknown[];
  characterId: string;
  /* The My voice being assigned, or the ready-made voice being picked. */
  voiceUuid?: string;
  writesCoqui?: boolean;
  pick?: { engine: TtsEngine; name: string };
  defaultEngine: TtsEngine;
}): Promise<SeriesBooks> {
  const none: SeriesBooks = { seriesBooks: [], declineBooks: [], books: [] };
  if (a.state.isStandalone === true) return none;
  const pickedDir = resolve(a.bookDir);
  const others = (await scanSeriesBooksStrict(a.state.author, a.state.series, a.bookDir)).filter(
    (b) => resolve(b.bookDir) !== pickedDir && b.state.bookId !== a.bookId,
  );
  if (others.length === 0) return none;
  const group = (dir: string, bookId: string, rows: unknown[]): GroupBook => ({ dir, bookId, rows: rows as Row[] });
  const scanned = others.map((b) => ({
    ...b,
    group: group(resolve(b.bookDir), b.state.bookId, b.characters),
  }));
  const home = group(pickedDir, a.bookId, a.rows);
  const row = home.rows.find((r) => r.id === a.characterId);
  if (!row) throw new Error('The picked character is not in her book.');
  const { chainOf } = await sourceChain({ row, bookId: a.bookId, bookDir: a.bookDir, rows: home.rows });
  const person = await assignGroup([home, ...scanned.map((s) => s.group)], pickedDir, a.characterId, chainOf);

  const language = bookStateLanguageOrNull(a.state);
  const position = a.state.seriesPosition;
  const out = none;
  scanned.sort(
    (x, y) =>
      (x.state.seriesPosition ?? 0) - (y.state.seriesPosition ?? 0) || x.state.title.localeCompare(y.state.title),
  );
  for (const book of scanned) {
    const matched = book.group.rows.flatMap((row, i) => {
      const membership = person.membership(row, book.group);
      return membership === 'no' ? [] : [{ row, i, membership }];
    });
    if (matched.length === 0) continue;
    const theirs = bookStateLanguageOrNull(book.state);
    const bookState = !book.state.castConfirmed
      ? ('not_confirmed' as const)
      : language === null || theirs !== language
        ? ('other_language' as const)
        : null;
    const live = (await withoutDeadSlots(book.group.rows)) as Row[];
    const judged = await Promise.all(
      matched.map(async ({ row, i, membership }) => {
        const shown = normaliseCastCharacter(live[i]) as Row;
        const facts = a.pick
          ? await pickFacts(shown, a.pick, a.defaultEngine)
          : await voiceFacts(shown, a.voiceUuid!, !!a.writesCoqui, a.defaultEngine);
        const state: SeriesBookEntry['state'] =
          bookState ??
          (person.keepsItselfApart(row)
            ? 'kept_different'
            : facts.plays && membership === 'in'
              ? 'same'
              : 'differs');
        return { ...facts, id: row.id, stored: row, state, borrows: person.borrows(live[i]) || person.borrows(row) };
      }),
    );
    /* One entry per book: of several rows, the ones "all" would write speak for it. */
    const state = (['differs', 'kept_different'] as const).find((s) => judged.some((j) => j.state === s)) ?? judged[0].state;
    const speaking = judged.filter((j) => j.state === state);
    const entry: SeriesBookEntry = {
      bookId: book.state.bookId,
      title: book.state.title,
      state,
      replaces: (['clone', 'my_voice', 'designed'] as const).find((k) => speaking.some((j) => j.replaces === k)) ?? null,
      switchEngine: speaking.some((j) => j.switchEngine),
      borrows: judged.some((j) => j.borrows),
    };
    out.seriesBooks.push(entry);
    out.books.push({
      entry,
      bookDir: book.bookDir,
      rows: judged.map((j) => ({ id: j.id, state: j.state, engine: j.engine, stored: j.stored, held: j.held })),
    });
    const theirPosition = book.state.seriesPosition;
    const later = position != null && theirPosition != null && theirPosition > position;
    if (entry.state === 'differs' && !entry.borrows && !later) out.declineBooks.push(entry.bookId);
  }
  return out;
}
