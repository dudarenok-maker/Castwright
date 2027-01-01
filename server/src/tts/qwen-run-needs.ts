/* Which Qwen base tiers a generation RUN needs (#1393, plan 293 §2.2).

   A run's keep set is the OR of `chapterQwenTierNeeds` over P, where
   P = this POST's target chapters ∪ the chapters of THIS book that still hold a
   pending queue entry (queued | in_progress | paused | awaiting_confirm).
   A target chapter is evaluated at the REQUEST's Qwen key (the POST's own queue entry,
   by id, is never consulted for it; its other pending entries are); a pending non-target chapter is evaluated
   at its entry's stamped `modelKey` (engine and Qwen tier), or at the request's
   engine and key when unstamped (§2.6, D8; not under `nonEnglish`, below); several
   pending entries of one chapter each count. `done` / `failed` entries, other books'
   entries and chapters that are neither a target nor pending contribute nothing; a
   pending chapter with no cached sentences contributes nothing (unless its entry is
   unknown, below).

   With `nonEnglish` supplied (#4587), a pending entry's POST re-forces the cast at its own engine,
   so an entry stamped with an eligible engine is evaluated at that engine with the cast forced for
   it; an unstamped or non-eligible-stamped entry is unknown and ORs the full-cast keep in, with
   or without cached sentences. A non-eligible-stamped one also ORs in the full cast as its own POST
   forces it, at the stamp's Qwen key; an unstamped one has no engine to force at, so it keeps only
   the full-cast keep. That is intentional per #4989 (owner decision 2026-12-04): an engine or tier
   switch at dispatch may cost one model reload, accepted in exchange for the smaller VRAM footprint.

   PURE: the caller reads the queue file and the analysis cache. Reused by the
   same-book job union (#4557) and the post-score path (#4560). */

import type { SentenceOutput } from '../handoff/schemas.js';
import type { CastIdHistory } from '../store/cast-id-history.js';
import type { QueueEntry, QueueStatus } from '../workspace/queue-io.js';
import type { TtsEngine } from './index.js';
import { canonicalModelKeyForEngine, engineForModelKey, type TtsModelKey } from './model-keys.js';
import { chapterQwenTierNeeds } from './qwen-tier-needs.js';
import { nonEnglishEngineFor } from './clone-engines.js';
import { computeUsedQwenTiers } from './per-character-engine.js';
import type { CastCharacter } from './synthesise-chapter.js';

const PENDING_STATUSES: ReadonlySet<QueueStatus> = new Set<QueueStatus>([
  'queued',
  'in_progress',
  'paused',
  'awaiting_confirm',
]);

export interface RunQwenNeedsInput {
  bookId: string;
  /** This POST's target chapter ids. */
  targetChapterIds: readonly number[];
  /** This POST's own queue entry id; null/absent for a caller with none (chapter + status match). */
  ownQueueEntryId?: string | null;
  /** Entries of the (already-read) queue file; any book, any status. */
  queueEntries: readonly QueueEntry[];
  /** `analysis.chapters`: sentences by chapter id. */
  analysisChapters: Record<string, SentenceOutput[] | undefined> | Record<number, SentenceOutput[] | undefined>;
  /** Hydrated cast, after the non-English engine forcing. */
  cast: CastCharacter[];
  castIdHistory?: Pick<CastIdHistory, 'supersededBy' | 'rejected' | 'rejectedPairs'>;
  defaultEngine: TtsEngine;
  /** The request's Qwen key (`resolveForEngine('qwen').modelKey`). */
  requestQwenModelKey: TtsModelKey;
  qwenUnavailable: boolean;
  /** A non-English book's per-entry forcing inputs (#4587); absent for an English book. */
  nonEnglish?: {
    eligibleEngines: readonly TtsEngine[];
    /** The cast BEFORE the engine forcing: each character's original `ttsEngine`. */
    unforcedCast: CastCharacter[];
    /**
     * The full cast's tiers at the request's engine and Qwen key; every unknown pending entry keeps it.
     * An unstamped entry keeping only this is intentional per #4989 (owner decision 2026-12-04).
     */
    fullCastKeep: { keep06: boolean; keep17: boolean };
  };
}

/** One render of a chapter: the engine its POST defaults to and the Qwen key it runs at. */
interface ChapterRun {
  chapterId: number;
  defaultEngine: TtsEngine;
  qwenModelKey: TtsModelKey;
  /** The cast forced for this run's engine; absent, the run uses `input.cast`. */
  cast?: CastCharacter[];
}

export function computeRunQwenNeeds(input: RunQwenNeedsInput): { keep06: boolean; keep17: boolean } {
  const sentencesOf = (id: number): SentenceOutput[] =>
    (input.analysisChapters as Record<number, SentenceOutput[] | undefined>)[id] ?? [];
  const targets = new Set(input.targetChapterIds);
  const runs = new Map<string, ChapterRun>();
  /* A run with its own cast never replaces a run on `input.cast` (a target's). */
  const add = (r: ChapterRun) =>
    runs.set(`${r.chapterId}|${r.defaultEngine}|${r.qwenModelKey}|${r.cast ? 'own' : 'input'}`, r);
  let keep06 = false;
  let keep17 = false;
  for (const chapterId of targets) {
    add({ chapterId, defaultEngine: input.defaultEngine, qwenModelKey: input.requestQwenModelKey });
  }
  /* Every pending entry renders on its own POST, so a chapter with several counts once per entry
     (a re-queue at another tier needs both). A stamped entry runs at its stamp's ENGINE as well as
     its Qwen tier; an unstamped one follows the request, except under `nonEnglish` (unknown). */
  for (const e of input.queueEntries) {
    if (e.bookId !== input.bookId || !PENDING_STATUSES.has(e.status)) continue;
    /* Only this POST's own entry is skipped (by id): the target is already evaluated at the request's
       key. With no entry id, a target chapter's `in_progress` entry stands in for it (an
       accepted POST has marked its entry `in_progress` before this runs, #6598). Every other entry (a re-queue at
       another tier, even a claimed one) renders on its own POST and counts at its stamp. */
    if (input.ownQueueEntryId != null) {
      if (e.id === input.ownQueueEntryId) continue;
    } else if (targets.has(e.chapterId) && e.status === 'in_progress') continue;
    const stampEngine = e.modelKey ? engineForModelKey(e.modelKey) : undefined;
    const qwenModelKey = canonicalModelKeyForEngine(
      'qwen',
      e.modelKey ?? input.requestQwenModelKey,
    );
    if (!input.nonEnglish) {
      add({
        chapterId: e.chapterId,
        defaultEngine: stampEngine ?? input.defaultEngine,
        qwenModelKey,
      });
      continue;
    }
    const { eligibleEngines, unforcedCast, fullCastKeep } = input.nonEnglish;
    const castForcedAt = (engine: TtsEngine) =>
      unforcedCast.map((c) => ({ ...c, ttsEngine: nonEnglishEngineFor(c, eligibleEngines, engine) }));
    if (!stampEngine || !eligibleEngines.includes(stampEngine)) {
      keep06 ||= fullCastKeep.keep06;
      keep17 ||= fullCastKeep.keep17;
      /* An ineligible stamp still fixes the entry's own POST: the full cast as that POST forces it,
         at the stamp's Qwen key, so the unknown never keeps less than the entry renders at. */
      if (stampEngine) {
        const own = computeUsedQwenTiers(castForcedAt(stampEngine), stampEngine, qwenModelKey);
        keep06 ||= own.keep06;
        keep17 ||= own.keep17;
      }
      continue;
    }
    add({
      chapterId: e.chapterId,
      defaultEngine: stampEngine,
      qwenModelKey,
      cast: castForcedAt(stampEngine),
    });
  }

  for (const r of runs.values()) {
    const sentences = sentencesOf(r.chapterId);
    if (sentences.length === 0 && !targets.has(r.chapterId)) continue;
    const need = chapterQwenTierNeeds({
      sentences,
      cast: r.cast ?? input.cast,
      castIdHistory: input.castIdHistory,
      defaultEngine: r.defaultEngine,
      runQwenModelKey: r.qwenModelKey,
      qwenUnavailable: input.qwenUnavailable,
      includesTitleBeat: true,
    });
    keep06 ||= need.keep06;
    keep17 ||= need.keep17;
  }
  return { keep06, keep17 };
}
