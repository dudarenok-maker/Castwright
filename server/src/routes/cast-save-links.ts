/* Plan 317, decision 17: a cast save that drops a link takes no voice. The row keeps what it played
   only through the link, as its own; what the save itself brings wins. `judgeDroppedLinks` is the
   slow half and runs with no cast lock held. */
import { borrowsVoiceLink } from '../workspace/borrowed-voice-link.js';
import { dropLink, hasAnyVoice } from '../workspace/linked-voice.js';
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
