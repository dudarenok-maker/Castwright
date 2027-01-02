/* The interim manuscript-edits.json roll shared by the main and subset analysis
   routes (#3427). `buildRunning` is called inside the verified-dir callback — see below. */

import { withVerifiedBookDir, type WithVerifiedBookDirOpts } from './book-dir-guard.js';
import { withBookLock } from './book-lock.js';
import { rememberEdits, type EditsContent, type RememberedEdits } from './edits-read.js';
import { currentRunEpochFence, staleRunWriteDropped } from '../store/analysis-run-epoch.js';
import { carryEmptiedChapterIds, emptiedChapterIds } from './emptied-chapters.js';
import { applyMergeTombstones, tombstoneKeys } from './merge-tombstones.js';
import { manuscriptEditsJsonPath } from './paths.js';
import { writeJsonAtomicOrdered } from './ordered-write.js';
import { chaptersWithOtherLines, dropSuggestionsMissed, dropSuggestionsOf } from './script-review-ledger.js';
import { readJson } from './state-io.js';

/** The two fields a roll reads off a sentence; the rest is passed through. */
export interface RollSentence {
  chapterId: number;
  characterId: string;
}

/** Puts the roll's own sentences on the ids that are current now. May read, never locks `cast`. */
export type ResolveRollIds = (sentences: RollSentence[]) => RollSentence[] | Promise<RollSentence[]>;

/** What a resolving roll produced: `chapterIds` are the chapters it owns (an own chapter with
    no sentences clears the file's), `dropChapterIds` leave the file (excluded chapters). */
export interface RollSnapshot {
  sentences: unknown[];
  chapterIds: number[];
  dropChapterIds?: number[];
}

/* Without `resolveIds` the roll writes `buildRunning()` as the whole file, as
   before (no production caller; both analysis routes pass `resolveIds`), except that it
   too keeps the file's merge tombstones and folds them in (#4155). With it (#4031) `buildRunning` returns only the
   chapters this job produced (a bare sentence array owns the chapters it has
   sentences for; a `RollSnapshot` names them); the roll re-reads the file under
   the `book` lock and replaces just those, so chapters it did not produce — and
   a merge's remap of them — stay as the file has them. The `resolveIds` form
   also carries the file's merge tombstones and folds them into the run's own
   sentences (#4155).
   Before the `resolveIds` form stores other lines for a chapter it removes that chapter's saved
   script-review suggestions (#7130), and returns how many; if it cannot, it stores nothing. */
export async function rollManuscriptEdits(
  opts: WithVerifiedBookDirOpts,
  buildRunning: () => unknown[] | RollSnapshot,
  bookId?: string,
  resolveIds?: ResolveRollIds,
  /* Chapters this job did not produce but the file may lack (a cached take): used only
     where the file has no sentences for the chapter, never over what it has. */
  fallback?: () => unknown[],
  /* #6933: stands in for a file that is absent, and takes what each save wrote. */
  remembered?: RememberedEdits,
): Promise<number> {
  let suggestionsRemoved = 0;
  const fence = currentRunEpochFence(); // #3437: captured before any await
  await withVerifiedBookDir(opts, async (bookDir) => {
    /* `withVerifiedBookDir` awaits a state.json read (with a sleeping retry on a
       transient failure) before this callback runs, so rolls reach here in
       verification-completion order, not call order. Build the snapshot HERE,
       immediately before the ordered write, so the snapshot and the queue
       position are one synchronous step: whichever roll joins the queue last
       also holds the freshest snapshot. */
    const roll = async (): Promise<void> => {
      if (staleRunWriteDropped(fence, 'manuscript-edits roll')) return;
      const path = manuscriptEditsJsonPath(bookDir);
      /* The plain branch reads BEFORE it builds its snapshot, so the snapshot and the
         queue position stay one synchronous step (see above). */
      const plainOnDisk = resolveIds
        ? undefined
        : await readJson<{ mergedAwayKeys?: unknown; emptiedChapterIds?: unknown }>(path);
      const built = buildRunning();
      const snap: RollSnapshot = Array.isArray(built)
        ? { sentences: built, chapterIds: [...new Set((built as RollSentence[]).map((x) => x.chapterId))] }
        : built;
      if (!resolveIds) {
        const keys = tombstoneKeys(plainOnDisk);
        const sentences = keys
          ? applyMergeTombstones(snap.sentences as never[], keys)
          : snap.sentences;
        // #5319
        const carried = carryEmptiedChapterIds(
          emptiedChapterIds(plainOnDisk),
          sentences as RollSentence[],
        );
        await writeJsonAtomicOrdered(path, {
          sentences,
          ...(keys ? { mergedAwayKeys: keys } : {}),
          ...(carried ? { emptiedChapterIds: carried } : {}),
        });
        return;
      }
      const ownRun = await resolveIds(snap.sentences as RollSentence[]);
      /* Absent is what the run remembers, and empty only when it remembers nothing (#6933); an
         unreadable or malformed file throws, so a transient read fault is never written over as
         "no other chapters". */
      const onDisk = (await readJson<EditsContent>(path)) ?? remembered?.content ?? null;
      if (onDisk && !Array.isArray(onDisk.sentences)) {
        throw new Error('manuscript-edits.json has no sentences array');
      }
      const mergedAwayKeys = tombstoneKeys(onDisk);
      const emptied = emptiedChapterIds(onDisk); // #5319
      const fold = (xs: RollSentence[]): RollSentence[] =>
        mergedAwayKeys ? (applyMergeTombstones(xs as never[], mergedAwayKeys) as RollSentence[]) : xs;
      const own = fold(ownRun);
      const have = (onDisk?.sentences as RollSentence[] | undefined) ?? [];
      const drop = new Set(snap.dropChapterIds ?? []);
      const present = new Set([...have.map((x) => x.chapterId), ...snap.chapterIds]);
      const seed = fallback ? fold(await resolveIds(fallback() as RollSentence[])) : [];
      const sentences = replaceChapters(
        have.filter((x) => !drop.has(x.chapterId)),
        new Set(snap.chapterIds),
        [...own, ...seed.filter((x) => !present.has(x.chapterId) && !drop.has(x.chapterId))],
      );
      const carried = carryEmptiedChapterIds(emptied, sentences); // #5319
      const changed = chaptersWithOtherLines(have, sentences, new Set(snap.chapterIds));
      suggestionsRemoved = await dropSuggestionsOf(bookDir, bookId, changed);
      const written = {
        sentences,
        ...(mergedAwayKeys ? { mergedAwayKeys } : {}),
        ...(carried ? { emptiedChapterIds: carried } : {}),
      };
      await writeJsonAtomicOrdered(path, written);
      rememberEdits(remembered, written); // under the `book` lock, as the read
      suggestionsRemoved += await dropSuggestionsMissed(bookDir, bookId, changed);
    };
    /* #3784 — the write is `book`-locked, shared with the slice PUT's manuscript
       revision check + write, so a roll cannot land between them. The analysis
       job holds no lock here (order `cast` -> `book`); the lock is FIFO, so rolls
       still join the queue in the order they reach it. A record with no bookId
       (legacy) has no lock key; roll unlocked as before. */
    if (bookId) await withBookLock(bookId, roll);
    else await roll();
  });
  return suggestionsRemoved;
}

/* `incoming` replaces the file's sentences of the chapters in `owned` (and of any chapter
   it carries), in the slot the chapter already had; a chapter the file lacks goes before
   the first chapter with a higher id (after the last one when none is). An owned chapter
   with no incoming sentences is cleared. */
function replaceChapters(
  onDisk: RollSentence[],
  owned: ReadonlySet<number>,
  incoming: RollSentence[],
): RollSentence[] {
  const byChapter = new Map<number, RollSentence[]>();
  for (const x of onDisk) byChapter.set(x.chapterId, [...(byChapter.get(x.chapterId) ?? []), x]);
  const inByChapter = new Map<number, RollSentence[]>();
  for (const x of incoming) inByChapter.set(x.chapterId, [...(inByChapter.get(x.chapterId) ?? []), x]);
  const order = [...byChapter.keys()];
  for (const id of inByChapter.keys()) {
    if (byChapter.has(id)) continue;
    const at = order.findIndex((o) => o > id);
    order.splice(at < 0 ? order.length : at, 0, id);
  }
  return order.flatMap((id) => inByChapter.get(id) ?? (owned.has(id) ? [] : (byChapter.get(id) ?? [])));
}
