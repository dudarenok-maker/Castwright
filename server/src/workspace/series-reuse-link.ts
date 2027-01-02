/* Analysis-time cross-book reuse linking (plan 126 Facet A).

   When a later book in a series is analysed, its recurring characters should
   automatically inherit the continuity links (`matchedFrom` + a unified
   `voiceId` + `voiceState:'reused'`) that previously only the client-side,
   confirm-stage-only voice matcher produced. This module is the server-side,
   authoritative pass: given the freshly-detected roster and the source book's
   id, it returns each character enriched with reuse links against prior
   same-series confirmed cast.

   It deliberately reuses the existing primitives instead of reinventing them:
     - `scanSeriesCharactersForBookId` — prior confirmed series-mate cast
       (same scan the Phase-0a prompt already consumes).
     - `scoreOne` from voice-match.ts — the SAME name-floor (< 0.34) +
       gender/age/attribute scorer the client matcher uses, so the server
       agrees with what the client would have picked.
     - `resolveReusedVoiceFields` (via a workspace cast loader) — denormalises
       the matched prior character's bespoke (qwen) voice onto the reused row,
       identical to cast-link-prior + the srv-14 persist pass.

   Guards mirror scripts/repair-series-reuse.mjs:
     - skip `unknown-male` / `unknown-female` (per-book buckets, never reused);
     - never link a `notLinkedTo` pair (intentional same-name-different-person);
     - never link to a book in the row's `declinedVoiceFrom` (#3992, "Don't reuse");
     - only link against EARLIER books (lower seriesPosition) and skip the run
       entirely for the earliest book in the series (nothing prior);
     - never overwrite an existing `matchedFrom`, nor flip a tuned/locked voice
       state.

   Additive: the client `applyVoiceMatches` path stays as a fallback. */

import {
  findAuthorSeriesForBookId,
  isStandaloneBookId,
  resolveBookLanguageForBookId,
} from './series-cast-scan.js';
import { findBookByBookId, findStatelessBookDirByBookId } from './scan.js';
import { castJsonPath, castReuseCarryoverJsonPath } from './paths.js';
import { readJson } from './state-io.js';
import { onRecheck } from './rename-optional.js';
import { withoutDeadSlots } from './borrowed-voice-link.js';
import {
  dropLink,
  hasAnyVoice,
  hasOwnVoiceMark,
  lentOf,
  markFilled,
  oldLent,
  playingEngine,
  type LinkedVoice,
} from './linked-voice.js';
import { scanLibraryCharacters, type LibraryCharacterRecord } from './library-cast-scan.js';
import { BOOKS_ROOT, stateJsonPath } from './paths.js';
import { join } from 'node:path';
import { readStateJsonWithRecovery } from './state-migrate.js';
import { voiceLinkId } from './borrowed-voice-link.js';
import { declinesVoice } from '../store/declined-voice.js';
import { scoreOne, type CharacterMatchInput, type LibraryVoice } from '../routes/voice-match.js';
import {
  hydrateCharacterVoice,
  resolveReusedVoiceFields,
  type CastLoader,
  type ReuseHydratable,
} from '../tts/hydrate-reused-voice.js';
import { normaliseCastCharacter } from '../tts/cast-as-rendered.js';
import { qwenStorageKey } from '../tts/voice-mapping.js';
import { hasClonedProvenance } from '../tts/clone-engines.js';
import type { CastCharacter } from '../tts/synthesise-chapter.js';
import { createWorkspaceCastLoader, voiceFileThere } from '../tts/hydrate-reused-voice-workspace.js';
import type { TtsEngine } from '../tts/index.js';
import { characterHasClonedSlot } from '../tts/clone-engines.js';
import { markLinkedCloneSlots } from '../tts/mark-linked-clone-slots.js';
import { engineForModelKey } from '../tts/model-keys.js';
import { getCachedUserSettings } from './user-settings.js';

/* Memoize a per-bookId async lookup within one linkSeriesReuseAtAnalysis /
   staleReuseLinkKeys call. Each of resolveAuthorSeries/isStandaloneBookId/
   resolveBookLanguageForBookId re-walks the ENTIRE workspace tree to find one
   bookId's state.json (see findBookStateForBookId in series-cast-scan.ts) —
   with many characters sharing the same bookId (a typical book has a dozen),
   calling all three per character multiplied that walk 3x per character
   instead of once per distinct book. */
function memoizeAsync<T>(fn: (bookId: string) => Promise<T>): (bookId: string) => Promise<T> {
  const cache = new Map<string, Promise<T>>();
  return (bookId: string) => {
    let cached = cache.get(bookId);
    if (!cached) {
      cached = fn(bookId);
      cache.set(bookId, cached);
    }
    return cached;
  };
}

const SKIP_IDS = new Set(['unknown-male', 'unknown-female']);

/** The reuse-relevant slice of a freshly-detected character. Kept structural
    (a superset of CharacterOutput's reuse fields) so the analyzer's
    CharacterOutput rows pass through without a cast. */
export interface LinkableCharacter {
  id: string;
  name: string;
  aliases?: string[];
  gender?: 'male' | 'female' | 'neutral';
  ageRange?: 'child' | 'teen' | 'adult' | 'elderly';
  attributes?: string[];
  voiceId?: string;
  /** srv-43 — immutable per-voice identity (nanoid) minted at design time. */
  voiceUuid?: string;
  voiceState?: 'generated' | 'tuned' | 'reused' | 'locked';
  ttsEngine?: TtsEngine | null;
  /** [ADV-C3][EX-10] — widened to carry `libraryUuid`/`provenance` so a
      cloned slot's identity is type-visible here too, mirroring the
      canonical shape in voice-mapping.ts and hydrate-reused-voice.ts. */
  overrideTtsVoices?: Partial<
    Record<TtsEngine, { name: string; libraryUuid?: string; provenance?: 'designed' | 'cloned' | 'imported' }>
  > | null;
  voiceStyle?: string;
  matchedFrom?: {
    bookId?: string;
    characterId?: string;
    bookTitle?: string;
    confidence?: number;
  } | null;
  matchFactors?: unknown[];
  ownVoiceId?: string;
  sharedVoiceId?: string;
  linkedVoice?: LinkedVoice;
  notLinkedTo?: { bookId: string; characterId: string }[];
  /** #3992 — earlier books this row's voice link was declined from. */
  declinedVoiceFrom?: string[];
  /** #3992 — the voice uuids declined with them. */
  declinedVoiceUuids?: string[];
}

/* Walk the books tree once, returning bookId → seriesPosition for every book
   in the workspace. Mirrors the cheap tree-walk in series-cast-scan; a single
   pass keeps this O(books) instead of O(books) findBookByBookId scans. */
async function seriesPositionByBookId(): Promise<Map<string, number | null>> {
  const { existsSync, readdirSync } = await import('node:fs');
  const out = new Map<string, number | null>();
  if (!existsSync(BOOKS_ROOT)) return out;
  const dirs = (path: string): string[] =>
    readdirSync(path, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  for (const authorName of dirs(BOOKS_ROOT)) {
    for (const seriesName of dirs(join(BOOKS_ROOT, authorName))) {
      for (const titleName of dirs(join(BOOKS_ROOT, authorName, seriesName))) {
        const state = await readStateJsonWithRecovery(
          stateJsonPath(join(BOOKS_ROOT, authorName, seriesName, titleName)),
        );
        if (state?.bookId) out.set(state.bookId, state.seriesPosition ?? null);
      }
    }
  }
  return out;
}

/* Project a prior-book confirmed character into the scorer's LibraryVoice
   shape — the same projection voice-match.ts applies, keyed by `voiceId ?? id`
   so the unified id matches the TTS pipeline's hash key. */
function projectVoice(record: LibraryCharacterRecord): LibraryVoice | null {
  const c = record.character;
  const voiceId = c.voiceId ?? c.id;
  if (!voiceId) return null;
  return {
    voiceId,
    voiceUuid: c.voiceUuid,
    bookId: record.bookId,
    bookTitle: record.bookTitle,
    characterId: c.id,
    name: c.name ?? c.id,
    aliases: Array.isArray(c.aliases) ? c.aliases.filter((a) => typeof a === 'string') : [],
    gender: c.gender,
    ageRange: c.ageRange,
    attributes: Array.isArray(c.attributes)
      ? c.attributes.filter((a) => typeof a === 'string')
      : [],
  };
}

/* Union the matched prior character's name + aliases into the reused
   character's aliases (case-insensitive dedup, drop the char's own name).
   Mirrors cast-link-prior.ts::appendAliases so future matches recognise both
   surface forms. */
function unionAliases(
  ownName: string,
  ownAliases: string[] | undefined,
  priorName: string,
  priorAliases: string[],
): string[] | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  const selfKey = ownName.trim().toLowerCase();
  const push = (name: string | undefined) => {
    if (!name) return;
    const trimmed = name.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (key === selfKey || seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };
  for (const a of ownAliases ?? []) push(a);
  push(priorName);
  for (const a of priorAliases) push(a);
  return out.length ? out : undefined;
}

export interface LinkSeriesReuseOptions {
  /** Injected for testability — defaults to the real workspace scanners. */
  scanLibrary?: () => Promise<LibraryCharacterRecord[]>;
  resolveAuthorSeries?: (
    bookId: string,
  ) => Promise<{ author: string; series: string } | null>;
  positions?: () => Promise<Map<string, number | null>>;
  castLoader?: CastLoader;
  /** Whether a bookId is a standalone (`state.isStandalone === true`) — every
      standalone shares the synthetic `series: "Standalones"` folder name, so
      an (author, series) match alone must never be treated as proof of
      continuity between two standalones. Defaults to the real workspace
      check (`isStandaloneBookId`). */
  isStandaloneBookId?: (bookId: string) => Promise<boolean>;
  /** A book's normalised language — defaults to `resolveBookLanguageForBookId`.
      A Qwen voice bakes its design language into the .pt, so a cross-language
      reuse produces garbled audio; every link/prune check vetoes a language
      mismatch regardless of what the author/series/standalone checks say.
      `null` (Task 6, #2246) means "cannot prove same language" and MUST
      veto — two unset books must not match each other. */
  resolveBookLanguage?: (bookId: string) => Promise<string | null>;
  /** The stale-link prune only: copies a designed voice that has no uuid onto a fresh one
      (`mintVoiceCopy`, handed in because `workspace/` imports no route). Without it such a
      link stays. */
  copyVoice?: (sourceKey: string, withVariants: boolean) => Promise<VoiceCopyMade>;
}

/** The part of a voice copy the prune uses. */
export interface VoiceCopyMade {
  voiceUuid: string;
  key: string;
  emotions: string[];
  undo: () => Promise<void>;
}

/** What was read of the linked character for a removal across two languages. */
export interface Lender {
  characterId?: string;
  /** Her row; absent when it is gone. */
  row?: ReuseHydratable;
  /** The uuids a row can hold through this link. */
  uuids: Array<string | undefined>;
}

/** One link to remove, as `staleReuseLinkKeys` judged it. `otherLanguage`: both books' languages
    are known and differ, so what is lent goes with it and her own stays; `lender` is absent when
    the linked book could not be read, and `copy` is the copy of `copiedKey`, a voice of her own
    with no uuid. Otherwise the row keeps the voice she plays: `next` is the row to write, valid
    while the row on disk still reads `judged`. */
export type StaleLink =
  | { otherLanguage: true; loses?: true; lender?: Lender; copy?: VoiceCopyMade; copiedKey?: string }
  | { otherLanguage: false; judged: string; next: LinkableCharacter; copy?: VoiceCopyMade };
export type StaleLinks = Map<string, StaleLink>;

/* The fields a removal reads and writes. */
const LINK_AND_VOICE_FIELDS = [
  'matchedFrom',
  'matchFactors',
  'linkedVoice',
  'voiceState',
  'voiceId',
  'ownVoiceId',
  'sharedVoiceId',
  'voiceUuid',
  'ttsEngine',
  'voiceStyle',
  'overrideTtsVoices',
  'overrideTtsVoice',
] as const;
type Fields = Record<string, unknown>;
/** What a removal was judged on. */
export const linkVoiceFields = (c: LinkableCharacter): string =>
  JSON.stringify(LINK_AND_VOICE_FIELDS.map((f) => (c as unknown as Fields)[f] ?? null));

/* Every other removal takes no voice (plan 317, decision 12): `row` already stores what she plays.
   With a voice on it the own-voice mark goes on, under her own id. */
function clearStaleLink(row: LinkableCharacter): LinkableCharacter {
  const c = { ...row };
  delete c.matchedFrom;
  delete c.matchFactors;
  delete c.linkedVoice;
  if (hasAnyVoice(c as unknown as CastCharacter)) {
    if (c.voiceState === 'reused') c.voiceState = 'generated';
    return dropLink(c as unknown as CastCharacter) as unknown as LinkableCharacter;
  }
  /* A row with no id of its own gets none here: a stored id would stop the next link's. */
  if (c.voiceId || c.voiceState === 'reused') c.voiceId = c.id;
  if (c.voiceState === 'reused') {
    c.voiceState = 'generated';
    delete c.overrideTtsVoices;
    delete c.voiceStyle;
    delete c.ttsEngine;
  }
  return c;
}

/* A linked book, as far as the prune can tell: its rows (those that wait in the reuse carryover
   too), 'gone' for good, or 'unreadable' now. */
type LinkedBook = ReuseHydratable[] | 'gone' | 'unreadable';

async function readLinkedBook(bookId: string): Promise<LinkedBook> {
  try {
    const located = await onRecheck(() => findBookByBookId(bookId));
    if (!located) return (await findStatelessBookDirByBookId(bookId)) ? 'unreadable' : 'gone';
    for (const path of [castJsonPath, castReuseCarryoverJsonPath]) {
      const file = await onRecheck(() =>
        readJson<{ characters?: ReuseHydratable[] }>(path(located.bookDir)),
      );
      if (file && !Array.isArray(file.characters)) return 'unreadable';
      if (file?.characters?.length) return file.characters;
    }
    /* A confirmed cast that is not there is hidden, not empty. */
    return located.state.castConfirmed ? 'unreadable' : 'gone';
  } catch (e) {
    console.warn(`[series-reuse-link] linked book ${bookId} could not be read`, e);
    return 'unreadable';
  }
}

/* The books on the row's link chain, up to the row whose Qwen voice it plays, with linked copies of
   a clone relabelled. `linked` is the row it is linked to, absent when that is gone. `null` when a
   book or a My voices entry on the way cannot be read now. */
async function readLinkChain(
  c: LinkableCharacter,
  read: (bookId: string) => Promise<LinkedBook>,
): Promise<{ load: CastLoader; linked?: ReuseHydratable } | null> {
  const books = new Map<string, ReuseHydratable[]>();
  const seen = new Set<string>();
  let linked: ReuseHydratable | undefined;
  let from: ReuseHydratable['matchedFrom'] = c.matchedFrom;
  while (from?.bookId && from.characterId) {
    const { bookId, characterId } = from;
    if (seen.has(`${bookId}|${characterId}`)) break;
    seen.add(`${bookId}|${characterId}`);
    const rows = books.get(bookId) ?? (await read(bookId));
    if (rows === 'unreadable') return null;
    if (rows === 'gone') break;
    const at = rows.findIndex((r) => r.id === characterId);
    if (at < 0) break;
    const source = structuredClone(rows[at]);
    let unreadEntry = false;
    await markLinkedCloneSlots([source], undefined, {
      failClosed: true,
      onUnreadable: () => (unreadEntry = true),
    });
    if (unreadEntry) return null;
    books.set(bookId, rows.map((r, i) => (i === at ? source : r)));
    linked ??= source;
    if (source.overrideTtsVoices?.qwen?.name || source.overrideTtsVoices?.qwen?.libraryUuid) break;
    from = source.matchedFrom;
  }
  return { load: async (bookId) => books.get(bookId) ?? null, linked };
}

/* A designed voice on Qwen with no uuid, on a row that goes by another id: its file goes by
   `voiceId`, which a removal changes to her own id. */
const designedSlot = (row: LinkableCharacter): boolean => {
  const qwen = row.overrideTtsVoices?.qwen;
  return !!qwen?.name && !qwen.libraryUuid && !hasClonedProvenance(row as unknown as CastCharacter, 'qwen');
};
const needsCopy = (row: LinkableCharacter): boolean =>
  designedSlot(row) && !row.voiceUuid && (row.voiceId ?? row.id) !== row.id;

const copyRowVoice = (
  row: LinkableCharacter,
  copyVoice: NonNullable<LinkSeriesReuseOptions['copyVoice']>,
): Promise<VoiceCopyMade> =>
  copyVoice(
    qwenStorageKey(row, row.id),
    !!(row.overrideTtsVoices?.qwen as { variants?: unknown } | undefined)?.variants,
  );

/* `row` with its Qwen voice on the copy, and the emotions that were copied. */
function onCopy(row: LinkableCharacter, copy: VoiceCopyMade): LinkableCharacter {
  const { variants } = row.overrideTtsVoices!.qwen as { variants?: Record<string, unknown> };
  const kept = copy.emotions
    .filter((e) => variants?.[e])
    .map((e) => [e, { name: `${copy.key}__${e}` }]);
  return {
    ...row,
    voiceUuid: copy.voiceUuid,
    overrideTtsVoices: {
      ...row.overrideTtsVoices,
      qwen: {
        name: copy.key,
        ...(kept.length ? { variants: Object.fromEntries(kept) } : {}),
      },
    },
  };
}

/* The row without what is lent, for a link across two languages (plan 317, decision 16): a Qwen
   voice bakes its language into the file. Lent is what the mark says, or `oldLent` for a row with
   no mark, and a uuid with no designed voice that is the linked character's. A cloned voice is never
   lent, nor a linked copy of one (#5858), so both rows are read with `markLinkedCloneSlots` run on a
   COPY, and the relabel never reaches cast.json. While she plays a clone, the engine choice and the
   persona stay with it. */
async function withoutLentValues(
  c: LinkableCharacter,
  lender: Lender | undefined,
): Promise<LinkableCharacter> {
  const held = structuredClone(normaliseCastCharacter(c as unknown as CastCharacter));
  const next = structuredClone(held) as unknown as LinkableCharacter;
  await markLinkedCloneSlots([held], undefined, { failClosed: true });
  const probe = held as unknown as LinkableCharacter & CastCharacter;
  const mark =
    probe.linkedVoice ??
    (lender?.row ? oldLent(probe, lender.row as unknown as CastCharacter) : undefined);
  const judged = { ...probe, linkedVoice: mark };
  const lent = lentOf(judged);

  const slots = { ...next.overrideTtsVoices };
  for (const engine of lent.slots) {
    delete slots[engine];
    if (engine === 'qwen') delete next.voiceUuid;
  }
  next.overrideTtsVoices = slots;
  if (!Object.keys(slots).length) delete next.overrideTtsVoices;

  const markedUuid =
    mark?.from?.bookId === c.matchedFrom?.bookId &&
    mark?.from?.characterId === c.matchedFrom?.characterId
      ? mark?.voiceUuid
      : undefined;
  if (
    next.voiceUuid &&
    !designedSlot(next) &&
    /* A cloned Qwen slot keeps its row as it was. */
    !hasClonedProvenance(probe as unknown as CastCharacter, 'qwen') &&
    !Object.values(slots).some((s) => s?.libraryUuid === next.voiceUuid) &&
    [...(lender?.uuids ?? []), markedUuid].includes(next.voiceUuid)
  ) {
    delete next.voiceUuid;
  }

  const playsClone =
    !!next.ttsEngine && hasClonedProvenance(probe as unknown as CastCharacter, next.ttsEngine);
  if (lent.ttsEngine && !playsClone) delete next.ttsEngine;
  if (lent.voiceStyle && !playsClone) delete next.voiceStyle;
  return next;
}

/* The link goes after `withoutLentValues`. A voice that is left is her own; with none she has her
   own id and no own-voice mark, so that the link pass can give her one in her language. */
function unlinkOtherLanguage(row: LinkableCharacter): LinkableCharacter {
  if (hasAnyVoice(row as unknown as CastCharacter)) return clearStaleLink(row);
  const c = { ...row, voiceId: row.id };
  delete c.matchedFrom;
  delete c.matchFactors;
  delete c.linkedVoice;
  delete c.ownVoiceId;
  if (c.voiceState === 'reused') c.voiceState = 'generated';
  return c;
}

/* The slow half of a removal across two languages: what the linked character holds, and the copy a
   voice of her own needs. `null`: the link stays for this run. */
async function judgeOtherLanguage(
  c: LinkableCharacter,
  read: (bookId: string) => Promise<LinkedBook>,
  copyVoice: LinkSeriesReuseOptions['copyVoice'],
): Promise<Extract<StaleLink, { otherLanguage: true }> | null> {
  const chain = await readLinkChain(c, read);
  let lender: Lender | undefined;
  let through: Awaited<ReturnType<typeof resolveReusedVoiceFields>> | undefined;
  if (chain) {
    through = await resolveReusedVoiceFields(c, chain.load);
    lender = {
      characterId: c.matchedFrom?.characterId,
      row: chain.linked,
      uuids: [chain.linked?.voiceUuid, through?.voiceUuid],
    };
  } else if (
    /* Unreadable: only a mark for this link says what is lent without it. */
    c.linkedVoice?.from?.bookId !== c.matchedFrom?.bookId ||
    c.linkedVoice?.from?.characterId !== c.matchedFrom?.characterId
  ) {
    return null;
  }
  const next = await withoutLentValues(c, lender);
  /* A voice she has now, on her row or through the link, and does not have afterwards. */
  const had = { ...through?.overrideTtsVoices, ...c.overrideTtsVoices };
  const loses = Object.entries(had).some(
    ([engine, slot]) =>
      slot?.provenance !== 'cloned' && !next.overrideTtsVoices?.[engine as TtsEngine],
  )
    ? ({ loses: true } as const)
    : {};
  if (!needsCopy(next)) return { otherLanguage: true, ...loses, lender };
  if (!copyVoice) return null;
  const copiedKey = qwenStorageKey(next, next.id);
  const copy = await copyRowVoice(next, copyVoice);
  return { otherLanguage: true, ...loses, lender, copy, copiedKey };
}
/* The row after its link is gone, storing first what it played only through the link: the slots,
   the engine choice, the persona and the uuid, as a render reads them (a clone is never passed
   on). Values already on the row stay. `null`: the link stays for this run. */
async function judgeRemoval(
  c: LinkableCharacter,
  rows: ReadonlyArray<LinkableCharacter>,
  read: (bookId: string) => Promise<LinkedBook>,
  copyVoice: LinkSeriesReuseOptions['copyVoice'],
): Promise<{ next: LinkableCharacter; copy?: VoiceCopyMade } | null> {
  const chain = await readLinkChain(c, read);
  if (!chain) return null;

  const cast = rows as unknown as CastCharacter[];
  const [live] = (await withoutDeadSlots(cast)).filter((r) => r.id === c.id);
  const base = structuredClone(normaliseCastCharacter(live)) as unknown as LinkableCharacter;
  const ownsUuid = !!base.voiceUuid && (await voiceFileThere(`qwen-${base.voiceUuid}`));
  const shown = normaliseCastCharacter(
    (await hydrateCharacterVoice(base, chain.load, ownsUuid, voiceFileThere)) as CastCharacter,
  ) as unknown as LinkableCharacter;

  const next: LinkableCharacter = { ...base };
  const slots = { ...base.overrideTtsVoices };
  for (const [engine, slot] of Object.entries(shown.overrideTtsVoices ?? {}) as [TtsEngine, NonNullable<typeof slots.qwen>][]) {
    if (!slots[engine] && slot.provenance !== 'cloned') slots[engine] = slot;
  }
  let uuid = shown.voiceUuid;

  /* A voice designed for her and never saved: a uuid that did not come through the link, and no
     slot. It is stored while its file is there. A linked row that is gone for good proves nothing
     about the uuid, so there the link waits only for a row with no other voice. */
  const lent = [
    chain.linked?.voiceUuid,
    (await resolveReusedVoiceFields(base, chain.load))?.voiceUuid,
    base.linkedVoice?.voiceUuid,
  ];
  if (!base.overrideTtsVoices?.qwen && base.voiceUuid && !lent.includes(base.voiceUuid)) {
    if (ownsUuid) {
      slots.qwen = { name: `qwen-${base.voiceUuid}` };
      uuid = base.voiceUuid;
    } else if (chain.linked || !Object.keys(slots).length) {
      return null;
    }
  }

  if (Object.keys(slots).length) next.overrideTtsVoices = slots;
  if (!next.ttsEngine && shown.ttsEngine) next.ttsEngine = shown.ttsEngine;
  if (!next.voiceStyle && shown.voiceStyle) next.voiceStyle = shown.voiceStyle;
  if (uuid) next.voiceUuid = uuid;
  else delete next.voiceUuid;

  let copy: VoiceCopyMade | undefined;
  let stored = next;
  const designed = designedSlot(next);
  if (designed && !next.voiceUuid) {
    /* Its file goes by `voiceId`, which changes to her own id. */
    if (!copyVoice) return null;
    try {
      copy = await copyRowVoice(next, copyVoice);
    } catch (e) {
      console.warn(`[series-reuse-link] could not copy the voice of ${c.id}; its link stays`, e);
      return null;
    }
    stored = onCopy(next, copy);
  } else if (
    !designed &&
    next.voiceUuid &&
    !Object.values(slots).some((s) => s?.libraryUuid === next.voiceUuid) &&
    /* A cloned slot keeps its row as it was, unless the uuid is known to be the other's. */
    (!characterHasClonedSlot(next) || lent.includes(next.voiceUuid))
  ) {
    delete next.voiceUuid;
  }

  return { next: clearStaleLink(stored), copy };
}

/** A cast save's removal of a link (plan 317, decision 17), judged before the cast lock. `next` is
    the row to build from, valid while the row on disk still reads `judged` (`linkVoiceFields`); the
    copy is the caller's to `discardUnusedVoiceCopies`. */
export type SaveRemoval = Extract<StaleLink, { otherLanguage: false }>;

/** `row` without the link it has on disk, with what it played only through it. `null`: the voice
    cannot be read or copied now, so the link stays. */
export async function judgeSaveRemoval(
  row: LinkableCharacter,
  rows: ReadonlyArray<LinkableCharacter>,
  copyVoice: NonNullable<LinkSeriesReuseOptions['copyVoice']>,
): Promise<SaveRemoval | null> {
  try {
    const removal = await judgeRemoval(row, rows, memoizeAsync(readLinkedBook), copyVoice);
    return removal && { otherLanguage: false, judged: linkVoiceFields(row), ...removal };
  } catch (e) {
    console.warn(`[series-reuse-link] could not judge the link of ${row.id}; it stays`, e);
    return null;
  }
}

/** A row with no link whose save removes a borrowed voice id: a Qwen voice with no uuid goes by
    that id, so it gets one with a copy of its file. `undefined`: nothing to copy. `null`: the copy
    cannot be made now. */
export async function judgeBorrowedIdRemoval(
  row: LinkableCharacter,
  copyVoice: NonNullable<LinkSeriesReuseOptions['copyVoice']>,
): Promise<SaveRemoval | null | undefined> {
  if (!needsCopy(row)) return undefined;
  try {
    const copy = await copyRowVoice(row, copyVoice);
    return { otherLanguage: false, judged: linkVoiceFields(row), next: onCopy(row, copy), copy };
  } catch (e) {
    console.warn(`[series-reuse-link] could not copy the voice of ${row.id}; its id stays`, e);
    return null;
  }
}

/* Takes back every copy made for a removal whose row is not in `written`. Safe to call twice. */
export async function discardUnusedVoiceCopies(
  links: StaleLinks,
  written: ReadonlyArray<object>,
): Promise<void> {
  for (const link of links.values()) {
    if (!link.copy) continue;
    const { voiceUuid, undo } = link.copy;
    delete link.copy;
    if (written.some((r) => (r as { voiceUuid?: unknown }).voiceUuid === voiceUuid)) continue;
    await undo().catch((e) => console.warn('[series-reuse-link] could not remove a copied voice', e));
  }
}

/* Drop a `matchedFrom` whose target is no longer a valid reuse source — i.e.
   not a same-author + same-series, strictly-EARLIER book (exactly what
   linkSeriesReuseAtAnalysis links against). This heals links that go stale when
   a book is re-homed to another series or made standalone after the link was
   stamped: the plan overlay keeps the prior row's `matchedFrom` across re-
   analysis, and the UI unmatch refuses non-series-mates, so without this the
   dead link is unclearable. Conservative: a same-series link with an unknown
   position on either side is LEFT intact (a flaky scan must not nuke a
   legitimate link), and the whole pass no-ops when the current book can't be
   resolved. Run BEFORE the link pass so a series book can then re-link to its
   correct earlier sibling. Plan 291 (#4031): the prune is two halves - this
   one (`staleReuseLinkKeys`, slow, before the cast lock) decides, and
   `applyStaleLinkPrune` applies under it (`materialisePriorAtRunStart`, the
   run start of both analysis jobs).

   #4031 — the slow half of the prune, split out so it can run before a lock is
   taken: which (row, link) pairs are stale, and what each row keeps (plan 317).
   A key is `<row id>\0<link's bookId>`, so a row the user re-linked since no longer
   matches and is left alone by `applyStaleLinkPrune`. A link whose voice cannot be
   read or stored now is left out. Does not mutate `characters`; the voice copies it
   makes are the caller's to `discardUnusedVoiceCopies`. */
export async function staleReuseLinkKeys(
  bookId: string,
  characters: ReadonlyArray<LinkableCharacter>,
  options: LinkSeriesReuseOptions = {},
): Promise<StaleLinks> {
  const stale: StaleLinks = new Map();
  if (!bookId || characters.length === 0) return stale;
  const linked = characters.filter((c) => c.matchedFrom?.bookId);
  if (linked.length === 0) return stale;

  const resolveAuthorSeries = memoizeAsync(options.resolveAuthorSeries ?? findAuthorSeriesForBookId);
  const isStandalone = memoizeAsync(options.isStandaloneBookId ?? isStandaloneBookId);
  const resolveBookLanguage = memoizeAsync(
    options.resolveBookLanguage ?? resolveBookLanguageForBookId,
  );
  const meta = await resolveAuthorSeries(bookId);
  if (!meta) return stale; // can't resolve the current book — don't guess
  const myLanguage = await resolveBookLanguage(bookId);

  const positions = await (options.positions ?? seriesPositionByBookId)();
  const myPos = positions.get(bookId) ?? null;
  const readBook = memoizeAsync(readLinkedBook);

  for (const c of linked) {
    const targetBookId = c.matchedFrom!.bookId!;
    const targetMeta = await resolveAuthorSeries(targetBookId);
    /* Task 6 (#2246) — `null` is "cannot prove same language", so a null on
       either side means NOT same language (veto), never equality. */
    const targetLanguage = await resolveBookLanguage(targetBookId);
    const sameSeries =
      !!targetMeta &&
      targetMeta.author === meta.author &&
      targetMeta.series === meta.series &&
      !(await isStandalone(targetBookId)) &&
      myLanguage !== null &&
      targetLanguage !== null &&
      targetLanguage === myLanguage;
    /* Earlier-only guard mirrors the linker: a same-series link is valid only
       when the target is a strictly-lower position. Unknown positions can't
       prove "earlier", so they're treated as acceptable (conservative keep). */
    const targetPos = positions.get(targetBookId) ?? null;
    const earlierOk = myPos === null || targetPos === null || targetPos < myPos;
    if (sameSeries && earlierOk) continue;

    const key = staleLinkKey(c.id, targetBookId);
    /* Whatever else is true. A language that is not known is no difference. */
    try {
      if (myLanguage !== null && targetLanguage !== null && targetLanguage !== myLanguage) {
        const across = await judgeOtherLanguage(c, readBook, options.copyVoice);
        if (across) stale.set(key, across);
        continue;
      }
      const removal = await judgeRemoval(c, characters, readBook, options.copyVoice);
      if (removal) stale.set(key, { otherLanguage: false, judged: linkVoiceFields(c), ...removal });
    } catch (e) {
      console.warn(`[series-reuse-link] could not judge the link of ${c.id}; it stays`, e);
    }
  }
  return stale;
}

const staleLinkKey = (rowId: string, linkBookId: string): string => `${rowId}\u0000${linkBookId}`;

/* #4031 — the cheap half: remove every link `links` names. Mutates in place; returns the count
   removed. A row that keeps the voice she plays is written only if it still reads as it was judged.
   Across two languages the lent values are worked out from the row as it is now. Async only for the
   manifest read there (`readEntry` is lock-free, so this stays safe inside the cast lock). */
export async function applyStaleLinkPrune(
  characters: LinkableCharacter[],
  links: ReadonlyMap<string, StaleLink>,
): Promise<number> {
  let dropped = 0;
  for (const c of characters) {
    const linkBookId = c.matchedFrom?.bookId;
    const link = linkBookId ? links.get(staleLinkKey(c.id, linkBookId)) : undefined;
    if (!link) continue;
    let next: LinkableCharacter;
    if (link.otherLanguage) {
      if (link.lender && link.lender.characterId !== c.matchedFrom?.characterId) continue;
      next = await withoutLentValues(c, link.lender);
      if (needsCopy(next)) {
        if (!link.copy || qwenStorageKey(next, next.id) !== link.copiedKey) continue;
        next = onCopy(next, link.copy);
      }
      next = unlinkOtherLanguage(next);
    } else {
      if (linkVoiceFields(c) !== link.judged) continue;
      next = link.next;
    }
    for (const field of LINK_AND_VOICE_FIELDS) {
      const value = (next as unknown as Fields)[field];
      if (value === undefined) delete (c as unknown as Fields)[field];
      else (c as unknown as Fields)[field] = structuredClone(value);
    }
    dropped++;
  }
  return dropped;
}

/* Plan 317 — a row the link pass is about to link, ready for it: what has to be on the row for her
   to play the same afterwards is stored. `null`: the pass must not link her, because her designed
   voice has no uuid, so its file goes by the `voiceId` that the link changes. */
async function readyForLink(
  c: LinkableCharacter,
  lenderUuid: string | undefined,
  language: string,
): Promise<LinkableCharacter | null> {
  const held = normaliseCastCharacter(c as unknown as CastCharacter) as unknown as LinkableCharacter;
  if (designedSlot(held) && !c.voiceUuid) return null;
  const ownsUuid = !!c.voiceUuid && (await voiceFileThere(`qwen-${c.voiceUuid}`));
  /* A voice designed for her and never saved. */
  if (ownsUuid && c.voiceUuid !== lenderUuid && !held.overrideTtsVoices?.qwen) {
    c.overrideTtsVoices = { ...held.overrideTtsVoices, qwen: { name: `qwen-${c.voiceUuid}` } };
    delete (c as { overrideTtsVoice?: unknown }).overrideTtsVoice;
  }
  /* With no engine of its own the row takes the linked one, which could silence her voice. */
  if (!c.ttsEngine && hasAnyVoice(c as unknown as CastCharacter)) {
    const engine = engineForModelKey(getCachedUserSettings().defaultTtsModelKey);
    const plays = playingEngine(c as unknown as CastCharacter, { engine, language });
    if (plays) c.ttsEngine = plays;
  }
  const before = structuredClone(c);
  /* A leftover uuid with no file is not a voice of hers. */
  if (!ownsUuid) delete before.voiceUuid;
  return before;
}

/* Plan 317 — the mark of a link just made: every value the pass put on the row. */
function markOfLink(before: LinkableCharacter, c: LinkableCharacter, lenderUuid?: string): void {
  const { bookId, characterId } = c.matchedFrom!;
  c.linkedVoice = { from: { bookId: bookId!, characterId: characterId! } };
  const marked = markFilled(
    before as unknown as CastCharacter,
    c as unknown as CastCharacter,
    lenderUuid,
  ) as unknown as LinkableCharacter;
  c.linkedVoice = marked.linkedVoice;
  /* A uuid that came with no slot was put there too. */
  if (c.voiceUuid && c.voiceUuid !== before.voiceUuid && !c.overrideTtsVoices?.qwen) {
    c.linkedVoice!.voiceUuid = c.voiceUuid;
  }
}

/* Mutate `characters` in place, stamping reuse links against prior same-series
   confirmed cast. Returns the count of newly-linked characters (0 when the book
   is standalone / earliest / has no prior matches). Safe to call on every
   analysis — it's idempotent and only ever ADDS links. */
export async function linkSeriesReuseAtAnalysis(
  bookId: string,
  characters: LinkableCharacter[],
  options: LinkSeriesReuseOptions = {},
): Promise<number> {
  if (!bookId || characters.length === 0) return 0;

  const resolveAuthorSeries = memoizeAsync(options.resolveAuthorSeries ?? findAuthorSeriesForBookId);
  const isStandalone = memoizeAsync(options.isStandaloneBookId ?? isStandaloneBookId);
  const resolveBookLanguage = memoizeAsync(
    options.resolveBookLanguage ?? resolveBookLanguageForBookId,
  );
  const meta = await resolveAuthorSeries(bookId);
  if (!meta) return 0; // not in library / standalone resolves elsewhere
  const myLanguage = await resolveBookLanguage(bookId);

  const positions = await (options.positions ?? seriesPositionByBookId)();
  const myPosition = positions.get(bookId) ?? null;

  /* Pull every confirmed series-mate character (the scan already excludes the
     current book and standalones), then keep only those from EARLIER books. A
     null seriesPosition can't be ordered, so it's treated as not-earlier and
     excluded — the same conservative stance the repair script's sort takes
     (unpositioned books sink to the end). When no earlier book remains we're
     the origin: nothing to link against. */
  const scanLibrary = options.scanLibrary ?? scanLibraryCharacters;
  const all = await scanLibrary();
  /* Carry each prior's seriesPosition so a stable-key match can prefer the
     most-recent earlier book (the freshest design of that same voice). */
  const priorVoices: Array<{ voice: LibraryVoice; pos: number }> = [];
  for (const record of all) {
    if (record.bookId === bookId) continue;
    const recMeta = await resolveAuthorSeries(record.bookId);
    if (!recMeta || recMeta.author !== meta.author || recMeta.series !== meta.series) continue;
    /* A standalone's cast is never part of a series' continuity — every
       standalone shares the synthetic 'Standalones' folder as its `series`,
       so the (author, series) check above alone would treat unrelated (or
       different-language) standalone siblings as series-mates and auto-link
       their voices (fs-61 regression: a Qwen voice bakes its design language
       into the .pt, so cross-language reuse produces garbled audio). */
    if (await isStandalone(record.bookId)) continue;
    /* fs-61 defense-in-depth: never carry a Qwen voice across a language
       boundary, even between two "real" series-mates — the .pt is baked
       to its design language. Task 6 (#2246) — a null language on either
       side is "cannot prove same language" and vetoes (an unset book must
       not silently match as English, nor two unset books match each other). */
    const priorLanguage = await resolveBookLanguage(record.bookId);
    if (myLanguage === null || priorLanguage === null || priorLanguage !== myLanguage) continue;
    const pos = positions.get(record.bookId) ?? null;
    /* Earlier-book guard: link only against a strictly-lower seriesPosition.
       Unknown positions (null) on either side can't establish "earlier", so
       they're skipped to avoid linking forward / sideways. */
    if (myPosition === null || pos === null || pos >= myPosition) continue;
    if (SKIP_IDS.has(record.character.id)) continue;
    const v = projectVoice(record);
    if (v) priorVoices.push({ voice: v, pos });
  }
  if (priorVoices.length === 0) return 0;

  const castLoader = options.castLoader ?? createWorkspaceCastLoader({ failClosed: true });
  let linked = 0;
  /* #6243 — a borrowed voice id says nothing about who the row is. Read before the pass links any row. */
  const ownKeys = new Map(characters.map((c) => [c, voiceLinkId(c, characters)]));

  for (const c of characters) {
    if (SKIP_IDS.has(c.id)) continue;
    if (c.matchedFrom) continue; // never overwrite an existing link
    /* Plan 317: her voice is her own. Only a hand link changes that. */
    if (hasOwnVoiceMark(c as unknown as CastCharacter)) continue;

    const input: CharacterMatchInput = {
      id: c.id,
      name: c.name,
      aliases: c.aliases,
      gender: c.gender,
      ageRange: c.ageRange,
      attributes: c.attributes,
    };

    const notLinkedToPrior = (v: LibraryVoice): boolean =>
      /* notLinkedTo guard — the user explicitly declared this pair is NOT the
         same person (e.g. teenage vs adult Wren); never auto-link it. */
      (c.notLinkedTo ?? []).some(
        (p) => p.bookId === v.bookId && p.characterId === v.characterId,
      ) ||
      /* #3992 — "Don't reuse": the user declined THIS book's voice for the row.
         Narrower than the edge above (it says nothing about being the same
         person), so it skips that one book and any book holding the same voice
         uuid; a different voice still links. */
      declinesVoice(c, v);

    /* Stable-key pass FIRST: a character that kept its deterministic write key
       (`voiceId ?? id`) across books IS the same voice, even when the analyzer
       renamed it to something with no name-token overlap — The Riptide
       narrator ("Narrator" → "Author"). The name scorer's 0.34 floor can't see
       this, so match on the key directly and prefer the most-recent earlier
       book. Confidence is 1: an identical write key is definitive, not fuzzy. */
    const myKey = ownKeys.get(c)!;
    let best: { voice: LibraryVoice; score: number } | null = null;
    let stableBest: { voice: LibraryVoice; pos: number } | null = null;
    for (const { voice: v, pos } of priorVoices) {
      if (v.voiceId !== myKey || notLinkedToPrior(v)) continue;
      if (!stableBest || pos > stableBest.pos) stableBest = { voice: v, pos };
    }
    if (stableBest) {
      best = { voice: stableBest.voice, score: 1 };
    } else {
      for (const { voice: v } of priorVoices) {
        if (notLinkedToPrior(v)) continue;
        const cand = scoreOne(input, v);
        if (!cand) continue;
        if (!best || cand.score > best.score) best = { voice: v, score: cand.score };
      }
    }
    if (!best) continue;
    const before = await readyForLink(c, best.voice.voiceUuid, myLanguage!);
    if (!before) continue;

    /* Stamp the link. Keep the actual score on confidence so a low-confidence
       auto-link stays visible/overridable in the UI. */
    c.voiceId = best.voice.voiceId;
    /* srv-43 — inherit the source voice's immutable identity so both books
       share one uuid → one .pt (the intended reuse). Plan 317: never over a slot of her own. */
    if (best.voice.voiceUuid && !c.overrideTtsVoices?.qwen) c.voiceUuid = best.voice.voiceUuid;
    c.matchedFrom = {
      bookId: best.voice.bookId,
      characterId: best.voice.characterId,
      bookTitle: best.voice.bookTitle,
      confidence: best.score,
    };
    /* Don't demote a user-tuned/locked voice to 'reused'. */
    if (c.voiceState !== 'locked' && c.voiceState !== 'tuned') c.voiceState = 'reused';

    const nextAliases = unionAliases(c.name, c.aliases, best.voice.name, best.voice.aliases);
    if (nextAliases) c.aliases = nextAliases;

    /* Denormalise the matched prior character's bespoke (qwen) voice + persona
       onto the reused row so cast.json is self-complete — same resolver srv-14
       uses; the persona (`voiceStyle`) rides along it (srv-18). #6821 -- the uuid
       can be the matched row's own, and the slot from further up its links; #6867 --
       a uuid with no file is only left over on that row, which plays the linked voice. */
    if (!c.overrideTtsVoices?.qwen?.name) {
      const ownsUuid = !!c.voiceUuid && (await voiceFileThere(`qwen-${c.voiceUuid}`));
      const voiced = await hydrateCharacterVoice(c, castLoader, ownsUuid, voiceFileThere);
      Object.assign(c, voiced);
      if (!voiced.voiceUuid) delete c.voiceUuid;
    }
    markOfLink(before, c, best.voice.voiceUuid);

    linked += 1;
  }

  return linked;
}
