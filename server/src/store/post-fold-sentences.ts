/* srv-50 — shared post-fold sentence loader. Extracted byte-for-byte from the
   duplicate copies that fs-58 deliberately kept in annotate-emotion.ts and
   script-review.ts (to avoid cross-route coupling at build time). Hoisting it
   here means the two routes can't silently drift if one ever gets a
   reconciliation bugfix. Behaviour is identical to the originals. */

import { manuscriptEditsJsonPath } from '../workspace/paths.js';
import { readJson } from '../workspace/state-io.js';
import { loadAnalysisCache } from './analysis-cache.js';
import type { SentenceOutput } from '../handoff/schemas.js';

const spoken = (text: unknown): string =>
  String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
const times = (text: string, part: string): number => text.split(part).length - 1;
const joined = (lines: readonly { text?: unknown }[]): string =>
  spoken(lines.map((s) => s?.text).join(' '));

function byChapter<S extends { chapterId?: unknown }>(lines: readonly S[]): Map<unknown, S[]> {
  const chapters = new Map<unknown, S[]>();
  for (const s of lines) {
    const own = chapters.get(s?.chapterId);
    if (own) own.push(s);
    else chapters.set(s?.chapterId, [s]);
  }
  return chapters;
}

/* The saved lines without those an earlier analysis left behind. The one rule of both readers,
   GET /state and the loader below. A line stays when its id is in the cache, or above the
   highest cached id of the chapters in the edits (a new piece of a split line). #7044 -- a
   chapter with no line in the edits sets no limit: the page cannot number above it.

   #7092 -- a line above the highest cached id of its OWN chapter stays too, unless the chapter
   already has its text: an older piece of a split line can lie below a newer one in another
   chapter. "Already has" is as often as the chapter's take says it, so a short line the book
   repeats is not taken for a copy. */
export function withoutOutdatedLines<
  S extends { id?: unknown; chapterId?: unknown; text?: unknown },
>(saved: readonly S[], cached: readonly SentenceOutput[]): S[] {
  const cacheIds = new Set<unknown>(cached.map((s) => s.id));
  const inEdits = new Set(saved.map((s) => s?.chapterId));
  const highest = (lines: readonly SentenceOutput[]): number =>
    lines.reduce((max, s) => (s.id > max ? s.id : max), 0);
  const maxCacheId = highest(cached.filter((s) => inEdits.has(s.chapterId)));
  const keep = new Set(
    saved.filter((s) => typeof s?.id !== 'number' || cacheIds.has(s.id) || s.id > maxCacheId),
  );
  const takes = byChapter(cached);
  for (const [chapterId, lines] of byChapter(saved)) {
    const take = takes.get(chapterId) ?? [];
    const limit = highest(take);
    const takeText = joined(take);
    const held = (): string => joined(lines.filter((k) => keep.has(k)));
    let heldText = held();
    for (const s of lines) {
      if (keep.has(s)) continue;
      const text = spoken(s.text);
      if (!text || (s.id as number) <= limit) continue;
      const has = times(heldText, text);
      if (has > 0 && has >= times(takeText, text)) continue;
      keep.add(s);
      heldText = held();
    }
  }
  return saved.filter((s) => keep.has(s));
}

/* Load the book's POST-FOLD attributed sentences grouped by chapter — the
   same source synth + the manuscript view use. Prefers manuscript-edits.json
   (the folded, user-edited list) when present, falling back to the analysis
   cache. */
export async function loadPostFoldSentencesByChapter(
  manuscriptId: string,
  bookDir: string,
): Promise<Map<number, SentenceOutput[]>> {
  const cache = await loadAnalysisCache(manuscriptId);
  const cachedSentences = Object.values(cache.chapters ?? {}).flat();
  const edits = await readJson<{ sentences?: SentenceOutput[] }>(manuscriptEditsJsonPath(bookDir));

  let sentences: SentenceOutput[];
  if (edits && Array.isArray(edits.sentences) && edits.sentences.length > 0) {
    sentences =
      cachedSentences.length > 0
        ? withoutOutdatedLines(edits.sentences, cachedSentences)
        : edits.sentences;
  } else {
    sentences = cachedSentences;
  }

  const byChapter = new Map<number, SentenceOutput[]>();
  for (const s of sentences) {
    if (typeof s?.chapterId !== 'number') continue;
    const bucket = byChapter.get(s.chapterId);
    if (bucket) bucket.push(s);
    else byChapter.set(s.chapterId, [s]);
  }
  return byChapter;
}
