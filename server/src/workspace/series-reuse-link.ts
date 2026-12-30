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
import { scanLibraryCharacters, type LibraryCharacterRecord } from './library-cast-scan.js';
import { BOOKS_ROOT, stateJsonPath } from './paths.js';
import { join } from 'node:path';
import { readStateJsonWithRecovery } from './state-migrate.js';
import { voiceLinkId } from './borrowed-voice-link.js';
import { declinesVoice } from '../store/declined-voice.js';
import { scoreOne, type CharacterMatchInput, type LibraryVoice } from '../routes/voice-match.js';
import { resolveReusedVoiceFields, withEmotionsOnKey, type CastLoader } from '../tts/hydrate-reused-voice.js';
import { createWorkspaceCastLoader, voiceFileThere } from '../tts/hydrate-reused-voice-workspace.js';
import type { TtsEngine } from '../tts/index.js';
import { characterHasClonedSlot } from '../tts/clone-engines.js';
import { markLinkedCloneSlots } from '../tts/mark-linked-clone-slots.js';
import { seriesLinkKey, type SeriesPerson } from '../store/cast-name-match.js';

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
  /** #6853 — filled with the earlier rows each row's link stands for. */
  people?: Map<string, SeriesPerson>;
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
}

/* Revert a stale-linked character. A pure reuse row's voice was denormalised
   FROM the now-stale link, so it reverts to a fresh, unlinked voice; a user-
   owned voice (tuned/locked) keeps its voice and only loses the dead badge.

   GATE 2 D-2 — a CLONED voice keeps its voice too. This unconditional delete
   was the last unguarded destructive write on the consent surface: any
   `voiceState: 'reused'` character whose link went stale had its
   overrideTtsVoices / voiceStyle / ttsEngine / voiceUuid wiped, cloned slot
   included, silently and at analysis time. A real person's consented voice
   would simply be gone from the book the next time it was re-analysed, with
   no refusal and nothing in the response to notice — and the next render
   would read their lines in a catalogue voice.

   Guarded consistently with this file's own sibling path: the denormalise
   side routes through `resolveReusedVoiceFields`, which refuses to hydrate a
   character carrying a cloned slot (hydrate-reused-voice.ts:133) using the
   FAIL-SAFE `characterHasClonedSlot` — provenance only, no libraryUuid
   validation, because a guard that decides whether to PRESERVE must protect a
   malformed cloned slot too. Same FAIL-SAFE predicate, but NOT the same input:
   the denormalise half runs it on the loader's relabelled source (#5811: a
   LINKED COPY of a cloned entry counts as a clone). `applyStaleLinkPrune`
   gives this function the same reading of the row: a pre-fix row holding a
   linked copy of a `cloned` library entry is kept like a real clone (owner
   decision 2026-12-13, #5858), via `markLinkedCloneSlots` run on a COPY of the
   slots, so the relabel never reaches cast.json (the #5811 precedent).
   `keepsClonedSlot` is that answer, decided by the caller.

   The dead link itself is still cleared for a cloned character (matchedFrom,
   matchFactors, and the reuse identity), so the row stops advertising a
   source that no longer qualifies — mirroring the resolver, which declines to
   COPY the voice without pretending the link is still live. Only the voice
   fields are preserved; they are the character's own, not the link's. */
function clearStaleLink(c: LinkableCharacter, keepsClonedSlot: boolean): void {
  delete c.matchedFrom;
  delete c.matchFactors;
  if (c.voiceState === 'reused') {
    c.voiceId = c.id;
    c.voiceState = 'generated';
    if (keepsClonedSlot) return;
    delete c.overrideTtsVoices;
    delete c.voiceStyle;
    delete c.ttsEngine;
    delete c.voiceUuid;          // srv-43 — drop the inherited identity on unlink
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
   taken: which (row, link) pairs are stale. A key is `<row id>\0<link's bookId>`,
   so a row the user re-linked since the keys were computed no longer matches and
   is left alone by `applyStaleLinkPrune`. Does not mutate `characters`. */
export async function staleReuseLinkKeys(
  bookId: string,
  characters: ReadonlyArray<LinkableCharacter>,
  options: LinkSeriesReuseOptions = {},
): Promise<Set<string>> {
  const stale = new Set<string>();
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

    stale.add(staleLinkKey(c.id, targetBookId));
  }
  return stale;
}

const staleLinkKey = (rowId: string, linkBookId: string): string => `${rowId}\u0000${linkBookId}`;

/* #4031 — the cheap half: revert every row whose current link `keys` names.
   Mutates in place; returns the count reverted. Async only for the manifest
   read of a reused row's slots (`readEntry` is lock-free, so this stays safe
   inside the cast lock). */
export async function applyStaleLinkPrune(
  characters: LinkableCharacter[],
  keys: ReadonlySet<string>,
): Promise<number> {
  let dropped = 0;
  for (const c of characters) {
    const linkBookId = c.matchedFrom?.bookId;
    if (!linkBookId || !keys.has(staleLinkKey(c.id, linkBookId))) continue;
    /* Only a reused row can lose its voice, so only it reads a manifest. The
       probe is a deep copy: the relabel must never reach the persisted row.
       `failClosed`: this prune is destructive, so a slot that cannot be proven
       "not a clone" (entry unreadable, `.pt` on disk) is kept. */
    let keepsClonedSlot = false;
    if (c.voiceState === 'reused') {
      const probe = { overrideTtsVoices: structuredClone(c.overrideTtsVoices) };
      await markLinkedCloneSlots([probe], undefined, { failClosed: true });
      keepsClonedSlot = characterHasClonedSlot(probe);
    }
    clearStaleLink(c, keepsClonedSlot);
    dropped++;
  }
  return dropped;
}

/* #6853 — the rows one link stands for: the linked row and the rows its own `matchedFrom`
   leads to, any number of books back. A step that either end is marked "not the same person"
   for, or whose book the row declined the voice of, is not followed. A missing row ends the
   walk and keeps its key, so two links to it still meet. */
function seriesPerson(
  bookId: string,
  characterId: string,
  byKey: ReadonlyMap<string, LinkableCharacter>,
): SeriesPerson {
  let key = seriesLinkKey(bookId, characterId);
  const rows = [key];
  const declined: string[] = [];
  for (let row = byKey.get(key); row; row = byKey.get(key)) {
    declined.push(...(row.notLinkedTo ?? []).map((e) => seriesLinkKey(e.bookId, e.characterId)));
    const link = row.matchedFrom;
    if (!link?.bookId || row.declinedVoiceFrom?.includes(link.bookId)) break;
    key = seriesLinkKey(link.bookId, link.characterId ?? row.id);
    const back = (byKey.get(key)?.notLinkedTo ?? []).map((e) => seriesLinkKey(e.bookId, e.characterId));
    if (rows.includes(key) || declined.includes(key) || back.some((k) => rows.includes(k))) break;
    rows.push(key);
  }
  return { rows, declined };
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

    /* Stamp the link. Keep the actual score on confidence so a low-confidence
       auto-link stays visible/overridable in the UI. */
    c.voiceId = best.voice.voiceId;
    /* srv-43 — inherit the source voice's immutable identity so both books
       share one uuid → one .pt (the intended reuse). */
    if (best.voice.voiceUuid) c.voiceUuid = best.voice.voiceUuid;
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
       uses; the persona (`voiceStyle`) rides along it (srv-18). */
    if (!c.overrideTtsVoices?.qwen?.name) {
      const resolved = await resolveReusedVoiceFields(
        {
          id: c.id,
          matchedFrom: c.matchedFrom,
          overrideTtsVoices: c.overrideTtsVoices,
          voiceStyle: c.voiceStyle,
        },
        castLoader,
      );
      if (resolved) {
        c.ttsEngine = c.ttsEngine ?? resolved.ttsEngine ?? null;
        c.voiceStyle = c.voiceStyle ?? resolved.voiceStyle;
        c.voiceUuid = c.voiceUuid ?? resolved.voiceUuid;
        const slots = { ...resolved.overrideTtsVoices, ...(c.overrideTtsVoices ?? {}) };
        /* #6821 -- the uuid can be the matched row's own, and the slot from further up its links. */
        c.overrideTtsVoices = await withEmotionsOnKey(slots, resolved, c, voiceFileThere);
      }
    }

    linked += 1;
  }

  if (options.people) {
    const byKey = new Map(
      all.map((r) => [seriesLinkKey(r.bookId, r.character.id), r.character as LinkableCharacter]),
    );
    for (const c of characters) {
      const link = c.matchedFrom;
      if (!link?.bookId || !link.characterId) continue;
      options.people.set(
        seriesLinkKey(link.bookId, link.characterId),
        seriesPerson(link.bookId, link.characterId, byKey),
      );
    }
  }
  return linked;
}
