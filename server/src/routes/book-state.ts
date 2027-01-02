/* GET / PUT /api/books/:bookId/state

   GET returns a composite of all .audiobook/*.json files for a book, plus the
   manuscript sourceText so the analysis pipeline can re-run if the user
   re-opens a book whose in-memory ManuscriptRecord has been lost (server
   restart).

   PUT accepts `{ slice: 'cast'|'manuscript'|'state'|'changeLog', patch }` and
   atomically writes the matching JSON file. Used by the persistence
   middleware in Phase 5. A `'revisions'` slice is refused (400
   `revisions_server_owned`) — the server owns revisions.json (plan 286). */

import { busySentence } from '../workspace/busy-sentence.js';
import { renderDesignedCover, type DesignedCoverInput } from '../cover/designed.js';
import { commitDesignedCoverLocked, designedFieldsFromState } from '../cover/designed-write.js';
import { assertSlugBinding, SlugBoundError, SLUG_BOUND_SENTENCE } from '../workspace/put-slug-binding.js';
import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { readFile, readdir, rm, writeFile, unlink } from 'node:fs/promises';
import multer from 'multer';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { safeSegment } from '../util/safe-path.js';
import {
  STANDALONES_SERIES,
  audioDir,
  bookDirByDisplay,
  castJsonPath,
  castReuseCarryoverJsonPath,
  changeLogJsonPath,
  listenProgressJsonPath,
  listenStatsJsonPath,
  manuscriptEditsJsonPath,
  restructureEditsJournalPath,
  queueJsonPath,
  slug,
  stateJsonPath,
} from '../workspace/paths.js';
import { readJson, writeJsonAtomic } from '../workspace/state-io.js';
import { voicesAreWaiting } from '../workspace/voices-waiting.js';
import { ABSENT, UNREADABLE, readJsonWithStatus } from '../workspace/cast-fingerprint.js';
import { setAsideDamagedSavedVoices } from '../workspace/saved-voices.js';
import { onRecheck } from '../workspace/rename-optional.js';
import {
  CAST_REVISION_FIELDS,
  CHANGELOG_REVISION_FIELDS,
  MANUSCRIPT_REVISION_FIELDS,
  STATE_REVISION_FIELDS,
  StaleRevisionError,
  isSliceRevision,
  mintEditEpoch,
  sliceRevision,
  staleFields,
  type RevisionSalt,
  type SliceName,
  type SliceRevision,
} from '../workspace/slice-revision.js';
import {
  withKeyLock,
  withStateJsonLock,
  requestFailureMessage,
  requestFailureMessageFs,
  isLockAcquisitionTimeout,
} from '../workspace/file-lock.js';
import { withCastLock } from '../workspace/cast-lock.js';
import { withBookLock } from '../workspace/book-lock.js';
import {
  PendingRestructureJournalError,
  finishPendingRestructure,
} from '../workspace/restructure-edits-journal.js';
import { carryEmptiedChapterIds, emptiedChapterIds } from '../workspace/emptied-chapters.js';
import { honouredEmptiedChapterIds } from '../workspace/emptied-chapters-io.js';
import {
  assertRevisionsResettable,
  readRevisions,
  resetRevisions,
  revisionsFailureText,
  toRevisionsState,
  type RevisionsState,
} from '../workspace/revisions-store.js';
import { UnsupportedSchemaError } from '../workspace/schema-migrate.js';
import { z } from 'zod';
import { sentenceSchema } from '../handoff/schemas.js';
import { validateStatsBody, mergeStatsDays, emptyStatsFile, type ListenStatsFile, type StatsPutBody } from '../workspace/listen-stats.js';
import { readQueueFile, writeQueueFile } from '../workspace/queue-migrate.js';
import { serializeQueueMutation } from '../workspace/queue-mutex.js';
import { pruneByBook } from '../workspace/queue-io.js';
import { renameWithRetry } from '../workspace/atomic-rename.js';
import {
  BOOK_GONE,
  BookBusyError,
  BookFolderInUseError,
  BookPartlyDeletedError,
  BookPathTakenError,
  bookJobKinds,
  moveBookFolder,
  peekBook,
  readBookStateOrThrow,
  removeBookFolder,
  withBookOp,
  withBookOpRetry,
  withBookPathClaim,
} from '../workspace/book-op-lock.js';
import { forgetRepairedBook } from '../workspace/repaired-book-gate.js';
import { readManifestBookIds } from '../workspace/manifest-book-ids.js';
import { forgetBookExports } from './export.js';
import {
  manuscriptFingerprint,
  sameFingerprint,
  type ManuscriptFingerprint,
} from '../workspace/manuscript-fingerprint.js';
import {
  bookStateLanguage,
  findBookByBookId,
  findDirsByFolderId,
  type BookStateJson,
} from '../workspace/scan.js';
import { canonicalDirKey, isUnaddressedDir } from '../workspace/book-dir-key.js';
import { withLocatedBook } from '../workspace/book-state-update.js';
import {
  hintsFromPersisted,
  hintsShareNoUuidWith,
  readManuscriptHints,
  removeManuscriptHints,
  sha256Hex,
} from '../workspace/manuscript-hints.js';
import { pairWithParse } from '../workspace/title-align.js';
import { paragraphsMergedChapterIds } from '../workspace/paragraphs-merged.js';
import {
  updateStateJsonLocked,
  writeStateJsonAtomic,
} from '../workspace/state-migrate.js';
import {
  ensureChapterUuids,
  reconcileChapterUuids,
  carryTitleSynthesized,
  carryServerOwnedChapterFields,
} from '../workspace/chapter-uuid.js';
import {
  TakeRepairPendingError,
  bookTakeFailure,
  chapterAudioExists,
  dropAllTakes,
  listTakeJournals,
  livePartPath,
  reconcileBook,
} from '../workspace/chapter-take.js';
import { TakeEntryRefusal, reconcileBookForEntry, reconcileSlugForEntry, takeEntryRefusalOf } from './take-entry-refusal.js';
import {
  putManuscript,
  getManuscript,
  getOrHydrateManuscript,
  removeManuscript,
  type ManuscriptRecord,
  withParseOrigin,
} from '../store/manuscripts.js';
import {
  analysisCompleteFor,
  clearAnalysisCache,
  loadAnalysisCache,
  noTextChapterIds,
  reachedConfirm,
  unattributedChapterIds,
  type ChapterErrorRecord,
} from '../store/analysis-cache.js';
import { withoutOutdatedLines } from '../store/post-fold-sentences.js';
import { readAnalysisState, type AnalysisStateFile } from '../store/analysis-state.js';
import { loadDroppedQuotes } from '../store/dropped-quotes.js';
import { loadCastIdHistory, type CastIdHistory } from '../store/cast-id-history.js';
/* #3440 step 1 — the canonical attribution-id join used by the drift detector
   and the orphan collector; book-state's GET now routes its per-sentence
   characterId bucketing through it too. (No direct cast-id-history or
   character-id utility import: those are reached through this module.) */
import { buildCastResolver } from '../store/cast-resolve.js';
import { isSupportedLanguage, supportedLanguages } from '../tts/language-registry.js';
import { normaliseBookLanguage } from '../tts/language.js';
import { parseManuscript, UnsupportedFormatError, UnusableMediaError } from '../parsers/index.js';
import { storedManuscriptName } from '../parsers/extensions.js';
import {
  CHAPTER_TITLE_PARSER_VERSION,
  MANUSCRIPT_EXTRACTOR_VERSION,
  extractorVersionOf,
} from '../parsers/version.js';
import { snapshotInFlightAnalysis } from './analysis.js';
import { createWorkspaceCastLoader, hydrateCastReusedVoices } from '../tts/hydrate-reused-voice-workspace.js';
import { DEFAULT_NARRATOR_CREDIT } from '../export/narrator-credit.js';
import type { CastLoader, ReuseHydratable } from '../tts/hydrate-reused-voice.js';
import { PRESERVED_VOICE_FIELDS } from '../store/merge-analysis-cast.js';
import {
  CastVoiceConsentError,
  preserveClonedSlotsOnCastWrite,
  preserveDeclinedVoiceFromOnCastWrite,
  preserveDesignedVoicesOnCastWrite,
  preserveNotLinkedToOnCastWrite,
  preserveSharedVoiceIdOnCastWrite,
  dropDeletedVoicesOnCastWrite,
  rejectForeignCloneKeys,
} from '../workspace/preserve-cast-voices.js';
import { voiceLinkId, type BorrowableRow } from '../workspace/borrowed-voice-link.js';
import { dropStaleVariants } from '../workspace/variant-base-rev.js';
import {
  collectOrphanedCharacterFallbacks,
  collectRenderedFallbackEngines,
  collectRenderedInstructHashesByChapter,
  collectRenderedSpeakerMaps,
  collectRenderedTextHashesByChapter,
  type OrphanedCharacterFallback,
} from '../audio/segments-io.js';
import type { LoudnormSidecarJson } from '../tts/loudnorm.js';
import { findAuthorSeriesForBookId } from '../workspace/series-cast-scan.js';
import type { CastCharacter } from '../tts/synthesise-chapter.js';
import { castAsRendered, castVoicesAfterWrite, dropBorrowedVoices } from '../tts/cast-as-rendered.js';
import { keepHandLinks, keepOwnAndLent, markSaveFills } from './cast-save-marks.js';
import { getCachedUserSettings } from '../workspace/user-settings.js';
import { engineForModelKey } from '../tts/model-keys.js';
import { findClonedVoiceIdsAmongMatches } from './voices.js';
import {
  applyDroppedLinks,
  dropsLinks,
  judgeDroppedLinks,
  judgeMovedLinks,
  movesLinks,
  applyMovedLinks,
  withStoredVoices,
  type MovedLinks,
  keptLinks,
  withKeptLinks,
  type DroppedLinks,
} from './cast-save-links.js';
import { answerBookInUse, bookInUseHandler } from './book-in-use.js';
import { followConfirm } from './voice-follow.js';
import { BookLookupHeldError } from '../workspace/book-state-unreadable.js';

export const bookStateRouter = Router();

const manuscriptUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
});

/* Denormalise the bespoke (qwen) voice onto any REUSED character before the
   cast persist (srv-14). The auto-match apply path stamps `matchedFrom` +
   `voiceId` + `voiceState:'reused'` on the frontend (a locked or tuned
   character is skipped, #3842), then persists through this
   generic PUT — but it never copies the source character's designed voice
   (`ttsEngine` + `overrideTtsVoices.qwen`). Without it, the on-disk cast.json
   resolves to '' at generation and falls back to Kokoro until read-time
   hydration patches it. Stamping here (via the shared `resolveReusedVoiceFields`
   chain-walker that cast-link-prior already uses) makes cast.json self-complete
   after an auto-match — belt-and-suspenders alongside runtime hydration. The
   persona (`voiceStyle`) is denormalised the same way (srv-18).

   No-op for any character that already owns a qwen voice, isn't a reuse, or
   whose source can't be resolved. Tolerates a non-cast-shaped patch (returns it
   untouched) so the funnel stays generic. */
async function denormaliseCastReusedVoices(
  patch: unknown,
  bookId: string,
  load: CastLoader,
): Promise<unknown> {
  if (!patch || typeof patch !== 'object' || !Array.isArray((patch as { characters?: unknown }).characters)) {
    return patch;
  }
  const cast = patch as { characters: ReuseHydratable[] };
  const characters = await hydrateCastReusedVoices(cast.characters, load, bookId);
  return { ...cast, characters };
}

/* Fill any incoming character's missing voice-DESIGN fields from the on-disk
   cast.json before the persist (the durable guard against the 2026-06-05
   The Drowning Bell strip, where the analysing→cast-confirm flow persisted a
   voiceless in-memory cast and erased the designed Qwen voices). INCOMING WINS
   when present; the existing value fills only the gap. Reuse-link fields are
   left to `denormaliseCastReusedVoices` so unlink still works. Tolerates a
   non-cast-shaped patch (returns it untouched) so the funnel stays generic. */
async function preserveDesignedVoices(bookDir: string, patch: unknown): Promise<unknown> {
  if (!patch || typeof patch !== 'object' || !Array.isArray((patch as { characters?: unknown }).characters)) {
    return patch;
  }
  const cast = patch as { characters: Array<{ id: string } & Record<string, unknown>> };
  const existing = await readJson<{ characters?: Array<{ id: string } & Record<string, unknown>> }>(
    castJsonPath(bookDir),
  );
  const existingChars = existing?.characters ?? [];
  /* #6891 — first, or a deleted voice's slot from an older page refuses the whole save. */
  const live = await dropDeletedVoicesOnCastWrite(existingChars, cast.characters);
  /* [#1899] — reject a foreign clone storage key before merging; throws a
     CastVoiceConsentError, which this route's outer catch maps to 409 (a
     refusal, not a fault). */
  rejectForeignCloneKeys(existingChars, live);
  /* [GATE 2 C-B1] — and refuse (or restore) the ERASE/REPLACE half: a present
     `overrideTtsVoices` map that drops or overwrites a stored cloned slot.
     Runs BEFORE preserveDesignedVoicesOnCastWrite, whose slot-blind
     fill-the-gap pass only ever restores a wholly-absent map. */
  const restored = preserveClonedSlotsOnCastWrite(existingChars, live);
  const characters = preserveSharedVoiceIdOnCastWrite(
    existingChars,
    preserveDeclinedVoiceFromOnCastWrite(
      existingChars,
      preserveNotLinkedToOnCastWrite(
        existingChars,
        preserveDesignedVoicesOnCastWrite(existingChars, restored),
      ),
    ),
  );
  return { ...cast, characters };
}

/* Strip fields the GET response computes fresh (currently just
   clonedElsewhereInSeries, #2006) before any cast write — a client that
   echoes back a just-fetched character (the autosave path does this) must
   never freeze a derived, point-in-time value into cast.json, where
   nothing would ever invalidate it. Tolerates a non-cast-shaped patch
   (returns it untouched), matching denormaliseCastReusedVoices and
   preserveDesignedVoices above. */
function stripDerivedCharacterFields(patch: unknown): unknown {
  if (!patch || typeof patch !== 'object' || !Array.isArray((patch as { characters?: unknown }).characters)) {
    return patch;
  }
  const cast = patch as { characters: Array<Record<string, unknown>> };
  const characters = cast.characters.map((c) => {
    const { clonedElsewhereInSeries: _derived, ...rest } = c;
    return rest;
  });
  return { ...cast, characters };
}

/* #4040 — drop every emotion variant whose base was redesigned since it was
   designed (variant-base-rev.ts), last, after the guards above have filled gaps
   from disk: a client tab that still holds a stale variant cannot write it back.
   Tolerates a non-cast-shaped patch, like its siblings. */
async function dropStaleCastVariants(patch: unknown): Promise<unknown> {
  if (!patch || typeof patch !== 'object' || !Array.isArray((patch as { characters?: unknown }).characters)) {
    return patch;
  }
  const cast = patch as { characters: unknown[] };
  return { ...cast, characters: await dropStaleVariants(cast.characters) };
}

/* Non-destructive title-only refresh. Invoked transparently from the
   book-state GET so users open a book and see real chapter names
   instead of "Chapter 1", "Chapter 2", … even when the book was
   imported before the parsers learned to extract names.

   Preserves everything except chapter titles: slug (audio file
   addressing stays valid), excluded flag, audio dir, cast.json,
   revisions.json, analysis cache, manuscript-edits.json. Bumps
   `state.chapterTitleParserVersion` so the next read short-circuits.

   How chapters pair with the fresh parse depends on what the book proves
   about its structure (#3828):
   - A valid manuscript-hints.json (a restructure after #3703): pair by the
     parse index each hint recorded (`parseIndex`, with the parse's chapter
     count), since a reorder moves bodies and a merge changes the count, and a
     parser change moves text between a title and its body, so body text is no
     key. A chapter with an origin and a real parse heading adopts that
     heading; one without an origin (merge, split), or paired with a made-up
     parse title ("Chapter N" renumbers with position), keeps its title. A
     parse whose chapter count differs from the recorded one skips, version
     not bumped. A file written before origins existed pairs by exact body
     instead (no match keeps the title). No state-vs-parse count gate.
   - A hints file that is corrupt, or is a stale restructure (it shares some
     chapter uuid with this state.json but does not validate against it and the
     manuscript): skip, version not bumped (as for a count mismatch).
   - A hints file sharing NO chapter uuid with state.json is a reparse's
     leftover (its best-effort delete failed) and counts as absent.
   - No hints file: pair by position, behind the count gate. KNOWN GAP: a book
     restructured BEFORE #3703 has no hints file and so lands here, where a
     reorder is indistinguishable from a healthy book (a title-permutation
     heuristic was tried in #3822 and reverted: it regressed healthy books).

   Skips refresh (returns state unchanged) when ANY of:
   - State is already at the current parser version.
   - Source manuscript file missing on disk.
   - parseManuscript throws (corrupt file, etc.).
   - The hints file is present but not valid for this state/manuscript, or
     records a parse chapter count the parse no longer has.
   - No hints file and the new chapter count differs from the existing count —
     splitting logic itself changed; aligning titles by index would silently
     mislabel chapters. Leave the version field as-is so a future fix can retry. */
async function refreshChapterTitles(state: BookStateJson, bookDir: string): Promise<BookStateJson> {
  const currentVersion = state.chapterTitleParserVersion ?? 1;
  if (currentVersion >= CHAPTER_TITLE_PARSER_VERSION) return state;

  const manuscriptPath = join(bookDir, safeSegment(state.manuscriptFile));
  if (!existsSync(manuscriptPath)) return state;

  try {
    /* Same legacy text-as-binary detection as the destructive reparse
       path (see PUT /:bookId/reparse). Pre-fix imports wrote raw text
       into .epub/.pdf, so route those through the text parser
       instead of crashing parseEpub on a non-zip file. */
    const buffer = await readFile(manuscriptPath);
    const looksLikeEpub =
      buffer.length >= 4 &&
      buffer[0] === 0x50 &&
      buffer[1] === 0x4b &&
      buffer[2] === 0x03 &&
      buffer[3] === 0x04;
    const looksLikePdf = buffer.length >= 5 && buffer.slice(0, 5).toString('ascii') === '%PDF-';
    const claimsBinary =
      state.manuscriptFile.endsWith('.epub') || state.manuscriptFile.endsWith('.pdf');
    const isLegacyTextMasqueradingAsBinary = claimsBinary && !looksLikeEpub && !looksLikePdf;
    const parsed = isLegacyTextMasqueradingAsBinary
      ? await parseManuscript({
          text: buffer.toString('utf8'),
          fileName: state.manuscriptFile.replace(/\.(epub|pdf)$/, '.txt'),
          extractorVersion: extractorVersionOf(state),
        })
      : await parseManuscript({
          buffer,
          fileName: state.manuscriptFile,
          sourcePath: manuscriptPath,
          /* #4217: implicit re-read: unstamped = version 1, byte-stable. */
          extractorVersion: extractorVersionOf(state),
        });

    /* #3828 — the hints read is write-free and, like the parse, outside the
       state-json leaf lock; the merge below re-validates it against the fresh read. */
    const sourceSha256 = sha256Hex(buffer);
    let hintsFile: unknown = null;
    let hintsCorrupt = false;
    try {
      hintsFile = await readManuscriptHints(bookDir);
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      hintsCorrupt = true;
    }
    /* A file sharing no chapter uuid with the book is a reparse's leftover (the
       best-effort delete failed), not a stale restructure: the reparsed chapters
       are a fresh parse, so it counts as absent and they pair by position. */
    if (hintsFile !== null && hintsShareNoUuidWith(hintsFile, state)) {
      console.warn(
        `[book-state] ${state.bookId}: ignoring a manuscript-hints.json that shares no chapter uuid with the book (a reparse's leftover).`,
      );
      hintsFile = null;
    }
    const hasHints = hintsFile !== null;
    const parsedBodies = parsed.chapters.map((p) => p.body);
    /* The pairing is decided on the caller's snapshot here and again on the
       fresh read inside the lock. */
    const pairingFor = (s: BookStateJson) => {
      const checked = hintsFromPersisted(hintsFile, s, sourceSha256);
      return checked.ok ? pairWithParse(checked.hints, parsedBodies, checked.parseChapterCount) : null;
    };
    if (hintsCorrupt || (hasHints && !pairingFor(state))) {
      console.warn(
        `[book-state] title-refresh skipped for ${state.bookId}: manuscript-hints.json is corrupt or does not belong to this book's chapters and manuscript.`,
      );
      return state;
    }
    if (hasHints && pairingFor(state)!.mode === 'skip') {
      console.warn(
        `[book-state] title-refresh skipped for ${state.bookId}: the manuscript now parses to ${parsed.chapters.length} chapters, not the count its hints recorded. Chapter split logic changed — won't risk misalignment.`,
      );
      return state;
    }

    if (!hasHints && parsed.chapters.length !== state.chapters.length) {
      console.warn(
        `[book-state] title-refresh skipped for ${state.bookId}: parsed ${parsed.chapters.length} chapters, state has ${state.chapters.length}. Chapter split logic changed — won't risk misalignment.`,
      );
      return state;
    }

    /* Replace titles (in order, or via the hints' pairing); everything else
       (slug, excluded, audio state) stays put. Skip the write when nothing actually changed
       to avoid touching mtime / triggering watchers.

       Chapters with `titleOverridden: true` are pass-through — the user
       has manually renamed them and the heuristic refresh MUST NOT
       clobber their work. The chapterTitleParserVersion bump below
       still happens so the refresh isn't re-attempted on every GET. */
    /* #3700 — the parse above is slow and ran against the caller's snapshot;
       the merge itself re-reads state.json inside the state-json lock so a
       sibling chapter render's stamp is never reverted by this write. */
    return (await updateStateJsonLocked(stateJsonPath(bookDir), (fresh) => {
      if ((fresh.chapterTitleParserVersion ?? 1) >= CHAPTER_TITLE_PARSER_VERSION) return null;
      let parseIndex: Array<number | null> | null = null;
      if (hasHints) {
        const pairing = pairingFor(fresh);
        if (!pairing || pairing.mode === 'skip') return null;
        parseIndex = pairing.index;
      } else if (parsed.chapters.length !== fresh.chapters.length) {
        return null;
      }
      const newChapters = fresh.chapters.map((c, i) => {
        if (c.titleOverridden) return c;
        const match = parseIndex ? parseIndex[i] : i;
        const p = match == null ? undefined : parsed.chapters[match];
        if (!p) return c;
        /* Through the hints, a made-up parse title ("Chapter N") is position-dependent, so
           it says nothing about this chapter: keep the one it has. */
        if (parseIndex && p.titleSynthesized) return c;
        const { titleSynthesized: _stale, ...rest } = c;
        return {
          ...rest,
          title: p.title,
          titleSynthesized: p.titleSynthesized || undefined,
        };
      });
      const titlesChanged = newChapters.some((c, i) => c.title !== fresh.chapters[i].title);
      return {
        ...fresh,
        chapters: newChapters,
        chapterTitleParserVersion: CHAPTER_TITLE_PARSER_VERSION,
        updatedAt: titlesChanged ? new Date().toISOString() : fresh.updatedAt,
      };
    })) ?? state;
  } catch (err) {
    console.warn(`[book-state] title-refresh failed for ${state.bookId}:`, (err as Error).message);
    return state;
  }
}

bookStateRouter.get('/:bookId/state', async (req: Request, res: Response) => {
  try {
    const located = await findBookByBookId(req.params.bookId);
    if (!located) return res.status(404).json({ error: 'Book not found.' });

    let { bookDir, state } = located;
    /* #3400 — the title refresh and the uuid mint each rewrite the WHOLE
       state.json from a read, so when either is owed they re-locate and run
       under the book lock: a chapter restructure that lands in between keeps
       its chapter list and the refresh's chapter-count check sees it. #3700 —
       each write is also a fresh read-modify-write inside the state-json leaf
       lock (nested inside the book lock), so a sibling render's stamp survives. */
    if (
      (state.chapterTitleParserVersion ?? 1) < CHAPTER_TITLE_PARSER_VERSION ||
      state.chapters.some((c) => !c.uuid)
    ) {
      const settled = await withLocatedBook(req.params.bookId, async (fresh) => {
        const refreshed = await refreshChapterTitles(fresh.state, fresh.bookDir);
        /* srv-35 — lazy-migrate chapter uuids on the canonical book read (the
           web player's source of truth), persisting once so the Listen view's
           resume can resolve by uuid. Idempotent. Mint + persist against a
           fresh read, then adopt the uuids that actually reached disk so this
           response matches it. */
        if (ensureChapterUuids(refreshed)) {
          const persisted =
            (await updateStateJsonLocked(stateJsonPath(fresh.bookDir), (onDisk) =>
              ensureChapterUuids(onDisk) ? onDisk : null,
            )) ?? refreshed;
          for (const ch of refreshed.chapters) {
            const onDisk = persisted.chapters.find((c) => c.id === ch.id);
            if (onDisk?.uuid) ch.uuid = onDisk.uuid;
          }
        }
        return { bookDir: fresh.bookDir, state: refreshed };
      });
      if (!settled) return res.status(404).json({ error: 'Book not found.' });
      ({ bookDir, state } = settled.value);
    }
    const cast = await readJson<{ characters: unknown[] }>(castJsonPath(bookDir));
    let edits = await readJson<{ sentences?: unknown[]; mergedAwayKeys?: string[] }>(manuscriptEditsJsonPath(bookDir));
    /* Plan 286 — read through the store: normalised (legacy drift dropped,
       stale legacy pending dropped), with fileId/rev for the client cache. An
       unreadable file must not lock the user out of the book: serve null plus a
       fixed, path-free revisionsError the client toasts once (OD2). */
    let revs: RevisionsState | null;
    let revisionsError: string | undefined;
    try {
      revs = toRevisionsState(req.params.bookId, await readRevisions(bookDir, state.chapters));
    } catch (e) {
      console.error('[book-state] revisions.json unreadable; serving the book without it', e);
      revs = null;
      revisionsError = revisionsFailureText(
        e,
        "This book's A/B review history couldn't be read, so its pending reviews aren't shown.",
      );
    }
    const changeLog = await readJson<{ events?: unknown[] }>(changeLogJsonPath(bookDir));

    /* Plan 289 (#3784) — per-field revision tokens, computed HERE from the raw
       reads: below, `cast` is decorated in place (`lines`,
       `clonedElsewhereInSeries`), `edits` is reassigned by the cache
       reconciliation, and `state` is wrapped in `stateView`. A token made from
       any of those would never match what a PUT sees on disk. */
    /* `state` itself is re-read from disk for the same reason: the lazy
       migrations above write state.json (e.g. `language: null`) but the
       in-memory object they leave behind does not carry every normalisation,
       and PUT compares against what `readBookStateOrThrow` returns. */
    const rawState = (await readBookStateOrThrow(bookDir).catch(() => null)) ?? state;
    const revisionSalt = { manuscriptId: rawState.manuscriptId, editEpoch: rawState.editEpoch };
    const sliceRevisions = {
      state: sliceRevision('state', rawState as unknown as Record<string, unknown>, revisionSalt),
      cast: sliceRevision('cast', cast, revisionSalt),
      manuscript: sliceRevision('manuscript', edits, revisionSalt),
      changeLog: sliceRevision('changeLog', changeLog, revisionSalt),
    };
    /* #6259 — serve the rows as a render sees them (after the tokens above, which
       describe the bytes on disk). */
    if (cast?.characters && Array.isArray(cast.characters)) {
      cast.characters = await castAsRendered(cast.characters as CastCharacter[]);
    }

    /* #2040 Wave 3 review round 1 IMPORTANT — loaded as its OWN statement
       with its own `.catch`, not inline in an argument list.
       An expression sitting in argument position is evaluated before the
       call it's an argument OF even happens, so a throw there would bypass
       that call's trailing `.catch(() => ({}))` entirely and escape to the
       route's outer try/catch as a whole-request 500 — it would have been
       inert only because `loadCastIdHistory` itself is documented to never
       throw, and this collector must not depend on that other module's
       invariant to stay graceful.

       #2040 Task 17 fix round 2 review — a SINGLE load, not two. This used
       to be two independent `loadCastIdHistory(bookDir)` calls (one
       `.then`ing `.supersededBy`, one `.then`ing `.rejected`), which can
       observe two different file states if a write lands between them (the
       exact split-object footgun fix round 1 closed for `buildCastResolver`
       itself, re-opened here one level up). #2092/#2089 task 3 — the
       collector now takes this WHOLE loaded object directly rather than
       `supersededBy`/`rejected` threaded as separate params, closing the
       same footgun one level further: there is no longer a way to load this
       once and still forget to pass one of its fields through.

       #3440 step 1 — hoisted from further down the handler to sit ABOVE the
       chapterCharacters / lineCountById derivation (now the FIRST consumer,
       through the resolver below) while the orphaned-character collector
       far below keeps reusing this same object: this file is still read
       exactly ONCE per GET request. */
    const orphanedCharacterFallbackHistoryFile: CastIdHistory = await loadCastIdHistory(
      bookDir,
    ).catch(() => ({ schema: 1 as const, supersededBy: {} }));

    /* #3440 step 1 — canonicalise the RAW manuscript attribution ids through
       the same `buildCastResolver` the drift detector and the orphaned-
       character collector use (CLAUDE.md: cast.json is the identity of
       record — every join on a manuscript characterId goes through it; the
       drift detector and the orphan collector already do, the attribution
       bucketing below did not). The symptom: sentences attributed
       `the-torment` while cast.json holds the row `the_torment` (the #2040
       RC2 minting drift normaliseIdKey exists for) formed their own bucket,
       so the cast row rendered 0 lines and the Fix-audio modal could not
       find the character's chapters. Unresolvable ids are KEPT RAW — a
       sentence attributed to an id with no cast row must never vanish from
       chapterCharacters / lineCountById. */
    const attributionCastResolver = buildCastResolver(
      (cast?.characters ?? []) as Array<{ id: string }>,
      orphanedCharacterFallbackHistoryFile,
    );
    /* #3440 step 2 — collect the raw→canonical mapping the response ships so
       the client can join raw attribution ids (SSE progress ticks, manuscript
       sentences, voice-prepare events) against the now-canonical chapter rows
       without re-implementing the resolver in the browser. Only ids whose
       canonical form DIFFERS from their raw spelling are recorded: a raw id
       that already equals its cast id needs no entry, and an unresolvable id
       (canon returns it raw) is absent too. */
    const characterIdAliases: Record<string, string> = {};
    const canon = (rawId: string): string => {
      const canonical = attributionCastResolver.resolve(rawId)?.character.id ?? rawId;
      if (canonical !== rawId) {
        characterIdAliases[rawId] = canonical;
      }
      return canonical;
    };

    /* Fallback for books whose stage 2 ran on older code (or hasn't fully
       finished yet): pull the per-chapter sentences from the analysis cache
       so the manuscript view shows real text instead of mock fixtures.

       When edits and cache BOTH exist, the edits win, less the lines an
       earlier analysis left behind (`withoutOutdatedLines`), which would come
       back as zombie sentences in the manuscript view.

       Also derive the per-chapter speaker map so the Generate view's chapter
       rows can seed only the characters that actually appear in each chapter
       — without this the reducer falls back to all-cast and the pill list
       flickers from "filtered" to "everyone" on hydrate. */
    const chapterCharacters: Record<number, string[]> = {};
    /* Total attributed-sentence count per character id, derived from the same
       post-fold sentence list used for chapterCharacters. Used below to
       backfill the denormalised `lines` field on cast rows that were created
       WITHOUT one — a roster-added / cross-book-linked row (cast-add-from-
       roster.ts mints `<id>_from_<book>` with no `lines`, and nothing rewrites
       it after attribution), which otherwise renders a blank line count in the
       cast view even though the manuscript attributes lines to it. */
    const lineCountById = new Map<string, number>();
    /* Chapters whose Phase 0a cast detection failed across the analyzer's
       built-in retry. Surfaced so the analysing view can render a
       per-chapter Retry button that survives reload — without this, the
       failed-id set lives only on the in-flight SSE and is lost the
       moment the user navigates away. Sourced from the analysis cache,
       populated in analysis.ts:913 (full route) and the subset route. */
    let failedChapterIds: number[] = [];
    let failedChapterErrors: Record<string, ChapterErrorRecord> = {};
    /* Plan 287 §3.4 (C18, C20, F) — server facts the analysing view reads
       after a reload or a dropped snapshot: the roster is final
       (`stage1Ready`); the book has not reached Confirm and still needs a main
       resume (`resumeRequired` — never true past Confirm, so no Resume is
       offered on a confirmed book); the non-excluded chapters without a
       current take (`unattributedChapterIds`, the Generate view's analysis gaps);
       and the non-excluded chapters with no narratable text (`noTextChapterIds`,
       #3507), which generation counts complete without audio. */
    let stage1Ready = false;
    let resumeRequired = false;
    let unattributed: number[] = [];
    let noText: number[] = [];
    if (state.manuscriptId) {
      const cache = await loadAnalysisCache(state.manuscriptId);
      failedChapterIds = cache.failedChapterIds ?? [];
      failedChapterErrors = cache.failedChapterErrors ?? {};
      const activeIds = (state.chapters ?? []).filter((c) => !c.excluded).map((c) => c.id);
      stage1Ready = !!cache.stage1;
      resumeRequired = !reachedConfirm(state, cache) && stage1Ready && !analysisCompleteFor(cache, activeIds);
      unattributed = unattributedChapterIds(cache, activeIds);
      noText = noTextChapterIds(cache, activeIds);
      /* #5319 — owner decision: a chapter the user emptied is complete with no audio,
         like a no-text chapter: no analysis gap, no Re-analyse affordance. Only once the
         book has reached Confirm: before it the chapter is re-attributed, as
         resumeRequired above already counts its missing key. */
      const emptiedActive = await honouredEmptiedChapterIds(state, cache, bookDir, (e) =>
        console.error('[book-state] read of the emptied-chapter mark failed', e),
      );
      if (emptiedActive.size > 0) {
        unattributed = unattributed.filter((id) => !emptiedActive.has(id));
        noText = activeIds.filter((id) => emptiedActive.has(id) || noText.includes(id));
      }
      /* Spec §3.4 book-state row, amended by PR #3505 gate pass 1 — past
         Confirm, manuscript-edits.json is authoritative downstream (generation
         rebuilds the cache from it), so a chapter whose sentences it carries
         is attributed even when the cache has no take for it (a sample /
         handoff-less book) or only a pending one. A chapter in
         failedChapterErrors keeps its gap. */
      if (reachedConfirm(state, cache) && Array.isArray(edits?.sentences)) {
        const editedChapters = new Set<number>();
        for (const s of edits.sentences as Array<{ chapterId?: unknown }>) {
          if (typeof s?.chapterId === 'number') editedChapters.add(s.chapterId);
        }
        unattributed = unattributed.filter((id) => !editedChapters.has(id) || Object.hasOwn(failedChapterErrors, String(id)));
      }
      const cachedSentences = Object.values(cache.chapters ?? {}).flat();
      if (edits && Array.isArray(edits.sentences) && edits.sentences.length > 0) {
        if (cachedSentences.length > 0) {
          const filtered = withoutOutdatedLines(
            edits.sentences as Array<{ id?: number }>,
            cachedSentences,
          );
          // fs-58 — preserve mergedAwayKeys across the sentences-filter reassignment.
          edits = { sentences: filtered, mergedAwayKeys: edits.mergedAwayKeys };
        }
      } else if (cachedSentences.length > 0) {
        edits = { sentences: cachedSentences };
      }
      /* Prefer the post-fold sentence list (manuscript-edits.json, or the
         cache-seeded fallback above) because the analysis cache intentionally
         retains pre-fold descriptor ids ("the-jogger", "drooly-boy"). Those
         ids never reach the synth pipeline — `foldMinorCast` rewrote them to
         `unknown-male` / `unknown-female` before manuscript-edits.json was
         written. Seeding the Generate-view chapter rows from the raw cache
         would render phantom Queued pills for the descriptor ids, which the
         synth job never advances. Fall back to the cache only when no edits
         are available at all (analysis hasn't completed). */
      const editsForSpeakers = (edits?.sentences ?? []) as Array<{
        chapterId?: unknown;
        characterId?: unknown;
      }>;
      if (editsForSpeakers.length > 0) {
        const bucketByChapter = new Map<number, Set<string>>();
        for (const sent of editsForSpeakers) {
          if (typeof sent?.chapterId !== 'number') continue;
          if (typeof sent?.characterId !== 'string') continue;
          let bucket = bucketByChapter.get(sent.chapterId);
          if (!bucket) {
            bucket = new Set();
            bucketByChapter.set(sent.chapterId, bucket);
          }
          /* #3440 step 1 — bucket under the CANONICAL cast id (raw spelling
             kept when nothing resolves) so drift-spelled attributions count
             onto the cast row instead of a phantom zero-lined entry. */
          const speakerId = canon(sent.characterId);
          bucket.add(speakerId);
          lineCountById.set(speakerId, (lineCountById.get(speakerId) ?? 0) + 1);
        }
        for (const [id, ids] of bucketByChapter) chapterCharacters[id] = [...ids];
      } else {
        for (const [chapterId, sentences] of Object.entries(cache.chapters ?? {})) {
          const id = Number(chapterId);
          if (Number.isNaN(id)) continue;
          const ids = new Set<string>();
          for (const sent of sentences) {
            /* #3440 step 1 — same canonicalisation as the edits branch. */
            const speakerId = canon(sent.characterId);
            ids.add(speakerId);
            lineCountById.set(speakerId, (lineCountById.get(speakerId) ?? 0) + 1);
          }
          chapterCharacters[id] = [...ids];
        }
      }
    }

    /* Derive the denormalised `lines` count on every cast row from the
       attribution above, so the cast view always reflects the CURRENT
       manuscript-edits attribution rather than a stale value stamped at
       analysis time. This fixes two classes of wrong count at once:
         - roster-added / cross-book-linked rows (`<id>_from_<book>`, minted by
           cast-add-from-roster.ts with no `lines` field) that read as blank;
         - any row whose stored count drifted after a manual reattribution /
           boundary move that never rewrote the cast.

       Gated on having an attribution source: `lineCountById` is only populated
       when a non-empty sentence list (manuscript-edits.json, or the cache
       fallback) was loaded above. When analysis hasn't produced sentences yet
       the map is empty — leave the stored counts alone rather than wiping every
       row to 0. A row with an attribution source but no sentences of its own
       becomes a truthful 0. */
    if (lineCountById.size > 0 && cast?.characters && Array.isArray(cast.characters)) {
      for (const c of cast.characters as Array<{ id?: unknown; lines?: unknown }>) {
        if (typeof c?.id !== 'string') continue;
        c.lines = lineCountById.get(c.id) ?? 0;
      }
    }

    /* clonedElsewhereInSeries (#2006) — computed fresh on every GET, ONE
       batched scan for the whole cast rather than one per character (see
       findClonedVoiceIdsAmongMatches's own comment for why: a per-character
       scan turns this into a C×B walk on a hot read path). Excludes this
       book's own copy so a character isn't flagged true purely because it
       is cloned locally — that's already surfaced via overrideTtsVoices. */
    const isStandalone = state.isStandalone === true;
    const seriesInfo = isStandalone ? null : await findAuthorSeriesForBookId(req.params.bookId);
    /* #2718 review round 1 — this scan walks every OTHER linked book's own
       cast.json too; a corrupt sibling must not 500 an otherwise-healthy GET
       of THIS book's state. Advisory-only (never write-gating — the field is
       stripped again on PUT), so failing open to "nothing found" is the
       correct degrade: the badge just doesn't show until the sibling is
       fixed, same as any other book briefly missing from the scan. */
    const clonedVoiceIds = seriesInfo
      ? await findClonedVoiceIdsAmongMatches(seriesInfo, bookDir).catch((err) => {
          console.warn(
            `[book-state] clonedElsewhereInSeries scan failed for ${req.params.bookId}:`,
            err,
          );
          return new Set<string>();
        })
      : new Set<string>();
    if (cast?.characters && Array.isArray(cast.characters)) {
      const rows = (cast.characters as unknown as BorrowableRow[]).filter((c) => c && typeof c === 'object');
      for (const c of cast.characters as Array<{ id?: unknown; voiceId?: unknown } & Record<string, unknown>>) {
        if (!c || typeof c !== 'object') continue;
        const linkId = typeof c.id === 'string' ? voiceLinkId(c as unknown as BorrowableRow, rows) : undefined;
        c.clonedElsewhereInSeries = linkId ? clonedVoiceIds.has(linkId) : false;
      }
    }

    // Derive which chapters have audio output on disk so the generation view
    // can render true progress on re-open. Matches chapters by slug.
    let completedSlugs: string[] = [];
    try {
      completedSlugs = state.chapters
        .filter((c) => chapterAudioExists(audioDir(bookDir), c.slug))
        .map((c) => c.slug);
    } catch {
      /* fall through with empty list */
    }

    /* Plan 77 — per-chapter EBU R128 loudness sidecar payloads keyed by
       chapter id. Read once on book-open so the LUFS report card in the
       Listen view doesn't have to N-fan-out one chapter-audio meta fetch
       per chapter row. Missing/malformed sidecar → null entry; the
       frontend uses absence to render a neutral "no data" badge. Plan 274:
       drift comparisons are gated on `measurementSource` provenance
       (`'ebur128'` = real measurement; `'loudnorm'` = re-measurement
       failed, render neutral), falling back to the legacy
       `twoPass === true` rule only when `measurementSource` is absent
       (a sidecar written before this field existed). Tolerant of
       directory absence (no audio generated yet) — `chapterLufs` stays
       empty in that case. */
    const chapterLufs: Record<number, LoudnormSidecarJson | null> = {};
    try {
      if (existsSync(audioDir(bookDir))) {
        for (const ch of state.chapters) {
          const lufsPath = livePartPath(audioDir(bookDir), ch.slug, 'lufs');
          if (!existsSync(lufsPath)) {
            chapterLufs[ch.id] = null;
            continue;
          }
          try {
            const payload = await readJson<LoudnormSidecarJson>(lufsPath);
            if (
              payload &&
              typeof payload.i === 'number' &&
              typeof payload.target === 'number'
            ) {
              chapterLufs[ch.id] = payload;
            } else {
              chapterLufs[ch.id] = null;
            }
          } catch {
            /* malformed sidecar — degrade to null rather than failing
               the whole book-state request. */
            chapterLufs[ch.id] = null;
          }
        }
      }
    } catch {
      /* fall through — chapterLufs stays {} */
    }

    /* Rehydrate the in-memory ManuscriptRecord if missing (after a server
       restart). Must parse the manuscript fully — a previous version read
       the file as utf-8 bytes with empty chapter bodies, which for EPUB
       meant the binary ZIP archive ended up in sourceText and the analyzer
       was handed empty chapters. Symptom: wordCount displayed orders of
       magnitude too low and Phase 0a logged "0 chars" per chapter. The
       analyzer route also calls getOrHydrateManuscript, but it short-
       circuits on whatever is already in the store, so the poisoned record
       persisted through the analysis run. */
    /* #6919 -- the counts are a label: a held book leaves them out of this one answer. */
    const rec = await getOrHydrateManuscript(state.manuscriptId).catch((err: unknown) => {
      if (!(err instanceof BookLookupHeldError)) throw err;
      console.warn(`[book-state] manuscript of ${JSON.stringify(state.bookId)} is in use; counts left out`);
      return undefined;
    });
    const manuscript = rec ? { wordCount: rec.wordCount, format: rec.format } : null;

    /* fe-16 — per-character render-time fallback engine, aggregated across the
       book's rendered chapters' segments files. `'kokoro'` for a character
       that fell back from Qwen on any rendered chapter; the cast view threads
       it into resolveVoiceStatus so the live Status pill reads
       "Fallback (Kokoro)". Empty `{}` when nothing has rendered / fallen back.
       Tolerant of missing audio dir (loadSegmentsFiles returns []). */
    const renderedFallbackByCharacter = await collectRenderedFallbackEngines(
      bookDir,
      state.chapters,
    ).catch(() => ({}));

    /* #3440 step 1 — the cast-id history file is loaded ONCE near the top of
       this handler (single load preserved from #2040 Wave 3) and the same
       object feeds BOTH the attribution canonicaliser and the collector call
       below. Do NOT re-load it here. */

    /* #2023 Piece 1, widened #2040 Wave 3 (task 16) — per-orphaned-characterId
       render-time substitution, aggregated the same way as
       renderedFallbackByCharacter just above but keyed by the ORPHANED id (a
       manuscript attribution that does not exactly match a live cast id,
       e.g. a cast/analysis id-romanisation drift) rather than a real cast
       id. Reported for every such segment now, classified against the live
       cast + the id-history side-table via the same `buildCastResolver` the
       drift detector (`revisions.ts`) uses — not gated on the #2023 stamp,
       which measured 0/188 coverage across all 20 books (spec §4.6). Empty
       `{}` when nothing is orphaned. Tolerant of a missing audio dir /
       missing history file. */
    /* #2129 — the collector's own type stays `AudioCurrency` (`true | false |
       'unknown'`), which the repair-pass consumer (Task 9) imports directly;
       OpenAPI cannot express that union as one scalar without an awkward
       `oneOf`, so the wire shape is the STRING enum `'true' | 'false' |
       'unknown'` instead — converted here, at the route boundary, not inside
       the collector. The `.catch(() => ({}))` must stay INSIDE the awaited
       call and typed, or the result widens to `Record<…> | {}` and `v` below
       will not narrow (round 1, M19) — annotating the local is the smallest
       fix. */
    const rawFallbacks: Record<string, OrphanedCharacterFallback> =
      await collectOrphanedCharacterFallbacks(
        bookDir,
        state.chapters,
        (cast?.characters ?? []) as Array<{ id: string }>,
        orphanedCharacterFallbackHistoryFile,
      ).catch(() => ({}));
    const orphanedCharacterFallbacks = Object.fromEntries(
      Object.entries(rawFallbacks).map(([id, v]) => [
        id,
        { ...v, audioCurrent: String(v.audioCurrent) },
      ]),
    );

    /* Render-time sentence→speaker map per rendered chapter (#650). The frontend
       diffs it against the live manuscript to flag a `done` chapter whose
       sentences were reassigned after it rendered — precise (no false positives)
       and immediate (recomputed from the live manuscript), superseding the
       time-based change-log heuristic. Tolerant of a missing audio dir. */
    const renderedSpeakersByChapter = await collectRenderedSpeakerMaps(
      bookDir,
      state.chapters,
    ).catch(() => ({}));

    /* #1105 — render-time sentence→textHash map per rendered chapter. The frontend
       diffs it against the live manuscript text to flag a `done` chapter whose text
       was edited after it rendered (the text sibling of renderedSpeakersByChapter;
       synth is keyed on text, so an edited line is stale on every engine). Tolerant
       of a missing audio dir; empty on books rendered before #1105. */
    const renderedTextByChapter = await collectRenderedTextHashesByChapter(
      bookDir,
      state.chapters,
    ).catch(() => ({}));

    /* fs-58 (#1041) — render-time sentence→instructHash map per rendered chapter.
       The frontend diffs it against the live manuscript instruct to flag a chapter
       whose instruct was edited after it rendered (the instruct sibling of
       renderedTextByChapter; stamped only on the 1.7b liveInstruct path, so a
       chapter rendered on any other engine is absent). Tolerant of a missing audio
       dir; empty on books rendered before fs-58. */
    const renderedInstructByChapter = await collectRenderedInstructHashesByChapter(
      bookDir,
      state.chapters,
    ).catch(() => ({}));

    /* Apply the brand default for narratorCredit in the GET response so the
       frontend always sees 'Castwright' when no explicit credit has been set.
       The on-disk value is left untouched — the PATCH/write path persists the
       explicit value on the next save. */
    const stateView = {
      ...state,
      narratorCredit:
        state.narratorCredit && state.narratorCredit.trim()
          ? state.narratorCredit
          : DEFAULT_NARRATOR_CREDIT,
    };

    /* #2254 -- chapters whose hydrated body is merged-turn degraded (derived,
       memoised per record; exclusion and pairing applied per request). */
    const paragraphsMergedChapters = paragraphsMergedChapterIds(state, rec);

    res.json({
      state: stateView,
      sliceRevisions,
      cast,
      manuscript,
      ...(paragraphsMergedChapters ? { paragraphsMergedChapters } : {}),
      manuscriptEdits: edits,
      revisions: revs,
      ...(revisionsError ? { revisionsError } : {}),
      completedSlugs,
      chapterCharacters,
      characterIdAliases,
      chapterLufs,
      renderedFallbackByCharacter,
      orphanedCharacterFallbacks,
      renderedSpeakersByChapter,
      renderedTextByChapter,
      renderedInstructByChapter,
      changeLog: changeLog?.events ?? null,
      analysis: {
        failedChapterIds,
        failedChapterErrors,
        stage1Ready,
        resumeRequired,
        unattributedChapterIds: unattributed,
        noTextChapterIds: noText,
      },
    });
  } catch (e) {
    if (answerBookInUse(res, e)) return;
    console.error('[book-state] GET failed', e);
    /* #3711 (PR #3714 review pass 3) -- an fs error's message embeds the
       absolute workspace path (this app is served over LAN): the raw error goes
       to the log above, the body is a fixed sentence. */
    res.status(500).json({ error: requestFailureMessage(e, 'Failed to read book state.') });
  }
});

/* GET /api/books/:bookId/dropped-quotes
   Returns the full dropped-quotes ledger (every batch ever recorded for
   this book) so the analysing view can render the read-only audit
   panel and PowerShell scripts can grep the file directly during
   qwen3.5:4b reliability tuning. The envelope is append-only — see
   server/src/store/dropped-quotes.ts for the shape. Empty envelope
   when the file doesn't exist yet (book just uploaded, or all runs
   had zero drops). */
/* GET /api/books/:bookId/analysis/state
   Cold-boot rehydration for the top-bar AnalysisPill across browser
   reload + server restart. The sticky-analysis in-flight map and the
   client-side `analysis.activeStream` snapshot both evaporate on
   their respective restart — this endpoint re-seeds the pill from
   the live in-flight job (when the server is still alive) or from
   the per-book `analysis-state.json` snapshot (when it isn't).

   Resolution order:
   1. Look up manuscriptId from the book's state.json.
   2. If a live, non-aborted in-flight job exists, return its current
      phase + running state (memory wins over disk because it has
      the freshest progress).
   3. Else read .audiobook/analysis-state.json. Coerce `running` on
      disk → `paused` in the response because no live job means the
      analyzer didn't survive the restart — the user must click
      Resume to re-attach.
   4. Else 404 (no rehydratable state).

   See docs/features/archive/32-sticky-analysis.md "Cold-boot rehydration"
   for the full invariant set. */
bookStateRouter.get('/:bookId/analysis/state', async (req: Request, res: Response) => {
  try {
    const located = await findBookByBookId(req.params.bookId);
    if (!located) return res.status(404).json({ error: 'Book not found.' });

    const { bookDir, state } = located;
    const manuscriptId = state.manuscriptId;
    if (!manuscriptId) {
      return res.status(404).json({ error: 'No analysis state.' });
    }

    /* Memory-first: live in-flight job is freshest. snapshotInFlightAnalysis
       returns null when no job exists or the controller is aborted. */
    const live = snapshotInFlightAnalysis(manuscriptId);
    if (live) return res.json(live);

    /* Disk-fallback. Coerce `running` → `paused` because no live job
       means the analyzer didn't survive whatever wiped the in-memory
       map (server restart, crash, kill). */
    const onDisk = await readAnalysisState(bookDir);
    if (onDisk) {
      const coerced: AnalysisStateFile =
        onDisk.state === 'running' ? { ...onDisk, state: 'paused' } : onDisk;
      return res.json(coerced);
    }

    return res.status(404).json({ error: 'No analysis state.' });
  } catch (e) {
    if (answerBookInUse(res, e)) return;
    console.error('[book-state] analysis/state GET failed', e);
    res.status(500).json({
      error: requestFailureMessageFs(e, (e as Error).message || 'Failed to read analysis state.'),
    });
  }
});

/* #3774 — which long jobs (`BookJobKind`) are registered for the book right now.
   The Generate view disables "Include in book" while any is, so the include's
   Cancel rollback only ever meets its own subset run. A lock-free read of the
   in-memory registry (a leaf: nothing here writes, so no book-op); an unknown
   book is simply not busy. */
bookStateRouter.get('/:bookId/busy', (req: Request, res: Response) => {
  res.json({ kinds: bookJobKinds(req.params.bookId) });
});

bookStateRouter.get('/:bookId/dropped-quotes', async (req: Request, res: Response) => {
  try {
    const located = await findBookByBookId(req.params.bookId);
    if (!located) return res.status(404).json({ error: 'Book not found.' });
    const file = await loadDroppedQuotes(located.bookDir, located.state.manuscriptId ?? '');
    res.json(file);
  } catch (e) {
    if (answerBookInUse(res, e)) return;
    console.error('[book-state] dropped-quotes GET failed', e);
    res.status(500).json({
      error: requestFailureMessageFs(e, (e as Error).message || 'Failed to read dropped-quotes.'),
    });
  }
});

/* manuscript-edits.json is written verbatim from this patch with no merge —
   a client that computes a bad `sentences` array (e.g. stale/placeholder
   state sent back before the real analysis hydrated) silently clobbers the
   real file. Shape-validate before writing, and refuse a patch that would
   wipe out a manuscript that currently has content: it's never legitimate
   for an edit action to reduce a book to zero sentences.

   Each sentence uses `.passthrough()`, not the analyzer's bare `.strict()`
   sentenceSchema: manuscript-edits.json rows are documented (restructure.ts's
   RestructureSentence) to carry additive fields — startMs/endMs are already
   part of the OpenAPI Sentence contract — that "aren't structural and
   shouldn't be lost". A strict per-sentence schema would 400 the whole patch
   the first time such a field is ever populated, and the client-side autosave
   only console.errors a failed PUT — silently dropping the user's edit. */
const manuscriptPatchSchema = z
  .object({
    sentences: z.array(sentenceSchema.passthrough()),
    mergedAwayKeys: z.array(z.string()).optional(),
  })
  .strict();

export { busySentence };

/* R55 (PR #4103 pass 5, owner ruling 2026-11-12) — a cast-identity write (one that changes
   the roster's id set, or writes merge / `supersededBy` history) is refused while an analysis
   job is registered for the book, the same signal the whole-slice cast PUT below uses. Call it
   INSIDE the write's own book-op span, before any read or write: a registration takes book-op
   (`runBookJob`), so a job cannot register between this check and the write. A write that only
   touches voice, style or decline markers, and a suggestion dismissal, never calls it. null
   when the write may go ahead. */
export function castIdentityBusyRefusal(bookId: string): { error: string; code: 'book_busy' } | null {
  const kinds = bookJobKinds(bookId);
  return kinds.includes('analysis') ? { error: busySentence(kinds, 'cast-save'), code: 'book_busy' } : null;
}

/* #3711 — the 409 for each refusal the sanctioned movers raise. Every body is
   `{ error: <sentence>, code }`; none carries a path. null = not one of ours. */
function bookOpRefusal(
  e: unknown,
  action: 'rename' | 'delete',
): { status: number; body: { error: string; code: string } } | null {
  if (e instanceof BookBusyError) {
    return { status: 409, body: { error: busySentence(e.kinds, action), code: 'book_busy' } };
  }
  if (e instanceof BookPathTakenError) {
    return {
      status: 409,
      body: {
        error: 'A book already exists at that Author/Series/Title path. Pick a different title or series.',
        code: 'book_path_taken',
      },
    };
  }
  if (e instanceof BookFolderInUseError) {
    return {
      status: 409,
      body: {
        error:
          "The book's folder is in use (for example a chapter is playing or open in another program). Close it and retry.",
        code: 'book_folder_in_use',
      },
    };
  }
  if (e instanceof BookPartlyDeletedError) {
    return {
      status: 409,
      body: {
        error: `The book was removed from your library, but some of its files in its folder are still open in another program and were left behind. Close that program and delete the leftover "${e.title}" folder by hand.`,
        code: 'book_partly_deleted',
      },
    };
  }
  return null;
}

/* Plan 289 (#3784) — the conditional-write check. `carried` are the fields the
   write carries; `nextContent` is the server's post-merge, post-transform value
   (what would be written), `currentContent` the fresh read the write derives
   from. A field the write leaves as it is never refuses (a retry after a lost
   response lands as a no-op). Throws before anything is written. */
function assertRevisionFresh(
  slice: SliceName,
  base: SliceRevision | undefined,
  carried: readonly string[],
  currentContent: unknown,
  nextContent: unknown,
  salt: RevisionSalt,
): void {
  if (!base) return;
  const current = sliceRevision(slice, currentContent as Record<string, unknown> | null, salt);
  const all = sliceRevision(slice, nextContent as Record<string, unknown> | null, salt);
  const next: SliceRevision = {};
  for (const f of carried) next[f] = all[f];
  const stale = staleFields(base, current, next);
  if (stale.length > 0) {
    console.warn(`[book-state] PUT refused: stale ${slice} field(s) ${stale.join(', ')}`);
    throw new StaleRevisionError(stale);
  }
}

/** The fields of `fields` that `patch` supplies (a literal null counts). */
const carriedFields = (fields: readonly string[], patch: unknown): string[] =>
  patch && typeof patch === 'object'
    ? fields.filter((f) => (patch as Record<string, unknown>)[f] !== undefined)
    : [];

/** The salt for a non-state slice's check, read fresh inside that slice's span
 *  (a plain read, not a lock). `fallback` is the resolve-time state. */
async function readRevisionSalt(bookDir: string, fallback: BookStateJson): Promise<RevisionSalt> {
  const st = (await readBookStateOrThrow(bookDir)) ?? fallback;
  return { manuscriptId: st.manuscriptId, editEpoch: st.editEpoch };
}

const STALE_REVISION_SENTENCE =
  'This book was changed elsewhere since your edit was made, so the edit was not saved.';

bookStateRouter.put('/:bookId/state', async (req: Request, res: Response) => {
  try {
    const body = req.body as {
      slice?: 'cast' | 'manuscript' | 'revisions' | 'state' | 'changeLog';
      patch?: unknown;
      baseRevision?: unknown;
    };
    /* Plan 289 — absent means unconditional (today's behaviour); present must be
       a flat map of string tokens. */
    if (body?.baseRevision !== undefined && !isSliceRevision(body.baseRevision)) {
      return res.status(400).json({ error: 'baseRevision must be a map of field to token string.' });
    }
    const baseRevision = body?.baseRevision as SliceRevision | undefined;
    let revision: SliceRevision | undefined;
    /* #6259 — a cast save can give a row a voice (a new link): the client takes it from here. */
    let castVoices: Awaited<ReturnType<typeof castVoicesAfterWrite>>;
    /* Plan 317 — this request confirmed the cast: read on the locked state, followed once the
       locks are released. */
    let confirmedNow = false;

    /* #3711 — the whole slice runs under the book's `book-op` lock, resolved
       UNDER it: a folder-renaming PUT queued behind another quick operation on
       this book now waits for it instead of running the moment it releases the
       state-json lock, and a waiter resumes on the moved folder.
       #3400 (reconciled with #3711) — inside book-op, the `state` and
       `manuscript` slices are read-modify-write of state.json /
       manuscript-edits.json, which a chapter restructure also rewrites under
       `withBookLock`, so each takes that lock around its read -> write (order:
       book-op -> book -> state-json). `cast` keeps its own `withCastLock` and
       never nests under the book lock (book-op -> cast). A folder move takes
       the book lock inside `moveBookFolder` itself, under the path claim. */
    const outcome = await withBookOp(req.params.bookId, async (book): Promise<{ status: number; body: unknown } | null> => {
    if (!body?.slice || body.patch === undefined) {
      return { status: 400, body: { error: 'slice and patch are required.' } };
    }

    const { bookDir } = book;
    switch (body.slice) {
      case 'cast': {
        /* #4031 — while an analysis job is registered the cast is read-only: the
           job re-reads cast.json under the lock and a whole-slice write from a
           client holding a pre-run slice would clobber its rows. Checked inside
           book-op (a registration cannot race it) and before any read or write,
           so a refusal touches nothing. One slice per PUT, so this refuses the
           whole request. */
        const kinds = bookJobKinds(book.bookId);
        if (kinds.includes('analysis')) {
          return { status: 409, body: { error: busySentence(kinds, 'cast-save'), code: 'book_busy' } };
        }
        /* #1981 — the read inside `preserveDesignedVoices` (the on-disk
           `existing` cast that feeds the clone-consent guards) and the write
           below it must be one atomic span: locking only the write would
           leave the guards reading a snapshot that a concurrent writer (e.g.
           POST /voice-library/:voiceUuid/assign) can invalidate between the
           read and this write, silently erasing whatever it just planted. */
        /* Plan 317 — a save that drops or moves a link keeps the voice. Reading the linked books and
           copying a voice is slow, so such a save lets go of the cast lock once, judges, and takes
           it again. */
        let dropped: DroppedLinks | undefined;
        let moved: MovedLinks | undefined;
        let toJudge: unknown;
        let onDisk: ReadonlyArray<object> = [];
        const saveCast = () => withCastLock(bookDir, async () => {
          /* Plan 289 — the check runs on the `existing` cast.json read inside
             this same span, against the value that would be written. A consent
             refusal raised by the transform is judged on the raw patch first:
             a stale write answers stale_revision, not the consent 409. */
          const salt = await readRevisionSalt(bookDir, book.state);
          const existing = await readJson<Record<string, unknown>>(castJsonPath(bookDir));
          /* #6259 — the rows came out of the GET with borrowed voices filled in. Dropped before
             any guard reads them: a borrowed My voices slot is not the client's write, and the row
             takes its voice from the link it has now. */
          const sent = keepHandLinks(body.patch, existing);
          if (!dropped && (dropsLinks(existing, body.patch) || movesLinks(existing, sent))) {
            toJudge = existing;
            return;
          }
          const links = dropped ?? { rows: new Map(), discard: async () => {} };
          const kept = keptLinks(links, existing);
          const { patch, held } = dropBorrowedVoices(
            withKeptLinks(withStoredVoices(sent, existing, moved), existing, kept),
            existing,
          );
          let toWrite: ReturnType<typeof stripDerivedCharacterFields>;
          try {
            const guarded = await preserveDesignedVoices(bookDir, patch);
            /* A SAVE path (the spread voice is written into cast.json): fail closed on an
               unreadable manifest (#5811). */
            const load = createWorkspaceCastLoader({ failClosed: true });
            const own = await keepOwnAndLent(guarded, existing, load);
            const filled = await denormaliseCastReusedVoices(own, book.state.bookId, load);
            const denormalised = await markSaveFills(own, filled, existing, load, {
              engine: engineForModelKey(getCachedUserSettings().defaultTtsModelKey),
              language: book.state.language ?? 'en',
            });
            const removed = applyMovedLinks(
              applyDroppedLinks(denormalised, existing, links, kept),
              sent,
              existing,
              moved,
            );
            toWrite = await dropStaleCastVariants(stripDerivedCharacterFields(removed));
          } catch (err) {
            if (err instanceof CastVoiceConsentError) {
              assertRevisionFresh('cast', baseRevision, CAST_REVISION_FIELDS, existing, patch, salt);
            }
            throw err;
          }
          assertRevisionFresh('cast', baseRevision, CAST_REVISION_FIELDS, existing, toWrite, salt);
          await writeJsonAtomic(castJsonPath(bookDir), toWrite);
          onDisk = (toWrite as { characters?: object[] }).characters ?? [];
          revision = sliceRevision('cast', toWrite as unknown as Record<string, unknown>, salt);
          /* Measured against what the client sent, which is what it holds: a value that this save
             copied from the linked book is still borrowed there. On disk it is the row's own from
             now on, and a later link does not replace it. */
          castVoices = await castVoicesAfterWrite(bookDir, (held as { characters?: unknown } | null)?.characters);
          castVoices = castVoices?.map((v) => (kept.has(v.id) ? { ...v, linkKept: true } : v));
        });
        await saveCast();
        if (toJudge) {
          dropped = await judgeDroppedLinks(toJudge, body.patch);
          try {
            moved = await judgeMovedLinks(
              toJudge,
              keepHandLinks(body.patch, toJudge),
              bookStateLanguage(book.state),
            );
            await saveCast();
          } finally {
            await dropped.discard(onDisk);
            await moved?.discard(onDisk);
          }
        }
        break;
      }
      case 'manuscript': {
        /* #4098 — while an analysis job is registered the manuscript is read-only,
           because both jobs rewrite `manuscript-edits.json` wholesale at their persist
           and would revert this write. Checked inside book-op before any read or
           write, so a refusal touches nothing. */
        const kinds = bookJobKinds(book.bookId);
        if (kinds.includes('analysis')) {
          return { status: 409, body: { error: busySentence(kinds, 'manuscript-save'), code: 'book_busy' } };
        }
        const parsed = manuscriptPatchSchema.safeParse(body.patch);
        if (!parsed.success) {
          return { status: 400, body: { error: `Malformed manuscript patch: ${parsed.error.message}` } };
        }
        /* #7044 -- a stopped chapter change is finished first: any write of the
           sentences would make its replay drop the journal. Before the book lock,
           as the replay takes it. A write failure that leaves the journal is the
           same refusal as a file it could not read. */
        const renumbered = await finishPendingRestructure(book).catch((err: unknown) => {
          if (err instanceof PendingRestructureJournalError) throw err;
          if (!existsSync(restructureEditsJournalPath(bookDir))) throw err;
          console.warn('[book-state] the pending chapter change could not be finished', err);
          throw new PendingRestructureJournalError();
        });
        /* The page's sentences may carry the old chapter numbers. With a base for them
           the check below judges; without one nothing else would. */
        if (renumbered && baseRevision?.sentences === undefined) {
          throw new StaleRevisionError([...MANUSCRIPT_REVISION_FIELDS]);
        }
        const editsPath = manuscriptEditsJsonPath(bookDir);
        const refusal = await withBookLock(book.bookId, async () => {
          /* readJson itself already returns null for a missing file — do NOT
             additionally catch here. A JSON.parse failure on a corrupt/truncated
             file must propagate to the route's outer catch (500), not collapse
             to the same "no existing content" null the wipe-guard below relies
             on to decide whether it's safe to accept an empty sentence list. */
          const existing = await readJson<{
            sentences?: { chapterId: number }[];
            emptiedChapterIds?: unknown;
          }>(editsPath);
          const salt = await readRevisionSalt(bookDir, book.state);
          assertRevisionFresh(
            'manuscript',
            baseRevision,
            carriedFields(MANUSCRIPT_REVISION_FIELDS, parsed.data),
            existing,
            parsed.data,
            salt,
          );
          if (existing?.sentences?.length && parsed.data.sentences.length === 0) {
            return {
              status: 409,
              body: { error: 'Refusing to overwrite an analysed manuscript with an empty sentence list.' },
            };
          }
          /* #5319 — server-owned mark of the chapters the user emptied: a chapter
             that had sentences (or was already marked) and has none in this save.
             Derived, so it stays out of the revision token. */
          const emptied = carryEmptiedChapterIds(
            [
              ...(emptiedChapterIds(existing) ?? []),
              ...(existing?.sentences ?? []).map((s) => s.chapterId),
            ],
            parsed.data.sentences,
          );
          await writeJsonAtomic(editsPath, {
            ...parsed.data,
            ...(emptied ? { emptiedChapterIds: emptied } : {}),
          });
          revision = sliceRevision('manuscript', parsed.data, salt);
          return null;
        });
        if (refusal) return refusal;
        break;
      }
      case 'revisions':
        return {
          status: 400,
          body: {
            error: 'revisions_server_owned',
            message: 'revisions.json is written by the server; use the revision operations.',
          },
        };
      case 'changeLog': {
        /* Plan 289 — the revision check and the write are one `book`-locked
           read -> write, shared with the analysis carried-forward append and
           the reparse append (#3784; order book-op -> book). */
        await withBookLock(book.bookId, async () => {
          const salt = await readRevisionSalt(bookDir, book.state);
          assertRevisionFresh(
            'changeLog',
            baseRevision,
            carriedFields(CHANGELOG_REVISION_FIELDS, body.patch),
            await readJson<Record<string, unknown>>(changeLogJsonPath(bookDir)),
            body.patch,
            salt,
          );
          await writeJsonAtomic(changeLogJsonPath(bookDir), body.patch);
          revision = sliceRevision('changeLog', body.patch as Record<string, unknown>, salt);
        });
        break;
      }
      case 'state': {
        // Whitelist: only allow updating known editorial fields, not bookId /
        // manuscriptId / paths.
        const patch = body.patch as Partial<BookStateJson>;
        /* #2246 Task 9 — the state slice can now set/clear language. A literal
           `null` is "stated absence" (distinct from both a value and an absent
           key) and must survive to disk, so only a non-empty unsupported value
           is rejected. Mirrors import.ts's unsupported_language contract. */
        if (patch.language !== undefined && patch.language !== null && typeof patch.language !== 'string') {
          return {
            status: 400,
            body: {
              error: 'unsupported_language',
              message: `Unsupported language ${JSON.stringify(patch.language)}. Supported languages: ${supportedLanguages()
                .map((l) => l.code)
                .join(', ')}.`,
              supportedLanguages: supportedLanguages(),
            },
          };
        }
        if (typeof patch.language === 'string' && patch.language.trim() !== '') {
          const normalised = normaliseBookLanguage(patch.language);
          if (!isSupportedLanguage(normalised)) {
            return {
              status: 400,
              body: {
                error: 'unsupported_language',
                message: `Unsupported language "${normalised}". Supported languages: ${supportedLanguages()
                  .map((l) => l.code)
                  .join(', ')}.`,
                supportedLanguages: supportedLanguages(),
              },
            };
          }
        }
        const pickString = (incoming: unknown, fallback: string): string =>
          typeof incoming === 'string' && incoming.trim() ? incoming : fallback;
        const pickNullable = (
          incoming: unknown,
          fallback: string | null | undefined,
        ): string | null => {
          if (incoming === undefined) return fallback ?? null;
          if (incoming === null) return null;
          if (typeof incoming !== 'string') return fallback ?? null;
          const trimmed = incoming.trim();
          return trimmed ? trimmed : null;
        };
        /* #2246 Task 9 — language: a literal `null` is "stated absence" and must
           survive to disk as null; an omitted key preserves the stored value
           (a string stays that string, a null stays null); an empty/whitespace
           string is not a decision, so it also preserves. A real value was
           already validated above and is normalised to its BCP-47 primary
           subtag so it aligns with the registry keys isSupportedLanguage uses. */
        const pickLanguage = (
          incoming: unknown,
          fallback: string | null | undefined,
        ): string | null | undefined => {
          if (incoming === undefined) return fallback;
          if (incoming === null) return null;
          if (typeof incoming !== 'string') return fallback;
          const trimmed = incoming.trim();
          if (!trimmed) return fallback;
          return normaliseBookLanguage(incoming);
        };
        /* Notes preserve interior whitespace verbatim (markdown line breaks
           matter), unlike pickNullable which trims. Empty / whitespace-only
           strings still collapse to null so the editor "clear" flow has a
           clean cleared-value signal. Plan 67. */
        const pickNotes = (
          incoming: unknown,
          fallback: string | null | undefined,
        ): string | null => {
          if (incoming === undefined) return fallback ?? null;
          if (incoming === null) return null;
          if (typeof incoming !== 'string') return fallback ?? null;
          return incoming.trim() === '' ? null : incoming;
        };
        const pickSeriesPosition = (incoming: unknown, fallback: number | null): number | null => {
          if (incoming === undefined) return fallback;
          if (incoming === null) return null;
          /* Empty string from a cleared number input — treat as null. */
          if (typeof incoming === 'string' && incoming.trim() === '') return null;
          const n = typeof incoming === 'number' ? incoming : Number(incoming);
          if (!Number.isFinite(n)) return fallback;
          return Math.trunc(n);
        };
        const pickStandalone = (incoming: unknown, fallback: boolean): boolean => {
          if (typeof incoming === 'boolean') return incoming;
          return fallback;
        };
        const pickAudioFormat = (
          incoming: unknown,
          fallback: BookStateJson['audioFormat'],
        ): BookStateJson['audioFormat'] => {
          if (incoming === undefined) return fallback;
          if (incoming === 'mp3' || incoming === 'aac-m4a' || incoming === 'opus') return incoming;
          return fallback;
        };
        /* Plan 73 — tags accept the full array on patch; non-string
           entries are dropped, duplicates collapsed, surrounding
           whitespace trimmed. Empty string → dropped (the chip editor
           emits these only on a stray Enter, never on intentional
           input). Undefined → preserve prior value. */
        const pickTags = (incoming: unknown, fallback: string[] | undefined): string[] => {
          if (incoming === undefined) return fallback ?? [];
          if (!Array.isArray(incoming)) return fallback ?? [];
          const out: string[] = [];
          const seen = new Set<string>();
          for (const entry of incoming) {
            if (typeof entry !== 'string') continue;
            const trimmed = entry.trim();
            if (!trimmed) continue;
            if (seen.has(trimmed)) continue;
            seen.add(trimmed);
            out.push(trimmed);
          }
          return out;
        };

        /* #4320 (R6-5) -- a PUT that sends `chapters` writes the whole book, so
           the book's pending journals are finished under this book-op before the
           chapters are compared with disk. One that cannot be refuses the PUT
           with nothing written. */
        if (patch.chapters) {
          try {
            await reconcileBook(book, await listTakeJournals(book), { touches: 'book-wide' });
          } catch (err) {
            throw bookTakeFailure(err);
          }
        }

        /* When the book is flipped to standalone, the on-disk series folder
           must be the literal 'Standalones' (see workspace/paths.ts) and
           seriesPosition is meaningless. We do NOT overwrite state.series —
           the user-typed label is preserved in state.json so a future
           "un-standalone" doesn't lose the series name they had. */
        /* #3700 — the merge below is a whole-file read-modify-write of
           state.json, so the read (re-read here, fresh from disk, NOT the
           `located.state` snapshot taken before the lock) and every decision
           derived from it sit inside the per-book state-json lock together with
           the write. A sibling chapter render stamping state.json between this
           handler's scan and its write would otherwise be silently reverted.
           Leaf lock: nothing in the span takes another lock. */
        /* #3711 — `buildNext` is the pure merge; the caller feeds it a state.json
           read taken INSIDE the state-json lock (the non-moving write below, or
           `moveBookFolder`'s own locked re-read), so a sibling render's stamp
           between this handler's resolve and its write is not reverted. */
        const mergeState = (state: BookStateJson): BookStateJson => {
        const nextIsStandalone = pickStandalone(patch.isStandalone, state.isStandalone);
        return {
          ...state,
          castConfirmed: patch.castConfirmed ?? state.castConfirmed,
          /* srv-35 — no in-app caller sends `chapters` on this slice; the merge
             guards an API caller sending a (possibly stale) chapters list that
             doesn't track the server-only `uuid` or `titleSynthesized`, so a
             wholesale replace would strip them. reconcileChapterUuids
             carries each uuid across from the stored chapter matching on
             id + slug (and mints for a genuinely-new chapter);
             carryTitleSynthesized carries the app-made-title flag by id alone
             (kept only while the title is unchanged), ignoring whatever the
             client sent.
             #3683 — carryServerOwnedChapterFields then takes the render and
             failure stamps (duration, audio*, generation*) from the locked
             fresh read for a chapter matched on id + slug: a client value is
             ignored, and only an explicit `null` clears a generation* field
             (an absent key keeps disk), so a stale copy can't revert a
             finalize or a failure. The uuid is not touched here. */
          chapters: patch.chapters
            ? carryServerOwnedChapterFields(
                carryTitleSynthesized(
                  reconcileChapterUuids(patch.chapters, state.chapters),
                  state.chapters,
                ),
                state.chapters,
              )
            : state.chapters,
          title: pickString(patch.title, state.title),
          author: pickString(patch.author, state.author),
          series: pickString(patch.series, state.series),
          seriesPosition: nextIsStandalone
            ? null
            : pickSeriesPosition(patch.seriesPosition, state.seriesPosition),
          isStandalone: nextIsStandalone,
          narratorCredit: pickNullable(patch.narratorCredit, state.narratorCredit),
          genre: pickNullable(patch.genre, state.genre),
          publicationDate: pickNullable(patch.publicationDate, state.publicationDate),
          description: pickNullable(patch.description, state.description),
          notes: pickNotes(patch.notes, state.notes),
          audioFormat: pickAudioFormat(patch.audioFormat, state.audioFormat),
          language: pickLanguage(patch.language, state.language),
          tags: pickTags(patch.tags, state.tags),
          prosodyEnabled: typeof (patch as { prosodyEnabled?: unknown }).prosodyEnabled === 'boolean'
            ? (patch as { prosodyEnabled: boolean }).prosodyEnabled
            : state.prosodyEnabled,
          prosodyAnnotated: typeof (patch as { prosodyAnnotated?: unknown }).prosodyAnnotated === 'boolean'
            ? (patch as { prosodyAnnotated: boolean }).prosodyAnnotated
            : state.prosodyAnnotated,
          updatedAt: new Date().toISOString(),
        };
        };
        /* #4013 — set by the locked build when the book wears a designed cover
           and a field drawn on it changes; rendered once the metadata is on disk. */
        let rerender: DesignedCoverInput | undefined;

        /* Plan 289 -- `check` is for the LOCKED callers only (the state-json-locked
           write and `moveBookFolder`'s locked re-read, before it renames): the
           resolve-time `projected` below must not run it. It compares the merge's
           own output (what would land, language normalised as written) with the
           fresh read, for the fields the patch carries. */
        const buildNext = (state: BookStateJson, check = false): BookStateJson => {
          if (check && patch.chapters) {
            /* #4341 (R4-4, R5-8, R6-5) - decided on the locked fresh read,
               before anything is written; nothing is written on refusal. */
            assertSlugBinding(patch.chapters, state.chapters, audioDir(bookDir));
          }
          const next = mergeState(state);
          if (check) {
            confirmedNow = !state.castConfirmed && !!next.castConfirmed;
            assertRevisionFresh(
              'state',
              baseRevision,
              carriedFields(STATE_REVISION_FIELDS, patch),
              state,
              { ...next, language: next.language ?? null },
              { manuscriptId: state.manuscriptId, editEpoch: state.editEpoch },
            );
            if (state.coverImage?.source === 'designed') {
              const drawn = designedFieldsFromState(next, book.bookId);
              if (JSON.stringify(drawn) !== JSON.stringify(designedFieldsFromState(state, book.bookId))) {
                rerender = drawn;
              }
            }
          }
          return next;
        };

        /* On-disk folder layout follows the displayed metadata: Author/Series/
           Title. When any of those changes (or isStandalone flips), the folder
           moves (via `moveBookFolder`) and the new state.json lands at its new
           path. The bookId itself is unchanged — it's persisted inside
           state.json and the resolver finds it wherever the folder sits. The
           target is derived from the resolved state: author/series/title only
           ever change through this very route, under book-op. */
        const projected = buildNext(book.state);
        const folderSeries = projected.isStandalone ? STANDALONES_SERIES : projected.series;
        const newDir = bookDirByDisplay(projected.author, folderSeries, projected.title);
        if (newDir !== bookDir) {
          /* #2165 / #3711 — an analysis is a registered `analysis` job
             (`runBookJob`, taken under the same book-op this rename holds), so
             `moveBookFolder` refuses it itself -- first, before the path-collision
             409 -- and there is no window between an analysis's last check and
             this rename.

             Deliberately inside this branch — a PUT that moves no folder
             (castConfirmed, prosody flags, notes, tags: the autosaves the
             persistence middleware fires constantly, including during an
             analysis) must keep succeeding (200). */
          const moved = await moveBookFolder(book, newDir, (fresh) => buildNext(fresh, true));
          revision = sliceRevision('state', { ...moved, language: moved.language ?? null } as unknown as Record<string, unknown>, {
            manuscriptId: moved.manuscriptId,
            editEpoch: moved.editEpoch,
          });
        } else {
          /* #3700 — the merge is a whole-file read-modify-write of state.json, so
             the read (fresh from disk, NOT the resolve-time snapshot) and every
             decision derived from it sit inside the per-book state-json lock
             together with the write. #3400 — and inside the book lock outside
             it, which a chapter restructure holds across its writes (order:
             book-op -> book -> state-json); nothing else is taken in the span. */
          const refusal = await withBookLock(book.bookId, () =>
            withStateJsonLock(stateJsonPath(bookDir), async () => {
              /* PR #3714 review pass 4 — a read failure is the curated, path-free
                 BookStateUnreadableError (the raw fs message names the path). */
              const fresh = await readBookStateOrThrow(bookDir);
              /* #3700 review pass 2 — absent means the book was deleted or moved
                 out of process after this request resolved `bookDir`. Falling back
                 to the resolve-time snapshot would write it back and resurrect the
                 book. Refuse and write nothing. */
              if (!fresh) return { status: 404, body: { error: 'Book not found.' } };
              const next = buildNext(fresh, true);
              const written = { ...next, language: next.language ?? null };
              await writeStateJsonAtomic(stateJsonPath(bookDir), written);
              revision = sliceRevision('state', written as unknown as Record<string, unknown>, {
                manuscriptId: written.manuscriptId,
                editEpoch: written.editEpoch,
              });
              return null;
            }),
          );
          if (refusal) return refusal;
        }
        /* #4013 — after the write (and any folder move), still under book-op.
           Best-effort: the edit has landed, so a failed render or commit, a
           lock timeout included, keeps the old cover and never fails the PUT. */
        if (rerender) {
          try {
            const bytes = await renderDesignedCover(rerender);
            await commitDesignedCoverLocked(newDir, bytes, (cover) => cover?.source === 'designed');
          } catch (e) {
            console.warn(`[cover] could not re-render the designed cover for ${book.bookId}:`, e);
          }
        }
        break;
      }
      default:
        return { status: 400, body: { error: `Unknown slice: ${body.slice}` } };
    }
    return null;
    });
    if (outcome === BOOK_GONE) return res.status(404).json({ error: 'Book not found.' });
    if (outcome) return res.status(outcome.status).json(outcome.body);

    let followers: Awaited<ReturnType<typeof followConfirm>> | undefined;
    if (confirmedNow) {
      followers = await followConfirm(req.params.bookId);
      /* The confirm is saved: a book that cannot be reached again only leaves the voices out. */
      const read = await withBookOp(req.params.bookId, ({ bookDir }) =>
        castVoicesAfterWrite(bookDir),
      ).catch((e) => {
        console.warn('[book-state] could not read the voices back after the confirm', e);
        return undefined;
      });
      if (read !== BOOK_GONE) castVoices = read;
    }

    res.status(200).json({ revision, castVoices, followers });
  } catch (e) {
    const refusal = bookOpRefusal(e, 'rename');
    if (refusal) return res.status(refusal.status).json(refusal.body);
    /* #4341 -- a slug-binding refusal (R4-4, R5-8, R6-5): fixed, path-free sentence; nothing written. */
    if (e instanceof SlugBoundError) {
      return res.status(409).json({ error: 'slug_bound', message: SLUG_BOUND_SENTENCE });
    }
    /* #4320 (R6-5) -- a pending take journal stuck on a move step: fixed,
       path-free sentence; nothing written. */
    if (e instanceof TakeRepairPendingError) {
      return res.status(409).json({ error: e.message, code: e.code });
    }
    /* #7044 -- its sentence is fixed and path-free. */
    if (e instanceof PendingRestructureJournalError) {
      return res.status(409).json({ error: e.message, code: 'restructure_pending' });
    }
    /* Plan 289 -- a conditional write carrying a stale field. Fixed, path-free
       sentence; nothing was written. `fields` are names from the slice's fixed
       field list (they come from `staleFields`), never values, paths or lock text. */
    if (e instanceof StaleRevisionError) {
      return res
        .status(409)
        .json({ error: STALE_REVISION_SENTENCE, code: 'stale_revision', fields: e.fields });
    }
    /* GATE 2 (owner-directed) — a deliberate consent refusal from the cast
       guards is a 409, not a 500: a client's retry/telemetry logic must be
       able to tell "we refused you" from "we broke". 409 matches the two
       other deliberate refusals this same handler already sends (the
       empty-sentence-list overwrite and the Author/Series/Title collision)
       and the consent refusals the dedicated voice routes send. */
    if (e instanceof CastVoiceConsentError) {
      console.warn('[book-state] PUT refused', e.message);
      return res.status(409).json({ error: e.message });
    }
    console.error('[book-state] PUT failed', e);
    /* #2260 FINAL ROUND (B2) — the `cast` slice above runs inside
       `withCastLock`, whose key is the absolute path of this book's cast.json.
       Curate that one class; every other body is unchanged. */
    res.status(500).json({
      error: requestFailureMessageFs(e, (e as Error).message || 'Failed to write book state.'),
    });
  }
});

/** The reparse/replace wipe of `audio/` (R4-5, R5-5): every entry goes except
 *  `.orphaned/`. One loop in one function, so the take guard sees the `rm`. */
async function wipeAudioKeepingOrphaned(bookDir: string): Promise<void> {
  const ad = audioDir(bookDir);
  const entries = await readdir(ad).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return [] as string[];
    throw e;
  });
  for (const entry of entries) {
    if (entry === '.orphaned') continue;
    await rm(join(ad, entry), { recursive: true, force: true });
  }
}

/* Shared post-parse core for reparse + replace-manuscript. Given a freshly
   parsed manuscript, regenerates the chapter list, snapshots the srv-13
   reuse/voice carryover, wipes the now-stale analysis cache / cast / audio,
   reconciles manuscript-edits (via the GET-side merge — the file is left in
   place here), deletes manuscript-hints.json (#3703: the restructure it
   recorded is discarded with the old chapter list), appends a change-log entry, refreshes the in-memory
   ManuscriptRecord, and returns the response payload both routes send.

   The caller is responsible for everything BEFORE this point: locating the
   book, getting the manuscript bytes onto disk (or confirming they're there),
   updating state.manuscriptFile if the file changed, and parsing. */
async function applyReparse(
  bookDir: string,
  state: BookStateJson,
  parsed: Awaited<ReturnType<typeof parseManuscript>>,
  opts: {
    changeLogType: string;
    changeLogTitle: string;
    manuscriptFile?: string;
    /** sha256 of the manuscript file bytes `parsed` came from; stamped onto the
        refreshed ManuscriptRecord (#3703). */
    sourceSha256: string;
    /** Called inside the locked step, immediately before state.json is
        written; puts the new manuscript file in place and returns an undo
        that restores the previous one if the state write then fails. */
    installManuscript?: () => Promise<() => Promise<void>>;
  },
) {
  /* #3700 review pass 2 -- the destructive arms below (cache wipe by manuscript
     id, cast / audio / revisions removal) must not run for a book that was
     moved or deleted after the caller resolved `bookDir`: they would wipe the
     MOVED book's analysis cache and recreate the old path. The state-json lock
     is acquired just to read presence AFTER any in-flight holder (a
     folder-renaming PUT, a DELETE) has finished; the state step at the end
     checks again under the book + state-json locks. The destructive arms cannot
     run inside those locks (they take `cast`, which is ordered before `book`),
     so this is a gate, not an exclusion. #3711 -- the callers hold `book-op`
     across this whole call, so an in-process rename or delete cannot interleave
     at all; the gate remains as defence against a move made outside the
     server. Absent => null (the callers answer `reparseRefusal`: 409
     `book_moved` if the book now lives elsewhere, else 404).
     The read is the recovering one (#3625): a stranded main with a `.bak.1`
     beside it is still the book. A read FAILURE is the curated, path-free
     BookStateUnreadableError (PR #3714 review pass 4). */
  const present = await withStateJsonLock(
    stateJsonPath(bookDir),
    async () => (await readBookStateOrThrow(bookDir)) !== null,
  );
  if (!present) return null;

  const existingEdits = await readJson<{ sentences?: unknown[] }>(
    manuscriptEditsJsonPath(bookDir),
  );
  const preservedEditCount = Array.isArray(existingEdits?.sentences)
    ? existingEdits!.sentences!.length
    : 0;

  const carryoverPath = castReuseCarryoverJsonPath(bookDir);
  const ad = audioDir(bookDir);
  const steps = [
    /* #2099 — the cast read, the derived reuseRows, the carryover write/rm
       and the cast.json delete all happen inside one withCastLock hold, as
       one arm of this Promise.all (not a sequential step before it): none of
       the other three arms touches cast.json or the carryover, so there is
       no interleaving hazard, and sequencing this arm first would mean a
       rejection here (e.g. EPERM/EBUSY on the delete) skips the other three
       — which have already started in the same tick. (#3400 pass 8: the
       state.json rewrite no longer precedes this block; it is the book-locked
       step after it, so a rejection here leaves state.json untouched.) This arm's rm(cast.json) is unguarded (no existsSync check):
       the read and the delete decision now live inside the lock together, so
       there is no longer an out-of-lock existsSync to desync from the
       in-lock reality — of the three sibling arms below, only the audio arm
       keeps an existsSync guard (it gates an already-idempotent rm and
       acquires no lock, so no decision of its crosses a lock boundary); the
       revisions arm resets revisions.json through the store under the
       per-book revisions leaf lock (plan 285), held beside this cast lock,
       never nested in it; clearAnalysisCache's rm is unguarded too, same as
       this arm's (and is repeated inside the book-locked state step below).

       Behaviour change vs. main: readJson's bare JSON.parse throws on a
       corrupt (not just missing) cast.json. On main that throw happened
       before this Promise.all was constructed, aborting the whole reparse
       before the sibling arms started. Now the read is one arm among four
       already in flight, so an unhandled throw here would leave the others
       to complete while this arm never deletes cast.json — a worse partial
       state than either succeeding or failing cleanly. The .catch below is
       narrowed to that one case: a JSON parse failure reads as a cast with no
       rows (the carryover is left exactly as it is, cast.json is deleted,
       reparse succeeds). A missing cast.json leaves both files alone (#6862).
       #4039 — the carryover must survive a second reparse or a
       replace-manuscript before re-analysis. For an ABSENT cast.json it is
       the newest record of the cast. For an UNPARSEABLE one it is older than
       the cast it stands in for, but readPriorCastForMerge (analysis.ts)
       refuses a cast.json that does not parse (or has no `characters` array)
       and sends the user here; once this re-parse deletes it, the carryover
       is what the next analysis reads, and deleting it would lose the
       designed voices.
       Any OTHER read failure (EBUSY/EPERM/EACCES/EMFILE, etc. on an
       otherwise-intact cast.json) is logged and re-thrown instead of being
       silently treated as "no cast": the sibling arms have already started
       and cannot be recalled, so the result is a 500 with cast.json left
       intact and the siblings gone — worse than main only by the
       already-unavoidable sibling loss, and far better than discarding an
       intact cast because of a transient read error. Residual: an
       EPERM/EBUSY from writeJsonAtomic(carryoverPath) inside this same
       block still reaches the "siblings already deleted" state: waiting for
       the arms (below) brings back nothing they removed. */
    withCastLock(bookDir, async () => {
      // #6862 -- absent only at two looks: a cast.json can be hidden for a moment.
      let existingCast = await onRecheck(() =>
        readJson<{
          characters?: Array<{ id?: string; name?: string } & Record<string, unknown>>;
        }>(castJsonPath(bookDir)),
      ).catch((err) => {
        if (err instanceof SyntaxError || (err as { name?: string })?.name === 'SyntaxError') {
          return { characters: undefined };
        }
        console.error('[book-state] reparse: cast.json unreadable, refusing to discard it', err);
        throw err;
      });
      /* #6862 -- `null` says absent, or the bytes `null`; a plain read, still in the lock, decides.
         Absent: nothing to carry, and nothing deleted, since a file that comes back now would go
         with its voices saved nowhere. Anything it reads is carried, then deleted, as below. */
      if (existingCast === null) {
        const cast = await readJsonWithStatus<NonNullable<typeof existingCast>>(castJsonPath(bookDir));
        if (cast.status === ABSENT) return;
        if (cast.status === UNREADABLE) throw new Error("Couldn't read this book's cast.");
        existingCast = cast.value ?? { characters: undefined };
      }
      // A parseable file whose `characters` is not an array (#4031: the corrupt-cast
      // refusal sends users here) is shape-corrupt: no rows to carry, like no cast.
      if (!Array.isArray(existingCast.characters)) {
        // Unparseable or shape-corrupt cast.json: keep the carryover untouched (#4039).
        await rm(castJsonPath(bookDir), { force: true });
        return;
      }
      const reuseRows = existingCast.characters
        // A hand-edited row can be null or a scalar, or have an empty id: skip it, never throw on it.
        .filter((c) => typeof c?.id === 'string' && c.id !== '')
        .map((c) => {
          const row: Record<string, unknown> = { id: c.id, name: c.name };
          if (c.aliases !== undefined) row.aliases = c.aliases;
          for (const key of PRESERVED_VOICE_FIELDS) {
            if (c[key] !== undefined) row[key] = c[key];
          }
          return row;
        });
      /* An empty cast leaves the carryover as it is, like no cast (#6940). #6868 -- a damaged one
         still holds voices: it is kept under another name when this cast replaces it. */
      if (reuseRows.length) {
        await setAsideDamagedSavedVoices(bookDir, { orUnreadable: true });
        await writeJsonAtomic(carryoverPath, { characters: reuseRows });
      }
      await rm(castJsonPath(bookDir), { force: true });
    }),
    clearAnalysisCache(state.manuscriptId),
    /* Plan 285 — RESET (new fileId, rev 0) through the store under its own
       leaf lock, never delete: a deleted file would read back fileId:null,
       which the PR 2 client cache treats as "older than any id". A corrupt
       file is replaced (as the rm did); a newer-schema one was already
       refused by the route's preflight. This arm sits BESIDE the
       withCastLock arm, never inside it. */
    /* Plan 286 (invariant 8) — this arm's fs error embeds the absolute
       workspace path, and both handlers answer (e as Error).message. Log it raw;
       surface a fixed sentence. A lock timeout and a newer-schema refusal pass
       through unchanged: the handlers' requestFailureMessageFs curates the first,
       and the second's text is fixed and path-free. */
    resetRevisions(bookDir).catch((e: unknown) => {
      console.error('[book-state] revisions reset failed', e);
      if (isLockAcquisitionTimeout(e) || e instanceof UnsupportedSchemaError) throw e;
      throw new Error("Couldn't reset this book's A/B review history.");
    }),
    /* R4-5 / R5-5: wipe every entry of audio/ EXCEPT the quarantine folder
       .orphaned/ (audio a boot check set aside; a reparse must not destroy it). */
    existsSync(ad) ? wipeAudioKeepingOrphaned(bookDir) : Promise.resolve(),
  ];
  /* #7021 -- a failure is passed on only once ALL four have ended: the caller
     releases `book-op` when this throws, and an arm still writing would then
     write into the old path of a book renamed or deleted in the meantime. The
     error thrown is the first one in time. */
  await Promise.all(steps).catch(async (err: unknown) => {
    await Promise.allSettled(steps);
    throw err;
  });

  if (preservedEditCount > 0) {
    /* #3784 — the change-log append is a `book`-locked read -> write, shared
       with the slice PUT and the analysis carried-forward append. */
    await withBookLock(state.bookId, async () => {
      const logPath = changeLogJsonPath(bookDir);
      const existingLog = await readJson<{ events?: Array<{ id?: number }> }>(logPath);
      const prior = Array.isArray(existingLog?.events) ? existingLog!.events! : [];
      const nextId = prior.reduce((m, e) => Math.max(m, e?.id ?? 0), 0) + 1;
      const noun = preservedEditCount === 1 ? 'edit' : 'edits';
      const newEntry = {
        id: nextId,
        at: new Date().toISOString(),
        ts: 'Just now',
        date: 'today',
        type: opts.changeLogType,
        title: opts.changeLogTitle,
        note: `Preserved ${preservedEditCount} manuscript ${noun}; ids will be reconciled against the next analysis run.`,
        actor: 'system',
      };
      await writeJsonAtomic(logPath, { events: [newEntry, ...prior] });
    });
  }

  /* #7007 -- asked once the arm above has written the waiting file, or left an older one. */
  const voicesWaiting = await voicesAreWaiting(bookDir);

  /* #3400 pass 8 — the `state.json` write is its OWN book-locked step, taken
     AFTER the cast / audio / revisions work above (never while holding `cast`:
     the global order is `cast` -> `book`, see workspace/book-lock.ts). The
     chapter restructure holds the book lock across its writes; this write used
     to derive `{ ...state, chapters }` from a read taken before the parse and
     land unlocked, in the middle of one. Everything the write decides —
     which chapters carry `excluded`, every other state field — comes from the
     read taken UNDER the lock, so a concurrent exclude / held / title / cover
     write is not reverted.

     The in-memory ManuscriptRecord swap and a SECOND analysis-cache wipe ride in
     the same hold (the arm above stays, so a sibling's rejection still leaves
     the cache wiped): a restructure also mutates the record's hints and rebuilds
     the cache from manuscript-edits.json, so one landing between the first wipe
     and this step would leave the cache keyed by its chapter ids. Reparse is
     last, so this wipe is the final word (the serial outcome).
     The lock is held for this read -> write only. */
  const outcome = await withLocatedBook(state.bookId, async (fresh) => {
    /* #3700 -- the chapter list is rebuilt from a read taken inside the
       state-json leaf lock (nested in the book lock held here): `fresh.state`
       was located before it, and a sibling render's stamp can land in between.
       `installManuscript` is the `beforeWrite`: it runs inside that lock, only
       once state.json is known present and the mutation produced a change. */
    /* #3400 pass 9/10 -- DEFENSIVE BACKSTOP, unreachable through the API: the
       reparse / replace-manuscript handlers hold `book-op` across the whole
       commit (#3711), and every in-process folder move holds it too, so a
       folder-renaming PUT /state queued behind this run waits, then moves the
       finished book. The destructive arms above and the upload paths all use
       the `bookDir` this request started with, so if the book were moved by
       some other means (an out-of-band move on disk), recording the new
       chapters here would split the record from the file. Refusing (null; the
       caller answers 409 `book_moved`, see `reparseRefusal`) installs nothing
       and leaves state.json untouched, BUT the
       cast / audio / analysis cache / revisions of the book are already gone
       by this point. */
    if (fresh.bookDir !== bookDir) return null;
    let undoInstall: (() => Promise<void>) | undefined;
    let newChapters: BookStateJson['chapters'] = [];
    let nextState: BookStateJson | null;
    try {
      nextState = await updateStateJsonLocked(
        stateJsonPath(fresh.bookDir),
        (onDisk) => {
          const prevExcludedIds = new Set<number>(
            onDisk.chapters.filter((c) => c.excluded).map((c) => c.id),
          );
          const prevExcludedSlugs = new Set<string>(
            onDisk.chapters.filter((c) => c.excluded).map((c) => c.slug),
          );
          newChapters = parsed.chapters.map((c) => {
            const newSlug = `${String(c.id).padStart(2, '0')}-${slug(c.title)}`;
            const carryover = prevExcludedIds.has(c.id) || prevExcludedSlugs.has(newSlug);
            return {
              id: c.id,
              title: c.title,
              slug: newSlug,
              duration: '00:00',
              excluded: carryover ? true : undefined,
              titleSynthesized: c.titleSynthesized || undefined,
            };
          });
          return {
            ...onDisk,
            ...(opts.manuscriptFile ? { manuscriptFile: opts.manuscriptFile } : {}),
            chapters: newChapters,
            chapterTitleParserVersion: CHAPTER_TITLE_PARSER_VERSION,
            /* #4217: explicit user action: the current extractor version + stamp (owner decision). */
            manuscriptExtractorVersion: MANUSCRIPT_EXTRACTOR_VERSION,
            castConfirmed: false,
            /* Only ever added here: a note already there stays until an analysis has
               placed the voices, also while the file is out of sight. */
            ...(voicesWaiting ? { voicesWaiting: true as const } : {}),
            /* Plan 289 — a wipe: every revision token of the book moves, so a kept
               or retrying save built before it is refused. */
            editEpoch: mintEditEpoch(),
            /* Plan 290 -- the preserved sentences are keyed to the old chapter
               list; mark them stale until the next main analysis persist. */
            ...(preservedEditCount > 0 ? { sentencesPredateChapters: true as const } : {}),
            updatedAt: new Date().toISOString(),
          };
        },
        async () => {
          undoInstall = await opts.installManuscript?.();
        },
      );
    } catch (writeErr) {
      await undoInstall?.().catch(() => {});
      throw writeErr;
    }
    /* Absent under the lock: the book was deleted after it was located. Nothing
       was installed or written; the caller answers 404. */
    if (!nextState) return null;
    /* #3703 -- drop the persisted restructure (manuscript-hints.json) now that the
       new chapter list has landed, still under the `book` lock. AFTER the state
       write: deleting first would leave a failed state write holding the old
       (restructured) chapter list with no file to hydrate it from. The delete
       protects nothing the write does not already cover -- reparsed chapters
       carry no uuid, so a leftover file can never validate against them, and the
       title refresh treats a file sharing no uuid with the book as absent
       (`hintsShareNoUuidWith`, #3828) -- so it is housekeeping: best-effort,
       logged and swallowed, never failing a reparse whose cast / audio / cache
       wipe already happened. Not in the destructive
       arms above: they run before the moved-book check. */
    await removeManuscriptHints(fresh.bookDir).catch((err) => {
      console.warn(`[book-state] ${nextState!.manuscriptId}: could not remove manuscript-hints.json`, err);
    });

    const newExcludedById = new Map<number, boolean>();
    for (const c of newChapters) {
      if (c.excluded) newExcludedById.set(c.id, true);
    }
    const sourceText = parsed.sourceText;
    const record: ManuscriptRecord = {
      manuscriptId: nextState.manuscriptId,
      format: parsed.format,
      title: nextState.title,
      wordCount: sourceText.trim().split(/\s+/).filter(Boolean).length,
      byteSize: Buffer.byteLength(sourceText, 'utf8'),
      uploadedAt: nextState.createdAt,
      sourceText,
      chapterHints: withParseOrigin(parsed.chapters).map((c) => ({
        ...c,
        excluded: newExcludedById.get(c.id) || undefined,
      })),
      sourceSha256: opts.sourceSha256,
      bookId: nextState.bookId,
      bookDir: fresh.bookDir,
    };
    putManuscript(record);
    await clearAnalysisCache(nextState.manuscriptId);

    const wordCountByChapterId = new Map<number, number>();
    for (const c of parsed.chapters) {
      const body = (c.body ?? '').trim();
      wordCountByChapterId.set(c.id, body ? body.split(/\s+/).filter(Boolean).length : 0);
    }

    return {
      state: nextState,
      chapterCount: newChapters.length,
      chapterTitles: newChapters.map((c) => c.title),
      chapters: newChapters.map((c) => ({
        id: c.id,
        title: c.title,
        slug: c.slug,
        wordCount: wordCountByChapterId.get(c.id) ?? 0,
        excluded: !!c.excluded,
      })),
    };
  });
  return outcome ? outcome.value : null;
}

/* #3711 — `applyReparse` answers null when the book is no longer at the folder
   this request resolved (its gate or its locked-step backstop). That is "not
   found" only when the book is nowhere: one moved on disk out of process still
   exists, so it answers a curated 409 the client can act on. `peekBook` feeds
   only this status decision, never a write. */
async function reparseRefusal(
  bookId: string,
  bookDir: string,
): Promise<{ status: number; body: { error: string; code?: string } }> {
  const now = await peekBook(bookId);
  if (now && now.bookDir !== bookDir) {
    return {
      status: 409,
      body: {
        error: 'This book was moved while it was being re-parsed. Reload and try again.',
        code: 'book_moved',
      },
    };
  }
  return { status: 404, body: { error: 'Book not found.' } };
}

/* #3711 — the reparse's slow, write-free span (the manuscript read + parse). It
   runs BEFORE `book-op`, off a `peekBook` that takes no lock and feeds no write;
   the commit re-resolves under the lock and re-validates the fingerprint taken
   here (file + size + mtime), so a manuscript that changed while it was being
   parsed is refused (409 `manuscript_changed`) rather than committed from a stale
   parse. One re-peek-and-retry on ENOENT covers a folder that moved between the
   peek and the read. */
type ParsedManuscript = Awaited<ReturnType<typeof parseManuscript>>;

async function prepareReparse(
  bookId: string,
): Promise<
  | 'gone'
  | { fingerprint: ManuscriptFingerprint | null; parsed: ParsedManuscript | null; sourceSha256: string | null }
> {
  for (let attempt = 0; ; attempt++) {
    const peeked = await peekBook(bookId);
    if (!peeked) return 'gone';
    const { bookDir, state } = peeked;
    const fingerprint = await manuscriptFingerprint(bookDir, state.manuscriptFile);
    const manuscriptPath = join(bookDir, safeSegment(state.manuscriptFile));

    /* Read the original file as a Buffer so the parser dispatcher can route
       binary formats (PDF, EPUB) the same way the upload route does. The
       text parsers will utf8-decode internally when format calls for it.
       Also pass sourcePath so the EPUB parser can read directly from the
       workspace location — bypasses the %TEMP%-roundtrip that races
       against AV/OneDrive on Windows ("Invalid/missing file" errors).

       Legacy fallback: pre-fix versions of the import route wrote the
       extracted *sourceText* to manuscript.epub instead of the original
       binary. Detect that here by sniffing the magic bytes and route to
       parseText when the file is actually plain UTF-8 text — avoids
       crashing those books and still gives the user a fresh chapter
       split from the persisted text. */
    const buffer = existsSync(manuscriptPath)
      ? await readFile(manuscriptPath).catch((err: NodeJS.ErrnoException) => {
          if (err.code === 'ENOENT') return null; // vanished between the check and the read
          throw err;
        })
      : null;
    if (!buffer) {
      if (attempt === 0) continue;
      return { fingerprint: null, parsed: null, sourceSha256: null };
    }
    const looksLikeEpub =
      buffer.length >= 4 &&
      buffer[0] === 0x50 &&
      buffer[1] === 0x4b &&
      buffer[2] === 0x03 &&
      buffer[3] === 0x04;
    const looksLikePdf = buffer.length >= 5 && buffer.slice(0, 5).toString('ascii') === '%PDF-';
    const claimsBinary =
      state.manuscriptFile.endsWith('.epub') || state.manuscriptFile.endsWith('.pdf');
    const isLegacyTextMasqueradingAsBinary = claimsBinary && !looksLikeEpub && !looksLikePdf;
    let parsed: ParsedManuscript;
    if (isLegacyTextMasqueradingAsBinary) {
      console.warn(
        `[book-state] reparse: ${state.manuscriptFile} is plain text on disk (pre-fix import). Routing through parseText.`,
      );
      parsed = await parseManuscript({
        text: buffer.toString('utf8'),
        fileName: state.manuscriptFile.replace(/\.(epub|pdf)$/, '.txt'),
        extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION,
      });
    } else {
      parsed = await parseManuscript({
        buffer,
        fileName: state.manuscriptFile,
        sourcePath: manuscriptPath,
        /* #4217: explicit user action: the current extractor version + stamp (owner decision). */
        extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION,
      });
    }
    return { fingerprint, parsed, sourceSha256: sha256Hex(buffer) };
  }
}

/** #7017 — true when a row whose id came from its folder shares `book`'s id. Its own
    folder does not count: a state another program holds for a moment reads as one. */
async function sharesIdWithFolderRow(book: { bookId: string; bookDir: string }): Promise<boolean> {
  const own = canonicalDirKey(book.bookDir);
  return (await findDirsByFolderId(book.bookId)).some((d) => canonicalDirKey(d.dir) !== own);
}

/** #7017 — a re-parse or a replace throws the cast and the audio away, and always reaches
    the book whose state names the id. An older page can send the id of the damaged row
    beside it; the page of today says `?idFromFolder=0`, "the healthy one". */
async function refuseIfAmbiguous(req: Request, book: { bookId: string; bookDir: string }) {
  if (req.query.idFromFolder === '0' || !(await sharesIdWithFolderRow(book))) return null;
  return {
    status: 409,
    body: {
      error:
        'Two books in your library have the same id, so Castwright cannot tell which one you mean. Nothing was changed. Reload the page and try again.',
      code: 'book_ambiguous',
    },
  };
}

/* POST /api/books/:bookId/reparse — re-runs the parser against the on-disk
   manuscript so chapter detection picks up parser-rule updates without
   forcing the user to delete and re-upload. Destructive in the sense that
   it discards any analysis cache, cast, and audio output (chapter slugs
   change when titles change, so old audio files no longer line up). The
   manuscript file itself is untouched.

   Manuscript edits ARE preserved: the sentence ids in manuscript-edits.json
   are reconciled against whatever sentences the next analysis run produces
   (see the GET handler's merge). Edits whose ids survive the fresh analysis
   carry their characterId forward; edits whose ids are dropped fall away
   silently. The reparse logs how many edits were carried forward.

   Frontend confirms with the user before calling. Returns the fresh state
   so the library / open-book flow can re-hydrate without a second round-trip.
   Refused with 409 `book_busy` while any long job is registered for the book
   (#3717) — see the first check inside the `withBookOp` callback. */
bookStateRouter.post('/:bookId/reparse', async (req: Request, res: Response) => {
  try {
    /* #3711 — two-span: parse off a `peekBook` with no lock held, then commit
       under the book's `book-op` lock (see `prepareReparse`). */
    const prep = await prepareReparse(req.params.bookId);
    if (prep === 'gone') return res.status(404).json({ error: 'Book not found.' });
    const outcome = await withBookOp(req.params.bookId, async (book) => {
      const { bookDir, state } = book;
      const ambiguous = await refuseIfAmbiguous(req, book);
      if (ambiguous) return ambiguous;

      /* #3717 — refuse while ANY long job is registered for the book, FIRST:
         a reparse deletes `cast.json` and the `audio/` directory and resets
         revisions while that job may still be writing them (a render exporting
         chapter audio, an analysis writing the cache). `runBookJob` registers
         its token inside `withBookOp`, so this check cannot race a
         registration. */
      const kinds = bookJobKinds(book.bookId);
      if (kinds.length > 0) {
        return { status: 409, body: { error: busySentence(kinds, 'reparse'), code: 'book_busy' } };
      }

      /* Plan 285 — refuse a newer-schema revisions.json BEFORE anything is
         deleted or rewritten (applyReparse's state write + Promise.all). */
      await assertRevisionsResettable(bookDir);

      /* The parse above is only good for the manuscript it was taken from. */
      if (!sameFingerprint(prep.fingerprint, await manuscriptFingerprint(bookDir, state.manuscriptFile))) {
        return {
          status: 409,
          body: {
            error: 'The manuscript changed while it was being prepared — retry.',
            code: 'manuscript_changed',
          },
        };
      }
      if (!prep.parsed || prep.sourceSha256 === null) {
        return { status: 409, body: { error: `Manuscript file missing on disk: ${state.manuscriptFile}` } };
      }

      const payload = await applyReparse(bookDir, state, prep.parsed, {
        changeLogType: 'reparse',
        changeLogTitle: 'Re-parsed manuscript',
        sourceSha256: prep.sourceSha256,
      });
      if (!payload) return reparseRefusal(book.bookId, bookDir);
      return { status: 200, body: payload };
    });
    if (outcome === BOOK_GONE) return res.status(404).json({ error: 'Book not found.' });
    res.status(outcome.status).json(outcome.body);
  } catch (e) {
    console.error('[book-state] reparse failed', e);
    /* #2260 FINAL ROUND (B2) — the reparse takes `withCastLock` for the
       cast.json read+delete arm. Same curation. */
    res.status(500).json({
      error: requestFailureMessageFs(e, (e as Error).message || 'Failed to re-parse manuscript.'),
    });
  }
});

/* POST /api/books/:bookId/replace-manuscript — upload a revised manuscript
   onto an EXISTING book. Writes the new file into the book dir (swapping the
   extension and deleting the old file if the format changed), then runs the
   same applyReparse() core as reparse: chapters are re-detected, the srv-13
   reuse/voice carryover is snapshotted so designed voices resurrect for
   characters that still match on the next analysis, and analysis cache / cast
   / audio are cleared. Book identity (bookId, dir, title/author/series, cover)
   is untouched — this is NOT a re-import. Refused with 409 `book_busy` while
   any long job is registered for the book (#3717) — see the first check inside
   the `withBookOp` callback. */
bookStateRouter.post(
  '/:bookId/replace-manuscript',
  manuscriptUpload.single('file'),
  async (req: Request, res: Response) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'No manuscript file uploaded.' });

      /* #3711 — the upload is parsed from memory (no disk read, no peek) before
         the lock; everything that touches the book folder runs under `book-op`,
         resolved UNDER it, so a rename queued behind this upload lands the new
         manuscript in the moved folder. */
      const parsed = await parseManuscript({
        buffer: req.file.buffer,
        fileName: req.file.originalname,
        mimeType: req.file.mimetype,
        /* #4217: explicit user action: the current extractor version + stamp (owner decision). */
        extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION,
      });
      const newFile = storedManuscriptName(parsed.format, req.file.originalname);
      safeSegment(newFile);
      const upload = req.file.buffer;

      const outcome = await withBookOp(req.params.bookId, async (book) => {
        const { bookDir } = book;
        const ambiguous = await refuseIfAmbiguous(req, book);
        if (ambiguous) return ambiguous;

        /* #3717 — refuse while ANY long job is registered for the book, FIRST:
           a replace-manuscript deletes `cast.json` and the `audio/` directory
           and resets revisions while that job may still be writing them (a
           render exporting chapter audio, an analysis writing the cache).
           `runBookJob` registers its token inside `withBookOp`, so this check
           cannot race a registration. */
        const kinds = bookJobKinds(book.bookId);
        if (kinds.length > 0) {
          return { status: 409, body: { error: busySentence(kinds, 'replace'), code: 'book_busy' } };
        }

        /* Plan 285 — refuse a newer-schema revisions.json BEFORE this route
           writes the new manuscript, unlinks the old one, or sets manuscriptFile. */
        await assertRevisionsResettable(bookDir);

        const oldFile = book.state.manuscriptFile;
        const { state } = book;
        const livePath = join(bookDir, newFile);

        /* #3400 pass 9 -- the upload goes to a temp name nothing reads (scan.ts
           only treats `manuscript.<ext>` as a manuscript), and is renamed over
           `newFile` INSIDE applyReparse's locked step, immediately before the
           state.json write that records it. Until then the book dir is untouched,
           so every failure earlier than that leaves the original file and the old
           chapter list in agreement. The rename-then-write order is the one whose
           crash states are consistent: a process death before the rename leaves
           old file + old state; a death between the rename and the write leaves
           new file + old state for a same-extension replace (the one window that
           remains; a thrown write error is rolled back below via the backup),
           whereas writing state first would also leave a format change naming a
           file that does not exist. Names are random so concurrent replaces do
           not share a temp or backup. */
        const suffix = randomUUID().slice(0, 8);
        const tmpPath = join(bookDir, `.manuscript-replacing-${suffix}`);
        const backupPath = join(bookDir, `.manuscript-previous-${suffix}`);

        let payload: Awaited<ReturnType<typeof applyReparse>>;
        try {
          payload = await applyReparse(bookDir, state, parsed, {
            changeLogType: 'replace-manuscript',
            changeLogTitle: 'Replaced manuscript',
            manuscriptFile: newFile,
            sourceSha256: sha256Hex(upload),
            installManuscript: async () => {
              /* The upload is written here -- inside the state-json lock, once
                 state.json is confirmed present -- so a book moved or deleted
                 out of process while the request queued gets NOTHING written (no
                 orphan temp file travelling with the moved folder). */
              await writeFile(tmpPath, upload);
              const hadLive = existsSync(livePath);
              if (hadLive) await renameWithRetry(livePath, backupPath);
              try {
                await renameWithRetry(tmpPath, livePath);
              } catch (e) {
                if (hadLive) await renameWithRetry(backupPath, livePath).catch(() => {});
                throw e;
              }
              return async () => {
                if (hadLive) await renameWithRetry(backupPath, livePath);
                else await unlink(livePath);
              };
            },
          });
        } finally {
          await unlink(tmpPath).catch(() => {});
          await unlink(backupPath).catch(() => {});
        }
        if (!payload) {
          /* The book vanished or moved out of process mid-request: neither the
             upload nor state.json was written, and state.json still names the
             OLD file. */
          return reparseRefusal(book.bookId, bookDir);
        }
        /* Only now that state.json names the new file is the old one dead. */
        if (oldFile && oldFile !== newFile && existsSync(join(bookDir, safeSegment(oldFile)))) {
          await unlink(join(bookDir, oldFile)).catch(() => {});
        }
        return { status: 200, body: payload };
      });
      if (outcome === BOOK_GONE) return res.status(404).json({ error: 'Book not found.' });
      res.status(outcome.status).json(outcome.body);
    } catch (e) {
      /* #5617 — same 415 mapping as /api/import and /api/manuscripts: a file we
         recognise but can't use (unsupported type, DRM, damaged MOBI, unusable
         EPUB) is the user's file, not a server fault. */
      if (e instanceof UnsupportedFormatError || e instanceof UnusableMediaError) {
        return res.status(415).json({ error: e.message });
      }
      console.error('[book-state] replace-manuscript failed', e);
      /* #2260 FINAL ROUND (B2) — replace-manuscript reaches the same
         `withCastLock` cast.json read+delete arm through the shared
         applyReparse() core as reparse above. Same curation. */
      res.status(500).json({
        error: requestFailureMessageFs(
          e,
          (e as Error).message || 'Failed to replace manuscript.',
        ),
      });
    }
  },
);

/* POST /api/books/:bookId/chapters/:chapterId/exclude — toggle the
   excluded flag on a single chapter. Used by the Generate-view toggle
   so the user can opt out of (or back into) narrating front/back-matter
   without re-running anything.

   Side effects:
   - Updates state.json atomically.
   - Propagates the flag into the in-memory ManuscriptRecord so the
     next analysis / generation request honours it without a hydrate
     round-trip.
   - When excluded becomes true: `dropAllTakes` drops both takes, every
     live sidecar, the take fields and the pending A/B entry (#4324), so the
     library card's completed-chapters count reconciles immediately and a
     future un-exclude can re-synthesize cleanly. A previous take that is the
     only copy is quarantined under `audio/.orphaned/`.

   Take failures: 409 take_repair_pending for a refused move step, otherwise
   500 with a fixed or fs-curated sentence.

   Refusals (409 book_busy): an exclude while ANY long job is registered (#3774);
   an include while an ANALYSIS job is registered (#3436). Any other job kind
   still lets an include through.

   Idempotent — calling with the same value twice is a no-op (still
   returns 200 with the current chapter entry). */
bookStateRouter.post(
  '/:bookId/chapters/:chapterId/exclude',
  async (req: Request, res: Response) => {
    try {
      const chapterId = Number(req.params.chapterId);
      if (!Number.isInteger(chapterId)) {
        return res.status(400).json({ error: 'chapterId must be an integer.' });
      }
      const rawExcluded = (req.body as { excluded?: unknown })?.excluded;
      if (typeof rawExcluded !== 'boolean') {
        return res.status(400).json({ error: '`excluded` is required and must be a boolean.' });
      }
      const excluded: boolean = rawExcluded;

      /* #3711 — the whole toggle runs under the book's `book-op` lock, resolved
         UNDER it, so a rename queued behind it lands the audio cleanup and the
         state write in the moved folder. */
      const outcome = await withBookOp(req.params.bookId, async (book) => {
        const { bookDir, state } = book;

        /* #3774 — refuse an EXCLUDE while ANY long job is registered for the book,
           FIRST: excluding deletes the chapter's audio + segments, and a render that
           is still exporting would write the take back (resurrecting excluded
           audio). Including deletes nothing, so a render does not refuse it; but an
           ANALYSIS does (#3436, below). `runBookJob` registers its token inside
           `withBookOp`, so these checks cannot race a registration. */
        const kinds = bookJobKinds(book.bookId);
        if (excluded && kinds.length > 0) {
          return { status: 409, body: { error: busySentence(kinds, 'exclude'), code: 'book_busy' } };
        }
        /* #3436 — refuse an INCLUDE while an analysis job (main or subset, live or
           draining) is registered: it rewrites state.json and the live
           ManuscriptRecord.chapterHints the run reads. Only an analysis refuses it. */
        if (!excluded && kinds.includes('analysis')) {
          return { status: 409, body: { error: busySentence(kinds, 'include'), code: 'book_busy' } };
        }

        const idx = state.chapters.findIndex((c) => c.id === chapterId);
        if (idx === -1) return { status: 404, body: { error: 'Chapter not found.' } };

        let current = state.chapters[idx];
        let updated: typeof current = { ...current, excluded: excluded ? true : undefined };

        /* Propagate to the live ManuscriptRecord if it's loaded. The
         analysis route reads chapterHints directly from this; without
         the propagation we'd have to wait for a server restart or a
         book-state GET to pick up the change. */
        const propagate = (): void => {
          if (!state.manuscriptId) return;
          const rec = getManuscript(state.manuscriptId);
          /* A cold record is evicted, not skipped: the eviction moves the
             version, so a hydrate that read state.json before this write
             re-reads instead of caching the old `excluded` (#5439). */
          if (!rec) {
            removeManuscript(state.manuscriptId);
            return;
          }
          /* Replace, never mutate in place: only `putManuscript` and
             `removeManuscript` move the version a cold hydrate checks before
             it caches (#3703). */
          putManuscript({
            ...rec,
            chapterHints: rec.chapterHints.map((h) =>
              h.id === chapterId ? { ...h, excluded: excluded ? true : undefined } : h,
            ),
          });
        };
        const freshChapter = async () =>
          (await readBookStateOrThrow(bookDir))?.chapters.find((c) => c.id === chapterId);

        if (excluded) {
          /* #4324 (OD6, F16) - both takes, every live sidecar, the take fields
             and the pending entry go; a previous take that is the only copy is
             quarantined. `dropAllTakes` makes the `state.json` write itself. */
          try {
            if ((await dropAllTakes(book, current.slug, chapterId)) === 'gone') {
              return { status: 404, body: { error: 'Chapter not found.' } };
            }
          } catch (err) {
            console.warn(`[book-state] ${current.slug}: the chapter's takes could not be dropped:`, err);
            /* A step after the state write can fail: the record still follows disk. */
            const onDisk = await freshChapter().catch(() => undefined);
            if (onDisk?.excluded) propagate();
            const { status, sentence } = takeEntryRefusalOf(err);
            return status === 409
              ? { status, body: { error: sentence, code: 'take_repair_pending' } }
              : { status, body: { error: sentence } };
          }
          const fresh = await freshChapter();
          if (!fresh) return { status: 404, body: { error: 'Chapter not found.' } };
          updated = fresh;
        } else {
          /* #4324 — a drop journal the slug still owes (an exclude whose record
             step failed) rolls forward and writes `excluded: true`; it settles
             BEFORE this include, or its replay at the next render, fsck or
             Accept would re-exclude the chapter. Replay only: no migration. */
          try {
            await reconcileBookForEntry(book, current.slug);
            await reconcileSlugForEntry(book, current.slug, { migrate: false });
          } catch (err) {
            /* The helpers already throw a classified `TakeEntryRefusal`; classifying
               it again would read it as a record step and answer the generic 500. */
            const { status, sentence } = err instanceof TakeEntryRefusal ? err : takeEntryRefusalOf(err);
            return status === 409
              ? { status, body: { error: sentence, code: 'take_repair_pending' } }
              : { status, body: { error: sentence } };
          }
          /* #3700 — the toggle is applied to a fresh read inside the state-json
             lock, not the resolve-time snapshot, so a sibling render's stamp
             isn't reverted. */
          /* #3625 — the chapter can vanish (a restructure) while this waits on the
             lock: then nothing is written and the answer is 404, not a 200 built
             from the stale resolve-time state. #3400 — the read -> write holds the
             book lock (book-op -> book -> state-json), so a writer that takes only
             `book` (the scan heals) serialises with it. */
          let chapterGone = false;
          const persisted = await withBookLock(book.bookId, () => updateStateJsonLocked(stateJsonPath(bookDir), (fresh) => {
            const i = fresh.chapters.findIndex((c) => c.id === chapterId);
            if (i === -1) {
              chapterGone = true;
              return null;
            }
            current = fresh.chapters[i];
            updated = { ...current, excluded: excluded ? true : undefined };
            return {
              ...fresh,
              chapters: fresh.chapters.map((c, j) => (j === i ? updated : c)),
              updatedAt: new Date().toISOString(),
            };
          }));
          /* #3700 review pass 2 — absent: the book moved/was deleted out of process
             after we resolved it. Nothing was written, so answer 404 and leave the
             live ManuscriptRecord alone. */
          if (!persisted) return { status: 404, body: { error: 'Book not found.' } };
          if (chapterGone) return { status: 404, body: { error: 'Chapter not found.' } };
        }

        propagate();

        return {
          status: 200,
          body: {
            id: updated.id,
            title: updated.title,
            slug: updated.slug,
            excluded: !!updated.excluded,
          },
        };
      });
      if (outcome === BOOK_GONE) return res.status(404).json({ error: 'Book not found.' });
      res.status(outcome.status).json(outcome.body);
    } catch (e) {
      console.error('[book-state] exclude toggle failed', e);
      res.status(500).json({
        error: requestFailureMessageFs(e, (e as Error).message || 'Failed to toggle exclude.'),
      });
    }
  },
);

/* POST /api/books/:bookId/chapters/:chapterId/held — toggle the "Not queued"
   hold on an un-rendered chapter (see scan.ts chapter `held`).

   Mirrors the exclude handler above, minus the audio cleanup: held is a
   queue-membership choice, not a content removal, so a held chapter keeps any
   audio it has (typically none — the hold is set when the user deletes its
   queue entry before it renders). Unlike `excluded` it is NOT propagated to
   the in-memory ManuscriptRecord chapterHints: analysis still processes a held
   chapter (it's part of the book), so nothing on the analysis path reads it.

   Idempotent — same value twice is a no-op (still 200 with the chapter entry). */
bookStateRouter.post(
  '/:bookId/chapters/:chapterId/held',
  async (req: Request, res: Response) => {
    try {
      const chapterId = Number(req.params.chapterId);
      if (!Number.isInteger(chapterId)) {
        return res.status(400).json({ error: 'chapterId must be an integer.' });
      }
      const rawHeld = (req.body as { held?: unknown })?.held;
      if (typeof rawHeld !== 'boolean') {
        return res.status(400).json({ error: '`held` is required and must be a boolean.' });
      }
      const held: boolean = rawHeld;

      /* #3711 — under the book's `book-op` lock, resolved UNDER it. */
      const outcome = await withBookOp(req.params.bookId, async (book) => {
        const { bookDir, state } = book;

        const idx = state.chapters.findIndex((c) => c.id === chapterId);
        if (idx === -1) return { status: 404, body: { error: 'Chapter not found.' } };

        let updated = { ...state.chapters[idx], held: held ? true : undefined };

        /* #3700 — applied to a fresh read inside the state-json lock, itself
           inside the book lock (#3400; see exclude). */
        let chapterGone = false;
        const persisted = await withBookLock(book.bookId, () => updateStateJsonLocked(stateJsonPath(bookDir), (fresh) => {
          const i = fresh.chapters.findIndex((c) => c.id === chapterId);
          if (i === -1) {
            chapterGone = true; // vanished while waiting on the lock (#3625)
            return null;
          }
          updated = { ...fresh.chapters[i], held: held ? true : undefined };
          return {
            ...fresh,
            chapters: fresh.chapters.map((c, j) => (j === i ? updated : c)),
            updatedAt: new Date().toISOString(),
          };
        }));
        if (!persisted) return { status: 404, body: { error: 'Book not found.' } };
        if (chapterGone) return { status: 404, body: { error: 'Chapter not found.' } };

        return {
          status: 200,
          body: {
            id: updated.id,
            title: updated.title,
            slug: updated.slug,
            held: !!updated.held,
          },
        };
      });
      if (outcome === BOOK_GONE) return res.status(404).json({ error: 'Book not found.' });
      res.status(outcome.status).json(outcome.body);
    } catch (e) {
      console.error('[book-state] held toggle failed', e);
      res.status(500).json({
        error: requestFailureMessageFs(e, (e as Error).message || 'Failed to toggle held.'),
      });
    }
  },
);

/* #7017 — the 409 when a delete could mean more than one library row. Nothing is deleted. */
const AMBIGUOUS_DELETE = {
  /** The caller did not say which row, and a healthy book and a folder-named one share the id. */
  row: 'Two books in your library have the same id, so Castwright cannot tell which one to delete. Nothing was deleted. Reload the page and try again.',
  /** Several folder-named rows share the id, and the request does not name a folder. */
  folder:
    'Several damaged or unread books in your library have folder names that give the same id, so Castwright cannot tell which one to delete. Nothing was deleted. Reload the page and try again.',
} as const;

/* DELETE /api/books/:bookId — removes the book directory (Author/Series/Title/)
   and its analysis cache. Destructive; the frontend confirms with the user
   before calling. Idempotent: 204 even if the book isn't found, so a
   refresh-then-delete doesn't surface a noisy error.

   #7017 — two rows can have one id: a row whose state names no id gets one from
   its folder path, and a renamed healthy book keeps the id of its old path. The
   page repeats the row's `idFromFolder` as `?idFromFolder=1|0`, and only that
   row's folder is touched. A request without it (an older page) works as before
   when one book answers to the id, and is refused when two do. Two folder-named rows
   can have one id as well, so with `1` the page also repeats the row's `folder`: that
   folder goes, or, when it is no longer such a row, nothing does. */
bookStateRouter.delete('/:bookId', async (req: Request, res: Response) => {
  const target = req.query.idFromFolder;
  if (target !== undefined && target !== '0' && target !== '1') {
    return res.status(400).json({ error: 'idFromFolder must be 0 or 1.' });
  }
  const { folder } = req.query;
  if (folder !== undefined && (typeof folder !== 'string' || target !== '1')) {
    return res.status(400).json({ error: 'folder must be one name, sent with idFromFolder=1.' });
  }
  /* Plan 102 — prune any queue entries that target the just-deleted book.
     Same write transaction shape (read → mutate → atomic write) as the
     directory drop below; runs after the directory is gone so a partial
     failure can't leave orphaned entries pointing at a still-extant book.
     Best-effort: if the queue write fails, log + continue — the book is
     already deleted and the stale entries surface on the next read as
     "book not found" rather than corrupting the queue. */
  const pruneQueue = async (): Promise<void> => {
    try {
      await serializeQueueMutation(async () => {
        const queue = await readQueueFile(queueJsonPath());
        const pruned = pruneByBook(queue, req.params.bookId);
        if (pruned.entries.length !== queue.entries.length) {
          await writeQueueFile(queueJsonPath(), pruned);
        }
      });
    } catch (queueErr) {
      console.warn(
        `[book-state] queue prune failed for ${req.params.bookId}: ${(queueErr as Error).message}`,
      );
    }
  };
  try {
    /* #3711 — the removal holds the book's `book-op` lock (and, inside
       `removeBookFolder`, the state-json lock), so a writer queued behind it
       finds the book gone and answers 404 instead of recreating the folder, and
       a long job registered for the book refuses it (409 `book_busy`). A book
       that is already gone is an idempotent 204. */
    const outcome = target === '1' ? BOOK_GONE : await withBookOp(req.params.bookId, async (book) => {
      if (target === undefined && (await sharesIdWithFolderRow(book))) return 'ambiguous' as const;
      let partly: BookPartlyDeletedError | null = null;
      let removed: 'removed' | 'gone' = 'removed';
      try {
        removed = await removeBookFolder(book);
      } catch (err) {
        /* The book already left the library (state.json is gone): still do the
           cleanup below, then answer 409 so the user is told what was left. */
        if (!(err instanceof BookPartlyDeletedError)) throw err;
        partly = err;
      }
      return { state: book.state, partly, removed };
    });
    if (outcome === 'ambiguous') {
      return res.status(409).json({ error: AMBIGUOUS_DELETE.row, code: 'book_ambiguous' });
    }
    if (outcome === BOOK_GONE) {
      /* #3625 — an `unreadable` or `not_analysed` book has no parseable state
         carrying a bookId, so `withBookOp` cannot resolve it: its row id comes
         from its folder path, so resolve it the way the scan does. No route can
         resolve such a book by id, so no `book-op` holder or long job can be
         writing it; the folder is judged and removed under the workspace path
         claim (every creator and mover holds it, so nothing can turn the folder
         into a real book or move one into that path meanwhile) and its
         state-json lock. The request's id is PATH-derived, so a job of this
         folder's own book, if it was renamed, is registered under another id and
         is not seen below (a rename keeps the id): inside the lock the
         folder is re-read with a reader that rethrows a read failure (the scan's
         catch-all maps one to `unreadable`), an unreadable state refuses the
         delete, and a state that now parses to a real bookId is refused with 409
         `book_changed` (PR #3714 review pass 3). */
      let manifestIds: string[] = [];
      const forgetIds: string[] = [];
      const statelessRemoved = await withBookPathClaim(async () => {
        /* #7017 — a healthy book can own this id (`owner`). Everything keyed by the
           id (jobs, queue entries, export rows, the repair gate) is then ITS, never
           this folder's: every job and every such write resolves the id to the folder
           whose state names it. So its job does not refuse this delete, and the
           clean-up below leaves its state alone. With no owner a job under this id
           started before this folder was damaged and can still write here: refused.
           'unknown' (a state could not be read) keeps both. Without `1`, `withBookOp`
           has just proved that nobody owns it. */
        const owner =
          target !== '1'
            ? 'no'
            : await peekBook(req.params.bookId).then(
                (b) => (b ? 'yes' : 'no'),
                () => 'unknown',
              );
        const kinds = bookJobKinds(req.params.bookId);
        if (kinds.length > 0 && owner !== 'yes') throw new BookBusyError(kinds);
        const sameId = await findDirsByFolderId(req.params.bookId);
        const found = folder === undefined ? sameId : sameId.filter((d) => d.folder === folder);
        /* The row asked for is gone; the other book with its id was not asked for. */
        if (target === '0') return found.length > 0 ? ('changed' as const) : false;
        if (found.length === 0 && (owner === 'yes' || folder !== undefined)) return 'changed' as const;
        if (found.length > 1) return 'ambiguous' as const;
        /* A state that parses but names no id is deleted only when its own row asks. */
        const statelessDir = found[0]?.readable && target === undefined ? undefined : found[0]?.dir;
        if (!statelessDir) return false;
        if (isUnaddressedDir(statelessDir)) throw new BookBusyError(['unaddressed-sweep']);
        const changed = await withStateJsonLock(stateJsonPath(statelessDir), async () => {
          /* A state that now parses to a real bookId is no longer a stateless
             book: removing it would bypass that id's `book-op` lock, and taking
             that lock here would invert the lock order. Refuse instead. */
          const held = await readBookStateOrThrow(statelessDir);
          if (held?.bookId) return true;
          manifestIds = await readManifestBookIds(statelessDir);
          await rm(statelessDir, { recursive: true, force: true });
          return false;
        });
        if (changed) return 'changed' as const;
        /* After the state-json lock (a leaf) is released: an id a readable twin still carries stays gated.
           `peekBook` is the lock-free read-only resolve (guard G3a); the answer feeds no write, and one that
           cannot be settled (a duplicate-id or unreadable verdict throws) keeps the gate, as before. */
        for (const id of manifestIds) {
          if (id === req.params.bookId) continue;
          const twin = await peekBook(id).catch(() => true);
          if (twin) continue;
          forgetIds.push(id);
        }
        if (owner === 'no') forgetIds.push(req.params.bookId);
        return 'removed' as const;
      });
      if (statelessRemoved === 'ambiguous') {
        return res.status(409).json({ error: AMBIGUOUS_DELETE.folder, code: 'book_ambiguous' });
      }
      if (statelessRemoved === 'changed') {
        return res.status(409).json({
          error:
            'Nothing was deleted: this book has changed or is already gone. If it is still in your library, reload the page and try again.',
          code: 'book_changed',
        });
      }
      if (statelessRemoved) {
        /* Same eviction as the main path (#5511 export rows, #3713 gate entry): this id is derived from the
           folder path, so it misses a book renamed by Library Edit (the folder moved, the bookId was kept).
           The real id is read from the folder's export manifests before the `rm` and forgotten too, unless a
           readable twin still carries it (#5695); a folder with no manifest names no id and behaves as before.
           The row's own id is in the list only when no healthy book owns it (#7017). */
        for (const id of forgetIds) {
          forgetBookExports(id);
          await forgetRepairedBook(id);
        }
        if (forgetIds.includes(req.params.bookId)) await pruneQueue();
      }
      res.status(204).end();
      return;
    }
    const { state } = outcome;
    /* The book is gone from the library the moment `removed` is known, so its id-keyed in-memory state goes
       first, before any await below that can reject (a transient lock on the analysis-cache `rm` answers 500
       with the folder already removed, and a re-created book under this id would otherwise inherit it).
       #5511: its export rows; #3713: a gated book takes its gate entry with it (a fresh import minted with
       the same id must not inherit the refusal). `forgetRepairedBook` drops the entry in memory
       synchronously and returns the persist, which never rejects; it is awaited here, ahead of the cache
       clear, so the on-disk gate is written before anything that can throw. */
    if (outcome.removed === 'removed') {
      forgetBookExports(req.params.bookId);
      await forgetRepairedBook(req.params.bookId);
    }
    /* `'gone'` means the book was already nowhere when the removal ran (moved or
       deleted out of process while this queued): `state` is then a stale
       snapshot, and its manuscript id may now belong to a book that still
       exists. Only a removal this request performed may clear the cache. */
    if (outcome.removed === 'removed' && state?.manuscriptId) {
      await clearAnalysisCache(state.manuscriptId);
    }
    await pruneQueue();
    if (outcome.partly) {
      const refusal = bookOpRefusal(outcome.partly, 'delete')!;
      return res.status(refusal.status).json(refusal.body);
    }
    res.status(204).end();
  } catch (e) {
    const refusal = bookOpRefusal(e, 'delete');
    if (refusal) return res.status(refusal.status).json(refusal.body);
    console.error('[book-state] DELETE failed', e);
    res.status(500).json({
      error: requestFailureMessageFs(e, (e as Error).message || 'Failed to delete book.'),
    });
  }
});

/* GET / PUT /:bookId/listen-progress — per-book resume bookmark
   (plan 47). Sibling JSON to state.json (`.audiobook/listen-progress.json`)
   so it stays out of plan 27's rotating-backup contract. GET returns
   null on first read for a book; PUT body is `{ chapterId, currentSec }`
   and the server stamps `updatedAt` on write. */

/* Plan 53 — marker kind enum. Server keeps its own copy (rather
   than reaching into the frontend slice) so the route boundary is
   self-contained. Frontend mirror lives in
   src/store/listen-progress-slice.ts (LISTEN_MARKER_KINDS). */
const LISTEN_MARKER_KINDS = ['note', 'rerecord'] as const;
type ListenMarkerKind = (typeof LISTEN_MARKER_KINDS)[number];

interface ListenMarker {
  id: string;
  chapterId: number;
  sec: number;
  label: string;
  kind: ListenMarkerKind;
  createdAt: string;
}

interface ListenProgressFile {
  chapterId: number;
  /* srv-35 (plan 190) — the stable uuid of the resume chapter, derived on
     PUT from the current chapterId. GET resolves it back to the CURRENT
     chapterId so a resume position survives a chapter restructure (the
     positional id shifts, the uuid doesn't). Absent on legacy records and
     on a PUT whose chapterId doesn't map to a chapter — GET then falls
     back to the stored chapterId. */
  chapterUuid?: string;
  currentSec: number;
  updatedAt: string;
  /* Plan 53 — per-book playback rate
     (`HTMLMediaElement.playbackRate`). Optional; absent on
     pre-plan-53 records, in which case clients default to 1.0. */
  playbackRate?: number;
  /* Plan 53 — user-placed bookmarks. Optional; absent on pre-plan-53
     records. */
  markers?: ListenMarker[];
  /* fs-15 shelf controls — explicit Continue-listening flags, set via
     POST /:bookId/shelf-status. `finished` (sticky: preserved across a
     subsequent progress PUT) counts toward booksFinished and drops the book
     off the rail; `hidden` (cleared on the next progress PUT — resuming
     un-hides) only drops it off the rail. */
  finished?: boolean;
  finishedAt?: string;
  hidden?: boolean;
  dismissedAt?: string;
}

/* Plan 53 — bounds on playback rate. Mirrors the openapi.yaml
   schema (0.25 - 4.0). The bottom matches HTMLMediaElement's
   browser-supported floor; the top is well past what any audiobook
   listener would realistically pick but generous enough to allow
   user experimentation without 400s. */
const PLAYBACK_RATE_MIN = 0.25;
const PLAYBACK_RATE_MAX = 4.0;

/* srv-34 (plan 188) — a small tolerance for a client-supplied
   `listenedAt`. A device clock a little ahead is fine; one absurdly in
   the future is rejected so it can't poison last-write-wins ordering. */
const LISTENED_AT_FUTURE_SKEW_MS = 5 * 60 * 1000;

/* Plan 53 — server-side validator for an individual marker payload.
   Returns null when valid, or a short reason string for the 400. */
function validateMarker(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return 'marker must be an object';
  const m = raw as Record<string, unknown>;
  if (typeof m.id !== 'string' || m.id.length === 0) return 'marker.id must be a non-empty string';
  if (typeof m.chapterId !== 'number' || !Number.isFinite(m.chapterId) || m.chapterId < 0) {
    return 'marker.chapterId must be a finite number >= 0';
  }
  if (typeof m.sec !== 'number' || !Number.isFinite(m.sec) || m.sec < 0) {
    return 'marker.sec must be a finite number >= 0';
  }
  if (typeof m.label !== 'string') return 'marker.label must be a string';
  if (typeof m.kind !== 'string' || !(LISTEN_MARKER_KINDS as readonly string[]).includes(m.kind)) {
    return `marker.kind must be one of: ${LISTEN_MARKER_KINDS.join(', ')}`;
  }
  if (typeof m.createdAt !== 'string' || m.createdAt.length === 0) {
    return 'marker.createdAt must be a non-empty string';
  }
  return null;
}

bookStateRouter.get('/:bookId/listen-progress', async (req: Request, res: Response) => {
  try {
    const located = await findBookByBookId(req.params.bookId);
    if (!located) return res.status(404).json({ error: 'Book not found.' });
    const progress = await readJson<ListenProgressFile>(listenProgressJsonPath(located.bookDir));
    /* srv-35 — resolve the stored chapterUuid to the chapter's CURRENT id,
       so a resume position made before a restructure lands on the right
       chapter. Falls back to the stored chapterId when the record predates
       uuids or the chapter has since been deleted. */
    if (progress?.chapterUuid) {
      const current = await readBookStateOrThrow(located.bookDir);
      const match = current?.chapters.find((c) => c.uuid === progress.chapterUuid);
      if (match && match.id !== progress.chapterId) {
        return res.json({ ...progress, chapterId: match.id });
      }
    }
    res.json(progress);
  } catch (e) {
    if (answerBookInUse(res, e)) return;
    console.error('[book-state] GET listen-progress failed', e);
    res.status(500).json({
      error: requestFailureMessageFs(e, (e as Error).message || 'Failed to read listen-progress.'),
    });
  }
});

bookStateRouter.put('/:bookId/listen-progress', async (req: Request, res: Response) => {
  try {
    /* #4320 (R5-6) — taken BEFORE the first acquisition: a write that carries no
       `listenedAt` is ordered by when the server received it, because a retried
       acquisition re-queues behind writes that arrived later. */
    const receivedAtMs = Date.now();
    /* #3711 — the whole read-modify-write runs under the book's `book-op` lock,
       resolved UNDER it, so a rename queued behind it lands the bookmark in the
       moved folder. The response is sent from inside the span (synchronous). */
    const gone = await withBookOpRetry(req.params.bookId, async (located, attempt) => {
    const body = req.body as
      | Partial<{
          chapterId: unknown;
          currentSec: unknown;
          playbackRate: unknown;
          markers: unknown;
          listenedAt: unknown;
        }>
      | undefined;
    if (!body || typeof body.chapterId !== 'number' || !Number.isFinite(body.chapterId)) {
      return res.status(400).json({ error: 'chapterId must be a finite number.' });
    }
    if (typeof body.currentSec !== 'number' || !Number.isFinite(body.currentSec) || body.currentSec < 0) {
      return res.status(400).json({ error: 'currentSec must be a finite number >= 0.' });
    }
    /* Plan 53 — optional playbackRate. Absent / undefined is fine
       (legacy callers); when present, must be a finite number in the
       documented browser-supported range. NaN/Infinity rejected. */
    let playbackRate: number | undefined;
    if (body.playbackRate !== undefined) {
      if (
        typeof body.playbackRate !== 'number' ||
        !Number.isFinite(body.playbackRate) ||
        body.playbackRate < PLAYBACK_RATE_MIN ||
        body.playbackRate > PLAYBACK_RATE_MAX
      ) {
        return res.status(400).json({
          error: `playbackRate must be a finite number between ${PLAYBACK_RATE_MIN} and ${PLAYBACK_RATE_MAX}.`,
        });
      }
      playbackRate = body.playbackRate;
    }
    /* Plan 53 — optional markers. Each entry validated through
       validateMarker; first failure short-circuits with 400 so the
       on-disk record never contains a partially-valid list. */
    let markers: ListenMarker[] | undefined;
    if (body.markers !== undefined) {
      if (!Array.isArray(body.markers)) {
        return res.status(400).json({ error: 'markers must be an array.' });
      }
      for (let i = 0; i < body.markers.length; i++) {
        const reason = validateMarker(body.markers[i]);
        if (reason) return res.status(400).json({ error: `markers[${i}]: ${reason}` });
      }
      markers = body.markers as ListenMarker[];
    }
    /* srv-34 (plan 188) — optional client `listenedAt`. When present it
       stamps `updatedAt` (the wall-clock time the user actually listened,
       which may be earlier than this request when a phone flushes offline
       progress on reconnect) instead of receive-time. Validated as a real
       date and rejected if absurdly future (clock-skew guard). */
    let effectiveUpdatedAt = new Date(receivedAtMs).toISOString();
    let listenedAtMs: number | null = null;
    if (body.listenedAt !== undefined) {
      if (typeof body.listenedAt !== 'string' || Number.isNaN(Date.parse(body.listenedAt))) {
        return res.status(400).json({ error: 'listenedAt must be an ISO date-time string.' });
      }
      listenedAtMs = Date.parse(body.listenedAt);
      if (listenedAtMs > Date.now() + LISTENED_AT_FUTURE_SKEW_MS) {
        return res.status(400).json({ error: 'listenedAt is too far in the future.' });
      }
      effectiveUpdatedAt = new Date(listenedAtMs).toISOString();
    }
    /* srv-34 — guarded compare-and-set. ONLY when the caller supplies a
       `listenedAt` (the companion's offline-correct ordering signal) do we
       refuse to overwrite a strictly-newer stored record, returning that
       record so the client reconciles. Legacy callers that omit
       `listenedAt` keep last-write-wins-by-receive-time: on a RETRIED attempt
       (#4320, R5-6) a write that arrived later may already have landed, so the
       same compare-and-set runs against the receive time. A first attempt
       cannot have been overtaken and always writes. */
    const orderedAtMs = listenedAtMs ?? (attempt > 1 ? receivedAtMs : null);
    if (orderedAtMs !== null) {
      const existing = await readJson<ListenProgressFile>(
        listenProgressJsonPath(located.bookDir),
      );
      if (existing && Date.parse(existing.updatedAt) >= orderedAtMs) {
        return res.json(existing);
      }
    }
    /* srv-35 — stamp the resume chapter's stable uuid (resolved from the
       current chapterId) so GET can re-derive the chapterId after a
       restructure. Absent when the chapterId doesn't map to a chapter (or
       a legacy book without uuids) — GET then keeps the stored chapterId. */
    const stateForUuid = await readBookStateOrThrow(located.bookDir);
    const chapterUuid = stateForUuid?.chapters.find((c) => c.id === body.chapterId)?.uuid;
    /* fs-15 shelf controls — merge the prior record's shelf flags rather than
       clobbering them: `finished` is sticky (a user "Mark as finished" survives
       later progress saves), while `hidden` is intentionally NOT carried over —
       a fresh resume position un-hides the book from the Continue-listening rail. */
    const prior = await readJson<ListenProgressFile>(listenProgressJsonPath(located.bookDir));
    const record: ListenProgressFile = {
      chapterId: body.chapterId,
      ...(chapterUuid ? { chapterUuid } : {}),
      currentSec: body.currentSec,
      updatedAt: effectiveUpdatedAt,
      ...(playbackRate !== undefined ? { playbackRate } : {}),
      ...(markers !== undefined ? { markers } : {}),
      ...(prior?.finished
        ? { finished: true, ...(prior.finishedAt ? { finishedAt: prior.finishedAt } : {}) }
        : {}),
    };
    await writeJsonAtomic(listenProgressJsonPath(located.bookDir), record);
    res.json(record);
    });
    if (gone === BOOK_GONE) return res.status(404).json({ error: 'Book not found.' });
  } catch (e) {
    console.error('[book-state] PUT listen-progress failed', e);
    res.status(500).json({
      error: requestFailureMessageFs(e, (e as Error).message || 'Failed to write listen-progress.'),
    });
  }
});

/* fs-15 shelf controls — POST /:bookId/shelf-status { finished?, hidden? }.
   Read-modify-write the Continue-listening shelf flags on the listen-progress
   record. Body must carry at least one boolean; setting a flag to false clears
   it (cheap reversibility). The resume position is carried forward untouched. */
bookStateRouter.post('/:bookId/shelf-status', async (req: Request, res: Response) => {
  try {
    /* #3711 — under the book's `book-op` lock, resolved UNDER it. */
    const gone = await withBookOp(req.params.bookId, async (located) => {
    const body = req.body as Partial<{ finished: unknown; hidden: unknown }> | undefined;
    const hasFinished = !!body && typeof body.finished === 'boolean';
    const hasHidden = !!body && typeof body.hidden === 'boolean';
    if (!hasFinished && !hasHidden) {
      return res.status(400).json({ error: 'Body must include a boolean `finished` and/or `hidden`.' });
    }
    const now = new Date().toISOString();
    const prior = await readJson<ListenProgressFile>(listenProgressJsonPath(located.bookDir));
    /* Fall back to a cold record so a book with no prior bookmark can still be
       flagged (e.g. marking finished after a failed sync). */
    const record: ListenProgressFile = { ...(prior ?? { chapterId: 0, currentSec: 0, updatedAt: now }) };
    if (hasFinished) {
      if (body!.finished) {
        record.finished = true;
        record.finishedAt = now;
      } else {
        delete record.finished;
        delete record.finishedAt;
      }
    }
    if (hasHidden) {
      if (body!.hidden) {
        record.hidden = true;
        record.dismissedAt = now;
      } else {
        delete record.hidden;
        delete record.dismissedAt;
      }
    }
    await writeJsonAtomic(listenProgressJsonPath(located.bookDir), record);
    res.json(record);
    });
    if (gone === BOOK_GONE) return res.status(404).json({ error: 'Book not found.' });
  } catch (e) {
    console.error('[book-state] POST shelf-status failed', e);
    res.status(500).json({
      error: requestFailureMessageFs(e, (e as Error).message || 'Failed to write shelf-status.'),
    });
  }
});

/* fs-16 — PUT per-book listening stats. Body { sessionId, days:[{date,seconds}] }.
   Read-modify-write under a per-book key lock; slots upsert via max(). */
bookStateRouter.put('/:bookId/listen-stats', async (req: Request, res: Response) => {
  try {
    /* #3711 — under the book's `book-op` lock, resolved UNDER it; the
       `listen-stats:` key nests inside it. A pre-entry timeout is retried
       (#4320, R4-10); the merge is a max(), so landing order does not matter. */
    const gone = await withBookOpRetry(req.params.bookId, async (located) => {
    const reason = validateStatsBody(req.body, Date.now());
    if (reason) return res.status(400).json({ error: reason });
    const { sessionId, days } = req.body as StatsPutBody;
    const path = listenStatsJsonPath(located.bookDir);
    const written = await withKeyLock(`listen-stats:${located.bookDir}`, async () => {
      const current = (await readJson<ListenStatsFile>(path)) ?? emptyStatsFile();
      const next = mergeStatsDays(current, sessionId, days);
      await writeJsonAtomic(path, next);
      return next;
    });
    res.json(written);
    });
    if (gone === BOOK_GONE) return res.status(404).json({ error: 'Book not found.' });
  } catch (e) {
    console.error('[book-state] PUT listen-stats failed', e);
    /* #2260 FINAL ROUND (B2) — the only `listen-stats:` key space in the app,
       and the one non-cast key that reaches a client-facing 500. Same curation. */
    res.status(500).json({
      error: requestFailureMessageFs(e, (e as Error).message || 'Failed to write listen-stats.'),
    });
  }
});

/* #6919 -- last: a handler with no catch of its own answers a held book here. */
bookStateRouter.use(bookInUseHandler());
