/* The restructure edits journal (#4227).

   The gap. `applyRestructureClaimed` writes state.json and then
   manuscript-edits.json. A crash between the two writes, or a throw from the
   edits write, leaves the new chapter list in state.json beside sentences still
   keyed to the OLD chapter ids, and nothing re-keys them.

   The journal. `<book>/.audiobook/restructure-edits-journal.json`:
     { schema: 1, editsSha256, chapters: [{ id, uuid }], remap, cacheRemap?, nonce? }
   `editsSha256` is the sha of the manuscript-edits.json bytes the restructure
   read, `chapters` the NEW chapter list in order, `remap` the transform's
   `result.remap` verbatim. The edits rewrite is a pure function of (old edits,
   remap), so that is all a replay needs; it carries no sentence text.
   `cacheRemap` (#3506) is the route's analysis-cache remap: `idMap` as
   [oldId, newId] pairs and the new ids a merge or split resets. A replay
   passes it to the cache rebuild, so the chapter-keyed records follow the new
   ids. A journal written before it existed has none, and its replay rebuilds
   the cache without a remap, as before.

   The nonce (#3506 pass 2) makes that remap apply once. The guards below prove
   only that the EDITS are the remap's input; they never fingerprint the cache,
   and the cache remap is not idempotent. So the route's cache rebuild stamps the
   nonce into the cache in the same op as its remap, and a replay over a cache
   that already carries it skips the whole rebuild: neither the takes nor the
   records are touched, so a take written to the cache since is kept. That is the
   case of a journal the route failed to delete (its clear is best-effort) when
   the rewrite left the edits byte-identical: no sentences, or sentences only in
   chapters whose id did not change. An interrupted restructure never reached the
   rebuild, so its cache is unstamped and the replay rebuilds and remaps it,
   stamping the nonce in turn. A journal without a nonce remaps as before.

   A missing nonce is evidence only while the cache is the one that predates the
   restructure (#3506 pass 3). A cache the route left absent (no sentences), or
   one cleared or recreated since, carries none either, and an analysis run would
   then write records on the new ids for a replay to shift again. So the journal
   is consumed before any run can write the cache: an `analysis` registration
   replays or discards it in its book-op span (`consumeRestructureEditsJournal`,
   called by `runBookJob`), and refuses to register while it is still on disk. A
   restructure refuses while any job is registered, so none is written during a
   run. Every other cache clear or create (reparse, delete, backup restore,
   bundle overwrite, the overlay rebuilds) writes no chapter-keyed record, so a
   later replay over it remaps nothing that a run put there.

   A file that cannot be read at both looks is hidden (OneDrive, antivirus), not
   changed: the journal is only written when there were edits. So missing edits,
   a main state.json that cannot be read (unless a write of it was cut off: then
   the older copy is the current state), or a journal whose read fails with
   anything but ENOENT, KEEP the journal (#6856). Only an analysis registration
   discards it then, and only when the missing file is really gone, so a book
   that lost it can still be analysed again. A file that is there but locked
   refuses the registration and keeps the journal.

   Replay guards. Applying the remap to anything but its own input would corrupt
   the edits, so every other case, and a journal that does not parse, discards
   the journal:
     c. state.json's `[id, uuid]` chapter sequence must equal `chapters`. It
        proves the restructured list is the one on disk now: if the state write
        never landed the old list is there, and a legacy book's old list had no
        uuids, so it never matches.
     d. the edits file's sha must equal `editsSha256`. It proves the edits are
        byte-for-byte the input the remap was computed from: a rewrite that
        already landed, or a client save since, changes the sha.

   Triggers: the start of every restructure, server boot (both added by later
   children of #4227), the registration of an analysis run (#3506 pass 3), and
   an export or a sentence save (`finishPendingRestructure`, #7044). The page
   re-sends a sentence save answered `restructure_pending`, so that trigger
   comes round again. Any other long job registering finishes only a change
   that moves no line (#7044). Reads never replay a journal.

   A replay that passes guard c also writes that state to `state.json.bak.1`
   before it reads the sentences, as the route does (#6929). If that fails, it is
   tried once more, without waiting, after the journal is cleared.

   Lock order (CLAUDE.md): book-op -> restructure-gate -> book -> state-json. The
   caller already holds book-op and the gate; replay takes `book` (re-entrant)
   then `state-json`, under which it does plain file operations only.

   This is separate from #3456's planned relabel journal (spec
   docs/superpowers/specs/2026-11-13-chapter-take-lifecycle-design.md section
   5.A) and adds no state.json field.

   Accepted residual: an in-process edits-write failure WITHOUT a crash leaves
   the old-keyed edits until one of those triggers runs for the book. A sentence
   save finishes the change before it writes, and when it cannot, the page keeps
   the text and sends it again (#7044). The merge of characters
   does not yet (#7048): its write changes the sha, so the journal is then
   discarded rather than applied. */

import { readFile, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { withBookLock } from './book-lock.js';
import { carryEmptiedChapterIds, emptiedChapterIds } from './emptied-chapters.js';
import { BOOK_GONE, bookJobKinds, readBookStateOrThrow, withBookOp } from './book-op-lock.js';
import { beginRestructure, endRestructure, isRestructuring } from './restructure-gate.js';
import { collectBooks } from './scan.js';
import { withStateJsonLock } from './file-lock.js';
import { readEditsForHintsCheck } from './hints-proof-io.js';
import { manuscriptEditsJsonPath, restructureEditsJournalPath, stateJsonPath } from './paths.js';
import {
  applySentenceRemap,
  carryMergedAwayKeys,
  type RestructureSentence,
  type SentenceRemap,
} from './restructure.js';
import { writeJsonAtomic } from './state-io.js';
import { existsOnRecheck, onRecheck } from './rename-optional.js';
import {
  readCurrentStateJson,
  saveMatchingStateCopy,
  StateFileHiddenError,
  stateHiddenMessage,
} from './state-migrate.js';
import { refreshCacheFromEdits } from '../store/analysis-cache-rebuild.js';
import type { BookStateJson } from './scan.js';

export interface RestructureEditsJournal {
  schema: 1;
  editsSha256: string;
  chapters: Array<{ id: number; uuid: string }>;
  remap: SentenceRemap[];
  /** Old chapter id -> new chapter id, by uuid (#3507): re-keys a no-text chapter's `[]` cache
      take on replay. Absent in a journal written before it existed; such a replay carries none. */
  carryNoText?: Record<number, number>;
  /** #3506 — absent on a journal written before it existed. */
  cacheRemap?: { idMap: Array<[number, number]>; resetNewIds: number[] };
  /** #3506 pass 2 — stamped into the cache with the remap; absent on an older journal. */
  nonce?: string;
}

/** Persist the journal. Throws on failure, so the caller never reaches the
    state.json write without it. */
export async function writeRestructureEditsJournal(
  bookDir: string,
  entry: Omit<RestructureEditsJournal, 'schema'>,
): Promise<void> {
  await writeJsonAtomic(restructureEditsJournalPath(bookDir), { schema: 1, ...entry });
}

/** Best-effort unlink. ENOENT is ignored; any other error is logged and not
    thrown. A leftover whose edits were rewritten is discarded by the next
    replay's sha guard; one whose edits came out byte-identical is replayed, and
    its whole cache rebuild is then skipped by the nonce the cache carries
    (#3506). */
export async function clearRestructureEditsJournal(bookDir: string): Promise<void> {
  try {
    await unlink(restructureEditsJournalPath(bookDir));
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return;
    console.warn('[restructure-edits-journal] could not clear the journal', err);
  }
}

function isRemapEntry(r: unknown): r is SentenceRemap {
  if (typeof r !== 'object' || r === null) return false;
  const o = r as Record<string, unknown>;
  return (
    typeof o.oldChapterId === 'number' &&
    typeof o.oldSentenceId === 'number' &&
    typeof o.newChapterId === 'number' &&
    typeof o.newSentenceId === 'number'
  );
}

function isCacheRemap(r: unknown): r is RestructureEditsJournal['cacheRemap'] {
  if (typeof r !== 'object' || r === null) return false;
  const o = r as Record<string, unknown>;
  return (
    Array.isArray(o.idMap) &&
    o.idMap.every(
      (pair) =>
        Array.isArray(pair) && pair.length === 2 && pair.every((n) => typeof n === 'number'),
    ) &&
    Array.isArray(o.resetNewIds) &&
    o.resetNewIds.every((n) => typeof n === 'number')
  );
}

function parseJournal(text: string): RestructureEditsJournal | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text.startsWith('﻿') ? text.slice(1) : text);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) return null;
  const j = raw as Record<string, unknown>;
  if (j.schema !== 1 || typeof j.editsSha256 !== 'string') return null;
  if (!Array.isArray(j.chapters) || !Array.isArray(j.remap)) return null;
  const chaptersOk = j.chapters.every(
    (c) =>
      typeof c === 'object' &&
      c !== null &&
      typeof (c as { id?: unknown }).id === 'number' &&
      typeof (c as { uuid?: unknown }).uuid === 'string',
  );
  if (!chaptersOk || !j.remap.every(isRemapEntry)) return null;
  if (j.carryNoText !== undefined) {
    const c = j.carryNoText;
    if (
      typeof c !== 'object' ||
      c === null ||
      Array.isArray(c) ||
      !Object.values(c).every((v) => typeof v === 'number')
    ) {
      return null;
    }
  }
  if (j.cacheRemap !== undefined && !isCacheRemap(j.cacheRemap)) return null;
  if (j.nonce !== undefined && typeof j.nonce !== 'string') return null;
  return raw as RestructureEditsJournal;
}

/** `kept`: a file the replay needs could not be read; nothing was written. */
type Outcome = 'none' | 'replayed' | 'discarded' | 'kept';

export async function replayRestructureEditsJournal(
  bookDir: string,
  bookId: string,
  opts: { discardMissing?: boolean; onRenumbered?: () => void; onlyUnmoved?: boolean } = {},
): Promise<Outcome> {
  if (!existsSync(restructureEditsJournalPath(bookDir))) return 'none';

  return withBookLock(bookId, async () => {
    let landedState: BookStateJson | null = null;
    let rewritten: RestructureSentence[] = [];
    let carryNoText: Record<number, number> | undefined;
    let cacheRemap: RestructureEditsJournal['cacheRemap'];
    let nonce: string | undefined;

    const discard = async (reason: string): Promise<Outcome> => {
      console.warn(`[restructure-edits-journal] discarding the journal for ${bookDir}: ${reason}`);
      await clearRestructureEditsJournal(bookDir);
      return 'discarded';
    };

    /* #6856 -- "cannot be read" is not "gone": a locked file, or one whose hide
       has ended, keeps the journal for an analysis registration too. */
    const keepOrDiscard = async (file: string, reason: string): Promise<Outcome> => {
      if (opts.discardMissing && !(await existsOnRecheck(file))) return discard(reason);
      console.warn(`[restructure-edits-journal] keeping the journal for ${bookDir}: ${reason}`);
      return 'kept';
    };

    const outcome = await withStateJsonLock(stateJsonPath(bookDir), async (): Promise<Outcome> => {
      // a. read and validate the journal
      let text: string;
      try {
        text = await readFile(restructureEditsJournalPath(bookDir), 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return 'none';
        /* A locked journal may still be good: only a parse failure proves it is not. */
        return keepOrDiscard(restructureEditsJournalPath(bookDir), 'the journal cannot be read');
      }
      const journal = parseJournal(text);
      if (!journal) return discard('journal unreadable');

      // b. state.json
      /* The main file, or the older copy when a write was cut off (#6856). */
      let state: BookStateJson | null;
      try {
        state = await readBookStateOrThrow(bookDir, readCurrentStateJson);
      } catch (err) {
        if (!(err instanceof StateFileHiddenError)) throw err;
        return keepOrDiscard(stateJsonPath(bookDir), 'state.json cannot be read');
      }
      if (!state) return 'none';

      // c. did the restructured state land, and is it still that state?
      const matches =
        state.chapters.length === journal.chapters.length &&
        state.chapters.every(
          (c, i) => c.id === journal.chapters[i]!.id && c.uuid === journal.chapters[i]!.uuid,
        );
      if (!matches) return discard('state.json did not land or chapters changed');
      /* #7044 -- the change has landed; say whether it moves a sentence to another number. Asked of
         the remap, not of the file: a change stopped after the sentences has nothing left to write,
         and a page that read before it is out of date all the same. */
      const renumbers = journal.remap.some(
        (r) => r.oldChapterId !== r.newChapterId || r.oldSentenceId !== r.newSentenceId,
      );
      if (renumbers) opts.onRenumbered?.();
      /* No sentence gets another number and no chapter another id. A journal without the chapter
         map cannot say: two chapters without lines may have changed places. */
      const movesNothing =
        !renumbers && journal.cacheRemap?.idMap.every(([from, to]) => from === to) === true;
      if (opts.onlyUnmoved && !movesNothing) return 'kept';
      /* #6929 -- the stopped change may not have copied it; do so before the sentences move. */
      const copy = { ...state, language: state.language ?? null };
      const copied = await saveMatchingStateCopy(stateJsonPath(bookDir), copy);
      const retryCopy = async (): Promise<void> => {
        if (!copied) await saveMatchingStateCopy(stateJsonPath(bookDir), copy, { retry: false });
      };

      // d. are the edits still the pre-restructure ones?
      const editsRead = (await onRecheck(async () => {
        const read = await readEditsForHintsCheck(bookDir);
        return read.kind === 'absent' || read.kind === 'unreadable' ? null : read;
      })) ?? null;
      if (!editsRead) return keepOrDiscard(manuscriptEditsJsonPath(bookDir), 'the edits cannot be read');
      if (editsRead.kind !== 'ok' || editsRead.sha256 !== journal.editsSha256) {
        /* The stopped change may have got as far as the sentences: the copy still counts. */
        const discarded = await discard('edits rewritten or replaced since');
        await retryCopy();
        return discarded;
      }

      // e. redo the rewrite (same shape as chapters-restructure.ts), then clear
      const old = editsRead.value as {
        sentences?: RestructureSentence[];
        mergedAwayKeys?: string[];
        emptiedChapterIds?: unknown;
      } | null;
      const sentences = applySentenceRemap(old?.sentences ?? [], journal.remap);
      // #5319 -- a journal without the map drops the mark: an old id may now be another chapter
      const emptied = carryEmptiedChapterIds(emptiedChapterIds(old), sentences, journal.carryNoText ?? {});
      await writeJsonAtomic(manuscriptEditsJsonPath(bookDir), {
        sentences,
        /* #7044 -- when nothing moves the marks stay as they are, those of a chapter with no line
           left included: the page's next save is based on them. */
        ...(old?.mergedAwayKeys
          ? {
              mergedAwayKeys: movesNothing
                ? old.mergedAwayKeys
                : carryMergedAwayKeys(old.mergedAwayKeys, journal.remap),
            }
          : {}),
        ...(emptied ? { emptiedChapterIds: emptied } : {}),
      });
      await clearRestructureEditsJournal(bookDir);
      await retryCopy();
      landedState = state;
      rewritten = sentences;
      carryNoText = journal.carryNoText;
      cacheRemap = journal.cacheRemap;
      nonce = journal.nonce;
      return 'replayed';
    });

    // 3. the interrupted restructure never rebuilt the cache; best-effort like the route,
    //    with the route's chapter-key remap when the journal carries it (#3506),
    //    skipped whole (takes and records) when the cache already carries the journal's nonce
    if (outcome === 'replayed' && landedState) {
      const remap = cacheRemap && {
        idMap: new Map(cacheRemap.idMap),
        resetNewIds: new Set(cacheRemap.resetNewIds),
        ...(nonce !== undefined ? { nonce } : {}),
      };
      await refreshCacheFromEdits(landedState, manuscriptEditsJsonPath(bookDir), {
        mode: 'replace',
        edits: { sentences: rewritten }, // #6912 -- not re-read: a hidden file would empty the takes
        ...(carryNoText ? { carryNoText } : {}),
        ...(remap ? { remap } : {}),
      }).catch((e) => {
        console.error('[restructure-edits-journal] cache rebuild failed', e);
      });
    }
    return outcome;
  });
}

/** The book's pending journal could not be consumed. Path-free. The export, the
    chapter changes and the sentence save answer it as a 409 `restructure_pending`; the analysis
    routes send its sentence in their `error` frame. */
export class PendingRestructureJournalError extends Error {
  constructor(message = "This book's last chapter change could not be finished. Try again in a moment.") {
    super(message);
    this.name = 'PendingRestructureJournalError';
  }
}

/** The refusal for a journal that was kept. When `state.json` is why, it carries
    that file's sentence, which names the way out (#6856). */
export async function keptJournalError(bookDir: string): Promise<PendingRestructureJournalError> {
  return new PendingRestructureJournalError((await stateHiddenMessage(stateJsonPath(bookDir))) ?? undefined);
}

/** #3506 pass 3 — consume the book's pending journal (replay it, or discard it
    when a guard fails) before an analysis run registers, or for
    `finishPendingRestructure`. Only the registration
    passes `discardMissing`, which discards over a file that is really gone;
    any other unreadable file keeps the journal and refuses (#6856). Only an analysis run
    writes chapter-keyed cache records, and it may first clear or create the
    cache, dropping the nonce; a replay after that would remap records already
    on the new ids. Consumed here, the journal is gone before the run's first
    cache write, and no restructure can write another while the run is
    registered (it refuses on any job token). A journal that is still on disk
    afterwards (its clear failed) refuses the registration.

    The caller holds book-op (`runBookJob`'s registration span). Lock order:
    book-op -> restructure-gate -> book -> state-json, as for the boot sweep. A
    registered analysis job refuses the gate; it consumed any journal when it
    registered and none can have been written since, so that is refused too. */
export async function consumeRestructureEditsJournal(
  book: { bookId: string; bookDir: string; state: BookStateJson },
  opts: { discardMissing?: boolean; onRenumbered?: () => void; onlyUnmoved?: boolean } = {},
): Promise<Outcome> {
  if (!existsSync(restructureEditsJournalPath(book.bookDir))) return 'none';
  const { manuscriptId } = book.state;
  if (!manuscriptId || isRestructuring(manuscriptId) || !beginRestructure(manuscriptId)) {
    throw new PendingRestructureJournalError();
  }
  let outcome: Outcome;
  try {
    outcome = await replayRestructureEditsJournal(book.bookDir, book.bookId, opts);
  } finally {
    endRestructure(manuscriptId);
  }
  if (existsSync(restructureEditsJournalPath(book.bookDir))) throw await keptJournalError(book.bookDir);
  return outcome;
}

/** #7044 — finish a stopped chapter change before anything else touches the
    sentences: its replay needs them byte for byte. Without a journal this is one
    existence check. A job registered for the book may be using the files, so it
    refuses instead; `ownJobs` is how many of the registrations are the caller's.
    Resolves to whether the finished change renumbered sentences (a rename, an
    exclude toggle and a title refresh do not). The caller holds book-op. */
export async function finishPendingRestructure(
  book: { bookId: string; bookDir: string; state: BookStateJson },
  opts: { ownJobs?: number; onlyUnmoved?: boolean } = {},
): Promise<boolean> {
  if (!existsSync(restructureEditsJournalPath(book.bookDir))) return false;
  if (bookJobKinds(book.bookId).length > (opts.ownJobs ?? 0)) {
    throw new PendingRestructureJournalError();
  }
  let renumbered = false;
  await consumeRestructureEditsJournal(book, {
    onRenumbered: () => (renumbered = true),
    onlyUnmoved: opts.onlyUnmoved,
  });
  return renumbered;
}

export interface ReplayAllResult {
  replayed: string[];
  discarded: string[];
  /** bookIds: a job or the restructure gate was busy, or a file was missing and the journal kept */
  skipped: string[];
  errors: Array<{ bookId: string; message: string }>;
}

/** Boot sweep (#4227): replay every book's pending edits journal once at server
    start. Covers the crash case: the process died between the restructure's
    state.json write and its manuscript-edits.json write. A book with a running
    job or a held restructure gate is skipped and its journal left for the next
    start, the next restructure, or the next analysis registration of that book (`runBookJob`). Lock order (CLAUDE.md):
    book-op -> restructure-gate -> book -> state-json; a throw for one book is
    recorded and the walk continues. */
export async function replayAllRestructureEditsJournals(): Promise<ReplayAllResult> {
  const out: ReplayAllResult = { replayed: [], discarded: [], skipped: [], errors: [] };
  for (const { bookDir, state } of await collectBooks()) {
    const bookId = state.bookId;
    const manuscriptId = state.manuscriptId;
    if (!bookId || !manuscriptId) continue;
    if (!existsSync(restructureEditsJournalPath(bookDir))) continue;
    try {
      const res = await withBookOp(bookId, async (book) => {
        if (bookJobKinds(bookId).length > 0) return 'skipped' as const;
        // a held gate is a restructure in flight; beginRestructure alone only refuses for analysis
        if (isRestructuring(manuscriptId) || !beginRestructure(manuscriptId)) return 'skipped' as const;
        try {
          return await replayRestructureEditsJournal(book.bookDir, bookId);
        } finally {
          endRestructure(manuscriptId);
        }
      });
      if (res === BOOK_GONE || res === 'none') continue;
      out[res === 'kept' ? 'skipped' : res].push(bookId);
    } catch (e) {
      out.errors.push({ bookId, message: (e as Error).message });
    }
  }
  return out;
}
