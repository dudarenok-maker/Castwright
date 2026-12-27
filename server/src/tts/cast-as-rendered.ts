/* #6259 — a cast as a render sees it: the rows and voices the server sends to the screens. */

import { withoutDeadSlots } from '../workspace/borrowed-voice-link.js';
import { castJsonPath } from '../workspace/paths.js';
import { readJson } from '../workspace/state-io.js';
import { dropStaleVariants } from '../workspace/variant-base-rev.js';
import { createWorkspaceCastLoader, hydrateCastReusedVoices } from './hydrate-reused-voice-workspace.js';
import type { CastLoader, ReuseHydratable } from './hydrate-reused-voice.js';
import type { CastCharacter } from './synthesise-chapter.js';
import type { TtsEngine } from './index.js';

type Slot = NonNullable<NonNullable<CastCharacter['overrideTtsVoices']>[TtsEngine]>;

/** #6259 — the voice values a row only shows: the linked book's, or the old single pick folded
    into the map. Worked out for every answer, never stored (openapi.yaml). */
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

/* Read-time migration. Older cast.json files (pre-Kokoro) stored a
   singular `overrideTtsVoice: { engine, name }`. The plural map is
   strictly more expressive — fold the legacy field into the right slot
   and drop it. New writes always emit `overrideTtsVoices`; the singular
   field is removed once a cast is normalised so we don't carry both. */
export function normaliseCastCharacter<T extends CastCharacter>(c: T): T {
  const legacy = c.overrideTtsVoice;
  if (!legacy || !legacy.name || !legacy.engine) return c;
  const existing = c.overrideTtsVoices ?? {};
  /* Don't clobber an explicit map entry — if the new field already names
     a voice for the legacy field's engine, that's the authoritative one
     (newer-format-wins). The legacy field is only load-bearing when the
     new map has no slot for its engine. */
  const merged = { ...existing };
  if (!merged[legacy.engine]?.name) {
    merged[legacy.engine] = { name: legacy.name };
  }
  return { ...c, overrideTtsVoices: merged, overrideTtsVoice: null };
}

/** #6259 — a book's rows with the voice a render gives them: no slot whose voice file is gone
    (#6243), a linked row's engine and voice from its source book, the old singular pick folded
    in, no stale emotion variant (#4040). Every screen reads these rows, so its labels and Play
    follow the render. The client saves them back, so an unreadable library entry fails closed,
    as on the save path, and `borrowedVoice` names what a row does not hold itself. `held` is the
    row it is measured against, when that is not the row on disk. */
export async function castAsRendered<T extends CastCharacter>(
  rows: T[],
  load: CastLoader = createWorkspaceCastLoader({ failClosed: true }),
  held: CastCharacter[] = rows,
): Promise<(T & { borrowedVoice?: BorrowedVoice })[]> {
  const hydrated = await hydrateCastReusedVoices(await withoutDeadSlots(rows), load);
  const shown = await dropStaleVariants(hydrated.map(normaliseCastCharacter));
  return shown.map((row, i) => {
    const borrowedVoice = borrowedIn(row, held[i]);
    /* The old single pick stays on the row, as on disk: the map shows it as a borrowed slot. */
    const { overrideTtsVoice } = rows[i];
    return {
      ...row,
      ...(overrideTtsVoice === undefined ? {} : { overrideTtsVoice }),
      ...(borrowedVoice ? { borrowedVoice } : {}),
    };
  });
}

function borrowedIn(shown: CastCharacter, held: CastCharacter | undefined): BorrowedVoice | undefined {
  const borrowed: Record<string, unknown> = {};
  for (const key of SCALARS) {
    if (shown[key] && shown[key] !== held?.[key]) borrowed[key] = shown[key];
  }
  const slots = (Object.entries(shown.overrideTtsVoices ?? {}) as [TtsEngine, Slot][]).filter(
    ([engine, slot]) => slot && !sameVoice(slot, held?.overrideTtsVoices?.[engine]),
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
    tab holds them as its own; `patch` is what to save: `held` plus, on an unchanged link, the
    row's stored slots that an earlier save copied there, or that were picked elsewhere (#6386). */
export function dropBorrowedVoices(patch: unknown, existing: unknown): { patch: unknown; held: unknown } {
  const rowsOf = (cast: unknown) => (cast as { characters?: unknown } | null)?.characters;
  const incoming = rowsOf(patch);
  if (!Array.isArray(incoming)) return { patch, held: patch };
  const onDisk = rowsOf(existing);
  const byId = new Map((Array.isArray(onDisk) ? onDisk : []).map((c: CastCharacter) => [c.id, c]));
  const held: CastCharacter[] = [];
  const characters = incoming.map((row: CastCharacter & { borrowedVoice?: BorrowedVoice }, i) => {
    held[i] = row;
    if (!row?.borrowedVoice) return row;
    const { borrowedVoice, ...own } = row;
    for (const key of SCALARS) {
      if (own[key] !== undefined && own[key] === borrowedVoice[key]) delete own[key];
    }
    held[i] = own;
    const lent = borrowedVoice.overrideTtsVoices;
    if (!lent || !own.overrideTtsVoices) return own;
    const old = byId.get(own.id);
    const stored = old?.overrideTtsVoices;
    const was = (old as ReuseHydratable | undefined)?.matchedFrom;
    const now = (own as ReuseHydratable).matchedFrom;
    const sameLink = was?.bookId === now?.bookId && was?.characterId === now?.characterId;
    const slots = { ...own.overrideTtsVoices };
    const copied: typeof slots = {};
    for (const engine of Object.keys(lent) as TtsEngine[]) {
      const slot = slots[engine];
      if (!slot || !sameVoice(slot, lent[engine])) continue;
      /* An emotion variant designed or removed since: the route that did it wrote the row's slot. */
      const edited = JSON.stringify(slot.variants ?? {}) !== JSON.stringify(lent[engine]?.variants ?? {});
      if (edited && stored?.[engine]) slots[engine] = stored[engine];
      else {
        delete slots[engine];
        if (sameLink && stored?.[engine]) copied[engine] = stored[engine];
      }
    }
    /* A slot the tab neither sent nor borrows is one it was never told of. A slot it cleared has
       left cast.json already. */
    if (sameLink) {
      for (const engine of Object.keys(stored ?? {}) as TtsEngine[]) {
        if (!(engine in lent) && !(engine in slots)) copied[engine] = stored![engine];
      }
    }
    own.overrideTtsVoices = slots;
    /* An empty map of the row's own is kept: without one, the guards fill the gap from disk. */
    if (Object.keys(slots).length === 0 && !borrowedVoice.ownMap) delete own.overrideTtsVoices;
    return Object.keys(copied).length > 0 ? { ...own, overrideTtsVoices: { ...slots, ...copied } } : own;
  });
  return {
    patch: { ...(patch as object), characters },
    held: { ...(patch as object), characters: held },
  };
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
