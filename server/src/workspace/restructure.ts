/* Pure transforms for chapter restructure (merge / split / reorder).
   No I/O — the route handler is responsible for reading + writing files
   based on the result objects this module produces.

   See docs/features/archive/51-restructure-chapters.md for the design contract.

   Output shape covers four downstream layers in one pass:
   - state.chapters (slug regen + audioModelKey/audioRenderedAt clearing
     for content-changed chapters, preserved for renumbered-only)
   - in-memory ChapterHint[] (bodies + new positional ids)
   - sentences (chapterId rewritten; ids renumbered 1..N in a merged or split chapter)
   - audioOps (delete for content-changed, rename for renumbered-only)
   plus a sentence remap the route returns to the frontend so it can
   update its manuscript-slice without re-fetching the whole list. */

import { randomUUID } from 'node:crypto';
import { slug } from './paths.js';
import type { BookStateJson } from './scan.js';
import { TAKE_STATE_FIELDS } from './take-fields.js';
import type { ChapterHint } from '../store/manuscripts.js';
import { pairWithParse } from './title-align.js';

/** Shape of one row in manuscript-edits.json. Extra fields pass through
    untouched — sentences may carry confidence/startMs/endMs etc. that
    aren't structural and shouldn't be lost on a remap. */
export interface RestructureSentence {
  id: number;
  chapterId: number;
  characterId: string;
  text: string;
  [extra: string]: unknown;
}

export interface SentenceRemap {
  oldChapterId: number;
  oldSentenceId: number;
  newChapterId: number;
  newSentenceId: number;
}

/** Audio file lifecycle op the route handler applies via
    the relabel journal's groups after the structural write succeeds. */
export type AudioOp =
  | { kind: 'delete'; from: string }
  | {
      kind: 'rename';
      from: string;
      to: string;
      newChapterId: number;
      newChapterTitle: string;
    };

/** R8-7: the presence test of every audio op. A chapter has audio to move when state
    records a render (`audioRenderedAt`) OR a take is on disk under `slug` (a live take
    by §4.2's predicate, or a previous one). The set comes from the route, so the
    transforms stay pure; the default (no take on disk) keeps a unit test that never
    names one on `audioRenderedAt` alone. `slug` is where the chapter's files live NOW. */
function hasAudio(
  chapter: { audioRenderedAt?: string },
  slug: string,
  slugsWithTakes: ReadonlySet<string>,
): boolean {
  return !!chapter.audioRenderedAt || slugsWithTakes.has(slug);
}

/** The new chapter ids (before any post-process pass) that carry a take on disk through an op
    though state never recorded a render (R8-7): an old chapter with a take at its slug whose
    content the op did not change. `buildAudioOps` already moves such a chapter's files; the
    post-process passes need to know it owns them. */
function takeCarriedNewIds(
  oldChapters: BookStateJson['chapters'],
  fates: Map<number, OldChapterFate>,
  slugsWithTakes: ReadonlySet<string>,
): Set<number> {
  const ids = new Set<number>();
  for (const c of oldChapters) {
    const fate = fates.get(c.id);
    if (fate && !fate.contentChanged && hasAudio(c, c.slug, slugsWithTakes)) ids.add(fate.newId);
  }
  return ids;
}

export interface RestructureResult {
  state: BookStateJson;
  hints: ChapterHint[];
  sentences: RestructureSentence[];
  remap: SentenceRemap[];
  audioOps: AudioOp[];
  /** A merge only: the old chapter ids folded into the chapter that kept `survivorUuid`.
      `restructureIdMapByUuid` maps every one of them to it (#3507). */
  mergedSources?: { survivorUuid: string; oldIds: number[] };
  /** Non-fatal advisories surfaced to the caller: orphan-sentence
      recovery counts, empty-chapter prune counts, generic-title
      renumber counts. Empty when the operation was clean. */
  warnings: string[];
}

export interface MergeOp {
  chapterIds: number[];
  mergedTitle?: string;
}

export interface SplitOp {
  chapterId: number;
  afterSentenceId: number;
  newTitle?: string;
}

export interface ReorderOp {
  order: number[];
}

export interface ExcludeOp {
  chapterIds: number[];
  excluded: boolean;
}

export interface RenameOp {
  chapterId: number;
  title: string;
}

/** #3400 — carry the merged-away tombstones (`"chapterId:sentenceId"`) through
    a restructure. A key survives, re-keyed to its chapter's new id with the
    same sentence id, only when the op left that chapter's sentence ids
    unchanged: every remap entry from the old chapter lands in ONE new chapter
    at the same sentence id, and no other old chapter lands there too (a merge).
    Anything else (a merge/split member, a chapter that took in a stray sentence, a
    chapter with no live sentence to prove it by) has no correct new key and is dropped.
    The client mirrors this rule (src/lib/restructure-tombstones.ts). */
export function carryMergedAwayKeys(
  keys: readonly string[],
  remap: readonly SentenceRemap[],
): string[] {
  const newIdByOld = new Map<number, number | null>();
  const oldIdsByNew = new Map<number, Set<number>>();
  for (const r of remap) {
    const prior = newIdByOld.get(r.oldChapterId);
    const keeps = r.newSentenceId === r.oldSentenceId;
    newIdByOld.set(
      r.oldChapterId,
      keeps && (prior === undefined || prior === r.newChapterId) ? r.newChapterId : null,
    );
    let olds = oldIdsByNew.get(r.newChapterId);
    if (!olds) oldIdsByNew.set(r.newChapterId, (olds = new Set()));
    olds.add(r.oldChapterId);
  }
  const out: string[] = [];
  for (const key of keys) {
    const [chapter, sentence] = key.split(':');
    const newId = newIdByOld.get(Number(chapter));
    if (newId == null || oldIdsByNew.get(newId)!.size !== 1) continue;
    out.push(`${newId}:${sentence}`);
  }
  return out;
}

/** #4227 — rebuild a restructure's sentence rewrite from the pre-restructure
    sentences and `result.remap` alone, so the edits-journal replay can redo the
    `manuscript-edits.json` write after an interrupted restructure. Exact
    because `remapSentences` pushes each new sentence and its remap entry in the
    SAME loop (`{ ...s, chapterId: newChapterId, id: newSentenceId }`, with
    `oldChapterId` the id the sentence had ON DISK, an orphan's original stale
    id included, :315-337); the prune pass renumbers `chapterId` and the remap's
    `newChapterId` with one map and leaves sentence ids alone (:600-623);
    `postProcessRestructure` passes both through (:722-723); the identity
    transforms return `sentences.slice()` with an identity remap. A sentence no
    remap entry consumes is not emitted (the no-chapter drop, :258-263). A
    remap entry matching no sentence throws, naming its `chapterId:sentenceId`
    key. Pure: no I/O, the inputs are not mutated. */
export function applySentenceRemap(
  oldSentences: readonly RestructureSentence[],
  remap: readonly SentenceRemap[],
): RestructureSentence[] {
  const queues = new Map<string, RestructureSentence[]>();
  for (const s of oldSentences) {
    const key = `${s.chapterId}:${s.id}`;
    const queue = queues.get(key);
    if (queue) queue.push(s);
    else queues.set(key, [s]);
  }
  const out: RestructureSentence[] = [];
  for (const r of remap) {
    const key = `${r.oldChapterId}:${r.oldSentenceId}`;
    const s = queues.get(key)?.shift();
    if (!s) throw new Error(`applySentenceRemap: no sentence left for ${key}`);
    out.push({ ...s, chapterId: r.newChapterId, id: r.newSentenceId });
  }
  return out;
}

/* -- helpers -------------------------------------------------------- */

function chapterSlug(id: number, title: string): string {
  return `${String(id).padStart(2, '0')}-${slug(title)}`;
}

function sortById<T extends { id: number }>(arr: readonly T[]): T[] {
  return [...arr].sort((a, b) => a.id - b.id);
}

/** Plan 286 — old chapter ids whose A/B review entries no longer pair with
    the live take after a restructure: every old chapter whose slug is an
    audio op's `from`, plus every old chapter whose id now maps to a
    different slug or to no chapter at all. A rename's `newChapterId` is not
    added separately — the old chapter with that id either has its own op or
    changed slug, so it is already covered. Sorted, unique. */
export function touchedChapterIds(
  oldChapters: BookStateJson['chapters'],
  newChapters: BookStateJson['chapters'],
  audioOps: readonly AudioOp[],
): number[] {
  const touched = new Set<number>();
  const oldBySlug = new Map(oldChapters.map((c) => [c.slug, c]));
  for (const op of audioOps) {
    const old = oldBySlug.get(op.from);
    if (old) touched.add(old.id);
  }
  const newById = new Map(newChapters.map((c) => [c.id, c]));
  for (const old of oldChapters) {
    const neu = newById.get(old.id);
    if (!neu || neu.slug !== old.slug) touched.add(old.id);
  }
  return [...touched].sort((a, b) => a - b);
}

/** #3704, R6-9 (#4324) — old chapter id → new chapter id for every chapter whose pending A/B
    entry follows its chapter: each relabel-journal `stage` source whose `prevTakeId` is not null,
    whether or not its parts have landed yet (a parked `stage` still lands later), moves from the
    old chapter at `from` to the source's `newChapterId`. It reads the relabel plan, not the
    rewrite's report of what moved. Every other touched chapter's entry is dropped. */
export function pendingMovesAfterRestructure(
  oldChapters: BookStateJson['chapters'],
  stage: ReadonlyArray<{
    from: string;
    newChapterId: number;
    prevTakeId: string | null;
    parts?: readonly string[];
  }>,
): Map<number, number> {
  const moves = new Map<number, number>();
  const oldBySlug = new Map(oldChapters.map((c) => [c.slug, c]));
  for (const entry of stage) {
    /* A previous take with no segments sidecar has no take id, but its `previous.*` part is still
       staged and still moves with the chapter (#3704 R1), so the entry follows it. */
    const hasPreviousPart = entry.parts?.some((p) => p.startsWith('previous.')) ?? false;
    if (entry.prevTakeId === null && !hasPreviousPart) continue;
    const old = oldBySlug.get(entry.from);
    if (old) moves.set(old.id, entry.newChapterId);
  }
  return moves;
}

/** R6-9 (#4324) — old chapter ids whose pending entry the relabel plan drops: the chapters at
    the journal's `drop` slugs and at its `clearStalePrevious` slugs. Sorted, unique. */
export function pendingDropsFromPlan(
  oldChapters: BookStateJson['chapters'],
  slugs: readonly string[],
): number[] {
  const wanted = new Set(slugs);
  return oldChapters.filter((c) => wanted.has(c.slug)).map((c) => c.id).sort((x, y) => x - y);
}

/** #3506 — old chapter id → new chapter id, paired by chapter `uuid` (the identity a
    restructure carries). An old chapter with no uuid, or whose uuid no new chapter
    holds (merged away, pruned), gets no entry. */
export function chapterIdMapByUuid(
  oldChapters: BookStateJson['chapters'],
  newChapters: BookStateJson['chapters'],
): Map<number, number> {
  const newIdByUuid = new Map<string, number>();
  for (const c of newChapters) {
    if (c.uuid) newIdByUuid.set(c.uuid, c.id);
  }
  const idMap = new Map<number, number>();
  for (const old of oldChapters) {
    const newId = old.uuid ? newIdByUuid.get(old.uuid) : undefined;
    if (newId !== undefined) idMap.set(old.id, newId);
  }
  return idMap;
}

/** #3704 — the slugs whose `.previous.*` take must be cleared before a restructure's renames
    land: every slug a chapter newly occupies without its own take arriving. A rendered chapter
    with no rename op keeps its slug and its own take, so it is skipped; a rename target is
    cleared (its own take is staged at a temp slug by then); an UNRENDERED chapter has no op and
    no take of its own, so any `.previous.*` at its slug is a stale orphan it would otherwise
    inherit (and a boot fsck would promote) — unless the same chapter (by uuid) already held that
    slug, in which case whatever is there is its own take (a stamp-less chapter, e.g. one a backup
    restore stripped whose segments file is gone so nothing can re-stamp it, still owns it). Sorted, unique. */
export function staleTakeClearSlugs(
  newChapters: BookStateJson['chapters'],
  audioOps: readonly AudioOp[],
  oldChapters: BookStateJson['chapters'],
): string[] {
  const renameTargets = new Set(audioOps.filter((op) => op.kind === 'rename').map((op) => (op as { to: string }).to));
  const slugs = new Set(renameTargets);
  const heldBefore = new Set(oldChapters.filter((c) => c.uuid).map((c) => `${c.uuid}|${c.slug}`));
  for (const c of newChapters) {
    if (c.audioRenderedAt) continue;
    if (c.uuid && heldBefore.has(`${c.uuid}|${c.slug}`)) continue;
    slugs.add(c.slug);
  }
  return [...slugs].sort();
}

/** Map each surviving old chapter id to its new id (one-to-one or
    many-to-one for merge). Chapters that vanished entirely (merged
    INTO another id) still appear in the map but pointed at the
    survivor — callers can use that to attribute their audio to the
    right delete op. */
interface OldChapterFate {
  oldId: number;
  newId: number;
  contentChanged: boolean;
  /** For split: the last sentence of the first half. The sentences stored after it
      move to the second half, whatever their ids (#7092). */
  splitAfter?: RestructureSentence;
  /** For split's second half: the new chapter id for the sentences after `splitAfter`. */
  splitSecondHalfNewId?: number;
}

/** Build the new sentence list + remap from old sentences + a fate map.
    Each new chapter holds its sentences in the order they are stored, never
    in id order: a piece of a line the user split has the book's highest id
    + 1 and stands right after the line (#7092). Merge folds multiple old
    chapters' sentences into one new chapter, in the order the merged
    chapters appeared.

    The sentences of a merged or split chapter are numbered 1..N. A chapter
    whose content is unchanged keeps its ids, gaps included: its rendered
    audio names each sentence by its id, and nothing rewrites that. Only a
    re-attached orphan or a repeated id makes it count again.

    Orphan handling: sentences whose `chapterId` is not present in
    `oldChapterIdOrder` (stale data from a prior corrupt restructure)
    are recovered by re-attaching to the nearest preceding surviving
    chapter (lowest known id ≤ orphan's chapterId; falls back to the
    smallest known id when no preceding survivor exists). This replaces
    the previous silent-skip behaviour that caused intermittent data
    loss visible as empty end-of-list chapters after sequential merges. */
function remapSentences(
  oldSentences: readonly RestructureSentence[],
  fates: Map<number, OldChapterFate>,
  /** Order of old chapter ids in which to assign sentence-ids inside any
      merged new chapter. Merge wants them concatenated in original
      narrative order. */
  oldChapterIdOrder: readonly number[],
): { sentences: RestructureSentence[]; remap: SentenceRemap[]; warnings: string[] } {
  const warnings: string[] = [];
  const knownIds = new Set(oldChapterIdOrder);
  const sortedKnownIds = [...knownIds].sort((a, b) => a - b);

  // First pass: re-attach orphans (sentences whose chapterId is not in
  // oldChapterIdOrder) onto the nearest preceding surviving chapter.
  // The original chapter id is tracked separately so the emitted remap
  // can still answer the frontend's `(originalOldChapterId, oldSentenceId)`
  // lookup — otherwise the frontend reducer would itself drop the orphan
  // a second time.
  const recoveredSentences: RestructureSentence[] = [];
  const originalChapterIdOf = new Map<RestructureSentence, number>();
  let orphanCount = 0;
  for (const s of oldSentences) {
    if (knownIds.has(s.chapterId)) {
      recoveredSentences.push(s);
      continue;
    }
    if (sortedKnownIds.length === 0) {
      // No chapters at all to attach to — drop with warning. Should be
      // unreachable in practice (a book without chapters has no sentences
      // either) but defensive.
      orphanCount++;
      continue;
    }
    let attachToOldId = sortedKnownIds[0];
    for (const knownId of sortedKnownIds) {
      if (knownId <= s.chapterId) attachToOldId = knownId;
      else break;
    }
    const reattached: RestructureSentence = { ...s, chapterId: attachToOldId };
    recoveredSentences.push(reattached);
    originalChapterIdOf.set(reattached, s.chapterId);
    orphanCount++;
  }
  if (orphanCount > 0) {
    const msg = `Recovered ${orphanCount} orphaned sentence${orphanCount === 1 ? '' : 's'} attached to chapters not present in the current structure.`;
    warnings.push(msg);
    console.warn(`[restructure] ${msg}`);
  }

  // Group sentences by newChapterId, in the right order.
  const groupedByNewId = new Map<number, RestructureSentence[]>();

  for (const oldChapterId of oldChapterIdOrder) {
    const fate = fates.get(oldChapterId);
    if (!fate) continue;
    let destNewId = fate.newId;

    for (const s of recoveredSentences) {
      if (s.chapterId !== oldChapterId) continue;
      let bucket = groupedByNewId.get(destNewId);
      if (!bucket) {
        bucket = [];
        groupedByNewId.set(destNewId, bucket);
      }
      bucket.push(s);
      // Split case: sentences past the pivot go to the second half
      if (s === fate.splitAfter && fate.splitSecondHalfNewId !== undefined) {
        destNewId = fate.splitSecondHalfNewId;
      }
    }
  }

  const newSentences: RestructureSentence[] = [];
  const remap: SentenceRemap[] = [];

  // Emit new sentences ordered by new chapter id, then by stored order
  const newChapterIdsSorted = [...groupedByNewId.keys()].sort((a, b) => a - b);
  for (const newChapterId of newChapterIdsSorted) {
    const bucket = groupedByNewId.get(newChapterId)!;
    const keepsIds =
      new Set(bucket.map((s) => s.id)).size === bucket.length &&
      bucket.every((s) => !fates.get(s.chapterId)!.contentChanged && !originalChapterIdOf.has(s));
    for (const [i, s] of bucket.entries()) {
      const newSentenceId = keepsIds ? s.id : i + 1;
      const remapped: RestructureSentence = {
        ...s,
        chapterId: newChapterId,
        id: newSentenceId,
      };
      newSentences.push(remapped);
      // For recovered orphans, surface the ORIGINAL stale chapter id in
      // the remap so the frontend's `(oldChapterId, oldSentenceId)` lookup
      // resolves. For non-orphans, the original equals s.chapterId.
      const originalOldChapterId = originalChapterIdOf.get(s) ?? s.chapterId;
      remap.push({
        oldChapterId: originalOldChapterId,
        oldSentenceId: s.id,
        newChapterId,
        newSentenceId,
      });
    }
  }

  return { sentences: newSentences, remap, warnings };
}

/** Build the new state.chapters from the new hints + the old state, with
    per-chapter audio metadata behaviour:
    - content-changed chapters: drop audioModelKey + audioRenderedAt
    - renumbered-only chapters: preserve them (the file will be renamed,
      content still valid)
    Excluded flag and duration carry through. So do the other per-chapter
    fields (#3400): `audioEngines`, `audioQa` and the last-failure record
    describe the audio file, so they follow `audioModelKey` (carried only for a
    renumbered-only chapter); `held` is the user's queue choice, not a property
    of the audio, so it carries for every chapter that has a source. A chapter
    built from several sources (merge) or the second half of a split is held
    when ANY source was held — the conservative choice: a wrongly-held chapter
    is one click ("Generate this chapter") from queued, while a wrongly-queued
    one burns a GPU render the user opted out of. */
function buildNewStateChapters(
  oldState: BookStateJson,
  newHints: readonly ChapterHint[],
  fates: Map<number, OldChapterFate>,
): BookStateJson['chapters'] {
  // newId → primary old chapter (the one we inherit audio metadata from)
  // For merge: multiple old chapters map to one new id. Pick the first
  // (in original narrative order) as the inheritor — but it's marked
  // contentChanged anyway so we'll drop audio metadata.
  const primaryOldByNewId = new Map<number, number>();
  for (const [oldId, fate] of fates) {
    if (!primaryOldByNewId.has(fate.newId)) {
      primaryOldByNewId.set(fate.newId, oldId);
    }
  }

  return newHints.map((hint) => {
    const newId = hint.id;
    const primaryOldId = primaryOldByNewId.get(newId);
    const oldChapter = primaryOldId !== undefined
      ? oldState.chapters.find((c) => c.id === primaryOldId)
      : undefined;
    const fate = primaryOldId !== undefined ? fates.get(primaryOldId) : undefined;

    const newSlug = chapterSlug(newId, hint.title);
    const base: BookStateJson['chapters'][number] = {
      id: newId,
      title: hint.title,
      slug: newSlug,
      /* srv-35 — uuid is identity, carried from the primary old chapter
         (reorder: the moved chapter; merge: the first/survivor member).
         A new chapter with no old inheritor — the SECOND half of a split,
         which has no primaryOldByNewId entry — mints a fresh uuid. This is
         independent of `contentChanged`: re-recording audio doesn't change
         which chapter this is. */
      uuid: oldChapter?.uuid ?? randomUUID(),
    };
    if (hint.excluded) base.excluded = true;
    const anySourceHeld = [...fates.values()].some(
      (f) =>
        (f.newId === newId || f.splitSecondHalfNewId === newId) &&
        oldState.chapters.find((c) => c.id === f.oldId)?.held,
    );
    if (anySourceHeld) base.held = true;

    // The title source follows the primary old chapter regardless of
    // `contentChanged`: `hint.title` is that chapter's title (merge without
    // an explicit title takes its first member's), so an app-made title
    // stays app-made and a manuscript heading stays a manuscript heading.
    // The second half of a split has no primary old chapter → no flag.
    if (oldChapter?.titleSynthesized) base.titleSynthesized = true;

    const contentChanged = fate?.contentChanged ?? true;
    // The take-state carry is a rule over TAKE_STATE_FIELDS (spec §4.3):
    // `duration` always; every other member only when the content is unchanged.
    if (oldChapter) {
      for (const key of TAKE_STATE_FIELDS) {
        if (key !== 'duration' && contentChanged) continue;
        if (oldChapter[key]) (base as Record<string, unknown>)[key] = oldChapter[key];
      }
    }
    if (!contentChanged && oldChapter) {
      // Preserve audio metadata — file will be renamed, content valid
      if (oldChapter.generationState) base.generationState = oldChapter.generationState;
      if (oldChapter.generationError) base.generationError = oldChapter.generationError;
      if (oldChapter.generationErrorCode) base.generationErrorCode = oldChapter.generationErrorCode;
      if (oldChapter.generationRemediation) {
        base.generationRemediation = oldChapter.generationRemediation;
      }
      // Preserve the user's rename override — title carried verbatim
      // from old chapter via `hint.title` above, so the override is
      // still meaningful and the refresh-titles passes must continue
      // to skip it after the renumber.
      if (oldChapter.titleOverridden) base.titleOverridden = true;
    }
    return base;
  });
}

/** Build the audio op list. For each OLD chapter that had audio on disk,
    decide: keep (no-op), rename, or delete. */
function buildAudioOps(
  oldStateChapters: BookStateJson['chapters'],
  newStateChapters: BookStateJson['chapters'],
  fates: Map<number, OldChapterFate>,
  slugsWithTakes: ReadonlySet<string>,
): AudioOp[] {
  const audioOps: AudioOp[] = [];
  const newById = new Map(newStateChapters.map((c) => [c.id, c]));

  for (const oldChapter of oldStateChapters) {
    if (!hasAudio(oldChapter, oldChapter.slug, slugsWithTakes)) continue; // never had audio → nothing to do
    const fate = fates.get(oldChapter.id);
    if (!fate) {
      // Old chapter has no fate → treat as deleted (defensive; shouldn't happen)
      audioOps.push({ kind: 'delete', from: oldChapter.slug });
      continue;
    }
    if (fate.contentChanged) {
      audioOps.push({ kind: 'delete', from: oldChapter.slug });
      continue;
    }
    const newChapter = newById.get(fate.newId);
    if (!newChapter) {
      audioOps.push({ kind: 'delete', from: oldChapter.slug });
      continue;
    }
    if (newChapter.slug !== oldChapter.slug) {
      audioOps.push({
        kind: 'rename',
        from: oldChapter.slug,
        to: newChapter.slug,
        newChapterId: newChapter.id,
        newChapterTitle: newChapter.title,
      });
    }
    // else: slug unchanged + content unchanged → no op
  }

  return audioOps;
}

/* -- post-process passes ------------------------------------------ */

/* Shape of a "Chapter N" title (bare or with subtitle). Only chapters the
   app itself titled (`titleSynthesized: true`) are ever renumbered; the
   regex is the second gate, extracting the optional subtitle in group 2
   for round-tripping. A chapter without the flag — a manuscript heading,
   a user title, or any legacy chapter — is preserved verbatim even when
   its title looks generic. */
export const GENERIC_TITLE_RE = /^Chapter\s+\d+(\s*[—\-:]\s*(.+))?$/;

/** A user-supplied title is never app-made: mark it overridden and drop
    `titleSynthesized` so no later restructure renumbers it. */
function withExplicitTitle(
  c: BookStateJson['chapters'][number],
): BookStateJson['chapters'][number] {
  const { titleSynthesized: _drop, ...rest } = c;
  return { ...rest, titleOverridden: true };
}

/** Backfill `titleSynthesized` on chapters of a book imported before the flag
    existed (#3628). A chapter with NO `titleSynthesized` key is flagged only
    when the book's chapter count equals the current parse's, its stored title
    equals the parse's title at the same position, the parse marks that
    position app-made, and it is not `titleOverridden`. A chapter that already
    has the key (including `false`) is never touched. Returns `state` itself
    when nothing changes. */
export function backfillTitleSynthesized(
  state: BookStateJson,
  parsedTitles: readonly string[],
  parsedTitleSynthesized: readonly boolean[],
): BookStateJson {
  if (parsedTitles.length !== state.chapters.length) return state;
  let changed = false;
  const chapters = state.chapters.map((c, i) => {
    if (Object.hasOwn(c, 'titleSynthesized') || c.titleOverridden) return c;
    if (c.title !== parsedTitles[i] || parsedTitleSynthesized[i] !== true) return c;
    changed = true;
    return { ...c, titleSynthesized: true };
  });
  return changed ? { ...state, chapters } : state;
}
function renumberGenericTitlesInChapters(
  chapters: BookStateJson['chapters'],
): { chapters: BookStateJson['chapters']; renumbered: number } {
  let renumbered = 0;
  const next = chapters.map((ch) => {
    if (ch.titleSynthesized !== true) return ch; // manuscript/user title — preserve
    const match = GENERIC_TITLE_RE.exec(ch.title.trim());
    if (!match) return ch;
    const subtitle = match[2]?.trim();
    const newTitle = subtitle ? `Chapter ${ch.id} — ${subtitle}` : `Chapter ${ch.id}`;
    if (newTitle === ch.title) return ch;
    renumbered++;
    return { ...ch, title: newTitle, slug: chapterSlug(ch.id, newTitle) };
  });
  return { chapters: next, renumbered };
}

/** True when a hint body carries no text: blank, whitespace-only, or just the
    chapter's own heading (optionally `#`-prefixed) repeated as the only line. */
function isBodyEmpty(body: string, title: string): boolean {
  const norm = (x: string) => x.replace(/^[#\s]+/, '').trim().toLowerCase();
  const heading = norm(title);
  return body
    .split(/\r?\n/)
    .map(norm)
    .every((line) => line === '' || line === heading);
}

/* Drop chapters with zero attached sentences, renumber survivors 1..N,
   and propagate the remap / audioOps / hints accordingly.

   This is the structural cleanup pass that resolves the user-reported
   "empty rows at the end of the list" symptom — those rows had stale
   parser state from a previous import path or orphaned sentences that
   were dropped silently by the pre-fix remapSentences. Zero sentences alone
   does NOT mean "no content" (a never-analysed chapter has none), hence the
   body check below.

   Only a chapter with no manuscript text is pruned (#3783): zero sentences
   AND an empty body in `result.hints` (see `isBodyEmpty`). A never-analysed
   chapter has zero sentences but real text, and pruning it would delete that
   text and renumber its neighbours. A chapter with no hint entry is kept —
   its text can't be judged, so the rule fails safe. Excluded chapters are
   not pruned either — preserving the soft-hide invariant. */
function pruneEmptyChaptersInResult(result: RestructureResult): {
  result: RestructureResult;
  /** pre-prune chapter id → post-prune id; absent = pruned. Identity when nothing pruned. */
  idRemap: Map<number, number> | null;
} {
  // Pre-analysis books have NO sentences at all — every chapter would
  // look "empty" by our metric. Skip the pass entirely in that case so
  // we don't collapse a freshly imported book down to zero chapters.
  // The empty-chapter symptom only matters post-analysis when SOME
  // chapters have content and others don't.
  if (result.sentences.length === 0) return { result, idRemap: null };

  const sentenceCountByChapter = new Map<number, number>();
  for (const s of result.sentences) {
    sentenceCountByChapter.set(s.chapterId, (sentenceCountByChapter.get(s.chapterId) ?? 0) + 1);
  }

  const hintById = new Map(result.hints.map((h) => [h.id, h]));
  const pruned = result.state.chapters.filter((c) => {
    if (c.excluded || (sentenceCountByChapter.get(c.id) ?? 0) !== 0) return false;
    const hint = hintById.get(c.id);
    return hint !== undefined && isBodyEmpty(hint.body, c.title);
  });
  if (pruned.length === 0) return { result, idRemap: null };

  const survivors = result.state.chapters.filter((c) => !pruned.includes(c));

  // oldId → newId across the prune renumber
  const idRemap = new Map<number, number>();
  survivors.forEach((c, i) => idRemap.set(c.id, i + 1));

  const renumberedChapters: BookStateJson['chapters'] = survivors.map((c, i) => {
    const newId = i + 1;
    if (c.id === newId) return c;
    return { ...c, id: newId, slug: chapterSlug(newId, c.title) };
  });

  const renumberedHints: ChapterHint[] = result.hints
    .filter((h) => idRemap.has(h.id))
    .map((h) => ({ ...h, id: idRemap.get(h.id)! }));

  const renumberedSentences: RestructureSentence[] = result.sentences.map((s) => {
    const newChapterId = idRemap.get(s.chapterId);
    if (newChapterId === undefined) {
      // Survivor sentence whose chapter was pruned — impossible because
      // we only prune chapters with zero sentences. Defensive throw.
      throw new Error(
        `[restructure] prune-pass invariant violated: sentence in chapter ${s.chapterId} but chapter was pruned.`,
      );
    }
    return { ...s, chapterId: newChapterId };
  });

  // Update the remap's newChapterId for every entry. Survivor entries
  // get the new id; any entry pointing to a pruned chapter is unreachable
  // because pruned chapters have no sentences (and therefore no remap
  // entries).
  const updatedRemap: SentenceRemap[] = result.remap.map((r) => {
    const newChapterId = idRemap.get(r.newChapterId);
    if (newChapterId === undefined) {
      // Defensive: should not happen — see invariant above.
      return r;
    }
    return { ...r, newChapterId };
  });

  const msg = `Removed ${pruned.length} empty chapter${pruned.length === 1 ? '' : 's'} (${pruned
    .map((c) => c.title)
    .slice(0, 3)
    .join(', ')}${pruned.length > 3 ? ', …' : ''}).`;
  console.warn(`[restructure] ${msg}`);

  return {
    result: {
      state: { ...result.state, chapters: renumberedChapters },
      hints: renumberedHints,
      sentences: renumberedSentences,
      remap: updatedRemap,
      // Stale after the renumber — postProcessRestructure re-derives the audio
      // ops from the final slugs using `idRemap`.
      audioOps: result.audioOps,
      ...(result.mergedSources ? { mergedSources: result.mergedSources } : {}),
      warnings: [...result.warnings, msg],
    },
    idRemap,
  };
}

/* Combined post-process: prune empties → renumber app-made generic titles.
   Order matters: pruning may shift ids, after which app-made titles must
   re-derive against the new ids. Renumbering also recomputes slugs for
   any title that changed.

   The audio ops are re-derived from the FINAL slugs after both passes
   (#3400): a chapter whose slug moved only in a pass has no op from the
   caller, yet its files must follow it. Only chapters flagged
   `titleSynthesized` are renumbered — an explicit title (rename, merge
   `mergedTitle`) clears the flag — so a user-chosen title is never rewritten. */
function postProcessRestructure(
  result: RestructureResult,
  takeCarriedIds: ReadonlySet<number>,
): RestructureResult {
  const { result: pruned, idRemap } = pruneEmptyChaptersInResult(result);
  const titled = renumberGenericTitlesInChapters(pruned.state.chapters);
  if (titled.renumbered === 0 && idRemap === null) return pruned;

  // Re-derive the audio ops from the FINAL slugs (#3400). The ops the
  // caller built only know the pre-pass slugs; the prune renumber and the
  // generic-title retitle can move a chapter's slug further, and a chapter
  // whose slug changed ONLY there had no rename op at all — its files were
  // orphaned at the old slug. A chapter whose audio metadata survived
  // (audioRenderedAt) keeps its files: rename them from where they live now
  // (the caller's rename `from`, else the pre-pass slug — a chapter with no
  // op has an unchanged slug) to the final slug. Deletes pass through; a
  // pruned chapter's audio is deleted from where it lives, not from its
  // renumbered slug.
  const finalById = new Map(titled.chapters.map((c) => [c.id, c]));
  const renameFromByPreId = new Map<number, string>();
  for (const op of result.audioOps) {
    if (op.kind === 'rename') renameFromByPreId.set(op.newChapterId, op.from);
  }
  const deletes = result.audioOps.filter((op) => op.kind === 'delete');
  const renames: AudioOp[] = [];
  for (const pre of result.state.chapters) {
    /* Audio to move: a render state kept (`audioRenderedAt`), or a take on disk the chapter
       carried through the op (`takeCarriedIds`, R8-7). A merged chapter's `audioRenderedAt` is
       cleared with its content, so a take at the slug it was built over is not its own. */
    if (!pre.audioRenderedAt && !takeCarriedIds.has(pre.id)) continue;
    const origSlug = renameFromByPreId.get(pre.id) ?? pre.slug;
    const finalId = idRemap ? idRemap.get(pre.id) : pre.id;
    const fin = finalId === undefined ? undefined : finalById.get(finalId);
    if (!fin) {
      // Pruned. A pre-existing rename op for it already degraded to a delete
      // of its `from`; a no-op chapter has none, so add it (deduped below).
      deletes.push({ kind: 'delete', from: origSlug });
      continue;
    }
    if (fin.slug !== origSlug) {
      renames.push({
        kind: 'rename',
        from: origSlug,
        to: fin.slug,
        newChapterId: fin.id,
        newChapterTitle: fin.title,
      });
    }
  }
  const seenDeletes = new Set<string>();
  const adjustedAudioOps: AudioOp[] = [
    ...deletes.filter((op) => {
      if (seenDeletes.has(op.from)) return false;
      seenDeletes.add(op.from);
      return true;
    }),
    ...renames,
  ];

  if (titled.renumbered === 0) return { ...pruned, audioOps: adjustedAudioOps };

  const msg = `Renumbered ${titled.renumbered} auto-generated chapter title${titled.renumbered === 1 ? '' : 's'} against new positions.`;
  console.warn(`[restructure] ${msg}`);

  return {
    state: { ...pruned.state, chapters: titled.chapters },
    // Hints get the renumbered titles too, so the in-memory manuscript record
    // agrees with state.json (same shape as applyRefreshTitles).
    hints: pruned.hints.map((h) => {
      const ch = finalById.get(h.id);
      return ch ? { ...h, title: ch.title } : h;
    }),
    sentences: pruned.sentences,
    remap: pruned.remap,
    audioOps: adjustedAudioOps,
    ...(pruned.mergedSources ? { mergedSources: pruned.mergedSources } : {}),
    warnings: [...pruned.warnings, msg],
  };
}

/* -- hints/state pairing (#3791) ------------------------------------ */

/** Thrown by the operations that rebuild `state.chapters` from the hints when
    the two do not pair one-to-one. The route answers it with a curated 409. */
export class HintsOutOfSyncError extends Error {
  readonly code = 'hints_out_of_sync';
  constructor() {
    super(
      "This book's chapter list is out of date with its manuscript. Re-parse it from the book's menu in the Library to fix this — re-parsing discards its analysis, cast and audio.",
    );
    this.name = 'HintsOutOfSyncError';
  }
}

/** #5145 -- the sentence check refused a chapter whose saved sentences are in NO chapter of the
    book (`alt === 0`): saved analysis text that is not from this book. The chapters did not shift,
    so re-parsing is the wrong advice. Re-analysing that chapter replaces its sentences (the
    chapter-subset start lets it through when the request includes any mismatched chapter; the
    wording is the product's own: the Generate screen's "Re-analyse"); Start fresh also rebuilds it
    but redoes every chapter's sentences and un-confirms the book (`castConfirmed: false`).
    Answered with the same 409 status as HintsOutOfSyncError and `{ error, code, chapterId }`: the
    client puts the sentence on that chapter's row, where the Re-analyse control is. */
export class ChapterAnalysisMismatchError extends Error {
  readonly code = 'chapter_analysis_mismatch';
  constructor(
    readonly chapterId: number,
    chapterTitle: string,
  ) {
    super(
      `The saved analysis of chapter ${chapterId} ("${chapterTitle}") does not match its text. Re-analyse that chapter from the Generate screen to rebuild it. Start fresh also rebuilds it, but it redoes every chapter's sentences and sends the book back to Confirm. There is no need to re-parse the book.`,
    );
    this.name = 'ChapterAnalysisMismatchError';
  }
}

/** The 409 body for either hints refusal: `chapterId` only on `chapter_analysis_mismatch` (#5145). */
export function hintsRefusalBody(e: HintsOutOfSyncError | ChapterAnalysisMismatchError): {
  error: string;
  code: string;
  chapterId?: number;
} {
  return e instanceof ChapterAnalysisMismatchError
    ? { error: e.message, code: e.code, chapterId: e.chapterId }
    : { error: e.message, code: e.code };
}

/** Whether a fresh parse's titles agree with state.json's, position by position.
    Exact comparison, like `backfillTitleSynthesized`: state titles come from the
    parse verbatim (import, re-parse, title refresh). Two kinds of position are
    skipped because their title is not evidence of which chapter it is: a
    `titleOverridden` chapter (the user's own wording) and one the parser made up
    (`null` in the parse: "Chapter N" renumbers with position). A state title that
    is app-made is NOT skipped: reorder renumbers it, so skipping it let a swap
    between an app-titled and a heading chapter through, and on a book never
    restructured the parse is `null` at that position anyway. The blind spot is a
    reorder that only permutes app-titled chapters among themselves.

    Since #3837 (plan 290) this is the restructure seam's fallback rule, applied
    by `routes/chapters-restructure.ts` when the sentence check cannot run (a
    count/id failure, an impure record, ids out of order, corrupt or unreadable
    edits, the stale-evidence marker).
    When it can, a chapter with saved sentences is judged by
    `workspace/hints-proof.ts` instead, and only the evidence-less positions keep
    this test, through `titlePairsAt`. */
export function parseTitlesPairWithState(
  state: BookStateJson,
  parseTitles: ReadonlyArray<string | null>,
): boolean {
  return state.chapters.every((c, i) => titlePairsAt(c, parseTitles[i]));
}

/** One position of `parseTitlesPairWithState`. Shared with the hints-proof
    check (#3837, `workspace/hints-proof.ts`) at its evidence-less positions, so
    the two title tests can never drift. */
export function titlePairsAt(
  chapter: { title: string; titleOverridden?: boolean },
  parseTitle: string | null | undefined,
): boolean {
  return chapter.titleOverridden === true || parseTitle == null || chapter.title === parseTitle;
}

/** Hints pair with state when both hold the same chapter ids (so the same
    count). Hints carry no uuid, so for hints from a persisted file that is all
    there is to check. Hints from a parse fallback carry no identity at all; the
    restructure route judges them before the transform (#3837): by the saved
    sentences where the check can run, in which case it passes no `parseTitles`
    and this asserts count/id only, else by the positional title rule, in which
    case `parseTitles` is given and each position's parsed title must also match
    state's, so a same-count mispairing (a reorder from before #3703) fails here
    too. */
export function assertHintsPairWithState(
  state: BookStateJson,
  hints: readonly ChapterHint[],
  parseTitles?: ReadonlyArray<string | null>,
): void {
  if (hints.length !== state.chapters.length) throw new HintsOutOfSyncError();
  const stateIds = new Set(state.chapters.map((c) => c.id));
  if (!hints.every((h) => stateIds.has(h.id))) throw new HintsOutOfSyncError();
  if (parseTitles && !parseTitlesPairWithState(state, parseTitles)) throw new HintsOutOfSyncError();
}

/* -- merge ---------------------------------------------------------- */

export function applyMerge(
  state: BookStateJson,
  hints: readonly ChapterHint[],
  sentences: readonly RestructureSentence[],
  op: MergeOp,
  parseTitles?: ReadonlyArray<string | null>,
  slugsWithTakes: ReadonlySet<string> = new Set(),
): RestructureResult {
  assertHintsPairWithState(state, hints, parseTitles);
  if (!Array.isArray(op.chapterIds) || op.chapterIds.length < 2) {
    throw new Error('Merge requires at least 2 chapter ids.');
  }
  const ids = [...new Set(op.chapterIds)];
  if (ids.length !== op.chapterIds.length) {
    throw new Error('Merge chapter ids must be unique.');
  }

  const sortedHints = sortById(hints);
  const sortedHintsIds = sortedHints.map((h) => h.id);
  const indices = ids.map((id) => {
    const idx = sortedHintsIds.indexOf(id);
    if (idx === -1) throw new Error(`Chapter ${id} not found.`);
    return idx;
  });
  indices.sort((a, b) => a - b);
  for (let i = 1; i < indices.length; i++) {
    if (indices[i] !== indices[i - 1] + 1) {
      throw new Error('Merge requires contiguous chapters.');
    }
  }

  const firstIdx = indices[0];
  const lastIdx = indices[indices.length - 1];
  const mergedOldIds = indices.map((i) => sortedHintsIds[i]);

  const mergedTitleSupplied =
    typeof op.mergedTitle === 'string' && op.mergedTitle.trim().length > 0;
  const mergedTitle =
    (op.mergedTitle ?? '').trim() || sortedHints[firstIdx].title;
  const mergedBody = mergedOldIds
    .map((id) => sortedHints.find((h) => h.id === id)!.body)
    .join('\n\n');
  const mergedExcluded = mergedOldIds.every(
    (id) => sortedHints.find((h) => h.id === id)!.excluded === true,
  );

  // Build new hints with re-issued ids 1..N
  const beforeHints = sortedHints.slice(0, firstIdx);
  const afterHints = sortedHints.slice(lastIdx + 1);
  const newHintsDraft: ChapterHint[] = [
    ...beforeHints,
    {
      id: 0,
      title: mergedTitle,
      body: mergedBody,
      excluded: mergedExcluded || undefined,
    },
    ...afterHints,
  ];
  const newHints: ChapterHint[] = newHintsDraft.map((h, i) => ({
    ...h,
    id: i + 1,
  }));

  // Build fate map: every old chapter id → new id + content-changed flag
  const fates = new Map<number, OldChapterFate>();
  // 'before' hints survive unchanged structurally; new id = position+1
  beforeHints.forEach((h, i) => {
    fates.set(h.id, { oldId: h.id, newId: i + 1, contentChanged: false });
  });
  // Merged chapters all collapse to one new id
  const mergedNewId = firstIdx + 1;
  for (const oldId of mergedOldIds) {
    fates.set(oldId, { oldId, newId: mergedNewId, contentChanged: true });
  }
  // 'after' hints renumber down by (mergedOldIds.length - 1)
  afterHints.forEach((h, i) => {
    fates.set(h.id, {
      oldId: h.id,
      newId: mergedNewId + 1 + i,
      contentChanged: false,
    });
  });

  // Old narrative order for sentence concatenation
  const oldChapterIdOrder = sortedHintsIds;

  const newStateChaptersRaw = buildNewStateChapters(state, newHints, fates);
  // If the user supplied an explicit `mergedTitle`, the merged chapter's
  // title is a user-authored override — flag it so subsequent
  // refresh-titles passes leave it alone.
  const newStateChapters = mergedTitleSupplied
    ? newStateChaptersRaw.map((c) =>
        c.id === mergedNewId ? withExplicitTitle(c) : c,
      )
    : newStateChaptersRaw;
  const { sentences: newSentences, remap, warnings } = remapSentences(
    sentences,
    fates,
    oldChapterIdOrder,
  );
  const audioOps = buildAudioOps(state.chapters, newStateChapters, fates, slugsWithTakes);

  return postProcessRestructure({
    state: {
      ...state,
      chapters: newStateChapters,
      updatedAt: new Date().toISOString(),
    },
    hints: newHints,
    sentences: newSentences,
    remap,
    audioOps,
    mergedSources: {
      survivorUuid: newStateChapters.find((c) => c.id === mergedNewId)!.uuid!,
      oldIds: mergedOldIds,
    },
    warnings,
  }, takeCarriedNewIds(state.chapters, fates, slugsWithTakes));
}

/* -- split ---------------------------------------------------------- */

/** What a sentence can lack or have extra against the body it was read from: a line end,
    and the hyphen that broke a word there (#6301). */
const LAYOUT_CHAR_RE = /[\s\-\u2010\u00AD]/;

/** Where the one occurrence of `locator` in `body` ends, or -1 when there is none or more
    than one, both read without `LAYOUT_CHAR_RE`. */
function endOfUniqueMatch(body: string, locator: string): number {
  const kept: number[] = [];
  for (let i = 0; i < body.length; i++) if (!LAYOUT_CHAR_RE.test(body[i])) kept.push(i);
  const bare = kept.map((i) => body[i]).join('');
  const wanted = [...locator].filter((c) => !LAYOUT_CHAR_RE.test(c)).join('');
  const at = bare.indexOf(wanted);
  if (!wanted || at === -1 || at !== bare.lastIndexOf(wanted)) return -1;
  return kept[at + wanted.length - 1] + 1;
}

/** Compute where to split the chapter body. The user picked "split after
    sentence N"; we locate the byte index in `body` corresponding to the
    end of sentence N, then snap forward to the next paragraph break.
    Falls back to paragraph-count bisection if the locator can't find a
    unique match. */
export function computeBodySplitIndex(
  body: string,
  prefixSentences: readonly RestructureSentence[],
  totalSentencesInChapter: number,
): number {
  if (prefixSentences.length === 0) return 0;

  // Build the locator: last ~80 chars of the prefix text, trimmed.
  const fullPrefixText = prefixSentences.map((s) => s.text).join(' ').trim();
  const locator = fullPrefixText.slice(Math.max(0, fullPrefixText.length - 80));

  const splitAt = endOfUniqueMatch(body, locator);
  if (splitAt !== -1) {
    // Unique match → split after this locator
    const nextBreak = body.indexOf('\n\n', splitAt);
    return nextBreak === -1 ? splitAt : nextBreak;
  }

  // Fallback: paragraph-count bisection
  console.warn(
    '[restructure] split locator did not match uniquely; falling back to paragraph-count bisection.',
  );
  const paragraphs = body.split('\n\n');
  if (totalSentencesInChapter <= 0 || paragraphs.length <= 1) return body.length;
  const ratio = prefixSentences.length / totalSentencesInChapter;
  const splitParagraph = Math.max(
    1,
    Math.min(paragraphs.length - 1, Math.round(paragraphs.length * ratio)),
  );
  return paragraphs.slice(0, splitParagraph).join('\n\n').length;
}

export function applySplit(
  state: BookStateJson,
  hints: readonly ChapterHint[],
  sentences: readonly RestructureSentence[],
  op: SplitOp,
  parseTitles?: ReadonlyArray<string | null>,
  slugsWithTakes: ReadonlySet<string> = new Set(),
): RestructureResult {
  assertHintsPairWithState(state, hints, parseTitles);
  const sortedHints = sortById(hints);
  const sortedHintsIds = sortedHints.map((h) => h.id);
  const targetIdx = sortedHintsIds.indexOf(op.chapterId);
  if (targetIdx === -1) {
    throw new Error(`Chapter ${op.chapterId} not found.`);
  }
  const targetHint = sortedHints[targetIdx];
  const chapterSentences = sentences.filter((s) => s.chapterId === op.chapterId);
  if (chapterSentences.length === 0) {
    throw new Error(
      `Chapter ${op.chapterId} has no sentences; nothing to split on.`,
    );
  }
  const pivotIdx = chapterSentences.findIndex(
    (s) => s.id === op.afterSentenceId,
  );
  if (pivotIdx === -1) {
    throw new Error(
      `Sentence ${op.afterSentenceId} not in chapter ${op.chapterId}.`,
    );
  }
  if (pivotIdx === chapterSentences.length - 1) {
    throw new Error(
      'Cannot split after the last sentence — second half would be empty.',
    );
  }

  const prefixSentences = chapterSentences.slice(0, pivotIdx + 1);
  const splitIdx = computeBodySplitIndex(
    targetHint.body,
    prefixSentences,
    chapterSentences.length,
  );
  const firstBody = targetHint.body.slice(0, splitIdx).trimEnd();
  const secondBody = targetHint.body.slice(splitIdx).trimStart();

  const newTitleSupplied =
    typeof op.newTitle === 'string' && op.newTitle.trim().length > 0;
  const secondTitle =
    (op.newTitle ?? '').trim() || `${targetHint.title} (cont.)`;

  // Build new hints with re-issued ids 1..N
  const beforeHints = sortedHints.slice(0, targetIdx);
  const afterHints = sortedHints.slice(targetIdx + 1);
  // The halves of a split have no single parse origin (#3828).
  const { parseIndex: _origin, ...targetRest } = targetHint;
  const newHintsDraft: ChapterHint[] = [
    ...beforeHints,
    { ...targetRest, body: firstBody },
    {
      id: 0,
      title: secondTitle,
      body: secondBody,
      excluded: targetHint.excluded,
    },
    ...afterHints,
  ];
  const newHints: ChapterHint[] = newHintsDraft.map((h, i) => ({
    ...h,
    id: i + 1,
  }));

  // Fate map
  const fates = new Map<number, OldChapterFate>();
  beforeHints.forEach((h, i) => {
    fates.set(h.id, { oldId: h.id, newId: i + 1, contentChanged: false });
  });
  const firstHalfNewId = targetIdx + 1;
  const secondHalfNewId = targetIdx + 2;
  fates.set(op.chapterId, {
    oldId: op.chapterId,
    newId: firstHalfNewId,
    contentChanged: true,
    splitAfter: chapterSentences[pivotIdx],
    splitSecondHalfNewId: secondHalfNewId,
  });
  afterHints.forEach((h, i) => {
    fates.set(h.id, {
      oldId: h.id,
      newId: secondHalfNewId + 1 + i,
      contentChanged: false,
    });
  });

  const newStateChaptersRaw = buildNewStateChapters(state, newHints, fates);
  // If the user supplied an explicit `newTitle`, the new chapter's
  // title is a user-authored override — flag it so subsequent
  // refresh-titles passes leave it alone.
  const newStateChapters = newTitleSupplied
    ? newStateChaptersRaw.map((c) =>
        c.id === secondHalfNewId ? withExplicitTitle(c) : c,
      )
    : newStateChaptersRaw;
  const { sentences: newSentences, remap, warnings } = remapSentences(
    sentences,
    fates,
    sortedHintsIds,
  );
  const audioOps = buildAudioOps(state.chapters, newStateChapters, fates, slugsWithTakes);

  // Split does NOT run the prune/renumber post-pass — split's invariant
  // is "both halves non-empty" (validated above), and the new chapter
  // gets a user-supplied or "(cont.)" title that intentionally diverges
  // from the generic pattern. Running the post-pass here would rewrite
  // the user's split title in a renumber and would never prune anything.
  return {
    state: {
      ...state,
      chapters: newStateChapters,
      updatedAt: new Date().toISOString(),
    },
    hints: newHints,
    sentences: newSentences,
    remap,
    audioOps,
    warnings,
  };
}

/* -- refresh titles ------------------------------------------------- */

/* Dialogue-opener detector for first-line promotion (plan 70b). Returns
   true when the candidate sentence begins with a quotation mark or
   speech dash, signalling that the line is dialogue rather than a
   chapter title. Covers straight + curly quotes + em / en dashes. */
function looksLikeDialogue(text: string): boolean {
  if (text.length === 0) return false;
  const first = text[0];
  return (
    first === '"' ||
    first === "'" ||
    first === '“' ||
    first === '”' ||
    first === '‘' ||
    first === '’' ||
    first === '—' ||
    first === '–'
  );
}

export interface RefreshTitlesOptions {
  /** Pre-parsed titles from the source manuscript, indexed by parser-
      order. Without `parsedBodies`, and when the parsed chapter count
      matches the current state chapter count, the transform replaces
      titles by index; an empty array (or mismatched length) skips the
      parser-aligned rewrite and only runs the first-line promotion pass
      below. With `parsedBodies` the pairing is by origin or body instead. */
  parsedTitles: readonly string[];
  /** Parallel to `parsedTitles`: true where the parser made that title up
      (no heading in the manuscript). A replaced chapter carries
      `titleSynthesized: true` only when its parsed title is flagged. */
  parsedTitleSynthesized?: readonly boolean[];
  /** Parallel to `parsedTitles`: each parse chapter's body (#3828). When given,
      a chapter pairs with the parse chapter its hint came from -- not with the
      one at its own position, which a reorder, merge or split has moved -- and
      the state-vs-parse chapter-count gate does not apply. With
      `parseChapterCount` the hints' recorded `parseIndex` decides (and a parse of
      a different count skips the pass); without it, a hint pairs with the parse
      chapter whose body equals its own. A chapter with no pairing is left alone,
      and so is one paired with a made-up parse title ("Chapter N") at a
      different position, since that title renumbers with position. Absent:
      positional, behind the count gate. */
  parsedBodies?: readonly string[];
  /** The chapter count of the parse the hints' `parseIndex` values index into. */
  parseChapterCount?: number;
  /** When true, opportunistically promote a chapter's first non-dialogue
      sentence to its title if the chapter's current title still matches
      the generic auto-generated pattern. Skipped per-chapter when the
      first sentence looks like dialogue, exceeds MAX_SUBTITLE_LEN, or
      doesn't pass looksLikeTitle. */
  useFirstLine: boolean;
  /** Predicate the route handler supplies (imported from text.ts so the
      pure transform stays I/O-free). Returns true when the candidate
      passes the title-case + stopword heuristic. */
  looksLikeTitle: (s: string) => boolean;
  /** Length cap for first-line candidates. Aligned with MAX_SUBTITLE_LEN
      so a candidate that would have been accepted as a parser subtitle
      is also accepted here. */
  maxLen: number;
}

export function applyRefreshTitles(
  state: BookStateJson,
  hints: readonly ChapterHint[],
  sentences: readonly RestructureSentence[],
  opts: RefreshTitlesOptions,
  slugsWithTakes: ReadonlySet<string> = new Set(),
): RestructureResult {
  const warnings: string[] = [];
  const hintById = new Map(hints.map((h) => [h.id, h]));
  const pairing =
    opts.parsedBodies !== undefined && opts.parsedBodies.length === opts.parsedTitles.length
      ? pairWithParse(
          state.chapters.map((c) => hintById.get(c.id)),
          opts.parsedBodies,
          opts.parseChapterCount,
        )
      : null;
  const parsedAligned = pairing
    ? pairing.mode !== 'skip'
    : opts.parsedTitles.length === state.chapters.length;
  if (!parsedAligned && opts.parsedTitles.length > 0) {
    warnings.push(
      pairing
        ? `Manuscript now parses to ${opts.parsedTitles.length} chapters but this book's chapters were recorded against a parse of ${opts.parseChapterCount} — parser-aligned title refresh skipped (the parser now splits the manuscript differently).`
        : `Manuscript parses to ${opts.parsedTitles.length} chapters but state has ${state.chapters.length} — parser-aligned title refresh skipped (chapters have been restructured since import, or the parser now splits the manuscript differently).`,
    );
  }

  // First pass: parser-aligned rewrite (by position when the chapter counts
  // match; by origin or body when the route passes `parsedBodies`).
  // Only fires for chapters the app itself titled (titleSynthesized) whose
  // current title still matches the generic auto-generated pattern —
  // manuscript headings and user-customised titles ("The Verdict") are
  // never clobbered by re-parsing.
  let parserAligned = 0;
  const parseIndex = pairing && pairing.mode !== 'skip' ? pairing.index : null;
  let stagedChapters = state.chapters.map((c, i) => {
    if (!parsedAligned) return c;
    // Hard gate: the user has manually renamed this chapter, so the
    // heuristic title-refresh MUST leave it alone regardless of what
    // the source manuscript currently parses to.
    if (c.titleOverridden) return c;
    // Only an app-made title may be replaced; an unflagged chapter holds a
    // manuscript heading (or a legacy title) and is left alone.
    if (c.titleSynthesized !== true) return c;
    const pi = parseIndex ? parseIndex[i] : i;
    if (pi == null) return c;
    const candidate = opts.parsedTitles[pi];
    if (!candidate || candidate === c.title) return c;
    if (!GENERIC_TITLE_RE.test(c.title.trim())) return c;
    if (parseIndex && pi !== i && opts.parsedTitleSynthesized?.[pi] === true) return c;
    parserAligned++;
    const { titleSynthesized: _drop, ...rest } = c;
    return {
      ...rest,
      title: candidate,
      slug: chapterSlug(c.id, candidate),
      ...(opts.parsedTitleSynthesized?.[pi] === true ? { titleSynthesized: true } : {}),
    };
  });
  if (parserAligned > 0) {
    warnings.push(
      `Re-derived ${parserAligned} chapter title${parserAligned === 1 ? '' : 's'} from the source manuscript.`,
    );
  }

  // Second pass: first-line promotion for any app-made chapter title
  // (titleSynthesized) that still matches the generic pattern.
  // Manuscript headings and user-customised titles are skipped.
  let firstLinePromoted = 0;
  if (opts.useFirstLine) {
    // Build per-chapter sentence map once.
    const sentencesByChapter = new Map<number, RestructureSentence[]>();
    for (const s of sentences) {
      let bucket = sentencesByChapter.get(s.chapterId);
      if (!bucket) {
        bucket = [];
        sentencesByChapter.set(s.chapterId, bucket);
      }
      bucket.push(s);
    }

    stagedChapters = stagedChapters.map((c) => {
      // Same hard override gate as the parser-aligned pass above.
      if (c.titleOverridden) return c;
      if (c.titleSynthesized !== true) return c;
      if (!GENERIC_TITLE_RE.test(c.title.trim())) return c;
      const chapterSentences = sentencesByChapter.get(c.id);
      const firstSentence = chapterSentences?.[0]?.text?.trim();
      if (!firstSentence) return c;
      if (looksLikeDialogue(firstSentence)) return c;
      if (firstSentence.length > opts.maxLen) return c;
      if (/[.!]$/.test(firstSentence)) return c;
      if (!opts.looksLikeTitle(firstSentence)) return c;
      firstLinePromoted++;
      // The first line comes from the manuscript, so the title is no longer app-made.
      const { titleSynthesized: _drop, ...rest } = c;
      return {
        ...rest,
        title: firstSentence,
        slug: chapterSlug(c.id, firstSentence),
      };
    });
  }
  if (firstLinePromoted > 0) {
    warnings.push(
      `Promoted ${firstLinePromoted} first-sentence candidate${firstLinePromoted === 1 ? '' : 's'} to chapter titles.`,
    );
  }

  // Build audio ops: any chapter whose slug changed needs a rename op
  // (audio file follows the new slug; content unchanged).
  const audioOps: AudioOp[] = [];
  for (let i = 0; i < state.chapters.length; i++) {
    const oldChapter = state.chapters[i];
    const newChapter = stagedChapters[i];
    if (oldChapter.slug !== newChapter.slug && hasAudio(oldChapter, oldChapter.slug, slugsWithTakes)) {
      audioOps.push({
        kind: 'rename',
        from: oldChapter.slug,
        to: newChapter.slug,
        newChapterId: newChapter.id,
        newChapterTitle: newChapter.title,
      });
    }
  }

  // Hints get the new titles too so subsequent generation calls see them.
  const newHints: ChapterHint[] = hints.map((h) => {
    const sc = stagedChapters.find((c) => c.id === h.id);
    return sc ? { ...h, title: sc.title } : h;
  });

  return {
    state: {
      ...state,
      chapters: stagedChapters,
      updatedAt:
        parserAligned + firstLinePromoted > 0
          ? new Date().toISOString()
          : state.updatedAt,
    },
    hints: newHints,
    sentences: sentences.slice(),
    remap: sentences.map((s) => ({
      oldChapterId: s.chapterId,
      oldSentenceId: s.id,
      newChapterId: s.chapterId,
      newSentenceId: s.id,
    })),
    audioOps,
    warnings,
  };
}

/* -- exclude -------------------------------------------------------- */

/** The remap of an op that moves no line. */
function identityRemap(sentences: readonly RestructureSentence[]): SentenceRemap[] {
  return sentences.map((s) => ({
    oldChapterId: s.chapterId,
    oldSentenceId: s.id,
    newChapterId: s.chapterId,
    newSentenceId: s.id,
  }));
}

/* Soft-hide a set of chapters by flipping `Chapter.excluded` to true or
   undefined. Mirrors the existing Generate-view treatment (chapters with
   excluded=true are skipped by the generation queue at
   src/views/generation.tsx:360 and by the chapters-slice reducer at
   src/store/chapters-slice.ts:545-549).

   No structural change — ids and slugs are preserved, audio files stay
   on disk, and the sentences are left as they are, gaps in their numbers
   included (#7044). Only a sentence of an unknown chapter makes the op
   re-attach it and number that chapter's lines again. The shared
   postProcessRestructure pipeline still runs so stale generic titles get
   cleaned up by the same operation. A chapter with no sentences is pruned
   only if its body text is empty (#3783). */
export function applyExclude(
  state: BookStateJson,
  hints: readonly ChapterHint[],
  sentences: readonly RestructureSentence[],
  op: ExcludeOp,
  slugsWithTakes: ReadonlySet<string> = new Set(),
): RestructureResult {
  if (!Array.isArray(op.chapterIds) || op.chapterIds.length === 0) {
    throw new Error('Exclude requires at least 1 chapter id.');
  }
  if (typeof op.excluded !== 'boolean') {
    throw new Error('Exclude requires a boolean `excluded` flag.');
  }
  const targetIds = new Set(op.chapterIds);
  for (const id of targetIds) {
    if (!hints.some((h) => h.id === id) && !state.chapters.some((c) => c.id === id)) {
      throw new Error(`Chapter ${id} not found.`);
    }
  }

  const newStateChapters: BookStateJson['chapters'] = state.chapters.map((c) => {
    if (!targetIds.has(c.id)) return c;
    if (op.excluded) {
      // Set excluded: true.
      if (c.excluded === true) return c;
      return { ...c, excluded: true };
    }
    // Clear excluded — strip the field entirely to match the reducer
    // convention (truthy → true, falsy → undefined/absent).
    if (!c.excluded) return c;
    const { excluded: _, ...rest } = c;
    return rest;
  });

  const newHints: ChapterHint[] = hints.map((h) => {
    if (!targetIds.has(h.id)) return h;
    return { ...h, excluded: op.excluded ? true : undefined };
  });

  const chapterIds = new Set(state.chapters.map((c) => c.id));
  const { sentences: newSentences, remap, warnings } = sentences.every((s) =>
    chapterIds.has(s.chapterId),
  )
    ? { sentences: sentences.slice(), remap: identityRemap(sentences), warnings: [] }
    : remapSentences(
        sentences,
        new Map(
          newStateChapters.map((c) => [
            c.id,
            { oldId: c.id, newId: c.id, contentChanged: false } as OldChapterFate,
          ]),
        ),
        state.chapters.map((c) => c.id),
      );

  return postProcessRestructure({
    state: {
      ...state,
      chapters: newStateChapters,
      updatedAt: new Date().toISOString(),
    },
    hints: newHints,
    sentences: newSentences,
    remap,
    audioOps: [],
    warnings,
  }, new Set(state.chapters.filter((c) => hasAudio(c, c.slug, slugsWithTakes)).map((c) => c.id)));
}

/* -- rename --------------------------------------------------------- */

/** Hard-set a chapter's title to a user-supplied value and lock it
    against future heuristic refresh passes via `titleOverridden=true`.
    No content change — chapter id is unchanged, sentence ids are
    untouched, sentence remap is identity. The chapter's slug is
    re-derived from the new title; if the chapter has rendered audio
    on disk, an audio rename op is emitted so the file follows the new
    slug (audio bytes themselves are unchanged — content valid).

    Why not via the heavier merge/split machinery? Rename doesn't touch
    sentences, doesn't change the chapter count, and doesn't trigger
    re-analysis — running `postProcessRestructure` on it would be wasted
    work. Kept inline here for clarity. */
export function applyRename(
  state: BookStateJson,
  hints: readonly ChapterHint[],
  sentences: readonly RestructureSentence[],
  op: RenameOp,
  slugsWithTakes: ReadonlySet<string> = new Set(),
): RestructureResult {
  if (typeof op.chapterId !== 'number' || !Number.isInteger(op.chapterId)) {
    throw new Error('Rename requires a chapter id (integer).');
  }
  if (typeof op.title !== 'string') {
    throw new Error('Rename requires a title (string).');
  }
  const cleanTitle = op.title.trim();
  if (cleanTitle.length === 0) {
    throw new Error('Title must not be empty.');
  }
  if (cleanTitle.length > 200) {
    throw new Error('Title must be 200 characters or fewer.');
  }

  const idx = state.chapters.findIndex((c) => c.id === op.chapterId);
  if (idx < 0) {
    throw new Error(`Chapter ${op.chapterId} not found.`);
  }

  const oldChapter = state.chapters[idx];
  const newSlug = chapterSlug(oldChapter.id, cleanTitle);

  // No-op fast path: title unchanged + already overridden. Skip the
  // mtime touch so a duplicate-save click doesn't churn state.json.
  if (oldChapter.title === cleanTitle && oldChapter.titleOverridden === true) {
    return {
      state,
      hints: hints.slice(),
      sentences: sentences.slice(),
      remap: sentences.map((s) => ({
        oldChapterId: s.chapterId,
        oldSentenceId: s.id,
        newChapterId: s.chapterId,
        newSentenceId: s.id,
      })),
      audioOps: [],
      warnings: [],
    };
  }

  const newChapter = {
    ...withExplicitTitle(oldChapter),
    title: cleanTitle,
    slug: newSlug,
  };
  const newStateChapters = state.chapters.map((c, i) => (i === idx ? newChapter : c));

  const audioOps: AudioOp[] = [];
  if (oldChapter.slug !== newSlug && hasAudio(oldChapter, oldChapter.slug, slugsWithTakes)) {
    audioOps.push({
      kind: 'rename',
      from: oldChapter.slug,
      to: newSlug,
      newChapterId: newChapter.id,
      newChapterTitle: cleanTitle,
    });
  }

  // Hints carry the new title so subsequent analysis/generation passes
  // see the user's choice rather than the stale parser-derived label.
  const newHints: ChapterHint[] = hints.map((h) =>
    h.id === op.chapterId ? { ...h, title: cleanTitle } : h,
  );

  return {
    state: {
      ...state,
      chapters: newStateChapters,
      updatedAt: new Date().toISOString(),
    },
    hints: newHints,
    sentences: sentences.slice(),
    remap: sentences.map((s) => ({
      oldChapterId: s.chapterId,
      oldSentenceId: s.id,
      newChapterId: s.chapterId,
      newSentenceId: s.id,
    })),
    audioOps,
    warnings: [],
  };
}

/* -- reorder -------------------------------------------------------- */

export function applyReorder(
  state: BookStateJson,
  hints: readonly ChapterHint[],
  sentences: readonly RestructureSentence[],
  op: ReorderOp,
  parseTitles?: ReadonlyArray<string | null>,
  slugsWithTakes: ReadonlySet<string> = new Set(),
): RestructureResult {
  assertHintsPairWithState(state, hints, parseTitles);
  if (!Array.isArray(op.order)) {
    throw new Error('Reorder requires an order array.');
  }
  const sortedHints = sortById(hints);
  const currentIds = sortedHints.map((h) => h.id);
  if (op.order.length !== currentIds.length) {
    throw new Error(
      `Reorder order length (${op.order.length}) does not match chapter count (${currentIds.length}).`,
    );
  }
  const orderSet = new Set(op.order);
  if (orderSet.size !== op.order.length) {
    throw new Error('Reorder order has duplicates.');
  }
  for (const id of currentIds) {
    if (!orderSet.has(id)) {
      throw new Error(`Reorder order missing chapter ${id}.`);
    }
  }

  // Build new hints with re-issued ids 1..N in the requested order
  const newHints: ChapterHint[] = op.order.map((oldId, i) => {
    const old = sortedHints.find((h) => h.id === oldId)!;
    return { ...old, id: i + 1 };
  });

  const fates = new Map<number, OldChapterFate>();
  op.order.forEach((oldId, i) => {
    fates.set(oldId, { oldId, newId: i + 1, contentChanged: false });
  });

  const newStateChapters = buildNewStateChapters(state, newHints, fates);
  const { sentences: newSentences, remap, warnings } = remapSentences(
    sentences,
    fates,
    currentIds,
  );
  const audioOps = buildAudioOps(state.chapters, newStateChapters, fates, slugsWithTakes);

  return postProcessRestructure({
    state: {
      ...state,
      chapters: newStateChapters,
      updatedAt: new Date().toISOString(),
    },
    hints: newHints,
    sentences: newSentences,
    remap,
    audioOps,
    warnings,
  }, takeCarriedNewIds(state.chapters, fates, slugsWithTakes));
}

/** A restructure's old chapter id -> new chapter id, by chapter uuid. A chapter with no uuid, or
    whose uuid is gone from the new list, has no entry. The analysis cache is keyed by chapter id,
    so this is what re-keys a no-text chapter's `[]` take (#3507). A merge's other members, whose
    uuids are gone, map to the survivor too (`mergedSources`), so the carry can tell a survivor that
    absorbed another chapter from one that is still only itself. */
export function restructureIdMapByUuid(
  oldChapters: BookStateJson['chapters'],
  newChapters: BookStateJson['chapters'],
  mergedSources?: RestructureResult['mergedSources'],
): Record<number, number> {
  const newIdByUuid = new Map(newChapters.map((c) => [c.uuid, c.id]));
  const map: Record<number, number> = {};
  for (const c of oldChapters) {
    const newId = c.uuid ? newIdByUuid.get(c.uuid) : undefined;
    if (newId !== undefined) map[c.id] = newId;
  }
  const survivorId = mergedSources ? newIdByUuid.get(mergedSources.survivorUuid) : undefined;
  if (mergedSources && survivorId !== undefined) {
    for (const oldId of mergedSources.oldIds) map[oldId] = survivorId;
  }
  return map;
}
