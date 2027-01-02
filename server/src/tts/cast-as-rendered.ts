/* #6259 — a cast as a render sees it: the rows and voices the server sends to the screens. */

import { withoutDeadSlots } from '../workspace/borrowed-voice-link.js';
import { castJsonPath } from '../workspace/paths.js';
import { readJson } from '../workspace/state-io.js';
import { lentOf, lentUuidOf, markedForItsLink } from '../workspace/linked-voice.js';
import { dropStaleVariants } from '../workspace/variant-base-rev.js';
import { createWorkspaceCastLoader, hydrateCastReusedVoices } from './hydrate-reused-voice-workspace.js';
import type { CastLoader, ReuseHydratable } from './hydrate-reused-voice.js';
import { normaliseCastCharacter } from './normalise-cast-character.js';
import type { CastCharacter } from './synthesise-chapter.js';
import type { TtsEngine } from './index.js';

export { normaliseCastCharacter };

type Slot = NonNullable<NonNullable<CastCharacter['overrideTtsVoices']>[TtsEngine]>;

/** #6259 — the voice values a row only shows: the linked book's, or the old single pick folded
    into the map, and on a row with a mark (plan 317) the stored values that are lent. Worked out for every answer, never stored (openapi.yaml). */
export interface BorrowedVoice {
  ttsEngine?: TtsEngine | null;
  overrideTtsVoices?: Partial<Record<TtsEngine, Slot>>;
  /** Beside borrowed slots: the row has a map itself, perhaps an empty one. */
  ownMap?: true;
  voiceUuid?: string;
  voiceStyle?: string;
}

const SCALARS = ['ttsEngine', 'voiceUuid', 'voiceStyle'] as const;
const sameVoice = (a: Slot | undefined, b: Slot | undefined) =>
  a?.name === b?.name && a?.libraryUuid === b?.libraryUuid && a?.provenance === b?.provenance;

/** #6259 — a book's rows with the voice a render gives them: no slot whose voice file is gone
    (#6243), a linked row's engine and voice from its source book, the old singular pick folded
    in, no stale emotion variant (#4040). Every screen reads these rows, so its labels and Play
    follow the render. The client saves them back, so an unreadable library entry fails closed,
    as on the save path, and `borrowedVoice` names what a row does not hold as its own. `held` is
    the row it is measured against, when that is not the row on disk. */
export async function castAsRendered<T extends CastCharacter>(
  rows: T[],
  load: CastLoader = createWorkspaceCastLoader({ failClosed: true }),
  held: CastCharacter[] = rows,
): Promise<(T & { borrowedVoice?: BorrowedVoice })[]> {
  const hydrated = await hydrateCastReusedVoices(await withoutDeadSlots(rows), load);
  const shown = await dropStaleVariants(hydrated.map(normaliseCastCharacter));
  return shown.map((row, i) => {
    const borrowedVoice = borrowedIn(row, held[i], rows[i]);
    /* The old single pick stays on the row, as on disk: the map shows it as a borrowed slot. */
    const { overrideTtsVoice } = rows[i];
    return {
      ...row,
      ...(overrideTtsVoice === undefined ? {} : { overrideTtsVoice }),
      ...(borrowedVoice ? { borrowedVoice } : {}),
    };
  });
}

/* Without a mark: what `held` does not hold. With one for the row's present link (plan 317), a
   value stored on the row is borrowed exactly when it is lent, whatever the tab holds; a value
   that is not stored there is borrowed as before. */
function borrowedIn(
  shown: CastCharacter,
  held: CastCharacter | undefined,
  stored: CastCharacter,
): BorrowedVoice | undefined {
  const marked = markedForItsLink(stored);
  const lent = lentOf(stored);
  const lentScalar = {
    ttsEngine: lent.ttsEngine,
    voiceUuid: lentUuidOf(stored),
    voiceStyle: lent.voiceStyle,
  };
  const borrowed: Record<string, unknown> = {};
  for (const key of SCALARS) {
    if (!shown[key]) continue;
    const isBorrowed =
      marked && shown[key] === stored[key] ? lentScalar[key] : shown[key] !== held?.[key];
    if (isBorrowed) borrowed[key] = shown[key];
  }
  const slots = (Object.entries(shown.overrideTtsVoices ?? {}) as [TtsEngine, Slot][]).filter(
    ([engine, slot]) => {
      if (!slot) return false;
      const own = stored.overrideTtsVoices?.[engine];
      return marked && own && sameVoice(slot, own)
        ? lent.slots.includes(engine)
        : !sameVoice(slot, held?.overrideTtsVoices?.[engine]);
    },
  );
  if (slots.length > 0) {
    borrowed.overrideTtsVoices = Object.fromEntries(slots);
    if (held?.overrideTtsVoices !== undefined) borrowed.ownMap = true;
  }
  return Object.keys(borrowed).length > 0 ? borrowed : undefined;
}

/** #6259 — the rows of a cast save without the voice values they only borrow: every field that
    still holds what `borrowedVoice` names, and the marker itself. A slot that got another voice
    since is the row's own. `existing` is the cast on disk. `held` is the result, the rows as the
    tab holds them as its own; `patch` is what to save: `held` plus the slots the row on disk
    keeps. A borrowed slot sent back unchanged is the stored one, with its mark (#6386), and so is
    a slot picked elsewhere that the tab was never told of (#6821). Under another link than the
    one on disk, nothing stored for the old one is put back. */
export function dropBorrowedVoices(patch: unknown, existing: unknown): { patch: unknown; held: unknown } {
  const rowsOf = (cast: unknown) => (cast as { characters?: unknown } | null)?.characters;
  const incoming = rowsOf(patch);
  if (!Array.isArray(incoming)) return { patch, held: patch };
  const onDisk = rowsOf(existing);
  const byId = new Map((Array.isArray(onDisk) ? onDisk : []).map((c: CastCharacter) => [c.id, c]));
  const held: CastCharacter[] = [];
  const characters = incoming.map((row: CastCharacter & { borrowedVoice?: BorrowedVoice }, i) => {
    held[i] = row;
    if (!row) return row;
    const old = byId.get(row.id);
    if (!row.borrowedVoice) return withStoredLent(row, old);
    const { borrowedVoice, ...own } = row;
    for (const key of SCALARS) {
      if (own[key] !== undefined && own[key] === borrowedVoice[key]) delete own[key];
    }
    held[i] = own;
    const lent = borrowedVoice.overrideTtsVoices;
    if (!lent || !own.overrideTtsVoices) return own;
    const stored = old?.overrideTtsVoices;
    const standing = old && linkUnchanged(old, own) ? (stored ?? {}) : {};
    const slots = { ...own.overrideTtsVoices };
    const fromDisk: typeof slots = {};
    for (const engine of Object.keys(lent) as TtsEngine[]) {
      const slot = slots[engine];
      if (!slot || !sameVoice(slot, lent[engine])) continue;
      /* An emotion variant designed or removed since: the route that did it wrote the row's slot. */
      const edited = JSON.stringify(slot.variants ?? {}) !== JSON.stringify(lent[engine]?.variants ?? {});
      if (edited && stored?.[engine]) slots[engine] = stored[engine];
      else {
        delete slots[engine];
        if (standing[engine]) fromDisk[engine] = standing[engine];
      }
    }
    /* A slot the tab neither sent nor borrows is one it was never told of. A slot it cleared has
       left cast.json already. */
    for (const engine of Object.keys(standing) as TtsEngine[]) {
      if (!(engine in lent) && !(engine in slots)) fromDisk[engine] = standing[engine];
    }
    own.overrideTtsVoices = slots;
    /* An empty map of the row's own is kept: without one, the guards fill the gap from disk. */
    if (Object.keys(slots).length === 0 && !borrowedVoice.ownMap) delete own.overrideTtsVoices;
    return Object.keys(fromDisk).length > 0 ? { ...own, overrideTtsVoices: { ...slots, ...fromDisk } } : own;
  });
  return {
    patch: { ...(patch as object), characters },
    held: { ...(patch as object), characters: held },
  };
}

const linkUnchanged = (was: CastCharacter, now: CastCharacter): boolean => {
  const [a, b] = [(was as ReuseHydratable).matchedFrom, (now as ReuseHydratable).matchedFrom];
  return a?.bookId === b?.bookId && a?.characterId === b?.characterId;
};

/* Plan 317 — a row sent with its borrowed values taken off (`withoutBorrowedVoice`) lacks the
   lent slots that are stored on disk too. No page removes one that way, so they stay. */
function withStoredLent(row: CastCharacter, old: CastCharacter | undefined): CastCharacter {
  if (!old || !row.overrideTtsVoices) return row;
  const missing = lentOf({ ...old, matchedFrom: (row as ReuseHydratable).matchedFrom })
    .slots.filter((engine) => !row.overrideTtsVoices?.[engine] && old.overrideTtsVoices?.[engine])
    .map((engine) => [engine, old.overrideTtsVoices![engine]]);
  if (missing.length === 0) return row;
  return { ...row, overrideTtsVoices: { ...row.overrideTtsVoices, ...Object.fromEntries(missing) } };
}

/** #6259 — the voice part of a book's rows: what a route that saved or changed a voice answers
    with, so that the client copies the result instead of working it out (src/lib/saved-voices.ts).
    `held` as in `castAsRendered`. The change is saved by now, so a cast that cannot be read back
    leaves the voices out of the answer instead of failing the request. */
export async function castVoicesAfterWrite(bookDir: string, held?: unknown) {
  try {
    const rows = (await readJson<{ characters?: CastCharacter[] }>(castJsonPath(bookDir)))?.characters;
    if (!Array.isArray(rows)) return undefined;
    const shown = await castAsRendered(rows, undefined, held as CastCharacter[] | undefined);
    return shown.map(
      ({ id, voiceId, ttsEngine, overrideTtsVoices, voiceUuid, voiceStyle, overrideTtsVoice, borrowedVoice }) => ({
        id,
        /* #6429 -- null, not absent: a route can drop a borrowed id, and the page must too. */
        voiceId: voiceId ?? null,
        ttsEngine,
        overrideTtsVoices,
        voiceUuid,
        voiceStyle,
        overrideTtsVoice,
        borrowedVoice,
      }),
    );
  } catch (e) {
    console.error('[cast-voices] the change is saved, but the rows could not be read back', e);
    return undefined;
  }
}
