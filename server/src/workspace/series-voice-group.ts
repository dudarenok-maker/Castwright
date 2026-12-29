/* Who shares one series voice (#4948). Taken out of the series rebaseline
   (voice-override-linked.ts), and used by every other series voice write for the
   "Don't reuse" separation: `inGroup` for the rebaseline's group, `declineApart`
   for two rows that must not share a voice, and `apartFromOrigin` for a write
   that starts at one row (a design, the drawer's Save, a pick). */

import { join, resolve } from 'node:path';
import type { CharacterOutput } from '../handoff/schemas.js';
import { declinesVoice } from '../store/declined-voice.js';
import { buildCastResolver } from '../store/cast-resolve.js';
import { asRejoining, hasSlot, voiceLinkId, type BorrowableRow } from './borrowed-voice-link.js';
import { loadCastIdHistory } from '../store/cast-id-history.js';
import { BOOKS_ROOT, castJsonPath } from './paths.js';
import { listDirsStrict } from './scan-blind.js';
import { samePerson } from './same-person.js';
import { isDeclineSeparatedVoiceSync } from './separated-voices.js';
import { readJson } from './state-io.js';
import { readBookId, readBookState, readHeldCast } from './voice-uuid-fork.js';

/** The fields the group decision reads. */
export type GroupRow = Pick<CharacterOutput, 'id' | 'name' | 'aliases'> & {
  voiceId?: string;
  voiceUuid?: string;
  /* #6283 marks, read by `samePerson`. */
  sharedVoiceId?: string;
  ownVoiceId?: string;
  notLinkedTo?: Array<{ bookId: string; characterId: string }>;
  declinedVoiceFrom?: string[];
};

export interface GroupSource<T extends GroupRow> {
  row: T;
  bookId: string;
  /** `declinerUuidsOf` the source book and its series-mates, read once before the walk. */
  declinerUuids: ReadonlySet<string>;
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
    !!u && isDeclineSeparatedVoiceSync(u, source.declinerUuids.has(u));
  return source.row.voiceUuid !== cand.voiceUuid && (keptApart(source.row.voiceUuid) || keptApart(cand.voiceUuid));
}

/* Is a candidate (in `candBookId`, among that book's `rows`) in the source's rebaseline
   group: the same person (`samePerson`), and not kept apart by a "Don't reuse". `linkId` is the
   source's link id, which is not always the key the group gets. Rows are matched by book and
   character id, as the candidate may be a fresh read of a row the chain walk holds. */
export function inGroup<T extends GroupRow>(
  source: GroupSource<T> & {
    linkId: string;
    linkIdOf: (row: T, rows: T[]) => string;
    leadsTo: (from: T, toBookId: string, toId: string) => boolean;
  },
  cand: T,
  candBookId: string,
  rows: T[],
): boolean {
  if (declineApart(source, cand, candBookId)) return false;
  return samePerson(
    { row: source.row, bookId: source.bookId, linkId: source.linkId },
    { row: cand, bookId: candBookId, linkId: source.linkIdOf(cand, rows) },
    (from, to) => source.leadsTo(from, to === cand ? candBookId : source.bookId, to.id),
  );
}

/** The one row a series voice write starts at. */
export interface WriteOrigin {
  bookDir: string;
  characterId: string;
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
  for (const author of listDirsStrict(BOOKS_ROOT)) {
    for (const series of listDirsStrict(join(BOOKS_ROOT, author))) {
      for (const title of listDirsStrict(join(BOOKS_ROOT, author, series))) {
        const dir = join(BOOKS_ROOT, author, series, title);
        try {
          const cast = await readJson<{ characters?: ChainRow[] }>(castJsonPath(dir));
          if (!cast?.characters?.length) continue;
          out.push({ dir: resolve(dir), bookId: await readBookId(dir), rows: cast.characters });
        } catch (e) {
          console.warn(`[series-voice-group] skipping unreadable book in ${dir}: ${(e as Error).message}`);
        }
      }
    }
  }
  return out;
}

/* One step up a row's `matchedFrom` chain: the row it names, retired ids resolved as
   `chainFollowers` does. Undefined at the end of the chain. */
async function linkStepper(books: GroupBook[]): Promise<(row: ChainRow) => { row: ChainRow; book: GroupBook } | undefined> {
  const byBookId = new Map<string, GroupBook>();
  for (const b of books) if (b.bookId) byBookId.set(b.bookId, b);
  const resolvers = new Map<string, ReturnType<typeof buildCastResolver<ChainRow>>>();
  for (const b of books) resolvers.set(b.dir, buildCastResolver<ChainRow>(b.rows, await loadCastIdHistory(b.dir)));
  return (cursor) => {
    const from = cursor.matchedFrom;
    const book = from?.bookId ? byBookId.get(from.bookId) : undefined;
    if (!book) return undefined;
    const wanted = from?.characterId ?? cursor.id;
    const row = book.rows.find((r) => r.id === wanted) ?? resolvers.get(book.dir)?.resolve(wanted)?.character;
    return row ? { row, book } : undefined;
  };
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
async function readableBooks(): Promise<Array<GroupBook & { series?: { author: string; series: string } }>> {
  const list = (path: string): string[] => {
    try {
      return listDirsStrict(path);
    } catch (e) {
      console.warn(`[series-voice-group] cannot list ${path}: ${(e as Error).message}`);
      return [];
    }
  };
  const out: Array<GroupBook & { series?: { author: string; series: string } }> = [];
  for (const author of list(BOOKS_ROOT)) {
    for (const series of list(join(BOOKS_ROOT, author))) {
      for (const title of list(join(BOOKS_ROOT, author, series))) {
        const dir = join(BOOKS_ROOT, author, series, title);
        try {
          const { cast } = await readHeldCast<{ characters?: ChainRow[] }>(dir);
          if (!cast?.characters?.length) continue;
          const state = await readBookState(dir);
          if (!state?.bookId) continue;
          out.push({
            dir: resolve(dir),
            bookId: state.bookId,
            rows: cast.characters,
            series: state.isStandalone === true ? undefined : { author: state.author, series: state.series },
          });
        } catch (e) {
          console.warn(`[series-voice-group] skipping unreadable book in ${dir}: ${(e as Error).message}`);
        }
      }
    }
  }
  return out;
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
  const key = (bookId: string | undefined, id: string): string => `${bookId}|${id}`;

  /* The rows up the chain of `from`, nearest first; a loop ends it. */
  const chain = (from: ChainRow, fromBookId?: string) => {
    const seen = new Set([key(fromBookId, from.id)]);
    const out: Array<{ row: ChainRow; book: GroupBook }> = [];
    for (let next = step(from); next && !seen.has(key(next.book.bookId, next.row.id)); next = step(next.row)) {
      seen.add(key(next.book.bookId, next.row.id));
      out.push(next);
    }
    return out;
  };

  return {
    leadsTo: (from: ChainRow, toBookId: string, toId: string): boolean =>
      chain(from).some((n) => n.book.bookId === toBookId && n.row.id === toId),
    top: chain(source.row, source.bookId).at(-1) ?? { row: source.row, book: home as GroupBook },
    seriesBooks: books.filter(
      (b) =>
        b === home ||
        (!!home.series && b.series?.author === home.series.author && b.series.series === home.series.series),
    ),
  };
}

/* The test a series voice write applies to each row before it reads or writes it: the
   row is kept apart from the origin (`keepsApart`), or it has no Qwen slot of its own
   and its `matchedFrom` chain leads to a row that is. The origin row itself never is,
   and a chain that reaches it stops there: that row follows the origin.
   The origin's OWN decline mark is not read here: a separation records its uuid
   (separated-voices.ts), which `keepsApart` reads; a marked row whose uuid no record
   names never separated, and its writes reach its linked rows as before (#3992).
   Without an origin, or one that cannot be found, nothing is apart (the write behaves
   as before). Everything async is read here, so the test itself runs inside a cast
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
  const cast = await readJson<{ characters?: ChainRow[] }>(castJsonPath(originDir));
  const row = cast?.characters?.find((c) => c.id === origin.characterId);
  const bookId = row ? await readBookId(originDir) : undefined;
  if (!row || !bookId) return never;

  const books = oneBook ? [{ dir: originDir, bookId, rows: cast!.characters! }] : await snapshotBooks();
  const source: GroupSource<ChainRow> = {
    row,
    bookId,
    declinerUuids: declinerUuidsOf(books.flatMap((b) => b.rows)),
  };
  const byDir = new Map(books.map((b) => [b.dir, b]));
  const step = await linkStepper(books);

  const isOrigin = (c: ChainRow, dir: string): boolean => dir === originDir && c.id === origin.characterId;
  const direct = (c: ChainRow, dir: string): boolean => {
    const candBookId = byDir.get(dir)?.bookId;
    return !!candBookId && !isOrigin(c, dir) && keepsApart(source, c);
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

/* #4948 — who is the same person as the row Assign was made on. `books` holds that
   row's series, its own book (`pickedDir`, resolved like every `dir`) included. */
export async function assignGroup(books: GroupBook[], pickedDir: string, pickedId: string) {
  const home = books.find((b) => b.dir === pickedDir);
  const picked = home?.rows.find((r) => r.id === pickedId);
  if (!home?.bookId || !picked) throw new Error('The picked character is not among the books of its series.');
  const source: GroupSource<ChainRow> = {
    row: picked,
    bookId: home.bookId,
    declinerUuids: declinerUuidsOf(books.flatMap((b) => b.rows)),
  };
  /* #6283 — as the rebaseline reads it: a row with a voice of its own can rejoin. */
  const linkIdOf = (row: ChainRow, rows: ChainRow[]): string => voiceLinkId(asRejoining(row), rows);
  const pickedKey = linkIdOf(picked, home.rows);
  const step = await linkStepper(books);
  const leadsTo = (from: ChainRow, to: ChainRow): boolean => {
    const seen = new Set<ChainRow>([from]);
    for (let next = step(from); next && !seen.has(next.row); next = step(next.row)) {
      if (next.row === to) return true;
      seen.add(next.row);
    }
    return false;
  };

  return {
    /** `no`: somebody else (`samePerson`, as for the rebaseline). `apart`: the same person, kept
        apart by "Don't reuse". */
    membership(cand: ChainRow, book: GroupBook): 'in' | 'apart' | 'no' {
      const candBookId = book.bookId as string;
      const same = samePerson(
        { row: picked, bookId: source.bookId, linkId: pickedKey },
        { row: cand, bookId: candBookId, linkId: linkIdOf(cand, book.rows) },
        leadsTo,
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
      return isDeclineSeparatedVoiceSync(own, source.declinerUuids.has(own));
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

/* #6597 -- the test a design's mint applies beside `apartFromOrigin`: is this row (as just read,
   in `bookDir`) somebody else than the designing one (`samePerson`)? As there, everything async
   is read here. */
export async function strangerToOrigin(origin: WriteOrigin): Promise<ApartTest> {
  const originDir = resolve(origin.bookDir);
  const rows = (await readJson<{ characters?: ChainRow[] }>(castJsonPath(originDir)))?.characters ?? [];
  const row = rows.find((c) => c.id === origin.characterId);
  const bookId = row ? await readBookId(originDir) : undefined;
  if (!row || !bookId) return () => false;
  const chain = await sourceChain({ row, bookId, bookDir: originDir, rows });
  const books = new Map(chain.seriesBooks.map((b) => [b.dir, b]));
  const linkIdOf = (c: ChainRow, among: ChainRow[]): string => voiceLinkId(asRejoining(c), among);
  return (candidate, bookDir) => {
    const c = candidate as ChainRow;
    const dir = resolve(bookDir);
    if (dir === originDir && c.id === row.id) return false;
    const book = books.get(dir);
    const candBookId = book?.bookId ?? '';
    return !samePerson(
      { row, bookId, linkId: linkIdOf(row, rows) },
      { row: c, bookId: candBookId, linkId: linkIdOf(c, book?.rows ?? [c]) },
      (from, to) => chain.leadsTo(from, to === c ? candBookId : bookId, to.id),
    );
  };
}
