/* fs-58 follow-up — per-chapter checkpointed script-review ledger.
   Persists RAW findings only, never appliability (that's a client-side,
   live-manuscript-dependent computation — see script-review-apply.ts's
   planApply). `version` is a book-scoped monotonic counter stored at the
   file's top level, not a per-entry counter, so a discard-then-re-review
   of the same chapter can never mint a value the deleted entry already
   used — see the design spec §4.2 for why a per-entry counter would
   defeat the stale-write guard. upsertChapterEntry ALWAYS replaces the
   prior entry (never merges ops into it) — a chapter is checkpointed
   exactly once per job run, so any pre-existing entry it finds is stale
   leftover from an earlier, never-resolved run, not something to append
   to. All mutations are serialized per-book via withKeyLock so the four
   writer paths (upsert, resolve, discard, PATCH) never clobber each other. */

import { readJson, writeJsonAtomic } from './state-io.js';
import { scriptReviewLedgerJsonPath } from './paths.js';
import { withKeyLock } from './file-lock.js';
import { extractInlineEmotion } from '../handoff/emotion-from-tags.js';
import type { RestructureSentence, SentenceRemap } from './restructure.js';

export interface LedgerEntry {
  manuscriptId: string;
  version: number;
  ops: unknown[];
  selected: Record<string, boolean>;
  completedAt: string;
}

export interface LedgerFile {
  nextVersion: number;
  entries: Record<string, LedgerEntry>;
}

async function loadRaw(bookDir: string): Promise<LedgerFile> {
  let raw: LedgerFile | null;
  try {
    raw = await readJson<LedgerFile>(scriptReviewLedgerJsonPath(bookDir));
  } catch {
    return { nextVersion: 1, entries: {} };
  }
  if (!raw || typeof raw !== 'object' || !raw.entries) return { nextVersion: 1, entries: {} };
  return raw;
}

/* Keys that, if used to index or merge into a plain object, could pollute
   Object.prototype. The chapter key and the selection map's keys both come
   from the request body, so reject/filter them before any index or spread. */
const DANGEROUS_KEYS = ['__proto__', 'constructor', 'prototype'];

/** True when `key` is a prototype-polluting property name. Written as explicit
    `===` comparisons (not a Set/`.has`) so CodeQL's
    js/prototype-polluting-assignment barrier recognises it inline with the
    guarded assignment. */
function isDangerousKey(key: string): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

/** Copy a request-supplied selection map, dropping prototype-polluting keys. */
function safeSelection(incoming: Record<string, boolean>): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(incoming)) {
    if (!DANGEROUS_KEYS.includes(k)) out[k] = v;
  }
  return out;
}

/** Read the ledger, pruning any entry whose manuscriptId no longer matches
    the book's current one (a reparse renumbered its sentence ids — see
    spec §4.2/§7). The prune is read-time only; it isn't written back here,
    the next mutating call naturally persists the smaller entry set. */
export async function readLedger(bookDir: string, manuscriptId: string): Promise<LedgerFile> {
  const ledger = await loadRaw(bookDir);
  const entries: Record<string, LedgerEntry> = {};
  for (const [chapterId, entry] of Object.entries(ledger.entries)) {
    if (entry.manuscriptId === manuscriptId) entries[chapterId] = entry;
  }
  return { nextVersion: ledger.nextVersion, entries };
}

/** Hold the book's ledger lock across `fn`, for a chapter change (#7120): no other writer may
    come between `planLedgerCarry`'s read and its last write. Nests under book-op; taken outside
    the `state-json` leaf. */
export function withLedgerLock<T>(bookId: string, fn: () => Promise<T>): Promise<T> {
  return withKeyLock(`script-review-ledger:${bookId}`, fn);
}

export interface LedgerCarry {
  /** Suggestions with no new place. */
  dropped: number;
  /** Every suggestion `hold` takes out. */
  held: number;
  /** Before the chapter list changes: take out the suggestions of every changed chapter, so a
      change that stops anywhere leaves none pointing at another line. */
  hold(): Promise<void>;
  /** The change did not happen: the ledger as it was. */
  restore(): Promise<void>;
  /** The change is on disk: put them back under their new chapter and line numbers. */
  land(): Promise<void>;
}

interface SavedOp {
  id: number;
  op: string;
  mergeIds?: number[];
}

/* Unlike `loadRaw`, a ledger that cannot be read throws: going on would leave its suggestions on
   the old numbers once it can be read again. A file that does not parse is empty everywhere. */
async function loadForCarry(bookDir: string): Promise<LedgerFile | null> {
  try {
    const raw = await readJson<LedgerFile>(scriptReviewLedgerJsonPath(bookDir));
    return raw && typeof raw === 'object' && raw.entries ? raw : null;
  } catch (err) {
    if (err instanceof SyntaxError) return null;
    throw err;
  }
}

interface StoredLine {
  chapterId: number;
  id?: number;
  text?: string;
  characterId?: string;
}

/** #7130 -- the chapters of `after` whose lines are not the ones in `before` (line number and
    text, in order; the speaker too for a chapter in `withSpeaker`). A chapter `before` lacks
    counts: nothing says which lines its suggestions were made on. Texts are compared as the
    analysis cache holds them: a run carries the chapters it did not analyse through that cache,
    which trims their white space and takes their audio tags out. */
export function chaptersWithOtherLines(
  before: unknown,
  after: readonly StoredLine[],
  withSpeaker: ReadonlySet<number> = new Set(),
): number[] {
  const byChapter = (lines: readonly StoredLine[]) => {
    const out = new Map<number, unknown[]>();
    for (const s of lines) {
      if (!s) continue; // a saved file can hold an empty entry (#5437)
      const text = typeof s.text === 'string' ? extractInlineEmotion(s.text).text : s.text;
      const line = [s.id, text, withSpeaker.has(s.chapterId) ? s.characterId : null];
      const list = out.get(s.chapterId);
      if (list) list.push(line);
      else out.set(s.chapterId, [line]);
    }
    return out;
  };
  const was = byChapter(Array.isArray(before) ? (before as StoredLine[]) : []);
  return [...byChapter(after)]
    .filter(([id, lines]) => JSON.stringify(lines) !== JSON.stringify(was.get(id)))
    .map(([id]) => id);
}

/** #7130 -- an analysis is about to store other lines for these chapters: take their saved
    suggestions out FIRST, so no failure leaves one on a line it was not made for. Throws when the
    ledger cannot be read or written; the caller must then not store the lines. Taken inside `book`.
    Returns how many suggestions went. A book with none for these chapters takes no lock: a review
    never runs during an analysis, so none can appear. */
export async function dropSuggestionsOf(
  bookDir: string,
  bookId: string | undefined,
  chapterIds: readonly number[],
): Promise<number> {
  const keys = chapterIds.map(String);
  const hasAny = (ledger: LedgerFile | null): ledger is LedgerFile =>
    !!ledger && keys.some((key) => Object.hasOwn(ledger.entries, key));
  if (keys.length === 0 || !hasAny(await loadForCarry(bookDir))) return 0;
  const drop = async (): Promise<number> => {
    const ledger = await loadForCarry(bookDir);
    if (!hasAny(ledger)) return 0;
    const gone = new Set(keys);
    const entries = Object.entries(ledger.entries);
    await writeJsonAtomic(scriptReviewLedgerJsonPath(bookDir), {
      nextVersion: ledger.nextVersion,
      entries: Object.fromEntries(entries.filter(([key]) => !gone.has(key))),
    });
    return entries
      .filter(([key]) => gone.has(key))
      .reduce((n, [, entry]) => n + (Array.isArray(entry.ops) ? entry.ops.length : 0), 0);
  };
  return bookId ? withLedgerLock(bookId, drop) : drop();
}

/** #7130 -- the lines are stored: look once more, without waiting. A ledger the first look did
    not find may only have been hidden, and must not keep suggestions for the old lines. Costs one
    read where chapters changed. A failure here is logged: the lines cannot be taken back. */
export async function dropSuggestionsMissed(
  ...args: Parameters<typeof dropSuggestionsOf>
): Promise<number> {
  try {
    return await dropSuggestionsOf(...args);
  } catch (e) {
    console.error('[script-review] the saved suggestions could not be read again', e);
    return 0;
  }
}

/** The run-log line for `dropSuggestionsOf`'s count. */
export function suggestionsRemovedMessage(n: number): string {
  return `Removed ${n} saved script-review suggestion${n === 1 ? '' : 's'}: the analysis stored new lines for ${n === 1 ? 'its chapter' : 'those chapters'}.`;
}

/** How the saved suggestions follow a chapter change: `null` when none is in a changed chapter,
    `undefined` when no ledger could be read (there is none, or a tool hides it). The caller holds `withLedgerLock`; nothing here takes a lock. A suggestion follows
    when every line it names has one new place, all in one chapter, with the same text. */
export async function planLedgerCarry(
  bookDir: string,
  change: {
    manuscriptId: string;
    /** Old chapter id -> new chapter id, by uuid. */
    idMap: ReadonlyMap<number, number>;
    remap: readonly SentenceRemap[];
    oldSentences: readonly RestructureSentence[];
    newSentences: readonly RestructureSentence[];
  },
): Promise<LedgerCarry | null | undefined> {
  const moved = new Set<number>();
  const targets = new Map<string, SentenceRemap[]>();
  for (const r of change.remap) {
    if (r.oldChapterId !== r.newChapterId || r.oldSentenceId !== r.newSentenceId) {
      moved.add(r.oldChapterId).add(r.newChapterId);
    }
    const key = `${r.oldChapterId}:${r.oldSentenceId}`;
    targets.set(key, [...(targets.get(key) ?? []), r]);
  }
  const textsOf = (list: readonly RestructureSentence[]) =>
    new Map(list.map((s) => [`${s.chapterId}:${s.id}`, s.text]));
  const oldTexts = textsOf(change.oldSentences);
  const newTexts = textsOf(change.newSentences);

  const raw = await loadForCarry(bookDir);
  if (!raw) return undefined;
  const changed = Object.entries(raw.entries)
    .filter(([key, entry]) => {
      const id = Number(key);
      return (
        entry.manuscriptId === change.manuscriptId &&
        (change.idMap.get(id) !== id || moved.has(id))
      );
    })
    .sort(([a], [b]) => Number(a) - Number(b));
  if (changed.length === 0) return null;

  /** The line's new place, when it has exactly one and still says the same. */
  const placeOf = (chapterId: number, lineId: number): SentenceRemap | undefined => {
    const found = targets.get(`${chapterId}:${lineId}`);
    if (found?.length !== 1) return undefined;
    const to = found[0]!;
    const text = oldTexts.get(`${chapterId}:${lineId}`);
    return newTexts.get(`${to.newChapterId}:${to.newSentenceId}`) === text ? to : undefined;
  };

  const kept = { ...raw.entries };
  for (const [key] of changed) delete kept[key];
  const carried = new Map<number, Pick<LedgerEntry, 'ops' | 'selected' | 'completedAt'>>();
  let dropped = 0;
  let held = 0;
  for (const [key, entry] of changed) {
    for (const op of entry.ops as SavedOp[]) {
      held += 1;
      const mergeIds = Array.isArray(op.mergeIds) ? op.mergeIds : undefined;
      /* A join names its lines in `mergeIds` only: its own `id` is unused (chapter-chunker.ts). */
      const joined = op.op === 'merge' && mergeIds?.length ? mergeIds : undefined;
      const places = (joined ?? [op.id, ...(mergeIds ?? [])]).map((line) => placeOf(Number(key), line));
      const first = places[0];
      if (!first || places.some((p) => p?.newChapterId !== first.newChapterId)) {
        dropped += 1;
        continue;
      }
      const own = placeOf(Number(key), op.id);
      const to = own?.newChapterId === first.newChapterId ? own : first;
      let dest = carried.get(to.newChapterId);
      if (!dest) {
        dest = { ops: [], selected: {}, completedAt: entry.completedAt };
        carried.set(to.newChapterId, dest);
      }
      dest.ops.push({
        ...op,
        id: to.newSentenceId,
        ...(mergeIds
          ? { mergeIds: places.slice(joined ? 0 : 1).map((p) => p!.newSentenceId) }
          : {}),
      });
      const selected = entry.selected[`${key}:${op.id}:${op.op}`];
      if (selected !== undefined) {
        dest.selected[`${to.newChapterId}:${to.newSentenceId}:${op.op}`] = selected;
      }
      if (entry.completedAt > dest.completedAt) dest.completedAt = entry.completedAt;
    }
  }

  const write = (file: LedgerFile) => writeJsonAtomic(scriptReviewLedgerJsonPath(bookDir), file);
  return {
    dropped,
    held,
    hold: () => write({ nextVersion: raw.nextVersion, entries: kept }),
    restore: () => write(raw),
    land: () => {
      let nextVersion = raw.nextVersion;
      const entries = { ...kept };
      for (const [chapterId, entry] of [...carried].sort(([a], [b]) => a - b)) {
        /* A new version, so another tab's late write against the old entry is refused. */
        entries[String(chapterId)] = {
          ...entry,
          manuscriptId: change.manuscriptId,
          version: nextVersion++,
        };
      }
      return write({ nextVersion, entries });
    },
  };
}

export async function upsertChapterEntry(
  bookDir: string,
  bookId: string,
  params: { chapterId: number; manuscriptId: string; ops: unknown[] },
): Promise<LedgerEntry> {
  return withKeyLock(`script-review-ledger:${bookId}`, async () => {
    const ledger = await loadRaw(bookDir);
    const key = String(params.chapterId);
    const entry: LedgerEntry = {
      manuscriptId: params.manuscriptId,
      version: ledger.nextVersion,
      ops: params.ops,
      selected: {},
      completedAt: new Date().toISOString(),
    };
    ledger.nextVersion += 1;
    ledger.entries[key] = entry;
    await writeJsonAtomic(scriptReviewLedgerJsonPath(bookDir), ledger);
    return entry;
  });
}

export async function resolveOps(
  bookDir: string,
  bookId: string,
  params: { chapterId: number; version: number; appliedOpKeys: string[] },
): Promise<{ ok: boolean }> {
  return withKeyLock(`script-review-ledger:${bookId}`, async () => {
    const ledger = await loadRaw(bookDir);
    const key = String(params.chapterId);
    /* Reject a prototype-polluting chapter key before indexing entries — keeps
       the `entry.ops = …` assignment below off Object.prototype
       (js/prototype-polluting-assignment). chapterId is a number, so this
       never fires for a real request. */
    if (isDangerousKey(key)) return { ok: false };
    const entry = ledger.entries[key];
    if (!entry || entry.version !== params.version) return { ok: false };
    const removed = new Set(params.appliedOpKeys);
    entry.ops = (entry.ops as Array<{ id: number; op: string }>).filter(
      (op) => !removed.has(`${params.chapterId}:${op.id}:${op.op}`),
    );
    for (const key2 of params.appliedOpKeys) delete entry.selected[key2];
    if (entry.ops.length === 0) {
      delete ledger.entries[key];
    } else {
      ledger.entries[key] = entry;
    }
    await writeJsonAtomic(scriptReviewLedgerJsonPath(bookDir), ledger);
    return { ok: true };
  });
}

export async function discardChapters(bookDir: string, bookId: string, chapterIds: number[]): Promise<void> {
  await withKeyLock(`script-review-ledger:${bookId}`, async () => {
    const ledger = await loadRaw(bookDir);
    for (const id of chapterIds) delete ledger.entries[String(id)];
    await writeJsonAtomic(scriptReviewLedgerJsonPath(bookDir), ledger);
  });
}

export async function patchSelection(
  bookDir: string,
  bookId: string,
  params: { chapterId: number; version: number; selected: Record<string, boolean> },
): Promise<{ ok: boolean }> {
  return withKeyLock(`script-review-ledger:${bookId}`, async () => {
    const ledger = await loadRaw(bookDir);
    const key = String(params.chapterId);
    /* Reject a prototype-polluting chapter key before indexing entries — keeps
       the `entry.selected = …` assignment below off Object.prototype
       (js/prototype-polluting-assignment). chapterId is a number, so this
       never fires for a real request. */
    if (isDangerousKey(key)) return { ok: false };
    const entry = ledger.entries[key];
    if (!entry || entry.version !== params.version) return { ok: false };
    entry.selected = { ...entry.selected, ...safeSelection(params.selected) };
    ledger.entries[key] = entry;
    await writeJsonAtomic(scriptReviewLedgerJsonPath(bookDir), ledger);
    return { ok: true };
  });
}
