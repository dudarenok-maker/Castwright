/* Who shares one series voice (#4948). Taken out of the series rebaseline
   (voice-override-linked.ts), and used by every other series voice write for the
   "Don't reuse" separation and "Not the same character": `inGroup` for the rebaseline's group, `declineApart`
   for two rows that must not share a voice, and `apartFromOrigin` for a write
   that starts at one row (a design, the drawer's Save, a pick). `notWrittenWith`
   is the rest of the rule for the first two (#6609), with the plan 317 rule for strangers. */

import { join, resolve } from 'node:path';
import type { CharacterOutput } from '../handoff/schemas.js';
import { declinesVoice } from '../store/declined-voice.js';
import { buildCastResolver } from '../store/cast-resolve.js';
import { castAsRendered, normaliseCastCharacter } from '../tts/cast-as-rendered.js';
import { hasClonedProvenance } from '../tts/clone-engines.js';
import { engineForModelKey, type TtsEngine } from '../tts/model-keys.js';
import type { CastCharacter } from '../tts/synthesise-chapter.js';
import { qwenStorageKey } from '../tts/voice-mapping.js';
import { asRejoining, hasSlot, voiceLinkId, type BorrowableRow } from './borrowed-voice-link.js';
import {
  hasAnyVoice,
  hasOwnVoiceMark,
  holdsOwnVoice,
  lentByPlay,
  lentOf,
  markedForItsLink,
  playingEngine,
  qwenSlotFile,
  withQwenBefore,
} from './linked-voice.js';
import { BOOKS_ROOT, castJsonPath } from './paths.js';
import { onRecheck, onRecheckAll } from './rename-optional.js';
import { listDirsStrict } from './scan-blind.js';
import { notLinkedToPair, samePerson, type ChainOf, type PersonAt, type PersonSide } from './same-person.js';
import {
  isDeclineSeparatedVoiceSync,
  lookAtDeclineRecords,
  readSplitFromSync,
  type DeclineCheck,
} from './separated-voices.js';
import { readJson } from './state-io.js';
import { getCachedUserSettings } from './user-settings.js';
import { qwenVariantBaseKey } from './variant-base-rev.js';
import {
  differentLanguage,
  readBookId,
  readBookState,
  readHeldCast,
  readHistories,
  RetryableForkError,
  stateLanguage,
} from './voice-uuid-fork.js';
import { WaitingVoicesHiddenError } from './voices-waiting.js';

/** The fields the group decision reads. */
export type GroupRow = Pick<CharacterOutput, 'id' | 'name' | 'aliases'> & {
  voiceId?: string;
  voiceUuid?: string;
  /* #6283 marks, read by `samePerson`. */
  sharedVoiceId?: string;
  ownVoiceId?: string;
  notLinkedTo?: Array<{ bookId: string; characterId: string }>;
  declinedVoiceFrom?: string[];
  declinedVoiceUuids?: string[];
};

export interface GroupSource<T extends GroupRow> {
  row: T;
  bookId: string;
  /** `declinerUuidsOf` the source book and its series-mates, read once before the walk. */
  declinerUuids: ReadonlySet<string>;
  /** `lookAtDeclineRecords` of the same rows; a source without one reads each record once. */
  declined?: DeclineCheck;
}

/* PR #4109 review pass 3 -- the uuids a decline-marked row holds, in every cast read.
   An OwnStamp record written before the decline flag existed counts as a "Don't reuse"
   voice only when such a row holds it (separated-voices.ts). */
export function declinerUuidsOf(rows: ReadonlyArray<{ voiceUuid?: string; declinedVoiceFrom?: string[] }>): Set<string> {
  return new Set(
    rows.filter((c) => !!c.voiceUuid && (c.declinedVoiceFrom ?? []).length > 0).map((c) => c.voiceUuid as string),
  );
}

/* Is a candidate (in `candBookId`) kept apart from the source by a "Don't reuse"? */
export function declineApart<T extends GroupRow>(source: GroupSource<T>, cand: T, candBookId: string): boolean {
  /* #3992 "Don't reuse" -- a declined pair never shares a voice, in either direction, and
     this goes before the shared-key match: the decliner keeps the old voiceId, so that
     match would otherwise stamp the new uuid back onto the book it declined. */
  if (declinesVoice(source.row, { bookId: candBookId, voiceUuid: cand.voiceUuid })) return true;
  return keepsApart(source, cand);
}

/* The half of `declineApart` a write from one row uses: the candidate keeps itself apart
   from the source, or one of the two voices is a "Don't reuse" one the other is not on. */
function keepsApart<T extends GroupRow>(source: GroupSource<T>, cand: T): boolean {
  if (declinesVoice(cand, { bookId: source.bookId, voiceUuid: source.row.voiceUuid })) return true;
  /* PR #4007 pass 13 (owner decision): a voice "Don't reuse" created is never shared outside the
     chain that moved with it. Only the decliner carries the marker, so its followers and a book
     nobody declined would still match on the shared voiceId -- a "Don't reuse" uuid matches
     only a row on that same uuid. PUT /override (#4067) scopes more widely: it keeps a row to
     its uuid whenever ANY separated-voice record exists for it, so for a voice first designed
     before Confirm the drawer's series Save reaches only the rows already on that uuid, while
     the rebaseline unifies it. PR #4109 review pass 3 (owner decision): only a "Don't reuse"
     voice is kept apart here, never one merely first designed before Confirm (whose record is
     an OwnStamp), which unifies as on main. */
  const keptApart = (u: string | undefined): boolean =>
    !!u && (source.declined ?? isDeclineSeparatedVoiceSync)(u, source.declinerUuids.has(u));
  return source.row.voiceUuid !== cand.voiceUuid && (keptApart(source.row.voiceUuid) || keptApart(cand.voiceUuid));
}

/* The records `keepsApart` will ask about: only a row on another uuid than `row`'s reads one. */
function lookAtDeclines(row: GroupRow, rows: GroupRow[]): Promise<DeclineCheck> {
  const others = rows.map((r) => r.voiceUuid).filter((u) => u !== row.voiceUuid);
  return lookAtDeclineRecords(others.length ? [...others, row.voiceUuid] : []);
}

/* Is either row marked "Not the same character" as the other? */
function markedDifferent<T extends GroupRow>(source: GroupSource<T>, cand: T, candBookId: string): boolean {
  return notLinkedToPair(source.row, candBookId, cand.id) || notLinkedToPair(cand, source.bookId, source.row.id);
}

/* Is a candidate (in `candBookId`, among that book's `rows`) in the source's rebaseline
   group: the same person (`samePerson`), and not kept apart by a "Don't reuse", unless the app
   itself split the voice (`splitChain`, `splitChainTest`'s answer). `linkId` is the source's link
   id, which is not always the key the group gets. Rows are matched by book and character id, as
   the candidate may be a fresh read of a row the chain walk holds. */
export function inGroup<T extends GroupRow>(
  source: GroupSource<T> & {
    linkId: string;
    linkIdOf: (row: T, rows: T[]) => string;
    chainOf: ChainOf;
    splitChain?: SplitTest;
  },
  cand: T,
  candBookId: string,
  rows: T[],
): boolean {
  /* #6604: "Not the same character" is asked before anything else. */
  if (markedDifferent(source, cand, candBookId)) return false;
  if (!source.splitChain?.(cand as ChainRow, candBookId) && declineApart(source, cand, candBookId)) return false;
  return samePerson(
    { row: source.row, bookId: source.bookId, linkId: source.linkId },
    { row: cand, bookId: candBookId, linkId: source.linkIdOf(cand, rows) },
    source.chainOf,
  );
}

/** The one row a series voice write starts at. */
export interface WriteOrigin {
  bookDir: string;
  characterId: string;
  /** The request did not name the character: this is the first row on the voice id, which can be
      somebody else than the one the user changed. */
  guessed?: true;
  /** #6609 -- the file of her Qwen voice before the change this write stores, null for no voice.
      Left out: her voice as it is on disk. After her first design that is the new one: the landing
      has written its slot by then (qwen-voice.ts). */
  voiceBefore?: string | null;
  /** The same for a design the server made and saves itself, read only by the plan 317 rule for a
      linked row with no mark. */
  qwenBefore?: string | null;
}

export type ChainRow = GroupRow & BorrowableRow & { matchedFrom?: { bookId?: string; characterId?: string } | null };

/** Is this row (as just read, in `bookDir`) apart from the origin? */
export type ApartTest = (row: object, bookDir: string) => boolean;

export interface GroupBook {
  dir: string;
  bookId?: string;
  rows: ChainRow[];
}

/* Every book's rows, lock-free: what a link chain and the decliner uuids are read from.
   A folder that cannot be listed throws ScanBlindError (fail closed, as the walk does);
   a cast that cannot be read is left out, and the walk fails on it if it is in scope. */
async function snapshotBooks(): Promise<GroupBook[]> {
  const out: GroupBook[] = [];
  for (const dir of allBookDirs()) {
    try {
      const cast = await readJson<{ characters?: ChainRow[] }>(castJsonPath(dir));
      if (!cast?.characters?.length) continue;
      out.push({ dir: resolve(dir), bookId: await readBookId(dir), rows: cast.characters });
    } catch (e) {
      console.warn(`[series-voice-group] skipping unreadable book in ${dir}: ${(e as Error).message}`);
    }
  }
  return out;
}

/* Every book folder of the library. Throws when a folder cannot be listed. */
const allBookDirs = (): string[] =>
  listDirsStrict(BOOKS_ROOT).flatMap((author) =>
    listDirsStrict(join(BOOKS_ROOT, author)).flatMap((series) =>
      listDirsStrict(join(BOOKS_ROOT, author, series)).map((title) => join(BOOKS_ROOT, author, series, title)),
    ),
  );

/* One step up a row's `matchedFrom` chain: the row it names, retired ids resolved as
   `chainFollowers` does. Undefined at the end of the chain. */
async function linkStepper(books: GroupBook[]): Promise<(row: ChainRow) => { row: ChainRow; book: GroupBook } | undefined> {
  const byBookId = new Map<string, GroupBook>();
  for (const b of books) if (b.bookId) byBookId.set(b.bookId, b);
  const resolvers = new Map<string, ReturnType<typeof buildCastResolver<ChainRow>>>();
  /* #6715 -- read together, and a hidden one is looked at again: a retired id needs it. */
  const histories = await readHistories(books.map((b) => b.dir));
  for (const b of books) resolvers.set(b.dir, buildCastResolver<ChainRow>(b.rows, histories.get(resolve(b.dir))!));
  return (cursor) => {
    const from = cursor.matchedFrom;
    const book = from?.bookId ? byBookId.get(from.bookId) : undefined;
    if (!book) return undefined;
    const wanted = from?.characterId ?? cursor.id;
    const row = book.rows.find((r) => r.id === wanted) ?? resolvers.get(book.dir)?.resolve(wanted)?.character;
    return row ? { row, book } : undefined;
  };
}

/* The rows up the `matchedFrom` chain of a row, nearest first; a loop ends it. */
function chainUp(
  step: Awaited<ReturnType<typeof linkStepper>>,
  from: { row: ChainRow; bookId?: string },
): Array<{ row: ChainRow; book: GroupBook }> {
  const key = (bookId: string | undefined, id: string): string => `${bookId}|${id}`;
  const seen = new Set([key(from.bookId, from.row.id)]);
  const out: Array<{ row: ChainRow; book: GroupBook }> = [];
  for (let next = step(from.row); next && !seen.has(key(next.book.bookId, next.row.id)); next = step(next.row)) {
    seen.add(key(next.book.bookId, next.row.id));
    out.push(next);
  }
  return out;
}

/* `samePerson`'s `chainOf` over one read of the books. */
const chainWalker =
  (step: Awaited<ReturnType<typeof linkStepper>>): ChainOf =>
  (from) =>
    chainUp(step, { row: from.row as ChainRow, bookId: from.bookId }).map((n) => ({ row: n.row, bookId: n.book.bookId ?? '' }));

/** Do the two links name one person (`samePerson`)? The same row, also through a renamed id,
    counts. False when either row cannot be read. */
export async function linksNameOnePerson(
  a: { bookId: string; characterId: string },
  b: { bookId: string; characterId: string },
): Promise<boolean> {
  const books = await snapshotBooks();
  const step = await linkStepper(books);
  const side = (from: { bookId: string; characterId: string }) => {
    const found = step({ id: from.characterId, matchedFrom: from } as ChainRow);
    return (
      found && {
        row: found.row,
        bookId: from.bookId,
        linkId: voiceLinkId(asRejoining(found.row), found.book.rows),
      }
    );
  };
  const [first, second] = [side(a), side(b)];
  return !!first && !!second && samePerson(first, second, chainWalker(step));
}

/** The key a series write gives its group (#6597): the source's own link id, or the own id of
    `top` (the topmost character of the source's link chain) when a row outside the group is on
    that link id, so the outsider is not on the group's key. `books` are the series' books and
    `isMember` is the caller's group test. */
export function seriesGroupKey<T extends BorrowableRow>(
  top: { id: string },
  group: {
    linkId: string;
    books: ReadonlyArray<{ bookId?: string; rows: readonly unknown[] }>;
    linkIdOf: (row: T, rows: T[]) => string;
    isMember: (row: T, bookId: string, rows: T[]) => boolean;
  },
): string {
  const sharedOutside = group.books.some((b) => {
    const rows = b.rows as T[];
    return rows.some(
      (c) => group.linkIdOf(c, rows) === group.linkId && !group.isMember(c, b.bookId as string, rows),
    );
  });
  return sharedOutside ? top.id : group.linkId;
}

/* Every book's rows for the rebaseline, unconfirmed ones and ones that wait to be analysed
   again included. What cannot be listed or read is left out: this walk only widens the group
   along links and moves its key, and the writes have their own reads. */
async function readableBooks(): Promise<
  Array<GroupBook & { language?: string; series?: { author: string; series: string } }>
> {
  const list = (path: string): string[] => {
    try {
      return listDirsStrict(path);
    } catch (e) {
      console.warn(`[series-voice-group] cannot list ${path}: ${(e as Error).message}`);
      return [];
    }
  };
  const dirs: string[] = [];
  for (const author of list(BOOKS_ROOT)) {
    for (const series of list(join(BOOKS_ROOT, author))) {
      for (const title of list(join(BOOKS_ROOT, author, series))) {
        dirs.push(join(BOOKS_ROOT, author, series, title));
      }
    }
  }
  const skip = (dir: string, e: unknown): void =>
    console.warn(`[series-voice-group] skipping unreadable book in ${dir}: ${(e as Error).message}`);
  /* #6715 -- no rows may be a hidden file: those books are looked at again, together. */
  const rows = await onRecheckAll(
    dirs.map((dir) => async (): Promise<ChainRow[] | null> => {
      try {
        const { cast } = await readHeldCast<{ characters?: ChainRow[] }>(dir, false);
        return cast?.characters?.length ? cast.characters : null;
      } catch (e) {
        skip(dir, e);
        /* #7007 -- a hidden waiting file gets the second look too. */
        return e instanceof WaitingVoicesHiddenError ? null : [];
      }
    }),
  );
  /* Read together too, so books with no state.json at first look share their wait. */
  const books = await Promise.all(
    dirs.map(async (dir, i) => {
      const characters = rows[i];
      if (!characters?.length) return undefined;
      try {
        const state = await readBookState(dir);
        if (!state?.bookId) return undefined;
        return {
          dir: resolve(dir),
          bookId: state.bookId,
          rows: characters,
          language: stateLanguage(state),
          series: state.isStandalone === true ? undefined : { author: state.author, series: state.series },
        };
      } catch (e) {
        skip(dir, e);
        return undefined;
      }
    }),
  );
  return books.filter((b) => b !== undefined);
}

/** What the rebaseline reads once, from its source row: the link walk, the topmost character of
    the source's chain (the source herself when she has no link), and the books of her series. */
export async function sourceChain(source: { row: ChainRow; bookId: string; bookDir: string; rows: ChainRow[] }) {
  const all = await readableBooks();
  const homeDir = resolve(source.bookDir);
  const listed = all.find((b) => b.dir === homeDir);
  /* The source book is the rows the caller read. */
  const home = { dir: homeDir, bookId: source.bookId, rows: source.rows, series: listed?.series };
  const books = [home, ...all.filter((b) => b.dir !== homeDir)];
  const step = await linkStepper(books);

  return {
    chainOf: chainWalker(step),
    top: chainUp(step, source).at(-1) ?? { row: source.row, book: home as GroupBook },
    seriesBooks: books.filter(
      (b) =>
        b === home ||
        (!!home.series && b.series?.author === home.series.author && b.series.series === home.series.series),
    ),
  };
}

/** Is this row (as just read) the source's own character on the other half of a split voice? */
export type SplitTest = (cand: ChainRow, candBookId: string) => boolean;

/* #6712 -- a "Don't reuse" voice the app itself split: while a book of the series could not be
   read, the readable rows took a copy, which records the keys it left (`splitFrom`). No user
   separated the two halves, so the next rebaseline joins them. All of this must hold:
   - the source is on a "Don't reuse" voice: any other may be shared with the very character the
     other half was separated from;
   - the record of one of the two voices the rows are on now names the other one. A voice the user
     gave a row has no record and is named by none, so it never matches;
   - neither row declined a voice of the other half, but for one the app itself moved its own half off;
   - the two rows' `matchedFrom` chains meet, neither following a link into a declined book, and
     no row on them declines, or is marked as somebody else than, another one on them.
   A library that cannot be read whole joins nobody. */
export async function splitChainTest(source: GroupSource<ChainRow>): Promise<SplitTest> {
  const { row, bookId } = source;
  const uuid = row.voiceUuid;
  if (!uuid || !(row.declinedVoiceFrom?.length || (source.declined ?? isDeclineSeparatedVoiceSync)(uuid, false)))
    return () => false;
  let step: Awaited<ReturnType<typeof linkStepper>>;
  try {
    step = await linkStepper(await snapshotBooks());
  } catch (e) {
    console.warn('[series-voice-group] the library could not be read, so no split voice is joined', e);
    return () => false;
  }

  interface Node {
    bookId: string;
    characterId: string;
    row?: ChainRow;
  }
  /* The row and what its links lead to; the last one may be in a book that is not read. */
  const pathOf = (start: ChainRow, startBookId: string): Node[] => {
    const path: Node[] = [{ bookId: startBookId, characterId: start.id, row: start }];
    for (let at: ChainRow | undefined = start; at?.matchedFrom?.bookId; ) {
      const to = at.matchedFrom.bookId;
      if (path.some((n) => n.row?.declinedVoiceFrom?.includes(to))) break;
      const next: ChainRow | undefined = step(at)?.row;
      const characterId: string = next?.id ?? at.matchedFrom.characterId ?? at.id;
      if (path.some((n) => n.bookId === to && n.characterId === characterId)) break;
      path.push({ bookId: to, characterId, row: next });
      at = next;
    }
    return path;
  };
  const same = (a: Node, b: Node): boolean => a.bookId === b.bookId && a.characterId === b.characterId;
  const parts = (a: Node, b: Node): boolean =>
    !!a.row?.declinedVoiceFrom?.includes(b.bookId) || (!!a.row && notLinkedToPair(a.row, b.bookId, b.characterId));

  interface Half {
    key: string;
    split: string[];
    declined: string[];
  }
  const halfOf = (c: ChainRow): Half => ({
    key: qwenStorageKey(c, c.id),
    split: readSplitFromSync(c.voiceUuid),
    declined: (c.declinedVoiceUuids ?? []).map((u) => `qwen-${u}`),
  });
  const leadsTo = (a: Half, b: Half): boolean => a.split.includes(b.key);
  const refuses = (a: Half, b: Half): boolean =>
    a.declined.some((k) => !a.split.includes(k) && (k === b.key || b.split.includes(k)));
  const mine = halfOf(row);
  const sourcePath = pathOf(row, bookId);

  return (cand, candBookId) => {
    /* A My voice its slot plays was given to it, whatever voice it was on. */
    const playing = (cand as { overrideTtsVoices?: { qwen?: { libraryUuid?: string } } }).overrideTtsVoices?.qwen?.libraryUuid;
    if (playing && playing !== cand.voiceUuid) return false;
    const theirs = halfOf(cand);
    if (!leadsTo(mine, theirs) && !leadsTo(theirs, mine)) return false;
    if (refuses(mine, theirs) || refuses(theirs, mine)) return false;
    const path = pathOf(cand, candBookId);
    if (!path.some((a) => sourcePath.some((b) => same(a, b)))) return false;
    const all = [...sourcePath, ...path];
    return !all.some((a) => all.some((b) => parts(a, b)));
  };
}

/* #6715 -- the origin's own cast, for a test asked before a write: a miss would make nobody
   apart and nobody a stranger, so one that is missing at two looks refuses the write. */
async function readOriginRows(originDir: string): Promise<ChainRow[]> {
  const cast = await onRecheck(() => readJson<{ characters?: ChainRow[] }>(castJsonPath(originDir)));
  if (!cast) throw new RetryableForkError('This book could not be read right now; try again.');
  return cast.characters ?? [];
}

/* The test a series voice write applies to each row before it reads or writes it: the
   row is marked "Not the same character" as the origin in either row (#6604), or kept
   apart from it (`keepsApart`), or it has no Qwen slot of its own
   and its `matchedFrom` chain leads to a row that is. The origin row itself never is,
   and a chain that reaches it stops there: that row follows the origin.
   The origin's OWN decline mark is not read here: a separation records its uuid
   (separated-voices.ts), which `keepsApart` reads; a marked row whose uuid no record
   names never separated, and its writes reach its linked rows as before (#3992).
   Without an origin, or one that is not in its cast, nothing is apart (the write behaves
   as before); a cast that is missing refuses (`readOriginRows`). Everything async is read here, so the test itself runs inside a cast
   lock's synchronous transform on the row that lock read.
   `oneBook`: the write reaches only the origin's book, so only that book is read and an
   unlistable folder elsewhere does not stop it. */
export async function apartFromOrigin(
  origin: WriteOrigin | undefined,
  oneBook = false,
): Promise<ApartTest> {
  const never: ApartTest = () => false;
  if (!origin) return never;
  const originDir = resolve(origin.bookDir);
  const originRows = await readOriginRows(originDir);
  const row = originRows.find((c) => c.id === origin.characterId);
  const bookId = row ? await readBookId(originDir) : undefined;
  if (!row || !bookId) return never;

  const books = oneBook ? [{ dir: originDir, bookId, rows: originRows }] : await snapshotBooks();
  const rows = books.flatMap((b) => b.rows);
  const source: GroupSource<ChainRow> = {
    row,
    bookId,
    declinerUuids: declinerUuidsOf(rows),
    declined: await lookAtDeclines(row, rows),
  };
  const byDir = new Map(books.map((b) => [b.dir, b]));
  const step = await linkStepper(books);

  const isOrigin = (c: ChainRow, dir: string): boolean => dir === originDir && c.id === origin.characterId;
  const direct = (c: ChainRow, dir: string): boolean => {
    const candBookId = byDir.get(dir)?.bookId;
    return !!candBookId && !isOrigin(c, dir) && (markedDifferent(source, c, candBookId) || keepsApart(source, c));
  };

  return (candidate, bookDir) => {
    const c = candidate as ChainRow;
    const dir = resolve(bookDir);
    if (isOrigin(c, dir)) return false;
    if (direct(c, dir)) return true;
    const seen = new Set<ChainRow>();
    let cursor = c;
    while (!hasSlot(cursor)) {
      const next = step(cursor);
      if (!next || seen.has(next.row) || isOrigin(next.row, next.book.dir)) return false;
      seen.add(next.row);
      if (direct(next.row, next.book.dir)) return true;
      cursor = next.row;
    }
    return false;
  };
}

/* One row of a link chain: itself first, then the rows it is linked to, nearest first. */
type Link = { row: ChainRow; bookId: string };

/* Has this linked row a voice of her own (plan 317), `above` being the row she is linked to? With
   `engine`, that engine's voice is asked about. */
type LinkedOwn = (at: Link, above?: Link, engine?: TtsEngine) => boolean;

/* A voice of her own (plan 317), `above` being the row she is linked to. */
const voiceOfOwn = (linkedOwn: LinkedOwn, at: Link, above?: Link): boolean => {
  const { row } = at;
  if (!row.matchedFrom?.bookId) {
    return row.voiceId === row.id && hasOwnVoiceMark(row as unknown as CastCharacter);
  }
  return linkedOwn(at, above);
};

const sameLinkRow = (a: Link, b: Link): boolean => a.bookId === b.bookId && a.row.id === b.row.id;

/* The first row of the chain that `has` accepts; none does: the topmost. */
const headBy = (path: Link[], has: (at: Link, above?: Link) => boolean): Link =>
  path.find((at, i) => has(at, path[i + 1])) ?? path[path.length - 1];

const ownHead = (linkedOwn: LinkedOwn, path: Link[]): { at: Link; own: boolean } => {
  const at = headBy(path, (l, above) => voiceOfOwn(linkedOwn, l, above));
  return { at, own: voiceOfOwn(linkedOwn, at, path[path.indexOf(at) + 1]) };
};

/* What `linkedOwnBy` needs to judge a row with no mark. */
interface Judged {
  engine: TtsEngine;
  /** By `bookId|characterId`: each row as a render sees it. */
  shown: ReadonlyMap<string, CastCharacter>;
  languages: ReadonlyMap<string, string>;
  /** The row the write starts at, its Qwen voice before the action, when known, and the file it is
      on now. */
  before?: { bookId: string; characterId: string; qwen: string | null; now?: string };
  /** Does this row share a designed voice on purpose (`sharedVoiceId`) with a character on its file? */
  shares: (row: ChainRow) => boolean;
  /** A design: its mint, and its save. */
  design?: boolean;
  /** The save of a design. */
  save?: boolean;
}

const linkedOwnBy =
  (judged: Judged): LinkedOwn =>
  ({ row, bookId: own }, above, engine) => {
    let held = row as unknown as CastCharacter;
    if (markedForItsLink(held)) {
      return holdsOwnVoice(held, engine ? undefined : above?.row.voiceUuid, engine);
    }
    /* No mark. With nothing to compare with she counts as having no voice of her own. */
    const { bookId, characterId } = row.matchedFrom ?? {};
    if (!bookId || !characterId || !above) return false;
    const { before } = judged;
    const isStart = (inBook: string, id: string): boolean =>
      before?.bookId === inBook && before.characterId === id;
    let shown = judged.shown.get(`${own}|${row.id}`) ?? held;
    /* A save stores the start row's new voice. Whether it was hers is asked of the one she had. */
    if (judged.save && before && isStart(own, row.id)) {
      held = withQwenBefore(held, before.qwen);
      shown = withQwenBefore(shown, before.qwen);
    }
    const unmarked = { ...held, linkedVoice: undefined }; // drops a mark for an earlier link
    const context = {
      engine: judged.engine,
      language: judged.languages.get(own) ?? 'en',
      shown,
    };
    let lender =
      judged.shown.get(`${above.bookId}|${above.row.id}`) ?? (above.row as unknown as CastCharacter);
    /* He as he was before the first write of the action: the row it starts at, and for the save of
       a design also one that an earlier, unfinished save moved to the new voice. */
    const moved = judged.save && !!before?.now && qwenSlotFile(lender) === before.now;
    if (before && (isStart(above.bookId, above.row.id) || moved)) {
      lender = withQwenBefore(lender, before.qwen);
    }
    const slots = normaliseCastCharacter(held).overrideTtsVoices ?? {};
    const playing = playingEngine(context.shown, context);

    /* A design leaves a row that plays a designed voice as it counted before this rule: none of
       her own. The tests by voice file decide there, also for two linked rows that share one. So
       does any write for a row that shares hers on purpose: she changes with that character. */
    if (
      (judged.design || judged.shares(row)) &&
      playing === 'qwen' &&
      slots.qwen?.name &&
      !slots.qwen.libraryUuid &&
      !hasClonedProvenance(held, 'qwen')
    ) {
      return false;
    }
    if (row.ownVoiceId && row.ownVoiceId === row.voiceId) return hasAnyVoice(held);

    const asked = engine ?? playing;
    if (!asked || !slots[asked]) return false;
    return !lentByPlay(unmarked, lender, { ...context, slot: asked })?.slots?.[asked];
  };

/* The row a design starts at, as a render sees it, and the engine of the voice it plays. A row
   that plays no stored voice is judged by its Qwen slot. */
async function playedVoice(path: Link[], language: string, book: ChainRow[]) {
  const start = path[0].row as unknown as CastCharacter;
  let shown = start;
  try {
    const rendered = await castAsRendered(book as unknown as CastCharacter[]);
    shown = rendered.find((r) => r.id === start.id) ?? start;
  } catch (e) {
    console.warn('[series-voice-group] the voice a character plays could not be read', e);
  }
  const engine: TtsEngine =
    playingEngine(shown, {
      engine: engineForModelKey(getCachedUserSettings().defaultTtsModelKey),
      language,
    }) ?? 'qwen';
  return { shown, engine };
}

/* The first row of the chain that has, as its own, the voice `shown` stores for `engine`. */
function voiceHead(
  linkedOwn: LinkedOwn,
  path: Link[],
  shown: CastCharacter,
  engine: TtsEngine,
): Link {
  const played = normaliseCastCharacter(shown).overrideTtsVoices?.[engine];
  return headBy(path, (l, above) => {
    const row = l.row as unknown as CastCharacter;
    const slot = normaliseCastCharacter(row).overrideTtsVoices?.[engine];
    if (!played || !slot) return false;
    if (slot.name !== played.name || slot.libraryUuid !== played.libraryUuid) return false;
    if (engine === 'qwen' && qwenStorageKey(row, row.id) !== qwenStorageKey(shown, shown.id)) return false;
    return !l.row.matchedFrom?.bookId || linkedOwn(l, above, engine);
  });
}

/* The head of the row a design starts at. `before`: the file of her Qwen voice before the action,
   for the save of a design. A Keep has given her the new voice by then, which nobody above her has
   when the old one was a My voice: her head is the character whose own voice the old one is. */
async function designHead(
  linkedOwn: LinkedOwn,
  path: Link[],
  language: string,
  book: ChainRow[],
  before?: string | null,
): Promise<Link> {
  const { shown, engine } = await playedVoice(path, language, book);
  const head = voiceHead(linkedOwn, path, shown, engine);
  if (!before || engine !== 'qwen' || fileOf(head.row) === fileOf(path[0].row)) return head;
  const had = path.find(
    (l, i) =>
      i > 0 &&
      fileOf(l.row) === before &&
      (!l.row.matchedFrom?.bookId || linkedOwn(l, path[i + 1], 'qwen')),
  );
  return had ?? head;
}

const fileOf = (row: ChainRow): string | undefined =>
  hasSlot(row) ? qwenVariantBaseKey(row as unknown as CastCharacter) : undefined;

/** Plan 317, decision 13: the characters above the row a save starts at, up to the one whose voice
    she had, who are still on that voice. They change with her, also on another voice id, which a
    save by voice id does not reach. None when the design moved them along already. */
export async function lendersOfOldVoice(origin: WriteOrigin | undefined): Promise<ApartTest> {
  const before = origin?.voiceBefore !== undefined ? origin.voiceBefore : origin?.qwenBefore;
  if (!origin || origin.guessed || !before) return () => false;
  const { home, all, pathOf, linkedOwn } = await linkWorld(resolve(origin.bookDir), {
    before: { characterId: origin.characterId, qwen: before },
    design: true,
    save: true,
  });
  const start = home?.rows.find((r) => r.id === origin.characterId);
  if (!home || !start?.matchedFrom?.bookId || fileOf(start) === before) return () => false;
  const path = pathOf(start, home.dir);
  const head = await designHead(linkedOwn, path, home.language ?? 'en', home.rows, before);
  if (fileOf(head.row) !== before) return () => false;
  const dirOf = new Map(all.map((b) => [b.bookId, b.dir]));
  const theirs = new Set(
    path
      .slice(1, path.indexOf(head) + 1)
      .filter((l) => fileOf(l.row) === before)
      .map((l) => `${dirOf.get(l.bookId)}|${l.row.id}`),
  );
  return (row, bookDir) => theirs.has(`${resolve(bookDir)}|${(row as ChainRow).id}`);
}

/* Every readable book, the one in `originDir` first and as it is on disk now, and the walk up a
   row's links. */
async function linkWorld(
  originDir: string | undefined,
  {
    before,
    design,
    save,
  }: { before?: { characterId: string; qwen: string | null }; design?: boolean; save?: boolean } = {},
) {
  const books = await readableBooks();
  let home: (GroupBook & { language?: string }) | undefined;
  if (originDir) {
    const rows = (await readJson<{ characters?: ChainRow[] }>(castJsonPath(originDir)))?.characters ?? [];
    const language = books.find((b) => b.dir === originDir)?.language;
    home = { dir: originDir, bookId: (await readBookId(originDir)) ?? originDir, rows, language };
  }
  const all = home ? [home, ...books.filter((b) => b.dir !== home.dir)] : books;
  const chainOf = chainWalker(await linkStepper(all));
  const bookIds = new Map(all.map((b) => [b.dir, b.bookId]));
  const pathOf = (row: ChainRow, dir: string): Link[] => {
    const bookId = bookIds.get(dir) ?? dir;
    return [{ row, bookId }, ...(chainOf({ row, bookId }) as Link[])];
  };

  /* A row with no mark is judged by what it and the row it is linked to play. */
  const unmarked = (r: ChainRow) =>
    !!r.matchedFrom?.bookId && !markedForItsLink(r as unknown as CastCharacter);
  const wanted = new Set(
    all.flatMap((b) => b.rows.filter(unmarked).flatMap((r) => [b.bookId, r.matchedFrom!.bookId])),
  );
  const shown = new Map<string, CastCharacter>();
  for (const b of all) {
    if (!wanted.has(b.bookId)) continue;
    try {
      for (const r of await castAsRendered(b.rows as unknown as CastCharacter[])) {
        shown.set(`${b.bookId}|${r.id}`, r);
      }
    } catch (e) {
      console.warn(`[series-voice-group] the voices of a book could not be read in ${b.dir}`, e);
    }
  }
  const fileNow = (rows: ChainRow[], id: string): string | undefined => {
    const row = rows.find((r) => r.id === id);
    return row && hasSlot(row) ? qwenSlotFile(row as unknown as CastCharacter) : undefined;
  };
  const shares = (row: ChainRow): boolean => {
    const { sharedVoiceId: id } = row;
    if (!id || id !== row.voiceId || id === row.id || !hasSlot(row)) return false;
    return all.some((b) => fileNow(b.rows, id) === qwenSlotFile(row as unknown as CastCharacter));
  };
  const linkedOwn = linkedOwnBy({
    shares,
    engine: engineForModelKey(getCachedUserSettings().defaultTtsModelKey),
    shown,
    languages: new Map(all.map((b) => [b.bookId as string, b.language ?? 'en'])),
    before: before && home ? { ...before, bookId: home.bookId!, now: fileNow(home.rows, before.characterId) } : undefined,
    design,
    save,
  });
  return { home, all, pathOf, linkedOwn };
}

export interface RowAt {
  dir: string;
  bookId: string;
  characterId: string;
}

/** Plan 317, step 12b: a design whose row plays a voice that is not from her Qwen slot, and whose
    head for it is not the head of that slot. The slot is then another character's voice, unheard
    on her. Undefined for every other design. */
export interface UnheardQwen {
  start: RowAt;
  /** The head of the voice she plays: the design is her own voice. */
  head: RowAt;
  /** The rows that have the head's Qwen voice lent: the starting row, and her followers. */
  lent: RowAt[];
  /** The row as a render sees it, its Qwen slot filled through the link. */
  shown: CastCharacter;
}

export async function unheardQwenDesign(origin: {
  bookDir: string;
  characterId: string;
}): Promise<UnheardQwen | undefined> {
  const originDir = resolve(origin.bookDir);
  const own = (await readJson<{ characters?: ChainRow[] }>(castJsonPath(originDir)))?.characters;
  if (!own?.find((r) => r.id === origin.characterId)?.matchedFrom?.bookId) return undefined;
  const { home, all, pathOf, linkedOwn } = await linkWorld(originDir);
  const start = home?.rows.find((r) => r.id === origin.characterId);
  if (!home || !start) return undefined;
  const path = pathOf(start, home.dir);
  const language = (await readBookState(home.dir))?.language ?? 'en';
  const { shown, engine } = await playedVoice(path, language, home.rows);
  if (engine === 'qwen') return undefined;
  const head = voiceHead(linkedOwn, path, shown, engine);
  if (sameLinkRow(head, voiceHead(linkedOwn, path, shown, 'qwen'))) return undefined;

  const dirOf = new Map(all.map((b) => [b.bookId, b.dir]));
  const at = (l: Link): RowAt => ({
    dir: dirOf.get(l.bookId) ?? l.bookId,
    bookId: l.bookId,
    characterId: l.row.id,
  });
  const startAt = at(path[0]);
  const lent: RowAt[] = sameLinkRow(path[0], head) ? [] : [startAt];
  for (const book of all) {
    for (const row of book.rows) {
      if (book.dir === home.dir && row.id === start.id) continue;
      if (!row.matchedFrom?.bookId || !hasSlot(row)) continue;
      const held = row as unknown as CastCharacter;
      if (markedForItsLink(held) && !lentOf(held).slots.includes('qwen')) continue;
      const up = pathOf(row, book.dir);
      const to = up.findIndex((l) => sameLinkRow(l, head));
      const keeps = (l: Link, i: number) => linkedOwn(l, up[i + 1], 'qwen');
      if (to > 0 && !up.slice(0, to).some(keeps)) lent.push(at(up[0]));
    }
  }
  return { start: startAt, head: at(head), lent, shown };
}

/** Plan 317, the rule for strangers: is this row (as just read, in `bookDir`) a stranger to the
    row a write starts at? It only ever takes rows out of a write. A row's head is the first one, up
    its links from itself, that has a voice of its own (none has: the topmost), and two rows are
    strangers when their heads differ and at least one head has a voice of its own. `design` is the
    rule for a design, which goes by the voice the starting row plays and by the other's Qwen slot.
    Without an origin, or with a guessed one, every row whose head has a voice of its own is one.
    Everything async is read here, before the cast locks; a book that cannot be read is left out. */
export async function strangersTo(
  origin: WriteOrigin | undefined,
  { design }: { design: boolean },
): Promise<ApartTest> {
  return (await strangerTests(origin, { design })).stranger;
}

/* `stranger`: the rule as `strangersTo` words it. `byEveryEngine`: the same without the design's
   look at the other row's Qwen slot first, so with every engine counted. */
async function strangerTests(
  origin: WriteOrigin | undefined,
  { design, save }: { design: boolean; save?: boolean },
): Promise<{ stranger: ApartTest; byEveryEngine: ApartTest }> {
  const known = origin && !origin.guessed ? origin : undefined;
  const qwen = known?.qwenBefore !== undefined ? known.qwenBefore : known?.voiceBefore;
  const { home, pathOf, linkedOwn } = await linkWorld(known && resolve(known.bookDir), {
    before: known && qwen !== undefined ? { characterId: known.characterId, qwen } : undefined,
    design,
    save,
  });

  const start = home?.rows.find((r) => r.id === origin!.characterId);
  if (!home || !start) {
    const underOwn: ApartTest = (candidate, bookDir) =>
      ownHead(linkedOwn, pathOf(candidate as ChainRow, resolve(bookDir))).own;
    return { stranger: underOwn, byEveryEngine: underOwn };
  }
  const startPath = pathOf(start, home.dir);
  let mine = ownHead(linkedOwn, startPath);
  let head: Link | undefined;
  if (design) {
    const language = (await readBookState(home.dir))?.language ?? 'en';
    head = await designHead(linkedOwn, startPath, language, home.rows, save ? qwen : undefined);
    const above = startPath[startPath.findIndex((l) => sameLinkRow(l, head!)) + 1];
    mine = { at: head, own: voiceOfOwn(linkedOwn, head, above) };
  }

  const differs = (candidate: object, bookDir: string, qwenFirst: boolean): boolean => {
    const c = candidate as ChainRow;
    const dir = resolve(bookDir);
    if (dir === home.dir && c.id === start.id) return false;
    const path = pathOf(c, dir);
    if (head && qwenFirst) {
      /* By her Qwen voice first: the head of the starting row counts as having one. */
      const byQwen = headBy(path, (l, above) =>
        sameLinkRow(l, head) ||
        (l.row.matchedFrom?.bookId && hasSlot(l.row)
          ? linkedOwn(l, above, 'qwen')
          : voiceOfOwn(linkedOwn, l, above)),
      );
      if (sameLinkRow(byQwen, head)) return false;
    }
    const theirs = ownHead(linkedOwn, path);
    return !sameLinkRow(theirs.at, mine.at) && (theirs.own || mine.own);
  };
  return {
    stranger: (candidate, bookDir) => differs(candidate, bookDir, true),
    byEveryEngine: (candidate, bookDir) => differs(candidate, bookDir, false),
  };
}

/* #4948 — who is the same person as the row Assign was made on. `books` holds that
   row's series, its own book (`pickedDir`, resolved like every `dir`) included. `chainOf`: the
   rebaseline's link walk (`sourceChain`), which also reads a book that waits to be analysed again. */
export async function assignGroup(
  books: GroupBook[],
  pickedDir: string,
  pickedId: string,
  chainOf: ChainOf,
) {
  const home = books.find((b) => b.dir === pickedDir);
  const picked = home?.rows.find((r) => r.id === pickedId);
  if (!home?.bookId || !picked) throw new Error('The picked character is not among the books of its series.');
  const rows = books.flatMap((b) => b.rows);
  const source: GroupSource<ChainRow> = {
    row: picked,
    bookId: home.bookId,
    declinerUuids: declinerUuidsOf(rows),
    declined: await lookAtDeclines(picked, rows),
  };
  /* #6283 — as the rebaseline reads it: a row with a voice of its own can rejoin. */
  const linkIdOf = (row: ChainRow, rows: ChainRow[]): string => voiceLinkId(asRejoining(row), rows);
  const pickedKey = linkIdOf(picked, home.rows);
  const step = await linkStepper(books);

  return {
    /** `no`: somebody else (`samePerson`, as for the rebaseline). `apart`: the same person, kept
        apart by "Don't reuse". */
    membership(cand: ChainRow, book: GroupBook): 'in' | 'apart' | 'no' {
      const candBookId = book.bookId as string;
      const same = samePerson(
        { row: picked, bookId: source.bookId, linkId: pickedKey },
        { row: cand, bookId: candBookId, linkId: linkIdOf(cand, book.rows) },
        chainOf,
      );
      if (!same) return 'no';
      return declineApart(source, cand, candBookId) ? 'apart' : 'in';
    },
    /** The OTHER row keeps itself apart from the picked one (also when both do). */
    keepsItselfApart(cand: ChainRow): boolean {
      if (declinesVoice(cand, { bookId: source.bookId, voiceUuid: picked.voiceUuid })) return true;
      const own = cand.voiceUuid;
      if (!own || own === picked.voiceUuid) return false;
      if (declinesVoice(picked, { voiceUuid: own })) return false;
      return source.declined!(own, source.declinerUuids.has(own));
    },
    /** No Qwen slot of its own, and its `matchedFrom` chain leads to the picked row. */
    borrows(cand: ChainRow): boolean {
      const seen = new Set<ChainRow>();
      let cursor = cand;
      while (!cursor.overrideTtsVoices?.qwen?.name && !cursor.overrideTtsVoices?.qwen?.libraryUuid) {
        const next = step(cursor);
        if (!next || seen.has(next.row)) return false;
        if (next.row === picked) return true;
        seen.add(next.row);
        cursor = next.row;
      }
      return false;
    },
  };
}

/* The origin row of a write, and what `samePerson` needs of any row the write meets. Undefined
   when the row or its book is not there. */
async function writeStart(origin: WriteOrigin) {
  const originDir = resolve(origin.bookDir);
  const rows = await readOriginRows(originDir);
  const row = rows.find((c) => c.id === origin.characterId);
  const bookId = row ? await readBookId(originDir) : undefined;
  if (!row || !bookId) return undefined;
  const { chainOf, seriesBooks } = await sourceChain({ row, bookId, bookDir: originDir, rows });
  const books = new Map(seriesBooks.map((b) => [b.dir, b]));
  const linkIdOf = (c: ChainRow, among: ChainRow[]): string => voiceLinkId(asRejoining(c), among);
  const self: PersonSide<ChainRow> = { row, bookId, linkId: linkIdOf(row, rows) };
  return {
    self,
    chainOf,
    /** A row as just read, in `bookDir`. Undefined for the origin row. */
    otherAt(candidate: object, bookDir: string): PersonSide<ChainRow> | undefined {
      const c = candidate as ChainRow;
      const dir = resolve(bookDir);
      if (dir === originDir && c.id === row.id) return undefined;
      const book = books.get(dir);
      return { row: c, bookId: book?.bookId ?? '', linkId: linkIdOf(c, book?.rows ?? [c]) };
    },
  };
}

/* #6597 -- the test a design's mint applies beside `apartFromOrigin`: is this row (as just read,
   in `bookDir`) a stranger by the plan 317 rule for a design, or somebody else than the designing
   one (`samePerson`)? The rule goes first, so that a common name does not overrule a kept voice. As
   there, everything async is read here. */
export async function strangerToOrigin(origin: WriteOrigin): Promise<ApartTest> {
  const start = await writeStart(origin);
  if (!start) return () => false;
  const stranger = await strangersTo(origin, { design: true });
  return (candidate, bookDir) => {
    const other = start.otherAt(candidate, bookDir);
    return !!other && (stranger(candidate, bookDir) || !samePerson(start.self, other, start.chainOf));
  };
}

/* #7011 (owner decision: one voice per language) -- the test every share of a DESIGNED voice applies
   beside the two above, by the row's book alone: is the book in another language than the one in
   `originDir`? A ready-made, cloned or My voices voice asks nothing: it is not made for one language.
   A book whose state.json does not read is left out too: what it says is not known, and one voice too
   many can be joined later. */
export async function otherLanguageThan(originDir: string): Promise<ApartTest> {
  const others = await booksOfOtherLanguage(originDir);
  return (_candidate, bookDir) => others.has(resolve(bookDir));
}

/** The folders of those books. `dirs`: the only ones to look at, which need no listing of the library. */
export async function booksOfOtherLanguage(originDir: string, dirs?: string[]): Promise<ReadonlySet<string>> {
  const state = await readBookState(originDir);
  if (!state) throw new RetryableForkError('This book could not be read right now; try again.');
  const mine = stateLanguage(state);
  const others = new Set<string>();
  if (!mine) return others;
  await Promise.all(
    (dirs ?? allBookDirs()).map(async (dir) => {
      const theirs = await readBookState(dir).catch(() => null);
      if (!theirs || differentLanguage(mine, stateLanguage(theirs))) others.add(resolve(dir));
    }),
  );
  return others;
}

/** The file a row's Qwen voice plays, or null when it has none. */
export const designedKeyOf = (row: BorrowableRow): string | null => (hasSlot(row) ? qwenVariantBaseKey(row) : null);

/** Whom the save of a Qwen voice passes over, and which of the rows it does write keep their
    `ttsEngine`: each plays a voice of her own, or her own source's, on another engine, and only a
    Qwen slot that came through a link lets the save in. */
export interface SaveReach {
  leftOut: ApartTest;
  keepsEngine: ApartTest;
}

/* #6609 -- the test the save of a Qwen voice applies beside `apartFromOrigin`, row by row. A
   stranger by the plan 317 rule for a design is never written, also one with the same name. Of the
   others, a stranger to the origin is not written (`strangerToOrigin`). When she is linked and had a voice,
   her link says who she is but not whose voice she has: the rows on her file change with her. A row
   that plays another file, its own or through its link, is not written then; nor is one without a
   voice that only her link makes the same person. */
export async function notWrittenWith(origin: WriteOrigin): Promise<SaveReach> {
  const start = await writeStart(origin);
  if (!start) return { leftOut: () => false, keepsEngine: () => false };
  const { stranger, byEveryEngine } = await strangerTests(origin, { design: true, save: true });
  const { self, chainOf } = start;
  const now = qwenVariantBaseKey(self.row);
  /* A design route reads the origin after its landing, which can have moved the row: its
     `qwenBefore` is the voice she had. */
  const before =
    origin.voiceBefore === undefined
      ? (origin.qwenBefore ?? designedKeyOf(self.row))
      : origin.voiceBefore;
  const hers = new Set([before, now]);
  /* A uuid alone counts here: a Keep stamps it, and its Save writes the slot. */
  const playedBy = (rows: PersonAt[]): string | undefined => {
    const voiced = rows.map((p) => p.row as ChainRow).find((r) => hasSlot(r) || !!r.voiceUuid);
    return voiced && qwenVariantBaseKey(voiced);
  };
  const linkedWithVoice = before !== null && !!self.row.matchedFrom?.bookId;
  const withoutHerLink: ChainOf = (from) => (from.row === self.row ? [] : chainOf(from));

  const leftOut: ApartTest = (candidate, bookDir) => {
    const other = start.otherAt(candidate, bookDir);
    if (!other) return false;
    /* Before `samePerson`, so that a common name does not overrule a kept voice. */
    if (stranger(candidate, bookDir)) return true;
    if (!linkedWithVoice) return !samePerson(self, other, chainOf);
    const played = playedBy([other, ...chainOf(other)]);
    if (played && !hers.has(played)) return true;
    return !samePerson(self, other, played ? chainOf : withoutHerLink);
  };
  return { leftOut, keepsEngine: byEveryEngine };
}
