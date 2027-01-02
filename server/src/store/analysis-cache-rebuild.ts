/* Plan 70c — analysis-cache rebuild from manuscript-edits.json.

   The merge / split / reorder routes used to delete the cache outright on
   every successful restructure, on the theory that the cache's outer
   chapter-id keying was now stale. But generation reads from the cache
   directly (server/src/routes/generation.ts) and halts when it's empty —
   so any post-merge Generate fired "No analysed sentences cached for this
   book. Re-run analysis first." even though manuscript-edits.json still
   held every surviving sentence with its characterId + text.

   This helper re-derives the cache's `chapters` map from manuscript-edits
   .json. Sentence shape matches: SentenceOutput requires { id, chapterId,
   characterId, text } and accepts optional `confidence`, all of which
   manuscript-edits.json carries through the remap. The other members of
   any prior cache are carried forward — generation doesn't read them,
   but keeping them avoids dropping observed-rate samples that the
   analyzer uses on resume. A restructure passes `remap` (#3506), which
   moves the chapter-keyed ones (chapterCast, castDurations,
   stage2Durations, failedChapterIds, failedChapterErrors and the pending
   set) to each chapter's new id (analysis-cache-restructure.ts); without
   `remap` they keep the ids they had. Without `remap`, a failure record
   (`failedChapterIds` / `failedChapterErrors`) at a chapter id that receives
   a carried no-text `[]` take (#3507) is dropped rather than shadowing it:
   those maps stay keyed by pre-restructure ids, so the record belonged to
   another chapter. With `remap` the records already follow their chapters,
   and a no-text chapter has none.

   Plan 287 spec 2.2 — two modes. `'overlay'` (the default) lays the edits
   over the prior chapters map instead of replacing it: the edits carry no
   `[]` take (a chapter with no sentences contributes no rows) and no excluded
   chapter, so replacing the map deleted those keys, and a chapter's own key is
   what makes it "analysed" (`hasCurrentTake`). Overlay never changes the
   pending set, the failure records, `takesPersisted` or `confirmReached`.
   `'replace'` is today's behaviour, for restructure, which renumbers ids.

   #5232 — `onlyChaptersWithTakes` narrows the overlay to the takes the cache already
   holds (see `RebuildCacheOptions`).

   Plan 290 (#3837) — `refreshCacheFromEdits` is the entry point the four
   callers use: while state.json carries the stale-evidence marker
   (`sentencesPredateChapters`), the edits are keyed to an older chapter list,
   so a restructure (`'replace'`) clears the cache and the overlay callers leave
   it untouched rather than re-seed it with stale takes. */

import type { SentenceOutput } from '../handoff/schemas.js';
import type { BookStateJson } from '../workspace/scan.js';
import { readJson } from '../workspace/state-io.js';
import { manuscriptEditsJsonPath } from '../workspace/paths.js';
import { sentencesOf } from '../workspace/hints-proof-io.js';
import {
  ANALYSIS_CACHE_VERSION,
  clearAnalysisCache,
  hasCurrentTake,
  loadAnalysisCache,
  mutateAnalysisCache,
  noTextCarryTargets,
  type AnalysisCache,
} from './analysis-cache.js';
import { remapCacheChapterKeys } from './analysis-cache-restructure.js';

interface EditsFile {
  sentences?: SentenceOutput[];
}

export interface RebuildCacheOptions {
  /** Default `'overlay'`. */
  mode?: 'overlay' | 'replace';
  /** #6912, #6933 -- the edits the caller has just written or has already read, used instead of
      reading `editsPath`: a file hidden at that moment would read as no sentences. */
  edits?: { sentences?: unknown };
  /** Overlay only: the chapters excluded in state.json, whose prior take is
      kept although the edits do not carry it. */
  excludedChapterIds?: readonly number[];
  /** Overlay only (#5232): the edits replace only the takes the cache already holds (`hasCurrentTake`: a
      key that is not pending) and nothing else changes: no chapter gains a take and none is removed. For
      a book that has not reached Confirm, whose saved edits are an analysis's own rolls and may outlive
      its cache. Chapters the edits carry that the cache does not hold are left to the run. */
  onlyChaptersWithTakes?: boolean;
  /** Replace only: a restructure's old chapter id -> new chapter id map. A no-text chapter keeps
      its `[]` take under its new id (#3507); the edits never carry one. */
  carryNoText?: Record<number, number>;
  /** Replace only (#3506): the restructure's old → new chapter ids, and the new
      ids to reset (less a merge survivor whose members are all no-text, #3507). Applied to the prior chapter-keyed records. `nonce` is the
      restructure's edits-journal nonce: the rebuild stamps it into the cache in
      the same op, and a cache that already carries it is not rebuilt again,
      neither its takes nor its records (a journal the route failed to delete
      replays over a rebuilt cache). */
  remap?: {
    idMap: ReadonlyMap<number, number>;
    resetNewIds: ReadonlySet<number>;
    nonce?: string;
  };
}

/** #3506 — the replace rebuild (the takes, then the remap), applied once per
    nonce. A cache that already carries the nonce had this rebuild from the route
    itself, so it is left whole: its takes may since hold a Phase-1 take a paused
    run wrote without persisting the edits, which the edits would drop. */
function rebuildOnce(
  remap: NonNullable<RebuildCacheOptions['remap']>,
  chapters: Record<number, SentenceOutput[]>,
  carryNoText: Record<number, number> = {},
) {
  return (cache: AnalysisCache): AnalysisCache => {
    if (remap.nonce !== undefined && cache.restructureRemapNonce === remap.nonce) return cache;
    // #3507 — read off the cache as it was, before its takes are replaced by the edits'.
    const carried = noTextCarryTargets(cache, carryNoText);
    /* A merge resets its survivor so analysis re-attributes it; a carried no-text chapter has
       nothing to attribute (`isNoTextChapter` ignores P), so it is not reset and stays no-text. */
    const resetNewIds =
      carried.length > 0
        ? new Set([...remap.resetNewIds].filter((id) => !carried.includes(id)))
        : remap.resetNewIds;
    const out = remapCacheChapterKeys(
      { ...cache, chapters: { ...chapters } },
      remap.idMap,
      resetNewIds,
    );
    for (const id of carried) {
      if (!Object.hasOwn(out.chapters, id)) out.chapters = { ...out.chapters, [id]: [] };
    }
    return remap.nonce !== undefined ? { ...out, restructureRemapNonce: remap.nonce } : out;
  };
}

/* The edits' sentences the cache can hold: an object with a numeric `chapterId`. `sentencesOf` is shared
   with checks that read other fields, so the stricter filter lives here; `[{}]` and `[[]]` (#5437) are
   no sentences, not a chapter keyed `undefined`. */
export function chapterSentencesOf(edits: unknown): SentenceOutput[] {
  return sentencesOf(edits).filter((s) => Number.isFinite(s.chapterId)) as SentenceOutput[];
}

export async function rebuildCacheFromEdits(
  manuscriptId: string,
  editsPath: string,
  opts: RebuildCacheOptions = {},
): Promise<void> {
  const mode = opts.mode ?? 'overlay';
  const edits = opts.edits ?? (await readJson<EditsFile>(editsPath));
  const sentences = chapterSentencesOf(edits);
  if (sentences.length === 0 && mode === 'replace') {
    if (opts.remap) {
      // #3506 — no takes to rebuild, but the prior cache may hold chapter-keyed
      // records (a book paused before any Phase 1 roll has a `chapterCast` per
      // chapter): carry them through the restructure like any other. An absent
      // cache stays absent.
      const { remap } = opts;
      await mutateAnalysisCache(manuscriptId, {
        transform: rebuildOnce(remap, {}, opts.carryNoText),
      });
      return;
    }
    // Genuinely no analysis-derived sentences on disk — there is nothing
    // to rebuild. Drop any prior cache so the next access starts clean
    // rather than serving stale data — unless a no-text chapter's `[]` take
    // is to be carried (a book whose included chapters are all no-text has no
    // sentences at all): then the rebuild goes on, keeping stage1 as it does
    // whenever the edits carry sentences (#3507).
    const prior = await loadAnalysisCache(manuscriptId);
    const carries = noTextCarryTargets(prior, opts.carryNoText ?? {}).length > 0;
    if (!carries) {
      await clearAnalysisCache(manuscriptId);
      return;
    }
  }
  /* In the stored order, never by id: a render speaks this list, and a later piece of a split
     line has the book's highest id (#7092). */
  const chapters: Record<number, SentenceOutput[]> = {};
  for (const s of sentences) {
    (chapters[s.chapterId] ??= []).push(s);
  }
  /* One atomic op (#4031): the prior is read inside it, so a concurrent write
     cannot be lost between a load and a save. A file this op creates is stamped
     v2 (it holds cast-of-record ids only); a loaded cache keeps its own version. */
  const excluded = new Set(opts.excludedChapterIds ?? []);
  const { remap } = opts;
  /* With a remap, the takes are written inside the transform, so the nonce check
     can skip them along with the remap (#3506). */
  const takesInTransform = mode === 'replace' && remap !== undefined;
  /* #5232 — which takes already exist is known only inside the op (the patch's `chapters` merge runs
     before the transform), so this mode writes its takes there instead. */
  const onlyHeld = mode === 'overlay' && opts.onlyChaptersWithTakes === true;
  await mutateAnalysisCache(manuscriptId, {
    ...(takesInTransform || onlyHeld ? {} : { chapters }),
    chaptersMode: mode === 'overlay' ? 'merge' : 'replace',
    ...(mode === 'replace' && opts.carryNoText ? { carryNoText: opts.carryNoText } : {}),
    createIfAbsent: true,
    versionIfCreated: ANALYSIS_CACHE_VERSION,
    transform: onlyHeld
      ? (cache) => {
          const held: Record<number, SentenceOutput[]> = { ...cache.chapters };
          for (const [key, list] of Object.entries(chapters)) {
            const id = Number(key);
            if (hasCurrentTake(cache, id)) held[id] = list;
          }
          return { ...cache, chapters: held };
        }
      : mode === 'overlay'
        ? (cache) => {
            /* A chapter the edits carry has replaced its prior entry wholesale, so
               a sentence the user deleted (tombstoned) cannot come back. A prior
               chapter the edits do not carry is kept only if it is `[]` or
               excluded; any other is an intended removal (the user emptied it)
               and its key goes. */
            const kept: Record<number, SentenceOutput[]> = {};
            for (const [key, list] of Object.entries(cache.chapters)) {
              const id = Number(key);
              if (Object.hasOwn(chapters, id) || list.length === 0 || excluded.has(id))
                kept[id] = list;
            }
            return { ...cache, chapters: kept };
          }
        : remap && rebuildOnce(remap, chapters, opts.carryNoText),
  });
}

/** Rebuild the cache from manuscript-edits.json unless those edits predate the chapter list, or (overlay) carry no sentence with a numeric `chapterId`. */
export async function refreshCacheFromEdits(
  state: Pick<BookStateJson, 'manuscriptId' | 'sentencesPredateChapters'>,
  editsPath: string,
  opts: RebuildCacheOptions,
): Promise<'rebuilt' | 'cleared' | 'skipped'> {
  if (state.sentencesPredateChapters === true) {
    if ((opts.mode ?? 'overlay') === 'replace') {
      await clearAnalysisCache(state.manuscriptId);
      return 'cleared';
    }
    return 'skipped';
  }
  /* The overlay lays the edits' sentences over the cache and drops every cached take they do not
     carry, so edits with no sentence (an entry counts only when it is an object with a finite numeric
     `chapterId`, see `chapterSentencesOf`: `[]`, `[null]`, `[{}]`, `[[]]` and a string `chapterId` do not, #5437)
     would empty the cache: left alone, for every overlay caller whatever its own guard reads. */
  if ((opts.mode ?? 'overlay') === 'overlay') {
    /* A fault on this read propagates and refuses the run, as the rebuild's own read does: swallowed, it
       would read as "no sentences" and let the caller go on with edits it could not read (#5197). */
    const edits = opts.edits ?? (await readJson<EditsFile>(editsPath));
    if (chapterSentencesOf(edits).length === 0) return 'skipped';
  }
  await rebuildCacheFromEdits(state.manuscriptId, editsPath, opts);
  return 'rebuilt';
}

/** `refreshCacheFromEdits` over a book's saved edits, but only when they carry a sentence (an object with a numeric `chapterId`; `[]`, `[null]`, `[{}]` do not): with none
    the overlay would drop every cached take (generation and the subset job both guard this way). */
export async function refreshCacheFromSavedEdits(
  state: Pick<BookStateJson, 'manuscriptId' | 'sentencesPredateChapters'>,
  bookDir: string,
  opts: RebuildCacheOptions,
): Promise<'rebuilt' | 'cleared' | 'skipped' | 'no-edits'> {
  const editsPath = manuscriptEditsJsonPath(bookDir);
  const saved = opts.edits ?? (await readJson<EditsFile>(editsPath).catch(() => null));
  if (chapterSentencesOf(saved).length === 0) return 'no-edits';
  return refreshCacheFromEdits(state, editsPath, opts);
}
