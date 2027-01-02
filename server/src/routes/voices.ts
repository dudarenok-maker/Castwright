/* GET    /api/voices
   GET    /api/voices/base
   PUT    /api/voices/:voiceId/pin
   PUT    /api/voices/:voiceId/override

   The voice "library" is a derived view of every book's confirmed cast.json
   in the workspace — there's no separate voice store. Each character becomes
   a reusable Voice keyed by `c.voiceId ?? c.id`, which is the same id the TTS
   layer hashes against (see server/src/tts/synthesise-chapter.ts and
   voice-mapping.ts:pickVoiceForEngine). Cached sample MP3s live at
   /audio/voices/{voiceId}-{modelKey}-{paramHash}.mp3 — the trailing hash
   captures the synthesis inputs so attribute edits bust the cache.

   The aggregator stamps each voice with a `ttsVoice` assignment so the cast
   view can label "what this voice will sound like" without round-tripping.
   The assignment is engine-specific; the engine is taken from the optional
   `engine` query param (default 'coqui' to match the UI's default).

   Pin flags live in audiobook-workspace/voices.json (workspace-scope, not
   per-book) since they decide where a voice surfaces across every book.

   Override flags (`overrideTtsVoice`) live on the character entry inside
   each cast.json — they belong to the character's identity, same as
   `voiceId` and `gender`. When a user overrides a Voice family that spans
   multiple books, every character sharing that voiceId picks up the same
   override (writing through to each cast.json). */

import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { pathForClient } from '../lan-paths.js';
import {
  BOOKS_ROOT,
  castJsonPath,
  ensureWorkspace,
  qwenVoicePtPath,
  qwenVoiceSidecarPath,
  stateJsonPath,
  voicesMetaPath,
} from '../workspace/paths.js';
import { lastVoiceBody, type LastVoice } from '../workspace/last-voice.js';
import { readJson, writeJsonAtomic } from '../workspace/state-io.js';
import { isCloneEntry, isLibraryVoiceUuidOnRecheck, readEntry } from '../workspace/voice-library.js';
import { withCastLock } from '../workspace/cast-lock.js';
import { voiceIsGone } from '../workspace/preserve-cast-voices.js';
import { refuseUnreadRepairedBooks } from '../workspace/repaired-book-gate.js';
import { refuseGatedSeriesFanOut } from '../workspace/repaired-series-refusal.js';
import { BOOK_GONE, bookMoveState, peekBook, withBookOp } from '../workspace/book-op-lock.js';
import { requestFailureMessageFs, withKeyLock } from '../workspace/file-lock.js';
import { readStateJsonWithRecovery } from '../workspace/state-migrate.js';
import { markDuplicateBookIds, newWalkTrack, refuseIfMoveHidAnyBook } from '../workspace/move-relist.js';
import {
  ScanBlindError,
  assertBookDirStillThere,
  beginMoveGuard,
  listDirsStrict,
  refuseIfScanBlind,
} from '../workspace/scan-blind.js';
import {
  resolveVoiceAssignment,
  qwenStorageKey,
  type TtsVoiceAssignment,
} from '../tts/voice-mapping.js';
import { codeForSidecarName } from '../tts/language-registry.js';
import { NARRATOR_CHARACTER_IDS } from '../analyzer/narrator-identity.js';
import { gradientForTtsVoice } from '../tts/voice-palette.js';
import { buildHintFromCast, type CastCharacter } from '../tts/synthesise-chapter.js';
import {
  createWorkspaceCastLoader,
  hydrateCastReusedVoices,
} from '../tts/hydrate-reused-voice-workspace.js';
import { castVoicesAfterWrite, normaliseCastCharacter } from '../tts/cast-as-rendered.js';
import type { TtsEngine } from '../tts/index.js';
import {
  listBaseVoices,
  invalidateBaseVoiceCache,
  type BaseVoiceEntry,
} from '../tts/base-voices.js';
import { getResolvedSidecarUrl } from '../workspace/user-settings.js';
import { findAuthorSeriesForBookId } from '../workspace/series-cast-scan.js';
import type { BookStateJson } from '../workspace/scan.js';
import { borrowsVoiceLink, voiceLinkId, hasSlot, withOwnVoice, withoutSpentOwnMark, type BorrowableRow } from '../workspace/borrowed-voice-link.js';
import { isSeparatedVoice } from '../workspace/separated-voices.js';
import { carryLent, type LinkedVoice } from '../workspace/linked-voice.js';
import {
  apartFromOrigin,
  lendersOfOldVoice,
  notWrittenWith,
  otherLanguageThan,
  type SaveReach,
  strangersTo,
  type ApartTest,
  type WriteOrigin,
} from '../workspace/series-voice-group.js';
import { hadCast } from '../workspace/had-cast.js';
import { onRecheck } from '../workspace/rename-optional.js';
import { RetryableForkError } from '../workspace/voice-uuid-fork.js';
import { collectRenderedQwenVoiceNames } from '../audio/segments-io.js';
import { readCopiedFrom } from '../workspace/variant-base-rev.js';
import { listVoiceSampleFiles, sampleScopeForCharacter } from '../tts/voice-sample-cache.js';
import {
  CLONE_ENGINE_LIST,
  characterHasClonedSlot,
  hasClonedProvenance,
} from '../tts/clone-engines.js';

/* The model keys the bespoke Qwen engine synthesises under — BOTH quality tiers
   (fs-56). Cached auditions are named `<scope>-<modelKey>-<hash>.mp3`, and an
   audition follows the book's session tier (#1839), so the `sampled` scan must
   match either. Mirror of the frontend's modelKeyForEngineChoice Qwen arm
   (src/lib/tts-models.ts). */
const QWEN_SAMPLE_MODEL_KEYS = ['qwen3-tts-0.6b', 'qwen3-tts-1.7b'] as const;

export const voicesRouter = Router();

type RowRef = { bookDir: string; characterId: string };
type Followed = { moved: unknown[]; kept: unknown[]; failed: unknown[] };

/** Plan 317, what an Auto does beyond clearing rows. Handed in by `voices-auto.ts` on
    `res.locals`: the follow step imports qwen-voice.ts, which imports this file. */
export interface AutoSteps {
  /** Would an Auto over `rows` leave a designed voice with no character on it? Writes nothing. */
  lastVoice(rows: RowRef[]): Promise<LastVoice | undefined>;
  /** The rows above her in her link chain, as `rowKey`; none when she has no link. */
  lenders(row: RowRef): Promise<Set<string>>;
  rowKey(row: RowRef): string;
  /** A linked row takes the present voice of the character she is linked to, all lent. */
  relink(row: RowRef): Promise<boolean>;
  /** Before the write, with no book-op and no cast lock held: finds the followers. */
  before(rows: RowRef[]): Promise<{ bookIds: string[]; after(): Promise<Followed> }>;
}

export { normaliseCastCharacter };

/* Plan 317 -- the steps a pick of a ready-made voice needs from voices-auto.ts. */
export interface PickSteps {
  /** Before the write, over the rows it reaches: how each of them is marked (`markWritten`). */
  marker(
    rows: RowRef[],
    engine: TtsEngine,
  ): Promise<(before: CastCharacter, next: CastCharacter, bookDir: string) => CastCharacter>;
  /** Before the write, with no book-op and no cast lock held: finds the followers it will not
      reach itself. */
  /** `saved`: the write is the Save of a design, so every row of it gets the follow step. */
  before(rows: RowRef[], saved?: boolean): ReturnType<AutoSteps['before']>;
}

/* #4446 — `skipped[].bookDir` is an absolute book folder the client only counts;
   collapse the home dir for LAN clients. Response copy only. */
export function skippedForWire<T extends { bookDir: string }>(req: Request, skipped: T[]): T[] {
  return skipped.map((s) => ({ ...s, bookDir: pathForClient(req, s.bookDir) }));
}

interface DerivedVoice {
  id: string;
  /** Globally-unique key across the whole workspace-wide voices array: the
      explicit voiceId when the source character set one (deliberate
      cross-book reuse — the SAME value as `id` in that case), else a
      book-scoped key. `id` alone is NOT safe for this — two unrelated
      books' voiceId-less narrator/unknown-male/unknown-female characters
      share the same literal `id`. Use this for React list keys, cross-book
      multi-select, and the pin endpoint; use `id` for same-book joins. */
  familyKey: string;
  character: string;
  bookTitle: string;
  bookId: string;
  /** Series name parsed from the book directory (`books/<Author>/<Series>/<Book>`),
      or null for standalones. Used by the voice-family-grouped Voices view
      to nest cast members under their book series. */
  bookSeries: string | null;
  attributes: string[];
  /** The underlying character's alternate names + cross-book
      "not-linked-to" pairs, copied straight off cast.json. Synthesis
      ignores both; they ride along so the voices-view duplicate detector
      can suppress already-resolved pairs on the global `#/voices` tab,
      where no book cast is hydrated (plan 101 bug fix 2026-05-26). */
  aliases?: string[];
  notLinkedTo?: Array<{ bookId: string; characterId: string }>;
  gradient: [string, string];
  usedIn: number;
  source: 'current' | 'library';
  /** True when this voice belongs to a book in the currently-open book's
      (author, series) — including the open book itself. Always falsy when no
      book is open or the open book is a standalone (a standalone has no
      series continuity). Drives the cast view's "Series" tab, which scopes to
      `source === 'library' && inCurrentSeries` so it shows only this series'
      siblings rather than every other book in the workspace. */
  inCurrentSeries?: boolean;
  reusable?: boolean;
  pinned?: boolean;
  /** True when this voice has rendered chapter audio at least once.
      Populated only for bespoke Qwen voices (the engine query is 'qwen')
      by scanning rendered segments for the resolved voiceId; preset voices
      omit it. Drives the Voices view's "Designed" vs "Generated" split and
      the cast Status column. Cross-book: true if rendered in ANY book that
      carries this voiceId — for the dominant single-book character that
      equals "rendered in this book". */
  generated?: boolean;
  /** True when a 12s audition has been synthesised for this voice — the
      lifecycle tier between "Designed" and "Generated". Populated only for
      bespoke Qwen voices (the engine query is 'qwen') by checking the
      voice-sample cache for a `<scope>-qwen3-tts-{0.6b,1.7b}-*.mp3` file —
      an audition follows the book's session tier (#1839), so the scan must
      match either — where `scope = voiceId ?? char-<bookId>__<characterId>`
      (the same scope the player + design route cache under). Cross-book
      like `generated`; preset voices omit it. A `generated` voice outranks
      `sampled` at the presentation layer. */
  sampled?: boolean;
  ttsVoice: TtsVoiceAssignment;
  /** Per-engine user-set voice overrides. The `ttsVoice` field above
      resolves to the slot matching the query's `engine`; this map is
      surfaced separately so the UI can render all engine assignments
      across tabs and offer per-engine "Clear" buttons. */
  overrideTtsVoices?: Partial<
    Record<TtsEngine, { name: string; libraryUuid?: string; provenance?: 'designed' | 'cloned' | 'imported' }>
  > | null;
  /** @deprecated Surfaced for one release so old clients still parse
      the response. New clients read `overrideTtsVoices`. Populated from
      the active engine's slot when present. */
  overrideTtsVoice?: { engine: TtsEngine; name: string } | null;
  /** srv-43 — immutable per-voice identity (nanoid) minted at design time.
      Copied from the source Character. Absent on pre-srv-43 designs and
      catalog voices. */
  voiceUuid?: string;
  /** BCP-47 code of a designed Qwen voice's baked manifest language (e.g. 'ru').
      Derived from the sidecar manifest `{ language }` word via codeForSidecarName.
      Absent for presets and voices whose manifest is missing or has no language. */
  languageCode?: string;
  /** #6243 — the character whose row holds the card's Qwen voice. A card merges
      every row with the same voiceId, so `character` and `bookId` can come from
      a row that only borrowed the id. Absent when no row has a Qwen slot. */
  voiceOwner?: { bookId: string; characterId: string; character: string };
}

interface CastJson {
  characters?: CastCharacter[];
}

interface VoicesMetaJson {
  pinned: string[];
  updatedAt: string;
}

function isNarratorId(id: string, name?: string): boolean {
  const lid = id.toLowerCase();
  if (NARRATOR_CHARACTER_IDS.includes(lid)) return true;
  return (name ?? '').toLowerCase() === 'narrator';
}

/* Lenient on purpose: its only caller is aggregateVoices (GET /api/voices),
   which only DISPLAYS the Voices list, so a folder it cannot list is skipped
   and logged rather than failing the whole list. Anything that gates a delete,
   an overwrite or an ownership decision must use `listDirsStrict` from
   workspace/scan-blind.ts instead (owner decision on #5426: fail closed on
   writes, stay lenient and log for display-only callers). */
function listDirs(path: string): string[] {
  if (!existsSync(path)) return [];
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch (e) {
    console.warn(`[voices] the Voices list skipped a folder it could not list: ${path}`, e);
    return [];
  }
}

async function loadVoicesMeta(): Promise<VoicesMetaJson> {
  const data = await readJson<VoicesMetaJson>(voicesMetaPath());
  if (!data) return { pinned: [], updatedAt: new Date(0).toISOString() };
  return { pinned: Array.isArray(data.pinned) ? data.pinned : [], updatedAt: data.updatedAt };
}

/* Does any book's cast.json carry a character whose voiceId is `bare`? Such a
   voice's familyKey IS the bare id, so a pin on it must survive an unpin of a
   voiceId-less voice. Deliberately NOT aggregateVoices: that scan skips
   unconfirmed books and unreadable casts, and a voice in either still owns its
   pin (it returns when the book is confirmed/readable again). Fails closed on
   anything it could not see: a folder that cannot be listed (any error, ENOENT
   included, below the library root), a cast.json that cannot be read, or a
   listed book folder that is gone by the time it is read all count as owning
   the id. Only a cast file missing inside a book folder that still exists is
   a genuine "no cast". Each directory level is listed once, so a book moved
   mid-scan into a folder the walk has already passed (or never listed) would
   not be seen: the scan therefore also fails closed when a book move
   (moveBookFolder, the only in-app mover) is in flight as it starts, or when
   one began while it walked (bookMoveState's epoch changed, #5425). Residual
   gap: a folder moved outside the server (Explorer, a sync client) during the
   scan raises no epoch and is still not detected.
   `ScanBlindError` and `listDirsStrict` live in ../workspace/scan-blind.ts
   (#5426). The error's message is deliberately fixed and path-free (it can
   reach HTTP bodies and SSE events on other callers); the folder it could not
   see is on `.detail`, which the log line below prints. */
async function anyCastOwnsBareVoiceId(bare: string): Promise<boolean> {
  try {
    const before = bookMoveState();
    if (before.inFlight > 0) throw new ScanBlindError('a book move is in flight');
    for (const authorName of listDirsStrict(BOOKS_ROOT)) {
      for (const seriesName of listDirsStrict(join(BOOKS_ROOT, authorName))) {
        for (const titleName of listDirsStrict(join(BOOKS_ROOT, authorName, seriesName))) {
          const bookDir = join(BOOKS_ROOT, authorName, seriesName, titleName);
          const cast = await readJson<CastJson>(castJsonPath(bookDir));
          if (cast === null && !existsSync(bookDir)) {
            throw new ScanBlindError(`${bookDir} vanished mid-scan`);
          }
          const chars = Array.isArray(cast?.characters) ? cast.characters : [];
          if (chars.some((c) => normaliseCastCharacter(c).voiceId === bare)) return true;
        }
      }
    }
    if (bookMoveState().epoch !== before.epoch) throw new ScanBlindError('a book was moved during the scan');
    return false;
  } catch (e) {
    console.error('[voices] unpin keeping bare id: ownership scan could not see every cast', e);
    return true;
  }
}

function parseEngine(value: unknown): TtsEngine {
  if (
    value === 'gemini' ||
    value === 'coqui' ||
    value === 'piper' ||
    value === 'kokoro' ||
    value === 'qwen'
  )
    return value;
  return 'coqui';
}

function normaliseSeries(name: string): string | null {
  /* `Standalones` is the synthetic series slot used for one-off books — it's
     not a real series the user would want to see as a nested header. Treat
     it as null so the UI can flatten standalones rather than grouping them. */
  if (!name) return null;
  if (name === 'Standalones') return null;
  return name;
}

/* How many books the voice list reads at once. */
const BOOKS_AT_ONCE = 8;

async function aggregateVoices(
  currentBookId: string | undefined,
  engine: TtsEngine,
): Promise<DerivedVoice[]> {
  ensureWorkspace();
  const meta = await loadVoicesMeta();
  const pinned = new Set(meta.pinned);

  /* voiceId → derived voice (first occurrence wins on identity fields;
     usedIn aggregates across every book that contains the same voiceId). */
  const acc = new Map<string, DerivedVoice & { books: Set<string>; ownerRank: number }>();

  /* bookId → its (author, series, isStandalone), recorded for every book that
     contributes voices. Used after the scan to resolve which voices belong to
     the open book's series (the `inCurrentSeries` flag). */
  const bookMeta = new Map<string, { author: string; series: string; isStandalone: boolean }>();

  /* One memoised cast loader for reused-voice hydration, shared across every
     book scanned below so each source book's cast.json is read at most once
     (many reused characters across the series resolve to the same source). */
  const reuseLoader = createWorkspaceCastLoader();

  /* The voice-sample cache is workspace-global (not per-book), so read it
     once. Empty for preset engines — the `sampled` lifecycle tier is
     Qwen-only, matching the `generated` invariant. A character has been
     "Sampled" when a `<scope>-qwen3-tts-{0.6b,1.7b}-*.mp3` audition exists,
     where `scope = voiceId ?? char-<bookId>__<characterId>`. */
  const sampleFiles = engine === 'qwen' ? listVoiceSampleFiles() : [];
  const hasCachedQwenSample = (sampleScope: string): boolean =>
    QWEN_SAMPLE_MODEL_KEYS.some((key) =>
      sampleFiles.some((f) => f.startsWith(`${sampleScope}-${key}-`)),
    );

  const books = listDirs(BOOKS_ROOT).flatMap((authorName) =>
    listDirs(join(BOOKS_ROOT, authorName)).flatMap((seriesName) =>
      listDirs(join(BOOKS_ROOT, authorName, seriesName)).map((titleName) => ({
        bookDir: join(BOOKS_ROOT, authorName, seriesName, titleName),
        seriesName,
      })),
    ),
  );

  const loadBook = async ({ bookDir, seriesName }: (typeof books)[number]) => {
    /* One unreadable state.json or cast.json (empty, torn) must not fail the whole
       library: skip that book and log it. */
    let state: BookStateJson | null;
    try {
      state = await readStateJsonWithRecovery(stateJsonPath(bookDir));
    } catch (e) {
      console.error(`[voices] skipping ${bookDir}: state.json unreadable`, e);
      return null;
    }
    if (!state || !state.castConfirmed) return null;
    let cast: CastJson | null;
    try {
      cast = await readJson<CastJson>(castJsonPath(bookDir));
    } catch (e) {
      console.error(`[voices] skipping book ${state.bookId}: cast.json unreadable`, e);
      return null;
    }
    if (!cast?.characters?.length) return null;

    /* Hydrate reused characters' bespoke voice from their source book so the
       ttsVoice assignment below reflects the DESIGNED voice, not the empty
       "no voice designed yet" stub. A reused Qwen character carries only
       voiceId + matchedFrom on disk; this folds the source book's
       ttsEngine + overrideTtsVoices onto it (no-op for non-reused or
       already-designed characters). Mirrors the same hydration the
       generation path applies, so the cast view and what actually renders
       agree. */
    const onDisk = cast.characters;
    cast.characters = await hydrateCastReusedVoices(cast.characters, reuseLoader);
    return { bookDir, seriesName, state, cast: { characters: cast.characters }, onDisk };
  };

  /* #6665 -- a few books at a time: a linked row with no file of its own waits for a second look,
     and those waits must not add up over a library. Merged below in directory order. */
  const loaded: Awaited<ReturnType<typeof loadBook>>[] = [];
  for (let at = 0; at < books.length; at += BOOKS_AT_ONCE)
    loaded.push(...(await Promise.all(books.slice(at, at + BOOKS_AT_ONCE).map(loadBook))));

  for (const book of loaded) {
    if (!book) continue;
    const { bookDir, seriesName, state, cast, onDisk } = book;
    bookMeta.set(state.bookId, {
      author: state.author,
      series: state.series,
      isStandalone: state.isStandalone === true,
    });

    /* For the Qwen engine, collect which designed voiceIds actually
       rendered audio in this book (scanning the per-chapter segments).
       Empty for preset engines — the scan only runs for 'qwen', so the
       extra disk reads never touch the Coqui/Kokoro/Gemini path. */
    const renderedQwenNames =
      engine === 'qwen'
        ? await collectRenderedQwenVoiceNames(bookDir, state.chapters)
        : new Set<string>();
    /* #6396 -- a voice on a copied key sounds as the ones it was copied from, so
       audio under one of those counts too. */
    const hasRendered = async (key: string): Promise<boolean> =>
      renderedQwenNames.has(key) ||
      (renderedQwenNames.size > 0 &&
        (await readCopiedFrom(key)).some((from) => renderedQwenNames.has(from)));

    for (const [i, rawC] of cast.characters.entries()) {
      /* Apply read-time migration so the rest of this loop never
         sees the legacy singular field. */
      const c = normaliseCastCharacter(rawC);
      const id = c.voiceId ?? c.id;
      if (!id) continue;
      /* Cross-book MERGE key — deliberately separate from the public `id`
         above. An explicit `voiceId` is the only real signal that two
         characters in different books are meant to be the same voice
         (series continuity, deliberate reuse). Without one, bare `c.id`
         is NOT a safe cross-book identity: the analyzer assigns the same
         literal id ('narrator', 'unknown-male', 'unknown-female') to
         EVERY book's narrator and auto-folded background-bucket
         character, so two unrelated standalone books can coincidentally
         share it. Scoping the fold key by bookId in that case stops one
         book's generated/sampled/languageCode/voiceUuid from bleeding
         into an unrelated book's same-slug character. `id` itself stays
         the bare `voiceId ?? c.id` so the frontend's same-book id-
         fallback join (voice-character-link.ts) is unaffected. */
      const dedupKey = c.voiceId ?? `${state.bookId}::${id}`;
      /* The sample-cache scope keys on `char-<bookId>__<id>` (not bare
         `<id>`) for a voiceId-less character — matching the frontend's
         sampleScopeFor and cast-design.ts's design-time write — so it
         can diverge from `id` above. bug #1411: this MUST match, or a
         voiceId-less character sampled in one book falsely reads as
         Sampled in every other book whose analyzer-assigned id
         coincidentally matches (narrator, unknown-male, ...) — the
         sample cache dir is workspace-global, so an unscoped prefix
         check can't tell them apart. sampleScopeForCharacter is the
         single shared source of this formula (voice-sample-cache.ts) —
         don't recompute it inline here, that's exactly the drift this
         extraction closed. */
      const sampleScope = sampleScopeForCharacter(c, state.bookId);
      /* srv-43 Wave 2 — the on-disk storage key for this character's bespoke
         Qwen voice (qwen-<uuid> when a uuid exists, else qwen-<voiceId>).
         Used to key generated-flag lookups against renderedQwenNames (which
         contains the STORAGE keys of voices rendered lines were stamped
         with, snapshot voice only as the legacy fallback), independently of the
         human display name emitted on ttsVoice.name below. */
      const qwenStoreKey =
        engine === 'qwen' ? qwenStorageKey({ voiceUuid: c.voiceUuid, voiceId: c.voiceId }, id) : null;
      const overrideMap = c.overrideTtsVoices ?? null;
      const overrideForEngine = overrideMap?.[engine] ?? null;
      const legacyShape = overrideForEngine ? { engine, name: overrideForEngine.name } : null;
      const qwenSlot = overrideMap?.qwen;
      const voiceOwner =
        qwenSlot?.name || qwenSlot?.libraryUuid
          ? { bookId: state.bookId, characterId: c.id, character: c.name ?? c.id }
          : undefined;
      /* A row that only borrowed the card's voiceId (an old Assign) owns it last, and a row
         linked to another book shares that book's voice: it owns it only without the row it
         links to, and before a row whose slot the hydration above filled in. */
      const ownerRank = !voiceOwner
        ? -1
        : borrowsVoiceLink(rawC, cast.characters)
          ? 0
          : !(rawC as BorrowableRow).matchedFrom?.bookId
            ? 3
            : hasSlot(onDisk[i])
              ? 2
              : 1;
      const existing = acc.get(dedupKey);
      if (existing) {
        existing.books.add(state.bookId);
        existing.usedIn = existing.books.size;
        /* Promote to generated if this book rendered the voice, even
           when the identity fields froze on an earlier (unrendered) book.
           srv-43 Wave 2: compare against the STORAGE key (qwen-<uuid> or
           qwen-<voiceId>), not ttsVoice.name which is now the human display
           name (qwen-<voiceId>) regardless of whether a uuid is present. */
        const existingStoreKey =
          engine === 'qwen'
            ? qwenStorageKey(
                { voiceUuid: existing.voiceUuid, voiceId: existing.id },
                existing.id,
              )
            : null;
        if (
          !existing.generated &&
          existingStoreKey &&
          (await hasRendered(existingStoreKey))
        ) {
          existing.generated = true;
        }
        /* Likewise promote to sampled if any book carrying this voiceId
           has a cached audition (sample cache is global, so the scope
           matches regardless of which book first seeded the entry). */
        if (!existing.sampled && hasCachedQwenSample(sampleScope)) {
          existing.sampled = true;
        }
        /* Promote to 'current' if any book containing this voice is the
           currently-open one. */
        if (currentBookId && state.bookId === currentBookId) {
          existing.source = 'current';
          existing.bookTitle = state.title;
          existing.bookId = state.bookId;
          existing.bookSeries = normaliseSeries(seriesName);
        }
        /* Merge override maps across books with the same voiceId: Qwen, cloned and My
           voices slots, first-seen wins per engine. A plain preset pick belongs to its
           own row (#6259), so the card keeps only the first row's, which its
           `ttsVoice` was computed from. */
        if (overrideMap) {
          const merged: Partial<
            Record<
              TtsEngine,
              { name: string; libraryUuid?: string; provenance?: 'designed' | 'cloned' | 'imported' }
            >
          > = {
            ...(existing.overrideTtsVoices ?? {}),
          };
          for (const [eng, val] of Object.entries(overrideMap)) {
            const e = eng as TtsEngine;
            const shared = e === 'qwen' || val?.libraryUuid || val?.provenance === 'cloned';
            if (shared && val?.name && !merged[e]?.name) {
              merged[e] = {
                name: val.name,
                libraryUuid: val.libraryUuid,
                provenance: val.provenance,
              };
            }
          }
          existing.overrideTtsVoices = merged;
          existing.overrideTtsVoice = merged[engine]
            ? { engine, name: merged[engine]!.name }
            : null;
        }
        if (ownerRank > existing.ownerRank) {
          existing.voiceOwner = voiceOwner;
          existing.ownerRank = ownerRank;
        }
        continue;
      }
      /* Read the sidecar manifest for a designed Qwen voice to derive its
         baked language code. One read per new voice family entry (first-
         occurrence wins, same as identity fields). The storage key is
         computed independently of the engine query parameter so languageCode
         is always present on a designed Qwen voice regardless of which engine
         tab is active. */
      const qwenDesignedName = c.overrideTtsVoices?.qwen?.name;
      let languageCode: string | undefined;
      if (qwenDesignedName) {
        const manifestKey = qwenStorageKey({ voiceUuid: c.voiceUuid, voiceId: c.voiceId }, id);
        const manifest = await readJson<{ language?: string }>(
          qwenVoiceSidecarPath(manifestKey),
        ).catch(() => null);
        if (manifest?.language) {
          languageCode = codeForSidecarName(manifest.language);
        }
      }
      const isCurrent = !!currentBookId && state.bookId === currentBookId;
      const ttsVoiceRaw = resolveVoiceAssignment(
        engine,
        {
          id,
          character: c.name,
          attributes: c.attributes ?? [],
          overrideTtsVoices: overrideMap,
        },
        buildHintFromCast(c),
      );
      /* srv-43 Wave 2: for a DESIGNED Qwen voice (ttsVoice.name is non-empty,
         meaning a qwen override exists), replace the opaque storage key
         (qwen-<uuid>) with the human display name (qwen-<voiceId>).
         This restores the cast-view label and makes the cross-book dedup
         bucket on the stable per-voice-id name rather than the uuid.
         Undesigned qwen voices (ttsVoice.name === '') and all other engines
         are left untouched. */
      const ttsVoice: TtsVoiceAssignment =
        engine === 'qwen' && ttsVoiceRaw.name
          ? { ...ttsVoiceRaw, name: `qwen-${id}` }
          : ttsVoiceRaw;
      acc.set(dedupKey, {
        id,
        familyKey: dedupKey,
        character: c.name ?? id,
        bookTitle: state.title,
        bookId: state.bookId,
        bookSeries: normaliseSeries(seriesName),
        attributes: c.attributes ?? [],
        /* First-seen character's alias / not-linked-to sets win — same
           "identity fields freeze on first occurrence" rule the rest of
           this object follows. Duplicate-candidate voices have distinct
           voiceIds (one per book), so each candidate row carries its own
           character's sets; a voiceId that legitimately spans books is
           already linked and never forms a candidate pair. */
        aliases: c.aliases?.length ? c.aliases : undefined,
        notLinkedTo: c.notLinkedTo?.length ? c.notLinkedTo : undefined,
        gradient: gradientForTtsVoice(ttsVoice.name, id),
        usedIn: 1,
        source: isCurrent ? 'current' : 'library',
        reusable: isNarratorId(id, c.name) || undefined,
        /* Keyed on `dedupKey` (== `familyKey`), NOT the bare `id` — a
           pin toggled from the client sends `familyKey` as the
           `:voiceId` route param (src/views/voices.tsx togglePin), so
           reading it back must use the same book-scoped key or pin
           state bleeds across unrelated books' same-slug characters.
           `pinned.has(id)` is a MIGRATION fallback: a pin set before
           this change persisted the bare id (the only scheme that
           existed then) in voices.json, and nothing rewrites that file
           on upgrade — without this fallback a pre-existing pin on a
           voiceId-less character would silently vanish. Harmless
           false-positive risk only for the exact pre-existing
           cross-book ambiguity this whole fix addresses, which is no
           worse than the pin behavior before this change. */
        pinned: (pinned.has(dedupKey) || pinned.has(id)) || undefined,
        /* srv-43 Wave 2: key on the STORAGE key (qwenStoreKey) so a uuid-
           bearing voice (storage key = qwen-<uuid>) still matches the
           voice its rendered lines carry even though ttsVoice.name is now
           qwen-<voiceId>. */
        generated: (qwenStoreKey ? await hasRendered(qwenStoreKey) : false) || undefined,
        sampled: hasCachedQwenSample(sampleScope) || undefined,
        ttsVoice,
        overrideTtsVoices: overrideMap,
        overrideTtsVoice: legacyShape,
        voiceUuid: c.voiceUuid,
        languageCode,
        voiceOwner,
        ownerRank,
        books: new Set([state.bookId]),
      });
    }
  }

  /* Resolve the open book's series (null when no book is open, the book has
     no derived voices, or it's a standalone), then flag every voice that
     shares that (author, series). The cast view's Series tab reads this so a
     standalone never surfaces an unrelated series' cast. */
  const cur = currentBookId ? bookMeta.get(currentBookId) : undefined;
  const currentSeries =
    cur && !cur.isStandalone ? { author: cur.author, series: cur.series } : null;
  if (currentSeries) {
    for (const voice of acc.values()) {
      const inSeries = Array.from(voice.books).some((bid) => {
        const m = bookMeta.get(bid);
        return (
          !!m &&
          !m.isStandalone &&
          m.author === currentSeries.author &&
          m.series === currentSeries.series
        );
      });
      if (inSeries) voice.inCurrentSeries = true;
    }
  }

  /* Strip the internal `books` Set and `ownerRank`, and sort: pinned first, then by usedIn
     desc, then by character name. */
  return Array.from(acc.values())
    .map(({ books: _b, ownerRank: _r, ...v }) => v)
    .sort((a, b) => {
      const ap = a.pinned ? 1 : 0;
      const bp = b.pinned ? 1 : 0;
      if (ap !== bp) return bp - ap;
      if (a.usedIn !== b.usedIn) return b.usedIn - a.usedIn;
      return a.character.localeCompare(b.character);
    });
}

voicesRouter.get('/', async (req: Request, res: Response) => {
  try {
    const currentBookId =
      typeof req.query.currentBookId === 'string' ? req.query.currentBookId : undefined;
    const engine = parseEngine(req.query.engine);
    const voices = await aggregateVoices(currentBookId, engine);
    res.json({ voices });
  } catch (e) {
    console.error('[voices] aggregate failed', e);
    res.status(500).json({
      error: requestFailureMessageFs(e, (e as Error).message || 'Voice library scan failed.'),
    });
  }
});

/* GET /api/voices/base — base-voice catalog across every engine. Used by
   the Voices view's "Base voices" tab and the Profile Drawer's override
   picker. Coqui entries come from the live sidecar manifest (with a
   fallback to the static catalog when the sidecar is down); Gemini lists
   all 30 published prebuilt voices. Piper/Kokoro are empty until their
   tables land in voice-mapping.ts. */
voicesRouter.get('/base', async (_req: Request, res: Response) => {
  try {
    const sidecarUrl = getResolvedSidecarUrl();
    const voices: BaseVoiceEntry[] = await listBaseVoices({ sidecarUrl });
    res.json({ voices });
  } catch (e) {
    console.error('[voices] base catalog failed', e);
    res.status(500).json({
      error: requestFailureMessageFs(e, (e as Error).message || 'Base-voice catalog failed.'),
    });
  }
});

voicesRouter.put('/:voiceId/pin', async (req: Request, res: Response) => {
  try {
    const { voiceId } = req.params;
    const body = (req.body ?? {}) as { pinned?: unknown };
    if (typeof body.pinned !== 'boolean') {
      return res.status(400).json({ error: 'Body must include `pinned: boolean`.' });
    }
    ensureWorkspace();
    const sep = voiceId.lastIndexOf('::');
    const bare = !body.pinned && sep >= 0 ? voiceId.slice(sep + 2) : null;
    /* Serialised: the voices.json load -> write is a read-modify-write, so a
       concurrent pin on another voice must not interleave between them and be
       overwritten by this request's stale set. The lock is claimed before any
       await, so requests apply in arrival order: an unpin whose ownership scan
       is slow must not be overtaken by a later re-pin of the same row (#5269).
       The scan (reads only, no other lock) runs inside it, and only when the
       bare id is actually in the set. */
    await withKeyLock(voicesMetaPath(), async () => {
      const meta = await loadVoicesMeta();
      const set = new Set(meta.pinned);
      if (body.pinned) set.add(voiceId);
      else {
        set.delete(voiceId);
        /* GET also reads a pin set before the familyKey migration as the bare
           id (`pinned.has(id)`). A voiceId-less familyKey is `<bookId>::<id>`,
           so an unpin must drop that legacy entry too or the voice re-pins
           itself on the next read (#5269). A bare id is also a live familyKey
           (a `voiceId`-bearing voice keys on its voiceId, e.g. one minted as
           'narrator'), so it is only legacy when no voice owns it as such. */
        if (bare !== null && set.has(bare) && !(await anyCastOwnsBareVoiceId(bare))) {
          set.delete(bare);
        }
      }
      const next: VoicesMetaJson = {
        pinned: Array.from(set).sort(),
        updatedAt: new Date().toISOString(),
      };
      await writeJsonAtomic(voicesMetaPath(), next);
    });
    res.status(204).end();
  } catch (e) {
    console.error('[voices] pin failed', e);
    res.status(500).json({
      error: requestFailureMessageFs(e, (e as Error).message || 'Pin update failed.'),
    });
  }
});

/* #6243 — the one book a write is limited to: its folder, or one ROW of it, for a write that
   names a character id (scope `book`). */
type OnlyBook = string | { rowOf: string };
const onlyBookPath = (only: OnlyBook | undefined): string | undefined =>
  typeof only === 'object' ? only.rowOf : only;

/* Does a write to `voiceId` address this row? By voice id it passes over every row that only
   borrowed its link (borrowed-voice-link.ts), in every book: the borrowed id is another
   character's, and the row's own id ("narrator") can be another character's in another book. */
const addressedBy =
  (voiceId: string, only: OnlyBook | undefined) =>
  (c: CastCharacter, rows: CastCharacter[]): boolean =>
    typeof only === 'object'
      ? c.id === voiceId
      : (c.voiceId ?? c.id) === voiceId && !borrowsVoiceLink(c, rows);

/* #6609 -- the rows on the voice id that the save of a Qwen voice leaves alone
   (series-voice-group.ts). None for another engine or a clear, and when nobody said which row the
   write starts at. */
const leftAloneBySave = async (engine: TtsEngine | undefined, origin: WriteOrigin | undefined): Promise<SaveReach> =>
  engine === 'qwen' && origin && !origin.guessed
    ? notWrittenWith(origin)
    : { leftOut: () => false, keepsEngine: () => false };

/* The rows of the scope that the Save of the designed voice `name` does not write, beyond the
   ones any write passes over (`applyOverrideToCastFiles` asks the same). */
async function passedOverBySave(name: string, origin: WriteOrigin | undefined): Promise<ApartTest> {
  const { leftOut } = await leftAloneBySave('qwen', origin);
  const uuid = /^qwen-(.+)$/.exec(name)?.[1];
  const otherLanguage: ApartTest =
    uuid && origin && !(await isLibraryVoiceUuidOnRecheck(uuid))
      ? await otherLanguageThan(origin.bookDir)
      : () => false;
  return (c, dir) => leftOut(c, dir) || otherLanguage(c, dir);
}

/** The rows the save after a design writes: those of `voiceId` in the scope, as
    `applyOverrideToCastFiles` picks them. */
export async function rowsWrittenBySave(
  voiceId: string,
  name: string,
  filter: { author: string; series: string } | undefined,
  origin: WriteOrigin,
): Promise<RowRef[]> {
  const apart = await apartFromOrigin(origin);
  const passedOver = await passedOverBySave(name, origin);
  const lenders = await lendersOfOldVoice(origin);
  const rows: RowRef[] = [];
  await forEachMatchingCastCharacter(
    voiceId,
    filter,
    (c, dir) => {
      if (!apart(c, dir) && !passedOver(c, dir)) rows.push({ bookDir: dir, characterId: c.id });
      return c;
    },
    origin.bookDir,
    undefined,
    lenders,
  );
  return rows;
}

/* Read-only scan: does any confirmed-cast character matching `voiceId`
   (optionally scoped to a series, optionally excluding one engine) carry a
   consented cloned voice? Exported — reused by:
     - this file's own PUT /:voiceId/override (both the CLEAR and SET
       upfront checks, and applyOverrideToCastFiles's own fresh write-time
       check, all below);
     - single-design.ts's upfront gate;
     - qwen-voice.ts's persistEmotionVariant (write-time) and its two
       callers' upfront checks.
   Walks the SAME (workspace- or series-scoped) match set
   forEachMatchingCastCharacter does, but read-only — deliberately NOT
   implemented by reusing forEachMatchingCastCharacter itself (which always
   persists, even for a no-op mutate) — a validation pass must not touch disk.

   Throws `ScanBlindError` (#5426) when a library folder in the walk cannot be
   listed, so a caller gating a write refuses rather than proceeds over a
   clone it could not see.

   `otherThanEngine` serves ONLY voices.ts's own SET-branch asymmetry (a SET
   pins `ttsEngine` to the incoming engine, so a clone on a DIFFERENT
   clone-capable engine would go inert — see the SET branch below); every
   other caller passes it as `undefined`, meaning "any clone-capable engine
   counts".

   `onlyBook` scopes the scan to one book (or one row of it) when `seriesFilter` is
   absent — mirrors forEachMatchingCastCharacter's own special case
   (voices.ts:809) so a caller with no series context (a standalone book)
   gets a book-scoped check instead of an accidental workspace-wide one on a
   bare shared id (fs-61). Ignored whenever `seriesFilter` is present, same
   as forEachMatchingCastCharacter. */
export async function hasClonedSlotAmongMatches(
  voiceId: string,
  seriesFilter?: { author: string; series: string },
  otherThanEngine?: TtsEngine,
  onlyBook?: OnlyBook,
  /* #4067 -- when set, only rows that carry this voiceUuid count: a SET of a
     "Don't reuse"-separated designed voice writes only those rows, so a clone on a row
     that stayed on the earlier voice is not one the write could retarget. */
  onlyOnVoiceUuid?: string,
  /* #4948 -- the row the gated write starts at: a clone on a row kept apart from it
     (series-voice-group.ts) is not one the write reaches. */
  origin?: WriteOrigin,
  /* Plan 317 -- the rows a write by voice id passes over (`strangersTo`). */
  passOver: ApartTest = () => false,
): Promise<boolean> {
  const apart = await apartFromOrigin(origin, !seriesFilter && !!onlyBook);
  const cloned = (c: CastCharacter, bookDir: string): boolean =>
    apart(c, bookDir) || passOver(c, bookDir) || (onlyOnVoiceUuid && c.voiceUuid !== onlyOnVoiceUuid)
      ? false
      : otherThanEngine
        ? CLONE_ENGINE_LIST.some((e) => e !== otherThanEngine && hasClonedProvenance(c, e))
        : characterHasClonedSlot(c);
  /* #6609 -- read only once there is a clone to ask about. */
  let leftAlone: ApartTest | undefined;
  const reached = async (c: CastCharacter, bookDir: string): Promise<boolean> =>
    !(leftAlone ??= (await leftAloneBySave(otherThanEngine, origin)).leftOut)(c, bookDir);
  const addressed = addressedBy(voiceId, onlyBook);
  const onlyBookDir = onlyBookPath(onlyBook);

  /* Mirrors forEachMatchingCastCharacter's own onlyBookDir special case
     (voices.ts:809) exactly: a caller with no series context must not fall
     through to a workspace-wide scan on a bare character id (fs-61) — that
     would make THIS predicate refuse across unrelated standalone books even
     though the write it gates stays correctly single-book-scoped. */
  if (!seriesFilter && onlyBookDir) {
    const cast = await readJson<CastJson>(castJsonPath(onlyBookDir));
    if (!cast?.characters?.length) return false;
    for (const c of cast.characters) {
      if (!addressed(c, cast.characters)) continue;
      if (cloned(c, onlyBookDir) && (await reached(c, onlyBookDir))) return true;
    }
    return false;
  }

  const finishMoveGuard = beginMoveGuard();
  for (const authorName of listDirsStrict(BOOKS_ROOT)) {
    for (const seriesName of listDirsStrict(join(BOOKS_ROOT, authorName))) {
      for (const titleName of listDirsStrict(join(BOOKS_ROOT, authorName, seriesName))) {
        const bookDir = join(BOOKS_ROOT, authorName, seriesName, titleName);
        const state = await readStateJsonWithRecovery(stateJsonPath(bookDir));
        if (!state) assertBookDirStillThere(bookDir);
        if (!state || !state.castConfirmed) continue;
        if (seriesFilter) {
          if (state.isStandalone === true) continue;
          if (state.author !== seriesFilter.author || state.series !== seriesFilter.series) continue;
        }
        const cast = await readJson<CastJson>(castJsonPath(bookDir));
        if (!cast?.characters?.length) continue;
        for (const c of cast.characters) {
          if (!addressed(c, cast.characters)) continue;
          if (cloned(c, bookDir) && (await reached(c, bookDir))) return true;
        }
      }
    }
  }
  finishMoveGuard();
  return false;
}

/* #4067 -- the uuid of a designed-voice override (`qwen-<uuid>`) when any separated-voice
   record exists for it (separated-voices.ts: a "Don't reuse" separation, or the OwnStamp a
   mint or isolation before Confirm writes), else undefined. Only rows holding that uuid
   belong to such a voice; every other row matched by `voiceId` is on another one. */
async function separatedDesignedUuid(
  override: { engine: TtsEngine; name: string } | null,
): Promise<string | undefined> {
  const uuid = override?.engine === 'qwen' ? /^qwen-(.+)$/.exec(override.name)?.[1] : undefined;
  return uuid && (await isSeparatedVoice(uuid)) ? uuid : undefined;
}

/* Batched sibling of hasClonedSlotAmongMatches: ONE walk of the matched
   scope returns every voiceId with a consented cloned slot anywhere in it,
   instead of one walk PER voiceId. Exists specifically so a caller who
   needs a per-character answer for MANY characters at once (Character API
   serialization, below) does one scan and then O(1) Set lookups, rather
   than re-walking the whole workspace once per character — the latter is
   an O(characters × books) cost on a hot read path. `excludeBookDir` drops
   one specific book from consideration (used to answer "cloned on some
   OTHER linked book", excluding the caller's own). Throws `ScanBlindError`
   (#5426) when a library folder cannot be listed: the display caller
   (book-state's badge) catches it, the bulk-design gate lets it end the job. */
export async function findClonedVoiceIdsAmongMatches(
  seriesFilter?: { author: string; series: string },
  excludeBookDir?: string,
): Promise<Set<string>> {
  const cloned = new Set<string>();
  const finishMoveGuard = beginMoveGuard();
  for (const authorName of listDirsStrict(BOOKS_ROOT)) {
    for (const seriesName of listDirsStrict(join(BOOKS_ROOT, authorName))) {
      for (const titleName of listDirsStrict(join(BOOKS_ROOT, authorName, seriesName))) {
        const bookDir = join(BOOKS_ROOT, authorName, seriesName, titleName);
        if (excludeBookDir && bookDir === excludeBookDir) continue;
        const state = await readStateJsonWithRecovery(stateJsonPath(bookDir));
        if (!state) assertBookDirStillThere(bookDir);
        if (!state || !state.castConfirmed) continue;
        if (seriesFilter) {
          if (state.isStandalone === true) continue;
          if (state.author !== seriesFilter.author || state.series !== seriesFilter.series) continue;
        }
        const cast = await readJson<CastJson>(castJsonPath(bookDir));
        if (!cast?.characters?.length) continue;
        for (const c of cast.characters) {
          if (characterHasClonedSlot(c) && !borrowsVoiceLink(c, cast.characters)) cloned.add(c.voiceId ?? c.id);
        }
      }
    }
  }
  finishMoveGuard();
  return cloned;
}

/* PUT /api/voices/:voiceId/override — set or clear the manual base-voice
   override for every cast.json character whose voiceId matches. Body shape:
       { override: { engine, name } }   to set
       { override: null }               to clear
   Walks every confirmed-cast book in the workspace because the same voiceId
   can recur across a series — they're meant to be the same character, so
   one override applies to all.

   fs-38 Wave 3c Task 4 — the CLEAR branch (`override: null`) refuses with
   409 when any matching character carries a consented cloned voice on any
   engine: a rebaseline is a designed-voice operation, and silently
   reverting a real person's voice to a catalog voice is never correct.

   GATE 2 I-B1 — the SET branch refuses too, but only when the clone is on a
   DIFFERENT clone-capable engine than the one being written. `applyOverride
   ToCastFiles` does spread the existing slot (so it never drops
   libraryUuid/provenance), which is why a same-engine SET stays allowed —
   but it also pins `ttsEngine` to the incoming engine, which retargets a
   character off a clone carried on the other engine and mutes it silently. */
voicesRouter.put('/:voiceId/override', async (req: Request, res: Response) => {
  const { voiceId } = req.params;
  const body = (req.body ?? {}) as {
    override?: unknown;
    scope?: unknown;
    bookId?: unknown;
    characterId?: unknown;
    voiceBefore?: unknown;
    confirmLastVoice?: unknown;
  };
  const parsed = parseOverrideField(body.override);
  if (parsed === 'invalid') {
    return res.status(400).json({
      error: 'Body must include `override: { engine, name }` or `override: null`.',
    });
  }
  /* Scope (plan 108): default 'workspace' keeps the original behaviour
     (write to every confirmed cast.json that shares the voiceId). A
     'series' scope limits the write to the (author, series) of `bookId`
     so a bespoke Qwen voice propagates across that series only. The
     scope/bookId may arrive in the body OR as query params (the client
     uses the body). */
  const scopeRaw =
    typeof body.scope === 'string'
      ? body.scope
      : typeof req.query.scope === 'string'
        ? req.query.scope
        : undefined;
  const bookId =
    typeof body.bookId === 'string'
      ? body.bookId
      : typeof req.query.bookId === 'string'
        ? req.query.bookId
        : undefined;
  if (scopeRaw !== undefined && scopeRaw !== 'series' && scopeRaw !== 'workspace' && scopeRaw !== 'book') {
    return res.status(400).json({ error: "`scope` must be 'series', 'workspace' or 'book'." });
  }
  /* #6243 -- scope 'book': `voiceId` is a character id, and only that row of `bookId` is written. */
  const scope = scopeRaw ?? 'workspace';
  if (scope !== 'workspace' && !bookId) {
    return res.status(400).json({ error: `\`scope: '${scope}'\` requires \`bookId\`.` });
  }
  /* #3713 -- a series- or book-scoped write names its book in the body/query, and resolves every
     cast.json it writes from it, so the path gate cannot see it. The workspace scope names no book. */
  if (scope !== 'workspace' && (await refuseUnreadRepairedBooks([bookId], req, res))) return;
  try {
    ensureWorkspace();
    let seriesFilter: { author: string; series: string } | undefined;
    if (scope === 'series') {
      const resolved = await findAuthorSeriesForBookId(bookId!);
      if (!resolved) {
        return res
          .status(404)
          .json({ error: `Book "${bookId}" not found — can't resolve its series.` });
      }
      seriesFilter = resolved;
    }
    /* The checks, the write and the answer for one scope (the series, the whole
       workspace, or one book). */
    const steps = parsed === null ? (res.locals.autoSteps as AutoSteps | undefined) : undefined;
    const pick = parsed !== null && parsed.engine !== 'qwen' ? parsed.engine : undefined;
    /* Plan 317 -- a pick, and the Save of a design (or the way back to it), mark what they write
       and take followers along. */
    const picks = parsed !== null ? (res.locals.pickSteps as PickSteps | undefined) : undefined;
    /* Where the write starts, the rows it passes over, and for an Auto or a pick the rows it
       reaches. */
    const reach = async (
      filter: { author: string; series: string } | undefined,
      onlyBook: OnlyBook | undefined,
    ) => {
      /* #4948 -- the write starts at the open book's row, whatever the scope. */
      const originDir = onlyBookPath(onlyBook) ?? (bookId ? (await peekBook(bookId))?.bookDir : undefined);
      const origin = originDir ? await overrideOrigin(originDir, voiceId, scope === 'book' ? voiceId : body.characterId, body.voiceBefore) : undefined;
      /* Plan 317 -- a pick of a ready-made voice or an Auto, by voice id, leaves a character
         with a kept voice alone. A Qwen name is the Save of a design, not a pick. */
      const strangers =
        typeof onlyBook !== 'object' && (parsed === null || parsed.engine !== 'qwen')
          ? await strangersTo(origin, { design: false })
          : undefined;
      const isOrigin = (c: CastCharacter, dir: string): boolean =>
        !!origin && c.id === origin.characterId && resolve(dir) === resolve(origin.bookDir);
      /* The rows of the scope the write does not pass over. */
      const reached = async (checked: ApartTest): Promise<RowRef[]> => {
        const apart = await apartFromOrigin(origin, !filter && !!onlyBook);
        const lenders =
          parsed?.engine === 'qwen' && typeof onlyBook !== 'object' ? await lendersOfOldVoice(origin) : undefined;
        const rows: RowRef[] = [];
        await forEachMatchingCastCharacter(
          voiceId,
          filter,
          (c, dir) => {
            if (!apart(c, dir) && !checked(c, dir)) rows.push({ bookDir: dir, characterId: c.id });
            return c;
          },
          onlyBook,
          undefined,
          lenders,
        );
        return rows;
      };
      if (!steps) {
        /* Plan 317 -- a pick does not write a locked linked row unless it starts at her. */
        const checked: ApartTest = (c, dir) =>
          !!strangers?.(c, dir) ||
          (!!pick &&
            (c as BorrowableRow & CastCharacter).voiceState === 'locked' &&
            !!(c as BorrowableRow).matchedFrom?.bookId &&
            !isOrigin(c as CastCharacter, dir));
        const saved = parsed?.engine === 'qwen' ? await passedOverBySave(parsed.name, origin) : undefined;
        const rows = picks ? await reached((c, dir) => checked(c, dir) || !!saved?.(c, dir)) : [];
        return { origin, checked, passOver: checked, rows, start: undefined };
      }
      /* Plan 317 -- a linked row is written only when the Auto starts at her, and then she takes
         the linked voice again; the rows she takes it from are left alone. */
      const lenders = origin ? await steps.lenders(origin) : new Set<string>();
      /* A link to a character that is gone counts as none: the row is cleared. */
      const isStart = (c: CastCharacter, dir: string): boolean => lenders.size > 0 && isOrigin(c, dir);
      const checked: ApartTest = (c, dir) => {
        const link = c as CastCharacter & { matchedFrom?: { bookId?: string }; declinedVoiceFrom?: string[] };
        const { id } = link;
        const from = link.matchedFrom?.bookId;
        const linked = !!from && !link.declinedVoiceFrom?.includes(from);
        return (
          !!strangers?.(c, dir) ||
          (linked && !isOrigin(link, dir)) ||
          lenders.has(steps.rowKey({ bookDir: dir, characterId: id }))
        );
      };
      const rows = await reached(checked);
      const start = lenders.size
        ? rows.find((r) => r.characterId === origin!.characterId && resolve(r.bookDir) === resolve(origin!.bookDir))
        : undefined;
      const passOver: ApartTest = (c, dir) => checked(c, dir) || isStart(c as CastCharacter, dir);
      return { origin, checked, passOver, rows, start };
    };
    /* The checks, the write and the answer for one scope. */
    const apply = async (
      filter: { author: string; series: string } | undefined,
      onlyBook: OnlyBook | undefined,
    ): Promise<{ status: number; body?: unknown }> => {
      const { origin, checked, passOver, rows, start } = await reach(filter, onlyBook);
      if (
        parsed === null &&
        (await hasClonedSlotAmongMatches(voiceId, filter, undefined, onlyBook, undefined, origin, checked))
      ) {
        return {
          status: 409,
          body: {
            error:
              `Voice "${voiceId}" has a consented cloned voice on a linked character — clearing the ` +
              `override would silently revert it to a catalog voice. Reassign that character directly instead.`,
          },
        };
      }
      /* GATE 2 I-B1 — the SET branch's sibling refusal. The write pins
         `ttsEngine` to the incoming engine on every matching character, so a
         character cloned on a DIFFERENT clone-capable engine would keep its
         marker and stop rendering it. Fail loud instead. */
      if (
        parsed !== null &&
        (await hasClonedSlotAmongMatches(voiceId, filter, parsed.engine, onlyBook, await separatedDesignedUuid(parsed), origin, passOver))
      ) {
        return {
          status: 409,
          body: {
            error:
              `Voice "${voiceId}" has a consented cloned voice on a linked character, on a different ` +
              `engine — switching it to ${parsed.engine} would silently stop that voice rendering. ` +
              `Reassign that character directly instead.`,
          },
        };
      }
      /* Plan 317 part 5 -- an Auto that has become a last use since the question was skipped. */
      if (steps && body.confirmLastVoice !== true) {
        const question = await steps.lastVoice(rows);
        if (question) return { status: 409, body: lastVoiceBody(question) };
      }
      /* #6891 -- a drawer opened before a My voice was deleted still sends its name. */
      const uuid = parsed?.engine === 'qwen' ? /^qwen-(.+)$/.exec(parsed.name)?.[1] : undefined;
      const nameGone = !!uuid && (await voiceIsGone(uuid));
      const mark = picks ? await picks.marker(rows, parsed!.engine) : undefined;
      const written = await applyOverrideToCastFiles(voiceId, parsed, filter, onlyBook, undefined, origin, passOver, nameGone, mark);
      const { skipped, leftOrigin, voiceDeleted } = written;
      const updated = written.updated + (start && !skipped.length && (await steps!.relink(start)) ? 1 : 0);
      if (voiceDeleted) {
        return { status: 404, body: { error: 'That voice was deleted, so it was not saved.', code: 'voice_deleted' } };
      }
      /* #4948 -- an out-of-date drawer: its Save did not change the row it was made on, so say so. */
      if (leftOrigin) {
        return { status: 404, body: { error: `"${voiceId}" now has another voice in this book, so it was not changed.` } };
      }
      if (updated === 0 && skipped.length === 0) {
        if (typeof onlyBook === 'object') {
          return { status: 404, body: { error: `Character "${voiceId}" was not found in this book.` } };
        }
        const where = filter
          ? `in series "${filter.author} / ${filter.series}"`
          : 'in any confirmed cast';
        return { status: 404, body: { error: `No character with voiceId "${voiceId}" found ${where}.` } };
      }
      /* #4446 — response-only copy: the absolute book dir collapses for LAN clients. */
      const skippedForClient = skippedForWire(req, skipped);
      if (updated === 0 && skipped.length > 0) {
        return {
          status: 409,
          body: {
            error:
              `Voice "${voiceId}" has a consented cloned voice on a linked character — ` +
              `propagation refused. Reassign that character directly instead.`,
            skipped: skippedForClient,
          },
        };
      }
      if (skipped.length > 0) return { status: 200, body: { updated, skipped: skippedForClient } };
      return { status: 204 };
    };
    /* #6259 — which rows a write by voice id reached is decided above, row by row: a caller that
       names the open book gets its rows' voices as they now are. */
    const withCastVoices = async (out: { status: number; body?: unknown }) => {
      /* The write has landed: a book that cannot be read back only leaves the voices out. */
      const book = out.status < 300 && bookId ? await peekBook(bookId).catch(() => null) : null;
      const castVoices = book ? await castVoicesAfterWrite(book.bookDir) : undefined;
      return castVoices ? { status: 200, body: { ...(out.body as object | undefined), castVoices } } : out;
    };
    /* The followers of an Auto or a pick are looked up before its write, outside every book-op, and
       move after. */
    const follows = steps ?? picks;
    const engine = parsed?.engine;
    let plan: Awaited<ReturnType<AutoSteps['before']>> | undefined;
    if (follows) {
      const onlyBook: OnlyBook | undefined =
        scope === 'workspace'
          ? undefined
          : await peekBook(bookId!).then((b) =>
              !b
                ? undefined
                : scope === 'book'
                  ? { rowOf: b.bookDir }
                  : b.state.castConfirmed === true && b.state.isStandalone !== true
                    ? undefined
                    : b.bookDir,
            );
      if (scope !== 'book' || onlyBook) {
        const filter = onlyBook ? undefined : seriesFilter;
        /* #3713 -- asked before the follower lookup writes anything; asked again below. */
        if (!onlyBook && (await refuseGatedSeriesFanOut(seriesFilter, req, res))) return;
        const { origin, checked, rows } = await reach(filter, onlyBook);
        /* A clone refuses the whole write, so nothing is prepared for it. */
        if (!(await hasClonedSlotAmongMatches(voiceId, filter, engine, onlyBook, undefined, origin, checked))) {
          /* Plan 317 part 5 -- asked before the follower lookup writes its marks. */
          if (steps && body.confirmLastVoice !== true) {
            const question = await steps.lastVoice(rows);
            if (question) return res.status(409).json(lastVoiceBody(question));
          }
          plan = steps ? await steps.before(rows) : await picks!.before(rows, engine === 'qwen');
          if (plan.bookIds.length && (await refuseUnreadRepairedBooks(plan.bookIds, req, res))) return;
        }
      }
    }
    const respond = async (out: { status: number; body?: unknown }) => {
      if (plan && out.status < 300) {
        const followers = await plan.after();
        if (out.body !== undefined || followers.moved.length + followers.kept.length + followers.failed.length) {
          out = { status: 200, body: { ...(out.body as object | undefined), followers } };
        }
      }
      return out.body === undefined ? res.status(out.status).end() : res.status(out.status).json(out.body);
    };
    if (scope === 'book') {
      const out = await withBookOp(bookId!, (b) => apply(undefined, { rowOf: b.bookDir }));
      return out === BOOK_GONE ? res.status(404).json({ error: `Book "${bookId}" not found.` }) : respond(await withCastVoices(out));
    }
    if (scope === 'series') {
      /* Review pass 3 (E) -- a design (or Keep) in a book whose cast is not confirmed
         is not shared with the series (F8), so the drawer's Save that follows names
         that book alone, exactly as the design jobs do: a series write would rewrite
         the confirmed mates' rows (their library slots and engines included).
         Review pass 4 (🟠2) -- decided and written UNDER the book's own book-op, from
         the handle it hands out: a folder move or a Start fresh cannot land between
         the read that says "unconfirmed" and the write (the write used to re-create
         the old folder from a lock-free peek). The series walk below runs only when
         that locked read says the book is confirmed, and takes each book's op itself
         (never nested). A Save for a book that is gone falls through to the walk. */
      /* #6243 -- a standalone has no series, and the walk skips it: the write is for that book. */
      const own = await withBookOp(bookId!, async (b) =>
        b.state.castConfirmed === true && b.state.isStandalone !== true ? undefined : apply(undefined, b.bookDir),
      );
      if (own !== undefined && own !== BOOK_GONE) return respond(own);
    }
    /* #3713 -- the fan-out matches mates by voice id, so a repaired one is never named: refuse the whole
       write (before any cast.json changes) when the request lacks the current repair epoch. */
    if (await refuseGatedSeriesFanOut(seriesFilter, req, res)) return;
    const out = await apply(seriesFilter, undefined);
    return respond(scope === 'series' ? out : await withCastVoices(out));
  } catch (e) {
    /* #5426 -- a library folder the walk could not list: a retryable 409, not a 500. */
    if (refuseIfScanBlind(e, res)) return;
    console.error('[voices] override failed', e);
    /* #2260 FINAL ROUND (B2) — `applyOverrideToCastFiles` →
       `forEachMatchingCastCharacter` takes one `withCastLock` per matching book,
       so this handler can receive the class. Same curation. */
    res.status(500).json({
      error: requestFailureMessageFs(e, (e as Error).message || 'Override update failed.'),
    });
  }
});

/* #4948 -- the row of `bookDir` a PUT /override starts at: the character the request names (#6604;
   with scope `book` that is its voice id). Without one that is there: the first row whose link id
   is the voice id. None: the write has no origin. #6609 -- `voiceBefore`: the Qwen voice that
   character had before the first change that has not reached the series, null for none; only the
   page knows it. */
async function overrideOrigin(
  bookDir: string,
  voiceId: string,
  characterId: unknown,
  voiceBefore: unknown,
): Promise<WriteOrigin | undefined> {
  /* #6735 -- a miss would leave the write with no origin, and then no row is apart or a stranger.
     Missing at two looks: fine for a book that waits for its analysis or never had a cast here,
     else refused. */
  const cast = await onRecheck(() => readJson<CastJson>(castJsonPath(bookDir)));
  const state = cast ? null : await readStateJsonWithRecovery(stateJsonPath(bookDir));
  if (!cast && state?.castConfirmed !== false && (!state || (await hadCast(bookDir)))) {
    throw new RetryableForkError('This book could not be read right now; try again.');
  }
  const rows = cast?.characters ?? [];
  const named = rows.find((c) => c.id === characterId);
  if (!named) {
    const first = rows.find((c) => voiceLinkId(c, rows) === voiceId);
    return first && { bookDir, characterId: first.id, guessed: true };
  }
  const origin: WriteOrigin = { bookDir, characterId: named.id };
  if (voiceBefore === null) return { ...origin, voiceBefore };
  if (typeof voiceBefore !== 'object') return origin;
  const { voiceUuid, libraryUuid } = voiceBefore as { voiceUuid?: unknown; libraryUuid?: unknown };
  const uuid = [libraryUuid, voiceUuid].find((u): u is string => typeof u === 'string' && !!u);
  return { ...origin, voiceBefore: qwenStorageKey({ voiceId: named.voiceId, voiceUuid: uuid }, named.id) };
}

function parseOverrideField(
  value: unknown,
): { engine: TtsEngine; name: string } | null | 'invalid' {
  if (value === null) return null;
  if (typeof value !== 'object' || value === null) return 'invalid';
  const v = value as { engine?: unknown; name?: unknown };
  if (typeof v.engine !== 'string' || typeof v.name !== 'string') return 'invalid';
  if (
    v.engine !== 'coqui' &&
    v.engine !== 'gemini' &&
    v.engine !== 'piper' &&
    v.engine !== 'kokoro' &&
    v.engine !== 'qwen'
  )
    return 'invalid';
  if (v.name.trim().length === 0) return 'invalid';
  return { engine: v.engine, name: v.name.trim() };
}

/* #5426 -- the pre-pass of `forEachMatchingCastCharacter`'s multi-book walk:
   list the library's three levels strictly and discard the result. It exists
   only to throw `ScanBlindError` before any write when a folder cannot be
   listed. */
function assertBooksTreeListable(): void {
  for (const authorName of listDirsStrict(BOOKS_ROOT)) {
    for (const seriesName of listDirsStrict(join(BOOKS_ROOT, authorName))) {
      listDirsStrict(join(BOOKS_ROOT, authorName, seriesName));
    }
  }
}

/* Walk every confirmed cast.json (series-scoped when `seriesFilter` is given,
   workspace-wide otherwise) and apply `mutate` to each character whose linked
   identity (`voiceId ?? id`) matches `voiceId`, persisting only the books that
   changed. Standalones are excluded from a series scope (a standalone's cast
   isn't series continuity). Shared by the base-voice override propagation and
   the emotion-variant propagation so a designed voice — base OR variant —
   travels identically across every linked character in the series. Returns the
   number of characters genuinely CHANGED — a `mutate` that declines a match
   (e.g. a clone-consent skip) signals that by returning the SAME object it
   was given (reference equality), which this walker excludes from the count;
   any other returned object — including a same-content copy — counts as an
   update.

   Throws `ScanBlindError` (#5426, fail closed on writes) when a library folder
   cannot be listed: a strict listing pass runs before the first write, so a
   folder that is already unlistable when the call starts throws with NOTHING
   written; the walk's own listings are strict too, so a folder that goes bad
   mid-walk throws instead of being skipped (earlier books may then already
   hold the write; every `mutate` is idempotent, so a retry is safe). The
   single-book branch (`onlyBookDir`, no `seriesFilter`) lists nothing. It also
   throws when a book move is in flight as the walk starts, and when a listed
   book folder is gone by the time its state.json is read. A move that began
   DURING the walk refuses only if it hid a book from the write: the walk lists
   the author and series levels once, so a confirmed, in-scope folder that no
   per-book step wrote (or ruled out of scope on its fresh state, #3711) is
   re-listed after the walk and refused; a move that began while that re-list
   ran refuses too (scan-blind.ts, #5425). */
export async function forEachMatchingCastCharacter(
  voiceId: string,
  seriesFilter: { author: string; series: string } | undefined,
  /* #6243 — `borrowed`: the row only borrowed its link (borrowed-voice-link.ts). Only a write
     that names the row itself reaches such a row (`addressedBy`). */
  mutate: (character: CastCharacter, bookDir: string, borrowed: boolean) => CastCharacter,
  /* fs-61 — when `seriesFilter` is absent, restrict the write to exactly this
     book's directory instead of the whole workspace. Every standalone book
     resolves to the same synthetic (author: X, series: "Standalones") pair,
     so a caller with "this book has no series" (isStandalone → seriesFilter
     omitted) must NOT fall through to a workspace-wide match on a bare
     character id like "narrator" — that silently overwrites the SAME id in
     every other unrelated (or different-language) standalone book. Taking
     the directory (not just a bookId) lets this skip the workspace walk
     entirely — the caller already has it in hand (job.bookDir) for every
     real call site. Omit only for the genuinely-global
     PUT /:voiceId/override 'workspace' scope. #6243 — or one row of it, by its own id. */
  onlyBook?: OnlyBook,
  /* #4062 — called with each book's directory once that book's cast.json write
     has landed (never for a book whose write failed), so a caller can tell the
     books it changed on disk from the ones its `mutate` only ran on. */
  onWritten?: (bookDir: string) => void,
  /* Plan 317 -- rows the write reaches besides those of `voiceId` (`lendersOfOldVoice`). */
  also?: ApartTest,
): Promise<number> {
  /* #1981 — this function is a fan-out writer: one call can touch every book
     in a series (or the whole workspace), so it's the worst place for a lost
     write. Each book's cast.json gets its OWN `withCastLock` span, taken
     individually as the walk reaches it — never one lock held across the
     whole directory scan, which would serialise every book in the workspace
     against every other cast writer for the span of a full walk. The
     `readJson` for cast.json (and every decision derived from it — which
     characters match, what `mutate` returns) lives inside the lock; the
     state.json read that decides whether a book is even in scope stays
     outside it (rule 2 only covers the read this function's OWN write is
     based on). Per cast-lock.ts rule 1, this makes the function a locked
     leaf: no caller may hold a cast lock for a book this call will also
     lock. */
  const addressed = addressedBy(voiceId, onlyBook);
  const onlyBookDir = onlyBookPath(onlyBook);
  if (!seriesFilter && onlyBookDir) {
    return withCastLock(onlyBookDir, async () => {
      const cast = await readJson<CastJson>(castJsonPath(onlyBookDir));
      if (!cast?.characters?.length) return 0;
      let updated = 0;
      let dirty = false;
      const before = [...cast.characters];
      for (let i = 0; i < cast.characters.length; i++) {
        const original = cast.characters[i];
        if (!addressed(original, before) && !also?.(original, onlyBookDir)) continue;
        const next = mutate(original, onlyBookDir, borrowsVoiceLink(original, before));
        cast.characters[i] = next;
        /* #6609 -- a book none of whose rows changed is not rewritten. */
        dirty ||= !isDeepStrictEqual(next, original);
        /* A `mutate` that deliberately declines a character (a clone-consent
           skip, e.g.) returns the SAME object by reference — that must NOT
           count as an update, or a caller reading `updated === 0` to detect
           "every match was skipped" never sees it fire. */
        if (next !== original) updated += 1;
      }
      if (dirty) {
        await writeJsonAtomic(castJsonPath(onlyBookDir), cast);
        onWritten?.(onlyBookDir);
      }
      return updated;
    });
  }
  /* #5426 -- fail closed on a folder the walk cannot list, BEFORE the first
     write: a strict listing pass over the whole tree, so an unlistable folder
     already there when the request arrives throws with nothing written. */
  beginMoveGuard();
  const startEpoch = bookMoveState().epoch;
  assertBooksTreeListable();
  let updated = 0;
  /* #3711 -- books already handled, by their RESOLVED folder (and the bookId decided
     there, since a path can change hands mid-walk, PR #5487 pass 3): a sibling that
     moved, between the lock-free scan and its own step, INTO a directory the
     walk has yet to reach is written once (where it lives now) and skipped when
     the walk gets there, while the twins of a duplicated bookId resolve to
     different folders and both get the write (PR #3714 review pass 1 -- a
     bookId key skipped the second twin). A book that moves into a later
     directory AFTER its step is reached again and written a second time: every
     `mutate` is idempotent, so the file ends the same, but `updated` counts that
     book twice. */
  const seen = new Map<string, string>();
  /* What the re-list may skip (#5426): see workspace/move-relist.ts. Filled by the
     book-op steps (and the no-bookId branch), never from the lock-free scan. */
  const track = newWalkTrack();
  await markDuplicateBookIds(track);
  /* Strict here too (#5426): a folder that goes bad between the pre-pass and
     the walk throws instead of being skipped. */
  for (const authorName of listDirsStrict(BOOKS_ROOT)) {
    for (const seriesName of listDirsStrict(join(BOOKS_ROOT, authorName))) {
      for (const titleName of listDirsStrict(join(BOOKS_ROOT, authorName, seriesName))) {
        const bookDir = join(BOOKS_ROOT, authorName, seriesName, titleName);
        const state = await readStateJsonWithRecovery(stateJsonPath(bookDir));
        if (!state) assertBookDirStillThere(bookDir);
        if (!state || !state.castConfirmed) continue;
        if (seriesFilter) {
          if (state.isStandalone === true) continue;
          if (state.author !== seriesFilter.author || state.series !== seriesFilter.series)
            continue;
        }
        /* The per-book cast.json read-through-write, under that book's cast lock. Its
           caller holds the book's book-op (a book with an id) or nothing (one without). */
        const writeBook = (dir: string): Promise<number> =>
          withCastLock(dir, async () => {
            const cast = await readJson<CastJson>(castJsonPath(dir));
            if (!cast?.characters?.length) return 0;
            let bookUpdated = 0;
            let dirty = false;
            const before = [...cast.characters];
            for (let i = 0; i < cast.characters.length; i++) {
              const original = cast.characters[i];
              if (!addressed(original, before) && !also?.(original, dir)) continue;
              const next = mutate(original, dir, borrowsVoiceLink(original, before));
              cast.characters[i] = next;
              dirty ||= !isDeepStrictEqual(next, original);
              /* See the onlyBookDir branch above — a declined (same-reference)
                 mutate must not count as an update. */
              if (next !== original) bookUpdated += 1;
            }
            if (dirty) {
              await writeJsonAtomic(castJsonPath(dir), cast);
              onWritten?.(dir);
            }
            return bookUpdated;
          });
        if (!state.bookId) {
          /* A book whose state.json lacks a bookId can never be matched by the
             resolver, so no route can move it: it still receives the write, under
             its cast lock alone (#3711, no book-op to take). */
          updated += await writeBook(bookDir);
          track.handled.set(resolve(bookDir), null);
          continue;
        }
        /* The book's write runs under ITS OWN book-op (one at a time, never
           nested), resolved on the fresh state: the scan above was lock-free, so
           the scope filter is re-applied here and a sibling renamed out of the
           series (or deleted) since the walk saw it is skipped. */
        const bookUpdated = await withBookOp(
          state.bookId,
          async (b) => {
            /* Decided on the fresh state, whichever way it goes below. */
            track.handled.set(resolve(b.bookDir), b.bookId);
            if (track.duplicated.has(b.bookId)) track.touchedDuplicate = true;
            if (seen.get(b.bookDir) === b.bookId) return 0;
            seen.set(b.bookDir, b.bookId);
            if (!b.state.castConfirmed) return 0;
            if (seriesFilter) {
              if (b.state.isStandalone === true) return 0;
              if (b.state.author !== seriesFilter.author || b.state.series !== seriesFilter.series)
                return 0;
            }
            const written = await writeBook(b.bookDir);
            track.handledIds.add(b.bookId);
            return written;
          },
          { hintDir: bookDir },
        );
        if (bookUpdated !== BOOK_GONE) updated += bookUpdated;
      }
    }
  }
  /* A book move began during the walk: refuse only if it hid an in-scope, confirmed
     book from the write (workspace/move-relist.ts). */
  await refuseIfMoveHidAnyBook(startEpoch, track, (state) => {
    if (!seriesFilter) return true;
    if (state.isStandalone === true) return false;
    return state.author === seriesFilter.author && state.series === seriesFilter.series;
  });
  return updated;
}

/* Apply a per-engine override across every cast.json that contains a
   character with this voiceId.
     - override = { engine, name } → set `overrideTtsVoices[engine] = { name }`,
       leaving other engine slots untouched.
     - override = null → clear ALL engine slots (drop the map entirely).
   Clearing one specific engine slot isn't in the API yet; if the UI
   needs it, send `{ engine, name: '' }` — but parseOverrideField rejects
   empty names, so we'd extend the parser to accept that as "delete slot".

   Each touched character is also normalised: the legacy singular
   `overrideTtsVoice` field is folded into the new map and removed,
   so one user action upgrades the cast.json shape. */
export async function applyOverrideToCastFiles(
  voiceId: string,
  override: { engine: TtsEngine; name: string } | null,
  /* When provided, only cast.json files whose state.json (author, series)
     matches are touched — the plan-108 series-scoped write. Compared
     against state.json's author/series (not the folder names) so it
     stays consistent with series-cast-scan's resolution. Standalones are
     excluded from a series scope (a standalone's cast isn't series
     continuity). Omit for the original workspace-wide behaviour. */
  seriesFilter?: { author: string; series: string },
  /* fs-61 — pass the calling book's directory when `seriesFilter` is omitted
     because the book has no series (e.g. a standalone design action), so
     the write stays book-scoped instead of sweeping every book in the
     workspace sharing the same bare character id. Only the genuinely-global
     PUT /:voiceId/override 'workspace' scope should omit both. #6243 — or one row of that
     book, by its own id. */
  onlyBook?: OnlyBook,
  /* #4031 -- the bulk design job's own row: a qwen slot already on it (picked
     while the render ran) that is not the just-landed name is kept, decided here
     under the book's lock. Siblings keep the series propagation. */
  keepOwnSlot?: { bookDir: string; characterId: string },
  /* #4948 -- the row the write starts at (a design job, the drawer's Save, the pick). A
     row kept apart from it is neither scanned for a clone nor written, for every engine
     and for a clear (series-voice-group.ts). #6609 -- for a Qwen voice, nor is a stranger to
     it, or a row on another voice when it is linked and had one; #7011 -- for a designed one,
     nor is a row in a book of another language. Omit: every match, as before. */
  origin?: WriteOrigin,
  /* Plan 317 -- the strangers to the origin, for a write by voice id (`strangersTo`). */
  passOver: ApartTest = () => false,
  /* #6891 -- no My voices entry and no voice file answer to the name: only a row it already
     belongs to takes it. */
  nameGone?: boolean,
  /* Plan 317 -- a pick: the mark of each linked row it writes. */
  mark?: (before: CastCharacter, next: CastCharacter, bookDir: string) => CastCharacter,
): Promise<{
  updated: number;
  skipped: Array<{ bookDir: string; characterId: string; reason: string }>;
  keptOwnSlot?: true;
  /** #4948 — the origin row itself was left on its other voice, not on the My voice named. */
  leftOrigin?: true;
  /** #6891 — nothing was written: the voice named is gone. */
  voiceDeleted?: true;
}> {
  let keptOwnSlot = false;
  let leftOrigin = false;
  let refusedGone = false;
  const otherThanEngine = override === null ? undefined : override.engine;
  /* Which sentinel a caller gets right: forEachMatchingCastCharacter's own
     branch at voices.ts:809 only honours `onlyBookDir` when `seriesFilter`
     is ABSENT — with a seriesFilter present it always runs the general
     multi-book walk regardless of onlyBookDir (voices.ts:827-861). Both
     single-design.ts and cast-design.ts pass BOTH a seriesFilter AND
     job.bookDir, so `onlyBookDir` does NOT mean "this call touches exactly
     that book" whenever seriesFilter is set — using it as a per-entry label
     in that case would name the WRONG book (the caller's own, when the
     clone could be on any matched sibling). Only compute a real single-book
     label when seriesFilter is absent, matching forEachMatchingCastCharacter's
     own condition exactly. */
  const singleBookDir = !seriesFilter ? onlyBookPath(onlyBook) : undefined;
  /* v2 — fresh, series-wide re-check immediately before any write, replacing
     the caller's stale pre-scan. A HIT ON THIS UPFRONT CHECK refuses the
     WHOLE propagation — no book is written — rather than the v1
     per-book-independent contract. This "no book written" guarantee is
     specific to THIS branch: the residual-window backstop inside the walk
     below can decline SOME matched characters while still writing the
     others (a genuine partial result, `updated >= 1 && skipped.length >=
     1`), which is a materially different outcome from this one — see that
     block's own comment. See docs/superpowers/specs/2026-08-22-clone-
     consent-voices-override-refusal-design.md "The decision this spec
     finalizes". This IS a genuinely series-wide (or workspace-wide)
     verdict, not a per-book one — labelled accordingly rather than with
     the residual backstop's "(unknown)" sentinel below. */
  /* #4067 -- a designed-voice name that is a voice "Don't reuse" separated (separated-
     voices.ts) belongs to the rows that moved onto that uuid and to no other: a row that
     does not hold it (a declined book's row, with or without a uuid, and a library-assigned
     slot included) is on another voice, however it matches by `voiceId`. Read here, once,
     because the walk's callback is synchronous. */
  const separatedUuid = await separatedDesignedUuid(override);
  const designedUuid = override?.engine === 'qwen' ? /^qwen-(.+)$/.exec(override.name)?.[1] : undefined;
  /* #6409 -- is there a voice file under that name? Then a row with no uuid can only play it with
     the uuid: the render reads `qwen-<voiceUuid ?? voiceId>`, not the name. */
  const designedFile = !!designedUuid && existsSync(qwenVoicePtPath(override!.name));
  /* #6456 -- `qwen-<uuid>` may name a My voices entry. Its uuid is never a row's `voiceUuid`: a row
     takes the entry's whole slot instead, or nothing when the entry is a clone or cannot be read. */
  const libraryName = await isLibraryVoiceUuidOnRecheck(designedUuid); // #6665
  const entry = libraryName ? await readEntry(designedUuid!) : null;
  const handedOn = entry && !isCloneEntry(entry) ? entry : undefined;
  if (await hasClonedSlotAmongMatches(voiceId, seriesFilter, otherThanEngine, onlyBook, separatedUuid, origin, passOver)) {
    return {
      updated: 0,
      skipped: [{
        bookDir: singleBookDir ?? (seriesFilter ? '(series-wide)' : '(workspace-wide)'),
        characterId: voiceId,
        reason: 'already_cloned',
      }],
    };
  }
  const skipped: Array<{ bookDir: string; characterId: string; reason: string }> = [];
  const apart = await apartFromOrigin(origin, !seriesFilter && !!onlyBook);
  const { leftOut, keepsEngine } = await leftAloneBySave(override?.engine, origin);
  const otherLanguage: ApartTest =
    designedUuid && !libraryName && origin ? await otherLanguageThan(origin.bookDir) : () => false;
  const lenders =
    override?.engine === 'qwen' && typeof onlyBook !== 'object' ? await lendersOfOldVoice(origin) : undefined;
  const updated = await forEachMatchingCastCharacter(
    voiceId,
    seriesFilter,
    (original, dir, borrowed) => {
      if (apart(original, dir) || passOver(original, dir) || leftOut(original, dir) || otherLanguage(original, dir)) return original;
      const saved = !!origin && resolve(dir) === resolve(origin.bookDir) && original.id === origin.characterId;
      /* #4948 -- the drawer's Save of a My voices entry on a row that only follows a link: it has
         no voice to be left on, so it takes the slot. */
      const savedBare = saved && !!libraryName && !hasSlot(original);
      /* #4948 -- the Save did not change the row it was made on. */
      const passedOver = (): CastCharacter => {
        if (saved && libraryName) leftOrigin = true;
        return original;
      };
      /* #6891 — the row's own voice: the key it renders from, or the name it has. */
      if (
        nameGone &&
        override!.name !== qwenStorageKey(original, original.id) &&
        override!.name !== normaliseCastCharacter(original).overrideTtsVoices?.qwen?.name
      ) {
        refusedGone = true;
        return original;
      }
      /* #6243 — a borrowing row takes a designed voice only under a name it renders from or
         already has, or with the row she lent hers to (plan 317). */
      if (borrowed && override?.engine === 'qwen' && !savedBare && !lenders?.(original, dir)) {
        const ownNames = [qwenStorageKey(original, original.id), normaliseCastCharacter(original).overrideTtsVoices?.qwen?.name];
        if (!ownNames.includes(override.name)) return passedOver();
      }
      if (
        keepOwnSlot &&
        override?.engine === 'qwen' &&
        original.id === keepOwnSlot.characterId &&
        resolve(dir) === resolve(keepOwnSlot.bookDir) &&
        original.overrideTtsVoices?.qwen?.name &&
        original.overrideTtsVoices.qwen.name !== override.name
      ) {
        keptOwnSlot = true;
        return original;
      }
      /* Residual-window backstop: the walk still takes nonzero time after
         the fresh scan above passed. Immune to unrelated intermediate
         writes because it re-checks the FRESH per-book read
         forEachMatchingCastCharacter already did before calling this
         closure. `singleBookDir` names this entry's book ONLY in the
         genuinely single-book case (no seriesFilter, onlyBookDir set) —
         the same case forEachMatchingCastCharacter itself treats as
         single-book. Every other case (a series or workspace walk touching
         possibly-many books) can't attribute a specific book from inside
         this closure, so it uses '(unknown)' — no caller of this function
         reads `skipped[].bookDir` for logic, only `skipped.length`, so this
         is for human/API-consumer legibility, not correctness. */
      /* #3992 — a declined, forked row keeps the shared `voiceId` but owns a
         different `voiceUuid` than the earlier book, so a designed-voice name
         (`qwen-<uuid>`) that names another uuid is not meant for it: decline
         the match (same reference, not counted) instead of rewriting the earlier
         book's slot and engine. Linked rows share the uuid and still take the
         write; a library-assigned slot is unchanged from before, and so is a row
         with no uuid, unless the designed uuid is a separated voice (#4067, above):
         then only the rows that moved onto it take the write, and every other row
         (library slot and no-uuid row included) is declined. */
      if (
        designedUuid &&
        !savedBare &&
        original.voiceUuid !== designedUuid &&
        (separatedUuid ||
          (original.voiceUuid && !original.overrideTtsVoices?.qwen?.libraryUuid))
      ) {
        return passedOver();
      }
      const cloned = override === null
        ? characterHasClonedSlot(original)
        : CLONE_ENGINE_LIST.some((e) => e !== override.engine && hasClonedProvenance(original, e));
      if (cloned) {
        skipped.push({ bookDir: singleBookDir ?? '(unknown)', characterId: voiceId, reason: 'already_cloned' });
        return original;
      }
      const normalised = normaliseCastCharacter(original);
      const heldSlot = libraryName ? normalised.overrideTtsVoices?.qwen : undefined;
      const holdsEntry = !!heldSlot && heldSlot.libraryUuid === designedUuid;
      /* #6429 -- nor over a row that holds another cloned voice. */
      if (libraryName && !holdsEntry && (!handedOn || hasClonedProvenance(normalised, 'qwen'))) return original;
      /* #4948 -- naming a My voices entry is not a new design: another book's row on a
         different My voice keeps it, with a uuid of its own too. */
      const theirs = libraryName && !holdsEntry ? heldSlot?.libraryUuid : undefined;
      if (theirs && origin && resolve(dir) !== resolve(origin.bookDir)) return original;
      const replacement: CastCharacter = { ...normalised };
      if (override === null) {
        delete replacement.overrideTtsVoices;
      } else {
        const map = { ...(normalised.overrideTtsVoices ?? {}) };
        /* Preserve any existing slot detail (notably qwen emotion `variants`)
           when (re)assigning the base name — a base re-design, or its series
           propagation, must NOT wipe designed variants. */
        const nextSlot = { ...(map[override.engine] ?? {}), name: override.name };
        /* [DELTA-I5] fs-38 Wave 3c Task 16 — pickVoiceForEngine's clone-engine
           branch now resolves a slot's libraryUuid BEFORE this `name` is ever
           read, so a stale libraryUuid/provenance left over from a prior
           library assignment on this same slot would silently outlive an
           explicit override and keep rendering the old clone/design instead
           of the user's fresh pick. Clear both here — EXCEPT when the
           EXISTING slot is already `provenance: 'cloned'` (checked via the
           fail-safe `hasClonedProvenance`, not the uuid-validating
           `clonedSlotForEngine` — a malformed-but-real cloned slot must
           still count as cloned, or it would read as "not cloned" and get
           its marker erased). This wave's Phase 0 fixed seven live bugs that
           all had the same shape — a guard-less write erasing a clone marker
           upstream of a resolver; bulk qwen design (routes/cast-design.ts)
           and single design (routes/single-design.ts) both funnel through
           this same function, so an unconditional clear would let a design
           sweep silently erase a consented clone marker.

           Known, deliberate wart this leaves: a user who explicitly picks a
           stock voice over a CLONED slot still renders the clone — the
           right fix is an explicit "unassign library voice" affordance,
           which is Task 24/25's scope, not this one. */
        /* #4948 -- a My voice slot written under its own name (`qwen-<libraryUuid>`, the
           drawer's Save of it) is still that voice, so it stays one. Under a `qwen-<uuid>` name
           it is replaced, and the render reads `qwen-<voiceUuid>`: the row takes that uuid in
           this write, or none when the name is its own `voiceId` key. */
        const myVoice = nextSlot.libraryUuid;
        const keepsMyVoice =
          override.engine === 'qwen' && !!myVoice && override.name === `qwen-${myVoice}`;
        if (!hasClonedProvenance(normalised, override.engine) && !keepsMyVoice) {
          delete nextSlot.libraryUuid;
          delete nextSlot.provenance;
          /* #6456 -- never an entry's uuid: a later design would write the entry's file. */
          if (myVoice && designedUuid && !libraryName) {
            if (designedUuid === (original.voiceId ?? original.id)) delete replacement.voiceUuid;
            else replacement.voiceUuid = designedUuid;
          }
        }
        map[override.engine] = nextSlot;
        replacement.overrideTtsVoices = map;
        /* Setting a per-engine voice override is a deliberate "use this
           engine for this character" action (the only callers — the cast
           picker + the series rebaseline — only write when switching the
           character TO that engine). Pin `ttsEngine` so the switch
           propagates across the series: otherwise other books get the
           voice slot but keep the wrong active engine (plan 108 — "wrong
           model in this book"). */
        /* Plan 317 -- the Save must not silence a row it only fills a Qwen slot on. */
        if (!keepsEngine(original, dir)) replacement.ttsEngine = override.engine;
      }
      /* Always remove the legacy singular field — normaliseCastCharacter
         already folded it into the map. */
      delete replacement.overrideTtsVoice;
      /* #6409 -- a row with no uuid takes a name other than its own key's only with the uuid. Met
         by voice id, a row with a voice of its own is left alone. #4948 -- after a design, a row
         on a My voice is not: its replaced slot above needs the new name. */
      if (
        designedFile &&
        !holdsEntry &&
        !original.voiceUuid &&
        (libraryName || !original.overrideTtsVoices?.qwen?.libraryUuid) &&
        override!.name !== qwenStorageKey(original, original.id)
      ) {
        const hasVoice = !!original.overrideTtsVoice || Object.keys(original.overrideTtsVoices ?? {}).length > 0;
        if (hasVoice && typeof onlyBook !== 'object' && !savedBare) return passedOver();
        if (!libraryName) replacement.voiceUuid = designedUuid;
      }
      if (libraryName) {
        const qwen = replacement.overrideTtsVoices!.qwen!;
        replacement.overrideTtsVoices!.qwen = {
          ...qwen,
          libraryUuid: designedUuid,
          provenance: holdsEntry ? heldSlot!.provenance : handedOn!.provenance,
        };
      }
      /* #6283 — a voice chosen for one row by its own id is that row's: a later
         write to the shared id must not overwrite it. */
      /* #6391 -- writing the Qwen name the row already has, on it or named in its mark, is not a
         new choice: what was lent stays lent, the engine this write sets included. */
      const had =
        normalised.overrideTtsVoices?.qwen?.name ??
        (original as BorrowableRow & { linkedVoice?: LinkedVoice }).linkedVoice?.slots?.qwen?.name;
      const written =
        override?.engine === 'qwen' && had === override.name ? carryLent(original, replacement) : replacement;
      const left = typeof onlyBook === 'object' ? withOwnVoice(written) : written;
      if (override === null) return withoutSpentOwnMark(left);
      return mark ? mark(original, left, dir) : left;
    },
    onlyBook,
    undefined,
    lenders,
  );
  /* Override changes don't affect the base-voice catalog itself, but call
     this anyway so a future invocation refreshes /speakers cleanly if the
     sidecar was bounced in between. Cheap and side-effect free. */
  if (updated > 0) invalidateBaseVoiceCache();
  return { updated, skipped, ...(keptOwnSlot ? { keptOwnSlot: true as const } : {}),
    ...(leftOrigin ? { leftOrigin: true as const } : {}),
    ...(refusedGone && updated === 0 ? { voiceDeleted: true as const } : {}) };
}

/* Set or clear the per-character Qwen quality tier (ttsModelKey) across every
   linked cast member in the series — the durable cross-book "pin to higher
   quality" write. Orthogonal to the voice-identity override: it touches ONLY
   ttsModelKey, never overrideTtsVoices/ttsEngine. null clears the field. */
export async function applyTierToCastFiles(
  voiceId: string,
  ttsModelKey: 'qwen3-tts-1.7b' | null,
  seriesFilter?: { author: string; series: string },
  /* #3711 -- a standalone book: no filter, write exactly this directory. The
     caller holds the book's book-op (forEachMatchingCastCharacter's precondition).
     #6243 — or one row of it, by its own id. */
  onlyBook?: OnlyBook,
): Promise<number> {
  return forEachMatchingCastCharacter(
    voiceId,
    seriesFilter,
    (original) => {
      // Deliberately NOT calling normaliseCastCharacter() (unlike the sibling
      // applyOverrideToCastFiles): we touch only ttsModelKey and must not rewrite
      // the legacy overrideTtsVoice field as a side-effect of a tier pin.
      const replacement: CastCharacter = { ...original };
      if (ttsModelKey === null) delete replacement.ttsModelKey;
      else replacement.ttsModelKey = ttsModelKey;
      return replacement;
    },
    onlyBook,
  );
}
