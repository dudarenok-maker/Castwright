/* #6912, #6933 -- reading manuscript-edits.json when it may be hidden for a moment (a virus
   scanner, a sync program): one look that finds nothing is not proof a book has no sentences. */

import { castJsonPath } from './paths.js';
import { readEditsForHintsCheck, type EditsForCheck } from './hints-proof-io.js';
import { existsOnRecheck, onRecheck, recheckWait } from './rename-optional.js';
import { loadAnalysisCache } from '../store/analysis-cache.js';
import type { BookStateJson } from './scan.js';

/* 1 s. The server suite sets a shorter wait in test-setup.ts, on a global, as for
   ABSENT_RECHECK_MS. */
const HIDDEN_EDITS_WAIT_MS: number =
  (globalThis as { castwrightHiddenEditsWaitMs?: number }).castwrightHiddenEditsWaitMs ?? 1000;

/** #6933 -- what manuscript-edits.json holds: the lines and the two marks. */
export interface EditsContent {
  sentences?: unknown;
  mergedAwayKeys?: unknown;
  emptiedChapterIds?: unknown;
}

/** #6933 -- one analysis run's memory of the edits. While the run is registered only it writes the
    file, so an interim or final save that finds none uses this. Empty: the run saw no file. */
export interface RememberedEdits {
  content?: EditsContent;
}

/** A copy, so that a later change to the caller's rows does not reach the memory. */
export function rememberEdits(into: RememberedEdits | undefined, content: EditsContent): void {
  if (into && Array.isArray(content.sentences)) into.content = JSON.parse(JSON.stringify(content)) as EditsContent;
}

/** #6912 -- the edits, looked for twice: one miss is not proof there are none. */
export async function readEditsOnRecheck(bookDir: string): Promise<EditsForCheck> {
  const found = await onRecheck(async () => {
    const read = await readEditsForHintsCheck(bookDir);
    return read.kind === 'absent' ? null : read;
  });
  return found ?? { kind: 'absent' };
}

/** #6912 -- the edits file is not there, yet the book has sentences. Fixed and path-free. */
export class SentencesHiddenError extends Error {
  constructor() {
    super(
      "Castwright could not read this book's sentences, so nothing was changed. Try again in a moment. If it keeps happening, open the manuscript view. If it shows the lines, change who speaks one of them to save them all again, then check your latest changes. If it shows none, reload the page. If there are still none, use Re-analyse (or Retry) on every chapter in the Generate view, twice.",
    );
    this.name = 'SentencesHiddenError';
  }
}

/** #6912 -- two looks cannot outlast a long hide, so a sign decides whether an absent edits file
    is a book without sentences: a confirmed cast whose cast.json is there, or an analysis cache
    that holds some (or that reached Confirm). A cast.json or a cache that cannot be read counts.
    `castConfirmed` alone is no sign: a 1.18.0 backup restores it with no cast and no sentences. */
export async function hasSentencesToLose(
  bookDir: string,
  state: Pick<BookStateJson, 'manuscriptId' | 'castConfirmed'>,
): Promise<boolean> {
  return (
    (state.castConfirmed === true && (await existsOnRecheck(castJsonPath(bookDir)))) ||
    (await onRecheck(async () => {
      try {
        const cache = await loadAnalysisCache(state.manuscriptId);
        return cache.confirmReached === true || Object.values(cache.chapters).some((list) => list.length > 0);
      } catch (err) {
        console.warn('[chapters-restructure] the analysis cache could not be read:', err);
        return true;
      }
    }))
  );
}

/** #6933 -- the edits, waited for: when the book has the sign, look again until the file is back
    or the wait is over. A book without the sign is not waited for. The caller holds no lock. */
export async function readEditsPatiently(
  bookDir: string,
  state: Pick<BookStateJson, 'manuscriptId' | 'castConfirmed'>,
): Promise<EditsForCheck> {
  let read = await readEditsForHintsCheck(bookDir);
  if (read.kind !== 'absent' || !(await hasSentencesToLose(bookDir, state))) return read;
  const until = Date.now() + HIDDEN_EDITS_WAIT_MS;
  while (read.kind === 'absent' && Date.now() < until) {
    await recheckWait();
    read = await readEditsForHintsCheck(bookDir);
  }
  return read;
}
