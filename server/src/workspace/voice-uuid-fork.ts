/* #3992 — read-only helpers for "Don't reuse": who else holds a character's
   voice, and must the character be separated from it?

   The series linker hands a linked character the source book's `voiceUuid` on
   purpose (series-reuse-link.ts), so both books share one `qwen-<uuid>.pt`.
   When the user declines that link, a later redesign must not overwrite the
   earlier book's file. The decline route therefore establishes ONE invariant,
   at decline time, so a design never has to decide anything:

     After "Don't reuse" succeeds, the declining row is on its own voice that no
     other book's row holds, other than its FOLLOWERS, which move with it.

   The separation (qwen-voice.ts separateVoiceLocked) mints a fresh uuid, copies
   the base family of the shared voice to it, and stamps it onto the row and its
   followers, all under the decline's locks. A design then writes the row's own
   key, whatever it is.

   A row Y, in another book, links to Z when Y's `matchedFrom` names Z's bookId
   with a characterId that resolves to Z (through Z's book's live cast and id
   history); a `matchedFrom` with a bookId but no characterId names the row with
   the SAME id. X's FOLLOWERS are the whole chain that leads down to it (Three
   links to X, Four links to Three, ...) among rows that still hold X's voice: a
   row that left the voice, or links elsewhere, or sits in a book X declined, is
   not one, and neither is what links to it. One library scan builds the graph; a breadth-first walk with a
   visited set computes the set, so a cycle terminates.

   The one place a design still separates is a row declined BEFORE the decline
   route did this (its voice is still a declined one): mustSeparateOnDesign.

   Writes nothing and takes no lock. */

import { dirname, join, relative, resolve } from 'node:path';
import { existsSync, readdirSync } from 'node:fs';
import {
  BOOKS_ROOT,
  audioDir,
  castJsonPath,
  castReuseCarryoverJsonPath,
  manuscriptEditsJsonPath,
  stateJsonPath,
} from './paths.js';
import { hadCast } from './had-cast.js';
import { bookStateLanguageOrNull, findManuscriptFile } from './scan.js';
import { readSavedVoices } from './saved-voices.js';
import { WaitingVoicesHiddenError } from './voices-waiting.js';
import { ABSENT_RECHECK_MS, existsOnRecheck, onRecheck } from './rename-optional.js';
import { readJson } from './state-io.js';
import { readStateJsonWithRecovery } from './state-migrate.js';
import type { OwnStamp } from './separated-voices.js';
import { castIdHistoryPath, loadCastIdHistoryWithStatus, type CastIdHistory } from '../store/cast-id-history.js';
import { buildCastResolver } from '../store/cast-resolve.js';
import { normaliseBookLanguage } from '../tts/language.js';
import { qwenStorageKey } from '../tts/voice-mapping.js';
import { dropStaleVariants, qwenVariantBaseKey } from './variant-base-rev.js';
import { hasClonedProvenance } from '../tts/clone-engines.js';
import { asRejoining, hasSlot, voiceLinkId, type BorrowableRow } from './borrowed-voice-link.js';
import { sameByName, sameByNameOrRow, type PersonRow, type PersonSide } from './same-person.js';
import { ScanBlindError, assertBookDirStillThere, beginMoveGuard } from './scan-blind.js';
import { scanSeriesFullCharacters } from './series-full-cast-scan.js';

interface CastRow {
  id: string;
  name?: string;
  aliases?: string[];
  notLinkedTo?: Array<{ bookId: string; characterId: string }>;
  voiceId?: string | null;
  ownVoiceId?: string | null;
  sharedVoiceId?: string | null;
  voiceUuid?: string | null;
  overrideTtsVoices?: { qwen?: { name?: string; libraryUuid?: string; designUuid?: string; variants?: object } } | null;
  matchedFrom?: unknown;
  declinedVoiceFrom?: string[] | null;
  declinedVoiceUuids?: string[] | null;
}

interface CastFile {
  characters?: CastRow[];
}

/* A failure whose message is a fixed, path-free sentence telling the user a retry
   can work (a book was unreadable or changed under a separation). Routes answer
   its message instead of their generic one. */
export class RetryableForkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetryableForkError';
  }
}

const UNREADABLE = Symbol('unreadable');

/* The ONE read of a book's state.json in this module (the state-language guard
   pins its stateJsonPath( count per file; noteOutOfSight only asks whether it is there). Throws like any state read; the scan of
   OTHER books catches it, the row's own book does not. */
export async function readBookId(dir: string): Promise<string | undefined> {
  return (await readBookIdentity(dir)).bookId;
}
/* #6665 -- no state only when state.json is missing at two looks. */
export const readBookState = (dir: string) => onRecheck(() => readStateJsonWithRecovery(stateJsonPath(dir)));
type BookIdentity = Awaited<ReturnType<typeof readBookIdentity>>;
/* One book of a scan, as loadOtherBooks read it; `error`: why its state.json did not read. */
type BookRead = {
  held: Awaited<ReturnType<typeof readOtherBookRows>>;
  identity?: BookIdentity;
  error?: unknown;
  /** Its cast.json was not found, though the book had one. */
  hidden?: boolean;
};
async function readBookIdentity(
  dir: string,
): Promise<{
  bookId?: string;
  series?: { author: string; series: string };
  castConfirmed: boolean;
  editEpoch: string;
  /** #7011 -- normalised; none when the book declares none. */
  language?: string;
  /** No state.json at either look. */
  noState: boolean;
}> {
  const state = await readBookState(dir);
  const inSeries = state && state.isStandalone !== true && state.author && state.series;
  return {
    bookId: state?.bookId || undefined,
    series: inSeries ? { author: state.author as string, series: state.series as string } : undefined,
    castConfirmed: state?.castConfirmed === true,
    editEpoch: state?.editEpoch ?? '',
    language: stateLanguage(state),
    noState: !state,
  };
}

/* #7011 -- the language a state.json declares, normalised ("en-US" is "en"), or undefined. */
export function stateLanguage(state: Awaited<ReturnType<typeof readBookState>>): string | undefined {
  const raw = state && bookStateLanguageOrNull(state);
  return raw ? normaliseBookLanguage(raw) : undefined;
}

/* #7011 (owner decision: one voice per language) -- a designed voice has one language in its file,
   so two books share one only when their languages (`stateLanguage`) do not differ. An unknown
   language differs from none. */
export const differentLanguage = (a: string | undefined, b: string | undefined): boolean => !!a && !!b && a !== b;

/** #7007: whether the book's state.json carries the note. One that cannot be read says nothing. */
export const waitingVoicesNoted = (dir: string): Promise<boolean> =>
  readBookState(dir).then(
    (state) => state?.voicesWaiting === true,
    () => false,
  );

/* #6795 -- the proof that a folder with no state.json and no cast.json is a book that was
   analysed, so both are hidden, not one never written. No import writes any of the files below the
   manuscript into a folder that has neither (a sample load copies cast.json before them).
   Without a manuscript the library lists, the folder is what a delete left when it could not remove
   an open file: it is not in the library, so nobody could delete it there. */
export const wasAnalysed = (dir: string): boolean =>
  !!findManuscriptFile(dir) &&
  (existsSync(manuscriptEditsJsonPath(dir)) ||
    existsSync(castReuseCarryoverJsonPath(dir)) ||
    existsSync(castIdHistoryPath(dir)) ||
    (existsSync(audioDir(dir)) && readdirSync(audioDir(dir)).some((n) => n.endsWith('.segments.json'))));

/* #7007 -- whether state.json is not there to carry the `voicesWaiting` note (a backup served for
   it can be from before the note) while the folder shows an analysis. Then only a cast row or a
   waiting file can account for the book's voices. */
async function noteOutOfSight(dir: string): Promise<boolean> {
  if (await existsOnRecheck(stateJsonPath(dir))) return false;
  try {
    return wasAnalysed(dir);
  } catch (e) {
    /* A listing that fails hides whether segments are there; a file named `audio` holds none. */
    return (e as NodeJS.ErrnoException).code !== 'ENOTDIR';
  }
}
/* Of a book whose cast.json two looks did not find: did it have one? */
const castIsHidden = async (dir: string, { castConfirmed, noState }: BookIdentity): Promise<boolean> =>
  noState ? wasAnalysed(dir) : castConfirmed && (await hadCast(dir));

/** #6735 -- castIsHidden for a book this request has read rows of: with no state.json now, it is. */
export async function plannedCastIsHidden(dir: string): Promise<boolean> {
  const identity = await readBookIdentity(dir);
  return identity.noState || castIsHidden(dir, identity);
}

/* F8 (owner decision: "not until confirmed") — is this book's cast confirmed? A
   design in a book whose cast is not shares nothing with the series. Throws like
   any state read. */
export async function readBookCastConfirmed(dir: string): Promise<boolean> {
  return (await readBookIdentity(dir)).castConfirmed;
}

/* Review pass 4 (🟠1) -- the book and generation an unconfirmed design records a uuid
   against (separated-voices.ts `OwnStamp`). `editEpoch` is rotated by Re-parse and
   Start fresh and left alone by Confirm; a state.json that predates it reads ''.
   Undefined when the book has no bookId (nothing to name). Throws like any state read. */
export async function readBookOwnStamp(dir: string): Promise<OwnStamp | undefined> {
  const { bookId, editEpoch } = await readBookIdentity(dir);
  return bookId ? { bookId, editEpoch } : undefined;
}

/* A book whose cast.json (or state.json) could not be read, with what its
   state.json still says about it, if anything (`known`: it was read), and its cast
   rows when only its state.json could not be read. */
interface UnreadableBook {
  dir: string;
  known: boolean;
  bookId?: string;
  series?: { author: string; series: string };
  rows?: CastRow[];
  /** #7007: noted as having voices waiting, and they are out of sight. */
  voicesHidden?: true;
}

const bookIdsOf = (unreadable: UnreadableBook[]): Set<string> =>
  new Set(unreadable.flatMap((b) => (b.bookId ? [b.bookId] : [])));

interface OtherBook {
  dir: string;
  bookId?: string;
  /** The book's author and series (none: a standalone book). */
  series?: { author: string; series: string };
  language?: string;
  rows: CastRow[];
}

/* #6597 -- the rows of a book, from the file they are in now: cast.json, or, when it is
   absent or has no characters (the book waits to be analysed again), the reuse carryover
   (`waiting`). `absent`: there is no cast.json. In a confirmed book that may mean it is hidden and the
   carryover is left from an earlier re-parse (nothing removes it after the next analysis), so the
   My voices delete also asks for the book's analysis cache (voice-library-usage.ts). Throws when the
   file that decides cannot be read, or is a damaged carryover (#6868, `readSavedVoices`). Throws
   `WaitingVoicesHiddenError` when neither file shows a row of a book noted as having voices waiting,
   or of an analysed one whose state.json is not there to say (#7007). `recheck`: false for the link
   walk, which reads the books one after another and would wait once or twice for each with no
   cast. */
export async function readHeldCast<T extends { characters?: unknown[] }>(
  dir: string,
  recheck = true,
): Promise<{ cast: T | null; waiting: boolean; absent: boolean }> {
  /* #6665 -- a file is missing only when it is missing at two looks. */
  const look = () => readJson<T>(castJsonPath(dir));
  const cast = await (recheck ? onRecheck(look) : look());
  const absent = !cast;
  if (cast?.characters?.length) return { cast, waiting: false, absent };
  const carried = await readSavedVoices<T>(dir, recheck);
  if (carried?.characters?.length) return { cast: carried, waiting: true, absent };
  if ((await noteOutOfSight(dir)) || (await waitingVoicesNoted(dir))) throw new WaitingVoicesHiddenError();
  return { cast, waiting: false, absent };
}

/* readHeldCast for ANOTHER book's scan. A parse error or a non-ENOENT read error (a truncated
   file, a transient EBUSY) on a book that is not the one being separated must not fail the
   request, so it is reported as UNREADABLE and the caller decides what that means. Never use
   this for the row's own book: its read failing is a real failure and must keep throwing. */
async function readOtherBookRows(
  dir: string,
): Promise<{ rows: CastRow[]; waiting: boolean; absent: boolean; voicesHidden?: true } | typeof UNREADABLE> {
  try {
    const { cast, waiting, absent } = await readHeldCast<CastFile>(dir);
    return { rows: cast?.characters ?? [], waiting, absent };
  } catch (e) {
    if (e instanceof WaitingVoicesHiddenError) return { rows: [], waiting: true, absent: false, voicesHidden: true };
    console.warn(`[voice-uuid-fork] skipping unreadable cast in ${dir}: ${(e as Error).message}`);
    return UNREADABLE;
  }
}

/* Every OTHER book's readable cast, with its bookId: one bounded pass over the
   library. A book that waits to be analysed again is in `waiting`, apart from `books`:
   only a voice group move writes its file. A book whose cast (or carryover) OR state.json cannot be read is not in `books`
   (without its bookId no link can be matched to it) and is reported in
   `unreadableDirs` so each caller decides what not knowing means. #5426 — a
   library folder it cannot list hides every book inside it. With `failClosed` (the
   voice scan, whose result decides a separation, a link or a clone gate) that
   throws `ScanBlindError`, so the route answers the owner's retryable 409
   `scan_blind`; without it (the read-only share planner) the folder is reported in
   `unreadableDirs` and in `unreadable` as `known: false` with no rows. */
async function loadOtherBooks(
  selfDir: string,
  failClosed = false,
): Promise<{
  books: OtherBook[];
  waiting: OtherBook[];
  unreadableDirs: string[];
  unreadable: UnreadableBook[];
  lost: UnreadableBook[];
}> {
  /* #6665 -- confirmed books whose cast.json is not found, and (#6795) analysed ones with no
     state.json either: they had characters this scan cannot see (castIsHidden). #7007 -- and
     books whose noted waiting voices are out of sight. */
  const lost: UnreadableBook[] = [];
  const out: OtherBook[] = [];
  const waiting: OtherBook[] = [];
  const unreadableDirs: string[] = [];
  const unreadable: UnreadableBook[] = [];
  /* The children of `folder`, or null after recording it as unreadable. */
  const listOrRecord = (folder: string): string[] | null => {
    const names = listDirsOrNull(folder);
    if (names === null) {
      if (failClosed) throw new ScanBlindError(`cannot list ${folder}`);
      unreadableDirs.push(resolve(folder));
      unreadable.push({ dir: resolve(folder), known: false });
    }
    return names;
  };
  const dirs: string[] = [];
  for (const authorName of listOrRecord(BOOKS_ROOT) ?? []) {
    for (const seriesName of listOrRecord(join(BOOKS_ROOT, authorName)) ?? []) {
      for (const titleName of listOrRecord(join(BOOKS_ROOT, authorName, seriesName)) ?? []) {
        const dir = join(BOOKS_ROOT, authorName, seriesName, titleName);
        if (resolve(dir) !== selfDir) dirs.push(dir);
      }
    }
  }
  /* #6795 -- a book with no state.json names no series, so its folder says which one it stops.
     It may be a book lost for good, which must not stop the voices of the whole library. None for a
     standalone writer, as in halfReadBook. */
  const stopsSelf = async (dir: string): Promise<boolean> =>
    dirname(resolve(dir)) === dirname(selfDir) && (await readBookState(selfDir))?.isStandalone !== true;
  /* #6665 -- read together: a book with no cast.json waits for its second look. Each book's
     state.json is read straight after its own cast, which keeps the gap between the two
     short; it still grows with the library. */
  const reads = await Promise.all(
    dirs.map(async (dir): Promise<BookRead> => {
      const held = await readOtherBookRows(dir);
      /* A fail-closed scan reads the state of a book with no cast too: confirmed means lost. */
      if (held !== UNREADABLE && !held.voicesHidden && !held.rows.length && !(failClosed && held.absent)) return { held };
      let identity: BookIdentity;
      try {
        identity = await readBookIdentity(dir);
      } catch (error) {
        return { held, error };
      }
      const absent = failClosed && held !== UNREADABLE && held.absent;
      return { held, identity, hidden: absent && (await castIsHidden(dir, identity)) };
    }),
  );
  for (const [i, dir] of dirs.entries()) {
    const { held, identity, error, hidden } = reads[i];
    /* A book folder renamed or pruned since its series was listed reads as no
       cast: blind, not "no characters" (fail-closed scan only). */
    if (failClosed && held !== UNREADABLE && !held.rows.length) assertBookDirStillThere(dir);
    if (held === UNREADABLE) {
      unreadableDirs.push(resolve(dir));
      /* F1 — its state.json may still say which book and series it is. */
      unreadable.push(
        identity
          ? { dir: resolve(dir), known: true, bookId: identity.bookId, series: identity.series }
          : { dir: resolve(dir), known: false },
      );
      continue;
    }
    /* #7007 -- its waiting voices are out of sight: not read, and had characters. */
    if (held.voicesHidden) {
      if (identity?.noState && !(await stopsSelf(dir))) continue;
      const book: UnreadableBook = identity && !identity.noState
        ? { dir: resolve(dir), known: true, bookId: identity.bookId, series: identity.series }
        : { dir: resolve(dir), known: false };
      book.voicesHidden = true;
      unreadableDirs.push(book.dir);
      unreadable.push(book);
      lost.push(book);
      continue;
    }
    /* #6795 -- anything could be in it. The rows of its carryover count below wherever it is. */
    if (hidden && identity!.noState) {
      if (await stopsSelf(dir)) {
        const book = { dir: resolve(dir), known: false };
        unreadableDirs.push(book.dir);
        unreadable.push(book);
        lost.push(book);
      }
    } else if (hidden) lost.push({ dir: resolve(dir), known: true, bookId: identity!.bookId, series: identity!.series });
    /* The rows of a hidden cast's old carryover count too: they may still be right. */
    if (!held.rows.length) continue;
    if (!identity) {
      console.warn(`[voice-uuid-fork] skipping unreadable state.json in ${dir}: ${(error as Error).message}`);
      unreadableDirs.push(resolve(dir));
      unreadable.push({ dir: resolve(dir), known: false, rows: held.rows });
      continue;
    }
    /* #6665 -- no id may be a folder renamed between the two reads. */
    if (failClosed && !identity.bookId) assertBookDirStillThere(dir);
    const { bookId, series, language } = identity;
    (held.waiting ? waiting : out).push({ dir, bookId, series, language, rows: held.rows });
  }
  return { books: out, waiting, unreadableDirs, unreadable, lost };
}

export interface LinkFollower {
  dir: string;
  bookId: string;
  characterId: string;
}

const rowKey = (dir: string, id: string): string => `${resolve(dir)}|${id}`;

/** A book's id history, by its folder. */
export type Histories = (dir: string) => Promise<CastIdHistory>;

/* The histories of `readHistories` that are no evidence of anything: no readable file. */
const unread = new WeakSet<CastIdHistory>();

/* #6735 -- cast-id-history.json can be hidden or locked briefly, so an absent or busy (#6862) one
   is looked at again. Most books have none: all are read together, and those share one wait. */
export async function readHistories(dirs: string[]): Promise<Map<string, CastIdHistory>> {
  const out = new Map<string, CastIdHistory>();
  /* Answers the folders where the file was not found or was busy. */
  const look = async (list: string[]): Promise<string[]> => {
    const reads = await Promise.all(
      list.map(async (dir) => ({ dir, ...(await loadCastIdHistoryWithStatus(dir)) })),
    );
    for (const r of reads) {
      out.set(resolve(r.dir), r.history);
      if (r.status !== 'ok') unread.add(r.history);
    }
    return reads.filter((r) => r.status === 'absent' || r.busy).map((r) => r.dir);
  };
  const absent = await look(dirs);
  if (absent.length) {
    await new Promise((r) => setTimeout(r, ABSENT_RECHECK_MS));
    await look(absent);
  }
  return out;
}

/* One read for all of `dirs`, made when a link first names an id its book does not have now: with
   no such link nothing is read and nothing waits. */
function sharedHistories(dirs: string[]): Histories {
  let all: ReturnType<typeof readHistories> | undefined;
  return async (dir) => {
    all ??= readHistories(dirs);
    return (await all).get(resolve(dir)) ?? (await readHistories([dir])).get(resolve(dir))!;
  };
}

/* What "holds the voice" means: a row on the uuid, or (for a row that never got a
   uuid) a row on the same legacy key `qwen-<voiceId ?? id>`. */
export type VoiceHolds = (row: CastRow) => boolean;
export const holdsUuid =
  (uuid: string): VoiceHolds =>
  (y) =>
    y.voiceUuid === uuid;
export const holdsLegacyKey =
  (linkId: string): VoiceHolds =>
  (y) =>
    !y.voiceUuid && (y.voiceId ?? y.id) === linkId;

/* The voice a row holds right now: its uuid, or its legacy key. */
export const voiceHeldBy = (row: CastRow): VoiceHolds =>
  row.voiceUuid ? holdsUuid(row.voiceUuid) : holdsLegacyKey(row.voiceId ?? row.id);

type MatchedFrom = { bookId?: string; characterId?: string } | null | undefined;

/* The rows in other books whose `matchedFrom` chain leads down to X (Three links
   to X, Four links to Three, ...), among rows holding the voice, in breadth-first
   order. The graph is the one library scan in `others`; a visited set makes a
   cycle terminate. A row off the voice is no node, so it cuts the chain: what
   links to it stays. Each hop resolves the link's characterId through the linked
   book's live cast and id history.
   P10-1 (owner decision: stop at the declined book): a row in a book X declined
   (`declined`: the decline's `fromBookId` plus X's `declinedVoiceFrom`) is never a
   follower, however a link cycle reaches it (Confirm's auto-match links an earlier
   book to a later one too). It cuts the chain there, and it holds the voice. */
async function chainFollowers(
  selfDir: string,
  character: { id: string },
  holds: VoiceHolds,
  others: OtherBook[],
  declined: ReadonlySet<string>,
  histories: Histories,
  /* X's own rows, when they are not in cast.json. */
  ownRows?: CastRow[],
  /* A row that is no follower, but whose own followers count. */
  passes: (row: CastRow, book: OtherBook) => boolean = () => false,
  /* #6665 -- the id the caller's own read of the library gave: a second look could disagree. */
  knownBookId?: string,
): Promise<LinkFollower[]> {
  const selfBookId = knownBookId ?? (await readBookId(selfDir));
  if (!selfBookId) return []; // a book with no id cannot be named by a link
  type Resolver = ReturnType<typeof buildCastResolver<CastRow>>;
  const rowsByDir = new Map<string, CastRow[]>();
  const resolvers = new Map<string, Resolver>();
  interface Node {
    dir: string;
    bookId: string;
    id: string;
    rows: () => Promise<CastRow[]>;
  }
  const names = async (z: Node, characterId: string): Promise<boolean> => {
    if (characterId === z.id) return true;
    let rows = rowsByDir.get(z.dir);
    if (!rows) rowsByDir.set(z.dir, (rows = await z.rows()));
    /* An id the book has now is that row: no history can make it Z. */
    if (rows.some((c) => c.id === characterId)) return false;
    let resolver = resolvers.get(z.dir);
    if (!resolver) {
      resolver = buildCastResolver<CastRow>(rows, await histories(z.dir));
      resolvers.set(z.dir, resolver);
    }
    return resolver.resolve(characterId)?.character.id === z.id;
  };

  const selfRows = async () =>
    ownRows ?? (await onRecheck(() => readJson<CastFile>(castJsonPath(selfDir))))?.characters ?? []; // #6665
  const queue: Node[] = [{ dir: selfDir, bookId: selfBookId, id: character.id, rows: selfRows }];
  const visited = new Set([rowKey(selfDir, character.id)]);
  const followers: LinkFollower[] = [];
  for (let z = queue.shift(); z; z = queue.shift()) {
    for (const book of others) {
      /* A book with no bookId cannot be locked by id (no route can move it either),
         so it cannot be moved with X: it stays on the voice. */
      if (!book.bookId || declined.has(book.bookId)) continue;
      for (const y of book.rows) {
        const holdsIt = holds(y);
        if (!holdsIt && !passes(y, book)) continue;
        const key = rowKey(book.dir, y.id);
        if (visited.has(key)) continue;
        const mf = y.matchedFrom as MatchedFrom;
        if (!mf?.bookId || mf.bookId !== z.bookId) continue;
        if (!(await names(z, mf.characterId ?? y.id))) continue;
        visited.add(key);
        if (holdsIt) followers.push({ dir: book.dir, bookId: book.bookId, characterId: y.id });
        const rows = book.rows;
        queue.push({ dir: book.dir, bookId: book.bookId, id: y.id, rows: async () => rows });
      }
    }
  }
  return followers;
}

export interface VoiceScan {
  /** #6665 -- what to call a book whose cast this scan did not find: a confirmed one of X's series,
      or (#6795) any whose state.json is hidden too. */
  lostCast?: string;
  /** #7007: a series book whose noted waiting voices are out of sight: its label. */
  waitingHidden?: string;
  /** Every other book's readable cast, as this scan read it. */
  books: OtherBook[];
  /** #7011 -- the language of X's own book. */
  language?: string;
  /** #6735 -- the id histories of this scan's books and X's own: a plan made from the scan takes
      these, so the wait is paid once. */
  histories: Histories;
  /** #6597 -- other books that wait to be analysed again, their rows read from the reuse
      carryover. Kept out of `books`: whoever writes those writes cast.json. */
  waiting: OtherBook[];
  /** Rows in other books whose link chain leads down to X and that hold its voice: they move with it. */
  followers: LinkFollower[];
  /** A row in another readable book that is NOT a follower holds X's voice. */
  heldElsewhere: boolean;
  /** #6836 -- a row in a waiting book holds X's voice, a follower of X's included. */
  waitingOnVoice: boolean;
  /** #6836 -- the same, for a row that does not follow X by link. */
  heldWaiting: boolean;
  /** Readable and waiting bookIds with a row on X's voice that is NOT a follower. */
  holderBookIds: Set<string>;
  /** Folders of the other books that could not be read (anything could be in them). */
  unreadableDirs: string[];
  /** #6597 -- the bookIds of those whose state.json could still be read: a link to one of them
      is not a link to a book that is gone. */
  unreadableBookIds?: ReadonlySet<string>;
  /** F1 — a book that could not be read may be in X's follower chain: it is in X's
      series (or its series cannot be told), and it is not a book X declines. What to call it. */
  chainUnreadable?: string;
  /** Review pass 3 (C) — a book that could not be read may hold X's voice: it is in X's
      series (or its series cannot be told) and its rows, when they read, include one
      on the voice. An unconfirmed design isolates on this (never refuses). */
  unreadableMayHold?: boolean;
  /** F1 — rows a decline LEFT BEHIND: the chain that leads down to X among rows
      still on the voice X left (a uuid on X's `declinedVoiceUuids`, or, for a
      legacy decline, X's legacy key). Only for a row that carries the marker. */
  stranded?: LinkFollower[];
}

/* One bounded pass over the library: who else holds X's voice, split into X's
   followers (the whole chain) and everyone else. Read-only and lock-free; the separation
   re-runs it inside the locks it takes. `fromBookId` is the book a decline is
   declining (not yet on X's `declinedVoiceFrom`); it and X's declined books are
   never followers (chainFollowers). */
export async function scanVoiceHolders(
  bookDir: string,
  character: {
    id: string;
    voiceId?: string | null;
    voiceUuid?: string | null;
    declinedVoiceFrom?: string[] | null;
    declinedVoiceUuids?: string[] | null;
  },
  holds: VoiceHolds,
  fromBookId?: string,
): Promise<VoiceScan> {
  const selfDir = resolve(bookDir);
  /* #5426 — a book moved while the walk ran may sit in a folder it already passed. */
  const endMoveGuard = beginMoveGuard();
  const { books, waiting, unreadableDirs, unreadable, lost } = await loadOtherBooks(selfDir, true);
  const declined = new Set([...(character.declinedVoiceFrom ?? []), ...(fromBookId ? [fromBookId] : [])]);
  const histories = sharedHistories([selfDir, ...[...books, ...waiting].map((b) => b.dir)]);
  const followers = await chainFollowers(selfDir, character, holds, books, declined, histories);
  /* F1 (owner decision: refuse while unreadable) — every link is series-scoped
     (link-prior, the linker and Confirm's matcher all are), so only a book of X's
     own series can be in its chain. A declined book is never a follower (P10-1),
     and a book with no bookId cannot be one either. A book whose state.json cannot
     be read is judged by its cast rows when those read (review pass 1: does a row
     on X's voice link to X or a follower's book?); one whose cast.json cannot be
     read either counts. */
  const selfIdentity = await readBookIdentity(selfDir);
  const selfSeries = selfIdentity.series;
  const sameSeries = (s?: { author: string; series: string }): boolean =>
    !!s && !!selfSeries && s.author === selfSeries.author && s.series === selfSeries.series;
  const unreadableMayHold = unreadable.some((b) =>
    b.known ? sameSeries(b.series) : b.rows ? b.rows.some(holds) : true,
  );
  /* F1 — the rows a decline left behind (before this rule, a decline went through
     with a chain member unreadable): linked down to X, on the voice X left. */
  const leftUuids = character.declinedVoiceUuids ?? [];
  const linkId = character.voiceId ?? character.id;
  const leftBehind: VoiceHolds = (y) =>
    y.voiceUuid ? y.voiceUuid !== character.voiceUuid && leftUuids.includes(y.voiceUuid) : !leftUuids.length && (y.voiceId ?? y.id) === linkId;
  const chainBookIds = new Set([selfIdentity.bookId, ...followers.map((f) => f.bookId)].filter(Boolean) as string[]);
  const linksIntoChain = (rows: CastRow[]): boolean =>
    rows.some((y) => (holds(y) || leftBehind(y)) && chainBookIds.has((y.matchedFrom as MatchedFrom)?.bookId ?? ''));
  const chainBook = unreadable.find((b) =>
    b.known ? !!b.bookId && !declined.has(b.bookId) && sameSeries(b.series) : b.rows ? linksIntoChain(b.rows) : true,
  );
  const stranded =
    character.declinedVoiceFrom?.length && character.voiceUuid ? await chainFollowers(selfDir, character, leftBehind, books, declined, histories) : [];
  const followed = new Set(followers.map((f) => rowKey(f.dir, f.characterId)));
  const holderBookIds = new Set<string>();
  let heldElsewhere = false;
  for (const b of books) {
    for (const y of b.rows) {
      if (!holds(y) || followed.has(rowKey(b.dir, y.id))) continue;
      heldElsewhere = true;
      if (b.bookId) holderBookIds.add(b.bookId);
    }
  }
  /* #6836 -- a waiting book's rows hold the voice too. Its followers are told by a second walk
     with those books among the others: they stay out of `followers`, whose writer writes
     cast.json. */
  const waitingOnVoice = waiting.some((b) => b.rows.some(holds));
  const followedWaiting = new Set(
    (waitingOnVoice ? await chainFollowers(selfDir, character, holds, [...books, ...waiting], declined, histories) : []).map((f) =>
      rowKey(f.dir, f.characterId),
    ),
  );
  let heldWaiting = false;
  for (const b of waiting) {
    for (const y of b.rows) {
      if (!holds(y) || followedWaiting.has(rowKey(b.dir, y.id))) continue;
      heldWaiting = true;
      if (b.bookId) holderBookIds.add(b.bookId);
    }
  }
  endMoveGuard();
  const lostBook = lost.find((b) => !b.known || sameSeries(b.series));
  const lostCast = lostBook && (await bookCalled(lostBook.dir));
  const hiddenBook = lost.find((b) => b.voicesHidden && (!b.known || sameSeries(b.series)));
  const waitingHidden = hiddenBook && (await bookCalled(hiddenBook.dir));
  const chainUnreadable = chainBook && (await bookCalled(chainBook.dir));
  const unreadableBookIds = bookIdsOf(unreadable);
  return {
    books,
    language: selfIdentity.language,
    histories,
    waiting,
    followers,
    heldElsewhere,
    waitingOnVoice,
    heldWaiting,
    holderBookIds,
    unreadableDirs,
    unreadableBookIds,
    chainUnreadable,
    unreadableMayHold,
    stranded,
    lostCast,
    waitingHidden,
  };
}

/* #6585 -- does a row a series write does not write render the file `row` renders? `writes` are
   the rows it writes (by bookId) as one character; a row that follows one of them by link is
   that character too. A book that cannot be read counts when it may hold the file, and so does
   a library that cannot be listed: the caller only copies the voice. `rows`: the row's own
   book. Read-only and lock-free. */
export async function voiceFileRenderedOutside(
  bookDir: string,
  rows: CastRow[],
  row: CastRow,
  writes: ReadonlyMap<string, readonly string[]>,
): Promise<boolean> {
  const key = qwenStorageKey(row, row.id);
  const holds: VoiceHolds = (y) => isOnStorageKey(y) && qwenStorageKey(y, y.id) === key;
  let scan: VoiceScan;
  try {
    scan = await scanVoiceHolders(bookDir, row, holds);
  } catch (e) {
    if (e instanceof ScanBlindError) return true;
    throw e;
  }
  if (scan.unreadableMayHold) return true;
  const selfDir = resolve(bookDir);
  /* #6836 -- a waiting book's rows render the file too. */
  const books = [{ dir: selfDir, bookId: await readBookId(selfDir), rows }, ...scan.books, ...scan.waiting];
  const mine = new Set<string>();
  for (const book of books) {
    for (const id of (book.bookId && writes.get(book.bookId)) || []) {
      const written = book.rows.find((c) => c.id === id);
      if (!written) continue;
      mine.add(rowKey(book.dir, id));
      const others = books.filter((o) => o !== book) as OtherBook[];
      for (const f of await chainFollowers(resolve(book.dir), written, holds, others, new Set(), scan.histories)) {
        mine.add(rowKey(f.dir, f.characterId));
      }
    }
  }
  return books.some((b) => b.rows.some((y) => holds(y) && !mine.has(rowKey(b.dir, y.id))));
}

/** `unlinked`: moves with no link of her own: in a left-behind group by who she is (#6597), or one
    of a language's rows (#7011). */
export type GroupMember = LinkFollower & { unlinked?: true };

/* #6429 -- a row with a voice of its own and the rows in other books that follow it by link
   are one character, so they move and are redesigned together. */
export interface VoiceGroup {
  /** The key the row with the own-voice mark renders. */
  key: string;
  /** That row first, then its followers, nearest first. A left-behind group has no such first
      row: every member is a follower, nearest to the departed row first. */
  members: GroupMember[];
  /** #6597 -- set for a left-behind group: the row its members were left by, which names the
      group's copy. #7011 -- or for the rows of one language, which have no such row either. */
  departed?: string;
  /** A key some follower was already moved to, when a move stopped half way. */
  movedTo?: string;
}

export interface VoiceGroups {
  /** The writer's group: more than the writer, or a writer nothing else would move (#6597). */
  own?: VoiceGroup & { heldOutside: boolean };
  /** When the writer is in no group: the other groups on the writer's key. */
  holders: VoiceGroup[];
}

/* Does `row` render the file under its own storage key? A library slot with no uuid does not. */
const rendersStorageKey = (row: CastRow): boolean =>
  !(row.overrideTtsVoices?.qwen?.libraryUuid && !row.voiceUuid);

/* Is `row` on the file under its own storage key? By its uuid whether or not it has a slot: its next
   design writes that file. With neither, the key is only its id, which rows of any book can have. */
const isOnStorageKey = (row: CastRow): boolean => (!!row.voiceUuid || hasSlot(row as never)) && rendersStorageKey(row);

export const hasOwnMark = (row: CastRow): boolean =>
  !!row.ownVoiceId && row.ownVoiceId === row.voiceId && hasSlot(row as never) && rendersStorageKey(row);

/* What a group's copy is recorded for: its marked row. */
export const groupRootId = (bookId: string, characterId: string): string => `${bookId}|${characterId}`;

/* #7011 -- or the language whose rows it was made for. #7060 -- `apartIn`: a book whose series (a
   standalone book: itself) names the group too. A key from a row with no voiceUuid is only
   `qwen-<character id>`, which two series can each use for a different person. A retry looks for a
   finished move under this id again. The author and series can be edited before that retry; the
   series can then end on two ids, both with the old sound. */
const languageGroupId = (language: string, apartIn?: OtherBook): string => {
  if (!apartIn) return `language ${language}`;
  const { series, bookId } = apartIn;
  return `language ${language} ${JSON.stringify(series ? [series.author, series.series] : [bookId])}`;
};
export const isLanguageGroup = (group: VoiceGroup): boolean => !!group.departed?.startsWith('language ');

/* #3992 — the character vanished (deleted, merged away) between an early read and
   the locked write of its separation. There is no uuid to design under, and
   falling back to the one read before would write the earlier book's
   `qwen-<uuid>.pt`, so the request fails instead. Routes answer 404. */
export class CharacterGoneError extends Error {
  constructor(message = 'Character no longer exists.') {
    super(message);
    this.name = 'CharacterGoneError';
  }
}

interface At {
  book: OtherBook;
  row: CastRow;
}

const atKey = ({ book, row }: At): string => rowKey(book.dir, row.id);

/* The books of one read of the library, and the walk along their links. */
interface Library {
  books: OtherBook[];
  /** The row `at.row` is linked to, through that book's id history. */
  linked(at: At): Promise<At | undefined>;
  /** #6735 -- its link names an id that book does not have, and the book shows no history: the
      character may have retired the id (the file is hidden) or be gone, and nothing says which. */
  lost(at: At): Promise<boolean>;
}

function libraryOf(books: OtherBook[], histories: Histories): Library {
  const byId = new Map<string, { book: OtherBook; rows: Map<string, CastRow> }>();
  for (const book of [...books].reverse()) {
    if (book.bookId) byId.set(book.bookId, { book, rows: new Map([...book.rows].reverse().map((c) => [c.id, c])) });
  }
  const resolvers = new Map<OtherBook, ReturnType<typeof buildCastResolver<CastRow>>>();
  return {
    books,
    async linked({ row }) {
      const mf = row.matchedFrom as MatchedFrom;
      const there = mf?.bookId ? byId.get(mf.bookId) : undefined;
      if (!there) return undefined;
      const id = mf!.characterId ?? row.id;
      let found = there.rows.get(id);
      if (!found) {
        let resolver = resolvers.get(there.book);
        if (!resolver) {
          resolver = buildCastResolver<CastRow>(there.book.rows, await histories(there.book.dir));
          resolvers.set(there.book, resolver);
        }
        found = resolver.resolve(id)?.character;
      }
      return found && { book: there.book, row: found };
    },
    async lost({ row }) {
      const mf = row.matchedFrom as MatchedFrom;
      const there = mf?.bookId ? byId.get(mf.bookId) : undefined;
      if (!there || row.declinedVoiceFrom?.includes(mf!.bookId!)) return false;
      return !there.rows.has(mf!.characterId ?? row.id) && unread.has(await histories(there.book.dir));
    },
  };
}

/* #6283 -- the row whose voice `at` shares on purpose, when that row is on the file: she changes
   with that character. A mark that names her own id is no such share, and one with a voice of her
   own left it. Of several rows with that
   id, the one her own link leads to, then one of her book, then one that `here` accepts. */
async function sharedWith(
  library: Library,
  at: At,
  onFile: (row: CastRow) => boolean,
  here: (at: At) => Promise<boolean>,
): Promise<At | undefined> {
  const { sharedVoiceId, voiceId, id } = at.row;
  if (!sharedVoiceId || sharedVoiceId !== voiceId || sharedVoiceId === id) return undefined;
  const hosts = library.books.flatMap((book) =>
    book.rows
      .filter((row) => row.id === sharedVoiceId && onFile(row) && !hasOwnMark(row))
      .map((row) => ({ book, row })),
  );
  if (hosts.length < 2) return hosts[0];
  const seen = new Set([atKey(at)]);
  for (let up = await library.linked(at); up && !seen.has(atKey(up)); up = await library.linked(up)) {
    const host = hosts.find((h) => atKey(h) === atKey(up!));
    if (host) return host;
    seen.add(atKey(up));
  }
  const near = hosts.find((h) => h.book === at.book);
  if (near) return near;
  for (const h of hosts) if (await here(h)) return h;
  return hosts[0];
}

/* #6601 -- did a design from the re-voice window move `row`, on a My voice, onto `key` with the
   rows that follow it? Its slot still names the My voice until Approve, so the slot says it left.
   `designUuid` is written by that move alone, and an assignment drops it. */
const windowMovedTo = (row: CastRow, key: string): boolean => {
  const uuid = row.voiceUuid;
  return !!uuid && row.overrideTtsVoices?.qwen?.designUuid === uuid && key === `qwen-${uuid}`;
};

/* #6597 -- where the walk up `matchedFrom` from a row on the file ends:
   - `here`: on the file, or it cannot be told (an unreadable book, a link with no character id);
   - `apart`: at a row that heads a group of her own (own-voice mark, the window's design);
   - `moved`: at a character on another file now. `leftHere`: she is linked in turn to a row still
     on the file, so she left that one, and her followers with her;
   - `gone`: the book, cast or row is not there, on a loop, or the last row has no slot and no link.
     `lost` (#6735): the row may be there under a retired id (Library.lost);
   `holder`: the topmost row passed that has a slot on the file. `depth`: how far away the end is. */
type Ending = { holder: At; depth: number } & (
  | { kind: 'here' | 'apart' }
  | { kind: 'moved'; departed: string; leftHere: boolean }
  | { kind: 'gone'; departed: string; lost?: boolean }
);

interface LeftMember extends At {
  depth: number;
}

/* #6597 -- the rows on the file at `key` that were left behind there, as groups: each is told by the
   row it was left by. Rows of one group change together and are kept from everybody else.

   A row left by a character on another file is always in one, with all that character left. A row
   whose source is gone is in one unless another copy of her still speaks with the file: then she
   changes with that one. A row of the same name, in one series, is in the group too, with no link of
   her own as well: she and the left-behind row stay one voice. Not across a character who
   left the file's own row (`leftHere`), as that one's followers went with her.

   A row whose link is lost (#6735) may follow a character who is moving off this file, so it
   never counts as changing with a namesake that stays: the lost rows are groups of their own.

   `copyGroup`: the group a half-finished move made the file at a key for, when it was copied from
   `key`; a row on such a copy counts as on `key`, for that group alone. */
async function leftGroupsOn(
  library: Library,
  key: string,
  copyGroup: (fileKey: string) => string | undefined = () => undefined,
  unreadable: ReadonlySet<string> = new Set(),
): Promise<Map<string, { departed: string; members: LeftMember[] }>> {
  /* Does the row have a Qwen slot that renders the file? Never `voiceUuid` alone: a cleared
     character can keep her old one. */
  const fileOf = new Map<CastRow, string | undefined>();
  const slotKey = (row: CastRow): string | undefined => {
    if (!fileOf.has(row)) fileOf.set(row, hasSlot(row as never) ? qwenVariantBaseKey(row) : undefined);
    return fileOf.get(row);
  };
  const copyOf = (row: CastRow): string | undefined => {
    const file = slotKey(row);
    return file && file !== key ? copyGroup(file) : undefined;
  };
  const onFile = (row: CastRow): boolean => slotKey(row) === key || !!copyOf(row);

  /* The character at `from` is on another file: is she linked to a row still on this one? */
  const leftHere = async (from: At, path: ReadonlySet<string>): Promise<boolean> => {
    const seen = new Set<string>();
    for (let at: At | undefined = from; at && !seen.has(atKey(at)); at = await library.linked(at)) {
      if (slotKey(at.row) === key) return !path.has(atKey(at));
      seen.add(atKey(at));
    }
    return false;
  };

  /* #7011 -- `next`, which `at` is linked to, is on another file because her book is in another language:
     that says nothing about `at`. The row on the file that her own links lead to, or `next`. */
  const pastOtherLanguage = async (at: At, next: At | undefined): Promise<At | undefined> => {
    const seen = new Set<string>();
    let past = next;
    while (past && !seen.has(atKey(past)) && slotKey(past.row) && !onFile(past.row)) {
      if (!differentLanguage(at.book.language, past.book.language)) return next;
      seen.add(atKey(past));
      past = await library.linked(past);
    }
    return past && slotKey(past.row) && onFile(past.row) ? past : next;
  };

  /* Do her links lead, along rows on the file or with no voice, to one with a voice of her own? */
  const followsMarked = async (from: At): Promise<boolean> => {
    const seen = new Set<string>();
    for (let at = await library.linked(from); at && (onFile(at.row) || !slotKey(at.row)) && !seen.has(atKey(at)); at = await library.linked(at)) {
      if (hasOwnMark(at.row)) return true;
      seen.add(atKey(at));
    }
    return false;
  };

  const endings = new Map<string, Ending>();
  const walking = new Set<string>();
  /* The rows whose ending is that of the character they share with, and that character's row. */
  const sharers = new Map<string, string>();
  const endOf = async (start: At): Promise<Ending> => {
    const known = endings.get(atKey(start));
    if (known) return known;
    /* Two rows that share with each other. */
    if (walking.has(atKey(start))) return { kind: 'here', holder: start, depth: 0 };
    walking.add(atKey(start));
    const end = await walk(start);
    walking.delete(atKey(start));
    endings.set(atKey(start), end);
    return end;
  };
  const walk = async (start: At): Promise<Ending> => {
    const path: At[] = [];
    let at = start;
    let holder = start;
    /* What the last link followed named. */
    let named = '';
    for (let depth = 0; ; depth++) {
      if (hasOwnMark(at.row)) return { kind: 'apart', holder, depth };
      const host =
        slotKey(at.row) && (await sharedWith(library, at, onFile, async (h) => (await endOf(h)).kind === 'here'));
      if (host) {
        if (await followsMarked(at)) return { kind: 'apart', holder, depth };
        const end = await endOf(host);
        if (at === start) sharers.set(atKey(at), atKey(host));
        return { ...end, depth: end.depth + depth + 1 };
      }
      path.push(at);
      if (slotKey(at.row)) holder = at;
      const mf = at.row.matchedFrom as MatchedFrom;
      if (!mf?.bookId) {
        /* No link: a row with a slot ends the walk on the file (or was never linked at all). */
        return slotKey(at.row) ? { kind: 'here', holder, depth } : { kind: 'gone', holder, depth, departed: named };
      }
      named = groupRootId(mf.bookId, mf.characterId ?? at.row.id);
      const next = await pastOtherLanguage(at, await library.linked(at));
      if (!next) {
        if (unreadable.has(mf.bookId)) return { kind: 'here', holder, depth };
        return { kind: 'gone', holder, depth, departed: named, lost: await library.lost(at) };
      }
      const loopAt = path.findIndex((p) => atKey(p) === atKey(next));
      if (loopAt >= 0) {
        const loop = path.slice(loopAt);
        /* The same id whichever row of the loop the walk starts from. */
        const departed = loop.map((p) => groupRootId(p.book.bookId!, p.row.id)).sort()[0];
        return { kind: 'gone', holder: loop.find((p) => slotKey(p.row)) ?? holder, depth, departed };
      }
      /* She follows a row the window's design put on this file: they change together. */
      if (windowMovedTo(next.row, key)) return { kind: 'apart', holder, depth };
      if (slotKey(next.row) && !onFile(next.row)) {
        if (!mf.characterId) return { kind: 'here', holder, depth };
        return {
          kind: 'moved',
          holder,
          depth,
          departed: groupRootId(next.book.bookId!, next.row.id),
          leftHere: await leftHere(next, new Set(path.map(atKey))),
        };
      }
      at = next;
    }
  };

  /* A row needs no `voiceUuid`: an old voice's file is named after its link id. */
  const rows: Array<At & { end: Ending; copy?: string; linkedTo?: At }> = [];
  for (const book of library.books) {
    for (const row of book.rows) {
      if (!onFile(row) || row.overrideTtsVoices?.qwen?.libraryUuid || hasClonedProvenance(row, 'qwen')) continue;
      const end = await endOf({ book, row });
      if (end.kind === 'apart') continue;
      const linkedTo = sharers.has(rowKey(book.dir, row.id)) ? await library.linked({ book, row }) : undefined;
      rows.push({ book, row, end, copy: copyOf(row), linkedTo });
    }
  }
  const groups = new Map<string, { departed: string; members: LeftMember[] }>();
  if (!rows.some((r) => r.end.kind === 'moved' || r.end.kind === 'gone')) return groups;

  const parent = new Map<string, string>();
  const find = (k: string): string => {
    let top = k;
    for (let up = parent.get(top); up; up = parent.get(top)) top = up;
    return top;
  };
  const join = (a: string, b: string): void => {
    const [x, y] = [find(a), find(b)];
    if (x !== y) parent.set(x, y);
  };
  const sides = rows.map(({ book, row }): PersonSide<PersonRow> => ({
    row: { ...row, name: row.name ?? '' } as PersonRow,
    bookId: book.bookId ?? '',
    linkId: voiceLinkId(asRejoining(row as BorrowableRow), book.rows as BorrowableRow[]),
  }));
  const inSeries = (a: OtherBook, b: OtherBook): boolean =>
    a === b || (!!a.series && a.series.author === b.series?.author && a.series.series === b.series.series);
  const at = new Map(rows.map((r, i) => [atKey(r), i]));
  /* One who shares with such a follower went nowhere herself, unless the two are one person. */
  const strays = (i: number): boolean => {
    const { end } = rows[i];
    if (end.kind !== 'moved' || !end.leftHere) return false;
    const host = at.get(sharers.get(atKey(rows[i])) ?? '');
    return host === undefined || sameByName(sides[i], sides[host]);
  };
  const lost = (end: Ending): boolean => end.kind === 'gone' && !!end.lost;
  rows.forEach((x, i) => {
    join(atKey(x), atKey(x.end.holder));
    if (x.end.kind === 'moved') join(atKey(x), `moved ${x.end.departed}`);
    /* One who shares on purpose keeps the row that her own link names too. */
    if (x.linkedTo && onFile(x.linkedTo.row)) join(atKey(x), atKey(x.linkedTo));
    /* Who she is, is asked for the topmost row: the rows below change as she does. */
    if (strays(i) || atKey(x) !== atKey(x.end.holder)) return;
    rows.forEach((y, j) => {
      if (i === j || strays(j) || find(atKey(x)) === find(atKey(y)) || !inSeries(x.book, y.book)) return;
      if (lost(x.end) !== lost(y.end)) return;
      /* Beside a row that was left by somebody who still exists, an equal id proves nothing. */
      const same = x.end.kind === 'moved' || y.end.kind === 'moved' ? sameByName : sameByNameOrRow;
      if (same(sides[i], sides[j])) join(atKey(x), atKey(y));
    });
  });
  const together = new Map<string, typeof rows>();
  for (const r of rows) {
    const top = find(atKey(r));
    together.set(top, [...(together.get(top) ?? []), r]);
  }
  for (const all of together.values()) {
    const left = (kind: 'moved' | 'gone'): string[] =>
      all.flatMap(({ end }) => (end.kind === kind ? [end.departed] : [])).sort();
    const moved = left('moved')[0];
    /* A copy of her on the file speaks for those whose source is gone. */
    if (!moved && all.some((r) => !r.copy && r.end.kind === 'here')) continue;
    const departed = moved ?? left('gone')[0];
    if (!departed) continue;
    const group = groups.get(departed) ?? { departed, members: [] };
    for (const { book, row, end, copy } of all) {
      if (copy && copy !== departed) continue;
      group.members.push({ book, row, depth: end.depth + (end.kind === 'here' ? all.length + 1000 : 0) });
    }
    groups.set(departed, group);
  }
  for (const [name, g] of groups) {
    if (g.members.length) g.members.sort((a, b) => a.depth - b.depth);
    else groups.delete(name);
  }
  return groups;
}

/* The groups a write to the writer's key has to reckon with. `others` is scanVoiceHolders'
   read of the library; `copyRecord` answers the record a move leaves on its copy, which is
   how a follower moved before its group's move stopped is still found. Only a copy made for
   that group's own marked row counts: any other copy is a voice of the row's own. `leaving`: the writer is
   about to leave its key (a "Don't reuse" separation, an unconfirmed book's isolation), so its
   own group is not asked for, only the others. Read-only. */
export async function planVoiceGroups(
  bookDir: string,
  writerId: string,
  others: OtherBook[],
  copyRecord: (key: string) => Promise<{ from: string[]; groupRoot?: string }>,
  leaving = false,
  unreadable: ReadonlySet<string> = new Set(),
  writerBookId?: string,
  /* The scan's, when `others` came from one. */
  histories: Histories = sharedHistories([resolve(bookDir), ...others.map((b) => b.dir)]),
): Promise<VoiceGroups> {
  const selfDir = resolve(bookDir);
  const selfRows = (await onRecheck(() => readJson<CastFile>(castJsonPath(selfDir))))?.characters ?? []; // #6665
  const identity = await readBookIdentity(selfDir);
  const self: OtherBook = {
    dir: selfDir,
    bookId: writerBookId ?? identity.bookId,
    series: identity.series,
    language: identity.language,
    rows: selfRows,
  };
  const books = [self, ...others].filter((b) => !!b.bookId);
  const writer = selfRows.find((c) => c.id === writerId);
  /* #6665 -- not there is not "nothing to move": a later read may find it and write. */
  if (!writer) throw new CharacterGoneError();
  if (!self.bookId) return { holders: [] };
  const keyOf = (row: CastRow): string => qwenStorageKey(row, row.id);
  const records = new Map<string, { from: string[]; groupRoot?: string }>();
  for (const row of [writer, ...books.flatMap((b) => b.rows)]) {
    const key = keyOf(row);
    if (!records.has(key)) records.set(key, await copyRecord(key));
  }
  /* Is the file at `fileKey` the voice at `key`, as the group of `root` has it? */
  const copyOf = (fileKey: string, key: string, root: { book: OtherBook; row: CastRow }): boolean => {
    const record = records.get(fileKey);
    return record?.groupRoot === groupRootId(root.book.bookId!, root.row.id) && record.from.includes(key);
  };

  const copyGroupOf =
    (key: string) =>
    (fileKey: string): string | undefined => {
      const record = records.get(fileKey);
      return record?.from.includes(key) ? record.groupRoot : undefined;
    };
  /* #6597 -- the left-behind group on `key` that `at` is in. */
  const library = libraryOf(books, histories);
  const leftOn = new Map<string, ReturnType<typeof leftGroupsOn>>();
  const leftGroup = async (at: At, key: string): Promise<VoiceGroup | undefined> => {
    if (!leftOn.has(key)) leftOn.set(key, leftGroupsOn(library, key, copyGroupOf(key), unreadable));
    const found = [...(await leftOn.get(key)!).values()].find((g) => g.members.some((m) => atKey(m) === atKey(at)));
    if (!found) return undefined;
    const moved = found.members.find((m) => keyOf(m.row) !== key);
    return {
      key,
      departed: found.departed,
      members: found.members.map(({ book, row }) => ({
        dir: book.dir,
        bookId: book.bookId!,
        characterId: row.id,
        ...((row.matchedFrom as MatchedFrom)?.bookId ? {} : { unlinked: true as const }),
      })),
      movedTo: moved && keyOf(moved.row),
    };
  };
  /* The marked row the link chain above `start` leads to, the topmost one. */
  const rootOf = async (start: At): Promise<At | undefined> => {
    const startKey = keyOf(start.row);
    const keys = new Set([startKey, ...(records.get(startKey)?.from ?? [])]);
    const seen = new Set<string>();
    let root: At | undefined;
    for (let at: At | undefined = start; at; ) {
      if (hasOwnMark(at.row) && (keyOf(at.row) === startKey || copyOf(startKey, keyOf(at.row), at))) root = at;
      seen.add(rowKey(at.book.dir, at.row.id));
      const mf = at.row.matchedFrom as MatchedFrom;
      if (!mf?.bookId || at.row.declinedVoiceFrom?.includes(mf.bookId)) break;
      const book = books.find((b) => b.bookId === mf.bookId);
      if (!book) break;
      const id: string = mf.characterId ?? at.row.id;
      const row: CastRow | undefined =
        book.rows.find((c) => c.id === id) ??
        buildCastResolver<CastRow>(book.rows, await histories(book.dir)).resolve(id)?.character;
      /* #7011 -- a row of another language is passed whatever voice she has. */
      const passes = !!row && (!hasSlot(row as never) || differentLanguage(start.book.language, book.language));
      at = row && !seen.has(rowKey(book.dir, row.id)) && (keys.has(keyOf(row)) || passes)
        ? { book, row }
        : undefined;
    }
    return root;
  };
  const groupOf = async ({ book, row }: At): Promise<VoiceGroup> => {
    const key = keyOf(row);
    const followers = await chainFollowers(
      resolve(book.dir),
      row,
      (y) => rendersStorageKey(y) && (keyOf(y) === key || copyOf(keyOf(y), key, { book, row })),
      books.filter((b) => resolve(b.dir) !== resolve(book.dir)),
      /* Unlike a separation: a row that links to her now is her, whatever she once declined. */
      new Set(),
      histories,
      book.rows,
      (y, b) => !hasSlot(y as never) || differentLanguage(book.language, b.language),
      book.bookId,
    );
    const rows = followers.map(
      (f) => books.find((b) => b.bookId === f.bookId)!.rows.find((c) => c.id === f.characterId)!,
    );
    const moved = rows.find((c) => keyOf(c) !== key);
    return {
      key,
      members: [{ dir: book.dir, bookId: book.bookId!, characterId: row.id }, ...followers],
      movedTo: moved && keyOf(moved),
    };
  };
  const has = (g: VoiceGroup, dir: string, id: string): boolean =>
    g.members.some((m) => rowKey(m.dir, m.characterId) === rowKey(dir, id));

  /* #7011 -- the rows on the writer's file in books of another language, one group for each language
     (#7060: and series, when the writer has no voiceUuid): they keep the voice they have. Not those
     that a group of `taken` moves. */
  const languageGroups = (taken: VoiceGroup[] = []): VoiceGroup[] => {
    const key = keyOf(writer);
    const groups = new Map<string, VoiceGroup>();
    for (const book of books) {
      if (!differentLanguage(self.language, book.language)) continue;
      const departed = languageGroupId(book.language!, writer.voiceUuid ? undefined : book);
      for (const row of book.rows) {
        /* On the file, or on the copy that a move which stopped half way made of it. */
        const moved = copyGroupOf(key)(keyOf(row)) === departed;
        if (!isOnStorageKey(row) || !(moved || keyOf(row) === key)) continue;
        if (taken.some((g) => has(g, book.dir, row.id))) continue;
        const group = groups.get(departed) ?? { key, departed, members: [] };
        group.members.push({ dir: book.dir, bookId: book.bookId!, characterId: row.id, unlinked: true });
        if (moved) group.movedTo = keyOf(row);
        groups.set(departed, group);
      }
    }
    const onKey = (m: GroupMember): boolean =>
      books.some((b) => b.dir === m.dir && b.rows.some((c) => c.id === m.characterId && keyOf(c) === key));
    return [...groups.values()].filter((g) => g.members.some(onKey));
  };
  /* #7011 -- the writer's group without its rows in books of another language, which stay on the file
     it leaves. When the row the others follow is one of those, the rest have no such row. */
  const ofOwnLanguage = (group: VoiceGroup): VoiceGroup => {
    const at = (m: GroupMember) => books.find((b) => b.dir === m.dir)!;
    const stays = (m: GroupMember): boolean => differentLanguage(self.language, at(m).language);
    if (!group.members.some(stays)) return group;
    const members = group.members.filter((m) => !stays(m));
    const keys = members.map((m) => keyOf(at(m).rows.find((c) => c.id === m.characterId)!));
    const kept = { ...group, members, movedTo: keys.find((k) => k !== group.key) };
    if (group.departed || !stays(group.members[0])) return kept;
    /* The row the others followed stays on the key, so it says what kind of key that is. */
    const root = at(group.members[0]).rows.find((c) => c.id === group.members[0].characterId)!;
    const departed = languageGroupId(self.language!, root.voiceUuid ? undefined : self);
    return { ...kept, departed, members: members.map((m) => ({ ...m, unlinked: true })) };
  };

  const withOutside = (group: VoiceGroup): VoiceGroups => {
    const heldOutside = books.some((b) =>
      b.rows.some((c) => rendersStorageKey(c) && keyOf(c) === group.key && !has(group, b.dir, c.id)),
    );
    return { own: { ...group, heldOutside }, holders: [] };
  };
  const root = leaving ? undefined : await rootOf({ book: self, row: writer });
  if (root) {
    const group = await groupOf(root);
    if (!has(group, selfDir, writerId)) return { holders: languageGroups() };
    /* #6597 -- alone in her group, she counts only when her mark names her own id: nothing else
       moves her off the file. A row alone with another id borrows that link, and readRowForDesign
       moves her. With no `voiceUuid` and nobody else on the file, the mint gives her her own. */
    const planned = withOutside(ofOwnLanguage(group));
    const counts = writer.voiceId === writer.id && (!!writer.voiceUuid || planned.own!.heldOutside);
    return group.members.length < 2 && !counts ? { holders: languageGroups() } : planned;
  }
  if (!leaving) {
    /* The keys her file was copied from first: a move that stopped half way left her on a copy. */
    for (const key of [...(records.get(keyOf(writer))?.from ?? []), keyOf(writer)]) {
      const group = await leftGroup({ book: self, row: writer }, key);
      /* A left-behind writer is a group even alone: nothing else moves her off the file. */
      if (group) return withOutside(ofOwnLanguage(group));
    }
  }
  const holders: VoiceGroup[] = [];
  for (const book of books) {
    for (const row of book.rows) {
      if (keyOf(row) !== keyOf(writer)) continue;
      if (book === self && row.id === writerId) continue;
      if (holders.some((g) => has(g, book.dir, row.id))) continue;
      const group = hasOwnMark(row)
        ? await groupOf((await rootOf({ book, row }))!)
        : await leftGroup({ book, row }, keyOf(writer));
      if (!group) continue;
      /* A leaving writer takes its own followers with it, or leaves the row it follows. */
      if ((leaving || group.departed) && has(group, selfDir, writerId)) continue;
      holders.push(group);
    }
  }
  return { holders: leaving ? holders : [...holders, ...languageGroups(holders)] };
}

/* What a message calls a book: its title, or its folder relative to the library. */
const bookLabel = (dir: string, title: string | undefined): string =>
  title || relative(BOOKS_ROOT, dir).replace(/\\/g, '/');

/** `bookLabel`, with the title its state.json has now. */
export const bookCalled = async (dir: string): Promise<string> =>
  bookLabel(dir, (await readBookState(dir).catch(() => null))?.title);

/** `why`: what did not happen. The book may be any in the library, and be back in a moment or not. */
export const bookUnreadRefusal = (why: string, book: string): RetryableForkError =>
  new RetryableForkError(
    `${why}: the book "${book}" could not be read, and it may use this voice. A sync program or a virus scanner may be holding its files for a moment. ` +
      'If that book was re-parsed and has not been analysed since, analyse it. ' +
      'If you see this again, re-parse that book. If it cannot be re-parsed, delete it in the library, or move its folder out of the library.',
  );

/* #6429 -- a book with no bookId has a row that `holds` the voice and has to be kept apart (a voice
   of its own, or #6597 left behind, or (#6795) a follower of such a row, which has to move with
   it, or (#7011) a book of another language): it cannot be locked, so it cannot be moved. Its label, or null.
   `seen`: the scan that made the caller's plan, which decides (#6665); without it the library is
   read here. */
export async function unmovableHolderBook(
  bookDir: string,
  holds: VoiceHolds,
  seen?: Pick<VoiceScan, 'books' | 'waiting' | 'unreadableBookIds'> & Partial<Pick<VoiceScan, 'histories'>>,
): Promise<string | null> {
  const selfDir = resolve(bookDir);
  let read = seen;
  if (!read) {
    const { books, waiting, unreadable } = await loadOtherBooks(selfDir);
    read = { books, waiting, unreadableBookIds: bookIdsOf(unreadable) };
  }
  const others = [...read.books, ...read.waiting];
  const unnamed = others.filter((b) => !b.bookId);
  if (!unnamed.length) return null;
  const selfRows = (await onRecheck(() => readJson<CastFile>(castJsonPath(selfDir))))?.characters ?? []; // #6665
  const { bookId, series, language } = await readBookIdentity(selfDir);
  const all = [{ dir: selfDir, bookId, series, language, rows: selfRows }, ...others];
  const library = libraryOf(all, read.histories ?? sharedHistories(all.map((b) => b.dir)));
  const isLeft = async (at: At): Promise<boolean> => {
    const groups = await leftGroupsOn(library, qwenStorageKey(at.row, at.row.id), undefined, read.unreadableBookIds);
    return [...groups.values()].some((g) => g.members.some((m) => atKey(m) === atKey(at)));
  };
  const isKeptApart = async (start: At): Promise<boolean> => {
    const seen = new Set<string>();
    for (let at: At | undefined = start; at && !seen.has(atKey(at)); at = await library.linked(at)) {
      seen.add(atKey(at));
      if (hasOwnMark(at.row) || (await isLeft(at))) return true;
      const from = (at.row.matchedFrom as MatchedFrom)?.bookId;
      if (from && at.row.declinedVoiceFrom?.includes(from)) break;
    }
    return false;
  };
  for (const book of unnamed) {
    for (const row of book.rows) {
      if (!holds(row)) continue;
      const keepsIt = differentLanguage(language, book.language) && isOnStorageKey(row);
      if (!keepsIt && !(await isKeptApart({ book, row }))) continue;
      /* #6665 -- renamed mid-scan, it only looked unnamed: refuse as a scan that could not see it. */
      assertBookDirStillThere(book.dir);
      const state = await readBookState(book.dir);
      /* #6665 -- it reads with an id now, so it was only hidden: do not tell the user to move it. */
      if (state?.bookId) throw new ScanBlindError(`could not read the state.json in ${book.dir}`);
      return bookLabel(book.dir, state?.title);
    }
  }
  return null;
}

/* #6665 -- a book beside `bookDir` that a scan read with rows but no id, one of them `holds` the
   voice: its state.json did not read, so no group or follower of it was found. Its label.
   None for a standalone writer (plan 310): standalones share a folder and are not a series.
   Only a state.json that says standalone counts, not one that did not read. */
export async function halfReadBook(bookDir: string, books: OtherBook[], holds: VoiceHolds): Promise<string | undefined> {
  const folder = dirname(resolve(bookDir));
  const book = books.find((b) => !b.bookId && dirname(resolve(b.dir)) === folder && b.rows.some(holds));
  if (!book || (await readBookState(resolve(bookDir)))?.isStandalone === true) return undefined;
  return bookLabel(book.dir, undefined);
}

/* #6429 -- a book of this book's series that cannot be read may hold a voice this book is
   about to write. Its title, or its folder relative to the library; null when every one reads,
   and for a standalone book. Which books those are is `scanSeriesFullCharacters`' answer
   (#6601). `holds`: a book whose state.json alone is damaged counts only when one of its rows
   is on the voice. */
export async function unreadableSeriesBook(bookDir: string, holds: VoiceHolds): Promise<string | null> {
  const selfDir = resolve(bookDir);
  const { series } = await readBookIdentity(selfDir);
  if (!series) return null;
  const { unreadable, unconfirmed, blind } = await scanSeriesFullCharacters(series.author, series.series);
  if (blind) throw new ScanBlindError(`cannot list every folder of the series of ${selfDir}`);
  const book = [...unreadable, ...unconfirmed].find(
    (b) => resolve(b.bookDir) !== selfDir && (!b.rows || b.rows.some((y) => holds(y as CastRow))),
  );
  return book ? bookLabel(book.bookDir, book.untitled ? undefined : book.bookTitle) : null;
}

/* PR #4007 pass 11 (owner decision: share a first design) — the bookIds of the
   OTHER readable books with a row still on the never-designed legacy key
   `qwen-<linkId>`: the books a first design of that key may share its new voice
   with. Planning only; the landing (qwen-voice.ts) locks them and re-decides
   every row on a fresh read. PR #4007 pass 12, Y1 — given `seriesFilter`, only
   that series' books: the share writes no other book, so locking one (a narrator
   row is in every book) only widens the fan-out, and one of them gone by the lock
   would drop the whole share. */
export async function legacyKeyHolderBookIds(
  bookDir: string,
  linkId: string,
  seriesFilter?: { author: string; series: string },
): Promise<string[]> {
  /* #5426 — planning only, so it stays lenient: an unlistable folder is logged
     (listDirsOrNull) and its books are simply not offered the share. */
  const { books } = await loadOtherBooks(resolve(bookDir));
  const holds = holdsLegacyKey(linkId);
  const inScope = (b: OtherBook): boolean =>
    !seriesFilter || (b.series?.author === seriesFilter.author && b.series?.series === seriesFilter.series);
  return [...new Set(books.filter((b) => b.bookId && inScope(b) && b.rows.some(holds)).map((b) => b.bookId as string))];
}

/* #6901 -- the OTHER books of a series with a voice id on a row of `linkId`, and their rows.
   Planning only, as legacyKeyHolderBookIds: the mint locks them and decides on a fresh read. */
export async function voiceUuidHolderBooks(
  bookDir: string,
  linkId: string,
  series: { author: string; series: string },
): Promise<Array<{ bookId: string; dir: string; rows: CastRow[] }>> {
  const { books } = await loadOtherBooks(resolve(bookDir));
  return books.flatMap(({ bookId, dir, rows, series: of }) => {
    const held = rows.filter((c) => c.voiceUuid && (c.voiceId ?? c.id) === linkId);
    const inSeries = of?.author === series.author && of?.series === series.series;
    return bookId && inSeries && held.length ? [{ bookId, dir, rows: held }] : [];
  });
}

interface MarkedRow {
  voiceUuid?: string | null;
  declinedVoiceFrom?: string[] | null;
  declinedVoiceUuids?: string[] | null;
}

/* The decline route's rule (the invariant in the header). A row with no uuid
   always gets one of its own: a series mint would otherwise stamp the earlier
   book on the same legacy key and move its render key onto this row's design.
   A row with a uuid separates when another book's row that is not a follower
   holds it, or when a book cannot be read: copying writes no other
   book's file, so separating on not knowing is safe.
   A REPEATED decline is a no-op: a row that already declined `fromBookId` and is
   not on a voice it declined was separated by the first one, so a double click or
   a stale tab never separates it again (which would leave
   the rows a later analysis linked to it behind). A row with no uuid is checked
   first: it cannot have been separated. */
export function mustSeparateOnDecline(row: MarkedRow, scan: VoiceScan, fromBookId: string): boolean {
  if (!row.voiceUuid) return true;
  const alreadySeparated =
    !!row.declinedVoiceFrom?.includes(fromBookId) && !row.declinedVoiceUuids?.includes(row.voiceUuid);
  if (alreadySeparated) return false;
  return scan.heldElsewhere || scan.heldWaiting || scan.unreadableDirs.length > 0;
}

/* A row declined before the decline route separated it, still on the voice it
   declined: its next design separates it once, with the same helper and locks as
   the route, before designing. Decided on POSITIVE evidence only, so a row the
   route (or an earlier design) already separated never separates again, however
   its chain grows: the old uuid recorded on `declinedVoiceUuids` is never the
   row's own after a separation, and a declined book never acquires the row's
   new uuid.
   - No uuid and a marker: separate (the series mint would move the earlier
     book's legacy key).
   - A uuid on its own `declinedVoiceUuids`: separate while another book holds it
     (or a book cannot be read: it may be the holder).
   - Otherwise: separate only when a readable book it declined holds its uuid. */
export function mustSeparateOnDesign(row: MarkedRow, scan: VoiceScan): boolean {
  const declined = row.declinedVoiceFrom ?? [];
  if (!declined.length) return false;
  if (!row.voiceUuid) return true;
  if (row.declinedVoiceUuids?.includes(row.voiceUuid)) {
    return scan.heldElsewhere || scan.heldWaiting || scan.unreadableDirs.length > 0;
  }
  return declined.some((id) => scan.holderBookIds.has(id));
}

/* #4026 — the directories under `path`, or null when it cannot be listed. Only
   the library root not existing is an empty list; a folder missing BELOW the root
   was pruned or moved after its parent was listed, so it is null (scan-blind.ts's
   rule, #5426). The orphan-variant sweep fails closed on a library it cannot see
   whole; listDirs' silent [] would hide a book. */
function listDirsOrNull(path: string): string[] | null {
  if (path === BOOKS_ROOT && !existsSync(path)) return [];
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch (e) {
    console.warn(`[voice-uuid-fork] cannot list ${path}: ${(e as Error).message}`);
    return null;
  }
}

/* #4026 — the cast rows of one book that can name a variant: cast.json's, or,
   when it is absent or has no characters (a reparse deletes it and the next
   analysis restores the slots from the carryover), the reuse carryover's: the
   same either-or as readPriorCastForMerge (routes/analysis.ts), the only reader
   that restores a cast-shaped file into cast.json. No other file under
   .audiobook/ holds voice slots (PR #4038 pass 4). UNREADABLE when a file that
   decides cannot be read or is damaged (#6868), or when there are no rows and the
   book had characters (#6696) or notes voices waiting (#7007): deleting is final, so any doubt
   keeps. */
async function readCastRowsForVariants(dir: string): Promise<NonNullable<VariantCastFile['characters']> | typeof UNREADABLE> {
  try {
    /* #6665, #6696, #6862 -- each file is missing only at two looks of its own: the carryover may be
       an old one, so its rows never stand in for a cast.json seen missing once. The books of a
       series folder are read together, so they share the waits. */
    const { cast, absent } = await readHeldCast<VariantCastFile>(dir);
    if (absent && (await castIsHidden(dir, await readBookIdentity(dir)))) {
      console.warn(`[voice-uuid-fork] no cast found for a book that had one: ${dir}`);
      return UNREADABLE;
    }
    return cast?.characters ?? [];
  } catch (e) {
    console.warn(`[voice-uuid-fork] skipping unreadable book in ${dir}: ${(e as Error).message}`);
    return UNREADABLE;
  }
}

/* #4026 — read-only: every qwen voice name a cast row in the library names, for
   the startup sweep of variant files nothing names (sweepOrphanVariantFiles). A
   row names a variant by a slot's stored `name`, or by the key the render path
   derives (`<qwenStorageKey>__<emotion>`, which for a row with no uuid is its
   legacy `qwen-<voiceId ?? id>` key, P10-2; a row with a uuid never reads the
   legacy key). Its base names (the slot's `name` and its storage key) are in the
   set too, so a base whose key happens to end in `__<emotion>` is never taken for
   a variant. No marker, link or uuid comparison decides it: a file a row names is
   kept, unless the slot naming it is stale (#4040: its base was redesigned since,
   variant-base-rev.ts). null when a library folder cannot be listed or a book's characters
   cannot be accounted for (readCastRowsForVariants):
   the caller then deletes nothing (an orphan at worst, never a deleted take).
   Scans every book under BOOKS_ROOT, takes no lock, writes nothing. */
export async function namedQwenVoices(): Promise<Set<string> | null> {
  const named = new Set<string>();
  /* #5426 — a book moved while the walk ran may sit in a folder it already passed,
     and the caller deletes what this set does not name: null, like any blind spot. */
  let endMoveGuard: () => void;
  try {
    endMoveGuard = beginMoveGuard();
  } catch {
    return null;
  }
  const authors = listDirsOrNull(BOOKS_ROOT);
  if (!authors) return null;
  for (const authorName of authors) {
    const series = listDirsOrNull(join(BOOKS_ROOT, authorName));
    if (!series) return null;
    for (const seriesName of series) {
      const titles = listDirsOrNull(join(BOOKS_ROOT, authorName, seriesName));
      if (!titles) return null;
      const bookDirs = titles.map((titleName) => join(BOOKS_ROOT, authorName, seriesName, titleName));
      const casts = await Promise.all(bookDirs.map(readCastRowsForVariants)); // #6665: shared waits
      for (const [i, bookDir] of bookDirs.entries()) {
        const cast = casts[i];
        if (cast === UNREADABLE) return null;
        if (!existsSync(bookDir)) return null; // renamed or pruned since its series was listed
        /* #4040 — a stale variant slot (its base was redesigned) names nothing:
           the render no longer uses it, so its files go too. */
        for (const y of await dropStaleVariants(cast)) {
          const qwen = y.overrideTtsVoices?.qwen;
          /* The render path's key: a uuid row's own, or (no uuid) the legacy one. */
          const key = qwenStorageKey(y, y.id ?? '');
          named.add(key);
          if (qwen?.name) named.add(qwen.name);
          for (const [emotion, v] of Object.entries(qwen?.variants ?? {})) {
            if (!v) continue;
            if (v.name) named.add(v.name);
            named.add(`${key}__${emotion}`);
          }
        }
      }
    }
  }
  try {
    endMoveGuard();
  } catch {
    return null;
  }
  return named;
}

interface VariantCastFile {
  characters?: Array<{
    id?: string;
    voiceId?: string | null;
    voiceUuid?: string | null;
    overrideTtsVoices?: { qwen?: { name?: string; variants?: Record<string, { name?: string } | undefined> } };
  }>;
}
