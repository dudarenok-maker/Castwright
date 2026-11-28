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
   manuscript-edits.json carries through the remap. chapterCast /
   stage1 / castDurations / failedChapterIds are carried forward
   unchanged from any prior cache — generation doesn't read them, but
   keeping them avoids dropping observed-rate samples that the analyzer
   uses on resume. The one exception is a failure record (`failedChapterIds`
   / `failedChapterErrors`) at a chapter id that receives a carried no-text
   `[]` take (#3507): those maps stay keyed by pre-restructure ids, so the
   record belonged to another chapter and is dropped rather than shadowing it.

   Plan 287 spec 2.2 — two modes. `'overlay'` (the default) lays the edits
   over the prior chapters map instead of replacing it: the edits carry no
   `[]` take (a chapter with no sentences contributes no rows) and no excluded
   chapter, so replacing the map deleted those keys, and a chapter's own key is
   what makes it "analysed" (`hasCurrentTake`). Overlay never changes the
   pending set, the failure records, `takesPersisted` or `confirmReached`.
   `'replace'` is today's behaviour, for restructure, which renumbers ids.

   Plan 290 (#3837) — `refreshCacheFromEdits` is the entry point the four
   callers use: while state.json carries the stale-evidence marker
   (`sentencesPredateChapters`), the edits are keyed to an older chapter list,
   so a restructure (`'replace'`) clears the cache and the overlay callers leave
   it untouched rather than re-seed it with stale takes. */

import type { SentenceOutput } from '../handoff/schemas.js';
import type { BookStateJson } from '../workspace/scan.js';
import { readJson } from '../workspace/state-io.js';
import {
  ANALYSIS_CACHE_VERSION,
  clearAnalysisCache,
  loadAnalysisCache,
  mutateAnalysisCache,
  noTextCarryTargets,
} from './analysis-cache.js';

interface EditsFile {
  sentences?: SentenceOutput[];
}

export interface RebuildCacheOptions {
  /** Default `'overlay'`. */
  mode?: 'overlay' | 'replace';
  /** Overlay only: the chapters excluded in state.json, whose prior take is
      kept although the edits do not carry it. */
  excludedChapterIds?: readonly number[];
  /** Replace only: a restructure's old chapter id -> new chapter id map. A no-text chapter keeps
      its `[]` take under its new id (#3507); the edits never carry one. */
  carryNoText?: Record<number, number>;
}

export async function rebuildCacheFromEdits(
  manuscriptId: string,
  editsPath: string,
  opts: RebuildCacheOptions = {},
): Promise<void> {
  const mode = opts.mode ?? 'overlay';
  const edits = await readJson<EditsFile>(editsPath);
  const sentences = edits?.sentences ?? [];
  if (sentences.length === 0 && mode === 'replace') {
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
  const chapters: Record<number, SentenceOutput[]> = {};
  for (const s of sentences) {
    (chapters[s.chapterId] ??= []).push(s);
  }
  for (const list of Object.values(chapters)) {
    list.sort((a, b) => a.id - b.id);
  }
  /* One atomic op (#4031): the prior is read inside it, so a concurrent write
     cannot be lost between a load and a save. A file this op creates is stamped
     v2 (it holds cast-of-record ids only); a loaded cache keeps its own version. */
  const excluded = new Set(opts.excludedChapterIds ?? []);
  await mutateAnalysisCache(manuscriptId, {
    chapters,
    chaptersMode: mode === 'overlay' ? 'merge' : 'replace',
    ...(mode === 'replace' && opts.carryNoText ? { carryNoText: opts.carryNoText } : {}),
    createIfAbsent: true,
    versionIfCreated: ANALYSIS_CACHE_VERSION,
    transform:
      mode === 'overlay'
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
        : undefined,
  });
}

/** Rebuild the cache from manuscript-edits.json unless those edits predate the chapter list. */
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
  await rebuildCacheFromEdits(state.manuscriptId, editsPath, opts);
  return 'rebuilt';
}
