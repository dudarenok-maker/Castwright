/* Plan 317, decision 17: a cast save that drops a link takes no voice. The row keeps what it played
   only through the link, as its own; what the save itself brings wins.

   Decision 15: a cast save that moves a link to a different character (the automatic match) moves
   only the link. The row keeps the voice it plays, as its own, and the voice values in the save are
   not used. A link made by hand never gets here (`keepHandLinks`). A first link by the match keeps
   what the row holds in the same way. A move within one person who has the same voice there is not a
   move: what was lent stays lent, under the new link.

   `judgeDroppedLinks` and `judgeMovedLinks` are the slow halves and run with no cast lock held. */
import { borrowsVoiceLink } from '../workspace/borrowed-voice-link.js';
import {
  dropLink,
  hasAnyVoice,
  lentOf,
  markedForItsLink,
  markFilled,
  ownValue,
  playingEngine,
  takeFromLink,
  withLinkId,
  type LinkedVoice,
  type RenderContext,
} from '../workspace/linked-voice.js';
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
  type VoiceCopyMade,
} from '../workspace/series-reuse-link.js';
import { castAsRendered, normaliseCastCharacter } from '../tts/cast-as-rendered.js';
import type { CastCharacter } from '../tts/synthesise-chapter.js';
import { hasClonedProvenance } from '../tts/clone-engines.js';
import { voiceFileThere } from '../tts/hydrate-reused-voice-workspace.js';
import { engineForModelKey } from '../tts/model-keys.js';
import type { TtsEngine } from '../tts/model-keys.js';
import { qwenStorageKey } from '../tts/voice-mapping.js';
import { getResolvedTtsModelKey } from '../workspace/user-settings.js';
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

/* The stored rows whose link this save moves to another row, and those that get their first one
   from the match (`from` absent; a hand link's route has written the disk before its page saves). */
function moving(existing: unknown, patch: unknown): Array<{ old: Row; from?: Link; to: Link }> {
  const incoming = new Map(rowsOf(patch).map((r) => [r?.id, r]));
  return rowsOf(existing).flatMap((old) => {
    const next = incoming.get(old.id);
    const to = fullLink(next);
    if (!to) return [];
    if (!old.matchedFrom) {
      return (next!.matchedFrom as { byHand?: boolean }).byHand ? [] : [{ old, to }];
    }
    const from = fullLink(old);
    if (!from || (from.bookId === to.bookId && from.characterId === to.characterId)) return [];
    return [{ old, from, to }];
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
  rows: Map<string, Move>;
  discard: (written: ReadonlyArray<object>) => Promise<void>;
}

interface Judging {
  disk: Row[];
  to: Link;
  /** Of the book being saved. */
  language: string;
  move: Move;
}

const castOf = async (bookId: string): Promise<LinkRow[] | undefined> => {
  const book = await findBookByBookId(bookId);
  if (!book) return undefined;
  const cast =
    (await readJson<{ characters?: LinkRow[] }>(castJsonPath(book.bookDir))) ??
    (await readJson<{ characters?: LinkRow[] }>(castReuseCarryoverJsonPath(book.bookDir)));
  return cast?.characters ?? [];
};

/* `row`, with everything it keeps already on it, under the new link. `allOwn`: nothing on it is
   lent; otherwise its mark, which names the new link, says what is. */
async function take(row: Row, allOwn: boolean, j: Judging): Promise<void> {
  const { disk, to, language, move } = j;
  const him = await rowIn(to.bookId, to.characterId);
  const cast = await castOf(to.bookId);
  if (!him || !cast) return;
  const prepared = await prepareLink({
    rows: disk.map((r) => (r.id === row.id ? row : r)) as unknown as LinkRow[],
    characterId: row.id,
    language,
    target: { bookId: to.bookId, characterId: him.id, rows: cast },
    byHand: false,
    allOwn,
  });
  move.prepared = prepared;
  const ready = prepared.row as unknown as Row;
  const qwen = ready.overrideTtsVoices?.qwen;
  /* A designed voice whose file is missing could not be given a uuid. Its file goes by `voiceId`,
     which the link changes, so the row stays. */
  if (allOwn && qwen?.name && !qwen.libraryUuid && !hasClonedProvenance(ready, 'qwen') && !ready.voiceUuid) {
    return;
  }
  const taken = takeFromLink(prepared.row, prepared.voice, to, prepared.context);
  move.voiced = withLinkId(prepared.row, taken, prepared.voiceId) as unknown as Row;
}

/* The row `old` under another character: first all it plays through the old link is stored as its
   own (as when a link is removed), then the new link fills the gaps. */
async function judgeMove(old: Row, j: Judging): Promise<void> {
  const copyVoice = (key: string, withVariants: boolean) => mintVoiceCopy(key, withVariants, true);
  const removal = await judgeSaveRemoval(old, j.disk, copyVoice);
  if (!removal) return;
  j.move.removal = removal;
  await take(removal.next as Row, true, j);
}

/* A first link: what the row holds is its own. A Qwen voice gets the own-voice mark, which
   `withLinkId` moves to the new id. */
async function judgeFirstLink(old: Row, j: Judging): Promise<void> {
  const slot = normaliseCastCharacter(old).overrideTtsVoices?.qwen;
  /* Decision 14: a voice never saved whose file is missing is left alone. */
  if (old.voiceUuid && !slot && !(await voiceFileThere(`qwen-${old.voiceUuid}`))) return;
  const voiceId = old.voiceId ?? old.id;
  await take(slot || old.voiceUuid ? { ...old, voiceId, ownVoiceId: voiceId } : old, true, j);
}

const sameSlot = (a: Slot | undefined, b: Slot | undefined): boolean =>
  !!a && !!b && a.name === b.name && a.libraryUuid === b.libraryUuid;

const qwenFile = (row: Row): string => {
  const entry = row.overrideTtsVoices?.qwen?.libraryUuid;
  return entry ? `qwen-${entry}` : qwenStorageKey(row, row.id);
};

/* Her row and his as a render shows them. Is the voice she plays, and her Qwen file if she has one,
   the same on his row? A clone is never lent. */
function sameVoiceThere(
  hers: Row,
  his: Row,
  context: Pick<RenderContext, 'engine' | 'language'>,
): boolean {
  const qwen = hers.overrideTtsVoices?.qwen;
  if (qwen && (!his.overrideTtsVoices?.qwen || qwenFile(hers) !== qwenFile(his))) return false;
  const engine = playingEngine(hers, context);
  if (!engine || engine !== playingEngine(his, context)) return false;
  if (hasClonedProvenance(hers, engine) || hasClonedProvenance(his, engine)) return false;
  return engine === 'qwen' || sameSlot(hers.overrideTtsVoices?.[engine], his.overrideTtsVoices?.[engine]);
}

/* A readability check copies nothing: the row it judges is never written. */
const noCopy = async (): Promise<VoiceCopyMade> => ({
  voiceUuid: 'unused',
  key: 'qwen-unused',
  emotions: [],
  undo: async () => {},
});

/* `old` with what it plays only through its link stored on it, marked under the link `to`: lent
   where `his` row has the same value, its own elsewhere. */
async function lentUnder(old: Row, hers: Row, his: Row, from: Link, to: Link): Promise<Row> {
  const held = normaliseCastCharacter(old);
  const slots: Record<string, Slot> = { ...held.overrideTtsVoices };
  for (const [engine, slot] of Object.entries(hers.overrideTtsVoices ?? {}) as [TtsEngine, Slot][]) {
    if (!slots[engine] && !hasClonedProvenance(hers, engine)) slots[engine] = slot;
  }
  const before: Row = {
    ...old,
    matchedFrom: { ...old.matchedFrom, ...to },
    linkedVoice: markedForItsLink(old) ? { ...old.linkedVoice!, from: to } : { from: to },
  };
  const filled: Row = {
    ...before,
    overrideTtsVoices: slots as Row['overrideTtsVoices'],
    voiceUuid: old.voiceUuid ?? (held.overrideTtsVoices?.qwen ? undefined : hers.voiceUuid),
    ttsEngine: old.ttsEngine ?? hers.ttsEngine,
    voiceStyle: old.voiceStyle ?? hers.voiceStyle,
  };
  const lender = await rowIn(from.bookId, from.characterId);
  let next = markFilled(before, dropEmpty(filled), lender?.voiceUuid);
  for (const engine of lentOf(next).slots) {
    if (engine === 'qwen') continue;
    if (!sameSlot(next.overrideTtsVoices?.[engine], his.overrideTtsVoices?.[engine])) {
      next = ownValue(next, engine);
    }
  }
  const mark: LinkedVoice = structuredClone(next.linkedVoice ?? { from: to });
  if (next.ttsEngine !== his.ttsEngine) delete mark.ttsEngine;
  if (next.voiceStyle !== his.voiceStyle) delete mark.voiceStyle;
  return { ...next, linkedVoice: mark };
}

/* A move between two rows of one person who has the same voice there is not a move (decision 5):
   what was lent stays lent, with no copy. `false`: it is a move. */
async function judgeSamePerson(old: Row, from: Link, j: Judging): Promise<boolean> {
  const { disk, to, language } = j;
  if (!(await linksNameOnePerson(from, to))) return false;
  /* The old linked row or a My voices entry cannot be read: the row stays. */
  if (!(await judgeSaveRemoval(old, disk, noCopy))) return true;
  const him = await rowIn(to.bookId, to.characterId);
  const cast = await castOf(to.bookId);
  if (!him || !cast) return true;
  const hers = (await castAsRendered(disk)).find((r) => r.id === old.id) as Row;
  const his = (await castAsRendered(cast as unknown as Row[])).find((r) => r.id === him.id) as Row;
  const context = { engine: engineForModelKey(getResolvedTtsModelKey()), language };
  if (!sameVoiceThere(hers, his, context)) return false;
  await take(await lentUnder(old, hers, his, from, to), false, j);
  return true;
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
    const judging: Judging = { disk, to, language, move };
    try {
      if (!from) await judgeFirstLink(old, judging);
      else if (!(await judgeSamePerson(old, from, judging))) await judgeMove(old, judging);
    } catch (e) {
      console.warn(`[cast-save-links] could not move the link of ${old.id}; it stays`, e);
    }
  }
  const discard = async (written: ReadonlyArray<object>): Promise<void> => {
    const moves = [...rows];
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

/* Under the cast lock: each row that moves, through `change`. */
function onMoved(
  patch: unknown,
  existing: unknown,
  links: MovedLinks | undefined,
  change: (row: Row, old: Row, move: Move | undefined) => Row,
): unknown {
  const old = new Map(moving(existing, patch).map((m) => [m.old.id, m.old]));
  if (!old.size) return patch;
  const characters = rowsOf(patch).map((row) => {
    const was = old.get(row.id);
    return was ? change(row, was, links?.rows.get(row.id)) : row;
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
  const moved = new Map(moving(existing, patch).map((m) => [m.old.id, m]));
  if (!moved.size) return saved;
  const characters = rowsOf(saved).map((row) => {
    const { old, to } = moved.get(row.id) ?? {};
    if (!old || !to) return row;
    const move = links?.rows.get(row.id);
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
