/* Cast slice — characters + their voice assignments. */

import { createSelector, createSlice, type PayloadAction } from '@reduxjs/toolkit';
import type { Character, AnalyseResponse, TtsEngine, VoiceMatchResponse } from '../lib/types';

/* A single engine's overrideTtsVoices slot, straight off the generated
   schema (mirrors voices-slice.ts's OverrideSlot for the Voice-side map). */
type OverrideVoiceSlot = NonNullable<Character['overrideTtsVoices']>[string];

/* #6243 — the fields POST .../copy-voice decides on the target row. */
const COPIED_VOICE_KEYS = [
  'voiceUuid',
  'voiceState',
  'ttsEngine',
  'overrideTtsVoices',
  'voiceStyle',
  'voiceId',
  'matchedFrom',
  'matchFactors',
  'declinedVoiceFrom',
  'declinedVoiceUuids',
  'borrowedVoice',
  'sharedVoiceId',
  'ownVoiceId',
  'linkedVoice',
] as const satisfies readonly (keyof Character)[];

/* Union two alias lists (case-insensitive dedup, original casing, first-seen
   order). Mirrors the server's union (merge-analysis-cast.ts) so a manually-
   added or reuse-unioned alias isn't dropped when an analyser snapshot or a
   cast-merge response carries a sparser set (srv-13). */
/* #4031 M7 — the same for `notLinkedTo`: a merge unions the source's declines onto
   the survivor, so the route's list is a superset the local one must not mask.
   Entries are deduplicated by value. */
function unionNotLinked<T>(a?: T[], b?: T[]): T[] | undefined {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const list of [a, b]) {
    if (!Array.isArray(list)) continue;
    for (const e of list) {
      const key = JSON.stringify(e);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(e);
    }
  }
  return out.length ? out : undefined;
}

function unionAliases(a?: string[], b?: string[]): string[] | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of [a, b]) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out.length ? out : undefined;
}

/* #6283, #6608 — both voice marks and the linked-voice record stay with the `voiceId` a kept row
   keeps. */
const keptMark = (existing: Character): Partial<Character> => ({
  ...(existing.sharedVoiceId ? { sharedVoiceId: existing.sharedVoiceId } : {}),
  ...(existing.ownVoiceId ? { ownVoiceId: existing.ownVoiceId } : {}),
  ...(existing.linkedVoice ? { linkedVoice: existing.linkedVoice } : {}),
});

/* #6283 — the client half of the server's `withOwnVoice` (borrowed-voice-link.ts): a row on a
   shared voice leaves the share. Runs on an Immer draft. */
function giveOwnVoice(c: Character): void {
  if (!c.sharedVoiceId || c.sharedVoiceId !== c.voiceId) return;
  c.ownVoiceId = c.voiceId;
  delete c.sharedVoiceId;
}

/* #6283 — the rows the alias routes took off a shared voice (their `leftShare`). The route
   decides: it reads the whole series, the browser only one book. Runs on Immer drafts. */
function leaveShare(rows: Character[], ids: string[] | undefined): void {
  for (const c of rows) if (ids?.includes(c.id)) giveOwnVoice(c);
}

/* Overlay locally-known voice / design fields onto a fresh analyser-snapshot
   entry, matched by id. The analyser doesn't know about the user's voice
   matches, designed Qwen voices, "not the same person" decisions or manually-
   added aliases, so a live roster snapshot must never clobber them (#518 —
   Berrin/Sela/Quill stripped on re-analysis; srv-13). Shared by both the
   delta-merge (`mergeCharacters`) and full-snapshot-replace (`replaceLiveRoster`)
   paths so the preservation rules can't drift between them. */
function overlaySnapshotEntry(existing: Character | undefined, inc: Character): Character {
  if (!existing) return inc.voiceState ? inc : { ...inc, voiceState: 'generated' };
  return {
    ...inc,
    voiceId: existing.voiceId ?? inc.voiceId,
    matchedFrom: existing.matchedFrom ?? inc.matchedFrom,
    matchFactors: existing.matchFactors ?? inc.matchFactors,
    voiceState: existing.voiceState ?? inc.voiceState ?? 'generated',
    overrideTtsVoices: existing.overrideTtsVoices ?? inc.overrideTtsVoices,
    ttsEngine: existing.ttsEngine ?? inc.ttsEngine,
    voiceStyle: existing.voiceStyle ?? inc.voiceStyle,
    ...keptBorrowed(existing, inc),
    ...keptMark(existing),
    notLinkedTo: existing.notLinkedTo ?? inc.notLinkedTo,
    aliases: unionAliases(existing.aliases, inc.aliases),
  };
}

/** #2023, widened #2040 Wave 3 (Task 16) — one orphaned-characterId map
    entry's resolution info. Exported (fix round 2 review finding 6) so
    consumers — `src/views/cast.tsx`'s banner split, in particular — import
    this instead of re-declaring the same shape by hand, which is exactly
    the drift Task 16 left for Task 17 to repair (`EMPTY_ORPHANED_FALLBACK_MAP`
    had gone stale at the OLD two-field shape). */
export interface OrphanedCharacterFallback {
  characterId?: string;
  voiceName?: string;
  resolution: 'alias' | 'normalised' | 'unresolved';
  resolvedCharacterId?: string;
  segments: number;
  /** #2129 — whether this orphaned id's rendered AUDIO is still current, as
      opposed to whether the id resolves (`resolution`). `'unknown'` means the
      comparison could not be made and is presented as needing a re-render. */
  audioCurrent: 'true' | 'false' | 'unknown';
  /** #2092/#2089 D4 — every live cast id this orphaned id has been rejected
      AGAINST. Absent when never rejected. Populated regardless of
      `resolution` — a rejected id is NOT filtered out of the map (mirrors
      server/src/audio/segments-io.ts's `OrphanedCharacterFallback`). The
      banner renders one "Not <Name> · Undo" chip per entry. */
  rejectedAgainst?: string[];
}

/** How `orphanedId` resolves against the live cast + id history, per the
    reject/undo routes' own response (`server/src/routes/cast-reject-orphan.ts`'s
    `ResolutionTier`). Kept as a local literal union — mirrors
    `src/lib/api.ts`'s `RejectOrphanResolutionTier` structurally rather than
    importing it, so this slice doesn't take a dependency on the api layer's
    types. */
type RejectOrphanResolutionTier =
  | 'exact'
  | 'history'
  | 'normalised-id'
  | 'normalised-history'
  | null;

/** Collapse the route response's 4-tier-plus-null taxonomy down to the
    banner's own 3-value one — the SAME collapse
    server/src/audio/segments-io.ts's collector already performs when
    building `OrphanedCharacterFallback.resolution` from `resolve().via`:
    `'normalised-id'` is the only tier that means "resolved with no history
    involved" (`'normalised'`); every other non-null tier (including the
    practically-unreachable `'exact'` — an id already present in this map
    cannot literally equal a live cast id, since the collector never adds an
    exact match to the map in the first place) collapses to `'alias'`. */
function toBannerResolution(tier: RejectOrphanResolutionTier): OrphanedCharacterFallback['resolution'] {
  return tier === null ? 'unresolved' : tier === 'normalised-id' ? 'normalised' : 'alias';
}

export interface CastState {
  characters: Character[];
  /** fe-16 — characterId → engine the character actually rendered in when it
      differs from its configured engine (`'kokoro'` for a Qwen fallback).
      Hydrated from the book-state GET; drives the "Fallback (Kokoro)" Status
      pill. Optional (absent on pre-fe-16 preloaded test stores) — selectors
      read it through a `?? {}` guard. */
  renderedFallbackByCharacter?: Record<string, string>;
  /** #2023, widened #2040 Wave 3 — orphaned characterId → resolution info.
      Hydrated from the book-state GET alongside `renderedFallbackByCharacter`
      above, but keyed by a manuscript id that does NOT exactly match a live
      cast id rather than a real cast id whose engine changed. Optional for
      the same reason as its sibling — selectors read it through a `?? {}`
      guard. */
  orphanedCharacterFallbacks?: Record<string, OrphanedCharacterFallback>;
  /** Plan 291 (#4031) — bookId → the analysis era latched for that book. A
      book with an era is read-only (store/cast-gate.ts) until a disk re-read
      issued after its analysis ended clears it. Per book, so a book switch
      never moves one book's era onto another, and `hydrateCharacters` never
      touches it. `epoch` moves on every latch, so a re-read issued before the
      latest analysis apply does not clear it. Optional like its siblings. */
  analysisEra?: Record<string, { epoch: number }>;
  /** The last epoch issued per book. A clear never resets it, so a new era
      never reuses an epoch a stale re-read might still hold. */
  analysisEraSeq?: Record<string, number>;
}

/** Plan 291 (#4031, R5) — `mergeCharacters`' meta: `fromAnalysis` marks an
    analysis snapshot apply, which latches the era of `bookId` (else of the
    book the active analysis stream names, else of the open book). */
export interface CastApplyMeta {
  fromAnalysis?: boolean;
  bookId?: string | null;
}

/** Plan 291 (#4031, R31) — `declineMatch`'s meta: `routeBacked` when the
    decline route already recorded it (decline-match-flow.ts), so a read-only
    cast raises no "that change wasn't saved" toast for it. The same meta rides
    `updateCharacter` / `setCharacters` where they mirror a route's result. */
export interface CastDeclineMeta {
  routeBacked?: boolean;
}

/* #6259 — a route gave the row a voice of its own on `engine`: what the linked book lent it there
   goes, so that the caller builds the slot from nothing, as the route did. Runs on an Immer draft. */
function dropBorrowedSlot(c: Character, engine: TtsEngine): void {
  const lent = c.borrowedVoice?.overrideTtsVoices;
  if (!lent?.[engine]) return;
  if (c.overrideTtsVoices?.[engine]?.name === lent[engine].name) delete c.overrideTtsVoices[engine];
  delete lent[engine];
  if (engine !== 'qwen' || !c.borrowedVoice?.voiceUuid) return;
  if (c.voiceUuid === c.borrowedVoice.voiceUuid) delete c.voiceUuid;
  delete c.borrowedVoice.voiceUuid;
}

/* #6304 — a new link replaces what the old one lent: the slots and the uuid go, so that what the
   new link writes is the row's own and the next save keeps it. Runs on an Immer draft. */
function dropLentVoice(c: Character): void {
  for (const engine of Object.keys(c.borrowedVoice?.overrideTtsVoices ?? {}) as TtsEngine[]) {
    dropBorrowedSlot(c, engine);
  }
}

/* #6259 — a kept row keeps the mark on what it borrows, and the lent uuid its slot plays from. */
const keptBorrowed = (existing: Character, inc: Character): Partial<Character> =>
  existing.borrowedVoice
    ? {
        borrowedVoice: existing.borrowedVoice,
        voiceUuid: inc.voiceUuid ?? existing.borrowedVoice.voiceUuid,
      }
    : {};

/* #4067 — the client half of the server's `withForkedUuid` (qwen-voice.ts): the
   row takes the new uuid, loses its qwen `variants`, and its qwen slot name
   follows to `qwen-<uuid>` unless a `libraryUuid` keys it. Runs on an Immer draft. */
function forkRow(c: Character, voiceUuid: string): void {
  dropBorrowedSlot(c, 'qwen');
  c.voiceUuid = voiceUuid;
  const qwen = c.overrideTtsVoices?.qwen;
  if (!qwen) return;
  delete qwen.variants;
  if (qwen.name && !qwen.libraryUuid) qwen.name = `qwen-${voiceUuid}`;
}

/* Empty initial state — the fixture seed (`initialCharacters` from
   ../data/characters) used to live here so the demo had something to show,
   but that meant a real book's Cast view briefly displayed fixture
   characters between click and async hydration. Hydration via
   `hydrateFromAnalysis` / `hydrateCharacters` (from the layout's getBookState
   handler) is the only legitimate source for a real book. */
const initialState: CastState = {
  characters: [],
  renderedFallbackByCharacter: {},
  orphanedCharacterFallbacks: {},
  analysisEra: {},
  analysisEraSeq: {},
};

/* The server recounts these, so an older page value is never an edit. */
const SERVER_COUNTS = new Set(['lines', 'scenes']);

/* #6866 — what was changed on a row after the merge request went out: the answer does not
   hold it, so it wins over the answer. */
function editedSince(sent: Character, now: Character): Partial<Character> {
  const out: Record<string, unknown> = {};
  const was = sent as unknown as Record<string, unknown>;
  const is = now as unknown as Record<string, unknown>;
  for (const key of new Set([...Object.keys(was), ...Object.keys(is)])) {
    if (!SERVER_COUNTS.has(key) && JSON.stringify(was[key]) !== JSON.stringify(is[key]))
      out[key] = is[key];
  }
  return out as Partial<Character>;
}

/** The cast after a merge: the server's rows (`merged`), with what the page's `rows` hold that
    the server does not. With `sentRows` (the rows when the request went out), an edit, an
    added character or a removed one made since is kept too (#6866). */
function mergedCastRows(
  merged: Character[],
  rows: Character[],
  sourceId: string,
  sentRows?: Character[],
): Character[] {
  /* Preserve voice-design + reuse fields on each surviving character —
     those are local-only or library-derived and the server's character
     list doesn't carry them (srv-13: the merge response previously dropped
     the designed voice, persona, not-linked decisions and aliases). */
  const byId = new Map(rows.map((c) => [c.id, c]));
  const sent = new Map((sentRows ?? []).map((c) => [c.id, c]));
  const out: Character[] = [];
  for (const inc of merged) {
    const existing = byId.get(inc.id);
    const before = sent.get(inc.id);
    if (!existing) {
      if (!before) out.push(inc);
      continue;
    }
    const kept: Character = {
      ...inc,
      voiceId: existing.voiceId ?? inc.voiceId,
      matchedFrom: existing.matchedFrom ?? inc.matchedFrom,
      matchFactors: existing.matchFactors ?? inc.matchFactors,
      voiceState: existing.voiceState ?? inc.voiceState,
      overrideTtsVoices: existing.overrideTtsVoices ?? inc.overrideTtsVoices,
      ttsEngine: existing.ttsEngine ?? inc.ttsEngine,
      voiceStyle: existing.voiceStyle ?? inc.voiceStyle,
      ...keptBorrowed(existing, inc),
      ...keptMark(existing),
    };
    out.push({
      ...kept,
      /* A row absent when the request went out was added since: all of it is newer. */
      ...(sentRows ? editedSince(before ?? ({} as Character), existing) : {}),
      notLinkedTo: unionNotLinked(existing.notLinkedTo, inc.notLinkedTo),
      aliases: unionAliases(existing.aliases, inc.aliases),
    });
  }
  if (sentRows) {
    const answered = new Set(merged.map((c) => c.id));
    out.push(...rows.filter((c) => c.id !== sourceId && !sent.has(c.id) && !answered.has(c.id)));
  }
  return out;
}

export const castSlice = createSlice({
  name: 'cast',
  initialState,
  reducers: {
    setCharacters: {
      reducer: (s, a: PayloadAction<Character[], string, CastDeclineMeta | undefined>) => {
        s.characters = a.payload;
      },
      /* `meta.routeBacked`: a route already saved this change (plan 291, I1). */
      prepare: (characters: Character[], meta?: CastDeclineMeta) => ({ payload: characters, meta }),
    },
    /* Same state change as `setCharacters`, but a distinct action type the
       persistence middleware does not persist — for seeding the roster FROM
       disk (Layout's book-state hydrate), which must never echo cast.json
       back to the server (#3395 pass 4). */
    hydrateCharacters: (s, a: PayloadAction<Character[]>) => {
      s.characters = a.payload;
    },
    /* Plan 291 (#4031) — latch `bookId`'s analysis era, or move its epoch.
       Dispatched by the cast gate on an analysis apply, a running snapshot,
       another tab's snapshot or a busy reply listing `analysis`, and by the
       persistence middleware on a cast PUT answered 409 `book_busy`. */
    latchAnalysisEra: (s, a: PayloadAction<{ bookId: string }>) => {
      const seq = (s.analysisEraSeq ??= {});
      const epoch = Math.max(seq[a.payload.bookId] ?? 0, s.analysisEra?.[a.payload.bookId]?.epoch ?? 0) + 1;
      seq[a.payload.bookId] = epoch;
      (s.analysisEra ??= {})[a.payload.bookId] = { epoch };
    },
    /* Clear `bookId`'s era, unless its epoch moved since the re-read that
       clears it was issued. */
    clearAnalysisEra: (s, a: PayloadAction<{ bookId: string; epoch: number }>) => {
      const era = s.analysisEra?.[a.payload.bookId];
      if (era && era.epoch === a.payload.epoch) delete s.analysisEra![a.payload.bookId];
    },
    /* fe-16 — overwrite the per-character render fallback map from the
       book-state GET. Hydrated alongside setCharacters on book open; the empty
       case clears stale entries (e.g. after a fresh render with no fallback). */
    setRenderedFallback: (s, a: PayloadAction<Record<string, string>>) => {
      s.renderedFallbackByCharacter = a.payload ?? {};
    },
    /* #2023, widened #2040 Wave 3 — overwrite the orphaned-characterId
       fallback map from the book-state GET, mirroring setRenderedFallback
       above. */
    setOrphanedCharacterFallbacks: (
      s,
      a: PayloadAction<Record<string, OrphanedCharacterFallback>>,
    ) => {
      s.orphanedCharacterFallbacks = a.payload ?? {};
    },
    declineMatch: {
      reducer: (s, a: PayloadAction<string, string, CastDeclineMeta | undefined>) => {
        const c = s.characters.find((x) => x.id === a.payload);
        if (c) {
          c.matchedFrom = undefined;
          c.matchFactors = undefined;
          /* Declining a link never drops a lock/tune the user set (#3842). */
          if (c.voiceState !== 'locked' && c.voiceState !== 'tuned') c.voiceState = 'generated';
        }
      },
      prepare: (characterId: string, meta?: CastDeclineMeta) => ({ payload: characterId, meta }),
    },
    /* #3992 — mirror the "Don't reuse" marker the decline route returned, so
       applyVoiceMatches' own filter (which reads it) works in the session where
       the decline happened, not only after a re-read. Server-owned: the cast PUT
       takes both lists from disk, so this is local state only. */
    setDeclinedVoice: (
      s,
      a: PayloadAction<{
        characterId: string;
        declinedVoiceFrom: string[];
        declinedVoiceUuids: string[];
      }>,
    ) => {
      const c = s.characters.find((x) => x.id === a.payload.characterId);
      if (!c) return;
      c.declinedVoiceFrom = a.payload.declinedVoiceFrom;
      c.declinedVoiceUuids = a.payload.declinedVoiceUuids;
      giveOwnVoice(c); // #6283
    },
    /* #6243 — mirror the row the copy-voice route returned. The server has
       already written it, so there is no persist rule: only the voice keys move,
       and a key the row lacks is dropped. */
    mirrorCopiedVoice: (s, a: PayloadAction<{ characterId: string; row: Character }>) => {
      const c = s.characters.find((x) => x.id === a.payload.characterId);
      if (!c) return;
      for (const key of COPIED_VOICE_KEYS) {
        if (a.payload.row[key] === undefined) delete c[key];
        else Object.assign(c, { [key]: a.payload.row[key] });
      }
    },
    /* #6283 — mirror of a route that gave this one row a voice, or took it off, and so took it
       off a shared voice. Local-only, no persist rule: the cast save takes the marks from disk. */
    markOwnVoice: (s, a: PayloadAction<{ characterId: string }>) => {
      const c = s.characters.find((x) => x.id === a.payload.characterId);
      if (c) giveOwnVoice(c);
    },
    /* Pin a character's voice so subsequent regenerates preserve it. The
       Profile Drawer's Lock button dispatches this; the change-log slice
       records the matching voice_lock event. */
    lockVoice: (s, a: PayloadAction<string>) => {
      const c = s.characters.find((x) => x.id === a.payload);
      if (c) c.voiceState = 'locked';
    },
    updateCharacter: {
      reducer: (s, a: PayloadAction<Character, string, CastDeclineMeta | undefined>) => {
        const next = a.payload;
        s.characters = s.characters.map((c) => (c.id === next.id ? { ...c, ...next } : c));
      },
      /* `meta.routeBacked`: a route already saved this change (plan 291, I1). */
      prepare: (character: Character, meta?: CastDeclineMeta) => ({ payload: character, meta }),
    },
    /* Plan 108 — set a character's Gemini-generated voice-design persona
       ("voice style"). The server persists it to cast.json; this reducer
       mirrors the returned persona into redux so the future drawer (Wave 4)
       renders the new value without re-hydrating the whole cast. No-op when
       the character id isn't in the slice. */
    setVoiceStyle: (s, a: PayloadAction<{ characterId: string; voiceStyle: string }>) => {
      const { characterId, voiceStyle } = a.payload;
      const c = s.characters.find((x) => x.id === characterId);
      if (c) c.voiceStyle = voiceStyle;
    },
    /* fs-25 — record a freshly-designed Qwen emotion variant in redux so the
       Variants badge + "Has emotion variants" cast filter update live (the
       design route already persisted it to cast.json). No-op for an unknown
       character; preserves the base `name`. */
    setCharacterEmotionVariant: (
      s,
      a: PayloadAction<{ characterId: string; emotion: string; voiceId: string }>,
    ) => {
      const { characterId, emotion, voiceId } = a.payload;
      const c = s.characters.find((x) => x.id === characterId);
      if (!c) return;
      const otv = (c.overrideTtsVoices ??= {});
      const qwen = (otv.qwen ??= { name: '' });
      qwen.variants = { ...(qwen.variants ?? {}), [emotion]: { name: voiceId } };
    },
    /* "Design full cast" — mirror a freshly-designed bespoke Qwen voice into
       redux so the cast row flips "Needs voice" → "Designed" live as the bulk
       job streams each `character_designed` event (the server already persisted
       it to cast.json). No-op for an unknown character; preserves any existing
       variants under the qwen slot. */
    setQwenOverrideName: (s, a: PayloadAction<{ characterId: string; voiceId: string }>) => {
      const { characterId, voiceId } = a.payload;
      const c = s.characters.find((x) => x.id === characterId);
      if (!c) return;
      dropBorrowedSlot(c, 'qwen');
      const otv = (c.overrideTtsVoices ??= {});
      const qwen = (otv.qwen ??= { name: '' });
      qwen.name = voiceId;
    },
    /* fs-38 Wave 3c Task 26 — engine-parameterised sibling of
       setQwenOverrideName. The "use a My-voices entry" assign flow (profile
       drawer's assignMyVoice) can target ANY clone-capable engine's slot, not
       just qwen — setQwenOverrideName stays qwen-only because its OTHER
       caller (the bulk-design SSE stream, cast-design-stream-middleware.ts)
       only ever designs Qwen voices. Carries libraryUuid/provenance too: the
       resolver's coqui branch (tts-voice-mapping.ts resolveTtsVoiceForCharacter)
       only resolves a coqui slot to its clone storage key when BOTH are
       present, so an optimistic write missing them would display a stock
       catalog voice until the next cast refetch — the qwen resolver doesn't
       need them today, but writing them uniformly keeps the mirror correct
       for whichever engine actually needs them and matches what the server
       persists. */
    setOverrideVoiceName: (
      s,
      a: PayloadAction<{
        characterId: string;
        engine: TtsEngine;
        name: string;
        libraryUuid?: string;
        provenance?: OverrideVoiceSlot['provenance'];
      }>,
    ) => {
      const { characterId, engine, name, libraryUuid, provenance } = a.payload;
      const c = s.characters.find((x) => x.id === characterId);
      if (!c) return;
      dropBorrowedSlot(c, engine);
      const otv = (c.overrideTtsVoices ??= {});
      const slot = (otv[engine] ??= { name: '' });
      slot.name = name;
      if (libraryUuid !== undefined) slot.libraryUuid = libraryUuid;
      if (provenance !== undefined) slot.provenance = provenance;
    },
    /* GATE 1, owner-decided — mirror of the "Remove voice" unassign
       (DELETE /api/voice-library/:uuid/assign), which the server has already
       persisted; this is the local-only reflection, same no-persist rule as
       setOverrideVoiceName above.

       Scoped by `libraryUuid`, exactly as the route is: the slot is dropped
       ONLY when it still points at the voice being removed. That predicate is
       what makes this safe against an over-broad `cleared` list — mock mode
       cannot narrow its response to the slots that really matched (see
       mockUnassignLibraryVoice), and a stale response could otherwise erase a
       slot now holding a DIFFERENT library voice. Removing the whole slot,
       not just its markers, is deliberate: a slot keeping `name` without
       `libraryUuid`/`provenance` would strand the character on a raw
       `xtts-<uuid>` storage key no resolver recognises. */
    clearOverrideVoiceSlot: (
      s,
      a: PayloadAction<{ characterId: string; engine: TtsEngine; libraryUuid: string }>,
    ) => {
      const { characterId, engine, libraryUuid } = a.payload;
      const c = s.characters.find((x) => x.id === characterId);
      const slot = c?.overrideTtsVoices?.[engine];
      if (!slot || slot.libraryUuid !== libraryUuid) return;
      delete c!.overrideTtsVoices![engine];
    },
    /* srv-43 — mirror a freshly-minted voiceUuid into redux so a "Play 12s"
       immediately after design resolves the uuid-keyed cache entry without
       waiting for the next cast refetch. No-op for an unknown character. */
    setCharacterVoiceUuid: (
      s,
      a: PayloadAction<{ characterId: string; voiceUuid: string }>,
    ) => {
      const { characterId, voiceUuid } = a.payload;
      const c = s.characters.find((x) => x.id === characterId);
      if (!c) return;
      /* #3992 — a CHANGED uuid is a fork (the design-time separation of a
         declined row): the server dropped the row's qwen `variants` with it
         (their `<uuid>__<emotion>` files belong to the old uuid) and renamed its
         slot, so the autosave spreads must not write either back (#4067). A first
         mint (no uuid before) is not a fork by this test: the server keeps the
         legacy name. A row with no uuid that the design DID separate is not
         visible here; the design stream says so (`separated`) and dispatches
         forkCharacterVoiceUuid instead. */
      if (c.voiceUuid && c.voiceUuid !== voiceUuid) {
        forkRow(c, voiceUuid);
        return;
      }
      c.voiceUuid = voiceUuid;
    },
    /* #4067 — mirror of the server's `withForkedUuid`
       (server/src/routes/qwen-voice.ts), which the decline route and a design's
       separation of a declined row both apply: a row moved onto a voice of its own
       takes the new uuid, loses its qwen `variants` whether or not it had a uuid
       before (a legacy row has none, so setCharacterVoiceUuid's changed-uuid test
       misses it), and its qwen slot name follows to `qwen-<uuid>`, the key the
       base family was copied to. A slot with a `libraryUuid` is keyed by that, so
       its name stays. Local-only, no persist rule. Dispatched by the decline flow
       and by the design stream when the server reports `separated`; a plain first
       mint goes through setCharacterVoiceUuid, which keeps the legacy name. */
    forkCharacterVoiceUuid: (
      s,
      a: PayloadAction<{ characterId: string; voiceUuid: string }>,
    ) => {
      const { characterId, voiceUuid } = a.payload;
      const c = s.characters.find((x) => x.id === characterId);
      if (!c) return;
      forkRow(c, voiceUuid);
    },
    /* fs-34 — drop a designed Qwen emotion variant from redux so the Variants
       badge + count update live (the DELETE route already removed it from
       cast.json + disk — this is local-only, no persist rule, mirroring
       setCharacterEmotionVariant). Clears the empty `variants` map so the badge
       disappears. No-op for an unknown character / absent variant. */
    removeCharacterEmotionVariant: (
      s,
      a: PayloadAction<{ characterId: string; emotion: string }>,
    ) => {
      const { characterId, emotion } = a.payload;
      const c = s.characters.find((x) => x.id === characterId);
      const variants = c?.overrideTtsVoices?.qwen?.variants;
      if (!variants || !(emotion in variants)) return;
      delete variants[emotion as keyof typeof variants];
      if (Object.keys(variants).length === 0) delete c!.overrideTtsVoices!.qwen!.variants;
    },
    /* Redesign invalidation — clear ALL of a character's designed Qwen emotion
       variants from redux when a redesign is approved. They were minted from the
       base embedding the redesign replaces, so the server now treats them as
       stale (#4040); this drops them locally at once so the save-path
       spreads don't re-persist the stale slots and the cast's "Emotion variants"
       demand re-surfaces them live. Local-only, mirroring
       removeCharacterEmotionVariant. No-op for an unknown character / no variants. */
    clearCharacterEmotionVariants: (s, a: PayloadAction<{ characterId: string }>) => {
      const c = s.characters.find((x) => x.id === a.payload.characterId);
      if (c?.overrideTtsVoices?.qwen?.variants) delete c.overrideTtsVoices.qwen.variants;
    },
    /* #4040 — a base redesign makes every emotion variant minted from the OLD
       base stale on the server (dropped from the book GET, the cast PUT and
       render) on EVERY row sharing the voice key, not just the redesigned one.
       Reconcile the open tab with a fresh read: for each named row, of the
       `emotions` the caller saw in the store at dispatch time, drop those the
       payload's `variants` no longer carries. Prune-only and variants-only, so
       unsaved edits to other cast fields survive, a row the read does not name
       is untouched, and a variant that arrived after dispatch is never in
       `emotions`, so it survives. Not a persisted action: the server already
       holds this state. */
    pruneStaleEmotionVariants: (
      s,
      a: PayloadAction<Array<{ id: string; emotions: string[]; variants?: Record<string, unknown> }>>,
    ) => {
      for (const fresh of a.payload) {
        const c = s.characters.find((x) => x.id === fresh.id);
        const local = c?.overrideTtsVoices?.qwen?.variants;
        if (!local) continue;
        const keep = fresh.variants ?? {};
        for (const emotion of fresh.emotions) {
          if (!(emotion in keep)) delete local[emotion as keyof typeof local];
        }
        if (Object.keys(local).length === 0) delete c!.overrideTtsVoices!.qwen!.variants;
      }
    },
    /* From POST /api/manuscripts/:id/analysis response. The analyser schema
       leaves voiceState optional, but freshly-analysed characters have, by
       definition, just had a voice generated for them — default the field
       so the Cast view's Status column renders the green "Generated" pill
       instead of nothing. */
    hydrateFromAnalysis: {
      reducer: (s, a: PayloadAction<AnalyseResponse, string, CastApplyMeta | undefined>) => {
        const { characters } = a.payload;
        if (!characters?.length) return;
        /* Overlay the existing slice's voice-design fields onto the freshly-analysed
           roster, matched by id — the SAME preservation mergeCharacters already does
           for live Phase-0a snapshots (#518). The analysis-complete payload that lands
           on /confirm carries voice continuity only for characters matched against
           OTHER books in the series (the series-reuse pass); a character DESIGNED IN
           THIS BOOK (overrideTtsVoices.qwen, no voiceId/matchedFrom) finds no match and
           arrives voiceless. A flat replace dropped it in Redux, so /confirm rendered
           "No voice designed yet" for Berrin/Sela/Quill even though cast.json on disk
           still held the voice. Existing-wins ONLY when the existing entry has the
           field, so a fresh reuse link stamped this run still flows through. */
        const byId = new Map(s.characters.map((c) => [c.id, c]));
        s.characters = characters.map((inc) => {
          const existing = byId.get(inc.id);
          if (!existing) return inc.voiceState ? inc : { ...inc, voiceState: 'generated' };
          return {
            ...inc,
            voiceId: existing.voiceId ?? inc.voiceId,
            matchedFrom: existing.matchedFrom ?? inc.matchedFrom,
            /* matchFactors is voice-match-only — the analyzer payload never carries
               it, so there is no incoming value to fall back to; just keep ours. */
            matchFactors: existing.matchFactors,
            voiceState: existing.voiceState ?? inc.voiceState ?? 'generated',
            overrideTtsVoices: existing.overrideTtsVoices ?? inc.overrideTtsVoices,
            ttsEngine: existing.ttsEngine ?? inc.ttsEngine,
            voiceStyle: existing.voiceStyle ?? inc.voiceStyle,
            ...keptBorrowed(existing, inc),
            ...keptMark(existing),
            notLinkedTo: existing.notLinkedTo ?? inc.notLinkedTo,
            aliases: unionAliases(existing.aliases, inc.aliases),
          };
        });
      },
      prepare: (response: AnalyseResponse, meta?: CastApplyMeta) => ({ payload: response, meta }),
    },
    /* Live cast-update events from Phase 0a (per-chapter cast detection).
       Each event carries the running roster snapshot — upsert by id so
       user-locked voiceId / matchedFrom on existing entries survive a
       mid-analysis snapshot replacing them. New characters land at the
       end of the array in roster discovery order. */
    /* Plan 291 — the meta's `fromAnalysis` marks it as an analysis apply
       (all four generation.tsx sites). */
    mergeCharacters: {
      reducer: (s, a: PayloadAction<Character[], string, CastApplyMeta | undefined>) => {
        const incoming = a.payload;
        if (!incoming?.length) return;
        const byId = new Map(s.characters.map((c) => [c.id, c]));
        const next: Character[] = [];
        const seen = new Set<string>();
        for (const inc of incoming) {
          next.push(overlaySnapshotEntry(byId.get(inc.id), inc));
          seen.add(inc.id);
        }
        /* Carry forward any locally-known characters the snapshot omitted.
           REQUIRED for the generation-time SUBSET path (generation.tsx feeds
           a single re-analysed chapter's characters here), which is a genuine
           delta — dropping the untouched rows would wipe the rest of the cast.
           The full-roster analysis live view uses `replaceLiveRoster` instead. */
        for (const c of s.characters) {
          if (!seen.has(c.id)) next.push(c);
        }
        s.characters = next;
      },
      prepare: (characters: Character[], meta?: CastApplyMeta) => ({ payload: characters, meta }),
    },
    /* Full-roster snapshot from Phase-0a live cast detection (analysis view).
       Unlike `mergeCharacters`, this REPLACES the roster with the snapshot —
       rows absent from the snapshot are DROPPED, not carried forward. The
       server's live snapshots are already name-deduped and verifier-pruned
       (previewFoldForLiveView), so faithfully mirroring each one keeps the
       "Cast so far" pills free of two display artefacts the carry-forward
       loop caused: (a) same-name duplicates left behind when a Tier-1 merge
       re-keys a survivor's id mid-stream (the earlier singleton id lingers),
       and (b) characters the verifier later dropped resurrecting on every
       later event. Voice / design fields are still preserved by id-match for
       any surviving row (#518 / srv-13). No-op on an empty snapshot so a stray
       empty event can't wipe a populated roster. */
    replaceLiveRoster: {
      reducer: (s, a: PayloadAction<Character[], string, CastApplyMeta | undefined>) => {
        const incoming = a.payload;
        if (!incoming?.length) return;
        const byId = new Map(s.characters.map((c) => [c.id, c]));
        s.characters = incoming.map((inc) => overlaySnapshotEntry(byId.get(inc.id), inc));
      },
      prepare: (characters: Character[], meta?: CastApplyMeta) => ({ payload: characters, meta }),
    },
    /* From POST /api/books/:bookId/cast/merge — replaces the local cast
       with the server's merged list. The server is authoritative because
       it walks manuscript-edits.json + the analysis cache to recompute
       lines / scenes; doing the merge in the reducer would risk drift
       against the persisted state. */
    applyMerge: (
      s,
      /* #5609 — the ids also rename the speaker in the chapter rows (chapters slice).
         #6866 — `sentRows`: the rows when the request went out (see `mergedCastRows`). */
      a: PayloadAction<{
        characters: Character[];
        sourceId: string;
        targetId: string;
        sentRows?: Character[];
      }>,
    ) => {
      const { characters, sourceId, sentRows } = a.payload;
      if (!characters) return;
      s.characters = mergedCastRows(characters, s.characters, sourceId, sentRows);
    },
    /* From POST /api/books/:bookId/cast/add-from-roster — the user
       picked a prior series-mate's character from the manuscript-view
       reassign picker and the server has appended a new row to this
       book's cast.json. Idempotent on the redux side: if a character
       with the same id already exists (shouldn't happen — server mints
       unique ids — but defensive against double-dispatch under network
       retry) the existing entry is left in place. The caller follows
       with manuscriptActions.setSentenceCharacter / setSentencesCharacter
       using the returned id to reassign the originating sentence. */
    addCharacter: (s, a: PayloadAction<Character>) => {
      const incoming = a.payload;
      if (s.characters.some((c) => c.id === incoming.id)) return;
      s.characters.push(incoming);
    },
    /* From POST /api/books/:bookId/cast/unlink-alias — split an alias
       chip off its current character back into its own standalone cast
       member. Delta-only: strip the alias off the source's aliases list
       (case-insensitive, trim-tolerant), then append the new character
       at the end (matches the analyser fold + cast-merge convention of
       appending freshly-minted entries). No sentence reassignment here
       — the Reassign Lines modal (unlink source) handles those via
       manuscriptActions.setSentencesCharacterBulk. */
    applyUnlinkAlias: (
      s,
      a: PayloadAction<{
        sourceCharacterId: string;
        aliasName: string;
        newCharacter: Character;
        leftShare?: string[];
      }>,
    ) => {
      const { sourceCharacterId, aliasName, newCharacter, leftShare } = a.payload;
      const key = aliasName.trim().toLowerCase();
      const source = s.characters.find((c) => c.id === sourceCharacterId);
      if (source) {
        source.aliases = (source.aliases ?? []).filter((n) => n.trim().toLowerCase() !== key);
      }
      leaveShare(s.characters, leftShare); // #6283
      /* Append the new standalone character. Idempotent on id (double-
         dispatch under network retry leaves the existing entry in place,
         mirroring addCharacter). Default voiceState to 'generated' so the
         Cast view's Status column renders a pill rather than blank. */
      if (!s.characters.some((c) => c.id === newCharacter.id)) {
        s.characters.push({
          ...newCharacter,
          voiceState: newCharacter.voiceState ?? 'generated',
        });
      }
    },
    /* From POST /api/books/:bookId/cast/add-alias — append a typed name
       to a character's aliases array. Idempotent (case-insensitive
       dedup), rejects self-aliases silently (server returns 400 in that
       case — surfaced as an error toast at the dispatch site). */
    applyAddAlias: (s, a: PayloadAction<{ characterId: string; aliasName: string }>) => {
      const { characterId, aliasName } = a.payload;
      const trimmed = aliasName.trim();
      if (!trimmed) return;
      const target = s.characters.find((c) => c.id === characterId);
      if (!target) return;
      const key = trimmed.toLowerCase();
      if (key === target.name.trim().toLowerCase()) return;
      const existing = target.aliases ?? [];
      if (existing.some((n) => n.trim().toLowerCase() === key)) return;
      target.aliases = [...existing, trimmed];
    },
    /* From POST /api/books/:bookId/cast/repoint-alias — move an alias string
       off `sourceCharacterId` and onto `targetCharacterId`. Strip is
       unconditional; append is case-insensitive-idempotent and skipped when the
       alias equals the target's own name (the name already covers it). Idempotent
       under double-dispatch. Line movement is handled separately by the reassign
       modal, exactly as in the unlink flow. */
    applyRepointAlias: (
      s,
      a: PayloadAction<{
        sourceCharacterId: string;
        aliasName: string;
        targetCharacterId: string;
        leftShare?: string[];
      }>,
    ) => {
      const { sourceCharacterId, aliasName, targetCharacterId, leftShare } = a.payload;
      const key = aliasName.trim().toLowerCase();
      if (!key) return;
      if (sourceCharacterId === targetCharacterId) return;
      const source = s.characters.find((c) => c.id === sourceCharacterId);
      const target = s.characters.find((c) => c.id === targetCharacterId);
      if (!source || !target) return;
      leaveShare(s.characters, leftShare); // #6283
      source.aliases = (source.aliases ?? []).filter((n) => n.trim().toLowerCase() !== key);
      const existing = target.aliases ?? [];
      if (
        key !== target.name.trim().toLowerCase() &&
        !existing.some((n) => n.trim().toLowerCase() === key)
      ) {
        target.aliases = [...existing, aliasName.trim()];
      }
    },
    /* Set a character's primary display name. Serves two drawer affordances:
       free-text rename ("Dame Linnet" → "Councilor Linnet") and promoting an
       existing alias to be the primary name. Both collapse here because the
       old primary name is ALWAYS demoted into aliases — a rename never loses
       a name (earlier chapters may still use the old title). When the new
       name is itself an existing alias (the promote case), it's stripped from
       the aliases list so it doesn't double up. Dedup is case-insensitive,
       trim-tolerant; display casing is preserved. Persisted to cast.json via
       the 'cast/renameCharacter' rule in persistence-middleware.ts. */
    renameCharacter: (s, a: PayloadAction<{ characterId: string; name: string }>) => {
      const { characterId, name } = a.payload;
      const trimmed = name.trim();
      if (!trimmed) return;
      const c = s.characters.find((x) => x.id === characterId);
      if (!c) return;
      const oldName = c.name;
      const newKey = trimmed.toLowerCase();
      if (oldName.trim().toLowerCase() === newKey) return;
      /* Strip the new name off the aliases if present (covers promote). */
      let aliases = (c.aliases ?? []).filter((al) => al.trim().toLowerCase() !== newKey);
      /* Demote the old primary into aliases (the lossless swap), de-duped. */
      const oldKey = oldName.trim().toLowerCase();
      if (oldKey && !aliases.some((al) => al.trim().toLowerCase() === oldKey)) {
        aliases = [...aliases, oldName];
      }
      c.name = trimmed;
      c.aliases = aliases;
    },
    /* From POST /api/books/:bookId/cast/link-prior — the user just
       manually declared "this character is the same person as that one
       from a prior series book." Single-row analogue of applyVoiceMatches
       (no candidates list, no factors): write matchedFrom + voiceId +
       voiceState='reused' so the confirm card's "Continuity preserved"
       footer + "Sync profile" checkbox light up exactly like the
       auto-match path. A locked/tuned row records NO matchedFrom: it keeps
       its own voice, and a link would make every hydrate site (and PUT
       /state) copy the other book's voice onto it. The profile merge still
       applies (#3842). */
    applyManualMatch: (
      s,
      a: PayloadAction<{
        characterId: string;
        matchedFrom: NonNullable<Character['matchedFrom']>;
        voiceId?: string;
        /* Profile content the server merged from the prior character onto
           this one (representative quotes + descriptors). Applied here so the
           open drawer + cast row reflect the inherited quotes/attributes
           immediately; the persist-middleware rule for applyManualMatch then
           round-trips them to cast.json. Present only when the link changed
           something. */
        profile?: {
          evidence?: Character['evidence'];
          attributes?: string[];
          description?: string;
          tone?: Character['tone'];
          gender?: Character['gender'];
          ageRange?: Character['ageRange'];
        };
        /* F7, #6304 — the server moved the row onto the target's voice (a relink, or a
           link of a row with no slot): mirror its uuid (null: none) and qwen slot (null:
           none), so the autosave this action triggers writes them, not the voice it left. */
        voice?: {
          voiceUuid: string | null;
          qwen: NonNullable<Character['overrideTtsVoices']>['qwen'] | null;
          /* #6304 — the other engines' slots the link copied onto the row; the row's own
             pick wins. Without them the autosave would drop the server's copies. */
          otherSlots?: Character['overrideTtsVoices'];
          /* Review pass 1 — same-book rows on its voice that moved with it. */
          movedCharacterIds?: string[];
        };
      }>,
    ) => {
      const { characterId, matchedFrom, voiceId, profile, voice } = a.payload;
      const c = s.characters.find((x) => x.id === characterId);
      if (!c) return;
      if (c.voiceState !== 'locked' && c.voiceState !== 'tuned') {
        c.matchedFrom = matchedFrom;
        /* the factors belonged to the previous candidate */
        c.matchFactors = undefined;
        c.voiceId = voiceId ?? c.voiceId;
        c.voiceState = 'reused';
        delete c.ownVoiceId; // #6283 — the link puts the row back on the linked voice
        dropLentVoice(c);
      }
      if (voice) {
        const moved = new Set(voice.movedCharacterIds ?? []);
        for (const row of s.characters) {
          if (row !== c && !moved.has(row.id)) continue;
          if (voice.voiceUuid) row.voiceUuid = voice.voiceUuid;
          else delete row.voiceUuid;
          const { qwen: _left, ...ownSlots } = row.overrideTtsVoices ?? {};
          void _left;
          /* The link copied onto the linked row only, not the moved ones. */
          const slots = row === c ? { ...voice.otherSlots, ...ownSlots } : ownSlots;
          row.overrideTtsVoices = voice.qwen ? { ...slots, qwen: voice.qwen } : slots;
        }
      }
      if (profile) {
        if (profile.evidence !== undefined) c.evidence = profile.evidence;
        if (profile.attributes !== undefined) c.attributes = profile.attributes;
        if (profile.description !== undefined) c.description = profile.description;
        if (profile.tone !== undefined) c.tone = profile.tone;
        if (profile.gender !== undefined) c.gender = profile.gender;
        if (profile.ageRange !== undefined) c.ageRange = profile.ageRange;
      }
    },
    /* From POST /api/books/:bookId/cast/:characterId/not-linked-to (plan 101).
       The user has just declared "these two cross-book characters are
       intentionally different people" (e.g. teenage Wren vs adult
       Wren). Server has pair-written the entry to both books' cast.json;
       on the source side this reducer mirrors the write into redux so
       the duplicate-candidate detection memo immediately stops surfacing
       the pair. The OTHER book's redux state lives in a different tab /
       a foreign-cast cache — that side's write will be picked up the
       next time its cast hydrates. Idempotent on duplicate dispatch. */
    applyNotLinked: (
      s,
      a: PayloadAction<{
        characterId: string;
        otherBookId: string;
        otherCharacterId: string;
      }>,
    ) => {
      const { characterId, otherBookId, otherCharacterId } = a.payload;
      const c = s.characters.find((x) => x.id === characterId);
      if (!c) return;
      const existing = c.notLinkedTo ?? [];
      if (existing.some((p) => p.bookId === otherBookId && p.characterId === otherCharacterId)) {
        return;
      }
      c.notLinkedTo = [...existing, { bookId: otherBookId, characterId: otherCharacterId }];
    },
    /* From DELETE /api/books/:bookId/cast/:characterId/not-linked-to (fs-11).
       Undo a prior "different on purpose" decision — strip the (otherBookId,
       otherCharacterId) entry from this character's notLinkedTo so the
       voices-view duplicate detector re-surfaces the pair. Idempotent: a
       no-op when the entry is already absent. The OTHER book's redux state
       lives elsewhere (its side is reconciled via the foreign-cast cache). */
    removeNotLinked: (
      s,
      a: PayloadAction<{
        characterId: string;
        otherBookId: string;
        otherCharacterId: string;
      }>,
    ) => {
      const { characterId, otherBookId, otherCharacterId } = a.payload;
      const c = s.characters.find((x) => x.id === characterId);
      if (!c?.notLinkedTo) return;
      c.notLinkedTo = c.notLinkedTo.filter(
        (p) => !(p.bookId === otherBookId && p.characterId === otherCharacterId),
      );
    },
    /* From POST /api/books/:bookId/cast/:characterId/reject-orphan-match
       (#2040 Task 17; pair-scoped + response-driven by #2092/#2089). The
       user has just declared "orphanedId is NOT the same character as
       characterId" via the orphaned-character-fallback banner's "not the
       same character" action. The server has recorded the rejection
       durably (cast-id-history.json's `rejectedPairs`, honoured after the
       exact-id tier but ahead of the history / normalised-id /
       normalised-history tiers) and returned `orphanedId`'s resolution
       RECOMPUTED after that write — this reducer applies the server's own
       answer rather than guessing 'unresolved' (D2 makes that the common
       case, but not the only one: some OTHER, unblocked tier can still
       resolve `orphanedId` post-reject, and guessing would silently
       disagree with what the next book-state hydrate reports). Also pushes
       `characterId` onto `rejectedAgainst` (deduped) so the banner can
       render the "Not <Name> · Undo" chip. No-op for an id no longer in the
       map (double-dispatch under network retry, or already updated). The
       `notLinkedTo` mirror onto the live character is a separate dispatch
       (`applyNotLinked`, same as the cross-book "different variant" flow)
       — this reducer only owns the orphan map. */
    applyOrphanRejection: (
      s,
      a: PayloadAction<{
        orphanedId: string;
        characterId: string;
        resolution: RejectOrphanResolutionTier;
        resolvedCharacterId?: string;
      }>,
    ) => {
      const { orphanedId, characterId, resolution, resolvedCharacterId } = a.payload;
      const entry = s.orphanedCharacterFallbacks?.[orphanedId];
      if (!entry) return;
      entry.resolution = toBannerResolution(resolution);
      entry.resolvedCharacterId = resolvedCharacterId;
      /* #2129 — a reject/undo changes what this id RESOLVES to, which can also
         change whether its rendered audio is current; this reducer cannot know
         which (no history, no segments files here). `'unknown'` is the honest
         value and buckets as needs-a-re-render, so the optimistic update can
         never claim "audio is current" on the strength of a stale field. The
         next book-state hydrate replaces it with the server's real verdict. */
      entry.audioCurrent = 'unknown';
      const existing = entry.rejectedAgainst ?? [];
      if (!existing.includes(characterId)) {
        entry.rejectedAgainst = [...existing, characterId];
      }
    },
    /* From DELETE /api/books/:bookId/cast/:characterId/reject-orphan-match
       (#2092/#2089 D5) — undo a prior reject. Mirrors applyOrphanRejection
       above: applies the server's own post-undo resolution rather than
       guessing (restoring a forgotten `supersededBy` alias is what makes
       the undo lossless, and only the server knows whether that happened),
       and drops `characterId` out of `rejectedAgainst` (clearing the field
       entirely once the list is empty, matching the "absent when never
       rejected" contract the collector documents). No-op for an id no
       longer in the map. The `notLinkedTo` mirror is a separate dispatch
       (`removeNotLinked`) — this reducer only owns the orphan map. */
    undoOrphanRejection: (
      s,
      a: PayloadAction<{
        orphanedId: string;
        characterId: string;
        resolution: RejectOrphanResolutionTier;
        resolvedCharacterId?: string;
      }>,
    ) => {
      const { orphanedId, characterId, resolution, resolvedCharacterId } = a.payload;
      const entry = s.orphanedCharacterFallbacks?.[orphanedId];
      if (!entry) return;
      entry.resolution = toBannerResolution(resolution);
      entry.resolvedCharacterId = resolvedCharacterId;
      /* #2129 — same reasoning as applyOrphanRejection above: this reducer
         cannot compute currency (no history, no segments files here), and
         `restoreSupersededId` stamps the CURRENT seq on an undo, so the
         server's next verdict is `false` — 'unknown' is the honest,
         fail-closed placeholder until the next hydrate replaces it. */
      entry.audioCurrent = 'unknown';
      if (entry.rejectedAgainst) {
        const next = entry.rejectedAgainst.filter((id) => id !== characterId);
        entry.rejectedAgainst = next.length ? next : undefined;
      }
    },
    /* #2092/#2089 F5 (fix round 5) — a governing pair can surface a chip on
       TWO DIFFERENT rows: the normalised-tier collision shape
       (`rejectedPairsGoverning`'s own doc comment, server/src/store/
       cast-resolve.ts) lets 'the_torment' and 'The-Torment' each carry a
       chip for the same rejected target. DELETE's response names every
       removed pair's raw spelling in `removedFrom`, but
       `handleUndoOrphanRejection` (src/views/cast.tsx) dispatches
       `undoOrphanRejection` above only for the CLICKED row's own
       `orphanedId` — it has no server-computed `resolution` for a SIBLING
       row named in `removedFrom`, so unlike `undoOrphanRejection` this
       reducer touches ONLY `rejectedAgainst`, not `resolution`/
       `resolvedCharacterId` (setting those from data that was never
       computed for this row would be a guess, not a mirror). No-op for an
       id no longer in the map or already clear — same idempotent shape as
       `undoOrphanRejection`. This is UX polish, not a correctness fix: the
       stale chip self-corrects on the next hydrate regardless (cast-
       slice.ts's merge takes the server's own truth). */
    clearOrphanRejectedAgainst: (
      s,
      a: PayloadAction<{
        orphanedId: string;
        characterId: string;
      }>,
    ) => {
      const { orphanedId, characterId } = a.payload;
      const entry = s.orphanedCharacterFallbacks?.[orphanedId];
      if (!entry?.rejectedAgainst) return;
      const next = entry.rejectedAgainst.filter((id) => id !== characterId);
      entry.rejectedAgainst = next.length ? next : undefined;
    },
    /* From POST /api/books/:bookId/cast/:characterId/link-orphan-match
       (#2238) — the orphaned-character-fallback banner's "Link to this
       character" action, the positive mirror of applyOrphanRejection above.
       The server has durably recorded characterId as orphanedId's live
       target (cast-id-history.json's supersededBy, via retireCharacterId)
       and returned orphanedId's resolution recomputed after that write —
       this reducer applies the server's own answer, same as
       applyOrphanRejection, rather than guessing. Unlike a reject, a link
       never writes a notLinkedTo edge and never touches `rejectedAgainst`:
       if this exact pair carried a prior rejection, the caller
       (handleLinkOrphanMatch, cast.tsx) already cleared it by dispatching
       undoOrphanRejection via the EXISTING undo path
       (handleUndoOrphanRejection) before this action was even dispatched —
       reusing that path rather than a second removal (#2238's own design
       decision). No-op for an id no longer in the map.

       Merge-reconciliation fix (#2128/#2129 x #2238) - same reasoning as
       applyOrphanRejection/undoOrphanRejection above: a link changes what
       `orphanedId` resolves onto, so any currency verdict computed for its
       PRIOR resolution (very likely `unresolved`, since this action only
       ever fires from the needs-decision section) is stale evidence, not
       current evidence. Leaving `audioCurrent` untouched here would let a
       leftover `'true'`/`'false'` from before the link keep presenting an id
       whose target just changed as though its currency had been
       recalculated. `'unknown'` is the same honest, fail-closed placeholder
       the other two optimistic reducers use; the next book-state hydrate
       replaces it with the server's real verdict. */
    applyOrphanLink: (
      s,
      a: PayloadAction<{
        orphanedId: string;
        characterId: string;
        resolution: RejectOrphanResolutionTier;
        resolvedCharacterId?: string;
      }>,
    ) => {
      const { orphanedId, resolution, resolvedCharacterId } = a.payload;
      const entry = s.orphanedCharacterFallbacks?.[orphanedId];
      if (!entry) return;
      entry.resolution = toBannerResolution(resolution);
      entry.resolvedCharacterId = resolvedCharacterId;
      entry.audioCurrent = 'unknown';
    },
    /* From POST /api/books/:bookId/voice-match. Carries bookId + characterId
       through to matchedFrom so the confirm view's override toggle has a
       stable handle on the library record (POST /api/library-cast/override).
       A locked or tuned character is returned untouched (#3842): a recorded
       matchedFrom would make the server hydrate the other book's voice onto it. */
    applyVoiceMatches: (s, a: PayloadAction<VoiceMatchResponse>) => {
      const { matches } = a.payload;
      const byId = Object.fromEntries((matches || []).map((m) => [m.characterId, m]));
      s.characters = s.characters.map((c) => {
        const m = byId[c.id];
        if (!m || !m.candidates?.length) return c;
        if (c.voiceState === 'locked' || c.voiceState === 'tuned') return c;
        /* #3992 — never re-link a row to a book it declined ("Don't reuse"). The
           server already drops these from the response; this keeps a stale or
           third-party response from re-linking a row the client knows is declined. */
        const top = m.candidates.find((cand) => !(cand.fromBookId && c.declinedVoiceFrom?.includes(cand.fromBookId)));
        if (!top) return c;
        return {
          ...c,
          voiceId: top.voiceId,
          voiceState: 'reused' as const,
          matchedFrom: {
            bookId: top.fromBookId,
            characterId: top.fromCharacterId,
            bookTitle: top.fromBookTitle,
            confidence: top.score,
          },
          matchFactors: top.factors,
        };
      });
    },
  },
});

export const castActions = castSlice.actions;

interface CastRootShape {
  cast: CastState;
}

const selectCastCharacters = (s: CastRootShape): Character[] => s.cast.characters;

/** characterId → its currently-pinned `ttsModelKey`, for the roster badge.
    Memoised on the `characters` reference — an unmemoized `new Map(...)`
    allocates a fresh Map on every call even when nothing changed, which
    react-redux's dev-mode stability check flags as "returned a different
    result when called with the same parameters" and forces the (large,
    frequently-mounted) Cast view to re-render on every store dispatch, not
    just cast-relevant ones (#1308). */
export const selectCastTierByCharacterId = createSelector(
  [selectCastCharacters],
  (characters): Map<string, Character['ttsModelKey']> =>
    new Map(characters.map((c) => [c.id, c.ttsModelKey])),
);

/** id -> display name for every cast row with a non-empty name. Memoised
    (createSelector) so consumers get a stable reference until the roster
    changes. Feeds QaReportCard's "Needs re-render" listing (#3680). */
export const selectCharacterNamesById = createSelector(
  [selectCastCharacters],
  (characters): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const c of characters) {
      if (typeof c.name === 'string' && c.name.trim() !== '') out[c.id] = c.name;
    }
    return out;
  },
);
