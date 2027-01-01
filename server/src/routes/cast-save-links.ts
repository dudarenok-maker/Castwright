/* Plan 317, decision 17: a cast save that drops a link takes no voice. The row keeps what it played
   only through the link, as its own; what the save itself brings wins.

   Decision 15: a cast save that moves a link to a different character (the automatic match) moves
   only the link. The row keeps the voice it plays, as its own, and the voice values in the save are
   not used. A link made by hand never gets here (`keepHandLinks`).

   `judgeDroppedLinks` and `judgeMovedLinks` are the slow halves and run with no cast lock held. */
import { borrowsVoiceLink } from '../workspace/borrowed-voice-link.js';
import { dropLink, hasAnyVoice, takeFromLink, withLinkId } from '../workspace/linked-voice.js';
import { castJsonPath, castReuseCarryoverJsonPath } from '../workspace/paths.js';
import { findBookByBookId } from '../workspace/scan.js';
import { linksNameOnePerson } from '../workspace/series-voice-group.js';
import { readJson } from '../workspace/state-io.js';
import {
  discardUnusedVoiceCopies,
  judgeBorrowedIdRemoval,
  judgeSaveRemoval,
  linkVoiceFields,
  type LinkableCharacter,
  type SaveRemoval,
} from '../workspace/series-reuse-link.js';
import { castAsRendered, normaliseCastCharacter } from '../tts/cast-as-rendered.js';
import type { CastCharacter } from '../tts/synthesise-chapter.js';
import { prepareLink, rowIn, type Prepared, type Row as LinkRow } from './prepare-link.js';
import { mintVoiceCopy } from './qwen-voice.js';

type Row = CastCharacter & LinkableCharacter;
type Slot = { name?: string; libraryUuid?: string };

const rowsOf = (cast: unknown): Row[] => {
  const rows = (cast as { characters?: unknown } | null | undefined)?.characters;
  return Array.isArray(rows) ? (rows as Row[]) : [];
};

interface Judged {
  /** `null`: it could not be judged, so the row keeps its link or id. */
  removal: SaveRemoval | null;
  /** The row on disk as a render saw it before the save: a value equal to it was only sent back. */
  shown?: Row;
}

export interface DroppedLinks {
  rows: Map<string, Judged>;
  discard: (written: ReadonlyArray<object>) => Promise<void>;
}

/* The stored rows whose link, or borrowed id, this save drops. */
function dropping(existing: unknown, patch: unknown): Row[] {
  const incoming = new Map(rowsOf(patch).map((r) => [r?.id, r]));
  const disk = rowsOf(existing);
  return disk.filter((old) => {
    const next = incoming.get(old.id);
    if (!next || next.matchedFrom) return false;
    if (old.matchedFrom) return true;
    return (
      (next.voiceId ?? old.id) === old.id &&
      /* A marked id stays (`preserveSharedVoiceIdOnCastWrite`), so only an unmarked one can go. */
      old.ownVoiceId !== old.voiceId &&
      borrowsVoiceLink(old, disk)
    );
  });
}

/** Has the save anything to judge? Cheap, so it is asked under the cast lock. */
export const dropsLinks = (existing: unknown, patch: unknown): boolean =>
  dropping(existing, patch).length > 0;

export async function judgeDroppedLinks(existing: unknown, patch: unknown): Promise<DroppedLinks> {
  const disk = rowsOf(existing);
  const copyVoice = (key: string, withVariants: boolean) => mintVoiceCopy(key, withVariants, true);
  const rows = new Map<string, Judged>();
  for (const old of dropping(existing, patch)) {
    const removal = old.matchedFrom
      ? await judgeSaveRemoval(old, disk, copyVoice)
      : await judgeBorrowedIdRemoval(old, copyVoice);
    if (removal === undefined) continue;
    const shown = removal ? (await castAsRendered(disk)).find((r) => r.id === old.id) : undefined;
    rows.set(old.id, { removal, shown });
  }
  const copies = new Map(
    [...rows].flatMap(([id, j]) => (j.removal ? [[id, j.removal] as const] : [])),
  );
  return { rows, discard: (written) => discardUnusedVoiceCopies(copies, written) };
}

/** Under the cast lock: the rows whose link (or borrowed id) has to stay, because the voice could
    not be read or the row changed since it was judged. */
export function keptLinks(links: DroppedLinks, existing: unknown): Set<string> {
  const kept = new Set<string>();
  for (const old of rowsOf(existing)) {
    const judged = links.rows.get(old.id);
    if (judged && judged.removal?.judged !== linkVoiceFields(old)) kept.add(old.id);
  }
  return kept;
}

/** The save's rows with the stored link and id put back on the kept ones, so that everything else is
    saved as for a row whose link did not change. */
export function withKeptLinks(patch: unknown, existing: unknown, kept: Set<string>): unknown {
  if (!kept.size) return patch;
  const disk = new Map(rowsOf(existing).map((r) => [r.id, r]));
  const characters = rowsOf(patch).map((row) => {
    if (!kept.has(row.id)) return row;
    const old = disk.get(row.id)!;
    const next: Row = { ...row, voiceId: old.voiceId };
    if (old.matchedFrom) {
      next.matchedFrom = old.matchedFrom;
      next.matchFactors = old.matchFactors;
    }
    return next;
  });
  return { ...(patch as object), characters };
}

/* A page sends a slot back by its name alone, too. */
const echoes = (slot: Slot, held: Slot | undefined): boolean =>
  !!held &&
  slot.name === held.name &&
  (slot.libraryUuid === undefined || slot.libraryUuid === held.libraryUuid);

/* `row` is the row the save would write, `next` the judged one. A voice the save brings (not the
   stored one and not one sent back) stays; `next` fills the rest. */
function merged(row: Row, old: Row, shown: Row, next: Row): Row {
  const was = normaliseCastCharacter(old);
  const brought = (key: 'ttsEngine' | 'voiceStyle' | 'voiceUuid'): boolean =>
    !!row[key] && row[key] !== was[key] && row[key] !== shown[key];

  const slots: Record<string, Slot> = { ...next.overrideTtsVoices };
  let ownQwen = brought('voiceUuid') && row.voiceUuid !== next.voiceUuid;
  for (const [engine, slot] of Object.entries(row.overrideTtsVoices ?? {}) as [
    keyof NonNullable<Row['overrideTtsVoices']>,
    Slot,
  ][]) {
    if (!slot || echoes(slot, was.overrideTtsVoices?.[engine])) continue;
    if (echoes(slot, shown.overrideTtsVoices?.[engine])) continue;
    slots[engine] = slot;
    if (engine === 'qwen') ownQwen = true;
  }
  if (ownQwen) {
    const own = row.overrideTtsVoices?.qwen;
    if (own) slots.qwen = own;
    else delete slots.qwen;
  }
  return {
    ...row,
    overrideTtsVoices: Object.keys(slots).length ? (slots as Row['overrideTtsVoices']) : undefined,
    voiceUuid: ownQwen ? row.voiceUuid : next.voiceUuid,
    ttsEngine: brought('ttsEngine') ? row.ttsEngine : next.ttsEngine,
    voiceStyle: brought('voiceStyle') ? row.voiceStyle : next.voiceStyle,
  };
}

const dropEmpty = (row: Row): Row =>
  Object.fromEntries(Object.entries(row).filter(([, v]) => v !== undefined)) as unknown as Row;

/** The save's rows, after the guards, with each dropped link's voice stored on its row. */
export function applyDroppedLinks(
  patch: unknown,
  existing: unknown,
  links: DroppedLinks,
  kept: Set<string>,
): unknown {
  if (!links.rows.size) return patch;
  const disk = new Map(rowsOf(existing).map((r) => [r.id, r]));
  const characters = rowsOf(patch).map((row) => {
    const { removal, shown } = links.rows.get(row.id) ?? {};
    const old = disk.get(row.id);
    if (!removal || !shown || !old || kept.has(row.id)) return row;
    const next = removal.next as Row;
    let out = merged(row, old, shown as Row, next);
    if (old.matchedFrom) {
      delete out.matchedFrom;
      delete out.matchFactors;
      delete out.linkedVoice;
      if (out.voiceState === 'reused') out.voiceState = next.voiceState;
      if (hasAnyVoice(out)) out = dropLink(out);
      else {
        out.voiceId = out.id;
        delete out.ownVoiceId;
      }
    }
    return dropEmpty(out);
  });
  return { ...(patch as object), characters };
}

type Link = { bookId: string; characterId: string };

const fullLink = (row: Row | undefined): Link | undefined => {
  const { bookId, characterId } = (row?.matchedFrom ?? {}) as Partial<Link>;
  return bookId && characterId ? { bookId, characterId } : undefined;
};

/* The stored rows whose link this save moves to another row. */
function moving(existing: unknown, patch: unknown): Array<{ old: Row; from: Link; to: Link }> {
  const incoming = new Map(rowsOf(patch).map((r) => [r?.id, r]));
  return rowsOf(existing).flatMap((old) => {
    const from = fullLink(old);
    const to = fullLink(incoming.get(old.id));
    if (!from || !to) return [];
    return from.bookId === to.bookId && from.characterId === to.characterId
      ? []
      : [{ old, from, to }];
  });
}

export const movesLinks = (existing: unknown, patch: unknown): boolean =>
  moving(existing, patch).length > 0;

interface Move {
  /** What it was judged on (`linkVoiceFields`). */
  judged: string;
  /** The row with the new link's voice fields. Absent: it could not be judged. */
  voiced?: Row;
  removal?: SaveRemoval;
  prepared?: Prepared;
}

export interface MovedLinks {
  /** `'today'`: a move within one person, which is saved as any changed link. */
  rows: Map<string, Move | 'today'>;
  discard: (written: ReadonlyArray<object>) => Promise<void>;
}

/* The row `old` under the link `to`: first all it plays through the old link is stored as its own
   (as when a link is removed), then the new link fills the gaps. */
async function judgeMove(
  old: Row,
  disk: Row[],
  to: Link,
  language: string,
  move: Move,
): Promise<void> {
  const copyVoice = (key: string, withVariants: boolean) => mintVoiceCopy(key, withVariants, true);
  const removal = await judgeSaveRemoval(old, disk, copyVoice);
  if (!removal) return;
  move.removal = removal;
  const him = await rowIn(to.bookId, to.characterId);
  const book = await findBookByBookId(to.bookId);
  if (!him || !book) return;
  const cast =
    (await readJson<{ characters?: LinkRow[] }>(castJsonPath(book.bookDir))) ??
    (await readJson<{ characters?: LinkRow[] }>(castReuseCarryoverJsonPath(book.bookDir)));
  const prepared = await prepareLink({
    rows: disk.map((r) => (r.id === old.id ? removal.next : r)) as unknown as LinkRow[],
    characterId: old.id,
    language,
    target: { bookId: to.bookId, characterId: him.id, rows: cast?.characters ?? [] },
    byHand: false,
    allOwn: true,
  });
  move.prepared = prepared;
  const taken = takeFromLink(prepared.row, prepared.voice, to, prepared.context);
  move.voiced = withLinkId(prepared.row, taken, prepared.voiceId) as unknown as Row;
}

/** `language`: of the book being saved. */
export async function judgeMovedLinks(
  existing: unknown,
  patch: unknown,
  language: string,
): Promise<MovedLinks> {
  const disk = rowsOf(existing);
  const rows: MovedLinks['rows'] = new Map();
  for (const { old, from, to } of moving(existing, patch)) {
    const move: Move = { judged: linkVoiceFields(old) };
    rows.set(old.id, move);
    try {
      if (await linksNameOnePerson(from, to)) rows.set(old.id, 'today');
      else await judgeMove(old, disk, to, language, move);
    } catch (e) {
      console.warn(`[cast-save-links] could not move the link of ${old.id}; it stays`, e);
    }
  }
  const discard = async (written: ReadonlyArray<object>): Promise<void> => {
    const moves = [...rows].flatMap(([id, m]) => (m === 'today' ? [] : [[id, m] as const]));
    await discardUnusedVoiceCopies(
      new Map(moves.flatMap(([id, m]) => (m.removal ? [[id, m.removal] as const] : []))),
      written,
    );
    for (const [id, { voiced, prepared }] of moves) {
      const landed = (written as Row[]).some(
        (r) => r.id === id && !!voiced && r.voiceUuid === voiced.voiceUuid && !!r.linkedVoice,
      );
      if (!landed) await prepared?.undo();
    }
  };
  return { rows, discard };
}

/* What a link decides on a row, besides `matchedFrom` itself. */
const VOICE_FIELDS = [
  'voiceId',
  'voiceUuid',
  'ttsEngine',
  'voiceStyle',
  'overrideTtsVoice',
  'overrideTtsVoices',
  'linkedVoice',
  'ownVoiceId',
  'sharedVoiceId',
] as const;

function withFields(row: Row, source: Row, fields: readonly string[]): Row {
  const next = { ...row } as unknown as Record<string, unknown>;
  for (const key of fields) {
    const value = (source as unknown as Record<string, unknown>)[key];
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  return next as unknown as Row;
}

/* Under the cast lock: each row that moves, but for one within one person, through `change`. */
function onMoved(
  patch: unknown,
  existing: unknown,
  links: MovedLinks | undefined,
  change: (row: Row, old: Row, move: Move | undefined) => Row,
): unknown {
  const old = new Map(
    moving(existing, patch)
      .filter((m) => links?.rows.get(m.old.id) !== 'today')
      .map((m) => [m.old.id, m.old]),
  );
  if (!old.size) return patch;
  const characters = rowsOf(patch).map((row) => {
    const was = old.get(row.id);
    return was ? change(row, was, links?.rows.get(row.id) as Move | undefined) : row;
  });
  return { ...(patch as object), characters };
}

/** Before the guards: a moved row carries the voice on disk, so that the save's own voice values
    (a page may already show the new character's voice) are neither used nor judged. */
export const withStoredVoices = (
  patch: unknown,
  existing: unknown,
  links: MovedLinks | undefined,
): unknown =>
  onMoved(patch, existing, links, (row, old) => {
    const next = withFields(row, old, VOICE_FIELDS) as Row & { borrowedVoice?: unknown };
    delete next.borrowedVoice;
    return next;
  });

/** After the fills: each moved row gets the judged voice under its new link. One that could not be
    judged, or that changed since, stays as it is on disk, old link and all. `saved`: the rows the
    save would write; `patch`: the rows as sent, which decide what moves. */
export function applyMovedLinks(
  saved: unknown,
  patch: unknown,
  existing: unknown,
  links: MovedLinks | undefined,
): unknown {
  const moved = new Map(
    moving(existing, patch)
      .filter((m) => links?.rows.get(m.old.id) !== 'today')
      .map((m) => [m.old.id, m]),
  );
  if (!moved.size) return saved;
  const characters = rowsOf(saved).map((row) => {
    const { old, to } = moved.get(row.id) ?? {};
    if (!old || !to) return row;
    const move = links?.rows.get(row.id) as Move | undefined;
    if (!move?.voiced || move.judged !== linkVoiceFields(old)) {
      return withFields(row, old, [...VOICE_FIELDS, 'matchedFrom', 'matchFactors', 'voiceState']);
    }
    /* A link the match moved is not one made by hand. */
    const link = { ...(row.matchedFrom as Link & { byHand?: boolean }) };
    delete link.byHand;
    return { ...withFields(row, move.voiced, VOICE_FIELDS), matchedFrom: link } as Row;
  });
  return { ...(saved as object), characters };
}
