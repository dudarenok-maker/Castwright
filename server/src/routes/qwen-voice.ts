/* POST /api/books/:bookId/cast/:characterId/design-voice

   Plan 108, Wave 4 — proxies the TTS sidecar's bespoke Qwen voice-DESIGN
   flow for one cast member. Designing a voice caches a reusable speaker
   embedding under a stable voiceId and returns an AUDITION preview; it
   does NOT persist the per-character override (the Profile Drawer's Save
   commits that via PUT /api/voices/:voiceId/override with scope:'series').

   Body: `{ persona?, sampleVoiceId, modelKey }`.
   - `persona` defaults to the character's persisted `voiceStyle`. 400 when
     neither is present (the drawer always sends the edited textarea value,
     so this is the empty-persona guard).
   - `sampleVoiceId` + `modelKey` are the cache identity the "Play 12s"
     player (voice-sample.ts) will later compute. The drawer passes the same
     values it would send to /sample.

   The derived sidecar voiceId is `qwen-${character.voiceId ?? characterId}`,
   stable across designs so re-designing overwrites the same embedding.

   One-pass reuse: the audition is synthesised from the character's OWN line
   (the longest evidence quote — exactly what voice-sample.ts picks) and the
   resulting MP3 is written into the SAME on-disk sample cache, under the
   filename the player computes for (sampleVoiceId, modelKey, line, voiceId).
   So designing a voice and then clicking "Play 12s" is a cache hit — one
   synthesis, not two. The response is JSON `{ voiceId, url }` pointing at
   that cached file. A sidecar that's down → 502 with a clear message. */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { rename, rm, copyFile, stat, readdir, readFile, utimes } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  constants as fsConstants,
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { bookStateLanguage, findBookByBookId, findStatelessBookDirByBookId, requireBookStateLanguage, BookLanguageUnsetError } from '../workspace/scan.js';
import { BOOK_GONE, peekBook, withBookOp, withBookOps, type BookHandle } from '../workspace/book-op-lock.js';
import { runBookJob } from '../workspace/book-jobs.js';
import { sidecarLanguageName } from '../tts/language.js';
import {
  castJsonPath,
  castReuseCarryoverJsonPath,
  qwenVoiceSidecarPath,
  qwenVoicePtPath,
  qwenVoiceWavPath,
  qwenVoicesDir,
} from '../workspace/paths.js';
import { readJson, writeJsonAtomic } from '../workspace/state-io.js';
import { isCloneEntry, isLibraryVoiceUuidOnRecheck, readEntry } from '../workspace/voice-library.js';
import { renameWithRetry, RENAME_RETRY_DELAYS_MS, RETRYABLE_CODES } from '../workspace/atomic-rename.js';
import {
  ABSENT_RECHECK_MS,
  existsOnRecheck,
  onRecheck,
  onRecheckSync,
  renameOptionalWithRetry,
  sleepSync,
} from '../workspace/rename-optional.js';
import { withCastLock, withCastLocks } from '../workspace/cast-lock.js';
import {
  borrowsVoiceLink,
  type BorrowableRow,
  withOwnVoice,
  hasSlot,
  slotOnLinkFile,
  voiceFileGone,
  voiceLinkId,
  withoutQwenSlot,
  withoutVoiceLink,
} from '../workspace/borrowed-voice-link.js';
import {
  carryLent,
  dropLink,
  lendDesign,
  lentOf,
  linkOnlySlots,
  lentUuidOf,
  markFilled,
  ownValue,
  playingEngine,
  type LinkedVoice,
} from '../workspace/linked-voice.js';
import {
  clearSplitFrom,
  isDeclineSeparatedVoiceSync,
  forgetSeparatedVoice,
  isSeparatedVoice,
  isOwnSeparatedVoice,
  isSeparatedVoiceSync,
  markDeclineSeparatedVoice,
  readSplitFromSync,
  recordDeclineCopy,
  recordSeparatedVoice,
  UNNAMED_OWN_STAMP,
} from '../workspace/separated-voices.js';
import { isFsError, isLockAcquisitionTimeout, requestFailureMessage, requestFailureMessageFs } from '../workspace/file-lock.js';
import { EMOTIONS, type Emotion } from '../handoff/schemas.js';
import { getResolvedSidecarUrl, getResolvedTtsModelKey } from '../workspace/user-settings.js';
import { isTtsModelKey, TTS_MODEL_LABELS, type TtsModelKey } from '../tts/index.js';
import {
  withDesignLock,
  designBusyKind,
  isAnalysisBusy,
  markDesignBusy,
  clearDesignBusy,
  markRowDesigning,
  clearRowDesigning,
} from '../tts/design-lock.js';
import { PREVIEW_SUFFIX, previewTag, previewVoiceIdFor } from '../tts/preview-voice-id.js';
import { buildHintFromCast, toVoiceLike, type CastCharacter } from '../tts/synthesise-chapter.js';
import { forEachMatchingCastCharacter, hasClonedSlotAmongMatches, normaliseCastCharacter } from './voices.js';
import {
  apartFromOrigin,
  booksOfOtherLanguage,
  declinerUuidsOf,
  otherLanguageThan,
  strangerToOrigin,
  strangersTo,
  unheardQwenDesign,
  type ApartTest,
  type RowAt,
  type WriteOrigin,
} from '../workspace/series-voice-group.js';
import { notLinkedToPair } from '../workspace/same-person.js';
import { findAuthorSeriesForBookId } from '../workspace/series-cast-scan.js';
import { refuseGatedSeriesFanOut } from '../workspace/repaired-series-refusal.js';
import {
  buildSampleText,
  voiceSampleFileName,
  voiceSampleFilePath,
  voiceSamplePublicUrl,
} from '../tts/voice-sample-cache.js';
import { engineForModelKey } from '../tts/model-keys.js';
import { qwenStorageKey } from '../tts/voice-mapping.js';
import { castVoicesAfterWrite } from '../tts/cast-as-rendered.js';
import {
  createWorkspaceCastLoader,
  hydrateCastReusedVoices,
  voiceFileThere,
} from '../tts/hydrate-reused-voice-workspace.js';
import { emotionsOnKey, type CastLoader, type ReuseHydratable } from '../tts/hydrate-reused-voice.js';
import { characterHasClonedSlot, hasClonedProvenance, libraryVoiceForEngine } from '../tts/clone-engines.js';
import { declinesVoice } from '../store/declined-voice.js';
import {
  type VoiceHolds,
  legacyKeyHolderBookIds,
  voiceUuidHolderBooks,
  namedQwenVoices,
  scanVoiceHolders,
  planVoiceGroups,
  CharacterGoneError,
  readHeldCast,
  plannedCastIsHidden,
  unmovableHolderBook,
  halfReadBook,
  unreadableSeriesBook,
  hasOwnMark,
  groupRootId,
  isLanguageGroup,
  differentLanguage,
  type GroupMember,
  type VoiceGroup,
  voiceHeldBy,
  holdsUuid,
  type VoiceScan,
  mustSeparateOnDecline,
  mustSeparateOnDesign,
  type LinkFollower,
  readBookId,
  readBookCastConfirmed,
  readBookOwnStamp,
  RetryableForkError,
  bookCalled,
  bookUnreadRefusal,
  readBookState,
} from '../workspace/voice-uuid-fork.js';
import { WaitingVoicesHiddenError } from '../workspace/voices-waiting.js';
import { nanoid } from 'nanoid';
import {
  clearCopiedFrom,
  clearCopiedFor,
  qwenVariantBaseKey,
  readBaseRev,
  readCopyRecord,
  recordCopiedFrom,
  stampBaseRedesign,
  stampKeyVoiceId,
  stampVariantBaseRev,
} from '../workspace/variant-base-rev.js';
import { STAGING_MAX_AGE_MS } from '../workspace/portable-staging.js';

/* fs-38 Wave 1, Task 9 — the sidecar-POST + audition-cache mechanics, the
   SidecarDesignError shape, and the liveness watchdog now live in the
   scope-agnostic `tts/design-voice-core.ts` so the voice-library routes share
   the exact same path. Re-exported here so this module's existing importers
   (and its whole test file, which imports SidecarDesignError /
   evaluateDesignLiveness from './qwen-voice.js') are unaffected. */
import {
  postDesignAndCacheAudition,
  SidecarDesignError,
  evaluateDesignLiveness,
} from '../tts/design-voice-core.js';
import type { DesignLivenessResult } from '../tts/design-voice-core.js';
import { httpStatusForSidecarError } from './sidecar-error-status.js';
import { refuseIfScanBlind, ScanBlindError } from '../workspace/scan-blind.js';
import { refuseUnreadRepairedBooks } from '../workspace/repaired-book-gate.js';
import { answerBookInUse, bookInUseHandler } from './book-in-use.js';
import { BookLookupHeldError } from '../workspace/book-state-unreadable.js';
export { SidecarDesignError, evaluateDesignLiveness };
export type { DesignLivenessResult };

export const qwenVoiceRouter = Router();

interface CastFile {
  characters: CastCharacter[];
}

/* Stable cache key for the designed voice — keyed on the character's
   voiceId when present (so a series-shared identity reuses one embedding)
   else the local character id. */
export function deriveQwenVoiceId(character: CastCharacter, characterId: string): string {
  return `qwen-${character.voiceId ?? characterId}`;
}

/* fs-25 — the expressive emotions a variant can be designed for (the enum minus
   `neutral`, which IS the base voice, not a variant). */
export const VARIANT_EMOTIONS = EMOTIONS.filter((e) => e !== 'neutral') as Exclude<
  Emotion,
  'neutral'
>[];

/* #1954 — the single refusal message for "you cannot mint an emotion variant
   of a cloned voice", shared by the route's 409 and the design core's throw so
   the two can never drift. Names the character and says what to do instead —
   a bare "not supported" leaves the user with no next step. */
export function clonedVariantRefusal(name: string): string {
  return (
    `"${name}" is linked to a cloned voice — on this character, or a linked one elsewhere in ` +
    `the series — so emotion variants are unavailable — ` +
    `they are only offered for a designed voice. Minting one would re-derive a ` +
    `new performance of a real person's voice under a key their consent record ` +
    `does not cover and revoking consent does not erase. Remove the clone from ` +
    `every linked book to use emotion variants for this character.`
  );
}

/** #4948 -- a Qwen slot assigned from My voices. Its file is `qwen-<libraryUuid>`, so a
   variant keyed off the row's uuid would name a file that does not exist. That holds too for a
   slot that a cast save copied from the linked source (#6867). A cloned slot also has a
   libraryUuid: callers refuse a clone first. */
export function hasMyVoiceQwenSlot(c: { overrideTtsVoices?: CastCharacter['overrideTtsVoices'] }): boolean {
  return !!c.overrideTtsVoices?.qwen?.libraryUuid;
}

/* #6821 -- the row with the voice its link gives it: a linked row with no Qwen slot speaks with its
   source's. Any other row is answered as it is, the same object. An emotion is made from that voice,
   and is refused when it is one from My voices. The result is never saved (`storeLinkedVoice` reads
   its own). */
async function withLinkedVoice(c: CastCharacter): Promise<CastCharacter> {
  return (await hydrateCastReusedVoices([c]))[0];
}

/* #6821 -- refuse an emotion for a linked row (`stored`; `row` is what `withLinkedVoice` made of it)
   that has no voice to make it from:
   - Its slot, or its uuid while it has no slot, names a missing file. The render plays the linked
     voice meanwhile, and storing that would replace her own for good. A uuid that is only left over
     looks the same. A My voice that the link lent plays its library file instead (#4948).
   - Its link gives no voice: the slot the emotion writes would count before the link once that has
     a voice again. Two rows play a voice of their own that stays: one on its Coqui voice from My
     voices, and one with a pick in the old format whose linked book or character is gone.
   A clone has its own refusal. */
async function refuseIfNoBaseVoice(stored: CastCharacter, row: CastCharacter): Promise<void> {
  const from = (row as BorrowableRow).matchedFrom as { bookId?: string; characterId?: string } | null | undefined;
  if (!from?.bookId || characterHasClonedSlot(row)) return;
  const own = stored.overrideTtsVoices?.qwen;
  if (!own?.libraryUuid && (own?.name || stored.voiceUuid) && (await voiceFileGone(qwenStorageKey(stored, stored.id)))) {
    throw new RetryableForkError(
      `The voice file of "${row.name ?? row.id}" is missing, so the emotion was not saved. ` +
        'Try again when the file is back, or design a new voice for this character first.',
    );
  }
  const slot = row.overrideTtsVoices?.qwen;
  if (slot?.name || slot?.libraryUuid) return;
  if (row.ttsEngine === 'coqui' && libraryVoiceForEngine(row, 'coqui')) return;
  if (hasSlot(row)) {
    /* #6919 -- another book: held, it is treated as one that cannot be read. */
    const located = await findBookByBookId(from.bookId).catch((e: unknown) => {
      if (!(e instanceof BookLookupHeldError)) throw e;
      return null;
    });
    if (!located && !(await findStatelessBookDirByBookId(from.bookId))) return;
    const rows = located && (await readJson<CastFile>(castJsonPath(located.bookDir)).catch(() => null))?.characters;
    if (rows && !rows.some((r) => r.id === from.characterId)) return;
  }
  throw new RetryableForkError(await noLinkedVoiceRefusal(row));
}

/* #6919 -- a borrowed voice is still read beside a held linked book, so `refuseIfNoBaseVoice`
   passes. Name the character and what to do, as for a link that gives no voice. */
async function refuseIfLinkedBookHeld(stored: CastCharacter, row: CastCharacter): Promise<void> {
  const from = (stored as BorrowableRow).matchedFrom as { bookId?: string } | null | undefined;
  const own = stored.overrideTtsVoices?.qwen;
  if (!from?.bookId || own?.name || own?.libraryUuid) return;
  const held = await findBookByBookId(from.bookId).then(
    () => false,
    (e: unknown) => e instanceof BookLookupHeldError,
  );
  if (held) throw new RetryableForkError(await noLinkedVoiceRefusal(row));
}

/* #6821 -- why the link of `row` gives it no Qwen voice, and what to do. */
async function noLinkedVoiceRefusal(row: CastCharacter): Promise<string> {
  const name = row.name ?? row.id;
  if (libraryVoiceForEngine(row, 'coqui')) {
    return (
      `"${name}" has a Coqui voice from My voices and no Qwen voice to make an emotion from, ` +
      'so the emotion was not saved. Design a voice for this character first.'
    );
  }
  const load = createWorkspaceCastLoader();
  let source: ReuseHydratable | undefined = row as ReuseHydratable;
  for (let hop = 0; hop < 8; hop += 1) {
    const from: ReuseHydratable['matchedFrom'] = source?.matchedFrom;
    if (!from?.bookId) break;
    source = (await load(from.bookId))?.find((c) => c.id === from.characterId);
    if (source && characterHasClonedSlot(source)) return clonedVariantRefusal(name);
  }
  return (
    `"${name}" is linked to a character whose voice cannot be found right now, so the emotion was not saved. ` +
    'Try again when the linked book is ready, or ' +
    (row.voiceUuid ? 'save this character first if you designed a new voice for it.' : 'design a voice for this character first.')
  );
}

export function myVoiceVariantRefusal(name: string): string {
  return (
    `"${name}" uses a voice from My voices, so emotion variants are unavailable — ` +
    `they are only offered for a voice designed for the character. ` +
    `Design a new voice for this character to use emotion variants.`
  );
}

/* Emotion delivery clause sent to /qwen/mint-variant as `emotionInstruct`.
   The base persona is already baked into the base voice identity; this clause
   adds only the delivery modifier on top. Phrasings calibrated for the
   anchored-mint approach (Task 6): stronger contrast vs. base voice.

   fs-59 CJK (Task 4a.2): deliberately NOT localized per book language. This
   is a `Record<Exclude<Emotion,'neutral'>, string>` keyed purely by emotion —
   `p.language` (zh/ja included) never participates in the lookup, so it's
   safe by construction: no undefined, no crash, for any book language.
   Adding zh/ja-native phrasing is out of scope — Qwen VoiceDesign persona
   stays English regardless of book language (a documented won't-fix, see
   reference_qwen_voicedesign_persona_english), so an English delivery clause
   is the correct/consistent behaviour here too, not a gap. */
const EMOTION_INSTRUCT: Record<Exclude<Emotion, 'neutral'>, string> = {
  whisper:
    'Delivered as a barely-there whisper, almost silent, pure soft breath with no vocal tone at all, hushed and intimate, faint enough that you strain to hear it.',
  angry:
    'Delivered with explosive, furious rage, shouting at the top of the voice, harsh and seething, sharp and aggressive, utterly enraged.',
  excited:
    'Delivered with bright, happy, upbeat excitement, cheerful and thrilled, full of joyful, positive energy.',
  sad: 'Delivered with quiet, downcast sadness, slow and subdued, low and weary, heavy and dejected.',
};

/* fs-25 / fe-32 / srv-37 — record a designed emotion variant onto a
   character's qwen slot. A variant voiceId is derived from the series-unified
   base voiceId (`qwen-<voiceId>__<emotion>`), so — exactly like the base voice
   carried by `applyOverrideToCastFiles` — it must TRAVEL to every linked
   character (same `voiceId`) across the books in the series; a per-book variant
   slot would break the linked-cast premise (the same character would render the
   emotion in one book and fall back to base in another). When `seriesFilter` is
   given the slot propagates series-wide (standalones excluded); without it the
   write stays book-scoped (a standalone, or a caller with no series context).
   Preserves the base `name` (defaulting it to the derived base id when the slot
   is fresh) and any sibling variants. 'notFound' means the mood was put on nobody
   (both callers report a failure); a cast missing on two looks is refused. Shared
   by the single design-voice route and the bulk "Design full cast" job. */
export type PersistEmotionVariantOutcome = 'applied' | 'skippedClone' | 'skippedMyVoice' | 'notFound';

/* #6715 -- a cast missing on two looks: the book is hidden, not the character gone. */
const moodBookUnread = (): RetryableForkError =>
  new RetryableForkError('The mood was designed but not added: this book could not be read right now; try again.');

/** What a 'notFound' outcome tells the user. */
export function moodNotAddedRefusal(name: string): string {
  return `The mood was designed but not added: "${name}" or its voice changed while the mood was being designed. Design the mood again.`;
}

export async function persistEmotionVariant(
  ...args: Parameters<typeof writeEmotionVariant>
): Promise<PersistEmotionVariantOutcome> {
  try {
    return await writeEmotionVariant(...args);
  } catch (e) {
    /* #6429 -- a book that broke under the walk: its parse message stays in the log. */
    if (!(e instanceof SyntaxError)) throw e;
    console.error('[persistEmotionVariant] a book could not be read', e);
    const book = await unreadableSeriesBook(args[0], () => true);
    throw new RetryableForkError(
      `The mood was designed but not added: ${book ? `the book "${book}" in this series` : 'a book file'} could not be read. ` +
        "Repair that book's files, or move its folder out of the library, then design the mood again.",
    );
  }
}

/* #6391 -- is the Qwen voice of `row` lent, and the character she is linked to on another file? Then
   a mood designed for her changes nobody but her, and the voice is her own from then on. Left lent,
   the next change of the other character would take the mood from her. */
async function lentButApart(row: CastCharacter): Promise<boolean> {
  if (!lentOf(row).slots.includes('qwen')) return false;
  const { bookId, characterId } = (row as FollowerRow).matchedFrom ?? {};
  if (!bookId || !characterId) return false;
  const lender = (await createWorkspaceCastLoader()(bookId))?.find((c) => c.id === characterId);
  if (!lender) return false;
  return qwenStorageKey(await withLinkedVoice(lender as CastCharacter), characterId) !== qwenStorageKey(row, row.id);
}

async function writeEmotionVariant(
  bookDir: string,
  characterId: string,
  emotion: Exclude<Emotion, 'neutral'>,
  variantVoiceId: string,
  seriesFilter?: { author: string; series: string },
): Promise<PersistEmotionVariantOutcome> {
  const cast = await readCast(bookDir);
  if (!cast) throw moodBookUnread();
  const character = cast.characters?.find((c) => c.id === characterId);
  if (!character) return 'notFound';
  /* #4028 — the base the variant LANDED on (`<base>__<emotion>`): only a row
     whose key is still that base takes the slot, so a row a decline moved after
     the design landed is never handed a variant its new key does not have. The
     book-scoped branch checks it too (pass 11, Y4): a variant id naming another
     base is not this row's. */
  const suffix = `__${emotion}`;
  const landedBase = variantVoiceId.endsWith(suffix)
    ? variantVoiceId.slice(0, -suffix.length)
    : qwenStorageKey(character, characterId);

  /* Add/overwrite the emotion slot on a character's qwen override, defaulting
     the base name when the slot is fresh and preserving sibling variants. */
  const addVariant = (c: CastCharacter, baseVoiceId: string, slotName = variantVoiceId): CastCharacter => {
    const map = { ...(c.overrideTtsVoices ?? {}) };
    const qwen = map.qwen ?? { name: baseVoiceId };
    map.qwen = {
      ...qwen,
      name: qwen.name ?? baseVoiceId,
      variants: { ...(qwen.variants ?? {}), [emotion]: { name: slotName } },
    };
    return { ...c, overrideTtsVoices: map };
  };

  /* #6283 — a linked row still on the linked voice by its own mark: a write by the shared id
     passes it over, so its variant is written to it alone. */
  const rowOnly =
    !!(character as BorrowableRow).matchedFrom?.bookId &&
    borrowsVoiceLink(character, cast.characters);

  const herOwn = await lentButApart(character);
  const withMood = (next: CastCharacter, origin: boolean): CastCharacter =>
    origin && herOwn ? ownValue(next, 'qwen') : next;

  if (seriesFilter) {
    /* Fresh, series-wide re-check immediately before the write — replaces the
       caller's stale pre-GPU snapshot. A hit refuses the WHOLE propagation:
       no book is written. See the qwen-voice spec's "Series-wide check,
       reused, not reimplemented". */
    const stillCloned = await seriesClonedOnRowsVoice(character, seriesFilter, bookDir);
    if (stillCloned) return 'skippedClone';
    if (hasMyVoiceQwenSlot(character)) return 'skippedMyVoice'; // #4948
  }

  if (seriesFilter && !rowOnly) {
    /* Linked-cast propagation across the series (matches on the linked
       identity `voiceId ?? id`, the same key applyOverrideToCastFiles uses).
       forEachMatchingCastCharacter takes its own per-book cast lock as it
       walks — a locked leaf (cast-lock.ts rule 1) — so this branch stays
       unlocked and delegating; it must not gain a lock of its own.

       I4 — unlike the book-scoped branch below, `baseVoiceId` here is NOT
       re-derived per target book inside that per-book lock: it is computed
       once, from the id the variant landed on (#4028), and propagated as-is
       into every matching book's locked write, to rows still on that base.
       That is deliberate — the point of this branch is stamping the
       source's key onto the series, not re-deriving each target's own — but
       it does leave a staleness window (a concurrent redesign of the source
       between this read and a given target's write still propagates the OLD
       key). Cross-book propagation staleness is tracked on #2006, not fixed
       here. */
    const baseVoiceId = landedBase;

    /* Residual-window backstop: the walk still takes nonzero time after the
       scan above passed. Threading the walk's own returned count through
       (rather than discarding it, as an earlier revision did) is what lets
       'applied' and 'notFound' be told apart below. */
    let residualSkip = false;
    const scopedUuid = await separatedUuidOf(character);
    const linkId = voiceLinkId(character, cast.characters);
    const apart = await apartFromOrigin({ bookDir, characterId });
    const otherLanguage = await otherLanguageThan(bookDir);
    const isOrigin = (c: CastCharacter, dir: string) => c.id === characterId && resolve(dir) === resolve(bookDir);
    const updated = await forEachMatchingCastCharacter(linkId, seriesFilter, (c, dir) => {
      if (apart(c, dir)) return c; // #4948 -- kept apart from the row the variant was designed for
      if (otherLanguage(c, dir)) return c; // #7011
      /* A separated row's variant lands only on rows holding its uuid (the scan above
         counted only their clones), so a clone on any other row is not a race. */
      if (scopedUuid && c.voiceUuid !== scopedUuid) return c;
      if (characterHasClonedSlot(c)) {
        residualSkip = true;
        return c; // unchanged — this book's own write correctly declined
      }
      if (hasMyVoiceQwenSlot(c)) return c; // #4948 -- a My voice takes no variant
      /* #6821 -- a linked row with no slot speaks through its link, and gets the emotion through it
         too: a slot of its own would count before the link. */
      if (!c.overrideTtsVoices?.qwen && (c as BorrowableRow).matchedFrom?.bookId && !isOrigin(c, dir)) return c;
      /* #6391 -- nor does another character's kept voice with no Qwen slot: an own-voice mark on her own
         id is a head of her own by the plan 317 rule, and a slot here would be new to her. Told from
         the row alone, as one with a slot has left the base before the take landed. */
      const keptVoice = !(c as BorrowableRow).matchedFrom && c.voiceId === c.id && c.ownVoiceId === c.id && !!c.overrideTtsVoices;
      if (keptVoice && !c.overrideTtsVoices?.qwen && !isOrigin(c, dir)) return c;
      /* #3992 — a variant anchored on one base cannot belong to a row with a
         different base (a declined, forked row still shares the voiceId). Compared
         by storage key, so a legacy row (no uuid) and a separated one never trade
         slots either (P10-2): render re-derives `<row's key>__<emotion>`. */
      if (qwenStorageKey(c, c.id) === baseVoiceId) return withMood(addVariant(c, baseVoiceId), isOrigin(c, dir));
      /* #6867 -- "Don't reuse" moved this row after the variant landed, and copied it along.
         #4037 — a mint re-keyed this row after the variant landed on the legacy key. */
      const followed =
        variantOnMintedKey(c, baseVoiceId, emotion, variantVoiceId) ??
        variantCopiedAlong(c, baseVoiceId, emotion, variantVoiceId);
      return followed
        ? withMood(addVariant(c, qwenStorageKey(c, c.id), followed), isOrigin(c, dir))
        : c;
    });
    if (residualSkip) {
      console.warn(
        `[persistEmotionVariant] residual-window skip: a clone appeared on a linked book for ${characterId} between the series-wide scan and this walk reaching it (${updated} linked character(s) still received the variant).`,
      );
    }
    if (updated > 0) return 'applied';
    /* `updated === 0` is ambiguous on its own: it means either "nothing in
       scope matched this character at all" (the pre-existing 'notFound'
       fallthrough the caller documents as a benign empty write) or "every
       match was declined by the residual-window clone check" (a genuine
       refusal that must reach the caller's 409, same as the upfront
       `stillCloned` check above). `residualSkip` disambiguates the two. */
    return residualSkip ? 'skippedClone' : 'notFound';
  }

  /* Book-scoped write — this function carries no other lock, so the read
     above is an early-out optimisation only: a concurrent book-scoped writer
     can land between it and the write below. Re-read and re-decide inside
     the cast lock, including `baseVoiceId` (the default slot name), which
     must come from the FRESH character, not the one captured above. I4 —
     this is the mirror image of the series branch above, which propagates
     the SOURCE's baseVoiceId by design instead of re-deriving it per book;
     see that branch's comment. */
  return withCastLock(bookDir, async () => {
    const fresh = await readCast(bookDir);
    if (!fresh) throw moodBookUnread();
    const idx = fresh.characters?.findIndex((c) => c.id === characterId) ?? -1;
    if (idx === -1) return 'notFound';
    const freshCharacter = fresh.characters[idx];
    if (characterHasClonedSlot(freshCharacter)) return 'skippedClone';
    if (hasMyVoiceQwenSlot(freshCharacter)) return 'skippedMyVoice'; // #4948
    const baseVoiceId = qwenStorageKey(freshCharacter, characterId);
    /* #4037 — moved since the variant landed: by a mint (the take follows it), by "Don't reuse"
       (#6867 -- it copied the take along), or by anything else (not this row's). */
    const followed =
      baseVoiceId === landedBase
        ? variantVoiceId
        : (variantOnMintedKey(freshCharacter, landedBase, emotion, variantVoiceId) ??
          variantCopiedAlong(freshCharacter, landedBase, emotion, variantVoiceId));
    if (!followed) return 'notFound';
    fresh.characters[idx] = withMood(addVariant(freshCharacter, baseVoiceId, followed), true);
    await writeJsonAtomic(castJsonPath(bookDir), fresh);
    return 'applied';
  });
}

/* #6867 -- the name of the variant on the row's own key, when that key holds a copy of both the voice
   it landed on and the variant itself: the row moved after the landing (`separateVoiceLocked`), and
   only the entry is missing. Null for any other row. Asked after variantOnMintedKey, which also
   repairs a take that a mint copied half. */
function variantCopiedAlong(c: CastCharacter, landedBase: string, emotion: string, variantVoiceId: string): string | null {
  const key = qwenStorageKey(c, c.id);
  const dest = `${key}__${emotion}`;
  const copied = (from: string, to: string): boolean => {
    const sha = shaOnRecheck(qwenVoicePtPath(from));
    return sha !== null && sha === shaOnRecheck(qwenVoicePtPath(to));
  };
  return copied(landedBase, key) && copied(variantVoiceId, dest) ? dest : null;
}

/* #4037 — a variant landed on the legacy key `landedBase` (`qwen-<voiceId>`), and a
   series or book-scoped mint re-keyed the row to `qwen-<uuid>` before the slot was
   recorded. The take follows the mint: its family is copied to `<new key>__<emotion>`
   (a copy of the base is already there, so the json's `baseRev` still matches it) and
   the new name is returned; null when this row is not a mint's to follow.
   A row is the mint's only while its new key still holds the base the take was made
   on: `qwen-<uuid>.pt` byte-equal to `<landedBase>.pt`. A uuid alone proves nothing,
   since a row also takes one by its own design (kept through a link-prior), a
   redesign of the shared key replaces the base, and "Don't reuse" mints one: the
   copy would overwrite a design the mint never wrote, so those rows keep what they
   have. A library slot's variants hang off the library key. A new-key take that is
   current against its base is never replaced by one that is not. */
function variantOnMintedKey(
  c: CastCharacter,
  landedBase: string,
  emotion: string,
  variantVoiceId: string,
): string | null {
  if (landedBase !== `qwen-${c.voiceId ?? c.id}` || !c.voiceUuid || c.overrideTtsVoices?.qwen?.libraryUuid) return null;
  /* #6665 -- no record is believed only on a second look: a miss would write over that voice. */
  if (onRecheckSync(() => isSeparatedVoiceSync(c.voiceUuid!))) return null;
  const newKey = `qwen-${c.voiceUuid}`;
  const dir = dirname(qwenVoicePtPath(landedBase));
  const landedPt = shaOnRecheck(join(dir, `${landedBase}.pt`));
  if (landedPt === null || landedPt !== shaOnRecheck(join(dir, `${newKey}.pt`))) return null;
  const dest = `${newKey}__${emotion}`;
  const newRev = jsonField(dir, newKey, 'rev');
  const destCurrent = shaOnRecheck(join(dir, `${dest}.pt`)) !== null && jsonField(dir, dest, 'baseRev') === newRev;
  if (destCurrent && jsonField(dir, variantVoiceId, 'baseRev') !== newRev) return dest;
  const same = VARIANT_MEMBERS.every((s) => fileSha(join(dir, `${variantVoiceId}${s}`)) === fileSha(join(dir, `${dest}${s}`)));
  if (!same) {
    replaceFamilyMembers(
      VARIANT_MEMBERS.map((s) => ({ src: join(dir, `${variantVoiceId}${s}`), dest: join(dir, `${dest}${s}`) })),
    );
  }
  return shaOnRecheck(join(dir, `${dest}.pt`)) ? dest : null;
}

const shaOnRecheck = (path: string): string | null => onRecheckSync(() => fileSha(path));

/* A sidecar json's `rev` / `baseRev` (variant-base-rev.ts), read synchronously for a
   decision inside a cast lock's sync transform; undefined when absent or unreadable. */
function jsonField(dir: string, key: string, field: 'rev' | 'baseRev'): string | undefined {
  const read = () => readFileSync(join(dir, `${key}.json`), 'utf8');
  try {
    let text: string;
    try {
      text = read();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
      sleepSync(ABSENT_RECHECK_MS); // #6665
      text = read();
    }
    const v = (JSON.parse(text) as Record<string, unknown>)[field];
    return typeof v === 'string' && v ? v : undefined;
  } catch {
    return undefined;
  }
}

export { CharacterGoneError };

/* PR #4007 pass 11, P11-5 (owner decision: discard and retry) — the key each
   in-flight design may land on, by `bookId|characterId`. It starts as the row's
   key when the render begins and moves only with the design's own uuid step and
   with a separation that moves the row (separateVoiceLocked): any other writer
   that changes the row's key (a link made mid-render, a re-analysis) leaves it
   behind, and the landing then discards the render instead of following it onto
   another book's voice. `separated` (#4067) is set when a separation moved the
   watcher, so the landing reports a separation some other writer performed
   mid-render, not only the design's own uuid step. `movedTo`: the copy a group's move put the row
   on (#6429), a variant's row too, or the key a separation did. `mintedTo` (#4072): the key
   another book's series mint, or first design's share (a design's landing or a Keep, #6897),
   gave this row, which the design follows. */
type DesignWatcher = {
  key: string;
  linkId: string;
  separated?: boolean;
  variant?: boolean;
  movedTo?: string;
  dir: string;
  mintedTo?: string;
};
const designWatchers = new Map<string, DesignWatcher>();
const watchTag = (bookId: string, characterId: string): string => `${bookId}|${characterId}`;

/* #4072 -- a series mint or a first design's share is about to stamp this row from `from` to `to`:
   a base design of it in flight follows (a variant is left to be discarded, as when a row
   moves). */
function noteMintedKey(dir: string, characterId: string, from: string, to: string): void {
  for (const [tag, w] of designWatchers) {
    if (tag.endsWith(`|${characterId}`) && w.dir === resolve(dir) && !w.variant && w.key === from) w.mintedTo = to;
  }
}

/* PR #4007 pass 11, P11-2 (owner decision: refuse only mid-save) — the voice keys
   whose base family a landing, a promote or a series mint is writing right now
   (`active` writers), and how many writes have ever begun on each, so a
   separation can tell a `.pt` missing mid-save from one nobody designed. One
   small entry per key saved by this process; never pruned, so `begun` is never
   reset under a reader. */
const savingKeys = new Map<string, { active: number; begun: number }>();
export async function whileSaving<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const s = savingKeys.get(key) ?? { active: 0, begun: 0 };
  savingKeys.set(key, s);
  s.active++;
  s.begun++;
  try {
    return await fn();
  } finally {
    s.active--;
  }
}
const savesOf = (key: string): { active: number; begun: number } => ({ ...(savingKeys.get(key) ?? { active: 0, begun: 0 }) });

/* P11-5 — the render was discarded because the row's voice changed under it. */
export class DesignVoiceChangedError extends RetryableForkError {
  constructor() {
    super("This character's voice changed while it was being designed. Design it again.");
    this.name = 'DesignVoiceChangedError';
  }
}

/* #4031 — a `skipIfSlotted` landing found the row already carrying a qwen slot
   (picked while the render was in flight): the render is discarded, not landed. */
export class DesignSlotTakenError extends Error {
  constructor() {
    super('This character was given a voice while it was being designed.');
    this.name = 'DesignSlotTakenError';
  }
}

/* #3992 — the base artifact family of one voice key (no emotion variants). */
function familyPath(kind: 'pt' | 'json' | 'wav', name: string): string {
  return kind === 'pt'
    ? qwenVoicePtPath(name)
    : kind === 'json'
      ? qwenVoiceSidecarPath(name)
      : qwenVoiceWavPath(name);
}

const BASE_FAMILY: ReadonlyArray<['pt' | 'json' | 'wav', string]> = [
  ['pt', ''],
  ['json', ''],
  ['pt', '__1.7b'],
  ['wav', '__master'],
];

const existsNow = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    (e: NodeJS.ErrnoException) => e.code !== 'ENOENT',
  );

/* #6677 -- the keys with no base file on two looks, one shared wait between them: voices nobody
   designed. A key with any base file is not among them, and is copied as if this never ran. */
async function keysWithoutBaseFiles(keys: string[]): Promise<Set<string>> {
  let bare = keys;
  const hasBaseFile = async (key: string): Promise<boolean> =>
    (
      await Promise.all(
        BASE_FAMILY.map(([kind, suffix]) => existsNow(familyPath(kind, `${key}${suffix}`))),
      )
    ).some(Boolean);
  await onRecheck(async () => {
    const found = await Promise.all(bare.map(hasBaseFile));
    bare = bare.filter((_, i) => !found[i]);
    return bare.length === 0;
  });
  return new Set(bare);
}

/* #3992 — copy the base artifact family of `oldKey` to `newKey` (never the
   emotion variants). Returns the files written, for cleanup. Only an ABSENT
   source (ENOENT, twice: the absent members get one shared recheck, #6677, and
   `late` receives those only it saw; `bare`, two looks have already found no file, gets the
   recheck only if this look finds one) is skipped (a voice nobody designed yet has
   nothing to copy);
   any other failure (EBUSY, EPERM, ENOSPC, or the destination already existing)
   removes what was copied so far and rethrows, so the caller never stamps a uuid
   whose `.pt` is missing. The rethrown fs error carries an absolute path: every
   route that reaches it curates it through `requestFailureMessageFs`. */
async function copyBaseFamily(
  oldKey: string,
  newKey: string,
  late?: Set<string>,
  bare = false,
): Promise<string[]> {
  const copied: string[] = [];
  let pending = BASE_FAMILY;
  for (let pass = 0; pass < 2 && pending.length > 0; pass++) {
    if (pass > 0 && bare && copied.length === 0) break;
    if (pass > 0) await new Promise((r) => setTimeout(r, ABSENT_RECHECK_MS));
    const absent: Array<(typeof BASE_FAMILY)[number]> = [];
    for (const [kind, suffix] of pending) {
      const dest = familyPath(kind, `${newKey}${suffix}`);
      try {
        await copyFile(familyPath(kind, `${oldKey}${suffix}`), dest, fsConstants.COPYFILE_EXCL);
        copied.push(dest);
        if (pass > 0) late?.add(dest);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
          absent.push([kind, suffix]); // source absent
          continue;
        }
        await removeFiles(copied);
        throw e;
      }
    }
    pending = absent;
  }
  await stampKeyVoiceId(newKey).catch((e) =>
    console.error('[qwen-voice] could not record the copied key in the voice json', e),
  );
  /* #6429 -- only a move records where a voice came from (mintVoiceCopy). */
  await clearCopiedFrom(newKey).catch((e) =>
    console.error('[qwen-voice] could not drop the copy record from the voice json', e),
  );
  return copied;
}

const removeFiles = async (files: string[]): Promise<void> => {
  await Promise.all(files.map((f) => rm(f, { force: true }).catch(() => {})));
};

/* #4037 — copy every emotion variant family of the legacy key `oldKey`
   (`<oldKey>__<emotion>.pt|.json|__1.7b.pt|__master.wav`) to `<newKey>__<emotion>.*`.
   The emotions are the closed VARIANT_EMOTIONS set, so the base family's own
   `__1.7b` / `__master` suffixes are never taken for one. Same contract as
   copyBaseFamily: returns the files written; any failure removes what this call
   copied and rethrows, so the caller never stamps a row whose variants are
   half-copied. One OneDrive-hidden file can miss the listing or its copy, so both
   are done again after one shared wait (#6677). */
async function copyVariantFamilies(oldKey: string, newKey: string): Promise<string[]> {
  const dir = dirname(qwenVoicePtPath(oldKey));
  const wanted = VARIANT_EMOTIONS.flatMap((e) => VARIANT_MEMBERS.map((s) => `${oldKey}__${e}${s}`));
  const copied: string[] = [];
  const done = new Set<string>();
  for (let pass = 0; pass < 2; pass++) {
    if (pass > 0) await new Promise((r) => setTimeout(r, ABSENT_RECHECK_MS));
    let present: Set<string>;
    try {
      present = new Set(await readdir(dir));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return copied;
      await removeFiles(copied);
      throw e;
    }
    for (const name of wanted) {
      if (done.has(name) || !present.has(name)) continue;
      const dest = join(dir, `${newKey}${name.slice(oldKey.length)}`);
      try {
        await copyFile(join(dir, name), dest, fsConstants.COPYFILE_EXCL);
        copied.push(dest);
        done.add(name);
        /* a copy keeps its source's mtime on Windows: stamp it now so the startup
           sweep's age guard reads it as the fresh file it is */
        const now = new Date();
        await utimes(dest, now, now);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue; // removed since the listing
        await removeFiles(copied);
        throw e;
      }
    }
  }
  return copied;
}

/* #6859 -- a mint's file that only the second look saw may be a redesign's, newer than what
   was copied before it: a save of the source key across the copy then refuses, leaving nothing. */
async function refuseMixedMint(
  sourceKey: string,
  before: { active: number; begun: number },
  late: Set<string>,
  copied: string[],
): Promise<void> {
  const now = savesOf(sourceKey);
  if (late.size === 0 || (before.active === 0 && now.active === 0 && now.begun === before.begun)) return;
  await removeFiles(copied);
  throw new RetryableForkError("This character's voice is being saved right now; try again.");
}

export class VoiceFilesMissingError extends Error {
  constructor() {
    super('the voice has no base file');
    this.name = 'VoiceFilesMissingError';
  }
}
export interface VoiceCopy {
  voiceUuid: string;
  key: string;
  emotions: string[];
  undo: () => Promise<void>;
}

/** #6243: copy a voice's files onto a fresh key. `undo` is for a caller whose own write then fails.
    `moved` (#6429): the copy is for a row that keeps its voice (one that moves, or one of a book
    copy, #6396), so it records the key it came from and chapters rendered under that key have not
    drifted; a voice the user chose does not. `groupRoot`: the copy is for that marked row's group. */
export async function mintVoiceCopy(
  sourceKey: string,
  withVariants: boolean,
  moved = false,
  groupRoot?: string,
  bare = false,
): Promise<VoiceCopy> {
  const voiceUuid = nanoid();
  const key = `qwen-${voiceUuid}`;
  const before = savesOf(sourceKey);
  let files: string[] = [];
  const undo = async (): Promise<void> => {
    await removeFiles(files);
    await forgetSeparatedVoice(voiceUuid);
  };
  try {
    /* A stamp, not the empty record: a copy is not a "Don't reuse" voice, so a series
       rebaseline still unifies the row it lands on (#6392). */
    await recordSeparatedVoice(voiceUuid, UNNAMED_OWN_STAMP);
    files = await copyBaseFamily(sourceKey, key, undefined, bare);
    /* #6677 -- with no base `.pt`, looked for twice, the call fails below: no mood pass. */
    if (withVariants && files.includes(qwenVoicePtPath(key))) {
      files = [...files, ...(await copyVariantFamilies(sourceKey, key))];
    }
    const after = savesOf(sourceKey);
    if (before.active > 0 || after.active > 0 || after.begun !== before.begun) {
      throw new RetryableForkError('That voice is being saved right now; try again.');
    }
    if (!files.includes(qwenVoicePtPath(key))) throw new VoiceFilesMissingError();
    if (moved) {
      files = [...new Set([...files, qwenVoiceSidecarPath(key)])];
      await recordCopiedFrom(key, sourceKey, groupRoot);
    }
  } catch (e) {
    await undo();
    throw e;
  }
  return {
    voiceUuid,
    key,
    emotions: VARIANT_EMOTIONS.filter((e) => files.includes(qwenVoicePtPath(`${key}__${e}`))),
    undo,
  };
}

/** #6396: `rows` stop sharing Qwen voices with the original book; `undo` removes what was made.
    Takes no lock. A My voices voice and a voice whose file is missing stay as they are. A voice
    being saved refuses with a RetryableForkError, and nothing this call made is left. */
export async function mintVoicesForBookCopy(
  rows: CastCharacter[],
  originalBookId: string,
): Promise<{ rows: CastCharacter[]; undo: () => Promise<void> }> {
  const next: CastCharacter[] = rows.map((row) => {
    const from = (row as MarkedCharacter).declinedVoiceFrom ?? [];
    /* Not withDeclineMark: that also ends a voice two characters of the copy share. */
    return { ...row, declinedVoiceFrom: from.includes(originalBookId) ? from : [...from, originalBookId] } as MarkedCharacter;
  });
  /* #6665 -- a miss would copy a My voices voice. Asked of every row at once, so these second
     looks wait together. */
  const onEntry = await Promise.all(next.map((row) => isLibraryVoiceUuidOnRecheck(row.voiceUuid)));
  const groups = new Map<string, number[]>();
  const cloneKeys = new Set<string>();
  next.forEach((row, i) => {
    const key = qwenStorageKey(row, row.id);
    if (hasClonedProvenance(row, 'qwen')) cloneKeys.add(key);
    else if (!row.overrideTtsVoices?.qwen?.libraryUuid && !onEntry[i]) {
      groups.set(key, [...(groups.get(key) ?? []), i]);
    }
  });

  const undos: Array<() => Promise<void>> = [];
  /* Every step is tried: one that throws must not leave the later copies, nor
     replace the error this call failed with. */
  const undo = async (): Promise<void> => {
    for (const u of undos) {
      await u().catch((e) => console.warn('[qwen-voice] could not remove a copied voice', e));
    }
  };
  try {
    /* A clone's file is never copied, whichever row on it asks. */
    const bare = await keysWithoutBaseFiles([...groups.keys()].filter((key) => !cloneKeys.has(key)));
    for (const [key, members] of groups) {
      if (cloneKeys.has(key)) continue;
      let copy: Pick<VoiceCopy, 'voiceUuid' | 'key' | 'emotions'>;
      try {
        const made = await mintVoiceCopy(key, true, true, undefined, bare.has(key));
        undos.push(made.undo);
        copy = made;
      } catch (e) {
        if (!(e instanceof VoiceFilesMissingError)) throw e;
        if (members.some((i) => hasSlot(next[i]))) continue;
        /* Nobody designed it yet: without a uuid of its own, the first design in one book
           would be written onto the other book's row. */
        const voiceUuid = nanoid();
        undos.push(() => forgetSeparatedVoice(voiceUuid));
        await recordSeparatedVoice(voiceUuid, UNNAMED_OWN_STAMP);
        copy = { voiceUuid, key: `qwen-${voiceUuid}`, emotions: [] };
      }
      for (const i of members) {
        const row = next[i];
        const slot = hasSlot(row) ? normaliseCastCharacter(row).overrideTtsVoices?.qwen ?? undefined : undefined;
        next[i] = onCopy(slot ? withoutQwenSlot(row) : row, slot, copy);
      }
    }
  } catch (e) {
    await undo();
    throw e;
  }
  return { rows: next, undo };
}

/* #6392 — does another character render the base file a design of this row would write? A row
   that follows this one by its link is the same character, so it does not count. */
async function voiceUuidHeldByAnother(
  bookDir: string,
  rows: CastCharacter[],
  row: CastCharacter,
): Promise<boolean> {
  const uuid = row.voiceUuid;
  if (!uuid) return false;
  if (rows.some((o) => o.id !== row.id && o.voiceUuid === uuid)) return true;
  const scan = await scanVoiceHolders(bookDir, row, holdsUuid(uuid));
  /* #6795, #6836 -- a lost cast may hold it, and a waiting book's row does. */
  return scan.heldElsewhere || scan.heldWaiting || !!scan.lostCast || !!scan.unreadableMayHold;
}

/* A slot marked as a clone that has lost its library id. */
const isDamagedClone = (row: CastCharacter): boolean =>
  hasClonedProvenance(row, 'qwen') && !row.overrideTtsVoices?.qwen?.libraryUuid;

const cloneNotCopied = (): RetryableForkError =>
  new RetryableForkError(
    "This character's voice is a My voices file that cannot be copied, so nothing was saved over it. Assign the character a voice again.",
  );

/** Read the row a design is about to start from. A borrowed link (#6243) is dropped from cast.json
    first, so nothing the design does reaches the character it names:
    - with no Qwen slot the `voiceUuid` goes too: an older design can have stamped the source's;
    - with a slot and no uuid the row renders from the file under the borrowed id, so it gets a copy
      of that voice, or loses the slot when there is no such file;
    - with a slot on a uuid another character holds (#6392), likewise; a library slot renders from
      its own file, so only its `voiceUuid` goes.
    A `variant` is added to the voice a row renders, so it leaves a row linked to an earlier book
    that renders the linked voice (no slot, or one on the link's file) as it is (#6283).
    `deferShared`: a design has no result yet. A row on a uuid another character holds is then
    answered without its link and cast.json is left as it is; the landing calls again, which moves
    it (#6392).
    A row whose `voiceUuid` is a My voices entry's (#6456) moves the same way, its link kept: the
    file under it is the entry's. A clone's is never copied, so that design is refused.
   `key`: the voice the design was rendered for. A row on another one was given it meanwhile,
   unless it is on `minted()` (#6897, DesignWatcher.mintedTo), asked once the row is read. */
export async function readRowForDesign(
  bookDir: string,
  characterId: string,
  variant = false,
  deferShared = false,
  key?: string,
  minted?: () => string | undefined,
): Promise<CastCharacter | undefined> {
  const read = async () => {
    const cast = await readCast(bookDir);
    const row = cast?.characters?.find((c) => c.id === characterId);
    const on = row && key ? qwenStorageKey(row, row.id) : key;
    if (on !== key && on !== minted?.()) throw new DesignVoiceChangedError();
    const damagedClone = !!row && isDamagedClone(row);
    const linkedVoice =
      variant &&
      !!(row as BorrowableRow | undefined)?.matchedFrom?.bookId &&
      (!hasSlot(row!) || slotOnLinkFile(row!));
    const borrowed = !!row && !linkedVoice && borrowsVoiceLink(row, cast!.characters);
    const onEntry = await isLibraryVoiceUuidOnRecheck(row?.voiceUuid);
    return { cast, row, borrowed, repair: !!row && !damagedClone && (borrowed || onEntry), onEntry };
  };
  const peek = await read();
  if (!peek.repair) return peek.row;
  return withCastLock(bookDir, async () => {
    const { cast, row, borrowed, repair, onEntry } = await read();
    if (!cast || !row || !repair) return row;
    let next: CastCharacter = borrowed ? withoutVoiceLink(row) : { ...row };
    /* #6283 — a link to an earlier book stays; only the shared id goes. */
    const { matchedFrom, matchFactors, voiceState, linkedVoice } = row as CastCharacter &
      BorrowableRow;
    if (matchedFrom?.bookId) {
      next = { ...next, ...{ matchedFrom, matchFactors, voiceState, linkedVoice } };
    }
    let copy: VoiceCopy | undefined;
    const shared =
      hasSlot(row) && (onEntry || (await voiceUuidHeldByAnother(bookDir, cast.characters, row)));
    if (shared && deferShared) return next;
    if (onEntry && shared && !row.overrideTtsVoices?.qwen?.libraryUuid) {
      const entry = await readEntry(row.voiceUuid!);
      if (!entry || isCloneEntry(entry)) throw cloneNotCopied();
    }
    if (!hasSlot(row) || (shared && row.overrideTtsVoices?.qwen?.libraryUuid)) delete next.voiceUuid;
    else if (shared || slotOnLinkFile(row)) {
      const slot = normaliseCastCharacter(row).overrideTtsVoices!.qwen!;
      try {
        copy = await mintVoiceCopy(qwenStorageKey(row, row.id), !!slot.variants, true);
      } catch (e) {
        if (!(e instanceof VoiceFilesMissingError)) throw e;
      }
      next = withoutQwenSlot(next);
      delete next.voiceUuid;
      if (copy) next = onCopy(next, slot, copy);
    }
    /* #6391 -- a row that left the share ("Only this book") is designed on a copy that only she is on,
       so the voice is her own from now on. Left lent, the next change of the character she follows
       would take the design from her. */
    next = borrowed && copy ? ownValue(next, 'qwen') : keepLent(row, next);
    cast.characters[cast.characters.indexOf(row)] = next;
    try {
      await writeJsonAtomic(castJsonPath(bookDir), cast);
    } catch (e) {
      await copy?.undo();
      throw e;
    }
    return next;
  });
}

/* #6391, step 12b -- a design for a row that plays a voice of her own, over a Qwen slot that came
   through her link and that nobody hears on her. The voice she plays has a head (her, or the
   character she follows); the design is a first design of the head's own Qwen voice, on a new uuid.
   This moves the head, and the rows that have that voice lent, onto it before the design lands, so
   that the other character's row and files are never written. An `emotion` version needs the base
   voice under the new uuid: she gets a copy. `undo` puts the rows back when the design fails.
   Undefined, with nothing written, for every other design. The caller holds the design lock and no
   book-op or cast lock. */
async function splitUnheardQwen(
  writer: { bookDir: string; characterId: string },
  emotion: boolean,
): Promise<{ key: string; undo: () => Promise<void> } | undefined> {
  const plan = await unheardQwenDesign(writer);
  if (!plan) return undefined;
  /* An emotion version needs a base voice, and a render finds no Qwen voice on her to copy. */
  if (emotion && !normaliseCastCharacter(plan.shown).overrideTtsVoices?.qwen) return undefined;
  const confirmed = async (dir: string) => !!(await readBookState(dir))?.castConfirmed;
  /* A book that is not confirmed changes nothing but the designing row, which is then her own. */
  const shared = (await bookCastConfirmedOrRetry(writer.bookDir)) && (await confirmed(plan.head.dir));
  const head = shared ? plan.head : plan.start;
  const lent: RowAt[] = [];
  if (shared) {
    const otherLanguage = await otherLanguageThan(head.dir);
    for (const at of plan.lent) {
      const starting = at.dir === plan.start.dir && at.characterId === plan.start.characterId;
      if (starting || ((await confirmed(at.dir)) && !otherLanguage({}, at.dir))) lent.push(at);
    }
  }
  const targets = [head, ...lent];

  const source = qwenStorageKey(plan.shown, plan.shown.id);
  let voiceUuid: string;
  let forget: () => Promise<void>;
  if (emotion) {
    const copy = await mintVoiceCopy(source, true, true);
    voiceUuid = copy.voiceUuid;
    forget = copy.undo;
  } else {
    voiceUuid = nanoid();
    await recordSeparatedVoice(voiceUuid, UNNAMED_OWN_STAMP);
    forget = () => forgetSeparatedVoice(voiceUuid);
  }
  const key = `qwen-${voiceUuid}`;

  const moved = (row: CastCharacter, isHead: boolean): CastCharacter => {
    const held = normaliseCastCharacter(row);
    let slot: NonNullable<NonNullable<CastCharacter['overrideTtsVoices']>['qwen']> = { name: key };
    if (emotion) {
      const { libraryUuid: _entry, provenance: _from, ...shown } =
        normaliseCastCharacter(plan.shown).overrideTtsVoices!.qwen!;
      slot = withRekeyedVariants(
        { ...held, overrideTtsVoices: { qwen: { ...shown, name: source } } },
        source,
        key,
      ).overrideTtsVoices!.qwen!;
    }
    const next = { ...held, voiceUuid, overrideTtsVoices: { ...held.overrideTtsVoices, qwen: slot } };
    return isHead ? ownValue(next, 'qwen') : lendDesign(keepLent(row, next), voiceUuid, plan.shown);
  };

  const dirs = [...new Set(targets.map((t) => t.dir))];
  const before: Array<{ dir: string; row: CastCharacter }> = [];
  const rewrite = async (change: (row: CastCharacter, dir: string) => CastCharacter) => {
    const done = await withBookOps([...new Set(targets.map((t) => t.bookId))], () =>
      withCastLocks(dirs, async () => {
        for (const dir of dirs) {
          const cast = await readCast(dir);
          if (!cast?.characters) continue;
          const characters = cast.characters.map((c) => change(c, dir));
          await writeJsonAtomic(castJsonPath(dir), { ...cast, characters });
        }
      }),
    );
    if (done === BOOK_GONE) throw new CharacterGoneError('Book no longer exists.');
  };
  const undo = async (): Promise<void> => {
    try {
      await rewrite((c, dir) => {
        const was = before.find((b) => b.dir === dir && b.row.id === c.id);
        return was && c.voiceUuid === voiceUuid ? was.row : c;
      });
      await forget();
    } catch (e) {
      console.error('[qwen-voice] could not put back the rows of a design that failed', e);
    }
  };
  try {
    await rewrite((c, dir) => {
      const at = targets.find((t) => t.dir === dir && t.characterId === c.id);
      if (!at) return c;
      before.push({ dir, row: c });
      return moved(c, at === head);
    });
  } catch (e) {
    await undo();
    throw e;
  }
  return { key, undo };
}

/* #6821 -- an emotion is about to land for a row that speaks through its link: the row takes the
   linked voice, as a cast save would copy it (book-state.ts), so that its neutral lines keep `key`.
   When the landing then fails, the row keeps that copy and sounds the same. Answers the row before
   and after. */
async function storeLinkedVoice(
  bookDir: string,
  characterId: string,
  key: string,
): Promise<{ before: CastCharacter; next: CastCharacter }> {
  return withCastLock(bookDir, async () => {
    const { cast, waiting } = await readPlannedCast(bookDir);
    const at = cast?.characters?.findIndex((c) => c.id === characterId) ?? -1;
    if (!cast || at < 0) throw new CharacterGoneError();
    const before = cast.characters[at];
    const [next] = await hydrateCastReusedVoices(
      [cast.characters[at]],
      createWorkspaceCastLoader({ failClosed: true }),
    );
    const voiced = !!next.overrideTtsVoices?.qwen && !hasMyVoiceQwenSlot(next);
    if (!voiced || qwenStorageKey(next, characterId) !== key) throw new DesignVoiceChangedError();
    const stored = await lentCopy(before, next);
    cast.characters[at] = stored;
    await writeJsonAtomic(waiting ? castReuseCarryoverJsonPath(bookDir) : castJsonPath(bookDir), cast);
    return { before, next: stored };
  });
}

/* #6391 -- `filled`, the row `before` with the voice of the character she follows stored on it:
   what was copied is lent. */
async function lentCopy(before: CastCharacter, filled: CastCharacter): Promise<CastCharacter> {
  const { bookId, characterId } = (before as FollowerRow).matchedFrom ?? {};
  if (!bookId || !characterId) return filled;
  const load = createWorkspaceCastLoader({ failClosed: true });
  const lender = (await load(bookId))?.find((c) => c.id === characterId);
  return markFilled(before, filled, lender?.voiceUuid);
}

/* #6391 -- the designed row `row` once a base design landed on the key `name`. In a confirmed book a
   lent Qwen voice stays lent; where the design moved her to another key (off a My voice), the slot
   takes it in the same write. In an unconfirmed book the design is her own. The same object when
   there is nothing to write. */
function asDesigned<T extends CastCharacter>(row: T, name: string, confirmed: boolean): T {
  if (!confirmed) {
    const mark = (row as { linkedVoice?: LinkedVoice }).linkedVoice;
    return mark?.slots?.qwen || mark?.voiceUuid ? ownValue(row, 'qwen') : row;
  }
  /* A lent uuid with no slot beside it: the mark names the slot the drawer's Save puts there. */
  if (!row.overrideTtsVoices?.qwen && lentUuidOf(row)) return lendDesign(row, row.voiceUuid!);
  if (!lentOf(row).slots.includes('qwen')) return row;
  const held = normaliseCastCharacter(row) as T;
  const { libraryUuid: _entry, provenance: _from, ...slot } = held.overrideTtsVoices!.qwen!;
  if (slot.name === name) return row;
  return carryLent(row, { ...held, overrideTtsVoices: { ...held.overrideTtsVoices, qwen: { ...slot, name } } });
}

/* #6391 -- a Keep may be all the user does: `row`, put on the file `name`, gets its slot name, or she
   would not play it. A row that speaks a ready-made voice with no engine stored is left as it is:
   the slot would move her to Qwen before the Save. A slot that names a voice is not touched. */
function withKeptSlot<T extends CastCharacter>(row: T, name: string, language: string): T {
  const held = normaliseCastCharacter(row) as T;
  const slot = held.overrideTtsVoices?.qwen;
  if (slot?.name || slot?.libraryUuid || hasClonedProvenance(held, 'qwen')) return row;
  const next = { ...held, overrideTtsVoices: { ...held.overrideTtsVoices, qwen: { ...slot, name } } };
  const context = { engine: engineForModelKey(getResolvedTtsModelKey()), language };
  const plays = playingEngine(held, context);
  return plays && playingEngine(next, context) !== plays ? row : next;
}

/* #6391 -- `next`, `before` moved onto a copy of its voice: what was lent stays lent. A row whose
   link went in the move has no mark to carry. */
function keepLent<T extends CastCharacter>(before: CastCharacter, next: T): T {
  return (next as BorrowableRow).matchedFrom ? carryLent(before, next) : next;
}

/* The book folders beside `bookDir`, its own among them. */
const seriesFolderBooks = (bookDir: string): string[] =>
  readdirSync(dirname(resolve(bookDir)), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => join(dirname(resolve(bookDir)), d.name));

/* #7011 -- a design for `writer` is about to land. A linked row with no Qwen slot speaks with her
   source's voice, and would change with it. One in a book of another language than the writer's keeps
   the voice she has now: she takes the slot her link gives her, so the group rule finds her like any
   row on that file. One of the writer's language who speaks through such a row takes it too, to stay on
   the writer's voice. The caller holds no book-op or cast lock. `refuse` as in moveOwnGroup. */
async function keepLinkedVoices(
  writer: VoiceWriter,
  refuse?: (bookIds: string[]) => Promise<boolean>,
): Promise<'refused' | undefined> {
  const keep = async (): Promise<'refused' | undefined> => {
    if (!(await booksOfOtherLanguage(writer.bookDir)).size) return undefined;
    const rows = await readRows(writer.bookDir);
    const self = rows.find((c) => c.id === writer.characterId);
    if (!self) throw new CharacterGoneError();
    /* The voice she speaks with, which may be her source's: her own key is written then, and only who
       speaks through her changes. */
    const spoken = qwenStorageKey(await withLinkedVoice(self), self.id);
    if (!(await exists(qwenVoicePtPath(spoken)))) return undefined;
    const writesSpoken = spoken === qwenStorageKey(self, self.id);
    const scan = await scanVoiceHolders(writer.bookDir, self, (y) => qwenStorageKey(y, y.id) === spoken);
    /* #7007 -- a noted book out of sight may hold a row this step has to keep on her voice. Only in
       a series with another language: `booksOfOtherLanguage` above asked the whole library. */
    if (scan.waitingHidden && (await booksOfOtherLanguage(writer.bookDir, seriesFolderBooks(writer.bookDir))).size)
      throw bookUnreadRefusal('The new voice was not saved', scan.waitingHidden);
    const home = { dir: resolve(writer.bookDir), bookId: writer.bookId, language: scan.language, rows };
    const books = [home, ...scan.books, ...scan.waiting];
    const byId = new Map(books.map((b) => [b.bookId, b]));
    /* A link to a book that waits to be analysed again gives no voice, so there is none to keep. */
    const load = async (id: string) =>
      (scan.waiting.some((b) => b.bookId === id) ? null : (byId.get(id)?.rows ?? null)) as ReuseHydratable[] | null;
    const differs = (b: { language?: string }): boolean => differentLanguage(scan.language, b.language);
    type Speaker = { book: (typeof books)[number]; row: CastCharacter & ReuseHydratable };
    const sourceOf = ({ row }: Speaker): Speaker | undefined => {
      const from = row.matchedFrom;
      const book = from?.bookId ? byId.get(from.bookId) : undefined;
      const source = book?.rows.find((c) => c.id === from!.characterId);
      return source && { book: book!, row: source as Speaker['row'] };
    };
    const keeps: Speaker[] = [];
    for (const book of books) {
      for (const row of book.rows as Array<Speaker['row']>) {
        /* The rows her link leads to, up to the one with the voice. */
        const via: Speaker[] = [];
        for (let at: Speaker | undefined = { book, row }; at && !hasSlot(at.row) && via.length < 8; ) {
          at = sourceOf(at);
          if (at) via.push(at);
        }
        const changes = writesSpoken
          ? differs(book) || via.some((s) => differs(s.book))
          : differs(book) && via.some((s) => s.row.id === self.id && s.book === home);
        if (!via.length || !changes || (book === home && row.id === self.id)) continue;
        const [heard] = await hydrateCastReusedVoices([row], load);
        const voiced = !!heard.overrideTtsVoices?.qwen && !hasMyVoiceQwenSlot(heard);
        if (voiced && qwenStorageKey(heard, heard.id) === spoken) keeps.push({ book, row });
      }
    }
    const unnamed = keeps.find((k) => !k.book.bookId);
    if (unnamed) throw unmovableRefusal(await bookCalled(unnamed.book.dir));
    if (refuse && (await refuse(keeps.map((k) => k.book.bookId!)))) return 'refused';
    for (const { book, row } of keeps) {
      const stepped = await withBookOp(book.bookId!, async ({ bookDir }) => {
        const { before, next } = await storeLinkedVoice(bookDir, row.id, spoken);
        await followMovedHolder({ key: qwenStorageKey(before, row.id), bookId: book.bookId! }, next);
      }).catch((e) => {
        if (!(e instanceof CharacterGoneError)) throw e; // no row, no voice to keep
      });
      if (stepped === BOOK_GONE) throw new HolderBookGoneError();
    }
    return undefined;
  };
  try {
    return await rescanOnce(keep);
  } catch (e) {
    throw moveFailure(e, writer.characterId);
  }
}

/* #6429 -- `row` with its Qwen voice on `copy`: each variant it had that the copy carries. */
export function onCopy(
  row: CastCharacter,
  slot: { variants?: Partial<Record<Exclude<Emotion, 'neutral'>, unknown>> } | undefined,
  copy: Pick<VoiceCopy, 'voiceUuid' | 'key' | 'emotions'>,
): CastCharacter {
  const next: CastCharacter = { ...row, voiceUuid: copy.voiceUuid };
  if (!slot) return next;
  const kept = copy.emotions.filter((e) => slot.variants?.[e as Exclude<Emotion, 'neutral'>]);
  const variants = Object.fromEntries(kept.map((e) => [e, { name: `${copy.key}__${e}` }]));
  next.overrideTtsVoices = {
    ...next.overrideTtsVoices,
    qwen: { name: copy.key, ...(kept.length ? { variants } : {}) },
  };
  return next;
}

/* #6429 -- a member of a moved group on the group's copy. `root`: the row the others follow,
   whose borrowed link goes; a follower points its link id at that row. A left-behind group
   (#6597) has no root: each member keeps its link id and its link. With no copy (there was no
   file to copy) the row gives the voice up. */
function movedMember(
  row: CastCharacter,
  copy: Pick<VoiceCopy, 'voiceUuid' | 'key' | 'emotions'> | undefined,
  root?: { id: string; isRoot: boolean; borrowedId: string | undefined },
): CastCharacter {
  const { matchedFrom, matchFactors, voiceState, linkedVoice } = row as CastCharacter &
    BorrowableRow;
  let next: CastCharacter = { ...row };
  if (root && (root.isRoot || (root.borrowedId && row.voiceId === root.borrowedId))) {
    next = withoutVoiceLink(next);
    /* A link to an earlier book stays; only the shared id goes. */
    if (matchedFrom?.bookId) {
      next = { ...next, ...{ matchedFrom, matchFactors, voiceState, linkedVoice } };
    }
    if (!root.isRoot && row.id !== root.id) next.voiceId = root.id;
    /* #6391 — a mark on the root's own id is no share: it is all that protects a kept voice. */
    if (root.isRoot && row.ownVoiceId === row.id && row.voiceId === row.id) {
      next.voiceId = row.id;
      next.ownVoiceId = row.id;
    }
  }
  delete next.voiceUuid;
  if (row.overrideTtsVoices?.qwen?.libraryUuid) return next;
  const slot = hasSlot(row) ? (normaliseCastCharacter(row).overrideTtsVoices!.qwen ?? undefined) : undefined;
  next = withoutQwenSlot(next);
  return copy ? onCopy(next, slot, copy) : next;
}

/* #6429 -- what a moved row has under way follows it: its waiting preview, and a base design in
   flight. A variant in flight was rendered against the key it left, so it is discarded. */
async function followMovedHolder(from: { key: string; bookId: string }, row: CastCharacter): Promise<void> {
  const key = qwenStorageKey(row, row.id);
  const watcher = designWatchers.get(watchTag(from.bookId, row.id));
  if (watcher?.key === from.key) {
    watcher.movedTo = key;
    if (!watcher.variant) {
      watcher.key = key;
      watcher.linkId = row.voiceId ?? row.id;
    }
  }
  await notePreviewRowMoved(from.key, key, from.bookId, row.id);
}

/* #6429, #6702 -- is `uuid` this book's own mint, in a book whose cast is still not confirmed?
   Later books are given a voice only from a confirmed book, so one that cannot be read is no
   reason to refuse a write to it. After Confirm it may be on the voice, and on a "Don't reuse"
   one too: the books that follow a character moved with it, and a hand link can put the one she
   was separated from on it. */
async function ownsUnconfirmedUuid(bookDir: string, uuid: string | null | undefined): Promise<boolean> {
  if (!uuid || (await bookCastConfirmedOrRetry(bookDir))) return false;
  const stamp = await readBookOwnStamp(bookDir);
  return !!stamp && (await isOwnSeparatedVoice(uuid, stamp));
}

interface VoiceWriter {
  bookId: string;
  bookDir: string;
  characterId: string;
  /** Set when the write is an emotion variant: it writes that variant's file, not the base. */
  emotion?: string;
  /** #6601: a base design that moves off a voice a broken book may be on. */
  moveOffUnreadable?: boolean;
}

/* #6429 -- the title of a book of the series that cannot be read and may be on `key`, when the
   write by `writer` to `key` would overwrite a voice. */
async function unreadableBookOn(writer: VoiceWriter, key: string, lost?: string): Promise<string | null> {
  const self = (await readRows(writer.bookDir)).find((c) => c.id === writer.characterId);
  if (!self) throw new CharacterGoneError(); // #6665 -- not "no book is in the way"
  if (!(await exists(writtenPt(writer, key)))) return null;
  if (!writer.moveOffUnreadable && (await ownsUnconfirmedUuid(writer.bookDir, self.voiceUuid))) return null;
  /* #6665 -- `lost`: what the caller's scan could not see, even if it can be seen now. */
  return lost ?? unreadableSeriesBook(writer.bookDir, (y) => qwenStorageKey(y, y.id) === key);
}

/* The file a write by `writer` to `key` puts its bytes in. */
const writtenPt = (writer: VoiceWriter, key: string): string =>
  qwenVoicePtPath(writer.emotion ? `${key}__${writer.emotion}` : key);

/* #6429 -- a member of a group is no longer where the scan read it: its book was renamed. */
class HolderBookGoneError extends Error {}

/* Read the library once more and move it at its new place; a second miss refuses the write. */
const rescanOnce = <T>(run: () => Promise<T>): Promise<T> =>
  run().catch((e) => {
    if (e instanceof HolderBookGoneError) return run();
    throw e;
  });

/* #6665 -- no cast only when cast.json is missing at two looks: a row not found stops a move
   that a later, rechecked look at its voice file would have called for. */
const readCast = (dir: string) => onRecheck(() => readJson<CastFile>(castJsonPath(dir)));
const readRows = async (dir: string): Promise<CastCharacter[]> => (await readCast(dir))?.characters ?? [];

const NOT_SEPARATED = 'The voice was not separated';

/* #6429 -- a book of the series that cannot be read may hold `key`, which already has a voice. */
async function refuseIfSeriesUnreadable(writer: VoiceWriter, key: string, lost?: string): Promise<void> {
  const book = await unreadableBookOn(writer, key, lost);
  if (!book) return;
  throw bookUnreadRefusal('The new voice was not saved', book);
}

/* #7007 -- a design or Keep over a voice that exists is refused while a book of the series may be
   waiting to get it back, also where the row would first move to a voice of its own. A voice this
   unconfirmed book made for itself is nobody else's. */
async function refuseOverHiddenWaiting(
  bookDir: string,
  self: CastCharacter,
  scan: Pick<VoiceScan, 'waitingHidden'>,
): Promise<void> {
  if (!scan.waitingHidden) return;
  if (!(await exists(qwenVoicePtPath(qwenStorageKey(self, self.id))))) return;
  if (await ownsUnconfirmedUuid(bookDir, self.voiceUuid)) return;
  throw bookUnreadRefusal('The new voice was not saved', scan.waitingHidden);
}

/* #6429 -- a row with a voice of its own on `key` sits in a book that cannot be written. */
async function refuseIfHolderUnmovable(
  writer: VoiceWriter,
  key: string,
  seen?: Awaited<ReturnType<typeof scanVoiceHolders>>,
): Promise<void> {
  if (!(await exists(writtenPt(writer, key)))) return;
  const book = await unmovableHolderBook(writer.bookDir, (y) => qwenStorageKey(y, y.id) === key, seen);
  if (book) throw unmovableRefusal(book);
}

const unmovableRefusal = (book: string): RetryableForkError =>
  new RetryableForkError(
    `The new voice was not saved: the book "${book}" has no book id, so the character in it that uses this voice cannot be kept apart. ` +
      "Move that book's folder out of the library, then design again.",
  );

/* #6665 -- refuse on what one read of the library could not account for, before anything returns
   early or writes: a row on `key` in a book that cannot be written, a book with no cast, or a
   book whose state.json did not read. */
async function refuseOnScan(
  writer: VoiceWriter,
  key: string,
  scan: Awaited<ReturnType<typeof scanVoiceHolders>>,
): Promise<void> {
  await refuseIfHolderUnmovable(writer, key, scan);
  await refuseOnMissed(writer, key, scan);
}

/* The part of refuseOnScan about what the scan could not see: it holds before Confirm too. */
async function refuseOnMissed(
  writer: VoiceWriter,
  key: string,
  scan: Awaited<ReturnType<typeof scanVoiceHolders>>,
): Promise<void> {
  const books = [...scan.books, ...scan.waiting];
  const missed = scan.lostCast ?? (await halfReadBook(writer.bookDir, books, (y) => qwenStorageKey(y, y.id) === key));
  if (missed) await refuseIfSeriesUnreadable(writer, key, missed);
}

/* #6429 -- does `self` leave its key on its own (a borrowed link, a My voices uuid, a "Don't
   reuse" separation)? It then writes a copy, unless it is one of a group. */
async function leavesItsKey(bookDir: string, self: CastCharacter, rows: CastCharacter[]): Promise<boolean> {
  return (
    borrowsVoiceLink(self, rows) ||
    (await isLibraryVoiceUuidOnRecheck(self.voiceUuid)) ||
    (await needsDesignSeparation(bookDir, self as MarkedCharacter))
  );
}

/* #6429 -- the groups around `writer`'s key, from one read of the library. */
async function planGroups(writer: VoiceWriter, leaving = false) {
  const self = (await readRows(writer.bookDir)).find((c) => c.id === writer.characterId);
  if (!self) throw new CharacterGoneError();
  const scan = await scanVoiceHolders(writer.bookDir, self, (y) => hasOwnMark(y));
  await refuseOverHiddenWaiting(writer.bookDir, self, scan); // #7007
  const books = [...scan.books, ...scan.waiting];
  const plan = await planVoiceGroups(
    writer.bookDir,
    writer.characterId,
    books,
    readCopyRecord,
    leaving,
    scan.unreadableBookIds,
    writer.bookId,
    scan.histories,
  );
  return { scan, plan };
}

/* #6735 -- the rows of a book the plan saw, for a move. A cast not found now is hidden: her row is
   not passed over, and an old carryover is not read or written in its place. The book is read once
   more, not the library: a new scan stops for no hidden book of another series, and takes one
   whose waiting rows are not found for a book never analysed. */
async function readPlannedCast(dir: string) {
  const read = () =>
    readHeldCast<CastFile>(dir).catch(async (e) => {
      if (!(e instanceof WaitingVoicesHiddenError)) throw e; // #7007
      throw bookUnreadRefusal('The new voice was not saved', await bookCalled(dir));
    });
  const isHidden = async ({ absent, cast }: Awaited<ReturnType<typeof read>>) =>
    absent && (await exists(dir)) && (!cast || (await plannedCastIsHidden(dir)));
  let held = await read();
  if (await isHidden(held)) held = await read();
  if (await isHidden(held)) {
    throw bookUnreadRefusal('The new voice was not saved', await bookCalled(dir));
  }
  return held;
}

/* #6665 -- one read says both whether the book is there and whether it has the group's root row,
   from the file its rows are in now (#6597, readPlannedCast). */
async function groupRootRow(m: VoiceGroup['members'][number]): Promise<CastCharacter | undefined> {
  const { cast } = await readPlannedCast(m.dir);
  if (!cast) throw new HolderBookGoneError();
  return (cast.characters ?? []).find((c) => c.id === m.characterId);
}

/* #6429 -- move a group onto one copy of its voice, one book-op step per row, the followers before
   the row they follow. A step that fails leaves the rows already moved on the copy and the rest
   where they were, all sounding as before; the next write finds the copy and finishes the move.
   `keep`: the writer's own group, which stays one voice even with no file to copy. */
async function moveVoiceGroup(group: VoiceGroup, keep: boolean): Promise<void> {
  /* A left-behind group (#6597) has no root: `first` is only its nearest member. */
  const first = group.members[0];
  const root = group.departed ? undefined : first;
  const rootRow = await groupRootRow(first);
  if (root && (!rootRow || !hasOwnMark(rootRow) || qwenStorageKey(rootRow, rootRow.id) !== group.key)) return;
  const copyFor = group.departed ?? groupRootId(first.bookId, first.characterId);
  let copy: VoiceCopy | undefined;
  if (group.movedTo) {
    const key = group.movedTo;
    const found = await Promise.all(VARIANT_EMOTIONS.map((e) => exists(qwenVoicePtPath(`${key}__${e}`))));
    const present = VARIANT_EMOTIONS.filter((_, i) => found[i]);
    copy = { voiceUuid: key.slice('qwen-'.length), key, emotions: present, undo: async () => {} };
  } else {
    try {
      copy = await (keep ? mintGroupCopy(group.key, copyFor) : mintVoiceCopy(group.key, true, true, copyFor));
      /* #6712 -- a left-behind group's copy of a "Don't reuse" voice stays one, and is still her:
         the record is what lets the next re-voice give it the new voice. #7011 -- not the rows of
         another language: they keep a voice apart, so theirs records no voice it left. */
      const uuid = group.key.slice('qwen-'.length);
      if (group.departed && isDeclineSeparatedVoiceSync(uuid, false)) {
        const left = isLanguageGroup(group) ? undefined : [group.key, ...readSplitFromSync(uuid)];
        await markDeclineSeparatedVoice(copy.voiceUuid, left);
      } else if (!keep && isLanguageGroup(group) && !(await onRecheck(() => isSeparatedVoice(uuid)))) {
        /* #7011 -- the rows of a language are kept apart from nobody else: their copy is an ordinary
           voice when the one they leave is. Before any row is on it, so no mark of a user is lost. */
        await forgetSeparatedVoice(copy.voiceUuid);
      }
    } catch (e) {
      if (!(e instanceof VoiceFilesMissingError)) {
        await copy?.undo();
        throw e;
      }
    }
  }
  let written = false;
  /* A row ended up on the copy. One found by an earlier move (`movedTo`) has a no-op undo. */
  let adopted = false;
  try {
    await writeMembers(
      group.members,
      root,
      (row, isRoot, m) =>
        qwenStorageKey(row, row.id) === group.key &&
        (isRoot ? hasOwnMark(row) : m.unlinked || !!(row as BorrowableRow).matchedFrom?.bookId),
      (row, isRoot) => movedMember(row, copy, root && { id: root.characterId, isRoot, borrowedId: rootRow!.voiceId }),
      (next) => {
        written = true;
        adopted ||= next.voiceUuid === copy?.voiceUuid;
      },
      keep,
    );
  } catch (e) {
    if (!written) await copy?.undo();
    throw e;
  }
  /* The key is this call's own mint, so no other row or book can be on it. */
  if (!adopted) await copy?.undo();
  /* Every member is written. A move that threw keeps the record, for the next write. */
  else if (copy) await closeCopyRecord(copy.key);
}

const closeCopyRecord = (key: string): Promise<void> =>
  clearCopiedFor(key).catch((e) =>
    console.error('[qwen-voice] could not close the copy record of a finished move', e),
  );

/* The copy a group that stays one voice moves to, even with no file to copy. */
async function mintGroupCopy(key: string, groupRoot: string | undefined): Promise<VoiceCopy> {
  try {
    return await mintVoiceCopy(key, true, true, groupRoot);
  } catch (e) {
    if (!(e instanceof VoiceFilesMissingError)) throw e;
    const voiceUuid = nanoid();
    await recordSeparatedVoice(voiceUuid, UNNAMED_OWN_STAMP);
    return { voiceUuid, key: `qwen-${voiceUuid}`, emotions: [], undo: () => forgetSeparatedVoice(voiceUuid) };
  }
}

/* Write `to` over each member that `moves` still accepts under its lock, one book-op step per row,
   the farthest follower first. `root`: the member the others follow; a left-behind group (#6597)
   has none. A row that waits to be analysed again is written in the reuse carryover.
   `rootOwns` (#6391): a design for the group is why it moves, so the voice is the root's own from now
   on. Left lent, the next change of the character she follows would take the design from her. */
async function writeMembers(
  members: GroupMember[],
  root: GroupMember | undefined,
  moves: (row: CastCharacter, isRoot: boolean, member: GroupMember) => boolean,
  to: (row: CastCharacter, isRoot: boolean) => CastCharacter,
  onWritten: (next: CastCharacter) => void,
  rootOwns = false,
): Promise<void> {
  for (const m of [...members].reverse()) {
    const isRoot = m === root;
    const stepped = await withBookOp(m.bookId, async ({ bookDir }) =>
      withCastLock(bookDir, async () => {
        /* #6597 -- chosen under the lock: an analysis may have written cast.json since the plan. */
        const { cast, waiting } = await readPlannedCast(bookDir);
        const row = cast?.characters?.find((c) => c.id === m.characterId);
        /* #6665 -- no cast is a book that went missing, not a row to pass over. */
        if (!cast) throw new HolderBookGoneError();
        if (!row || !moves(row, isRoot, m)) return;
        const moved = to(row, isRoot);
        const next = isRoot && rootOwns ? ownValue(moved, 'qwen') : keepLent(row, moved);
        cast.characters[cast.characters.indexOf(row)] = next;
        if (waiting) await writeJsonAtomic(castReuseCarryoverJsonPath(bookDir), cast);
        else await writeJsonAtomic(castJsonPath(bookDir), cast);
        onWritten(next);
        await followMovedHolder({ key: qwenStorageKey(row, row.id), bookId: m.bookId }, next);
      }),
    );
    if (stepped === BOOK_GONE) throw new HolderBookGoneError();
  }
}

/* #6429 -- what a failed move answers: its own sentence, or a fixed one. */
function moveFailure(e: unknown, key: string): unknown {
  if (e instanceof RetryableForkError || e instanceof ScanBlindError || isLockAcquisitionTimeout(e)) return e;
  if (e instanceof CharacterGoneError) return e;
  console.error(`[qwen-voice] could not move the rows on ${key} onto copies`, e);
  return new RetryableForkError(
    "Another character's voice could not be kept apart, so the new voice was not saved. Try again.",
  );
}

/* #6712 -- the rows on `writer`'s recorded "Don't reuse" voice that follow it through a book that
   cannot be read, so the scan found no chain to them. Everyone on such a voice is one character. */
function cutOffRows(writer: VoiceWriter, self: CastCharacter, scan: VoiceScan, holds: VoiceHolds): LinkFollower[] {
  if (!self.voiceUuid || !isDeclineSeparatedVoiceSync(self.voiceUuid, false)) return [];
  const known = new Set([writer.bookId, ...scan.books.map((b) => b.bookId)]);
  const out: LinkFollower[] = [];
  for (let found = -1; found < out.length; ) {
    found = out.length;
    for (const { dir, bookId, rows } of scan.books) {
      for (const y of rows as MarkedCharacter[]) {
        const from = y.matchedFrom?.bookId;
        if (!bookId || !from || !holds(y) || hasOwnMark(y)) continue;
        if (known.has(from) && !out.some((f) => f.bookId === from)) continue;
        if (out.some((f) => f.bookId === bookId && f.characterId === y.id)) continue;
        /* A writer that declined this book separates instead, and never asks here. */
        if (declinesVoice(y, writer)) continue;
        if (notLinkedToPair(y, writer.bookId, writer.characterId) || notLinkedToPair(self, bookId, y.id)) continue;
        out.push({ dir, bookId, characterId: y.id });
      }
    }
  }
  return out;
}

/* #6712 -- the voices of `rows` the app split from one of `keys` before: a move that stopped half
   way left some of the character's rows there. */
function splitSiblings(keys: string[], rows: CastCharacter[]): string[] {
  const uuids = new Set(rows.map((y) => y.voiceUuid).filter((u): u is string => !!u));
  return [...uuids].filter((u) => readSplitFromSync(u).some((k) => keys.includes(k))).map((u) => `qwen-${u}`);
}

/* #6601 -- a base design from the re-voice window: when a book of the series that cannot be read
   may be on `key`, the row and the rows that follow it take a copy first and the design writes
   that, so the file the broken book may use is never written, whatever voice the row has. The
   whole group of a row with a voice of its own goes along. A "Don't reuse" voice stays one on the
   copy, and a row that would be separated from the voice it declined takes the copy instead, as
   the separation refuses while a book cannot be read. Answers false when the row has no reason to
   leave. Followers go first, one book-op step each, so a step that fails leaves every row sounding
   as before. In a book whose cast is not `confirmed` the row goes alone, and its copy records no
   voice it left: what is designed there is hers alone. The caller holds no book-op or cast lock. */
async function leaveUnreadableKey(writer: VoiceWriter, key: string, confirmed: boolean): Promise<boolean> {
  /* Kept for the second read of the library, when a book was renamed under the first. */
  let copy: VoiceCopy | undefined;
  let written = false;
  try {
    return await rescanOnce(async () => {
      const rows = await readRows(writer.bookDir);
      const self = rows.find((c) => c.id === writer.characterId);
      if (!self) throw new CharacterGoneError(); // #6665
      if (![key, copy?.key].includes(qwenStorageKey(self, self.id))) return false;
      const blocked = !!copy || !!(await unreadableBookOn(writer, key));
      if (!blocked && !hasDeclineMarker(self)) return false;
      const holds: VoiceHolds = (y) => [key, copy?.key].includes(qwenStorageKey(y, y.id));
      const scan = await scanVoiceHolders(writer.bookDir, self, holds);
      await refuseOverHiddenWaiting(writer.bookDir, self, scan); // #7007
      const separates = mustSeparateOnDesign(self as MarkedCharacter, scan);
      if (!blocked && !(separates && scan.chainUnreadable)) return false;
      /* A My voices uuid's file is the entry's, a clone's among them: readRowForDesign alone
         decides whether it is copied. */
      if (await isLibraryVoiceUuidOnRecheck(self.voiceUuid)) return true;
      if (isDamagedClone(self)) throw cloneNotCopied();
      const own = confirmed ? (await planGroups(writer)).plan.own : undefined;
      const me = { dir: writer.bookDir, bookId: writer.bookId, characterId: writer.characterId };
      const followers = [...scan.followers, ...(separates ? [] : cutOffRows(writer, self, scan, holds))];
      /* #7011 -- a follower in another language stays on the voice the row leaves. */
      const stays = new Set(scan.books.filter((b) => differentLanguage(scan.language, b.language)).map((b) => b.bookId));
      const members: GroupMember[] = own?.members ?? [
        me,
        ...(confirmed ? followers.filter((f) => !stays.has(f.bookId)) : []),
      ];
      const first = members[0];
      const root = own?.departed ? undefined : first;
      const rootRows = (await readPlannedCast(first.dir)).cast?.characters ?? [];
      const rootRow = rootRows.find((c) => c.id === first.characterId);
      if (!rootRow) throw new HolderBookGoneError();
      if (!copy) {
        const uuid = self.voiceUuid;
        const everyone = [...rows, ...scan.books.flatMap((b) => b.rows)] as MarkedCharacter[];
        const decliners = declinerUuidsOf(everyone);
        const declined = separates || (!!uuid && isDeclineSeparatedVoiceSync(uuid, decliners.has(uuid)));
        copy = await mintGroupCopy(key, own && (own.departed ?? groupRootId(first.bookId, first.characterId)));
        /* #6712 -- the rows left on the old keys are still her, so the next re-voice finds them. */
        const from = [key, own?.key, own?.movedTo, ...readSplitFromSync(uuid)].filter((k): k is string => !!k);
        const splitFrom = confirmed ? [...new Set([...from, ...splitSiblings(from, everyone)])] : undefined;
        if (declined) await markDeclineSeparatedVoice(copy.voiceUuid, splitFrom);
      }
      const to = copy;
      /* A row on a voice it only borrows gives the link up, and its followers with it. */
      const dropsLink = !!root && borrowsVoiceLink(rootRow, rootRows);
      const keys = [key, own?.key, own?.movedTo];
      await writeMembers(
        members,
        root,
        (row) => keys.includes(qwenStorageKey(row, row.id)) && !isDamagedClone(row),
        (row, isRoot) => {
          const next = movedMember(
            row,
            to,
            root && {
              id: root.characterId,
              isRoot: isRoot && dropsLink,
              borrowedId: dropsLink ? rootRow.voiceId : undefined,
            },
          );
          /* A slot on a My voice keeps playing that; the design writes the uuid's own file, and
             the slot records it, so the rows moved with this one still count as following it. */
          const qwen = next.overrideTtsVoices?.qwen;
          if (!qwen?.libraryUuid) return { ...next, voiceUuid: to.voiceUuid };
          return {
            ...next,
            voiceUuid: to.voiceUuid,
            overrideTtsVoices: {
              ...next.overrideTtsVoices,
              qwen: { ...qwen, designUuid: to.voiceUuid },
            },
          };
        },
        () => (written = true),
      );
      /* Every row was given another voice meanwhile. */
      if (!written) await to.undo();
      else if (own) await closeCopyRecord(to.key);
      return true;
    });
  } catch (e) {
    if (!written) await copy?.undo();
    throw moveFailure(e, key);
  }
}

/* #6429 -- `writer` is one of a group (a row with a voice of its own and the rows that follow it).
   When a row outside the group renders the same file, the whole group moves to a copy first, so
   the write reaches every one of them and nobody else. With nobody outside, the file is written in
   place. The caller holds no book-op or cast lock. `refuse` (a repaired book) answers true to stop
   before anything is written. */
async function moveOwnGroup(
  writer: VoiceWriter,
  key: string,
  refuse?: (bookIds: string[]) => Promise<boolean>,
): Promise<'refused' | undefined> {
  try {
    return await rescanOnce(async () => {
      const rows = await readRows(writer.bookDir);
      const self = rows.find((c) => c.id === writer.characterId);
      if (!self) throw new CharacterGoneError(); // #6665
      const { scan, plan } = await planGroups(writer);
      const own = plan.own;
      if (own || !(await leavesItsKey(writer.bookDir, self, rows))) await refuseOnScan(writer, key, scan);
      if (!own) return undefined;
      const rootRow = await groupRootRow(own.members[0]);
      if (!rootRow) return undefined;
      /* A voice with no uuid is under a borrowed name: the row leaves it in any case. */
      /* #6597 -- a left-behind group with no uuid and nobody else on the file is not moved: the mint
         gives it its uuid, so two designs of one link at the same time end on one (#4072). */
      const unnamed = !rootRow.voiceUuid && !own.departed;
      if (!(own.heldOutside || own.movedTo || unnamed || scan.unreadableMayHold)) return undefined;
      await refuseIfSeriesUnreadable(writer, key, scan.lostCast);
      if (refuse && (await refuse(own.members.map((m) => m.bookId)))) return 'refused' as const;
      await moveVoiceGroup(own, true);
      return undefined;
    });
  } catch (e) {
    throw moveFailure(e, key);
  }
}

/* #6429 -- `key` is about to be written for `writer`. Each group that left its voice and still
   renders from it moves to a copy of its own first. `leaving`: the writer is about to leave
   `key` for a copy (a "Don't reuse" separation), which takes the rows on its link id in its book
   along: each group with a row there moves first, whole, and nothing is refused for a book the
   writer will not write. The caller holds no book-op or cast
   lock. Otherwise a row that cannot be moved, or a series book that cannot be read while the file
   already exists, refuses the write. `refuse` as in moveOwnGroup. `minted`: the design's own uuid
   step made `key`, so both refusals were asked on the key before it, ahead of the render. */
async function moveOwnVoiceHolders(
  writer: VoiceWriter,
  key: string,
  opts: { leaving?: boolean; minted?: boolean; refuse?: (bookIds: string[]) => Promise<boolean> } = {},
): Promise<'refused' | undefined> {
  const move = async (): Promise<'refused' | undefined> => {
    /* #6597 -- before Confirm no group moves: nobody else is on the file she writes
       (isolateUnconfirmedRow). #6665 -- that rests on the scan having seen everybody, so what it
       could not see still refuses. */
    const confirmed = await bookCastConfirmedOrRetry(writer.bookDir);
    if (!confirmed && (opts.leaving || opts.minted)) return undefined;
    const { scan, plan } = await planGroups(writer, opts.leaving);
    if (!confirmed) {
      await refuseOnMissed(writer, key, scan);
      return undefined;
    }
    let groups: VoiceGroup[] = plan.holders;
    if (opts.leaving) {
      groups = groups.filter((g) => g.members.some((m) => resolve(m.dir) === resolve(writer.bookDir)));
    } else {
      /* One of a group itself: moveOwnGroup has done what it needs. */
      if (plan.own) return undefined;
      if (!opts.minted) {
        await refuseOnScan(writer, key, scan);
        await refuseIfSeriesUnreadable(writer, key, scan.lostCast);
      }
    }
    const bookIds = groups.flatMap((g) => g.members.map((m) => m.bookId));
    if (opts.refuse && (await opts.refuse(bookIds))) return 'refused';
    for (const group of groups) await moveVoiceGroup(group, false);
    return undefined;
  };
  try {
    return await rescanOnce(move);
  } catch (e) {
    throw moveFailure(e, key);
  }
}

/* #6597 -- asked again under the lock that writes `key`: a link or a copy made since the groups
   were moved left a row that would lose its voice. Before Confirm the question is the isolation's:
   is anybody on the file who does not change with her? With no file at `key` there is none to lose, and
   nothing a move could copy. */
async function refuseIfGroupAppeared(writer: VoiceWriter, key: string): Promise<void> {
  try {
    if (!(await exists(qwenVoicePtPath(key)))) return;
    if (!(await bookCastConfirmedOrRetry(writer.bookDir))) {
      const row = (await readRows(writer.bookDir)).find((c) => c.id === writer.characterId);
      if (!row) return;
      const scan = await scanVoiceHolders(writer.bookDir, row, voiceHeldBy(row));
      if (await mustIsolateUnconfirmed(row, scan, writer.bookDir)) throw new DesignVoiceChangedError();
      return;
    }
    const { plan } = await planGroups(writer);
    if (plan.holders.length || plan.own?.heldOutside) throw new DesignVoiceChangedError();
  } catch (e) {
    throw moveFailure(e, key);
  }
}

/* #6429 -- before a render: refuse a design whose landing would be refused because a series book
   cannot be read. A row that leaves the key on its own (a borrowed link, a My voices uuid) writes
   a copy of its own unless it is one of a group. `moveOffUnreadable` (#6601): the landing moves
   the row off an unreadable book's key instead of being refused; only a damaged clone stays. */
async function refuseDesignIfSeriesUnreadable(writer: VoiceWriter, key: string): Promise<void> {
  const rows = await readRows(writer.bookDir);
  const self = rows.find((c) => c.id === writer.characterId);
  if (!self || !(await exists(writtenPt(writer, key)))) return;
  if (writer.moveOffUnreadable && (await unreadableBookOn(writer, key))) {
    if (isDamagedClone(self)) throw cloneNotCopied();
    return;
  }
  const holds: Parameters<typeof unreadableSeriesBook>[1] = (y) => qwenStorageKey(y, y.id) === key;
  if (
    !(await unreadableSeriesBook(writer.bookDir, holds)) &&
    !(await unmovableHolderBook(writer.bookDir, holds))
  )
    return;
  if (!(await bookCastConfirmedOrRetry(writer.bookDir))) return;
  if ((await leavesItsKey(writer.bookDir, self, rows)) && !(await planGroups(writer)).plan.own) return;
  await refuseIfHolderUnmovable(writer, key);
  await refuseIfSeriesUnreadable(writer, key);
}

/* #6429 -- a clone gate that could not read the series failed with `error`: when the book in its
   way is one this design would be refused for, answer that sentence, which names it. */
export async function nameUnreadableSeriesBook(writer: VoiceWriter, error: unknown): Promise<never> {
  const self = (await readRows(writer.bookDir)).find((c) => c.id === writer.characterId);
  if (self) await refuseDesignIfSeriesUnreadable(writer, qwenStorageKey(self, self.id));
  throw error;
}

/* #4037 — point a stamped row's stored variant names at the new key. The slot's own
   name follows the same rule (#4067's rule for a separation): a name on the legacy
   key becomes `<to>`, and a library slot's name is kept. Every caller re-keys only
   after the base was copied to `<to>`. */
function withRekeyedVariants(c: CastCharacter, from: string, to: string): CastCharacter {
  const slot = c.overrideTtsVoices?.qwen;
  if (!slot) return c;
  const qwen = slot.name === from && !slot.libraryUuid ? { ...slot, name: to } : slot;
  if (!qwen.variants) {
    return qwen === slot ? c : { ...c, overrideTtsVoices: { ...c.overrideTtsVoices, qwen } };
  }
  const variants = Object.fromEntries(
    Object.entries(qwen.variants).map(([e, v]) => [
      e,
      v && v.name.startsWith(`${from}__`) ? { ...v, name: `${to}${v.name.slice(from.length)}` } : v,
    ]),
  );
  return { ...c, overrideTtsVoices: { ...c.overrideTtsVoices, qwen: { ...qwen, variants } } };
}

/* #4037 (PR #4052 review, P1-2 / P2-1 / Q1) — the series mint copies the variant
   families once, up front, but stamps each book later, under that book's cast
   lock; a variant landing on another book of the series (its own locks only) can
   fall in between. So each stamp first makes `qwen-<uuid>__<emotion>` hold what the
   legacy name holds at that moment, for every slot the fresh row names on the
   legacy key. `prints` is what the mint itself wrote at each new-key file (sha256),
   which is the only thing it may overwrite: a new-key family whose files differ
   from it was designed by someone else, and stands. A source member that is absent
   is never a delete (a slot's files outlive it, #4026), so it is skipped and a
   copy is never removed. A landing straddling the copy (#4040's moveStaged renames
   .pt, then .json, then .wav) can leave a mixed family (new .pt beside the old
   .json); accepted: render reads only the .pt and the json's language, and a later
   base redesign retires the copies. Each member is staged next to its destination and renamed into
   place only once the whole family is staged, so a failed copy leaves the earlier
   copy whole. Synchronous: it runs inside forEachMatchingCastCharacter's `mutate`, and
   no other JS interleaves between the check and the copy. Every file it creates
   joins `copied`, for the caller's rollback. The json is copied as is, so the
   variant's `baseRev` (#4040) still names the base it was designed against. */
const VARIANT_MEMBERS = ['.pt', '.json', '__master.wav', '__1.7b.pt'];
/* Bounded synchronous retry of a transient rename failure (an AV / indexer scan, or
   the sidecar holding the destination open on Windows): the same codes and first
   backoffs as renameWithRetry, which is async and cannot run inside the mutate. */
function renameSyncWithRetry(src: string, dest: string): void {
  const delays = RENAME_RETRY_DELAYS_MS.slice(0, 3);
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(src, dest);
      return;
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (!code || !RETRYABLE_CODES.has(code) || attempt === delays.length) throw e;
      sleepSync(delays[attempt]);
    }
  }
}
const fileSha = (path: string): string | null => {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
};
function recordMintPrints(prints: Map<string, string | null>, files: string[]): void {
  for (const f of files) prints.set(f, shaOnRecheck(f));
}
function refreshVariantCopies(
  c: CastCharacter,
  oldKey: string,
  newKey: string,
  prints: Map<string, string | null>,
  copied: string[],
): void {
  const dir = dirname(qwenVoicePtPath(oldKey));
  for (const v of Object.values(c.overrideTtsVoices?.qwen?.variants ?? {})) {
    const emotion = v?.name.startsWith(`${oldKey}__`) ? v.name.slice(oldKey.length + 2) : undefined;
    if (!emotion || !(VARIANT_EMOTIONS as readonly string[]).includes(emotion)) continue;
    const members = VARIANT_MEMBERS.map((s) => ({
      src: join(dir, `${oldKey}__${emotion}${s}`),
      dest: join(dir, `${newKey}__${emotion}${s}`),
    }));
    let lost = false;
    const changed = (): boolean =>
      members.some((m) => {
        const src = fileSha(m.src);
        if (src === null && prints.get(m.dest)) lost = true;
        return src !== null && src !== (prints.get(m.dest) ?? null);
      });
    if (!changed()) {
      /* #6677 -- a source the mint copied and that reads as absent now gets a second look */
      if (!lost) continue;
      sleepSync(ABSENT_RECHECK_MS);
      if (!changed()) continue;
    }
    const found = members.map((m) => fileSha(m.dest));
    if (found.includes(null)) sleepSync(ABSENT_RECHECK_MS); // #6677
    if (members.some((m, i) => (found[i] ?? fileSha(m.dest)) !== (prints.get(m.dest) ?? null))) continue; // not the mint's
    for (const r of replaceFamilyMembers(members)) {
      if (!prints.has(r.dest) || prints.get(r.dest) === null) copied.push(r.dest);
      prints.set(r.dest, r.sha);
    }
  }
}
/* Replace each `dest` with its `src`, a member whose src is absent (at both looks, one
   shared wait apart, #6677) skipped. A destination gets the same second look before it is
   taken to have nothing to back up. Each is staged
   (copy, stamped fresh) next to its destination, and each destination it
   replaces is backed up, before any rename; if a rename still fails after its
   retries, the members already replaced are put back from their backups (or removed,
   when there was none) and the error rethrown, so a failed refresh never leaves a mix
   of old and new members for a book that already names the copy. A backup whose
   restore failed is kept: it is then the only copy of the old member. Returns what
   was written, with each file's sha256. */
function replaceFamilyMembers(
  members: Array<{ src: string; dest: string }>,
): Array<{ dest: string; sha: string | null }> {
  const staged: Array<{ tmp: string; dest: string; bak: string | null; sha: string | null }> = [];
  const keepBak = new Set<string>();
  try {
    const paths = members.flatMap((m) => [m.src, m.dest]);
    const seen = new Set(paths.filter((p) => existsSync(p)));
    if (seen.size < paths.length) sleepSync(ABSENT_RECHECK_MS);
    const there = (p: string): boolean => seen.has(p) || existsSync(p);
    for (const m of members) {
      if (!there(m.src)) continue;
      const tmp = `${m.dest}.mint-${nanoid(8)}.tmp`;
      const bak = there(m.dest) ? `${m.dest}.mint-${nanoid(8)}.tmp` : null;
      staged.push({ tmp, dest: m.dest, bak, sha: null });
      copyFileSync(m.src, tmp, fsConstants.COPYFILE_EXCL);
      utimesSync(tmp, new Date(), new Date()); // a copy keeps its source's mtime on Windows
      staged[staged.length - 1].sha = shaOnRecheck(tmp);
      if (bak) {
        copyFileSync(m.dest, bak, fsConstants.COPYFILE_EXCL);
        utimesSync(bak, new Date(), new Date());
      }
    }
    const replaced: typeof staged = [];
    try {
      for (const s of staged) {
        renameSyncWithRetry(s.tmp, s.dest);
        replaced.push(s);
      }
    } catch (err) {
      for (const { dest, bak } of replaced.reverse()) {
        try {
          if (bak) renameSyncWithRetry(bak, dest);
          else rmSync(dest, { force: true });
        } catch {
          if (bak) keepBak.add(bak);
        }
      }
      throw err;
    }
    return staged.map((s) => ({ dest: s.dest, sha: s.sha }));
  } finally {
    for (const { tmp, bak } of staged) {
      rmSync(tmp, { force: true });
      if (bak && !keepBak.has(bak)) rmSync(bak, { force: true });
    }
  }
}

/* #3992 — stamp a new uuid onto one row. Render never reads a stored variant name:
   `pickEmotionVariantVoice` re-derives `qwen-<uuid>__<emotion>` from the row's uuid,
   so the row keeps the emotions that have a file there (#6867: the separation copies
   them with the base family), and a slot without one goes: it would ask for a `.pt`
   that does not exist (`voice_not_designed` at synth). The earlier book's variant
   files and its own slots are untouched. #4067 — the slot's stored `name` follows the
   uuid to `qwen-<uuid>` (the key the base family was copied to), so a reader of the
   name, not the uuid, never gets the earlier book's voice. A library-assigned slot's
   key is its `libraryUuid`, not this row's uuid, so its name is left alone, and its
   emotions are looked for there. */
async function withForkedUuid(
  c: CastCharacter,
  newUuid: string,
  fileThere: (key: string) => Promise<boolean> = voiceFileThere,
): Promise<CastCharacter> {
  const qwen = c.overrideTtsVoices?.qwen;
  const renamed = qwen?.name && !qwen.libraryUuid;
  const next: CastCharacter = { ...c, voiceUuid: newUuid };
  if (!qwen || !(qwen.variants || renamed)) return next;
  const variants = await emotionsOnKey(qwen.variants, qwenVariantBaseKey(next), fileThere);
  next.overrideTtsVoices = {
    ...c.overrideTtsVoices,
    qwen: { ...qwen, ...(renamed ? { name: `qwen-${newUuid}` } : {}), variants },
  };
  return next;
}

export type MarkedCharacter = CastCharacter & {
  matchedFrom?: { bookId?: string } | null;
  voiceState?: string;
  declinedVoiceFrom?: string[];
  declinedVoiceUuids?: string[];
};

/* #3992 — the "Don't reuse" marker: `declinedVoiceFrom` names the book, and
   `declinedVoiceUuids` the voice the row held when it was separated from it (the
   linker, the merge and voice-match skip both). The cleared link mirrors the
   reducer's declineMatch: `matchedFrom` goes only when it is the link being
   declined, and a lock/tune is never dropped. */
export function withDeclineMark(row: MarkedCharacter, fromBookId: string | undefined, leftUuid: string | undefined): MarkedCharacter {
  const next: MarkedCharacter = { ...row };
  if (fromBookId && !(row.declinedVoiceFrom ?? []).includes(fromBookId)) {
    next.declinedVoiceFrom = [...(row.declinedVoiceFrom ?? []), fromBookId];
  }
  if (leftUuid && !(row.declinedVoiceUuids ?? []).includes(leftUuid)) {
    next.declinedVoiceUuids = [...(row.declinedVoiceUuids ?? []), leftUuid];
  }
  if (fromBookId && row.matchedFrom?.bookId === fromBookId) {
    delete next.matchedFrom;
    delete (next as BorrowableRow).linkedVoice;
    if (row.voiceState !== 'locked' && row.voiceState !== 'tuned') next.voiceState = 'generated';
  }
  /* #6283 — "Don't reuse" (and a copy onto a linked row) also ends a shared voice. */
  return fromBookId ? withOwnVoice(next) : next;
}

/* Plan 317 -- the row "Don't reuse" is about, filled through the link it declines, so that a voice
   she only had there is stored on her and then moves as a stored one does. A clone is not filled in
   (the resolver refuses it). A linked book that is there but cannot be read refuses the step: her
   voice is in it. A deleted one gives her nothing to keep. */
async function filledThroughLink(row: MarkedCharacter, fromBookId: string): Promise<MarkedCharacter> {
  if (row.matchedFrom?.bookId !== fromBookId) return row;
  const failClosed = createWorkspaceCastLoader({ failClosed: true });
  const unread: string[] = [];
  const noting: CastLoader = async (bookId) => {
    const rows = await failClosed(bookId);
    if (!rows) unread.push(bookId);
    return rows;
  };
  const [filled] = await hydrateCastReusedVoices([row], noting);
  for (const bookId of unread) {
    if ((await findBookByBookId(bookId)) || (await findStatelessBookDirByBookId(bookId))) {
      throw new RetryableForkError('The book this character is linked to could not be read, so nothing was changed; try again.');
    }
  }
  return filled;
}

/* Plan 317 decision 19 -- what `row` has only through the link "Don't reuse" is declining. `filled`
   is the row after filledThroughLink; the linked row is read for a row saved without a mark. */
async function onlyThroughLink(
  row: MarkedCharacter,
  filled: MarkedCharacter,
  fromBookId: string,
): Promise<ReturnType<typeof linkOnlySlots>> {
  const link = row.matchedFrom as { bookId?: string; characterId?: string } | null | undefined;
  if (link?.bookId !== fromBookId) return {};
  const linked = (await createWorkspaceCastLoader()(fromBookId))?.find(
    (c) => c.id === (link.characterId ?? row.id),
  );
  return linkOnlySlots(row, filled, linked);
}

/* Plan 317 -- after "Don't reuse", a designed voice is kept apart by the record of its new file. A
   My voice or a ready-made voice has none, so the row gets the own-voice mark under its own id. */
function withKeptMark(row: MarkedCharacter, fromBookId: string | undefined): MarkedCharacter {
  if (!fromBookId || row.matchedFrom) return row;
  const slots = normaliseCastCharacter(row).overrideTtsVoices ?? {};
  if (slots.qwen && !slots.qwen.libraryUuid) return row;
  const kept = Object.values(slots).some((v) => (v?.name || v?.libraryUuid) && v.provenance !== 'cloned');
  return kept ? dropLink(row) : row;
}

/* #3992 — the books a separation must hold: the row's own and those of its
   followers, the whole chain that leads down to it (they move with it). Lock-free and read-only; the locked step re-scans
   and fails when the set it finds is not covered. Throws CharacterGoneError for a
   row that is not there. `fromBookId` is the book a decline declines (never a
   follower's book). F1 — a decline also holds the books of the rows an earlier
   decline left behind (`stranded`), which a repeat decline carries. */
export async function separationPlan(
  bookDir: string,
  characterId: string,
  fromBookId?: string,
): Promise<{ bookIds: string[]; followers: LinkFollower[]; stranded: LinkFollower[]; key: string }> {
  const cast = await readJson<CastFile>(castJsonPath(bookDir));
  const stored = cast?.characters?.find((c) => c.id === characterId) as MarkedCharacter | undefined;
  if (!stored) throw new CharacterGoneError();
  const x = fromBookId ? await filledThroughLink(stored, fromBookId) : stored;
  const xBookId = await readBookId(bookDir);
  if (!xBookId) throw new Error('Cannot separate a voice in a book that has no bookId.');
  const scan = await scanVoiceHolders(bookDir, x, voiceHeldBy(x), fromBookId);
  const stranded = fromBookId ? (scan.stranded ?? []) : [];
  return {
    bookIds: [...new Set([xBookId, ...scan.followers.map((f) => f.bookId), ...stranded.map((f) => f.bookId)])],
    followers: scan.followers,
    stranded,
    key: qwenStorageKey(x, x.id),
  };
}

/* The books an `unconfirmed` separation holds: the row's own, alone (it moves no
   other book). Throws CharacterGoneError for a row that is not there. */
async function ownBookPlan(
  bookDir: string,
  characterId: string,
): Promise<{ bookIds: string[]; followers: LinkFollower[]; stranded: LinkFollower[] }> {
  const cast = await readJson<CastFile>(castJsonPath(bookDir));
  if (!cast?.characters?.some((c) => c.id === characterId)) throw new CharacterGoneError();
  const bookId = await readBookId(bookDir);
  if (!bookId) throw new Error('Cannot separate a voice in a book that has no bookId.');
  return { bookIds: [bookId], followers: [], stranded: [] };
}

/* #6597 -- the other rows of an unconfirmed book on `row`'s file that do not change with her: they
   stay on it when she is isolated, and no file is copied for them. Somebody else, a row marked
   "Not the same character", and one of a group with a voice of its own. When she herself has such a
   voice, only the rows on her link id go with her, and with nobody of another book on the file, the
   rows linked to the character she is linked to as well: these are one person (plan 317). Told by who the rows are
   and not by who left whom: the isolation itself leaves her source on another file. */
async function staysOnFile(row: MarkedCharacter, scan: VoiceScan, bookDir: string): Promise<Set<string>> {
  const key = qwenStorageKey(row, row.id);
  const others = (await readRows(bookDir)).filter((c) => c.id !== row.id && qwenStorageKey(c, c.id) === key);
  if (!others.length) return new Set();
  const origin = { bookDir, characterId: row.id };
  const [apart, stranger] = [await apartFromOrigin(origin, true), await strangerToOrigin(origin)];
  const books = [...scan.books, ...scan.waiting];
  const { holders } = await planVoiceGroups(
    bookDir,
    row.id,
    books,
    readCopyRecord,
    true,
    scan.unreadableBookIds,
    undefined,
    scan.histories,
  );
  const kept = holders.filter((g) => !g.departed).flatMap((g) => g.members);
  const isKept = (id: string) => kept.some((m) => m.characterId === id && resolve(m.dir) === resolve(bookDir));
  const leftHer = (c: CastCharacter) => hasOwnMark(row) && (c.voiceId ?? c.id) !== (row.voiceId ?? row.id);
  const alone = !scan.heldElsewhere && !scan.followers.length && !scan.waitingOnVoice;
  const fromOf = (c: CastCharacter) => (c as BorrowableRow).matchedFrom as { bookId?: string; characterId?: string } | null | undefined;
  const from = fromOf(row);
  const twin = (c: CastCharacter) =>
    alone && !!from?.bookId && fromOf(c)?.bookId === from.bookId && fromOf(c)?.characterId === from.characterId;
  return new Set(
    others
      .filter((c) => apart(c, bookDir) || (stranger(c, bookDir) && !twin(c)) || isKept(c.id) || leftHer(c))
      .map((c) => c.id),
  );
}

/* Review pass 3 (C) — does an unconfirmed design isolate this row? Whenever another
   book's row holds its key (a follower included), and also when a book that could
   not be read may hold it (an unreadable holder is not an absent one) unless the row's
   uuid is already known to be its own, which keeps a second design from isolating
   again and dropping the takes the first one made. Review pass 4 (🟠1): "known to be its
   own" means a record that names THIS book at its CURRENT edit epoch (an unconfirmed
   mint or isolation, separated-voices.ts `OwnStamp`); a "Don't reuse" record, or one
   another book or an earlier generation (Re-parse, Start fresh) wrote, is not proof.
   #6712: a voice the app split counts as held by the rows on either half, as the next
   re-voice joins them: `scan` is made with `heldOrSplit`. With nobody on
   either half the row stays, with her moods, and the caller takes the split off the record
   (clearSplitFrom): a book the scan could not see, brought back later, would join her otherwise.
   Never a refusal: the isolation writes only this book. */
async function mustIsolateUnconfirmed(row: MarkedCharacter, scan: VoiceScan, bookDir: string): Promise<boolean> {
  /* #6836 -- a waiting row on the file, a follower too: nothing moves it from here. */
  if (scan.heldElsewhere || scan.followers.length > 0 || scan.waitingOnVoice) return true;
  /* #6621, #6597 -- no group move runs before Confirm, so she leaves the file here. */
  if ((await staysOnFile(row, scan, bookDir)).size > 0) return true;
  if (!scan.unreadableMayHold) return false;
  if (!row.voiceUuid) return true;
  const stamp = await readBookOwnStamp(bookDir);
  return !(stamp && (await isOwnSeparatedVoice(row.voiceUuid, stamp)));
}

/* #6712 -- the rows on this row's voice, those on a voice the app split from it, and those on one
   it was split from itself (`split`). For such a row, a record that cannot be read counts as one
   that names hers. */
function heldOrSplit(row: CastCharacter, split: string[]): VoiceHolds {
  const holds = voiceHeldBy(row);
  const key = qwenStorageKey(row, row.id);
  const leftHers = (y: CastCharacter): boolean => {
    try {
      return readSplitFromSync(y.voiceUuid, split.length > 0).includes(key);
    } catch {
      return true;
    }
  };
  return (y) => holds(y) || split.includes(qwenStorageKey(y, y.id)) || leftHers(y as CastCharacter);
}

/* Writes one book's cast.json. Each caller builds it INSIDE its own withCastLocks
   callback, so every cast write of a separation sits under the cast locks the
   caller holds (cast-lock.guard.test.ts reads that nesting from the text). */
export type CastWriter = (dir: string, cast: CastFile) => Promise<void>;

export interface SeparationResult {
  /** The row's voiceUuid after the step. */
  voiceUuid: string | undefined;
  /** The row (and its followers) moved to a fresh uuid. */
  separated: boolean;
  /** The row as it now stands on disk. */
  row: MarkedCharacter;
  /** Other rows in the row's own book that moved with it (same voice key). */
  movedSameBook: string[];
}

/* F1 — move the rows an earlier decline left behind (`stranded`, each book locked
   by the caller) onto X's own voice, as a decline moves its followers
   (withForkedUuid): the rows of each book on the voice a stranded row holds, with
   its link id. Returns each book written with the cast it had, for a rollback; a
   failure puts back what was written and rethrows. */
type CarriedBook = { dir: string; before: CastFile; writeCast: CastWriter };
async function carryStranded(stranded: LinkFollower[], x: MarkedCharacter, writeCast: CastWriter): Promise<CarriedBook[]> {
  const written: CarriedBook[] = [];
  try {
    for (const dir of new Set(stranded.map((f) => resolve(f.dir)))) {
      const cast = await readJson<CastFile>(castJsonPath(dir));
      if (!cast?.characters) continue;
      const ids = new Set(stranded.filter((f) => resolve(f.dir) === dir).map((f) => f.characterId));
      const rows = cast.characters.filter((c) => ids.has(c.id));
      const onSameVoice = (c: CastCharacter) =>
        rows.some((r) => voiceHeldBy(r)(c) && (r.voiceId ?? r.id) === (c.voiceId ?? c.id));
      let changed = false;
      const characters = await Promise.all(cast.characters.map(async (c) => {
        if (!onSameVoice(c)) return c;
        changed = true;
        return keepLent(c, await withForkedUuid(c, x.voiceUuid as string));
      }));
      if (!changed) continue;
      await writeCast(dir, { ...cast, characters });
      written.push({ dir, before: cast, writeCast });
    }
  } catch (e) {
    await rollBack(written);
    throw e;
  }
  console.log(`[qwen-voice] ${x.id}: carried ${written.length} book(s) an earlier decline left behind onto qwen-${x.voiceUuid}`);
  return written;
}

async function rollBack(written: CarriedBook[]): Promise<void> {
  for (const w of [...written].reverse()) {
    try {
      await w.writeCast(w.dir, w.before);
    } catch (e) {
      console.error('[qwen-voice] could not roll a carried row back', e);
    }
  }
}

/* #3992 — the ONE separation step, shared by the decline route and a design of a
   row declined before the route did this. The caller holds the row's book's design
   lock, then `withBookOps` over `separationPlan`'s books (X's handle resolving to
   `bookDir`), then `withCastLocks` over every locked folder (CLAUDE.md's global
   order: design -> book-op -> cast), and passes `writeCast` built inside that
   `withCastLocks` callback: every cast write goes through it.

   Re-reads and re-decides on a fresh read inside the locks: `decline` set applies
   mustSeparateOnDecline and records the marker; unset applies
   mustSeparateOnDesign and records nothing but the voice it left. Separating mints
   U', copies the base family of the row's current key (`qwen-<uuid>`, or the
   legacy `qwen-<voiceId ?? id>`) and its emotions to `qwen-<U'>` with COPYFILE_EXCL,
   and stamps U' onto the row, the same-book rows on its key, and every
   follower's rows on that key. #6867: whatever the step is for, the row sounds the
   same after it, so an emotion is lost only when it has no file. A base design that
   follows makes the copied ones stale, like a redesign of any voice (#4040); if it
   fails, she still has them. A follower set that differs from `planned` fails
   with a retry sentence before anything is copied. Any failure rolls every written book back and
   removes the copies, so the step lands whole or not at all; a follower whose
   rollback also failed keeps the copies it now points at.
   F1 (owner decision: refuse while unreadable) — a decline that must separate
   while a book that may be in the row's chain cannot be read (scanVoiceHolders'
   `chainUnreadable`) fails, naming that book, before anything is written, so
   no follower is ever left on the voice the row leaves. A repeat decline carries
   the rows an earlier decline left behind (`plannedStranded`, re-checked here)
   onto the row's own voice. */
export async function separateVoiceLocked(
  bookDir: string,
  characterId: string,
  lockedDirs: string[],
  planned: LinkFollower[],
  writeCast: CastWriter,
  /** `plannedKey`: the voice key the plan saw, the link's voice filled in. */
  decline?: { fromBookId: string; plannedStranded?: LinkFollower[]; plannedKey?: string },
  /** F8 (review pass 1) — a design in a book whose cast is not confirmed: separate
      the row whenever another book's row holds its key, and record no declined uuid. */
  unconfirmed?: boolean,
  /** Review pass 2 — with `unconfirmed`, a preview id staged under the old key that
      is carried to the new key by the caller instead of being dropped. */
  keepPreviewId?: string,
): Promise<SeparationResult> {
  const fresh = await readJson<CastFile>(castJsonPath(bookDir));
  const idx = fresh?.characters?.findIndex((c) => c.id === characterId) ?? -1;
  if (!fresh || idx === -1) throw new CharacterGoneError();
  const stored = fresh.characters[idx] as MarkedCharacter;
  const x = decline ? await filledThroughLink(stored, decline.fromBookId) : stored;
  /* A link already gone (a second press) reads no other book, so there is nothing to compare. */
  const linked = stored.matchedFrom?.bookId === decline?.fromBookId;
  if (linked && decline?.plannedKey !== undefined && qwenStorageKey(x, x.id) !== decline.plannedKey) {
    throw new RetryableForkError('A book in this series changed while the voice was being separated; try again.');
  }
  fresh.characters[idx] = x;
  const holds = voiceHeldBy(x);
  /* #6712 -- a record that cannot be read fails the design: her voice may be split. */
  const split = unconfirmed ? readSplitFromSync(x.voiceUuid, true) : [];
  const scan = await scanVoiceHolders(bookDir, x, unconfirmed ? heldOrSplit(x, split) : holds, decline?.fromBookId);
  /* Review pass 2 — `unconfirmed` (F8) moves this book's rows only and never writes
     another book: whoever else holds the key (a follower included) is a reason to
     separate, never a row to move, and no book in the chain needs reading. */
  const followers = unconfirmed ? [] : scan.followers;
  const separate = decline
    ? mustSeparateOnDecline(x, scan, decline.fromBookId)
    : unconfirmed
      ? await mustIsolateUnconfirmed(x, scan, bookDir)
      : mustSeparateOnDesign(x, scan);

  const locked = new Set(lockedDirs.map((d) => resolve(d)));
  const chainKey = (fs: LinkFollower[]) => fs.map((f) => `${resolve(f.dir)}|${f.characterId}`).sort().join('\n');
  if (!separate) {
    /* F1 — a repeat decline: the rows an earlier decline left behind (it went
       through with a chain member unreadable) move onto the row's own voice now,
       under the same locks, before the marker. A set that differs from the plan's
       is not the one the locks were taken for. */
    const stranded = decline && x.voiceUuid ? (scan.stranded ?? []) : [];
    if (decline && x.voiceUuid) {
      /* Review pass 2 (owner decision: refuse while unreadable) — a repeat decline
         refuses too, so no row of an unreadable book is left behind. */
      if (scan.chainUnreadable) throw bookUnreadRefusal(NOT_SEPARATED, scan.chainUnreadable);
      if (chainKey(stranded) !== chainKey(decline.plannedStranded ?? []) || stranded.some((f) => !locked.has(resolve(f.dir)))) {
        throw new RetryableForkError('A book in this series changed while the voice was being separated; try again.');
      }
    }
    /* Before the design is written: a failure in between leaves her on the same voice. */
    if (x.voiceUuid && split.length) await clearSplitFrom(x.voiceUuid);
    const carried = stranded.length ? await carryStranded(stranded, x, writeCast) : [];
    const marked = withKeptMark(withDeclineMark(x, decline?.fromBookId, undefined), decline?.fromBookId);
    /* PR #4007 pass 13 — a decline that needed no separation leaves the row on a
       uuid no other book's row holds but its followers: the decliner's own voice,
       recorded like a separation's (separated-voices.ts) before the marker lands. A
       failed write takes back only a record this step made. PR #4109 review pass 3: a
       uuid already recorded as an OwnStamp (a design before Confirm) gets the decline
       flag, so the rebaseline keeps it apart as a "Don't reuse" voice. */
    const undoRecord = decline && x.voiceUuid ? await markDeclineSeparatedVoice(x.voiceUuid) : undefined;
    if (JSON.stringify(marked) !== JSON.stringify(stored)) {
      fresh.characters[idx] = marked;
      try {
        await writeCast(bookDir, fresh);
      } catch (e) {
        if (undoRecord) await undoRecord();
        await rollBack(carried);
        throw e;
      }
    }
    return { voiceUuid: x.voiceUuid ?? undefined, separated: false, row: marked, movedSameBook: [] };
  }

  /* A book the plan found in the chain, locked on that basis, that cannot be read
     now is NOT skipped: skipping it would leave a row linked into the chain on the
     old voice while X moves. A chain that differs in any way from the plan's (a
     link that landed or left after the plan, a row that joined or left the voice)
     is not the set the locks were taken for. Fail; nothing has been written.
     F1 — neither is a book that could not be read from the start, when it may be in
     the chain (any book of X's series but a declined one): every separation, a
     decline's or a design's (owner decision, review pass 1), refuses. */
  const unreadable = new Set(scan.unreadableDirs);
  const gone = unconfirmed ? undefined : planned.find((f) => unreadable.has(resolve(f.dir)));
  if (gone || (!unconfirmed && scan.chainUnreadable)) {
    throw bookUnreadRefusal(NOT_SEPARATED, gone ? await bookCalled(gone.dir) : scan.chainUnreadable!);
  }
  if (chainKey(followers) !== chainKey(planned) || followers.some((f) => !locked.has(resolve(f.dir)))) {
    throw new RetryableForkError('A book in this series changed while the voice was being separated; try again.');
  }

  const apart = await apartFromOrigin({ bookDir, characterId }, true); // #6604
  const linkId = x.voiceId ?? x.id;
  const stays = unconfirmed ? await staysOnFile(x, scan, bookDir) : undefined;
  /* Does a row of this book on her voice go with her? */
  const comes = (c: CastCharacter): boolean =>
    stays ? !stays.has(c.id) : (c.voiceId ?? c.id) === linkId && !apart(c, bookDir);
  const oldUuid = x.voiceUuid ?? undefined;
  const newUuid = nanoid();
  const oldKey = oldUuid ? `qwen-${oldUuid}` : `qwen-${linkId}`;
  const saves = () => [oldKey, ...VARIANT_EMOTIONS.map((e) => `${oldKey}__${e}`)].map(savesOf);
  const savesBefore = saves();
  /* PR #4007 pass 13 — U' is recorded as separated before any row moves onto it
     (separated-voices.ts): a first design by any row on it is never shared. Every
     failure below that leaves no row on U' takes the record back. An unconfirmed
     isolation names its book and generation (review pass 4, 🟠1); a decline's record
     names nobody. PR #4109 review pass 4 (🟠1): an isolation of a decline-marked row
     is a "Don't reuse" voice too, so its stamp carries the decline flag. #6712: so is one of a
     row that only follows the marked one, or a re-voice from it reaches the declined book. */
  const decliners = declinerUuidsOf([...fresh.characters, ...scan.books.flatMap((b) => b.rows)] as MarkedCharacter[]);
  const wasDeclined = !!oldUuid && isDeclineSeparatedVoiceSync(oldUuid, decliners.has(oldUuid));
  await recordSeparatedVoice(
    newUuid,
    unconfirmed
      ? declinedIf(hasDeclineMarker(x) || wasDeclined, (await readBookOwnStamp(bookDir)) ?? UNNAMED_OWN_STAMP)
      : decline
        ? undefined
        : await splitRecord(bookDir, fresh, scan, oldKey, holds),
  );
  const newPt = qwenVoicePtPath(`qwen-${newUuid}`);
  const late = new Set<string>();
  let copied: string[] = [];
  let emotions: string[] = [];
  try {
    copied = await copyBaseFamily(oldKey, `qwen-${newUuid}`, late);
    if (copied.includes(newPt)) emotions = await copyVariantFamilies(oldKey, `qwen-${newUuid}`);
    copied = [...copied, ...emotions];
  } catch (e) {
    await removeFiles(copied);
    await forgetSeparatedVoice(newUuid);
    throw e;
  }
  /* PR #4007 pass 11, P11-2 (owner decision: refuse only mid-save) — a missing
     source `.pt` is a voice nobody designed (or one deleted by hand), and the row
     moves onto the empty key like any other, UNLESS a landing, promote or mint of
     that key was saving it across the copy (a first save: absent until its
     rename — a redesign renames over the old file, so its source is whole): then
     the step fails, retryably, before anything is written. A `.pt` only the recheck
     saw counts as missing here: it may be that first save landing (#6677). Any
     other file only the recheck saw counts too: it may be a redesign's, newer than
     what was copied before it (#6859): then a save of the base key alone refuses.
     #6867 -- so does a step that copied emotions: they and the base may be of two
     different designs, and then a save of any of the keys refuses. */
  const saving = saves().map(
    (s, i) => savesBefore[i].active > 0 || s.active > 0 || s.begun !== savesBefore[i].begun,
  );
  const anySave = !copied.includes(newPt) || late.has(newPt) || emotions.length > 0;
  /* saving[0] is `oldKey` itself. */
  if ((anySave && saving.some(Boolean)) || (late.size > 0 && saving[0])) {
    await removeFiles(copied);
    await forgetSeparatedVoice(newUuid);
    throw new RetryableForkError("This character's voice is being saved right now; try again.");
  }
  const isCopied = async (key: string) => copied.includes(qwenVoicePtPath(key)) || (await voiceFileThere(key));
  /* Every row moved, by book: their previews staged under the old key go (#4028). */
  const moved: Array<{ bookId: string; characterId: string }> = [];
  const movedSameBook: string[] = [];

  /* Every book written so far, with the cast it had before: a failure at any later
     write puts these back, so a follower is never left on the new uuid while the
     row it links to is still on the old one. */
  const written: Array<{ dir: string; before: CastFile }> = [];
  try {
    /* Decision 19: the record says what was copied, before any row moves onto it. */
    if (decline) {
      const slots = await onlyThroughLink(stored, x, decline.fromBookId);
      await recordDeclineCopy(newUuid, copied.includes(newPt), slots);
    }
    for (const dir of new Set(followers.map((f) => resolve(f.dir)))) {
      const cast = await readJson<CastFile>(castJsonPath(dir));
      if (!cast?.characters) continue;
      const followerIds = new Set(followers.filter((f) => resolve(f.dir) === dir).map((f) => f.characterId));
      const linkIds = new Set(cast.characters.filter((c) => followerIds.has(c.id)).map((c) => c.voiceId ?? c.id));
      let changed = false;
      const followerBookId = followers.find((f) => resolve(f.dir) === dir)!.bookId;
      const characters = await Promise.all(cast.characters.map(async (c) => {
        if (!holds(c) || !linkIds.has(c.voiceId ?? c.id)) return c;
        changed = true;
        moved.push({ bookId: followerBookId, characterId: c.id });
        return keepLent(c, await withForkedUuid(c, newUuid, isCopied));
      }));
      if (!changed) continue;
      await writeCast(dir, { ...cast, characters });
      written.push({ dir, before: cast });
    }

    const ownBookId = await readBookId(bookDir);
    for (let i = 0; i < fresh.characters.length; i++) {
      const c = fresh.characters[i];
      if (!holds(c) || !comes(c)) continue;
      const forked = await withForkedUuid(c, newUuid, isCopied);
      /* #6391 -- the row the step is for does not carry: after "Don't reuse" her voice is her own. Before
         Confirm nor does a row that goes with her: whoever lent the voice stays on the old file. */
      fresh.characters[i] = c.id === characterId || unconfirmed ? forked : keepLent(c, forked);
      if (ownBookId) moved.push({ bookId: ownBookId, characterId: c.id });
      if (c.id !== characterId) movedSameBook.push(c.id);
    }
    const declined = withDeclineMark(
      fresh.characters[idx] as MarkedCharacter,
      decline?.fromBookId,
      unconfirmed ? undefined : oldUuid,
    );
    fresh.characters[idx] = withKeptMark(declined, decline?.fromBookId);
    await writeCast(bookDir, fresh);
  } catch (e) {
    /* Put every follower already written back (still inside the locks, so nothing
       else has touched them). Restored: the copies are strays, remove them. A
       restore that fails leaves that follower on the copy, so the copies stay, and
       the original failure is the one reported. */
    let restored = true;
    for (const w of written.reverse()) {
      try {
        await writeCast(w.dir, w.before);
      } catch (restoreErr) {
        restored = false;
        console.error('[qwen-voice] separation: could not roll a follower back', restoreErr);
      }
    }
    if (restored) {
      await removeFiles(copied);
      await forgetSeparatedVoice(newUuid);
    }
    throw e;
  }
  /* P11-5 — a design in flight on a moved row follows it to the new voice. */
  for (const m of moved) {
    const w = designWatchers.get(watchTag(m.bookId, m.characterId));
    if (w?.key === oldKey) {
      w.key = w.movedTo = `qwen-${newUuid}`;
      w.separated = true;
    }
  }
  await dropStagedPreviews(oldKey, moved, keepPreviewId);
  console.log(
    `[qwen-voice] ${characterId}: separated from ${oldKey} onto qwen-${newUuid}` +
      ` (${followers.length} follower(s) moved)`,
  );
  return { voiceUuid: newUuid, separated: true, row: fresh.characters[idx] as MarkedCharacter, movedSameBook };
}

/* #6712 -- the record of a voice a design separates a row onto, when some of the character's rows
   stay behind: in a book of the series that cannot be read, or on the copy of a move that stopped
   half way. None otherwise. */
async function splitRecord(
  bookDir: string,
  cast: CastFile,
  scan: VoiceScan,
  oldKey: string,
  holds: VoiceHolds,
): Promise<{ declined: true; splitFrom: string[] } | undefined> {
  const siblings = splitSiblings([oldKey], [...cast.characters, ...scan.books.flatMap((b) => b.rows as CastCharacter[])]);
  const left = siblings.length > 0 || !!(await unreadableSeriesBook(bookDir, holds));
  if (!left) return undefined;
  return { declined: true, splitFrom: [oldKey, ...siblings] };
}

/* #3992 — a design of a row declined before the decline route separated it (see
   mustSeparateOnDesign): run the route's separation once, under the same locks,
   then design the row's own key. Caller holds the design lock. Returns the row's
   uuid after the step, and whether the locked re-decision did separate it (#4067). */
async function separateDeclinedVoiceForDesign(
  bookDir: string,
  characterId: string,
  unconfirmed = false,
  keepPreviewId?: string,
): Promise<UuidStep> {
  const plan = unconfirmed ? await ownBookPlan(bookDir, characterId) : await separationPlan(bookDir, characterId);
  const out = await withBookOps(plan.bookIds, (books) => {
    const own = books.find((b) => b.bookId === plan.bookIds[0]);
    if (!own || resolve(own.bookDir) !== resolve(bookDir)) {
      throw new RetryableForkError('A book in this series changed while the voice was being separated; try again.');
    }
    return withCastLocks(
      books.map((b) => b.bookDir),
      () =>
        separateVoiceLocked(
          bookDir,
          characterId,
          books.map((b) => b.bookDir),
          plan.followers,
          (dir, cast) => writeJsonAtomic(castJsonPath(dir), cast),
          undefined,
          unconfirmed,
          keepPreviewId,
        ),
    );
  });
  if (out === BOOK_GONE) {
    throw new RetryableForkError('A book in this series was removed while the voice was being separated; try again.');
  }
  return { uuid: out.voiceUuid, separated: out.separated };
}

/* F8 (owner decision: "not until confirmed"; review passes 1-2) — in a book whose
   cast is not confirmed, a design (base or emotion) never writes a key another
   book's row uses: the analysis-time linker stamps an earlier book's uuid onto a
   freshly analysed row, and that match may be wrong. Such a row (any other book's
   row on its key, a follower included) moves onto a uuid of its own first, with a
   copy of its voice, emotions included (the same step and locks as a declined row's
   design separation, narrowed to this book): only this book's rows move and no other
   book is written. A row that stays on a voice with a split record goes through the same locked
   step, which takes the split off (#6712). The caller holds the design lock. `keepPreviewId` is a preview
   the caller carries to the new key. */
async function isolateUnconfirmedRow(bookDir: string, characterId: string, keepPreviewId?: string): Promise<UuidStep> {
  const row = (await readCast(bookDir))?.characters?.find((c) => c.id === characterId);
  if (!row) throw new CharacterGoneError(); // #6665
  const split = readSplitFromSync(row.voiceUuid, true);
  const scan = await scanVoiceHolders(bookDir, row, heldOrSplit(row, split));
  await refuseOverHiddenWaiting(bookDir, row, scan); // #7007
  if (!split.length && !(await mustIsolateUnconfirmed(row as MarkedCharacter, scan, bookDir)))
    return { uuid: row.voiceUuid ?? undefined, separated: false };
  return separateDeclinedVoiceForDesign(bookDir, characterId, true, keepPreviewId);
}

/* Review pass 2 — Keep (promote): a preview moves nothing (#6392; in an unconfirmed
   book, nothing at all), so the row is moved or isolated here, and the preview it staged under the old key goes with it
   to the new one, whose id it returns (the promote then expects that id, not the
   one the design answered). Only for a preview this row staged (anything else
   promote answers itself). The caller holds the design lock.
   Review pass 3: (D) a row with no uuid that nothing isolated is given one here
   (a book-scoped mint, recorded as separated), because a preview mints none; (F) a
   body the promote would refuse isolates nothing, and the row's own stale preview id
   (its key moved since, e.g. an earlier Keep isolated it and then failed) is carried
   to the key it is on now, so a retry lands. */
async function isolateForKeep(
  bookDir: string,
  bookId: string,
  characterId: string,
  body: { previewVoiceId: string; sampleVoiceId: unknown; modelKey: unknown },
): Promise<string | undefined> {
  const confirmed = await bookCastConfirmedOrRetry(bookDir);
  if (typeof body.sampleVoiceId !== 'string' || !body.sampleVoiceId.trim() || !isTtsModelKey(body.modelKey)) return undefined;
  const readRow = async () => (await readCast(bookDir))?.characters?.find((c) => c.id === characterId);
  const cast = await readCast(bookDir);
  const row = cast?.characters?.find((c) => c.id === characterId);
  if (!cast || !row) throw new CharacterGoneError(`Character "${characterId}" not found.`); // #6665
  const staged = body.previewVoiceId;
  const expected = previewVoiceIdFor(qwenStorageKey(row, characterId), bookId, characterId);
  /* The common case: nothing to move or carry. */
  if (confirmed && staged === expected && !borrowsVoiceLink(row, cast.characters) && !(await isLibraryVoiceUuidOnRecheck(row.voiceUuid)))
    return undefined;
  if (staged !== expected) {
    /* A retry after an earlier Keep carried this preview and then failed: the carried one says so. */
    const record = await readJson<{ carriedFrom?: string }>(qwenVoiceSidecarPath(expected)).catch(() => null);
    if (
      record?.carriedFrom === staged &&
      !(await exists(qwenVoicePtPath(staged))) &&
      (await exists(qwenVoicePtPath(expected)))
    )
      return expected;
    if (!(await keysAreIsolationCopies(bookDir, staged, row, bookId, characterId))) return undefined;
    /* Review pass 4 (🟠3) -- a retry after an earlier Keep carried the preview and then
       failed: it already sits under the name the row expects now. */
    if (!(await exists(qwenVoicePtPath(staged)))) return (await exists(qwenVoicePtPath(expected))) ? expected : undefined;
  }
  if (!(await exists(qwenVoicePtPath(staged)))) return undefined;
  /* The two writes here that take no book-op of their own: a rename must not move the folder
     between their read and their write. */
  const inBook = (write: () => Promise<unknown>) =>
    withBookOp(bookId, async (located) => {
      if (resolve(located.bookDir) === resolve(bookDir)) await write();
    });
  /* #6392 — a preview leaves a row on a voice another character holds; Keep moves it. */
  /* #6665 -- this is the move of a row that goes alone: a row not there was not moved. */
  await inBook(async () => {
    if (!(await readRowForDesign(bookDir, characterId))) throw new CharacterGoneError(`Character "${characterId}" not found.`);
  });
  if (!confirmed) await isolateUnconfirmedRow(bookDir, characterId, staged);
  let after = await readRow();
  if (after && !after.voiceUuid && (!confirmed || row.voiceUuid)) {
    await inBook(() => mintBookVoiceUuid(bookDir, characterId, true));
    after = await readRow();
    /* #6665 -- the mint found no row: Keep would write the file from before ids in place. */
    if (!after?.voiceUuid) throw new CharacterGoneError(`Character "${characterId}" not found.`);
  }
  if (!after) throw new CharacterGoneError(`Character "${characterId}" not found.`); // #6665
  const next = previewVoiceIdFor(qwenStorageKey(after, characterId), bookId, characterId);
  if (next === staged) return undefined;
  await renameWithRetry(qwenVoicePtPath(staged), qwenVoicePtPath(next));
  await renameOptionalWithRetry(qwenVoiceSidecarPath(staged), qwenVoiceSidecarPath(next)).catch(() => {});
  await renameOptionalWithRetry(qwenVoiceWavPath(`${staged}__master`), qwenVoiceWavPath(`${next}__master`)).catch(() => {});
  await notePreviewCarried(next, staged);
  return next;
}

/* #6392 -- a design moved the row off a shared voice while it had a base preview waiting on the old
   key: the preview's manifest records where the row went, so Keep still takes it. Best-effort. */
export async function notePreviewRowMoved(from: string, to: string, bookId: string, characterId: string): Promise<void> {
  if (from === to) return;
  const path = qwenVoiceSidecarPath(previewVoiceIdFor(from, bookId, characterId));
  try {
    const manifest = await onRecheck(() => readJson<Record<string, unknown>>(path)); // #6665
    if (manifest) await writeJsonAtomic(path, { ...manifest, rowMovedTo: to });
  } catch (e) {
    console.error('[qwen-voice] could not record the move in a waiting preview', e);
  }
}

/* Best-effort: the carried preview's manifest names the id it was asked for under. One is made
   for a preview without any (#6886): the page asks by the old id again when the Keep fails later. */
async function notePreviewCarried(id: string, from: string): Promise<void> {
  const path = qwenVoiceSidecarPath(id);
  try {
    const manifest = await onRecheck(() => readJson<Record<string, unknown>>(path)); // #6665
    await writeJsonAtomic(path, { ...manifest, carriedFrom: from });
  } catch (e) {
    console.error('[qwen-voice] could not record the carry in a waiting preview', e);
  }
}

/* Review pass 4 (🟠3) -- Keep carries a preview the row staged under a key it has left
   only when the row reached its current key by an isolation FROM that key: a BASE
   preview (an emotion take is not the base, and promoting it would write the take over
   the base), whose key's base `.pt` is byte-equal to the current key's (an isolation
   copies the base family; a re-point to another row's voice, or any other move, leaves
   a different file, or none). A preview that records this move (notePreviewRowMoved) is also
   carried. Anything else answers promote's own 400. */
async function keysAreIsolationCopies(bookDir: string, staged: string, row: CastCharacter, bookId: string, characterId: string): Promise<boolean> {
  if (!isOwnStalePreview(staged, bookId, characterId)) return false;
  const stagedKey = staged.slice(0, staged.length - `${PREVIEW_SUFFIX}-${previewTag(bookId, characterId)}`.length);
  if (VARIANT_EMOTIONS.some((e) => stagedKey.endsWith(`__${e}`))) return false;
  const currentKey = qwenStorageKey(row, characterId);
  if (stagedKey === currentKey) return false;
  const manifest = await readJson<{ rowMovedTo?: string }>(qwenVoiceSidecarPath(staged)).catch(() => null);
  if (manifest?.rowMovedTo === currentKey) return true;
  const readBase = (key: string) =>
    readFile(qwenVoicePtPath(key)).catch((e: NodeJS.ErrnoException) => {
      if (e?.code === 'ENOENT') return null;
      throw e;
    });
  try {
    const [was, now] = await Promise.all([readBase(stagedKey), readBase(currentKey)]);
    if (was && now) return was.equals(now);
    if (was || now) return false;
    /* #6429 -- with no base file to compare, an id with no file behind it is taken only for the
       row's legacy key: the retry of a Keep that carried it and then failed. */
    const legacyKey = qwenStorageKey({ ...row, voiceUuid: undefined }, characterId);
    if (stagedKey !== legacyKey && !(await exists(qwenVoicePtPath(staged)))) return false;
    /* Review pass 5 -- a row nobody designed has no base file at either key (the common
       first design): the move is proven by the book's own separation record for the
       row's uuid, which an isolation or a book-scoped mint writes. */
    const stamp = await readBookOwnStamp(bookDir);
    return !!(row.voiceUuid && stamp && (await isOwnSeparatedVoice(row.voiceUuid, stamp)));
  } catch {
    return false;
  }
}

/* A state.json that cannot be read is not "unconfirmed" (review pass 1): the design
   refuses and writes nothing. */
async function bookCastConfirmedOrRetry(bookDir: string): Promise<boolean> {
  try {
    return await readBookCastConfirmed(bookDir);
  } catch (err) {
    console.error('[qwen-voice] book state unreadable at the design uuid step', err);
    throw new RetryableForkError('This book could not be read right now; try again.');
  }
}

/* The uuid step's answer: the row's uuid, and whether the step separated the row. */
interface UuidStep {
  uuid: string | undefined;
  separated: boolean;
}

/* #3992 — is this row one a design must separate first? Only a row carrying the
   decline marker is ever looked at; the decision itself is mustSeparateOnDesign. */
async function needsDesignSeparation(bookDir: string, character: MarkedCharacter): Promise<boolean> {
  if (!character.declinedVoiceFrom?.length) return false;
  return mustSeparateOnDesign(character, await scanVoiceHolders(bookDir, character, voiceHeldBy(character)));
}

/* #3992 — the variant path's uuid: the row's current one, NEVER minted (#1057: a
   fresh uuid would move the base's storage key while its embedding stays at the
   old one). The one exception is a row declined before the decline route
   separated it, which is separated first exactly like a base design (its base
   family is copied, so nothing is orphaned). The caller holds the design lock
   (designQwenVoiceForCharacter). */
async function forkDeclinedVoiceUuidIfShared(bookDir: string, characterId: string): Promise<UuidStep> {
  /* #6665 -- a row not there is not a row with no separation owed. */
  const cast = await readCast(bookDir);
  const character = cast?.characters?.find((c) => c.id === characterId);
  if (!character) throw new CharacterGoneError();
  if (await needsDesignSeparation(bookDir, character)) return separateDeclinedVoiceForDesign(bookDir, characterId);
  return { uuid: character.voiceUuid ?? undefined, separated: false };
}

/* #3992 — check the uuid a design is about to run under, for a character the
   caller has JUST read from cast.json. A BASE design ensures (mints) one; a VARIANT
   never mints (#1057). An `undefined` answer for a character that is known to
   exist means it vanished, or lost its uuid, since that read, and the caller's
   fallback (`voiceUuid ?? character.voiceUuid`) would be the uuid it held before a
   separation: the design would overwrite the earlier book's `.pt`. So it throws
   CharacterGoneError instead. A variant on a row that never had a uuid
   legitimately has none. */
export function requireDesignVoiceUuid(
  character: CastCharacter,
  emotion: boolean,
  uuid: string | undefined,
): string | undefined {
  if (!uuid && (!emotion || character.voiceUuid)) throw new CharacterGoneError();
  return uuid;
}

/* #6391 -- a linked row a uuid mint stamped, to be asked whether the uuid came through its link. */
interface StampedFollower {
  dir: string;
  id: string;
}

type FollowerRow = CastCharacter & { matchedFrom?: { bookId?: string; characterId?: string } | null };

/* #6391 -- a linked row with no Qwen slot that a mint gave the uuid of the character she follows has
   that uuid in her mark: it came through the link. Asked once every book of the mint is written. A
   failure is only logged: the mint has landed. */
async function lendFollowedUuid(followers: StampedFollower[], uuid: string): Promise<void> {
  if (followers.length === 0) return;
  const load = createWorkspaceCastLoader();
  for (const { dir, id } of followers) {
    try {
      await withCastLock(dir, async () => {
        const cast = await readJson<CastFile>(castJsonPath(dir));
        const at = cast?.characters?.findIndex((c) => c.id === id) ?? -1;
        if (!cast || at < 0) return;
        const row = cast.characters[at] as FollowerRow;
        const { bookId, characterId } = row.matchedFrom ?? {};
        if (!bookId || !characterId || row.voiceUuid !== uuid) return;
        if (normaliseCastCharacter(row).overrideTtsVoices?.qwen) return;
        const followed = (await load(bookId))?.find((c) => c.id === characterId);
        if (followed?.voiceUuid !== uuid) return;
        cast.characters[at] = lendDesign(row, uuid, followed);
        await writeJsonAtomic(castJsonPath(dir), cast);
      });
    } catch (e) {
      console.error('[qwen-voice] could not mark a minted id as lent', e);
    }
  }
}

/* PR #4007 pass 11 — stamp `uuid` onto the designing row under its book's cast
   lock (re-read inside it); with `sameBookLinkId`, also onto the same book's
   uuid-less rows on that link id that are the same person (#6597). A row that gained a uuid meanwhile keeps it,
   and a row that is gone answers undefined. A cast missing on two looks is refused. */
async function stampOwnRow(
  bookDir: string,
  characterId: string,
  uuid: string,
  sameBookLinkId?: string,
  rekey?: { from: string; to: string; prints: Map<string, string | null>; copied: string[] },
): Promise<string | undefined> {
  const apart = await apartFromOrigin({ bookDir, characterId }, true); // #6604
  const stranger: ApartTest =
    sameBookLinkId === undefined ? () => false : await strangerToOrigin({ bookDir, characterId });
  const followers: StampedFollower[] = [];
  const answer = await withCastLock(bookDir, async () => {
    const fresh = await readCast(bookDir);
    if (!fresh) throw new RetryableForkError('This book could not be read right now; try again.');
    const idx = fresh.characters?.findIndex((c) => c.id === characterId) ?? -1;
    if (idx === -1) return undefined;
    const row = fresh.characters[idx];
    if (row.voiceUuid) return row.voiceUuid;
    const before = [...fresh.characters];
    for (let i = 0; i < fresh.characters.length; i++) {
      const c = fresh.characters[i];
      if (c.voiceUuid || (i !== idx && (borrowsVoiceLink(c, before) || apart(c, bookDir)))) continue; // #6243
      if (i !== idx && stranger(c, bookDir)) continue;
      if (i === idx || (sameBookLinkId !== undefined && (c.voiceId ?? c.id) === sameBookLinkId)) {
        const stamped = { ...c, voiceUuid: uuid };
        if (rekey) refreshVariantCopies(c, rekey.from, rekey.to, rekey.prints, rekey.copied);
        const next = rekey ? withRekeyedVariants(stamped, rekey.from, rekey.to) : stamped;
        fresh.characters[i] = keepLent(c, next);
        if ((c as BorrowableRow).matchedFrom) followers.push({ dir: bookDir, id: c.id });
      }
    }
    await writeJsonAtomic(castJsonPath(bookDir), fresh);
    return uuid;
  });
  await lendFollowedUuid(followers, uuid);
  return answer;
}

/* #6901 (owner decision: the next design joins the two) -- a first design that failed to save, or
   a crash there, leaves its row on a voice id with no file. A mint with no voice to copy takes that
   id when the same person holds it in another book of the series, and stamps it on the designing
   row. Not an id that anybody kept apart, or a row of another language (#7011), is on too, and none at all when one of the person's ids has
   a voice (that looks twice, keysWithoutBaseFiles). Undefined: the caller mints its own, also when
   the series cannot be read, so nothing is refused here. */
async function takeUnfinishedUuid(
  bookDir: string,
  characterId: string,
  linkId: string,
  series: { author: string; series: string },
): Promise<string | undefined> {
  try {
    const bookId = await readBookId(bookDir);
    if (!bookId) return undefined;
    const apart = await apartFromOrigin({ bookDir, characterId });
    const stranger = await strangerToOrigin({ bookDir, characterId });
    const otherLanguage = await otherLanguageThan(bookDir);
    const others = await voiceUuidHolderBooks(bookDir, linkId, series);
    /* No book-op is taken unless this person holds one of those ids. */
    const may = (c: object, dir: string): boolean => !apart(c, dir) && !stranger(c, dir) && !otherLanguage(c, dir);
    if (!others.some((b) => b.rows.some((c) => may(c, b.dir)))) return undefined;
    const taken = await withBookOps([bookId, ...others.map((b) => b.bookId)], async (books) => {
      /* The designing book too; a book renamed out of the series since the look is left out. */
      const dirs = books
        .filter((b) => b.state.castConfirmed && b.state.isStandalone !== true)
        .filter((b) => b.state.author === series.author && b.state.series === series.series)
        .map((b) => b.bookDir);
      return withCastLocks([bookDir, ...dirs], async () => {
        const own = await readCast(bookDir);
        const idx = own?.characters?.findIndex((c) => c.id === characterId) ?? -1;
        if (!own || idx === -1) return undefined;
        const row = own.characters[idx];
        if (row.voiceUuid) return undefined;
        const held = new Set<string>();
        const keptApart = new Set<string>();
        /* A slot naming the id's own key is written only once its file has landed. */
        const voiced = new Set<string>();
        for (const dir of dirs) {
          const rows = await readRows(dir);
          for (const c of rows) {
            if (!c.voiceUuid || (c.voiceId ?? c.id) !== linkId || borrowsVoiceLink(c, rows)) continue;
            const excluded =
              !may(c, dir) ||
              hasDeclineMarker(c) ||
              characterHasClonedSlot(c) ||
              !!c.overrideTtsVoices?.qwen?.libraryUuid;
            (excluded ? keptApart : held).add(c.voiceUuid);
            if (c.overrideTtsVoices?.qwen?.name === `qwen-${c.voiceUuid}`) voiced.add(c.voiceUuid);
          }
        }
        const uuids: string[] = [];
        /* Sorted: of several, every design takes the same one. */
        for (const uuid of [...held].sort()) {
          if (keptApart.has(uuid) || (await isSeparatedVoice(uuid))) continue;
          if (!(await isLibraryVoiceUuidOnRecheck(uuid))) uuids.push(uuid);
        }
        if (!uuids.length || uuids.some((u) => voiced.has(u))) return undefined;
        const bare = await keysWithoutBaseFiles(uuids.map((u) => `qwen-${u}`));
        if (bare.size < uuids.length) return undefined;
        own.characters[idx] = { ...row, voiceUuid: uuids[0] };
        await writeJsonAtomic(castJsonPath(bookDir), own);
        return uuids[0];
      });
    });
    return taken === BOOK_GONE ? undefined : taken;
  } catch (e) {
    console.error('[qwen-voice] could not look for an unfinished voice id in the series', e);
    return undefined;
  }
}

/* srv-43 — ensure a character has an immutable voiceUuid BEFORE its bespoke
   voice is designed (the .pt is named from qwenStorageKey, which reads the
   uuid). Idempotent for a live character: returns the existing uuid untouched.
   The caller holds the per-book design lock (designQwenVoiceForCharacter runs
   this inside its one span) so two concurrent designs of one character can't
   mint two uuids. Stamps the SAME uuid onto every linked-cast
   sibling (matching voiceId ?? id) so a series-shared voice keeps one identity
   — series-scoped when seriesFilter is given (mirrors persistEmotionVariant;
   since pass 11 only after copying the legacy key's designed base family to the
   new key, and only the designing row when there is nothing to copy: then the
   landing shares the design with the linked rows when it writes the key's first
   file, shareFirstDesign), else book-scoped. Returns
   undefined for an unknown character.

   #3992: no design decides anything about a shared voice. "Don't reuse" already
   moved a declining row onto a voice of its own (cast-decline-voice-link.ts), so
   a design writes the row's own key. The one exception is a row declined before
   the route did that, still on the voice it declined: it is separated first,
   once, with the route's own step (separateDeclinedVoiceForDesign). */
export async function ensureCharacterVoiceUuid(
  bookDir: string,
  characterId: string,
  seriesFilter?: { author: string; series: string },
): Promise<string | undefined> {
  return (await ensureCharacterVoiceUuidStep(bookDir, characterId, seriesFilter)).uuid;
}

/* #4067 — ensureCharacterVoiceUuid, also saying whether the step separated the row
   (a separation renames its qwen slot and its variants, which the design
   events must tell a client: a first mint on a row with no uuid looks the same by
   the uuid alone). */
async function ensureCharacterVoiceUuidStep(
  bookDir: string,
  characterId: string,
  seriesFilter?: { author: string; series: string },
  /** Review pass 3 (C) — a mint in an unconfirmed book is recorded as separated. */
  unconfirmed?: boolean,
  /** #6897 — as in readOrMintVoiceUuid. */
  holds?: Array<() => void>,
): Promise<UuidStep> {
  const cast = await readJson<CastFile>(castJsonPath(bookDir));
  const character = cast?.characters?.find((c) => c.id === characterId);
  if (!cast || !character) return { uuid: undefined, separated: false };
  if (await needsDesignSeparation(bookDir, character)) return separateDeclinedVoiceForDesign(bookDir, characterId);
  const uuid = await readOrMintVoiceUuid(bookDir, characterId, character, seriesFilter, unconfirmed, holds);
  return { uuid, separated: false };
}

/* #4072 (owner decision: the second mint adopts the first one's uuid) — the series
   mints in flight, by series and link id, each to the uuid it stamps on its row.
   #6897 — a design's mint stays here until that design has ended (`holds`): a
   mint of a never-designed key stamps only its own row, and the others learn the
   uuid when the design lands.
   The design lock is per book, so two books of one series can mint the same
   uuid-less link at once ("Design full cast" on two books); each minting its own
   uuid let their walks race and split the link across two voices. #6604: not for a
   row marked "Not the same character" as the minting one: that is another voice. #7011: nor for
   one of another language, so a link has one for each voice it is getting. */
type SeriesMint = { origin: WriteOrigin; minting: Promise<string | undefined> };
const seriesMints = new Map<string, SeriesMint[]>();
const seriesMintKey = (series: { author: string; series: string }, linkId: string): string =>
  JSON.stringify([series.author, series.series, linkId]);

async function readOrMintVoiceUuid(
  bookDir: string,
  characterId: string,
  character: CastCharacter,
  seriesFilter?: { author: string; series: string },
  unconfirmed?: boolean,
  /** #6897 — given by a design: it keeps the mint findable and pushes the release here. */
  holds?: Array<() => void>,
): Promise<string | undefined> {
  if (character.voiceUuid) return character.voiceUuid;

  if (seriesFilter) {
    const linkId = character.voiceId ?? character.id;
    const key = seriesMintKey(seriesFilter, linkId);
    /* #4072 — a mint of this link already in flight: wait for it and take its uuid
       onto this row (its walk has usually stamped the row already; stampOwnRow then
       answers that uuid and writes nothing). Never a mint of its own, unless the
       ones in flight failed, left no uuid or are not for this row. Checked and registered with no
       await in between, so two mints can never both miss each other. */
    const seen = new Set<SeriesMint>(); // #6897 — a settled mint may still be held
    const unseen = (): SeriesMint | undefined => seriesMints.get(key)?.find((m) => !seen.has(m));
    for (let inFlight = unseen(); inFlight; inFlight = unseen()) {
      seen.add(inFlight);
      /* #4072 (review pass 1) — a mint that stamped some books and then failed
         still names its uuid (withStampedUuid): adopt that one, never a new one. */
      const adopted = await inFlight.minting.catch((e: unknown) => (e as { stampedVoiceUuid?: string } | undefined)?.stampedVoiceUuid);
      /* #6604, #6597 -- never from a row kept apart from this one, nor from somebody else on the
         link id (plan 317, rows 51 to 57), nor from a book of another language (#7011). */
      if (
        adopted &&
        !(await otherLanguageThan(inFlight.origin.bookDir))(character, bookDir) &&
        !(await apartFromOrigin(inFlight.origin))(character, bookDir) &&
        !(await strangerToOrigin(inFlight.origin))(character, bookDir)
      ) {
        return stampOwnRow(bookDir, characterId, adopted, linkId);
      }
    }
    const minting = mintSeriesVoiceUuid(bookDir, characterId, linkId, seriesFilter);
    const mint: SeriesMint = { origin: { bookDir, characterId }, minting };
    seriesMints.set(key, [...(seriesMints.get(key) ?? []), mint]);
    const release = (): void => {
      const left = (seriesMints.get(key) ?? []).filter((m) => m !== mint);
      if (left.length) seriesMints.set(key, left);
      else seriesMints.delete(key);
    };
    holds?.push(release);
    try {
      return await minting;
    } finally {
      if (!holds) release();
    }
  }
  return mintBookVoiceUuid(bookDir, characterId, unconfirmed);
}

/* #4072 — a series mint's failure after it stamped a book carries the uuid it
   stamped, so a mint waiting on it adopts that uuid rather than splitting the link. */
function withStampedUuid(e: unknown, uuid: string | undefined): unknown {
  if (!uuid || !(e instanceof Error)) return e;
  return Object.assign(e, { stampedVoiceUuid: uuid });
}

/* The series mint proper (readOrMintVoiceUuid registers it as in flight). */
async function mintSeriesVoiceUuid(
  bookDir: string,
  characterId: string,
  linkId: string,
  seriesFilter: { author: string; series: string },
): Promise<string | undefined> {
  /* forEachMatchingCastCharacter takes its own per-book cast lock as it
     walks — a locked leaf (cast-lock.ts rule 1) — so this branch stays
     unlocked and delegating; it must not gain a lock of its own. */
  const uuid = nanoid();
  /* PR #4007 pass 11, P11-3 (owner decision: the mint copies before it stamps) —
     a linked legacy row is stamped only once `qwen-<uuid>` holds a copy of the
     legacy key's base family, so a stamped row always has its file: a design
     that never lands (Design & compare then Cancel, a failed landing, a decline
     in between) leaves every stamped book speaking its own voice. With nothing
     to copy (nobody designed the legacy key) only the designing row is stamped.
     The caller holds the design lock. */
  /* P11-2 — the mint's key is saving until its walk ends (savingKeys). */
  return whileSaving(`qwen-${uuid}`, async () => {
    const legacyKey = `qwen-${linkId}`;
    const before = savesOf(legacyKey);
    const late = new Set<string>();
    const copied = await copyBaseFamily(legacyKey, `qwen-${uuid}`, late);
    if (!copied.includes(qwenVoicePtPath(`qwen-${uuid}`))) {
      await removeFiles(copied);
      /* Owner decision (share a first design): the landing shares it when it
         writes the key's first file, under its locks (shareFirstDesign). */
      return (await takeUnfinishedUuid(bookDir, characterId, linkId, seriesFilter)) ?? stampOwnRow(bookDir, characterId, uuid);
    }
    /* #4037 — the emotion variants travel with the base, before any row is stamped
       (a failed copy removes its own files; the base copy goes too). */
    /* What the mint wrote at each new-key variant file (refreshVariantCopies). */
    const prints = new Map<string, string | null>();
    try {
      const variants = await copyVariantFamilies(legacyKey, `qwen-${uuid}`);
      copied.push(...variants);
      recordMintPrints(prints, variants);
    } catch (e) {
      await removeFiles(copied);
      throw e;
    }
    await refuseMixedMint(legacyKey, before, late, copied);
    /* A row that already has its own uuid keeps it: a separated row still shares
       `voiceId` with the earlier book, and restamping it would orphan its own
       designed voice. #4062 — `stampedAny` counts a book only once its cast.json
       write has landed (`onWritten`): a write that fails, or a later row of the
       same book that throws, leaves the copies with no book naming them. */
    let stampedAny = false;
    let stampedInBook = false;
    /* #4948 -- and a row kept apart from the designing one (or borrowing from such a row)
       is on another voice. */
    /* #6715 -- either can refuse, and no row names the copies yet. */
    const dropCopies = async (e: unknown): Promise<never> => {
      await removeFiles(copied);
      throw e;
    };
    const apart = await apartFromOrigin({ bookDir, characterId }).catch(dropCopies);
    /* #6597 -- an equal link id alone ties nobody to the designing row (plan 317, rows 51 to 57). */
    const stranger = await strangerToOrigin({ bookDir, characterId }).catch(dropCopies);
    const followers: StampedFollower[] = [];
    /* #7011 -- nor to one of another language, which keeps the voice it copied from. */
    const otherLanguage = await otherLanguageThan(bookDir).catch(dropCopies);
    const stamp = (c: CastCharacter, dir: string): CastCharacter => {
      if (c.voiceUuid || apart(c, dir) || stranger(c, dir) || otherLanguage(c, dir)) return c;
      refreshVariantCopies(c, legacyKey, `qwen-${uuid}`, prints, copied);
      stampedInBook = true;
      noteMintedKey(dir, c.id, legacyKey, `qwen-${uuid}`);
      if ((c as BorrowableRow).matchedFrom) followers.push({ dir, id: c.id });
      return keepLent(c, withRekeyedVariants({ ...c, voiceUuid: uuid }, legacyKey, `qwen-${uuid}`));
    };
    try {
      await forEachMatchingCastCharacter(linkId, seriesFilter, stamp, undefined, () => {
        if (stampedInBook) stampedAny = true;
        stampedInBook = false;
      });
    } catch (e) {
      /* A book stamped before the failure points at the copy, which is its own
         voice's bytes: it keeps them. With nothing stamped the copy is a stray. */
      if (!stampedAny) await removeFiles(copied);
      throw withStampedUuid(e, stampedAny ? uuid : undefined);
    }
    /* The row's uuid as the walk left it, not the one minted here: a row a
       decline stamped meanwhile keeps its own (#4028 (c)). P11-1 — the walk skips
       every book whose cast is not confirmed, the designing book included (a
       design from the Confirm screen), so a row the walk did not stamp is stamped
       here, with its same-book rows on the link; every other book stamped holds the
       copy, so nothing is left without its file even when the row is gone. */
    const stampedFirst = stampedAny;
    try {
      const stamped = await stampOwnRow(bookDir, characterId, uuid, linkId, {
        from: legacyKey,
        to: `qwen-${uuid}`,
        prints,
        copied,
      });
      /* stampOwnRow wrote nothing (the row is gone, or already holds another uuid)
         and the walk stamped no book: no row names the copies. */
      if (!stampedFirst && stamped !== uuid) await removeFiles(copied);
      await lendFollowedUuid(followers, uuid);
      return stamped;
    } catch (e) {
      if (!stampedFirst) await removeFiles(copied);
      throw withStampedUuid(e, stampedFirst ? uuid : undefined);
    }
  });
}

/* The book-scoped mint: a standalone book, or (F8) a book whose cast is not
   confirmed. `recordSeparated` (the latter, review pass 3): the uuid is recorded as
   separated before a row names it, so a later design of the row is not isolated
   again (mustIsolateUnconfirmed). */
async function mintBookVoiceUuid(bookDir: string, characterId: string, recordSeparated?: boolean): Promise<string | undefined> {
  /* Book-scoped — the caller's design lock serialises only against OTHER
     design-lock holders (e.g. another design on this book), not against a
     non-design cast.json writer (e.g. cast-aliases), so the read above is
     an early-out optimisation only. Re-read and re-decide inside the cast
     lock: re-check `voiceUuid` (another concurrent mint may have landed)
     and re-derive the linked-sibling set from a FRESH cast, not the one
     captured above. */
  const apart = await apartFromOrigin({ bookDir, characterId }, true); // #6604
  const stranger = await strangerToOrigin({ bookDir, characterId }); // #6597
  return withCastLock(bookDir, async () => {
    const freshCast = await readCast(bookDir); // #6665
    const freshChar = freshCast?.characters?.find((c) => c.id === characterId);
    if (!freshCast || !freshChar) return undefined;
    if (freshChar.voiceUuid) return freshChar.voiceUuid;

    const uuid = nanoid();
    const linkId = freshChar.voiceId ?? freshChar.id;
    const legacyKey = `qwen-${linkId}`;
    /* Review pass 5 -- read before anything is copied: a throw here leaves no copies.
       PR #4109 review pass 4 (🟠1): a decline-marked row's stamp carries the decline flag. */
    const ownStamp = recordSeparated
      ? declinedIf(hasDeclineMarker(freshChar), (await readBookOwnStamp(bookDir)) ?? UNNAMED_OWN_STAMP)
      : undefined;
    /* #4037 — same as the series mint: the legacy key's base family and emotion
       variants move to `qwen-<uuid>` before any row is stamped, so a stamped row
       always has its files (Design & compare resolves `qwen-<uuid>.pt`; a redesign
       sees the copied base). A failed copy removes its own files and rethrows;
       a failed cast write removes the copies. */
    /* No refresh here (unlike the series mint): the rows are read, the copies made and
       the cast written inside this one cast lock, so only another book sharing the
       bare legacy key could change a variant in between. */
    return whileSaving(`qwen-${uuid}`, async () => {
      const savesBefore = savesOf(legacyKey);
      const late = new Set<string>();
      const copied = await copyBaseFamily(legacyKey, `qwen-${uuid}`, late);
      const hasBase = copied.includes(qwenVoicePtPath(`qwen-${uuid}`));
      if (hasBase) {
        try {
          copied.push(...(await copyVariantFamilies(legacyKey, `qwen-${uuid}`)));
        } catch (e) {
          await removeFiles(copied);
          throw e;
        }
        await refuseMixedMint(legacyKey, savesBefore, late, copied);
      } else {
        await removeFiles(copied);
      }
      let dirty = false;
      const before = [...freshCast.characters];
      for (let i = 0; i < freshCast.characters.length; i++) {
        if (freshCast.characters[i].voiceUuid) continue;
        if (before[i].id !== characterId && (borrowsVoiceLink(before[i], before) || apart(before[i], bookDir))) continue; // #6243
        if (stranger(before[i], bookDir)) continue;
        if ((freshCast.characters[i].voiceId ?? freshCast.characters[i].id) === linkId) {
          const stamped = { ...freshCast.characters[i], voiceUuid: uuid };
          const next = hasBase ? withRekeyedVariants(stamped, legacyKey, `qwen-${uuid}`) : stamped;
          freshCast.characters[i] = keepLent(freshCast.characters[i], next);
          dirty = true;
        }
      }
      if (dirty && recordSeparated) await recordSeparatedVoice(uuid, ownStamp);
      try {
        if (dirty) await writeJsonAtomic(castJsonPath(bookDir), freshCast);
      } catch (e) {
        if (dirty && recordSeparated) await forgetSeparatedVoice(uuid);
        await removeFiles(copied);
        throw e;
      }
      return uuid;
    });
  });
}

/* Preview/promote (plan 161). The A/B "current vs proposed" audition must NOT
   overwrite a character's live bespoke voice while the user is still deciding —
   but `deriveQwenVoiceId` is stable per character and the design route always
   (over)writes that embedding. So a comparison design stages under a sibling
   `-preview` id (a separate `.pt`/`.json` + a distinct audition cache file,
   since the cache key folds in the voiceId); the real voice is untouched until
   the user approves. `promote-voice` then moves the preview onto the real id
   (and evicts the sidecar's in-memory cache so the swap is seen); Cancel hits
   `discard-voice` to drop the preview. Keeping the COMMITTED id stable
   (`qwen-<id>`) avoids rippling the reuse/series/duplicate-detection logic that
   keys on it. */
export { previewVoiceIdFor };
function isOwnStalePreview(previewVoiceId: string, bookId: string, characterId: string): boolean {
  if (!previewVoiceId.startsWith('qwen-') || !previewVoiceId.endsWith(`${PREVIEW_SUFFIX}-${previewTag(bookId, characterId)}`)) {
    return false;
  }
  try {
    qwenVoicePtPath(previewVoiceId); // throws on a name outside the voices dir
    return true;
  } catch {
    return false;
  }
}
/* #4028 — drop the previews the given rows staged under `oldKey` (base and every
   emotion), after a decline moved them off it. Another row's preview on the same
   key carries another tag and stays. Best-effort. */
export async function dropStagedPreviews(
  oldKey: string,
  rows: Array<{ bookId: string; characterId: string }>,
  /** Review pass 2 — a Keep isolating its row carries this preview to the new key. */
  keepPreviewId?: string,
): Promise<void> {
  const files: string[] = [];
  for (const { bookId, characterId } of rows) {
    for (const designed of [oldKey, ...VARIANT_EMOTIONS.map((e) => `${oldKey}__${e}`)]) {
      const id = previewVoiceIdFor(designed, bookId, characterId);
      if (id === keepPreviewId) continue;
      files.push(qwenVoicePtPath(id), qwenVoiceSidecarPath(id), qwenVoiceWavPath(`${id}__master`));
    }
  }
  await removeFiles(files);
}
/* fs-38 Wave 3b2 MINOR-1 — moved to workspace/paths.ts (cycle-free; this
   module imports from tts/synthesise-chapter.ts, which needs this helper
   too). Imported above (with the rest of this module's `paths.js` imports)
   and re-exported here — a bare `export { x } from 'mod'` does NOT bind `x`
   as a local name, and this module's own route handlers call
   `qwenVoicePtPath(...)` directly, so it needs both the import AND the
   re-export. Re-exported so this module's existing importers
   (voice-library.ts, workspace/purge-clone-artifacts.ts, qwen-voice.test.ts)
   are unaffected. */
export { qwenVoicePtPath };

const BASE_PERSONA_RETRY_DELAYS_MS = [25, 75, 200];

/* The persona a design stored with the row's Qwen voice; '' when none did. */
async function storedPersona(character: CastCharacter, characterId: string): Promise<string> {
  const plays = qwenVariantBaseKey({ ...character, id: characterId });
  const named = character.overrideTtsVoices?.qwen?.name;
  const keys = character.voiceUuid ? [plays, named] : [named, plays];
  for (const key of keys) {
    const json = key ? await readJson<{ instruct?: unknown }>(qwenVoiceSidecarPath(key)) : null;
    if (typeof json?.instruct === 'string' && json.instruct.trim()) return json.instruct.trim();
  }
  return '';
}

/* The persona a design starts from: the body's, else the row's `voiceStyle`, else
   (an emotion variant only) the `instruct` the base design stored on its voice json:
   for a row with a uuid that of the voice it plays before that of the slot's name,
   which can still be the linked character's (#6867).
   Shared by the single route and the bulk job. Only an ABSENT json answers ''; a
   read error is retried, then a RetryableForkError (the persona exists, so "no
   persona" would be a lie). */
export async function resolveVariantPersona(
  character: CastCharacter,
  characterId: string,
  explicit: string,
  emotion?: string,
): Promise<string> {
  const direct = explicit || (character.voiceStyle ?? '').trim();
  if (direct || !emotion) return direct;
  for (let attempt = 0; ; attempt++) {
    try {
      return await storedPersona(character, characterId);
    } catch (err) {
      if (attempt >= BASE_PERSONA_RETRY_DELAYS_MS.length) {
        console.error('[qwen-voice] base json unreadable for a variant persona', err);
        throw new RetryableForkError('The base voice could not be read right now; try again.');
      }
      await new Promise<void>((resolve) => setTimeout(resolve, BASE_PERSONA_RETRY_DELAYS_MS[attempt]));
    }
  }
}

/* GET /api/books/:bookId/cast/:characterId/designed-persona

   Plan 149 — surfaces the persona text (`instruct`) of a character's already
   DESIGNED Qwen voice, read from the voice sidecar JSON. The persona is
   persisted on the sidecar at design time but historically was NOT mirrored
   onto `character.voiceStyle` (and reuse copies only the override, never the
   persona) — so the Profile Drawer's "Voice persona" textarea reads blank for
   reused/origin characters whose voice is otherwise correctly designed. The
   drawer calls this lazily (only when `voiceStyle` is empty) to seed the
   textarea, so the persona shows and a re-design isn't blocked by the empty-
   persona 400 guard above.

   Returns 200 `{ instruct }` — an empty string when the sidecar/key is absent
   (a benign "no persona on disk", same as today's blank). 404 only for an
   unknown book/character. */
qwenVoiceRouter.get(
  '/:bookId/cast/:characterId/designed-persona',
  async (req: Request, res: Response) => {
    const { bookId, characterId } = req.params;

    const located = await findBookByBookId(bookId);
    if (!located) return res.status(404).json({ error: 'Book not found.' });

    const cast = await readJson<CastFile>(castJsonPath(located.bookDir));
    const character = cast?.characters?.find((c) => c.id === characterId);
    if (!character) {
      return res.status(404).json({ error: `Character "${characterId}" not found.` });
    }

    const instruct = await storedPersona(character, characterId).catch(() => '');
    return res.status(200).json({ instruct });
  },
);

/* Shared design core — the sidecar `/qwen/design-voice` call + audition-cache
   write, extracted so BOTH the single-design route below and the bulk
   "Design full cast" job (server/src/routes/cast-design.ts) run the exact same
   path in-process (no HTTP-to-self). Serialized per book (`withDesignLock`) so
   two designs for one book can't corrupt the shared `.pt`/audition-cache. (VRAM
   arbitration against a concurrent generation/analysis is no longer a Node-side
   gate — the retired weighted `gpuSemaphore` is replaced by the sidecar's own
   capacity admission when SEG_CAPACITY_ADMISSION is on; wrapping design_voice in
   that admission is a flag-on-readiness follow-up, see plan 264.) Throws on sidecar/encode failure
   with a user-facing message; the caller maps it (502 for the route, a
   per-character failure for the bulk job). Does NOT persist the per-character
   override or the emotion variant — that stays with the callers.

   #4028 (owner decision: stage, then re-check) — ONE design-lock span runs the
   whole design, and no key is decided before the render:
     1. the sidecar renders to a private staging key (`qwen-staging-<nanoid>`);
     2. the uuid step (a base design's first mint, or the one-time separation of
        a row declined before the decline route did that) runs;
     3. under the row's book-op and cast lock, the row's CURRENT key is read and
        the staged files (and the audition) are moved onto it.
   "Don't reuse" takes no design lock; it moves rows under the same book-op and
   cast locks, so a decline that lands mid-render sends the design to the row's
   new voice, never to the voice it left. Any OTHER change of the row's key (a
   link made mid-render) discards the render with DesignVoiceChangedError (pass
   11, P11-5). Every failure removes the staged files; after an abort or a
   timeout they are removed again later, since the sidecar may still write them
   (Y2). A variant anchors on the base the row held when the span started, re-read
   under the cast lock (a separation copies that base, so the anchor is the same
   bytes; a link would change them, and is discarded). */
export interface DesignQwenVoiceParams {
  /** The row's book, for the final step's book-op. */
  bookId: string;
  bookDir: string;
  /** The series a base design's first uuid is minted across (none: this book only). */
  seriesFilter?: { author: string; series: string };
  character: CastCharacter;
  characterId: string;
  /** Resolved, non-empty persona (the caller applies its own precedence). */
  persona: string;
  sampleVoiceId: string;
  modelKey: TtsModelKey;
  /** Sidecar language name (e.g. 'english') — baked into the cached voice. */
  language: string;
  /** When set, designs an emotion VARIANT under `<baseVoiceId>__<emotion>`. */
  emotion?: Exclude<Emotion, 'neutral'>;
  /** Stage under a `-preview` sibling id (A/B compare) instead of in place. */
  preview?: boolean;
  /** #6601 -- the re-voice window: beside an unreadable book of the series the row moves off the
      key that book may be on, where any other design is refused. */
  moveOffUnreadable?: boolean;
  /** A first base design the caller persists (the SSE and bulk jobs): the landing
      also gives the book's rows on the landed key a qwen slot when they have none,
      under its lock, so a decline right after it moves a row that has one (pass 11,
      Y1). The caller's series-wide applyOverrideToCastFiles still follows. */
  persistSlot?: boolean;
  /** The bulk job's freshness rule, re-checked under the lock at the landing: a row
      that already carries a qwen slot then throws DesignSlotTakenError, before
      anything lands (#4031). */
  skipIfSlotted?: boolean;
  /** A base design whose caller skipped the early series clone gate (#4074: a declined
      row, which the design may move onto a new voice uuid): the landing runs the scan
      after the uuid step, under the row's cast lock and before it writes anything,
      and throws SeriesCloneRefusedError on a hit. */
  refuseIfSeriesCloned?: boolean;
  /** External cancel — aborts the in-flight sidecar call (e.g. the bulk job's
      controller on a Cancel) in addition to the internal timeout. */
  signal?: AbortSignal;
  /** When present, forwarded to the sidecar so it can POST phase progress back
      to this server (AR2 design-progress feature). */
  progressToken?: string;
  progressUrl?: string;
}

export interface DesignQwenVoiceResult {
  /** The id the design landed on (the row's current key, or its preview id). */
  voiceId: string;
  url: string;
  /** The row's voiceUuid when the design landed. */
  voiceUuid?: string;
  /** #4067 — this design first separated a declined row onto a voice of its own
      (the uuid step's separation, which also renamed its qwen slot and took its
      emotion variants along). A client cannot tell that from a first mint by the uuid alone. */
  separated?: boolean;
  /** F8 — the design was shared with the series (its book's cast is confirmed); a
      caller propagating the slot uses the series scope only then. */
  seriesShared?: boolean;
  fellBackToDesignVoice?: boolean;
  fallbackReason?: 'not-installed' | 'corrupt';
}

/* #4028 — the staged artifact family a render writes (the sidecar's design and
   mint write the `.pt`, its `.json` and, for a design, the reference clip). */
const STAGED_FAMILY: Array<['pt' | 'json' | 'wav', string]> = [
  ['pt', ''],
  ['json', ''],
  ['wav', '__master'],
];

/* #6665 -- absent only on two looks: one miss would skip a redesign's `rev` or a
   group's move, or write over a voice another character renders. */
const exists = existsOnRecheck;

/* #4028 — remove everything a render staged under `staging` (best-effort). */
async function removeStaged(staging: string, auditionFile: string): Promise<void> {
  await removeFiles([
    ...STAGED_FAMILY.map(([kind, suffix]) => familyPath(kind, `${staging}${suffix}`)),
    qwenVoicePtPath(`${staging}__1.7b`),
    voiceSampleFilePath(auditionFile),
  ]);
}

/* PR #4007 pass 11, Y2 — the sidecar's design runs in a worker thread that a
   dropped connection does not stop, so after an abort, a timeout or an
   unreachable sidecar it can still write the staged family once removeStaged has
   run. That family is removed again later (mutable for tests). */
export const LATE_STAGING_SWEEP = { delayMs: 15 * 60_000 };
function scheduleLateStagingSweep(staging: string, auditionFile: string): void {
  const timer = setTimeout(() => void removeStaged(staging, auditionFile), LATE_STAGING_SWEEP.delayMs);
  timer.unref?.();
}

/* Y2 — at startup, before the server listens (no design of this process is in
   flight): remove the staged files a previous run left behind. PR #4007 pass 12,
   Y2 — only a staging key's exact shape (`qwen-staging-<nanoid>` plus the staged
   family's suffixes; a character id starting with `staging-` has its own legacy
   key), and only an entry older than an hour, as sweepStaleStaging: a second
   server on the same workspace may be mid-design. Never throws. */
const STAGED_FILE = /^qwen-staging-[A-Za-z0-9_-]{21}(?:\.pt|\.json|__master\.wav|__1\.7b\.pt)$/;
export async function sweepStaleDesignStaging(
  maxAgeMs: number = STAGING_MAX_AGE_MS,
  now: number = Date.now(),
): Promise<number> {
  let names: string[];
  try {
    names = await readdir(qwenVoicesDir());
  } catch {
    return 0;
  }
  const stale: string[] = [];
  for (const n of names.filter((name) => STAGED_FILE.test(name))) {
    const s = await stat(join(qwenVoicesDir(), n)).catch(() => null);
    if (s && now - s.mtimeMs > maxAgeMs) stale.push(n);
  }
  await removeFiles(stale.map((n) => join(qwenVoicesDir(), n)));
  return stale.length;
}

/* #4026 (owner decision) — at startup, before the server listens: remove the
   emotion-variant files (`qwen-…__<emotion>` plus the family's suffixes) that no
   cast row in the library names (namedQwenVoices: a slot's stored name, or the
   render path's `<qwenStorageKey>__<emotion>`). The variant DELETE and promote
   only drop a row's slot and never delete a file, since a live check cannot see
   every writer adding a holder; this sweep runs while no request is in flight.
   Fails closed: a library folder it cannot list, or a book whose characters it
   cannot account for (#6696), deletes nothing this round (logged once). A name a row uses as its base is kept, a staging or
   preview file never matches, and an entry younger than an hour is kept (a second
   server on the same workspace may be mid-design, as sweepStaleDesignStaging).
   Returns how many files it removed; never throws. #4037: also removes the stale
   `<member>.mint-<nanoid8>.tmp` files a killed refresh left behind. */
const VARIANT_FILE = new RegExp(
  `^(qwen-.+__(?:${VARIANT_EMOTIONS.join('|')}))(?:${VARIANT_MEMBERS.map((s) => s.replace(/\./g, '\\.')).join('|')})$`,
);
const MINT_TMP_FILE = /^qwen-.+(?:\.pt|\.json|__master\.wav)\.mint-[A-Za-z0-9_-]{8}\.tmp$/;
export async function sweepOrphanVariantFiles(
  maxAgeMs: number = STAGING_MAX_AGE_MS,
  now: number = Date.now(),
): Promise<number> {
  let names: string[];
  try {
    names = await readdir(qwenVoicesDir());
  } catch {
    return 0;
  }
  /* #4037 — the temp copies and backups replaceFamilyMembers stages, left by a process
     that died before its cleanup. Nothing names them, so no cast read is needed; the
     same hour guard covers a second server mid-mint. */
  const stale: string[] = [];
  for (const n of names.filter((name) => MINT_TMP_FILE.test(name))) {
    const s = await stat(join(qwenVoicesDir(), n)).catch(() => null);
    if (s && now - s.mtimeMs > maxAgeMs) {
      stale.push(n);
      /* a backup kept after a failed restore is the only copy of the old member */
      console.warn(`[variant-sweep] removing stale mint temp/backup ${n}.`);
    }
  }
  const candidates = names.filter((n) => VARIANT_FILE.test(n) && !STAGED_FILE.test(n));
  const named = candidates.length === 0 ? null : await namedQwenVoices().catch(() => null);
  if (candidates.length > 0 && !named) {
    console.warn('[variant-sweep] a book could not be read; keeping every variant file this round.');
  }
  for (const n of named ? candidates : []) {
    const stem = VARIANT_FILE.exec(n)?.[1];
    if (!stem || !named || named.has(stem)) continue;
    const s = await stat(join(qwenVoicesDir(), n)).catch(() => null);
    if (s && now - s.mtimeMs > maxAgeMs) stale.push(n);
  }
  await removeFiles(stale.map((n) => join(qwenVoicesDir(), n)));
  return stale.length;
}

/* #4028 — move a staged family onto `target`, each file renamed over the old one
   like promote (#4040: never rm-then-rename — the sidecar re-validates its cached
   prompt against the .pt on disk, so a synth landing while the base is absent
   would fail as undesigned; `renameWithRetry` rides out a transient Windows
   EPERM/EBUSY on the replace). Only what was staged replaces
   anything; with a `.pt` staged, the target's derived `__1.7b` prompt (built from
   the embedding being replaced) goes too, as the sidecar's own design does.
   PR #4007 pass 12, Y2 — a missing staged `.pt` (the sidecar answered but its file
   is gone, e.g. another server's sweep) fails the landing: it never answers 200
   having moved nothing.
   `redesign` -- the `.pt` replaces a base: it is marked as redesigned also when a later
   file of the family cannot be moved (#6867). */
async function moveStaged(staging: string, target: string, redesign = false): Promise<void> {
  if (!(await exists(qwenVoicePtPath(staging)))) {
    throw new RetryableForkError('The designed voice was not saved; design it again.');
  }
  await rm(qwenVoicePtPath(`${target}__1.7b`), { force: true });
  const move = ([kind, suffix]: (typeof STAGED_FAMILY)[number]) =>
    /* #6665 — skipped only if still absent on a recheck. */
    renameOptionalWithRetry(familyPath(kind, `${staging}${suffix}`), familyPath(kind, `${target}${suffix}`));
  const [pt, ...rest] = STAGED_FAMILY;
  await move(pt);
  try {
    for (const member of rest) await move(member);
  } finally {
    if (redesign) await markBaseRedesigned(target);
  }
}

async function stampLandedVoiceId(staging: string, voiceId: string, voiceUuid: string | undefined): Promise<void> {
  const path = qwenVoiceSidecarPath(staging);
  const json = await readJson<Record<string, unknown>>(path);
  if (!json || typeof json.voiceId !== 'string') return;
  const uuid = voiceUuid ?? null;
  if (json.voiceId === voiceId && (!('voiceUuid' in json) || json.voiceUuid === uuid)) return;
  await writeJsonAtomic(path, { ...json, voiceId, ...('voiceUuid' in json ? { voiceUuid: uuid } : {}) });
}

/* Would a base voice landing at `key` replace one? Yes too when only an emotion file of the old
   one is left there: it must not play beside the new voice (#6867). One shared recheck. */
const replacesVoice = (key: string): Promise<boolean> =>
  onRecheck(async () => {
    const names = [key, ...VARIANT_EMOTIONS.map((e) => `${key}__${e}`)];
    return (await Promise.all(names.map((n) => existsNow(qwenVoicePtPath(n))))).some(Boolean);
  });

/* #4040 — the base at `baseKey` was redesigned: give it a fresh `rev`, which makes
   every emotion variant designed against the old base stale in every book on the
   key (variant-base-rev.ts). When that json cannot be written, each variant's own json is
   given a `baseRev` that no base has, which makes it stale too (#6867). Best-effort after
   the move: the redesign has landed, so a variant whose json cannot be written either is
   logged (it stays in use until the next redesign) and never fails the request. */
export async function markBaseRedesigned(baseKey: string): Promise<void> {
  try {
    await stampBaseRedesign(baseKey);
  } catch (e) {
    console.error('[qwen-voice] could not mark a redesigned base voice; marking its old emotion variants instead', e);
    await Promise.all(
      VARIANT_EMOTIONS.map(async (emotion) => {
        const variant = `${baseKey}__${emotion}`;
        if (!(await exists(qwenVoicePtPath(variant)))) return;
        await stampVariantBaseRev(variant, nanoid()).catch((err) =>
          console.error('[qwen-voice] could not mark an old emotion variant; it stays in use', err),
        );
      }),
    );
  }
}

/* #4028 — evict ids from the sidecar's in-memory prompt cache (bounded,
   best-effort, like promote's evict): the landed key may still hold the embedding
   it replaced. */
async function evictSidecarVoices(voiceIds: string[]): Promise<void> {
  for (const voiceId of voiceIds) {
    try {
      await fetch(`${getResolvedSidecarUrl()}/qwen/evict-voice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ voiceId }),
        signal: AbortSignal.timeout(EVICT_FETCH_TIMEOUT_MS),
      });
    } catch {
      /* sidecar unreachable, or the evict timed out (AbortError) — non-fatal */
    }
  }
}

/* PR #4007 pass 11 (owner decision: share a first design) — a first design of a
   never-designed legacy key (`qwen-<linkId>` has no `.pt`) by a row on its own
   uuid (`uuid`), whose key gets its first file from this write (a landing or a
   promote); the write shares the design. */
interface FirstDesignShare {
  linkId: string;
  uuid: string;
}

/* P12-1 — the row declined some book ("Don't reuse"): its voice is its own. */
export const hasDeclineMarker = (c: CastCharacter): boolean => ((c as MarkedCharacter).declinedVoiceFrom ?? []).length > 0;

/* PR #4109 review pass 4 (🟠1) -- an unconfirmed mint's or isolation's stamp, with the decline
   flag when the row it moves carries the marker, or, for an isolation, leaves a "Don't reuse"
   voice (#6712; separated-voices.ts). */
const declinedIf = <S extends object>(declined: boolean, stamp: S): S & { declined?: true } =>
  declined ? { ...stamp, declined: true } : stamp;

/* #4074 — does a consented clone sit on the row's own voice anywhere in the series? A
   row on a separated uuid (any separated-voice record, separated-voices.ts: a "Don't
   reuse" separation, or a mint or isolation before Confirm) shares that voice with only
   the rows that hold the same uuid, so only those count: a clone on the declined book's
   row is on the voice this row left. Any other row (no uuid, an ordinary shared one, a
   stale marker) keeps the full `voiceId` scan -- what applyOverrideToCastFiles decides. */
export async function seriesClonedOnRowsVoice(
  character: CastCharacter,
  seriesFilter: { author: string; series: string } | undefined,
  bookDir?: string,
): Promise<boolean> {
  return hasClonedSlotAmongMatches(
    character.voiceId ?? character.id,
    seriesFilter,
    undefined,
    bookDir,
    await separatedUuidOf(character),
    bookDir ? { bookDir, characterId: character.id } : undefined,
  );
}

/* The row's uuid when any separated-voice record exists for it ("Don't reuse" or an
   OwnStamp alike), else undefined. */
async function separatedUuidOf(character: CastCharacter): Promise<string | undefined> {
  const uuid = character.voiceUuid;
  return uuid && (await isSeparatedVoice(uuid)) ? uuid : undefined;
}

/* #4074 — a base design the series clone scan refused after the uuid step and before the
   landing: nothing was written for the design (the staged files are removed). The two
   base callers map it to `clone_protected` / `already_cloned`. The core stamps the uuid
   step's answer on it: a step that separated the row persists even though the landing
   refused, and the single route tells the open tab. */
export class SeriesCloneRefusedError extends Error {
  voiceUuid?: string;
  separated = false;
  constructor() {
    super('A consented clone sits on this voice elsewhere in the series.');
    this.name = 'SeriesCloneRefusedError';
  }
}

/* PR #4007 pass 13 (owner decision: a voice "Don't reuse" created is never shared
   with anyone outside the chain that moved with it) — may a first design of this
   row's voice be shared at all? Only an ordinary series voice: the row is on a
   uuid that no separation recorded (separated-voices.ts), whichever row on it
   designs, and the row itself declined nothing (a row marked before decline
   recorded its uuid is on a voice of its own too). */
async function isOrdinarySeriesVoice(c: CastCharacter | undefined): Promise<boolean> {
  return !!c?.voiceUuid && !hasDeclineMarker(c) && !(await isSeparatedVoice(c.voiceUuid));
}

/* #4948, #6597, #7011 -- the tests a first design is shared under: undefined when they cannot be told,
   as the design has landed by then and nothing is shared. Asked before the design stores a slot on
   its row, or the plan 317 rule would read that new voice as the row's own. */
async function shareTests(bookDir: string, characterId: string): Promise<{ apart: ApartTest; stranger: ApartTest; otherLanguage: ApartTest } | undefined> {
  try {
    return {
      apart: await apartFromOrigin({ bookDir, characterId }),
      stranger: await strangerToOrigin({ bookDir, characterId }),
      otherLanguage: await otherLanguageThan(bookDir),
    };
  } catch (e) {
    console.error('[qwen-voice] could not share a first design with a linked book', e);
    return undefined;
  }
}

/* Under the landing's locks, after its file landed: stamp `share.uuid` (and, for a
   design the caller persists, the slot) onto the rows still on the never-designed
   key in the row's own book and in `others` (each locked, in the series, its cast
   confirmed) that are the same person, so the series keeps one shared voice. Nothing at all unless the
   voice is an ordinary series voice (isOrdinarySeriesVoice: P12-1, pass 13); never a row that declined the
   designing book; never a row on another voice (a uuid, a cloned or library slot,
   a slot naming another key); nothing when the row has left the uuid or the
   legacy key gained a file. A write
   that fails is logged: the design has landed, and a row it missed keeps its own
   (empty) legacy key. */
async function shareFirstDesign(
  p: Pick<DesignQwenVoiceParams, 'bookDir' | 'bookId' | 'seriesFilter' | 'persistSlot'> & {
    /** A Keep: the language of her book. Each row gets the slot name as withKeptSlot gives it. */
    keptLanguage?: string;
  },
  share: FirstDesignShare,
  landed: MarkedCharacter,
  voiceId: string,
  others: BookHandle[],
  writeCast: CastWriter,
  tests: Awaited<ReturnType<typeof shareTests>>,
): Promise<void> {
  const series = p.seriesFilter;
  if (landed.voiceUuid !== share.uuid || !series) return;
  /* P12-1, pass 13 — a voice "Don't reuse" created is shared with no other row, in
     any book (the declined book's rows and the rows still on the voice it left are
     the same voice), whichever row on it designs. Re-checked under the locks. */
  if (!(await isOrdinarySeriesVoice(landed))) return;
  if (!(await exists(qwenVoicePtPath(`qwen-${share.uuid}`)))) return;
  const legacyKey = `qwen-${share.linkId}`;
  if (await exists(qwenVoicePtPath(legacyKey))) return;
  /* #4948 -- nor with a row kept apart from this one, or one that borrows from such a row.
     #6597 -- nor with somebody else on the link id (plan 317, decision 7): the next design of that
     row would write this one's file. */
  /* #7011 -- nor with a book of another language: it has a voice of its own. */
  if (!tests) return;
  const { apart, stranger, otherLanguage } = tests;
  const takes = (c: MarkedCharacter, otherBook: boolean): boolean => {
    const slot = c.overrideTtsVoices?.qwen as { name?: string; libraryUuid?: string } | undefined;
    if (c.voiceUuid || (c.voiceId ?? c.id) !== share.linkId || characterHasClonedSlot(c)) return false;
    if (slot?.libraryUuid || (slot?.name && slot.name !== legacyKey)) return false;
    return !otherBook || !(c.declinedVoiceFrom ?? []).includes(p.bookId);
  };
  const stamp = (c: MarkedCharacter, dir: string): MarkedCharacter => {
    noteMintedKey(dir, c.id, legacyKey, `qwen-${share.uuid}`); // #6897, as the mint's walk does
    const named = (row: MarkedCharacter): MarkedCharacter => ({
      ...row,
      overrideTtsVoices: { ...row.overrideTtsVoices, qwen: { ...row.overrideTtsVoices?.qwen, name: voiceId } },
    });
    const stamped = { ...c, voiceUuid: share.uuid };
    const next = p.persistSlot
      ? named(stamped)
      : p.keptLanguage === undefined
        ? stamped
        : c.overrideTtsVoices?.qwen?.name
          ? named(stamped)
          : withKeptSlot(stamped, voiceId, p.keptLanguage);
    /* #6391 -- a linked row that is given this design has it as lent. */
    return lendDesign(keepLent(c, next), share.uuid, followed.get(c));
  };
  const load = createWorkspaceCastLoader();
  /* The row each linked row follows, read before the stamp. */
  const followed = new Map<CastCharacter, CastCharacter>();
  let shared = false;
  const books = [
    { dir: p.bookDir, otherBook: false },
    ...others
      .filter(
        (b) =>
          b.state.castConfirmed &&
          b.state.isStandalone !== true &&
          b.state.author === series.author &&
          b.state.series === series.series,
      )
      .map((b) => ({ dir: b.bookDir, otherBook: true })),
  ];
  for (const { dir, otherBook } of books) {
    try {
      const cast = await readJson<CastFile>(castJsonPath(dir));
      if (!cast?.characters) continue;
      for (const c of cast.characters as FollowerRow[]) {
        const { bookId, characterId } = c.matchedFrom ?? {};
        const linked = bookId ? (await load(bookId))?.find((r) => r.id === characterId) : undefined;
        if (linked) followed.set(c, linked);
      }
      let changed = false;
      const characters = cast.characters.map((c) => {
        if (!takes(c as MarkedCharacter, otherBook) || borrowsVoiceLink(c, cast.characters)) return c;
        if (apart(c, dir) || stranger(c, dir) || otherLanguage(c, dir)) return c;
        changed = true;
        return stamp(c as MarkedCharacter, dir);
      });
      if (changed) await writeCast(dir, { ...cast, characters });
      shared ||= changed;
    } catch (e) {
      console.error('[qwen-voice] could not share a first design with a linked book', e);
    }
  }
  /* #6391 -- the row the design was made on has it as lent too when it is linked and another row was
     written with it. */
  if (!shared || !(landed as BorrowableRow).matchedFrom) return;
  try {
    const cast = await readJson<CastFile>(castJsonPath(p.bookDir));
    if (!cast?.characters) return;
    const characters = cast.characters.map((c) =>
      c.id === landed.id && c.voiceUuid === share.uuid ? lendDesign(c as FollowerRow, share.uuid) : c,
    );
    await writeCast(p.bookDir, { ...cast, characters });
  } catch (e) {
    console.error('[qwen-voice] could not mark a first design as lent', e);
  }
}

interface KeptVoice {
  realVoiceId: string;
  realFileName: string;
  voiceUuid?: string;
  first?: FirstKeptDesign;
}
/* #6391 -- the follow step of a Keep (plan 317 part 3). Called after the Keep's protective moves and
   before it writes her voice, with no book-op and no cast lock held; what it answers runs after the
   Keep's locks. voice-follow.ts
   hands it over: that file imports this one, so this one cannot import it. */
type FollowKeep = () => Promise<object>;
type KeepFollowStep = (p: {
  bookId: string;
  characterId: string;
  bookDir: string;
  rows: CastCharacter[];
}) => Promise<FollowKeep | undefined>;
let keepFollowStep: KeepFollowStep | undefined;
export function setKeepFollowStep(step: KeepFollowStep): void {
  keepFollowStep = step;
}
/* PR #4007 pass 12 — a promote that wrote the first real file for a never-designed
   key (`first`): the caller holds the book-ops and the cast locks of `own` and
   `others`. The row is re-read (a decline between the promote's own write and
   here may have moved it, which shareFirstDesign's uuid check then refuses). Each
   row it shares with gets the slot name too (#6391): no Save may follow. */
interface FirstKeptDesign extends FirstDesignShare {
  voiceId: string;
}
async function shareKeptDesign(
  own: BookHandle,
  others: BookHandle[],
  seriesFilter: { author: string; series: string } | null,
  first: FirstKeptDesign,
  characterId: string,
  writeCast: CastWriter,
): Promise<void> {
  await shareKeptWithSeries(own, others, seriesFilter, first, characterId, writeCast);
  /* #6391 -- then her own slot name. */
  const cast = await readJson<CastFile>(castJsonPath(own.bookDir));
  const at = cast?.characters?.findIndex((c) => c.id === characterId) ?? -1;
  if (!cast?.characters || at < 0 || cast.characters[at].voiceUuid !== first.uuid) return;
  const named = withKeptSlot(cast.characters[at], first.voiceId, bookStateLanguage(own.state));
  if (named === cast.characters[at]) return;
  const characters = cast.characters.map((c, i) => (i === at ? named : c));
  await writeCast(own.bookDir, { ...cast, characters }).catch((e) =>
    console.error('[qwen-voice] promote: could not name the kept voice on her row', e),
  );
}

async function shareKeptWithSeries(
  own: BookHandle,
  others: BookHandle[],
  seriesFilter: { author: string; series: string } | null,
  first: FirstKeptDesign,
  characterId: string,
  writeCast: CastWriter,
): Promise<void> {
  /* F8 — a Keep in a book whose cast is not confirmed shares nothing. */
  if (!seriesFilter || !own.state.castConfirmed) return;
  const row = (await readJson<CastFile>(castJsonPath(own.bookDir)))?.characters?.find((c) => c.id === characterId);
  if (!row) return;
  const tests = await shareTests(own.bookDir, characterId);
  const keptLanguage = bookStateLanguage(own.state);
  await shareFirstDesign({ bookDir: own.bookDir, bookId: own.bookId, seriesFilter, keptLanguage }, first, row as MarkedCharacter, first.voiceId, others, writeCast, tests);
}

/* #4028 — the final step: under the row's book-op and cast lock (the locks a
   decline holds while it moves rows), read the row's CURRENT key and move the
   staged render and its audition onto it. The caller holds the design lock.
   P11-5 — the current key must be the one the design may land on (`watcher`: the
   start key, moved only by the design's own uuid step and by a separation that
   moved the row); any other change throws DesignVoiceChangedError and the caller
   discards the render.
   A base design that writes the first file of the row's uuid key (P12-4: however
   the uuid was minted, a Cancel or a discarded landing included) also takes the
   book-ops and cast locks of the other books with a row on the never-designed
   legacy key, and shares the design with them (shareFirstDesign), unless the
   voice is not an ordinary series voice (isOrdinarySeriesVoice: P12-1, pass 13). The holders are planned lock-free and the
   rule is re-decided under the locks. When one of those books is gone by then,
   it lands on the row's own book alone. */
async function landStagedDesign(
  p: DesignQwenVoiceParams,
  staging: string,
  calibrationText: string,
  watcher: { key: string },
  /** #4040 — a variant design: the base `rev` read when its render began. */
  variantBaseRev?: string,
  /** F8 — the series a first design is shared with: none in an unconfirmed book. */
  shareSeries?: { author: string; series: string },
  /** #6429 -- the design moved the row to a copy, so no other row can be on its key. */
  newKey?: boolean,
  /** #6597 -- the uuid step made the key. A mint stamps every row on the link id, so the rows that
      keep their voice still have to move off it. */
  minted?: boolean,
  /** #6391 -- the book's cast is confirmed. */
  confirmed = true,
): Promise<{ voiceId: string; url: string; voiceUuid?: string }> {
  const audition = (voiceName: string) =>
    voiceSampleFileName({ cacheScope: p.sampleVoiceId, modelKey: p.modelKey, text: calibrationText, voiceName });
  const moved = () => new RetryableForkError('This book moved while the voice was being designed; try again.');
  const mayShare = !p.emotion && !p.preview && !!shareSeries;
  /* The first-design rule for a row: on an ordinary series voice (its own uuid,
     not one "Don't reuse" created), and no file at its key yet (this write creates
     it). */
  const firstDesignOf = async (c: CastCharacter | undefined): Promise<FirstDesignShare | undefined> =>
    mayShare && c?.voiceUuid && (await isOrdinarySeriesVoice(c)) && !(await exists(qwenVoicePtPath(`qwen-${c.voiceUuid}`)))
      ? { linkId: c.voiceId ?? c.id, uuid: c.voiceUuid }
      : undefined;
  /* #6821 -- a preview of an emotion stores nothing on the row, which may still speak through its
     link. */
  const baseKeyOf = async (row: CastCharacter): Promise<string> =>
    qwenStorageKey(p.emotion ? await withLinkedVoice(row) : row, p.characterId);
  /* Why this design may not land on `row`; decided again under the lock. */
  const refusalOf = async (row: CastCharacter): Promise<Error | undefined> => {
    const base = await baseKeyOf(row);
    if (base !== watcher.key) return new DesignVoiceChangedError();
    if (p.skipIfSlotted && row.overrideTtsVoices?.qwen?.name) return new DesignSlotTakenError();
    /* #4074 -- before anything is written: a refusal here leaves the key, its rev and
       every row's slots as they were. */
    if (p.refuseIfSeriesCloned && !p.emotion && !p.preview && (await seriesClonedOnRowsVoice(row, shareSeries, p.bookDir))) {
      return new SeriesCloneRefusedError();
    }
    return undefined;
  };
  /* The landing proper; the caller holds the row's book's cast lock (and those of
     `others`) and passes `writeCast` built inside it. */
  const land = async (others: BookHandle[], writeCast: CastWriter) => {
    const cast = await readCast(p.bookDir);
    const row = cast?.characters?.find((c) => c.id === p.characterId);
    if (!row) throw new CharacterGoneError();
    const refusal = await refusalOf(row);
    if (refusal) throw refusal;
    const base = await baseKeyOf(row);
    if (!p.preview && !newKey) await refuseIfGroupAppeared(p, base); // #6597
    const designed = p.emotion ? `${base}__${p.emotion}` : base;
    const voiceId = p.preview ? previewVoiceIdFor(designed, p.bookId, p.characterId) : designed;
    const sharing = await firstDesignOf(row); // decided before the move creates the file
    /* #4040 — a base design over an existing base is a redesign (decided before the
       move, like `sharing`); a first design, a preview and a variant are not. */
    const redesign = !p.emotion && !p.preview && (await replacesVoice(base));
    await whileSaving(voiceId, async () => {
      /* A variant (or its preview) records the base it was rendered against in its
         STAGED json, so the json is complete the moment the move lands it: a copy
         of the key at any point after (the #4037 mint's refresh) carries it. */
      if (p.emotion) {
        await stampVariantBaseRev(staging, variantBaseRev).catch((e) =>
          console.error('[qwen-voice] could not record the base an emotion variant was designed against', e),
        );
      }
      /* The sidecar wrote its own `voiceId` (the staging key) into the json; point
         it at the key it lands on, before the move so the landed json is complete.
         Best-effort: nothing reads the field. */
      await stampLandedVoiceId(staging, voiceId, row.voiceUuid ?? undefined).catch((e) =>
        console.error('[qwen-voice] could not record the landed key in the voice json', e),
      );
      await moveStaged(staging, voiceId, redesign); // P11-2
      /* #6429 -- a design of its own: no longer the voice it was copied from. */
      if (!p.emotion && !p.preview) {
        await clearCopiedFrom(voiceId).catch((e) =>
          console.error('[qwen-voice] could not drop the copy record from a designed voice', e),
        );
      }
    });
    const tests = sharing ? await shareTests(p.bookDir, p.characterId) : undefined;
    if (!p.emotion && !p.preview && cast) {
      let changed = false;
      let characters = cast.characters;
      if (p.persistSlot) {
        /* #6391 -- the slot never goes onto another character's kept voice on the same key. */
        const stranger = await strangersTo({ bookDir: p.bookDir, characterId: p.characterId }, { design: true });
        const apart = await apartFromOrigin({ bookDir: p.bookDir, characterId: p.characterId }, true); // #6604
        characters = characters.map((c) => {
          if (c.overrideTtsVoices?.qwen || characterHasClonedSlot(c) || qwenStorageKey(c, c.id) !== base) return c;
          if (c.id !== p.characterId && (borrowsVoiceLink(c, cast.characters) || apart(c, p.bookDir))) return c; // #6243
          if (stranger(c, p.bookDir)) return c;
          changed = true;
          const next = { ...c, overrideTtsVoices: { ...c.overrideTtsVoices, qwen: { name: voiceId } } };
          /* #6391 -- a uuid that came through the link takes the slot with it. */
          return confirmed && lentUuidOf(c) ? lendDesign(next, c.voiceUuid!) : next;
        });
      }
      characters = characters.map((c) => {
        if (c.id !== p.characterId) return c;
        const next = asDesigned(c, voiceId, confirmed);
        changed ||= next !== c;
        return next;
      });
      if (changed) await writeCast(p.bookDir, { ...cast, characters });
    }
    if (sharing) await shareFirstDesign({ ...p, seriesFilter: shareSeries }, sharing, row as MarkedCharacter, voiceId, others, writeCast, tests);
    const landedAudition = audition(voiceId);
    await rm(voiceSampleFilePath(landedAudition), { force: true });
    await rename(voiceSampleFilePath(audition(staging)), voiceSampleFilePath(landedAudition)).catch(() => {});
    return { voiceId, url: voiceSamplePublicUrl(landedAudition), voiceUuid: row.voiceUuid ?? undefined };
  };
  /* #6429 -- the rows that left this voice move off it now, only when the design is about to land. */
  if (!p.preview && !newKey) {
    const row = (await readCast(p.bookDir))?.characters?.find((c) => c.id === p.characterId);
    if (!row) throw new CharacterGoneError(); // #6665
    if (!(await refusalOf(row)) && (await exists(qwenVoicePtPath(staging)))) {
      await moveOwnVoiceHolders(p, watcher.key, { minted });
    }
  }
  const planned = await firstDesignOf(
    (await readJson<CastFile>(castJsonPath(p.bookDir)))?.characters?.find((c) => c.id === p.characterId),
  );
  const shareIds = planned ? await legacyKeyHolderBookIds(p.bookDir, planned.linkId, shareSeries) : [];
  let out: Awaited<ReturnType<typeof land>> | typeof BOOK_GONE = BOOK_GONE;
  if (shareIds.length) {
    out = await withBookOps([p.bookId, ...shareIds], async (books) => {
      const own = books.find((b) => b.bookId === p.bookId);
      if (!own || resolve(own.bookDir) !== resolve(p.bookDir)) throw moved();
      const others = books.filter((b) => b !== own);
      return withCastLocks([own.bookDir, ...others.map((b) => b.bookDir)], () =>
        land(others, (dir, cast) => writeJsonAtomic(castJsonPath(dir), cast)),
      );
    });
  }
  if (out === BOOK_GONE) {
    out = await withBookOp(p.bookId, async (located) => {
      if (resolve(located.bookDir) !== resolve(p.bookDir)) throw moved();
      return withCastLock(p.bookDir, () => land([], (dir, cast) => writeJsonAtomic(castJsonPath(dir), cast)));
    });
  }
  if (out === BOOK_GONE) throw new CharacterGoneError('Book no longer exists.');
  await evictSidecarVoices([staging, out.voiceId]);
  return out;
}

export async function designQwenVoiceForCharacter(p: DesignQwenVoiceParams): Promise<DesignQwenVoiceResult> {
  /* #1954 — a VARIANT of a cloned voice is refused, not anchored. The guard
     sits here, at the choke point where the anchor is computed, because that
     is what made the defect reachable: `qwenStorageKey` below derives a
     DESIGNED-voice key (`qwen-<voiceUuid|voiceId>`), while a cloned voice's
     artifact lives at `qwen-<libraryUuid>` — a key `qwenStorageKey` cannot
     produce. So the mint anchored to a different voice's `.pt` (or to
     nothing), and wrote the variant under a key the render path never looks
     up (`pickVoiceForEngine` resolves a cloned qwen slot to
     `qwen-<libraryUuid>`, so `pickEmotionVariantVoice` asks for
     `qwen-<libraryUuid>__<emotion>`). Same `qwenStorageKey`-vs-`libraryUuid`
     confusion documented at tts/verify-designed-voice-language.ts:45-47.

     WHY REFUSE rather than fix the anchor (the issue left the choice open):
     `mint_variant` (tts-sidecar/main.py) would in fact accept a cloned `.pt`
     — a clone prompt and a designed prompt are the same `create_voice_clone_
     prompt` object — so anchoring is technically possible. It is nonetheless
     the wrong answer here, for three reasons that all point the same way:

       1. A minted variant is not the person's voice; it is the 1.7B model's
          re-performance of them, decoded and re-distilled through an
          emotion instruct ("explosive, furious rage"). Whether a consented
          clone may be re-performed that way is a product/consent decision
          — the consent record (personName/relationship/permittedUse) has no
          dimension for it — not something a bug fix should settle silently.
       2. The variant would be UNERASABLE by consent revocation.
          `purgeCloneArtifacts` (workspace/purge-clone-artifacts.ts) matches
          on `name === key || name.startsWith(key + '.')`; the boundary is a
          literal `.`, so `qwen-<uuid>__angry.pt` matches neither. Revoke
          would report clean erasure while a derived artifact of a real
          person survived on disk — the exact class of hole that module was
          written to close.
       3. `mint_variant` never writes `"clone": true` into the variant
          manifest, so the variant would also lose its clone provenance at
          the sidecar level. Fixing that reaches into main.py, and covering
          (2) reaches into the consent-erasure module — i.e. correct
          anchoring is a feature with its own blast radius, and features go
          through design, not through this fix.

     Whole-character `characterHasClonedSlot` (the fail-safe, provenance-only
     predicate), matching the base branch at cast-design.ts and the identical
     guard in single-design.ts — deliberately NOT the uuid-validating
     resolution predicates, so a malformed cloned slot still refuses. A
     coqui-cloned character loses nothing: `pickEmotionVariantVoice` is a
     strict no-op for every engine except qwen, so a qwen variant would never
     have been read for it anyway.

     Unreachable from the two callers today (the route below answers 409 first
     and the bulk job skips first) — deliberately. This is the invariant; those
     are the two places that report it nicely. */
  if (p.emotion && characterHasClonedSlot(p.character)) {
    throw new Error(clonedVariantRefusal(p.character.name ?? p.characterId));
  }
  if (p.emotion && hasMyVoiceQwenSlot(p.character)) {
    throw new Error(myVoiceVariantRefusal(p.character.name ?? p.characterId));
  }
  /* The base a variant anchors on (read, never written; re-read when the span
     starts) and the private key the render writes; the key the design lands on
     is read only in landStagedDesign. */
  let baseVoiceId = qwenStorageKey(p.character, p.characterId);
  const voiceId = `qwen-staging-${nanoid()}`;
  const calibrationText = buildSampleText(toVoiceLike(p.character), buildHintFromCast(p.character));
  const stagedAudition = voiceSampleFileName({
    cacheScope: p.sampleVoiceId,
    modelKey: p.modelKey,
    text: calibrationText,
    voiceName: voiceId,
  });

  const tag = watchTag(p.bookId, p.characterId);
  /* F8 — the series this design shares with (none in an unconfirmed book). */
  let shareSeries: { author: string; series: string } | undefined;
  const mintHolds: Array<() => void> = []; // #6897
  let split: Awaited<ReturnType<typeof splitUnheardQwen>>; // #6391
  return withDesignLock(p.bookDir, async () => {
    try {
      /* P11-5 — the key this design may land on, read with the anchor under the
         book's cast lock as the span starts (a separation writes under it). */
      const watcher = await withCastLock(p.bookDir, async () => {
        const stored = (await readJson<CastFile>(castJsonPath(p.bookDir)))?.characters?.find((c) => c.id === p.characterId);
        if (!stored) throw new CharacterGoneError();
        const start = p.emotion ? await withLinkedVoice(stored) : stored; // #6821
        if (p.emotion) await refuseIfNoBaseVoice(stored, start);
        baseVoiceId = qwenStorageKey(start, p.characterId);
        const w: DesignWatcher = {
          key: baseVoiceId,
          linkId: start.voiceId ?? start.id,
          variant: !!p.emotion,
          dir: resolve(p.bookDir),
        };
        designWatchers.set(tag, w);
        markRowDesigning(p.bookId, p.characterId); // #6304
        return w;
      });
      /* #4040 — the base `rev` this variant is recorded against, read before the
         render: a base redesign that lands DURING the render leaves the variant
         stale (recorded against the old rev), the safe direction. A redesign
         stamps its new rev only after its `.pt` is in place, and the sidecar's
         mint reads the base `.pt` on disk (its cached copy is checked against
         the file), so a variant that records the new rev was made from the new
         base, even before the redesign's evictSidecarVoices runs or if it fails. */
      let variantBaseRev: string | undefined;
      if (p.emotion) {
        try {
          variantBaseRev = await readBaseRev(baseVoiceId);
        } catch (err) {
          /* A node fs error (EBUSY) is curated by the route's own fs branch; a
             torn / unparseable json is not one, and its V8 parse message must not
             reach the body (nor be mapped as a sidecar failure): a fixed sentence. */
          if (isFsError(err)) throw err;
          console.error('[qwen-voice] base json unreadable for a variant design', err);
          throw new RetryableForkError('The base voice could not be read right now; try again.');
        }
      }
      await refuseDesignIfSeriesUnreadable(p, baseVoiceId);
      const rendered = await renderStaged();
      /* Before the uuid step: a key some other writer changed during the render
         (a link) would send the mint across the wrong link. */
      const rows = (await readJson<CastFile>(castJsonPath(p.bookDir)))?.characters ?? [];
      const stored = rows.find((c) => c.id === p.characterId);
      if (!stored) throw new CharacterGoneError();
      const now = p.emotion ? await withLinkedVoice(stored) : stored; // #6821
      if (p.emotion) await refuseIfNoBaseVoice(stored, now);
      /* #4072 -- another book's design of this link minted and stamped the row mid-render. */
      if (qwenStorageKey(now, p.characterId) === watcher.mintedTo) watcher.key = watcher.mintedTo;
      if (qwenStorageKey(now, p.characterId) !== watcher.key) throw new DesignVoiceChangedError();
      /* F8 (owner decision: "not until confirmed") — in a book whose cast is not
         confirmed, a link may be a wrong auto-proposed match: a design there (base
         or emotion) first moves a row whose key another book holds onto a uuid of
         its own (isolateUnconfirmedRow), a base design mints the row's own uuid
         (book-scoped), and nothing is shared with the series, neither the mint's
         walk nor a first design. A state.json that cannot be read is not
         "unconfirmed" (review pass 1): the design refuses and writes nothing. */
      const confirmed = await bookCastConfirmedOrRetry(p.bookDir);
      shareSeries = confirmed ? p.seriesFilter : undefined;
      /* #6392 -- the design has a result: a row on a voice another character holds moves off it
         now, so nothing has to be put back when a design lands nothing. The move is whole or not
         at all, and a failure after it leaves her on a copy that sounds the same. It runs before
         the isolation below, which would move the holder along by the shared link id. A preview
         moves at Keep. A link made under the render is not this design's to drop. */
      let current = now;
      let movedFrom: string | undefined;
      if (!p.preview && now.voiceId && now.voiceId !== watcher.linkId) throw new DesignVoiceChangedError();
      /* #6429 -- one of a group (a row with a voice of its own and the rows that follow it) takes
         the whole group off a file another character renders, a row with a "Don't reuse" mark
         included, so it needs no separation of its own below. Only when the design is about to
         land: not over a voice picked during the render, a series clone, or a lost render. */
      const lands =
        !p.preview &&
        !(p.skipIfSlotted && now.overrideTtsVoices?.qwen?.name) &&
        !(p.refuseIfSeriesCloned && !p.emotion && (await seriesClonedOnRowsVoice(now, shareSeries, p.bookDir))) &&
        (await exists(qwenVoicePtPath(voiceId)));
      if (lands) await keepLinkedVoices(p); // #7011
      /* #6391 -- a filled gap behind a voice of her own: the design leaves the linked one alone. */
      if (lands) split = await splitUnheardQwen(p, !!p.emotion);
      if (split) {
        const row = (await readRows(p.bookDir)).find((c) => c.id === p.characterId);
        if (!row) throw new CharacterGoneError();
        movedFrom = watcher.key;
        current = row;
        watcher.key = split.key;
        await notePreviewRowMoved(movedFrom, watcher.key, p.bookId, p.characterId);
      } else if (!p.preview && now !== stored) {
        await storeLinkedVoice(p.bookDir, p.characterId, qwenStorageKey(now, p.characterId));
      }
      if (lands && !split && (confirmed || p.moveOffUnreadable)) {
        /* #6601 -- off a key a broken book may be on; else the group rule. */
        const left = !!p.moveOffUnreadable && (await leaveUnreadableKey(p, watcher.key, confirmed));
        if (!left && confirmed) await moveOwnGroup(p, watcher.key);
        const grouped = (await readRows(p.bookDir)).find((c) => c.id === p.characterId);
        const groupedKey = grouped ? qwenStorageKey(grouped, p.characterId) : '';
        if (grouped && groupedKey === watcher.mintedTo) {
          /* #4072 -- another design of this link minted and stamped her row since it was read:
             that is the voice to land on. The landing still asks who else is on it. */
          current = grouped;
          watcher.key = groupedKey;
        } else if (grouped && groupedKey !== qwenStorageKey(now, p.characterId)) {
          /* A key no move here gave her came with a link or a voice made meanwhile. */
          if (groupedKey !== watcher.movedTo) throw new DesignVoiceChangedError();
          movedFrom = qwenStorageKey(now, p.characterId);
          current = grouped;
          watcher.key = groupedKey;
          watcher.linkId = grouped.voiceId ?? grouped.id;
          await notePreviewRowMoved(movedFrom, watcher.key, p.bookId, p.characterId);
        }
      }
      const onEntry = await isLibraryVoiceUuidOnRecheck(current.voiceUuid);
      if (!p.preview && (current.voiceId || onEntry)) {
        const minted = () => watcher.mintedTo;
        const moved = await readRowForDesign(p.bookDir, p.characterId, !!p.emotion, false, watcher.key, minted);
        if (!moved) throw new CharacterGoneError(); // #6665
        if ((onEntry ? moved.voiceUuid !== current.voiceUuid : !moved.voiceId)) {
          const from = watcher.key;
          current = moved;
          watcher.key = qwenStorageKey(moved, p.characterId);
          watcher.linkId = moved.voiceId ?? moved.id;
          await notePreviewRowMoved(from, watcher.key, p.bookId, p.characterId);
          movedFrom = from;
        }
      }
      /* #6429 -- a declined row's separation moves rows by link id, so a holder in this book leaves
         first, with the rows that follow it. */
      const keyBeforeStep = qwenStorageKey(current, p.characterId);
      if (!p.preview && confirmed && (await needsDesignSeparation(p.bookDir, current))) {
        await moveOwnVoiceHolders(p, keyBeforeStep, { leaving: true });
      }
      /* Review pass 2 — a preview moves nothing (it lands on a `-preview` sibling), so
         it isolates nothing: Cancel must leave the row as it was. Keep isolates. */
      if (!confirmed && !p.preview) await isolateUnconfirmedRow(p.bookDir, p.characterId);
      /* Review pass 3 (D) -- a preview in an unconfirmed book mints and separates
         nothing either: it stages under the row's current key, and Keep
         (isolateForKeep) separates or mints and carries it. So does a preview of a row
         that borrows its link: the uuid step would move the rows on that link id. #6821 -- and of a
         row that speaks through its link, whose uuid is not on disk. */
      /* #6391 -- nor of a row whose design will go to a new uuid: Keep moves her. */
      const stagedOnly =
        !!p.preview &&
        (!confirmed || now !== stored || borrowsVoiceLink(now, rows) || !!(await unheardQwenDesign(p)));
      const step: UuidStep = stagedOnly
        ? { uuid: now.voiceUuid ?? undefined, separated: false }
        : p.emotion
          ? await forkDeclinedVoiceUuidIfShared(p.bookDir, p.characterId)
          : await ensureCharacterVoiceUuidStep(p.bookDir, p.characterId, shareSeries, !confirmed, mintHolds);
      const uuid = stagedOnly ? step.uuid : requireDesignVoiceUuid(current, !!p.emotion, step.uuid);
      /* The uuid step's own move: a separation already moved the watcher, and a
         first mint gives a row that had no uuid its new key. A row that had one and
         now answers another, unannounced, was changed by some other writer; a link
         that landed during the step changed the row's link id. Both are discarded. */
      if (uuid && `qwen-${uuid}` !== watcher.key) {
        if (current.voiceUuid) throw new DesignVoiceChangedError();
        watcher.key = `qwen-${uuid}`;
      }
      /* A move that dropped her uuid gets its final key only here. */
      if (movedFrom) await notePreviewRowMoved(movedFrom, watcher.key, p.bookId, p.characterId);
      const after = (await readJson<CastFile>(castJsonPath(p.bookDir)))?.characters?.find((c) => c.id === p.characterId);
      if (after && (after.voiceId ?? after.id) !== watcher.linkId) throw new DesignVoiceChangedError();
      let landed: Awaited<ReturnType<typeof landStagedDesign>>;
      try {
        const minted = watcher.key !== keyBeforeStep;
        /* #7011 -- a row that only gave up a borrowed link is still on the key it had. */
        const newKey = !!movedFrom && movedFrom !== watcher.key;
        /* #6391 -- the slot a split wrote is this design's own, not one taken meanwhile. */
        const landing = split ? { ...p, skipIfSlotted: false } : p;
        landed = await landStagedDesign(landing, voiceId, calibrationText, watcher, variantBaseRev, shareSeries, newKey, minted, confirmed);
      } catch (err) {
        if (err instanceof SeriesCloneRefusedError) {
          err.voiceUuid = uuid;
          err.separated = step.separated || !!watcher.separated;
        }
        throw err;
      }
      return { ...rendered, ...landed, separated: step.separated || !!watcher.separated || !!split, seriesShared: !!shareSeries };
    } catch (e) {
      await split?.undo();
      await removeStaged(voiceId, stagedAudition);
      /* The sidecar cached the staged render's prompt under this one-off id; a failed
         design never lands it, so drop it too (bounded, best-effort, like the landing's
         evict) or every failed design grows the cache (#4031 final review). */
      await evictSidecarVoices([voiceId]);
      if (e instanceof SidecarDesignError && e.status === 0) scheduleLateStagingSweep(voiceId, stagedAudition);
      throw e;
    } finally {
      for (const release of mintHolds) release();
      designWatchers.delete(tag);
      clearRowDesigning(p.bookId, p.characterId);
    }
  });

  async function renderStaged(): Promise<Omit<DesignQwenVoiceResult, 'voiceUuid'>> {
    const { withGpuLoad } = await import('../gpu/gpu-load.js');
    const { engineDeviceIsGpu } = await import('../gpu/engine-device.js');
    /* withGpuLoad's eviction-guard hint. Sidecar op — VRAM arbitration now
       lives in the sidecar's capacity admission (behind SEG_CAPACITY_ADMISSION),
       not a Node-side GPU token here; flag off, this runs in the normal
       sequential workflow (design happens in cast-review, poolWidth=1 renders
       serialize), matching the whole feature's flag-off model. */
    const onGpu = engineDeviceIsGpu('qwen');
    return withGpuLoad(async () => {
      const sidecarUrl = getResolvedSidecarUrl();

      /* Task 9 — the sidecar-POST + audition-cache mechanics now live in the
         scope-agnostic core; this thin wrapper just binds the character-coupled
         captures (sample scope, model key, cancel signal, log context). */
      const postDesignAndCache = (
        target: string,
        fetchBody: string,
        outVoiceId: string,
        purpose?: 'design' | 'mint',
      ): Promise<{ voiceId: string; url: string }> =>
        postDesignAndCacheAudition({
          target,
          fetchBody,
          outVoiceId,
          purpose,
          cacheScope: p.sampleVoiceId,
          modelKey: p.modelKey,
          calibrationText,
          sidecarUrl,
          signal: p.signal,
          logContext: `book=${p.bookDir} character=${p.characterId}`,
        });

      /* AR2 design-progress: forward the token so the sidecar can POST phase
         progress back to this server. Spread into every body (base, mint,
         fallback) so progress works on all paths. */
      const progressFields =
        p.progressToken && p.progressUrl
          ? { progressToken: p.progressToken, progressUrl: p.progressUrl }
          : {};
      if (!p.emotion) {
        return await postDesignAndCache(`${sidecarUrl}/qwen/design-voice`, JSON.stringify({
          voiceId, voiceUuid: p.character.voiceUuid ?? null, instruct: p.persona, language: p.language, calibrationText,
          ...progressFields,
        }), voiceId);
      }

      // Variant: try the anchored mint, fall back on a deterministic 1.7B-Base failure.
      const mintBody = JSON.stringify({
        baseVoiceId, variantVoiceId: voiceId, emotionInstruct: EMOTION_INSTRUCT[p.emotion],
        voiceUuid: p.character.voiceUuid ?? null, language: p.language, calibrationText,
        ...progressFields,
      });
      try {
        return await postDesignAndCache(`${sidecarUrl}/qwen/mint-variant`, mintBody, voiceId, 'mint');
      } catch (e) {
        const err = e as SidecarDesignError;
        const isFallback = err?.name === 'SidecarDesignError' && err.status === 503 && err.code === 'base17-unavailable'
          && (err.reason === 'not-installed' || err.reason === 'corrupt');
        if (!isFallback) throw e;  // OOM/500, cancel, unreachable, 409 → propagate

        // Resolve a persona: p.persona → base voice's sidecar .json instruct → decline.
        const persona = (p.persona ?? '').trim() || (await storedPersona(p.character, p.characterId).catch(() => ''));
        if (!persona) {
          throw new Error('1.7B-Base unavailable and no persona on disk to fall back with — design the base voice\'s persona first.');
        }

        const reason = err.reason as 'not-installed' | 'corrupt';
        console.warn(
          `[qwen-voice] 1.7B-Base unavailable (reason=${reason}) — minted ${p.emotion} variant for ${p.characterId} via design-voice fallback (lower fidelity).`,
        );
        const fallbackBody = JSON.stringify({
          voiceId, voiceUuid: p.character.voiceUuid ?? null,
          instruct: `${persona} ${EMOTION_INSTRUCT[p.emotion]}`,
          language: p.language, calibrationText,
          mintMethod: 'design-voice-fallback',
          fallbackFor: { baseVoiceId, emotion: p.emotion },
          ...progressFields,
        });
        const out = await postDesignAndCache(`${sidecarUrl}/qwen/design-voice`, fallbackBody, voiceId);
        return { ...out, fellBackToDesignVoice: true, fallbackReason: reason };
      }
    }, onGpu);
  }
}

/* #5181 -- same sentence as the drawer stream's refusal (single-design.ts). */
const ANALYSIS_BUSY_DESIGN_ERROR =
  'Analysis is running for this book. Wait for it to finish before designing a voice (re-analysis rewrites the cast).';

qwenVoiceRouter.post(
  '/:bookId/cast/:characterId/design-voice',
  async (req: Request, res: Response) => {
    const { bookId, characterId } = req.params;
    const body = (req.body ?? {}) as {
      persona?: unknown;
      sampleVoiceId?: unknown;
      modelKey?: unknown;
      preview?: unknown;
      emotion?: unknown;
      moveOffUnreadable?: unknown;
      progressToken?: unknown;
      progressUrl?: unknown;
    };

    /* fs-25 — optional emotion variant. When present it must be one of the
       expressive emotions (`neutral` is the base voice, not a variant). The
       variant is designed under `<baseVoiceId>__<emotion>`, its instruct gains
       the delivery clause, and the cast's qwen `variants[emotion]` slot is
       recorded on success. Absent → the original base-voice design. */
    let emotion: Exclude<Emotion, 'neutral'> | undefined;
    if (body.emotion !== undefined) {
      if (
        typeof body.emotion !== 'string' ||
        !(VARIANT_EMOTIONS as string[]).includes(body.emotion)
      ) {
        return res.status(400).json({
          error: `emotion must be one of: ${VARIANT_EMOTIONS.join(', ')} (neutral is the base voice).`,
        });
      }
      emotion = body.emotion as Exclude<Emotion, 'neutral'>;
    }

    /* #3711 — the design is a registered `design` job (a sidecar design call with no
       few-second bound): a folder move/delete is refused (409 book_busy) while it
       runs; it holds no book-op. Request-scoped: `fn` is everything from the resolve
       to the last write, and the route awaits `done`. The book is resolved by the
       registration (under book-op), so `located` is its CURRENT folder. */
    let registered;
    try {
      registered = await runBookJob(bookId, 'design', async (located) => {
    const { bookDir } = located;
    /* #5181 -- refuse while an analysis (main or subset) runs: both would write cast.json (this
       route re-keys a base / writes a variant slot). Same refusal as the drawer stream
       (single-design.ts); no await before it. */
    if (isAnalysisBusy(bookDir)) {
      return res.status(409).json({ error: ANALYSIS_BUSY_DESIGN_ERROR });
    }
    /* Mutual exclusion: a bulk "Design full cast" run owns the book's designs
       (serializing via the per-book lock). Refuse a competing single design so
       a drawer click can't fight the bulk run for the same voiceId. */
    if (designBusyKind(bookDir) === 'bulk') {
      return res.status(409).json({
        error:
          'A "Design full cast" run is in progress for this book. Wait for it to finish (or cancel it) before designing a single voice.',
      });
    }
    /* #5182, owner option (b) -- this design counts itself as one live single design for its whole
       run, so a bulk "Design full cast" start or a re-analysis start refuses (409) while it runs.
       Another single design is NOT refused: single designs keep queueing behind each other on
       `withDesignLock`. The claim is taken in the same synchronous span as the checks above (no
       await in between) and released exactly once, by the `finally`, on every exit. The registry is
       an in-memory count, not a lock: it adds no lock class. */
    markDesignBusy(bookDir, 'single');
    try {
    /* fs-2 — design the voice in the BOOK's language. The sidecar bakes this
       into the cached voice manifest, and for a DESIGNED voice that manifest
       language is what every later synth speaks. A Russian book therefore
       yields Russian-speaking designed voices.

       #1951 corrected the parenthetical that used to sit here ("synth itself
       carries no language"): synth now CAN carry one. Node sends a per-request
       language for a CLONED voice only, where it overrides the manifest — a
       clone's manifest permanently says "English", so without it a clone reads
       every book in English. Designed voices are unaffected: no language is
       sent for them, so the baked manifest word still wins, exactly as before.
       See tts/sidecar.ts `resolveWireLanguage`.

       Task 6 (#2246) — an unset book language must not silently design in
       English. `requireBookStateLanguage` throws for it; this route's own
       (JSON) shape surfaces it as a 409 `language_unset`. */
    let designLanguage: string;
    try {
      designLanguage = sidecarLanguageName(requireBookStateLanguage(located.state));
    } catch (e) {
      if (e instanceof BookLanguageUnsetError) {
        return res.status(409).json({ error: (e as Error).message, code: 'language_unset' });
      }
      throw e;
    }

    const cast = await readJson<CastFile>(castJsonPath(bookDir));
    if (!cast?.characters?.length) {
      return res.status(409).json({
        error: 'Book has no cast on disk yet. Run analysis before designing voices.',
      });
    }
    /* #6243 -- drops a borrowed voice link first, so everything below works on the row's own voice. */
    const stored = await readRowForDesign(bookDir, characterId, !!emotion, true);
    if (!stored) {
      return res.status(404).json({ error: `Character "${characterId}" not found.` });
    }
    /* #6821 -- the voice an emotion is made from is the one she speaks with, through her link too. */
    const character = emotion ? await withLinkedVoice(stored) : stored;

    /* #4948 -- refused before the persona step, which can write cast.json. A clone keeps its
       own refusal below. */
    if (emotion && !characterHasClonedSlot(character) && hasMyVoiceQwenSlot(character)) {
      return res.status(409).json({ error: myVoiceVariantRefusal(character.name ?? characterId) });
    }

    /* Persona precedence: explicit body wins, else the persisted
       voiceStyle. Neither present → 400 (the user must generate or type
       a persona first). */
    const personaFromBody = typeof body.persona === 'string' ? body.persona.trim() : '';
    let persona: string;
    try {
      persona = await resolveVariantPersona(character, characterId, personaFromBody, emotion);
      if (emotion && !persona) await refuseIfNoBaseVoice(stored, character); // the persona may be the linked one's
    } catch (e) {
      if (answerBookInUse(res, e)) return;
      if (e instanceof RetryableForkError) return res.status(500).json({ error: requestFailureMessageFs(e, e.message) });
      throw e;
    }
    if (!persona) {
      return res.status(400).json({
        error:
          'No persona to design from — generate a voice style first or pass `persona` in the body.',
      });
    }

    /* Cache identity — the same (voiceId path, modelKey) the /sample player
       uses, so the audition we render here lands on the file it later reads.
       Required: without them we can't reproduce the player's cache key. */
    const sampleVoiceId = typeof body.sampleVoiceId === 'string' ? body.sampleVoiceId.trim() : '';
    if (!sampleVoiceId) {
      return res.status(400).json({
        error: '`sampleVoiceId` is required so the preview can be cached as the 12s sample.',
      });
    }
    if (!isTtsModelKey(body.modelKey)) {
      return res.status(400).json({
        error: `modelKey must be one of: ${Object.keys(TTS_MODEL_LABELS).join(', ')}`,
      });
    }
    const modelKey = body.modelKey;

    /* Plan 161 — `preview:true` stages the design under a `-preview` sibling id
       so the live voice isn't overwritten during an A/B comparison; the drawer
       promotes it on approve. Default false keeps the original in-place design. */
    const isStandalone = located.state?.isStandalone === true;
    const seriesInfo = isStandalone ? null : await findAuthorSeriesForBookId(bookId);
    /* #3713 -- refused before any GPU work when the series fan-out would write a repaired mate and the
       request lacks the current repair epoch. */
    if (seriesInfo && (await refuseGatedSeriesFanOut(seriesInfo, req, res))) return;
    /* #1954 — refuse an emotion variant for a cloned character, series-wide
       (Task 7, #2006 v5). The design core holds the same invariant (see its
       comment for WHY refusal is the chosen resolution); this is the
       user-facing half, refused before any persona resolution or GPU work so
       the answer is an honest 409 rather than a 502 from the core's throw.
       Mirrors single-design.ts's `clone_protected` 409 — same code, so the
       drawer's existing handling reads it identically. Only the VARIANT path
       is gated: a base design on this route writes `qwen-<voiceUuid>.pt` and
       persists no override, so it never touches the clone.

       #4104 -- WHY a declined row's base design is not scanned here (the stream
       route passes `refuseIfSeriesCloned` on a non-preview design only; a preview
       skips the scan on both routes, so they differ only on a non-preview base
       design, the rebaseline modal's). The design itself persists no override and
       retargets no cloned slot. A preview of a marker-only decline does write
       cast.json: its uuid step separates the row and moves the same-uuid rows with
       it, never touching a library or cloned slot or `ttsEngine`. promote-voice
       writes cast.json only to isolate a decline in an unconfirmed book or to share
       a design with other books, again leaving clones alone. The clone gates sit at
       the writes: the drawer's Save is a scoped `PUT /api/voices/:voiceId/override`
       (#4069) plus its book-local cast PUT, and the rebaseline's is
       `voice-override-linked`, which refuses a cloned target per book. Pinned by
       qwen-voice.design-compare-clone-gate.test.ts.

       Sits here (not immediately after the emotion-shape 400 above) so it
       runs AFTER the persona/sampleVoiceId/modelKey 400 validators below and
       reuses `isStandalone`/`seriesInfo`, computed once for this purpose
       already — moving THIS check down was correct; moving that computation
       UP instead would have made every malformed request pay a full
       workspace-directory scan (`findAuthorSeriesForBookId`) before its 400.

       `characterHasClonedSlot(character) || hasClonedSlotAmongMatches(...)`
       — a deliberate backstop, not redundant: `hasClonedSlotAmongMatches`
       ignores books whose cast isn't confirmed yet, so a clone recorded on
       THIS book while its own cast is still unconfirmed would otherwise slip
       through a purely series-wide check. */
    let clonedVariant: boolean;
    try {
      clonedVariant =
      !!emotion &&
      (characterHasClonedSlot(character) ||
        /* Review pass 4 (🟡4) -- an unconfirmed book shares nothing with the series (F8),
           and its take is recorded in this book alone, so a clone on another book is not
           one this write could touch: scan this book only (a torn confirmed mate would
           otherwise refuse the take with a 500). */
        (await seriesClonedOnRowsVoice(character, located.state?.castConfirmed === true ? (seriesInfo ?? undefined) : undefined, bookDir).catch(
          async (e) => {
            await refuseIfNoBaseVoice(stored, character); // #6821 -- the book in the way may be the linked one
            await refuseIfLinkedBookHeld(stored, character);
            return nameUnreadableSeriesBook({ bookId, bookDir, characterId, emotion }, e);
          },
        )));
    } catch (e) {
      if (answerBookInUse(res, e)) return;
      if (e instanceof RetryableForkError) return res.status(500).json({ error: requestFailureMessageFs(e, e.message) });
      throw e;
    }
    if (clonedVariant) {
      return res.status(409).json({
        error: clonedVariantRefusal(character.name ?? characterId),
        code: 'clone_protected',
      });
    }
    /* srv-43 — the core mints/persists a voiceUuid for a BASE design (which
       writes the `.pt` at the resulting `qwen-<uuid>` key). A VARIANT never mints:
       it doesn't write the base `.pt`, so a fresh uuid would flip the base's
       storage key while its embedding stays at the old key — orphaning it
       (#1057). #4028: the design lands on the row's key as it stands when the
       render finishes (designQwenVoiceForCharacter). */
    try {
      const { voiceId, url, voiceUuid, seriesShared } = await designQwenVoiceForCharacter({
        bookId,
        bookDir,
        seriesFilter: seriesInfo ?? undefined,
        character,
        characterId,
        persona,
        sampleVoiceId,
        modelKey,
        language: designLanguage,
        emotion,
        preview: body.preview === true,
        moveOffUnreadable: body.moveOffUnreadable === true && !emotion && body.preview !== true,
        progressToken: typeof body.progressToken === 'string' ? body.progressToken : undefined,
        progressUrl: typeof body.progressUrl === 'string' ? body.progressUrl : undefined,
      });
      /* fs-25 — record a (non-preview) emotion variant onto the character's
         qwen slot so generation can resolve it (Wave 2) and the cast UI can show
         the Variants badge. The base-voice design itself still persists via the
         drawer's Save. */
      if (emotion && body.preview !== true) {
        /* Propagate the variant across the series (linked cast) — book-scoped
           only for a standalone, or (F8) a book whose cast is not confirmed.
           Mirrors the base-voice series scope. */
        const outcome = await persistEmotionVariant(
          bookDir,
          characterId,
          emotion,
          voiceId,
          seriesShared ? (seriesInfo ?? undefined) : undefined,
        );
        if (outcome === 'skippedClone') {
          return res.status(409).json({
            error: clonedVariantRefusal(character.name ?? characterId),
            code: 'clone_protected',
          });
        }
        if (outcome === 'skippedMyVoice') {
          return res.status(409).json({ error: myVoiceVariantRefusal(character.name ?? characterId) });
        }
        /* #6715 -- the mood was put on nobody: not a success. */
        if (outcome === 'notFound') {
          return res.status(409).json({ error: moodNotAddedRefusal(character.name ?? characterId) });
        }
      }
      /* #6259 — the row now holds a Qwen slot of its own, not a borrowed one. #6429 — and a base
         design may have moved other rows of this book. A preview changes none. */
      const castVoices = body.preview === true ? undefined : await castVoicesAfterWrite(bookDir);
      /* srv-43 — return voiceUuid so the drawer can stamp it locally without
         a refetch; the /sample player needs it to hit the uuid-keyed cache. */
      return res.status(200).json({ voiceId, url, voiceUuid, castVoices });
    } catch (e) {
      if (e instanceof CharacterGoneError) return res.status(404).json({ error: e.message });
      if (answerBookInUse(res, e)) return;
      /* #5426 — the uuid step's series mint walk and persistEmotionVariant's series
         re-check and fan-out (and the landing's re-check, for a caller passing
         refuseIfSeriesCloned) can each find a library folder they cannot list: a
         retryable 409 with the fixed, path-free message, not the sidecar mapping's
         502. */
      if (refuseIfScanBlind(e, res)) return;
      /* A fixed, path-free sentence that says a retry can work (a book that was
         unreadable or changed during a separation): the user is told so instead of
         the generic message. */
      if (e instanceof RetryableForkError) return res.status(500).json({ error: requestFailureMessageFs(e, e.message) });
      /* The core throws a user-facing message for sidecar/encode/timeout
         failures. Map the sidecar's OWN status through (#1801) — a 503 is the
         retryable "no GPU capacity, free VRAM and retry" signal, and flattening
         it to 502 left the caller unable to tell it apart from a broken
         gateway. Unreachable/cancelled (status 0) still lands on 502. */
      const { GpuBusyError } = await import('../gpu/gpu-load.js');
      if (e instanceof GpuBusyError) {
        return res.status(409).json({ error: e.message, code: 'gpu_busy' });
      }
      /* #2260 FINAL ROUND (B2) — `ensureCharacterVoiceUuid` and
         `persistEmotionVariant` both take cast locks on this path (the design
         lock itself is a different, un-timed mutex and cannot produce the
         class). Same curation as every other whole-request site.

         Status, not just body: `LockAcquisitionTimeoutError` carries no
         `.status`, so routing it through `httpStatusForSidecarError` folded it
         into that function's generic 502 default — "Bad Gateway" paired with a
         body about book-level contention, which is not a sidecar/gateway
         failure at all. Every other curated whole-request site in this file
         answers 500 for its own failures; matching that here instead of
         inheriting the sidecar-error mapping's default. */
      /* #4028 — a node fs error (a separation's copy, a staged move) is this
         server's own failure, not the sidecar's: 500, like the curated sites. */
      const status = isLockAcquisitionTimeout(e) || isFsError(e) ? 500 : httpStatusForSidecarError(e);
      /* A file that does not parse: the parser's own sentence says nothing to the user. */
      const own = e instanceof SyntaxError ? '' : (e as Error).message;
      return res.status(status).json({
        error: requestFailureMessageFs(e, own || 'Voice design failed.'),
      });
    }
    } finally {
      /* #5182 -- release this design's one count (never the kind-less clear: that would drop
         every other live single design's claim too). */
      clearDesignBusy(bookDir, 'single');
    }
      });
    } catch (e) {
      console.error('[qwen-voice] design-voice registration failed', e);
      return res.status(500).json({ error: requestFailureMessage(e, 'Voice design failed.') });
    }
    if (registered === BOOK_GONE) return res.status(404).json({ error: 'Book not found.' });
    try {
      await registered.done;
    } catch (e) {
      console.error('[qwen-voice] design-voice failed', e);
      /* #5426 — the variant pre-gate runs outside the inner try, so its ScanBlindError
         surfaces here: the same retryable 409, not a 500. */
      if (!res.headersSent && refuseIfScanBlind(e, res)) return;
      if (!res.headersSent) {
        res.status(500).json({ error: requestFailureMessageFs(e, 'Voice design failed.') });
      }
    }
  },
);

/* #2127 — bound for the sidecar cache-evict fetches (evictSidecarVoices). Node's undici
   defaults to a 300s fetch timeout; a sidecar that accepts the TCP connection
   but is blocked (mid model load or recycle — routine on this box) would
   otherwise hang the caller for up to five minutes even though eviction is
   purely best-effort (a cheap in-memory dict pop on the sidecar side — see
   `evictSidecarVoice` in workspace/purge-clone-artifacts.ts for the same
   endpoint's cost analysis). Single-digit seconds is generous for that. */
export const EVICT_FETCH_TIMEOUT_MS = 3_000;

/* #6886 -- is the clone in the row's Qwen slot the one the page showed at Keep (none: `named`
   undefined)? Any other row changed since the page read it. */
function cloneIsAsShown(row: CastCharacter, named: string | undefined): boolean {
  const held = row.overrideTtsVoices?.qwen?.libraryUuid;
  return named ? held === named : !held || !hasClonedProvenance(row, 'qwen');
}

/* #6886 -- the row with the kept design in place of its clone, which goes from every slot that holds
   it, as an unassign would do. A row that spoke through its Coqui slot moves to Qwen: Coqui would
   read it with a ready-made voice. */
function withKeptOverClone(row: CastCharacter, clone: string, name: string): CastCharacter {
  const { coqui, ...slots } = row.overrideTtsVoices ?? {};
  const onCoqui = coqui?.libraryUuid === clone;
  return {
    ...row,
    ...(onCoqui && (row.ttsEngine ?? 'coqui') === 'coqui' ? { ttsEngine: 'qwen' as const } : {}),
    overrideTtsVoices: { ...slots, ...(coqui && !onCoqui ? { coqui } : {}), qwen: { name } },
  };
}

/* POST /api/books/:bookId/cast/:characterId/promote-voice

   Plan 161 — commit a previewed design (from the drawer's A/B "Design &
   compare") onto the character's stable `qwen-<id>` voice. Moves the preview
   `.pt`/`.json` onto the real id, refreshes the cached audition under the real
   id so "Play 12s" serves the approved take, and evicts the sidecar's
   in-memory prompt cache so a synth that loaded the OLD embedding earlier this
   session can't keep serving it. Body: `{ previewVoiceId, sampleVoiceId,
   modelKey, replacesClone? }`. Returns `{ voiceId, url }` (the real id + its audition URL).

   #6886 — a clone in the row's Qwen slot plays from its own file, so moving the design is not
   enough: `replacesClone` names the clone the page shows, and the row takes the design in the
   same step. The clone stays in My voices. 409 when the row holds another clone than that. */
qwenVoiceRouter.post(
  '/:bookId/cast/:characterId/promote-voice',
  async (req: Request, res: Response) => {
    const { bookId, characterId } = req.params;
    const body = (req.body ?? {}) as {
      previewVoiceId?: unknown;
      sampleVoiceId?: unknown;
      modelKey?: unknown;
      replacesClone?: unknown;
    };
    const clone = typeof body.replacesClone === 'string' ? body.replacesClone : undefined;
    const cloneRefusal = (row: CastCharacter) => ({
      error: `The voice of "${row.name ?? characterId}" was changed elsewhere, so the new one was not kept. Reload the page, then design it again.`,
    });

    /* #3711 — QUICK (every sidecar call here is bounded by EVICT_FETCH_TIMEOUT_MS),
       so book-op is held for the whole span: the cast.json write below hits the
       folder resolved here, even with a rename queued behind.
       #4028 — promote is the last step of a staged design, so it moves the preview
       the way a design lands: under the book's design lock, then the book-op, then
       the cast lock, against the row's CURRENT key (a decline moves rows under the
       same book-op and cast lock). The book is peeked lock-free only to key the
       design lock; the locked handle must resolve to the same folder. */
    const peeked = await peekBook(bookId);
    if (!peeked) return res.status(404).json({ error: 'Book not found.' });
    /* #5181 -- the Keep of an A/B compare writes cast.json (and the voice files an analysis
       persist reads): refused while an analysis (main or subset) runs, like design-voice. */
    if (isAnalysisBusy(peeked.bookDir)) {
      return res.status(409).json({ error: ANALYSIS_BUSY_DESIGN_ERROR });
    }
    /* PR #4007 pass 12 (owner decision: share a first design) — a promote that writes
       the first real file for a never-designed shared key shares it like a landing
       (shareFirstDesign), so it also takes the book-ops and cast locks of the other
       books with a row on that key. The holders are found lock-free here and
       re-decided inside the locks; a gone book falls back to this book alone. */
    const moved500 = () => res.status(500).json({ error: 'This book moved while the voice was being promoted; try again.' });
    const answerFailure = (e: unknown) => {
      /* #5426 — the separation's scan could not list a library folder: a retryable 409. */
      if (refuseIfScanBlind(e, res)) return;
      if (e instanceof RetryableForkError || isLockAcquisitionTimeout(e))
        return res.status(500).json({ error: requestFailureMessageFs(e, (e as Error).message) });
      /* #6665 -- a row not there because the book folder was renamed: say that, not that she is gone. */
      if (e instanceof CharacterGoneError)
        return existsSync(peeked.bookDir) ? res.status(404).json({ error: e.message }) : moved500();
      throw e;
    };
    const promoteIn = async (
      located: BookHandle,
      seriesInfo: { author: string; series: string } | null,
      afterMove: (first: FirstKeptDesign) => Promise<void>,
    ): Promise<Response | { moved: KeptVoice }> => {
    const sampleVoiceId = typeof body.sampleVoiceId === 'string' ? body.sampleVoiceId.trim() : '';
    const previewVoiceId =
      typeof body.previewVoiceId === 'string' ? body.previewVoiceId.trim() : '';
    const modelKey = body.modelKey;

    /* A redesign replaces the base embedding in place, so every emotion variant
       minted from the OLD embedding is now stale (each was anchored to a PT that
       no longer exists). #4040 — the promote gives the base a fresh `rev`
       (variant-base-rev.ts), which makes those variants stale in every book on
       the key at once, this row included; no cast.json is written for that. The
       character's tagged emotions then re-register as missing demand, so the
       cast's "Design full cast → Emotion variants" scope re-mints the ones the
       user still wants from the new base. #4026 — the variant FILES stay: the
       startup sweep (sweepOrphanVariantFiles) removes the ones nothing names. */
    /* The read, the preview-id check and the artifact moves all
       sit inside the cast lock (rule 2: every decision derived from the read goes
       inside it). The sidecar evict stays OUTSIDE: it is a best-effort network call (#2127 — bounded by EVICT_FETCH_TIMEOUT_MS,
       but still no reason to pin the lock for even that bounded worst case).
       Global order: design -> book-op -> cast (cast-lock.ts rule 4). */
    const moved = await withCastLock(located.bookDir, async (): Promise<
      'answered' | { status: number; body: Record<string, unknown> } | KeptVoice
    > => {
      const fresh = await readJson<CastFile>(castJsonPath(located.bookDir));
      const character = fresh?.characters?.find((c) => c.id === characterId);
      if (!fresh || !character) {
        return { status: 404, body: { error: `Character "${characterId}" not found.` } };
      }

      const realVoiceId = qwenStorageKey(character, characterId);
      const expectedPreview = previewVoiceIdFor(realVoiceId, bookId, characterId);
      if (previewVoiceId !== expectedPreview) {
        return { status: 400, body: { error: `previewVoiceId must be "${expectedPreview}".` } };
      }
      if (!sampleVoiceId) return { status: 400, body: { error: '`sampleVoiceId` is required.' } };
      if (!isTtsModelKey(modelKey)) {
        return { status: 400, body: { error: `modelKey must be one of: ${Object.keys(TTS_MODEL_LABELS).join(', ')}` } };
      }

      /* Move the staged embedding onto the stable id, renamed over the old file so
         the real `.pt` (and `.json`) is never absent mid-swap (#4040, see
         moveStaged). A missing preview `.pt` means
         nothing was staged (e.g. a double-promote) → 409 — checked via `stat`
         BEFORE the live `.pt` is removed (#1804), so a double-promote can't
         delete a live artifact when the replacement was never staged. */
      try {
        await stat(qwenVoicePtPath(previewVoiceId));
      } catch (e) {
        /* PR #3714 review -- the stat error names the absolute preview path; it
           goes to the log, never the body. */
        console.warn('[qwen-voice] promote: no staged preview', e);
        return { status: 409, body: { error: 'No staged preview voice to promote.' } };
      }
      if (!cloneIsAsShown(character, clone)) return { status: 409, body: cloneRefusal(character) };
      /* #6597 -- before the live file is written; a refusal leaves the preview for another Keep. */
      try {
        await refuseIfGroupAppeared({ bookId, bookDir: located.bookDir, characterId }, realVoiceId);
      } catch (e) {
        answerFailure(e);
        return 'answered';
      }
      /* #6391 -- asked before any file moves, and only for a row with a link mark. */
      let confirmed = true;
      if ((character as BorrowableRow).linkedVoice) {
        try {
          confirmed = await bookCastConfirmedOrRetry(located.bookDir);
        } catch (e) {
          answerFailure(e);
          return 'answered';
        }
      }
      /* Nothing at the real key yet: this promote writes its first real file. */
      const firstFile = !(await exists(qwenVoicePtPath(realVoiceId)));
      const redesign = !firstFile || (await replacesVoice(realVoiceId));
      /* P11-2 — the real key is saving until its json and the mark of a redesign are written
         too: a copy made in between would pair the new voice with the old emotions (#6867). */
      await whileSaving(realVoiceId, async () => {
        await renameWithRetry(qwenVoicePtPath(previewVoiceId), qwenVoicePtPath(realVoiceId));
        /* Best-effort: a preview with no `.json` (absent even on a recheck, #6665)
           drops the old one rather than pairing the new embedding with the old voice's
           manifest. One that cannot be moved keeps the old one, unlike the clip below.
           A stale clip is the OLD voice's audio, and a later re-derive would rebuild
           that voice from it, so no clip is better. The manifest holds the `refText`
           that re-derive needs for the NEW clip (the design's calibration line, usually
           the same for both) and the language; removing it would leave only the `rev`
           written below. The cost is an out-of-date `instruct`. */
        await renameOptionalWithRetry(qwenVoiceSidecarPath(previewVoiceId), qwenVoiceSidecarPath(realVoiceId))
          .then((there) => (there ? undefined : rm(qwenVoiceSidecarPath(realVoiceId), { force: true })))
          .catch(() => {});
        await stampKeyVoiceId(realVoiceId).catch((e) =>
          console.error('[qwen-voice] could not record the promoted key in the voice json', e),
        );
        /* #4040 — a promote over an existing base is a redesign: a fresh `rev` makes
           every variant designed against the old base stale. A first voice has no
           variants of its own to invalidate. */
        if (redesign) await markBaseRedesigned(realVoiceId);
        /* #6429 -- a design of its own: no longer the voice it was copied from. */
        await clearCopiedFrom(realVoiceId).catch((e) =>
          console.error('[qwen-voice] could not drop the copy record from a kept voice', e),
        );
      });
      /* #6886 -- after the files: until this write she plays the clone, from then on the design.
         #6391 -- the slot name and the link mark go in the same write. */
      const designed = asDesigned(clone ? withKeptOverClone(character, clone, realVoiceId) : character, realVoiceId, confirmed);
      const first =
        firstFile && seriesInfo && character.voiceUuid && (await isOrdinarySeriesVoice(character))
          ? { linkId: character.voiceId ?? character.id, uuid: character.voiceUuid, voiceId: realVoiceId }
          : undefined;
      /* A first design that is shared gets its slot name after the share (shareKeptDesign): the share
         would take a row with no voice for a stranger to a slot that is not in her link mark. */
      const kept = first ? designed : withKeptSlot(designed, realVoiceId, bookStateLanguage(located.state));
      if (kept !== character) {
        const characters = fresh.characters!.map((c) => (c === character ? kept : c));
        try {
          await writeJsonAtomic(castJsonPath(located.bookDir), { ...fresh, characters });
        } catch (e) {
          console.error('[qwen-voice] promote: could not put the kept voice in place of the clone', e);
          /* Staged again, for another Keep. */
          for (const path of [qwenVoicePtPath, qwenVoiceSidecarPath])
            await (firstFile ? rename : copyFile)(path(realVoiceId), path(previewVoiceId)).catch(() => {});
          answerFailure(
            new RetryableForkError(
              clone || firstFile
                ? 'The new voice could not be saved, so the character keeps the one she had. Try again.'
                : 'The new voice could not be saved completely. Try again.',
            ),
          );
          return 'answered';
        }
      }
      /* Fix wave (consent-erasure gap) — carry the preview's retained reference
         clip (§2.3, written by the sidecar's design_voice) onto the real key too.
         Best-effort like the .json above (only the .pt is required): a voice
         designed before this fix, or one whose sidecar never wrote a clip, has
         no `-preview__master.wav` to move — must not 409 the whole promote.
         #6665 — renamed over the old clip, with retries; the old one is removed
         only if the preview has none, or has one that cannot be moved. */
      const clipMoved = await renameOptionalWithRetry(
        qwenVoiceWavPath(`${previewVoiceId}__master`),
        qwenVoiceWavPath(`${realVoiceId}__master`),
      ).catch((e) => {
        console.warn('[qwen-voice] promote: could not move the preview reference clip', e);
        return false;
      });
      if (!clipMoved) await rm(qwenVoiceWavPath(`${realVoiceId}__master`), { force: true }).catch(() => {});

      /* Refresh the cached audition under the real id (same text, voiceName flips
         preview → real). Best-effort — a miss just means the next "Play 12s"
         synthesises fresh from the promoted `.pt`. */
      const calibrationText = buildSampleText(toVoiceLike(character), buildHintFromCast(character));
      const previewMp3 = voiceSampleFilePath(
        voiceSampleFileName({
          cacheScope: sampleVoiceId,
          modelKey,
          text: calibrationText,
          voiceName: previewVoiceId,
        }),
      );
      const realFileName = voiceSampleFileName({
        cacheScope: sampleVoiceId,
        modelKey,
        text: calibrationText,
        voiceName: realVoiceId,
      });
      /* #6665 -- with no preview audition to move, the old voice's one goes, so Play
         renders the new voice. */
      const auditionMoved = await renameOptionalWithRetry(previewMp3, voiceSampleFilePath(realFileName)).catch(
        () => false,
      );
      if (!auditionMoved) await rm(voiceSampleFilePath(realFileName), { force: true }).catch(() => {});

      return { realVoiceId, realFileName, voiceUuid: character.voiceUuid ?? undefined, first };
    });
    if (moved === 'answered') return res;
    if ('status' in moved) return res.status(moved.status).json(moved.body);
    /* Still under the book-ops (and this book's design lock): the first real file of
       a never-designed key is shared with the linked rows, under every involved
       book's cast lock (the caller's afterMove), re-reading the row. */
    if (moved.first) await afterMove(moved.first);
    return { moved };
    };
    /* After the Keep's locks. */
    const answer = async (moved: KeptVoice, follow: FollowKeep | undefined) => {
    /* Evict the real id from the sidecar's in-memory prompt cache. Best-effort:
       a down/empty sidecar has nothing cached, and generation reads the fresh
       `.pt` from disk regardless. #2127 — bounded by EVICT_FETCH_TIMEOUT_MS
       (evictSidecarVoices), so a blocked-but-listening sidecar
       can't hold this open for undici's 300s default. */
    await evictSidecarVoices([moved.realVoiceId]);

    /* #6391 -- the Keep has succeeded whatever happens here. */
    const followed = await follow?.().catch((e) => {
      console.warn('[qwen-voice] promote: could not move the linked characters', e);
      return undefined;
    });

    /* srv-43 — return voiceUuid so the drawer can stamp it locally; the
       /sample player needs it to hit the uuid-keyed cache on the next play. */
    return res.status(200).json({
      voiceId: moved.realVoiceId,
      url: voiceSamplePublicUrl(moved.realFileName),
      voiceUuid: moved.voiceUuid,
      /* #6429 — Keep may have moved other rows of this book: the page takes their voices. */
      castVoices: await castVoicesAfterWrite(peeked.bookDir),
      ...(followed ? { followers: followed } : {}),
    });
    };
    const outcome = await withDesignLock(peeked.bookDir, async () => {
      const writer = { bookId, bookDir: peeked.bookDir, characterId };
      /* The row's key, when the promote below would accept this Keep as the row now stands. */
      const keptKey = async (): Promise<string | undefined> => {
        const kept = (await readCast(peeked.bookDir))?.characters?.find((c) => c.id === characterId);
        const staged = typeof body.previewVoiceId === 'string' ? body.previewVoiceId.trim() : '';
        /* #6665 -- not there is not "nothing to move": a later read may find it and write. */
        if (!kept) throw new CharacterGoneError(`Character "${characterId}" not found.`);
        const key = qwenStorageKey(kept, characterId);
        return staged === previewVoiceIdFor(key, bookId, characterId) &&
          typeof body.sampleVoiceId === 'string' &&
          body.sampleVoiceId.trim() &&
          isTtsModelKey(body.modelKey) &&
          (await exists(qwenVoicePtPath(staged)))
          ? key
          : undefined;
      };
      const refuse = (ids: string[]) => refuseUnreadRepairedBooks(ids, req, res);
      /* #6391 -- a Keep for a filled gap behind a voice of her own: she is moved to the new uuid,
         its slot name and mark in one write, and the preview goes with her. */
      let split: Awaited<ReturnType<typeof splitUnheardQwen>>;
      let carriedFrom: [string, string] | undefined;
      const splitForKeep = async (): Promise<'refused' | undefined> => {
        if (!(await keptKey()) || !(await unheardQwenDesign(writer))) return undefined;
        if ((await keepLinkedVoices(writer, refuse)) === 'refused') return 'refused';
        split = await splitUnheardQwen(writer, false);
        if (!split) return undefined;
        const staged = (body.previewVoiceId as string).trim();
        const next = previewVoiceIdFor(split.key, bookId, characterId);
        await renameWithRetry(qwenVoicePtPath(staged), qwenVoicePtPath(next));
        carriedFrom = [staged, next];
        await renameOptionalWithRetry(qwenVoiceSidecarPath(staged), qwenVoiceSidecarPath(next)).catch(() => {});
        await renameOptionalWithRetry(qwenVoiceWavPath(`${staged}__master`), qwenVoiceWavPath(`${next}__master`)).catch(() => {});
        body.previewVoiceId = next;
        return undefined;
      };
      /* A Keep that failed: her row and her preview as they were. */
      const unsplit = async (): Promise<void> => {
        if (carriedFrom) {
          const [staged, next] = carriedFrom;
          for (const path of [qwenVoicePtPath, qwenVoiceSidecarPath])
            await renameOptionalWithRetry(path(next), path(staged)).catch(() => {});
        }
        await split?.undo();
      };
      /* #6429 -- this Keep is about to write the row's key. A group the row is one of moves off it
         whole, before anything below moves the row alone. */
      const ownGroupFirst = async (): Promise<'refused' | undefined> => {
        const key = await keptKey();
        if (!key) return undefined;
        if ((await keepLinkedVoices(writer, refuse)) === 'refused') return 'refused'; // #7011
        if (!(await bookCastConfirmedOrRetry(peeked.bookDir))) return undefined;
        /* Keep separates nothing in a confirmed book, so a "Don't reuse" row moves its group too. */
        return moveOwnGroup(writer, key, refuse);
      };
      /* #6391 -- her linked characters, before the Keep writes her voice: a Keep that gives her a
         slot she did not have (over a clone or a My voice, or a first design) changes her voice by
         itself. One that only rewrites the file her slot names leaves that to the Save. None in an
         unconfirmed book. A failed look-up does not stop the Keep. */
      let follow: FollowKeep | undefined;
      const lookUpFollowers = async (): Promise<void> => {
        const key = await keptKey();
        if (!key || !(await bookCastConfirmedOrRetry(peeked.bookDir))) return;
        try {
          const rows = (await readCast(peeked.bookDir))!.characters;
          const slot = rows.find((c) => c.id === characterId)?.overrideTtsVoices?.qwen;
          if (slot?.name === key && !slot.libraryUuid) return;
          follow = await keepFollowStep?.({ bookId, characterId, bookDir: peeked.bookDir, rows });
        } catch (e) {
          console.warn('[qwen-voice] promote: could not look up the linked characters', e);
        }
      };
      try {
        /* #6886 -- before the steps below move the row; decided again at the write. */
        const shown = (await readCast(peeked.bookDir))?.characters?.find((c) => c.id === characterId);
        if (shown && !cloneIsAsShown(shown, clone)) return res.status(409).json(cloneRefusal(shown));
        if ((await splitForKeep()) === 'refused') return;
        if ((await ownGroupFirst()) === 'refused') return;
        const carried = await isolateForKeep(peeked.bookDir, bookId, characterId, {
          previewVoiceId: typeof body.previewVoiceId === 'string' ? body.previewVoiceId.trim() : '',
          sampleVoiceId: typeof body.sampleVoiceId === 'string' ? body.sampleVoiceId.trim() : '',
          modelKey: body.modelKey,
        });
        if (carried) body.previewVoiceId = carried;
        /* #6429 -- and, on the key the preview now sits under, the rows that left that voice move
           off it (a group an earlier attempt moved half way is finished first). */
        if ((await ownGroupFirst()) === 'refused') return;
        const key = await keptKey();
        if (key && (await moveOwnVoiceHolders(writer, key, { refuse })) === 'refused') return;
        await lookUpFollowers();
      } catch (e) {
        await unsplit();
        return answerFailure(e);
      }
      /* #6391 -- a Keep that throws from here on puts a split row and her preview back too. */
      let done: KeptVoice;
      try {
        const seriesInfo = peeked.state?.isStandalone === true ? null : await findAuthorSeriesForBookId(bookId);
        const row = seriesInfo
          ? (await readJson<CastFile>(castJsonPath(peeked.bookDir)).catch(() => undefined))?.characters?.find((c) => c.id === characterId)
          : undefined;
        const shareIds = row?.voiceUuid && (await isOrdinarySeriesVoice(row)) ? await legacyKeyHolderBookIds(peeked.bookDir, row.voiceId ?? row.id, seriesInfo ?? undefined) : [];
        let out: Awaited<ReturnType<typeof promoteIn>> | typeof BOOK_GONE = BOOK_GONE;
        if (shareIds.length) {
          out = await withBookOps([bookId, ...shareIds], async (books) => {
            const own = books.find((b) => b.bookId === bookId);
            if (!own || resolve(own.bookDir) !== resolve(peeked.bookDir)) return moved500();
            const rest = books.filter((b) => b !== own);
            return promoteIn(own, seriesInfo, (first) =>
              withCastLocks([own.bookDir, ...rest.map((b) => b.bookDir)], () =>
                shareKeptDesign(own, rest, seriesInfo, first, characterId, (dir, cast) => writeJsonAtomic(castJsonPath(dir), cast)),
              ),
            );
          });
        }
        if (out === BOOK_GONE) {
          out = await withBookOp(bookId, async (located) =>
            resolve(located.bookDir) !== resolve(peeked.bookDir)
              ? moved500()
              : promoteIn(located, seriesInfo, (first) =>
                  withCastLock(located.bookDir, () =>
                    shareKeptDesign(located, [], seriesInfo, first, characterId, (dir, cast) => writeJsonAtomic(castJsonPath(dir), cast)),
                  ),
                ),
          );
        }
        if (split && res.statusCode >= 400) await unsplit();
        if (out === BOOK_GONE || !('moved' in out)) return out;
        done = out.moved;
      } catch (e) {
        if (!split) throw e;
        await unsplit();
        return answerFailure(e);
      }
      return answer(done, follow);
    });
    if (outcome === BOOK_GONE) return res.status(404).json({ error: 'Book not found.' });
    return outcome;
  },
);

/* POST /api/books/:bookId/cast/:characterId/discard-voice

   Plan 161 — drop a staged preview design (Cancel in the A/B compare).
   Best-effort cleanup of the preview `.pt`/`.json` + its cached audition;
   never touches the live voice. Body: `{ previewVoiceId, sampleVoiceId?,
   modelKey? }`. Always 200 `{ ok: true }` once the id is validated. */
qwenVoiceRouter.post(
  '/:bookId/cast/:characterId/discard-voice',
  async (req: Request, res: Response) => {
    const { bookId, characterId } = req.params;
    const body = (req.body ?? {}) as {
      previewVoiceId?: unknown;
      sampleVoiceId?: unknown;
      modelKey?: unknown;
    };

    /* #3711 — quick (local rm only); book-op held for the whole span. */
    const outcome = await withBookOp(bookId, async (located) => {
    const cast = await readJson<CastFile>(castJsonPath(located.bookDir));
    const character = cast?.characters?.find((c) => c.id === characterId);
    if (!character) {
      return res.status(404).json({ error: `Character "${characterId}" not found.` });
    }

    const expectedPreview = previewVoiceIdFor(qwenStorageKey(character, characterId), bookId, characterId);
    const previewVoiceId =
      typeof body.previewVoiceId === 'string' ? body.previewVoiceId.trim() : '';
    /* #4028 — a row may also drop a preview it staged under a key it has since
       left (a decline moved it): the id's tag, not its key, proves this row staged
       it. Anything else, or a name the voices dir refuses, is not this row's. */
    if (previewVoiceId !== expectedPreview && !isOwnStalePreview(previewVoiceId, bookId, characterId)) {
      return res.status(400).json({ error: `previewVoiceId must be "${expectedPreview}".` });
    }

    await rm(qwenVoicePtPath(previewVoiceId), { force: true }).catch(() => {});
    await rm(qwenVoiceSidecarPath(previewVoiceId), { force: true }).catch(() => {});
    // Fix wave (consent-erasure gap) — the preview design may also have
    // written its own retained reference clip (§2.3); erase it on reject too,
    // matching the pt/json cleanup above. No-op when absent (plain clone /
    // pre-fix design never wrote one).
    await rm(qwenVoiceWavPath(`${previewVoiceId}__master`), { force: true }).catch(() => {});
    if (typeof body.sampleVoiceId === 'string' && isTtsModelKey(body.modelKey)) {
      const calibrationText = buildSampleText(toVoiceLike(character), buildHintFromCast(character));
      const previewMp3 = voiceSampleFilePath(
        voiceSampleFileName({
          cacheScope: body.sampleVoiceId.trim(),
          modelKey: body.modelKey,
          text: calibrationText,
          voiceName: previewVoiceId,
        }),
      );
      await rm(previewMp3, { force: true }).catch(() => {});
    }
    return res.status(200).json({ ok: true });
    });
    if (outcome === BOOK_GONE) return res.status(404).json({ error: 'Book not found.' });
    return outcome;
  },
);

/* DELETE /api/books/:bookId/cast/:characterId/emotion-variant/:emotion

   fs-34 (fs-25 Wave 5e) — drop a designed emotion variant. Removes the
   `overrideTtsVoices.qwen.variants[emotion]` slot from cast.json, so a bad
   design is discardable without touching the base voice. The base `qwen.name`
   and every other variant are preserved; an empty `variants` map is cleaned up
   so the Variants badge clears. Idempotent: removing an absent variant still
   returns 200. #4026 — the variant's `.pt`/`.json` stay on disk: another row (a
   linked book, a declined one, a same-book sibling) may still name them, and a
   lock-free "does anyone else name it" check here kept racing writers that add a
   holder. The startup sweep (sweepOrphanVariantFiles) removes the files no cast
   row names.
   #6259 — a variant that the row only has through its link is removed from this
   row alone: the row gets its own copy of the linked voice without it. */
qwenVoiceRouter.delete(
  '/:bookId/cast/:characterId/emotion-variant/:emotion',
  async (req: Request, res: Response) => {
    const { bookId, characterId, emotion } = req.params;

    if (!(VARIANT_EMOTIONS as readonly string[]).includes(emotion)) {
      return res.status(400).json({
        error: `emotion must be one of: ${VARIANT_EMOTIONS.join(', ')}`,
      });
    }

    /* #3711 — quick (one cast.json write); book-op is held for the whole span,
       outside the cast lock below. */
    const outcome = await withBookOp(bookId, async (located) => {
    const found = await withCastLock(located.bookDir, async (): Promise<boolean> => {
      const cast = await readJson<CastFile>(castJsonPath(located.bookDir));
      const at = cast?.characters?.findIndex((c) => c.id === characterId) ?? -1;
      if (!cast || at < 0) return false;

      /* Drop the slot from cast.json (preserving base + sibling variants). */
      const [character] = structuredClone(
        await hydrateCastReusedVoices([cast.characters[at]], createWorkspaceCastLoader({ failClosed: true })),
      );
      const qwenSlot = character.overrideTtsVoices?.qwen;
      if (qwenSlot?.variants && emotion in qwenSlot.variants) {
        delete qwenSlot.variants[emotion as Exclude<Emotion, 'neutral'>];
        if (Object.keys(qwenSlot.variants).length === 0) delete qwenSlot.variants;
        cast.characters[at] = await lentCopy(cast.characters[at], character);
        await writeJsonAtomic(castJsonPath(located.bookDir), cast);
      }
      return true;
    });

    if (!found) {
      return res.status(404).json({ error: `Character "${characterId}" not found.` });
    }

    const castVoices = await castVoicesAfterWrite(located.bookDir);
    return res.status(200).json({ ok: true, removed: emotion, castVoices });
    });
    if (outcome === BOOK_GONE) return res.status(404).json({ error: 'Book not found.' });
    return outcome;
  },
);

/* #6919 -- last: a handler with no catch of its own answers a held book here. */
qwenVoiceRouter.use(bookInUseHandler());
